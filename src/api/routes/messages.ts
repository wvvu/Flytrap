import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import PostalMime from "postal-mime";
import { ulid } from "ulid";
import { z } from "zod";
import { LABELS } from "../../ai/types.js";
import type { Db } from "../../db/index.js";
import { canViewerReadAttachment, findAttachment, listMessageAttachments } from "../../db/repos/attachments.js";
import { writeAudit } from "../../db/repos/audit.js";
import { enqueueJob } from "../../db/repos/jobs.js";
import {
  canViewerAccessMessage,
  countTrash,
  countUnreadForViewer,
  deleteMessageForViewer,
  emptyTrashForViewer,
  getMessageForViewer,
  listMessages,
  markAllReadForViewer,
  markMessageReadForViewer,
  markMessageUnreadForViewer,
  restoreMessageForViewer,
  setManualLabelForViewer,
  setMessageStarredForViewer,
  trashMessageForViewer,
  type StoredMessage,
  type ViewerContext,
} from "../../db/repos/messages.js";
import { readBlockedSenders, saveBlockedSenders, SettingsError } from "../../db/repos/settings.js";
import { listThread } from "../../db/repos/thread.js";
import { OWNER_USER_ID } from "../../db/repos/users.js";
import { sha256 } from "../../hash.js";
import { readRaw } from "../../ingest/read-raw.js";
import { removeStoredFiles } from "../../ingest/remove-stored.js";
import { rfc822HeaderBlock } from "../../mail/headers.js";
import { PathEscapeError, resolveInside } from "../../paths.js";
import { type ApiContext, optionalString, parseTime, routeId, viewerOf } from "../context.js";
import {
  contentDisposition,
  decodeCursor,
  encodeCursor,
  HttpError,
  iso,
  parseJson,
  publicError,
  safeMime,
} from "../http.js";

const STATUSES = ["received", "authed", "parsed", "classified", "notified", "error"] as const;

const readAllBody = z.object({
  label: z.string().max(32).optional(),
  domain: z.string().max(253).optional(),
  scope: z.string().max(80).optional(),
}).strict();

const labelOverrideBody = z.object({
  label: z.enum(["phish", "malware", "spam", "unsolicited-admin", "legit", "gray"]),
}).strict();

const starBody = z.object({ starred: z.boolean() }).strict();

export function registerMessageRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { config, db, codec, now } = ctx;

  app.get("/v1/unread", async (request) => {
    const q = request.query as Record<string, unknown>;
    const scope = optionalString(q?.scope);
    const viewer = viewerOf(request, scope);
    return countUnreadForViewer(db, viewer);
  });

  app.get("/v1/messages", async (request) => {
    const query = readListQuery(request.query);
    const viewer = viewerOf(request, query.scope);
    const rows = listMessages(db, { ...query, limit: query.limit + 1, viewer });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toListItem),
      nextCursor: rows.length > query.limit && last ? encodeCursor(last.received_at, last.id) : null,
    };
  });

  app.post("/v1/messages/read-all", async (request, reply) => {
    const body = readAllBody.safeParse(request.body ?? {});
    if (!body.success) throw new HttpError(400);
    if (
      body.data.label &&
      body.data.label !== "not-legit" &&
      !LABELS.includes(body.data.label as (typeof LABELS)[number])
    ) {
      throw new HttpError(400);
    }
    const viewer = viewerOf(request, body.data.scope);
    const count = markAllReadForViewer(
      db,
      viewer,
      { label: body.data.label, domain: body.data.domain },
      now(),
    );
    return reply.send({ ok: true, count });
  });

  app.get("/v1/messages/:id", async (request) => {
    const q = request.query as Record<string, unknown>;
    const viewer = viewerOf(request, optionalString(q?.scope));
    return toDetail(db, routeId(request), viewer);
  });

  app.get("/v1/messages/:id/thread", async (request) => {
    const id = routeId(request);
    const q = request.query as Record<string, unknown>;
    const viewer = viewerOf(request, optionalString(q?.scope));
    const letters = listThread(db, id, viewer);
    if (!letters) throw new HttpError(404, "not_found");
    return {
      items: letters.map((item) => ({
        kind: item.kind,
        id: item.id,
        at: iso(item.at),
        from: item.from,
        subject: item.subject,
        current: item.kind === "in" && item.id === id,
      })),
    };
  });

  app.get("/v1/messages/:id/text", async (request) => {
    const viewer = viewerOf(request, "allIfAdmin");
    const message = requireMessage(db, routeId(request), viewer);
    const parsed = parseJson(message.parsed);
    const text =
      parsed && typeof parsed === "object" && "text" in parsed && typeof parsed.text === "string"
        ? parsed.text
        : null;
    if (text === null) throw new HttpError(404, "not_found");
    return { text };
  });

  app.get("/v1/messages/:id/html", async (request) => {
    const viewer = viewerOf(request, "allIfAdmin");
    const message = requireMessage(db, routeId(request), viewer);
    let bytes: Buffer;
    try {
      bytes = await readRaw(config.mailDataDir, message.raw_path, codec, message.sha256);
    } catch (err) {
      if (err instanceof PathEscapeError) throw new HttpError(404, "not_found");
      throw new HttpError(404, "not_found");
    }
    const email = await PostalMime.parse(bytes);
    return { html: email.html ?? "", subject: email.subject ?? "", headers: rfc822HeaderBlock(bytes) };
  });

  app.get("/v1/messages/:id/raw", async (request, reply) => {
    const viewer = viewerOf(request, "allIfAdmin");
    const message = requireMessage(db, routeId(request), viewer);
    let bytes: Buffer;
    try {
      bytes = await readRaw(config.mailDataDir, message.raw_path, codec, message.sha256);
    } catch (err) {
      if (err instanceof PathEscapeError) throw new HttpError(404, "not_found");
      throw new HttpError(404, "not_found");
    }
    return reply
      .header("content-type", "message/rfc822")
      .header("content-disposition", contentDisposition(`${message.sha256}.eml`))
      .send(bytes);
  });

  app.get("/v1/messages/:id/headers", async (request) => {
    const viewer = viewerOf(request, "allIfAdmin");
    const message = requireMessage(db, routeId(request), viewer);
    let bytes: Buffer;
    try {
      bytes = await readRaw(config.mailDataDir, message.raw_path, codec, message.sha256);
    } catch (err) {
      if (err instanceof PathEscapeError) throw new HttpError(404, "not_found");
      throw new HttpError(404, "not_found");
    }
    return { headers: rfc822HeaderBlock(bytes) };
  });

  app.post("/v1/messages/:id/reclassify", async (request, reply) => {
    const id = routeId(request);
    const viewer = viewerOf(request, "allIfAdmin");
    requireMessage(db, id, viewer);
    const at = now();
    const open = db
      .prepare(
        `SELECT id, status FROM jobs
         WHERE message_id = ? AND type = 'classify' AND status IN ('queued', 'running')`,
      )
      .all(id) as Array<{ id: string; status: string }>;
    const queued = open.find((row) => row.status === "queued");
    if (queued) {
      db.prepare("UPDATE jobs SET payload = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify({ force: true }), at, queued.id);
    } else {
      enqueueJob(db, { id: ulid(), type: "classify", messageId: id, payload: { force: true }, now: at });
    }
    writeAudit(db, { id: ulid(), at, actor: request.session.user ?? "unknown", action: "reclassify", target: id });
    return reply.code(202).send({ queued: true });
  });

  app.patch("/v1/messages/:id/label", async (request, reply) => {
    const id = routeId(request);
    const viewer = viewerOf(request);
    requireMessage(db, id, request.session.role === "admin" ? viewerOf(request, "allIfAdmin") : viewer);
    const body = labelOverrideBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);

    const at = now();
    const actor = request.session.user ?? "admin";
    const result = setManualLabelForViewer(db, id, body.data.label, actor, viewer, at);

    writeAudit(db, {
      id: ulid(),
      at,
      actor,
      action: "override_label",
      target: id,
      detail: `from=${result.prevLabel},to=${body.data.label}`,
    });

    return reply.send({
      ok: true,
      id,
      label: body.data.label,
      originalLabel: result.originalLabel,
      originalConfidence: result.originalConfidence,
    });
  });

  app.post("/v1/messages/:id/read", async (request, reply) => {
    const id = routeId(request);
    const q = request.query as Record<string, unknown>;
    const viewer = viewerOf(request, optionalString(q?.scope));
    requireMessage(db, id, request.session.role === "admin" ? viewerOf(request, "allIfAdmin") : viewer);
    markMessageReadForViewer(db, id, viewer, now());
    return reply.send({ ok: true });
  });

  app.post("/v1/messages/:id/unread", async (request, reply) => {
    const id = routeId(request);
    const q = request.query as Record<string, unknown>;
    const viewer = viewerOf(request, optionalString(q?.scope));
    requireMessage(db, id, request.session.role === "admin" ? viewerOf(request, "allIfAdmin") : viewer);
    markMessageUnreadForViewer(db, id, viewer, now());
    return reply.send({ ok: true, id, read: false });
  });

  app.post("/v1/messages/:id/star", async (request, reply) => {
    const id = routeId(request);
    const viewer = viewerOf(request);
    const message = requireMessage(
      db,
      id,
      request.session.role === "admin" ? viewerOf(request, "allIfAdmin") : viewer,
    );
    const parsed = starBody.safeParse(request.body ?? {});
    const nextStarred = parsed.success ? parsed.data.starred : message.starred_at == null;
    setMessageStarredForViewer(db, id, nextStarred, viewer, now());
    return reply.send({ ok: true, id, starred: nextStarred });
  });

  app.post("/v1/messages/:id/trash", async (request, reply) => {
    const id = routeId(request);
    const q = request.query as Record<string, unknown>;
    const viewer = viewerOf(request, optionalString(q?.scope));
    const message = requireMessage(
      db,
      id,
      request.session.role === "admin" ? viewerOf(request, "allIfAdmin") : viewer,
    );
    if (!canViewerAccessMessage(db, message, viewer)) throw new HttpError(404, "not_found");
    trashMessageForViewer(db, id, viewer, now());
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "trash",
      target: id,
    });
    return reply.send({ ok: true, id, trashed: true });
  });

  app.post("/v1/messages/:id/block", async (request, reply) => {
    const id = routeId(request);
    const userId = request.session.userId ?? OWNER_USER_ID;
    const viewer = viewerOf(request);
    const message = requireMessage(
      db,
      id,
      request.session.role === "admin" ? viewerOf(request, "allIfAdmin") : viewer,
    );
    if (!canViewerAccessMessage(db, message, viewer)) throw new HttpError(404, "not_found");
    const sender = message.from_addr || message.envelope_from;
    if (!sender) throw new HttpError(400);
    let blockedSenders: string[];
    try {
      blockedSenders = saveBlockedSenders(db, readBlockedSenders(db, userId).concat(sender), now(), userId);
    } catch (err) {
      if (err instanceof SettingsError) throw new HttpError(400);
      throw err;
    }
    trashMessageForViewer(db, id, viewer, now());
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "block_sender",
      target: id,
      detail: sender,
    });
    return reply.send({ ok: true, id, blockedSenders, trashed: true });
  });

  app.post("/v1/messages/:id/restore", async (request, reply) => {
    const id = routeId(request);
    const q = request.query as Record<string, unknown>;
    const viewer = viewerOf(request, optionalString(q?.scope));
    const message = requireMessage(
      db,
      id,
      request.session.role === "admin" ? viewerOf(request, "allIfAdmin") : viewer,
    );
    if (!canViewerAccessMessage(db, message, viewer)) throw new HttpError(404, "not_found");
    restoreMessageForViewer(db, id, viewer, now());
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "restore",
      target: id,
    });
    return reply.send({ ok: true, id, trashed: false });
  });

  app.delete("/v1/messages/:id", async (request, reply) => {
    const id = routeId(request);
    const q = request.query as Record<string, unknown>;
    const viewer = viewerOf(request, optionalString(q?.scope));
    requireMessage(db, id, request.session.role === "admin" ? viewerOf(request, "allIfAdmin") : viewer);
    const purged = deleteMessageForViewer(db, id, viewer, now());
    if (!purged) throw new HttpError(404, "not_found");
    const failed = await removeStoredFiles(config.mailDataDir, purged.paths);
    if (failed.length > 0) request.log.warn({ failed: failed.length }, "stored files left on disk");
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "delete",
      target: id,
    });
    return reply.send({ ok: true, id, deleted: true });
  });

  app.post("/v1/messages/empty-trash", async (request, reply) => {
    const q = request.query as Record<string, unknown>;
    const viewer = viewerOf(request, optionalString(q?.scope));
    const purged = emptyTrashForViewer(db, viewer, now());
    const failed = await removeStoredFiles(config.mailDataDir, purged.paths);
    if (failed.length > 0) request.log.warn({ failed: failed.length }, "stored files left on disk");
    const count = purged.count;
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "empty_trash",
      detail: `count=${count}`,
    });
    return reply.send({ ok: true, count });
  });

  app.get("/v1/trash/count", async (request) => {
    const viewer = viewerOf(request);
    return { count: countTrash(db, viewer) };
  });

  app.get("/v1/attachments/:sha256", async (request, reply) => {
    const sha = attachmentId(request);
    const viewer = viewerOf(request);
    if (!canViewerReadAttachment(db, sha, viewer)) throw new HttpError(404, "not_found");
    const row = findAttachment(db, sha);
    if (!row) throw new HttpError(404, "not_found");
    let abs: string;
    try {
      abs = resolveInside(config.mailDataDir, row.path);
    } catch (err) {
      if (err instanceof PathEscapeError) throw new HttpError(404, "not_found");
      throw new HttpError(404, "not_found");
    }
    const bytes = await readFile(abs).catch(() => {
      throw new HttpError(404, "not_found");
    });
    if (sha256(bytes) !== sha) throw new HttpError(404, "not_found");
    return reply
      .header("content-type", safeMime(row.mime))
      .header("content-disposition", contentDisposition(sha))
      .send(bytes);
  });
}

function attachmentId(request: FastifyRequest): string {
  const sha = (request.params as { sha256?: unknown }).sha256;
  if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) throw new HttpError(404, "not_found");
  return sha;
}

function requireMessage(db: Db, id: string, viewer?: ViewerContext): StoredMessage {
  const message = getMessageForViewer(db, id, viewer);
  if (!message) throw new HttpError(404, "not_found");
  return message;
}

function readListQuery(query: unknown): {
  label?: string;
  status?: string;
  trashed?: boolean | "all";
  q?: string;
  from?: string;
  domain?: string;
  starred?: boolean;
  unread?: boolean;
  scope?: string;
  since?: number;
  until?: number;
  limit: number;
  cursorAt?: number;
  cursorId?: string;
} {
  const source = query && typeof query === "object" ? (query as Record<string, unknown>) : {};
  const label = optionalString(source.label);
  const status = optionalString(source.status);
  const trashedRaw = optionalString(source.trashed);
  let trashed: boolean | "all" | undefined;
  if (trashedRaw === "true" || trashedRaw === "1") {
    trashed = true;
  } else if (trashedRaw === "all") {
    trashed = "all";
  } else if (trashedRaw === "false" || trashedRaw === "0") {
    trashed = false;
  }
  const q = optionalString(source.q);
  const from = optionalString(source.from);
  const domain = optionalString(source.domain);
  const starredRaw = optionalString(source.starred);
  const starred = starredRaw === "true" || starredRaw === "1" ? true : undefined;
  const unreadRaw = optionalString(source.unread);
  const unread = unreadRaw === "true" || unreadRaw === "1" ? true : undefined;
  const scope = optionalString(source.scope);
  const since = optionalString(source.since);
  const until = optionalString(source.until);
  const limitRaw = optionalString(source.limit);
  const cursor = optionalString(source.cursor);
  if (label && label !== "not-legit" && !LABELS.includes(label as (typeof LABELS)[number])) throw new HttpError(400);
  if (status && !STATUSES.includes(status as (typeof STATUSES)[number])) throw new HttpError(400);
  if (q && q.length > 200) throw new HttpError(400);
  let limit = 50;
  if (limitRaw !== undefined) {
    if (!/^\d+$/.test(limitRaw)) throw new HttpError(400);
    limit = Number(limitRaw);
    if (limit < 1 || limit > 200) throw new HttpError(400);
  }
  let cursorAt: number | undefined;
  let cursorId: string | undefined;
  if (cursor) {
    const decoded = decodeCursor(cursor);
    if (!decoded) throw new HttpError(400);
    cursorAt = decoded.receivedAt;
    cursorId = decoded.id;
  }
  return {
    label,
    status,
    trashed,
    q,
    from,
    domain,
    starred,
    unread,
    scope,
    since: since === undefined ? undefined : parseTime(since),
    until: until === undefined ? undefined : parseTime(until),
    limit,
    cursorAt,
    cursorId,
  };
}

function toListItem(row: ReturnType<typeof listMessages>[number]) {
  const ai = aiSummary(row.ai_result);
  return {
    id: row.id,
    sha256: row.sha256,
    receivedAt: iso(row.received_at),
    sizeBytes: row.size_bytes,
    envelopeFrom: row.envelope_from,
    envelopeTo: parseJson(row.envelope_to),
    messageId: row.message_id,
    subject: row.subject,
    from: row.from_addr,
    domains: parseJson(row.domains),
    status: row.status,
    label: ai.label,
    read: row.read_at != null,
    starred: row.starred_at != null,
    confidence: ai.confidence,
    summary: ai.summary,
    tags: ai.tags,
    otp: ai.otp,
    otpChecked: ai.otpChecked,
    manualOverride: ai.manualOverride,
    originalLabel: ai.originalLabel,
    originalConfidence: ai.originalConfidence,
    trashedAt: row.trashed_at ? iso(row.trashed_at) : null,
  };
}

function idList(raw: string | null): string[] {
  const value = parseJson(raw);
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0).slice(0, 20);
}

function toDetail(db: Db, id: string, viewer?: ViewerContext) {
  const message = requireMessage(db, id, viewer);
  return {
    id: message.id,
    sha256: message.sha256,
    receivedAt: iso(message.received_at),
    sizeBytes: message.size_bytes,
    status: message.status,
    error: publicError(message.error),
    envelopeFrom: message.envelope_from,
    envelopeTo: parseJson(message.envelope_to),
    messageId: message.message_id,
    inReplyTo: message.in_reply_to,
    references: idList(message.ref_ids),
    subject: message.subject,
    from: message.from_addr,
    to: parseJson(message.to_addrs),
    domains: parseJson(message.domains),
    smtpMeta: parseJson(message.smtp_meta),
    authResult: parseJson(message.auth_result),
    parsed: parseJson(message.parsed),
    aiResult: parseJson(message.ai_result),
    read: message.read_at != null,
    starred: message.starred_at != null,
    trashedAt: message.trashed_at ? iso(message.trashed_at) : null,
    attachments: listMessageAttachments(db, id).map((row) => ({
      sha256: row.sha256,
      filename: row.filename,
      mime: row.mime,
      sizeBytes: row.size_bytes,
    })),
  };
}

function aiSummary(raw: string | null): {
  label: string | null;
  confidence: number | null;
  summary: string | null;
  tags: string[];
  otp: string | null;
  otpChecked: boolean;
  manualOverride: boolean;
  originalLabel: string | null;
  originalConfidence: number | null;
} {
  const value = parseJson(raw);
  if (!value || typeof value !== "object") {
    return {
      label: null,
      confidence: null,
      summary: null,
      tags: [],
      otp: null,
      otpChecked: false,
      manualOverride: false,
      originalLabel: null,
      originalConfidence: null,
    };
  }
  const record = value as Record<string, unknown>;
  const otpChecked = Object.prototype.hasOwnProperty.call(record, "otp");
  return {
    label: typeof record.label === "string" ? record.label : null,
    confidence: typeof record.confidence === "number" ? record.confidence : null,
    summary: typeof record.summary === "string" ? record.summary : null,
    tags: Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === "string") : [],
    otp: typeof record.otp === "string" && record.otp.trim() ? record.otp.trim() : null,
    otpChecked,
    manualOverride: record.manualOverride === true,
    originalLabel: typeof record.originalLabel === "string" ? record.originalLabel : null,
    originalConfidence: typeof record.originalConfidence === "number" ? record.originalConfidence : null,
  };
}
