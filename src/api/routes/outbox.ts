import type { FastifyInstance } from "fastify";
import PostalMime from "postal-mime";
import { ulid } from "ulid";
import { z } from "zod";
import { writeAudit } from "../../db/repos/audit.js";
import { deleteDkimKey, listDkimPublic, saveDkimKey } from "../../db/repos/dkim-keys.js";
import { retryOutboxJob } from "../../db/repos/jobs.js";
import { findMailboxHistory, listMailboxHistory, upsertMailboxHistory } from "../../db/repos/mailbox-history.js";
import {
  canViewerAccessOutbox,
  countUserOutboxSince,
  getOutbox,
  listOutbox,
} from "../../db/repos/outbox.js";
import { readOwnerProfile } from "../../db/repos/settings.js";
import {
  canMemberSendFrom,
  findSenderDisplayNameForUser,
  findWinningAllocation,
  getUserById,
  listUserMailboxes,
  OWNER_USER_ID,
  updateUserMailbox,
  UserError,
} from "../../db/repos/users.js";
import { readRaw } from "../../ingest/read-raw.js";
import { normalizeAddress, OutboundError } from "../../mail/address.js";
import { rfc822HeaderBlock } from "../../mail/headers.js";
import { submitOutbox } from "../../mail/submit.js";
import { PathEscapeError } from "../../paths.js";
import { type ApiContext, optionalString, parseTime, requireAdmin, routeId, utcDayStart, viewerOf } from "../context.js";
import { contentDisposition, HttpError, iso, parseJson } from "../http.js";

const DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const sendAttachmentSchema = z.object({
  filename: z.string().min(1).max(200),
  contentType: z.string().max(120).optional(),
  contentBase64: z.string().min(1).max(15_000_000),
}).strict();

const sendBody = z.object({
  from: z.string().min(3).max(254),
  to: z.array(z.string().min(3).max(254)).min(1).max(20),
  cc: z.array(z.string().min(3).max(254)).max(20).optional(),
  bcc: z.array(z.string().min(3).max(254)).max(20).optional(),
  subject: z.string().max(200).optional(),
  text: z.string().max(100_000).optional(),
  inReplyTo: z.string().max(300).optional(),
  references: z.array(z.string().max(300)).max(20).optional(),
  attachments: z.array(sendAttachmentSchema).max(5).optional(),
}).strict();

const dkimBody = z.object({
  domain: z.string().min(1).max(253),
  selector: z.string().min(1).max(63).optional(),
  algorithm: z.enum(["rsa", "ed25519"]).optional(),
}).strict();

const dkimRemoveBody = z.object({
  domain: z.string().min(1).max(253),
  selector: z.string().min(1).max(63),
}).strict();

const historyBody = z.object({
  domain: z.string().min(1).max(253),
  localpart: z.string().min(1).max(64),
  firstSeen: z.union([z.string(), z.number(), z.null()]).optional(),
  lastSeen: z.union([z.string(), z.number(), z.null()]).optional(),
  source: z.string().max(32).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  displayName: z.string().max(40).nullable().optional(),
}).strict();

export function registerOutboxRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { config, db, codec, now } = ctx;

  app.get("/v1/dkim", async (request) => {
    requireAdmin(request);
    return { items: listDkimPublic(db) };
  });

  app.post("/v1/dkim", async (request, reply) => {
    requireAdmin(request);
    const body = dkimBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    let saved;
    try {
      saved = saveDkimKey(db, body.data.domain, body.data.selector, now(), body.data.algorithm);
    } catch (err) {
      if (err instanceof OutboundError) throw new HttpError(400);
      throw err;
    }
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "dkim_generate",
      target: `${saved.selector}._domainkey.${saved.domain}`,
      detail: saved.algorithm,
    });
    return reply.send({ ok: true, ...saved });
  });

  app.post("/v1/dkim/remove", async (request, reply) => {
    requireAdmin(request);
    const body = dkimRemoveBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    let removed = false;
    try {
      removed = deleteDkimKey(db, body.data.domain, body.data.selector);
    } catch (err) {
      if (err instanceof OutboundError) throw new HttpError(400);
      throw err;
    }
    if (!removed) throw new HttpError(404, "not_found");
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "dkim_remove",
      target: `${body.data.selector}._domainkey.${body.data.domain}`,
    });
    return reply.send({ ok: true });
  });

  app.get("/v1/outbox", async (request) => {
    const query = request.query as Record<string, unknown>;
    const limitRaw = optionalString(query.limit);
    const scope = optionalString(query.scope);
    let limit = 30;
    if (limitRaw !== undefined) {
      if (!/^\d+$/.test(limitRaw)) throw new HttpError(400);
      limit = Number(limitRaw);
      if (limit < 1 || limit > 100) throw new HttpError(400);
    }
    const viewer = viewerOf(request, scope);
    return { items: listOutbox(db, limit, viewer).map(presentOutbox) };
  });

  app.get("/v1/outbox/:id/raw", async (request, reply) => {
    const row = getOutbox(db, routeId(request));
    if (!row || !canViewerAccessOutbox(row, viewerOf(request, "allIfAdmin"))) {
      throw new HttpError(404, "not_found");
    }
    let bytes: Buffer;
    try {
      bytes = await readRaw(config.mailDataDir, row.raw_path, codec, row.sha256);
    } catch (err) {
      if (err instanceof PathEscapeError) throw new HttpError(404, "not_found");
      throw new HttpError(404, "not_found");
    }
    return reply
      .header("content-type", "message/rfc822")
      .header("content-disposition", contentDisposition(`${row.sha256}.eml`))
      .send(bytes);
  });

  app.get("/v1/outbox/:id", async (request) => {
    const row = getOutbox(db, routeId(request));
    if (!row || !canViewerAccessOutbox(row, viewerOf(request, "allIfAdmin"))) {
      throw new HttpError(404, "not_found");
    }
    let text = "";
    let headers = "";
    try {
      const bytes = await readRaw(config.mailDataDir, row.raw_path, codec, row.sha256);
      const email = await PostalMime.parse(bytes);
      text = email.text ?? "";
      if (text.length > 100_000) text = text.slice(0, 100_000);
      headers = rfc822HeaderBlock(bytes);
    } catch (err) {
      if (err instanceof PathEscapeError) throw new HttpError(404, "not_found");
    }
    return { ...presentOutbox(row), text, headers };
  });

  app.post("/v1/outbox/:id/retry", async (request, reply) => {
    const id = routeId(request);
    const row = getOutbox(db, id);
    if (!row || !canViewerAccessOutbox(row, viewerOf(request, "allIfAdmin"))) {
      throw new HttpError(404, "not_found");
    }
    const ok = retryOutboxJob(db, id, now());
    if (!ok) throw new HttpError(404, "not_found");
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "send_retry",
      target: id,
    });
    return reply.send({ ok: true });
  });

  app.post("/v1/outbox", {
    bodyLimit: 16 * 1024 * 1024,
    config: { rateLimit: { max: 30, timeWindow: "10 minutes" } },
  }, async (request, reply) => {
    const body = sendBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);

    const normalizedFrom = normalizeAddress(body.data.from);
    if (!normalizedFrom) throw new HttpError(400);

    const userId = request.session.userId ?? OWNER_USER_ID;
    const role = request.session.role ?? "admin";
    const currentNow = now();

    if (userId !== OWNER_USER_ID && !canMemberSendFrom(db, userId, normalizedFrom)) {
      throw new HttpError(403, "forbidden");
    }
    if (role !== "admin") {
      const member = getUserById(db, userId);
      const dailyLimit = member?.quota_send_per_day ?? 100;
      const sentToday = countUserOutboxSince(db, userId, utcDayStart(currentNow));
      if (sentToday >= dailyLimit) {
        throw new HttpError(429, "rate_limited");
      }
    }

    try {
      let fromName = findSenderDisplayNameForUser(db, userId, normalizedFrom);
      if (!fromName && role === "admin") {
        const atIdx = normalizedFrom.lastIndexOf("@");
        const history =
          atIdx > 0
            ? findMailboxHistory(db, normalizedFrom.slice(atIdx + 1), normalizedFrom.slice(0, atIdx))
            : undefined;
        fromName = history?.display_name ?? readOwnerProfile(db).displayName ?? undefined;
      }

      const queued = await submitOutbox(
        { db, dataDir: config.mailDataDir, codec, acceptDomains: config.acceptDomains, now },
        { ...body.data, from: normalizedFrom, fromName, userId },
      );
      writeAudit(db, {
        id: ulid(),
        at: currentNow,
        actor: request.session.user ?? "unknown",
        action: "send_queue",
        target: queued.id,
        detail: `dkim=${queued.dkim} known=${queued.domainKnown}`,
      });
      return reply.code(202).send(queued);
    } catch (err) {
      if (err instanceof OutboundError) throw new HttpError(400);
      throw err;
    }
  });

  app.get("/v1/mailbox-history", async (request) => {
    const role = request.session.role ?? "admin";
    const userId = request.session.userId ?? OWNER_USER_ID;
    if (role !== "admin") {
      const boxes = listUserMailboxes(db, userId);
      return {
        items: boxes.map((box) => ({
          id: box.id,
          domain: box.domain,
          localpart: box.localpart,
          firstSeen: iso(box.createdAt),
          lastSeen: null,
          source: "allocated",
          notes: box.notes,
          displayName: box.displayName,
        })),
      };
    }

    const query = request.query as Record<string, unknown>;
    const domain = optionalString(query.domain);
    const localpart = optionalString(query.localpart);
    return {
      items: listMailboxHistory(db, {
        domain: domain?.toLowerCase(),
        localpart: localpart?.toLowerCase(),
      }).map(toHistory),
    };
  });

  app.post("/v1/mailbox-history", async (request, reply) => {
    const body = historyBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const domain = body.data.domain.trim().toLowerCase().replace(/\.$/, "");
    const localpart = body.data.localpart.trim().toLowerCase();
    const role = request.session.role ?? "admin";
    const userId = request.session.userId ?? OWNER_USER_ID;

    if (role !== "admin") {
      const matched = findWinningAllocation(db, `${localpart}@${domain}`);
      if (!matched || matched.user_id !== userId) {
        throw new HttpError(403, "forbidden");
      }
      try {
        updateUserMailbox(db, userId, matched.id, {
          displayName: body.data.displayName,
          notes: body.data.notes,
        });
      } catch (err) {
        if (err instanceof UserError) throw new HttpError(400);
        throw err;
      }
      return reply.code(201).send({ ok: true });
    }

    if (!DOMAIN_RE.test(domain) || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/.test(localpart)) {
      throw new HttpError(400);
    }
    upsertMailboxHistory(db, {
      domain,
      localpart,
      firstSeen: optionalTime(body.data.firstSeen),
      lastSeen: optionalTime(body.data.lastSeen),
      source: body.data.source ?? null,
      notes: body.data.notes ?? null,
      displayName: body.data.displayName,
    });
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "mailbox_history_upsert",
      target: `${localpart}@${domain}`,
    });
    return reply.code(201).send({ ok: true });
  });
}

function presentOutbox(row: NonNullable<ReturnType<typeof getOutbox>>) {
  return {
    id: row.id,
    from: row.from_addr,
    to: parseJson(row.to_addrs),
    subject: row.subject,
    status: row.status,
    domainKnown: row.domain_known === 1,
    dkim: row.dkim_selector ? "signed" : "none",
    selector: row.dkim_selector,
    error: row.error,
    userId: row.user_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function optionalTime(value: string | number | null | undefined): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string") return parseTime(value);
  throw new HttpError(400);
}

function toHistory(row: {
  domain: string;
  localpart: string;
  first_seen: number | null;
  last_seen: number | null;
  source: string | null;
  notes: string | null;
  display_name: string | null;
}) {
  return {
    domain: row.domain,
    localpart: row.localpart,
    firstSeen: row.first_seen === null ? null : iso(row.first_seen),
    lastSeen: row.last_seen === null ? null : iso(row.last_seen),
    source: row.source,
    notes: row.notes,
    displayName: row.display_name,
  };
}
