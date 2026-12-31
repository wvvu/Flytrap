import type { FastifyInstance } from "fastify";
import { ulid } from "ulid";
import { z } from "zod";
import type { Db } from "../../db/index.js";
import { listAuditLogs, writeAudit } from "../../db/repos/audit.js";
import {
  countJobsByStatus,
  dismissJob,
  failureSummary,
  listJobsWithDetails,
  outboxIdOf,
  retryAllDeadJobs,
  retryJob,
  retryMessageJobs,
  type JobStatus,
} from "../../db/repos/jobs.js";
import { listOutboxByIds } from "../../db/repos/outbox.js";
import { recentLogs, redactSecrets } from "../../log.js";
import { type ApiContext, optionalString, requireAdmin, utcDayStart } from "../context.js";
import { HttpError, iso } from "../http.js";

const JOB_STATUSES = ["queued", "running", "done", "failed", "dead", "dismissed"] as const;

const retryMessageBody = z.object({
  messageId: z.string().regex(/^[\w-]+$/),
}).strict();

export function registerOpsRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { db, now } = ctx;

  app.get("/v1/jobs/summary", async (request) => {
    requireAdmin(request);
    return failureSummary(db);
  });

  app.get("/v1/jobs/count", async (request) => {
    requireAdmin(request);
    const query = request.query as Record<string, unknown>;
    const status = optionalString(query.status) ?? "dead";
    if (!JOB_STATUSES.includes(status as JobStatus)) throw new HttpError(400);
    return { status, count: countJobsByStatus(db, status as JobStatus) };
  });

  app.get("/v1/jobs", async (request) => {
    requireAdmin(request);
    const query = request.query as Record<string, unknown>;
    const status = optionalString(query.status);
    const scope = optionalString(query.scope);
    const limit = typeof query.limit === "string" ? Number.parseInt(query.limit, 10) : undefined;
    if (scope && scope !== "open" && scope !== "retrying" && scope !== "stopped") throw new HttpError(400);
    if (status && !JOB_STATUSES.includes(status as JobStatus) && status !== "all") throw new HttpError(400);
    const rows = listJobsWithDetails(db, {
      status,
      scope: scope === "open" || scope === "retrying" || scope === "stopped" ? scope : null,
      limit,
    });
    const sent = new Map(
      listOutboxByIds(
        db,
        rows.flatMap((row) => {
          if (row.type !== "send") return [];
          const id = outboxIdOf(row.payload);
          return id ? [id] : [];
        }),
      ).map((row) => [row.id, row] as const),
    );
    return {
      items: rows.map((row) => {
        const letter = row.type === "send" ? sent.get(outboxIdOf(row.payload) ?? "") : undefined;
        return {
          id: row.id,
          type: row.type,
          messageId: row.message_id,
          messageSubject: row.message_subject ?? letter?.subject ?? null,
          messageFrom: row.message_from ?? letter?.from_addr ?? null,
          messageTo: row.message_to ? envelopeList(row.message_to) : envelopeList(letter?.to_addrs ?? null),
          status: row.status,
          attempts: row.attempts,
          maxAttempts: row.max_attempts,
          runAfter: iso(row.run_after),
          lastError: row.last_error,
          createdAt: iso(row.created_at),
          updatedAt: iso(row.updated_at),
        };
      }),
    };
  });

  app.post("/v1/jobs/retry-message", async (request, reply) => {
    requireAdmin(request);
    const body = retryMessageBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const count = retryMessageJobs(db, body.data.messageId, now());
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "retry_message_jobs",
      target: body.data.messageId,
      detail: `count=${count}`,
    });
    return reply.send({ ok: true, count });
  });

  app.post("/v1/jobs/:id/retry", async (request, reply) => {
    requireAdmin(request);
    const params = request.params as Record<string, string>;
    const id = params.id;
    if (!id) throw new HttpError(400);
    const ok = retryJob(db, id, now());
    if (!ok) throw new HttpError(404, "not_found");
    writeAudit(db, { id: ulid(), at: now(), actor: request.session.user ?? "unknown", action: "retry_job", target: id });
    return reply.send({ ok: true, retried: id });
  });

  app.post("/v1/jobs/:id/dismiss", async (request, reply) => {
    requireAdmin(request);
    const params = request.params as Record<string, string>;
    const id = params.id;
    if (!id) throw new HttpError(400);
    const ok = dismissJob(db, id, now());
    if (!ok) throw new HttpError(404, "not_found");
    writeAudit(db, { id: ulid(), at: now(), actor: request.session.user ?? "unknown", action: "dismiss_job", target: id });
    return reply.send({ ok: true, dismissed: id });
  });

  app.post("/v1/jobs/retry-all", async (request, reply) => {
    requireAdmin(request);
    const count = retryAllDeadJobs(db, now());
    writeAudit(db, { id: ulid(), at: now(), actor: request.session.user ?? "unknown", action: "retry_all_dead", detail: `count=${count}` });
    return reply.send({ ok: true, count });
  });

  app.get("/v1/logs", async (request) => {
    requireAdmin(request);
    return { lines: recentLogs().map(redactSecrets) };
  });

  app.get("/v1/audit", async (request) => {
    requireAdmin(request);
    const query = request.query as Record<string, unknown>;
    const actor = optionalString(query.actor);
    const action = optionalString(query.action);
    const limitRaw = optionalString(query.limit);
    let limit = 80;
    if (limitRaw !== undefined) {
      if (!/^\d+$/.test(limitRaw)) throw new HttpError(400);
      limit = Number(limitRaw);
    }
    return {
      items: listAuditLogs(db, { limit, actor, action }).map((row) => ({
        id: row.id,
        at: iso(row.at),
        actor: row.actor,
        action: row.action,
        target: row.target,
        detail: row.detail ? redactSecrets(row.detail) : null,
      })),
    };
  });

  app.get("/v1/stats", async (request) => {
    requireAdmin(request);
    const start = utcDayStart(now());
    return {
      today: countLabels(db, start),
      total: countLabels(db, null),
      daily: dailySeries(db, start - 13 * 86_400_000, 14),
    };
  });
}

function envelopeList(raw: string | null): string {
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string").join(", ");
    }
  } catch {
    return raw;
  }
  return raw;
}

function dailySeries(
  db: Db,
  startMs: number,
  days: number,
): Array<{ day: string; total: number; labels: Record<string, number> }> {
  const rows = db
    .prepare(
      `SELECT (received_at / 86400000) AS day_index,
              COALESCE(json_extract(ai_result, '$.label'), 'unlabeled') AS label,
              COUNT(*) AS n
       FROM messages
       WHERE received_at >= ?
       GROUP BY 1, 2`,
    )
    .all(startMs) as Array<{ day_index: number; label: string; n: number }>;
  const byDay = new Map<string, Record<string, number>>();
  for (let i = 0; i < days; i += 1) {
    byDay.set(new Date(startMs + i * 86_400_000).toISOString().slice(0, 10), {});
  }
  for (const row of rows) {
    const day = new Date(row.day_index * 86_400_000).toISOString().slice(0, 10);
    const bucket = byDay.get(day);
    if (!bucket) continue;
    bucket[row.label] = row.n;
  }
  return [...byDay].map(([day, labels]) => ({
    day,
    total: Object.values(labels).reduce((sum, n) => sum + n, 0),
    labels,
  }));
}

function countLabels(db: Db, since: number | null): Record<string, number> {
  const rows = (
    since === null
      ? db.prepare("SELECT json_extract(ai_result, '$.label') AS label, COUNT(*) AS n FROM messages GROUP BY 1").all()
      : db
          .prepare("SELECT json_extract(ai_result, '$.label') AS label, COUNT(*) AS n FROM messages WHERE received_at >= ? GROUP BY 1")
          .all(since)
  ) as Array<{ label: string | null; n: number }>;
  const out: Record<string, number> = {};
  for (const row of rows) out[row.label ?? "unlabeled"] = row.n;
  return out;
}
