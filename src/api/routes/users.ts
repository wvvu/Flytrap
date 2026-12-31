import type { FastifyInstance, FastifyRequest } from "fastify";
import { ulid } from "ulid";
import { z } from "zod";
import type { Config } from "../../config.js";
import type { Db } from "../../db/index.js";
import { writeAudit } from "../../db/repos/audit.js";
import { clearResetSeal, readAcceptDomains } from "../../db/repos/settings.js";
import {
  allocateMailbox,
  createUser,
  deleteUser,
  getUserById,
  listUserMailboxes,
  listUsersWithDetails,
  OWNER_USER_ID,
  revokeMailbox,
  updateUser,
  updateUserMailbox,
  updateUserPassword,
  UserError,
} from "../../db/repos/users.js";
import { type ApiContext, requireAdmin, routeId, utcDayStart } from "../context.js";
import { HttpError, iso } from "../http.js";
import { hashPassword } from "../password.js";
import { clearUserSessions } from "../session-store.js";

const createUserBody = z.object({
  username: z.string().min(2).max(128),
  password: z.string().min(8).max(200),
  displayName: z.string().max(40).nullable().optional(),
  recoveryEmail: z.string().max(254).nullable().optional(),
  role: z.enum(["admin", "member"]).optional(),
  quotaSendPerDay: z.number().int().min(0).max(10_000).optional(),
  notes: z.string().max(500).nullable().optional(),
  initialMailbox: z.object({
    localpart: z.string().min(1).max(64),
    domain: z.string().min(1).max(253),
    displayName: z.string().max(40).nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
    canSend: z.boolean().optional(),
  }).strict().nullable().optional(),
}).strict();

const updateUserBody = z.object({
  displayName: z.string().max(40).nullable().optional(),
  recoveryEmail: z.string().max(254).nullable().optional(),
  role: z.enum(["admin", "member"]).optional(),
  status: z.enum(["active", "disabled"]).optional(),
  quotaSendPerDay: z.number().int().min(0).max(10_000).optional(),
  notes: z.string().max(500).nullable().optional(),
}).strict();

const adminSetPasswordBody = z.object({
  next: z.string().min(8).max(200),
}).strict();

const allocateMailboxBody = z.object({
  localpart: z.string().min(1).max(64),
  domain: z.string().min(1).max(253),
  displayName: z.string().max(40).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  canSend: z.boolean().optional(),
}).strict();

const updateMailboxBody = z.object({
  displayName: z.string().max(40).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  canSend: z.boolean().optional(),
}).strict();

export function registerUserRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { config, db, now } = ctx;

  app.get("/v1/users", async (request) => {
    requireAdmin(request);
    return {
      items: listUsersWithDetails(db, utcDayStart(now())).map(presentPublicUser),
    };
  });

  app.post("/v1/users", async (request, reply) => {
    requireAdmin(request);
    const rawBody =
      typeof request.body === "object" && request.body !== null ? (request.body as Record<string, unknown>) : null;
    if (rawBody?.password === "admin") throw new HttpError(400, "password_too_weak");
    const body = createUserBody.safeParse(request.body);
    if (!body.success) {
      const firstField = body.error.issues[0]?.path[0];
      if (firstField === "initialMailbox") throw new HttpError(400, "invalid_initial_mailbox");
      if (firstField === "username") throw new HttpError(400, "invalid_username");
      if (firstField === "password") throw new HttpError(400, "invalid_password");
      throw new HttpError(400);
    }
    if (body.data.role === "admin" && !sessionIsOwner(request)) {
      throw new HttpError(403, "only_owner_can_grant_admin");
    }
    const at = now();
    if (body.data.initialMailbox) requireAcceptDomain(db, config, body.data.initialMailbox.domain);
    const passwordHash = await hashPassword(body.data.password);
    try {
      const created = createUser(
        db,
        {
          username: body.data.username,
          passwordHash,
          displayName: body.data.displayName,
          recoveryEmail: body.data.recoveryEmail,
          role: body.data.role,
          quotaSendPerDay: body.data.quotaSendPerDay,
          notes: body.data.notes,
          reservedUsername: config.apiUsername,
          initialMailbox: body.data.initialMailbox ?? null,
        },
        at,
        utcDayStart(at),
      );
      writeAudit(db, {
        id: ulid(),
        at,
        actor: request.session.user ?? "admin",
        action: "user_create",
        target: created.username,
        detail: `role=${created.role} boxes=${created.mailboxes.length}`,
      });
      return reply.code(201).send({ ok: true, user: presentPublicUser(created) });
    } catch (err) {
      if (err instanceof UserError) {
        if (err.code === "conflict") throw new HttpError(409, err.message);
        throw new HttpError(400, err.message);
      }
      throw err;
    }
  });

  app.patch("/v1/users/:id", async (request, reply) => {
    requireAdmin(request);
    const targetId = routeId(request);
    if (targetId === OWNER_USER_ID) throw new HttpError(400);
    const existing = getUserById(db, targetId);
    if (!existing) throw new HttpError(404, "not_found");
    rejectAdminTarget(request, existing, true);
    const body = updateUserBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    if (body.data.role === "admin" && existing.role !== "admin" && !sessionIsOwner(request)) {
      throw new HttpError(403, "only_owner_can_grant_admin");
    }
    if (body.data.status === "disabled" && request.session.userId === existing.id) {
      throw new HttpError(400, "cannot_disable_self");
    }
    const at = now();
    try {
      const updated = updateUser(db, targetId, body.data, at, utcDayStart(at));
      if (body.data.status === "disabled" || (body.data.role !== undefined && body.data.role !== existing.role)) {
        clearUserSessions(db, targetId, updated.username);
      }
      writeAudit(db, {
        id: ulid(),
        at,
        actor: request.session.user ?? "admin",
        action: "user_update",
        target: updated.username,
        detail: `role=${updated.role} status=${updated.status}`,
      });
      return reply.send({ ok: true, user: presentPublicUser(updated) });
    } catch (err) {
      if (err instanceof UserError) {
        if (err.code === "not_found") throw new HttpError(404, "not_found");
        throw new HttpError(400, err.message);
      }
      throw err;
    }
  });

  app.put("/v1/users/:id/password", async (request, reply) => {
    requireAdmin(request);
    const targetId = routeId(request);
    const user = getUserById(db, targetId);
    if (!user) throw new HttpError(404, "not_found");
    rejectAdminTarget(request, user, true);
    const rawBody =
      typeof request.body === "object" && request.body !== null ? (request.body as Record<string, unknown>) : null;
    if (rawBody?.next === "admin") throw new HttpError(400, "password_too_weak");
    const body = adminSetPasswordBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400, "invalid_password");
    const at = now();
    updateUserPassword(db, targetId, await hashPassword(body.data.next), at);
    clearResetSeal(db, targetId);
    clearUserSessions(db, targetId, user.username);
    writeAudit(db, {
      id: ulid(),
      at,
      actor: request.session.user ?? "admin",
      action: "user_password_reset",
      target: user.username,
    });
    return reply.send({ ok: true });
  });

  app.post("/v1/users/:id/sessions/revoke", async (request, reply) => {
    requireAdmin(request);
    const targetId = routeId(request);
    if (targetId === OWNER_USER_ID) throw new HttpError(400);
    const user = getUserById(db, targetId);
    if (!user) throw new HttpError(404, "not_found");
    rejectAdminTarget(request, user, false);
    const count = clearUserSessions(db, targetId, user.username);
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "admin",
      action: "user_sessions_revoke",
      target: user.username,
      detail: `count=${count}`,
    });
    return reply.send({ ok: true, count });
  });

  app.delete("/v1/users/:id", async (request, reply) => {
    requireAdmin(request);
    const targetId = routeId(request);
    if (targetId === OWNER_USER_ID) throw new HttpError(400);
    if (targetId === request.session.userId) throw new HttpError(400, "cannot_delete_self");
    const user = getUserById(db, targetId);
    if (!user) throw new HttpError(404, "not_found");
    rejectAdminTarget(request, user, false);
    deleteUser(db, targetId);
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "admin",
      action: "user_delete",
      target: user.username,
    });
    return reply.send({ ok: true });
  });

  app.post("/v1/users/:id/mailboxes", async (request, reply) => {
    requireAdmin(request);
    const targetId = routeId(request);
    const target = getUserById(db, targetId);
    if (!target) throw new HttpError(404, "not_found");
    rejectAdminTarget(request, target, true);
    const body = allocateMailboxBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    requireAcceptDomain(db, config, body.data.domain);
    const at = now();
    try {
      const box = allocateMailbox(
        db,
        {
          userId: targetId,
          localpart: body.data.localpart,
          domain: body.data.domain,
          displayName: body.data.displayName,
          notes: body.data.notes,
          canSend: body.data.canSend,
        },
        at,
      );
      writeAudit(db, {
        id: ulid(),
        at,
        actor: request.session.user ?? "admin",
        action: "mailbox_allocate",
        target: box.address,
        detail: `user=${targetId}`,
      });
      return reply.code(201).send({ ok: true, mailbox: presentMailbox(box) });
    } catch (err) {
      if (err instanceof UserError) {
        if (err.code === "not_found") throw new HttpError(404, "not_found");
        if (err.code === "conflict") throw new HttpError(409, err.message);
        throw new HttpError(400, err.message);
      }
      throw err;
    }
  });

  app.patch("/v1/users/:id/mailboxes/:mailboxId", async (request, reply) => {
    const params = request.params as { id?: string; mailboxId?: string };
    const targetId = params.id ?? "";
    const mailboxId = params.mailboxId ?? "";
    if (!/^[\w-]+$/.test(targetId) || !/^[\w-]+$/.test(mailboxId)) {
      throw new HttpError(404, "not_found");
    }
    const body = updateMailboxBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const isAdmin = request.session.role === "admin";
    const isSelf = request.session.userId === targetId;
    if (!isAdmin && (!isSelf || body.data.canSend !== undefined)) {
      throw new HttpError(403, "forbidden");
    }
    if (isAdmin && !isSelf) {
      const target = getUserById(db, targetId);
      if (target) rejectAdminTarget(request, target, false);
    }
    try {
      const updated = updateUserMailbox(db, targetId, mailboxId, body.data);
      writeAudit(db, {
        id: ulid(),
        at: now(),
        actor: request.session.user ?? "unknown",
        action: "mailbox_update",
        target: updated.address,
      });
      return reply.send({ ok: true, mailbox: presentMailbox(updated) });
    } catch (err) {
      if (err instanceof UserError) {
        throw new HttpError(err.code === "not_found" ? 404 : 400);
      }
      throw err;
    }
  });

  app.delete("/v1/users/:id/mailboxes/:mailboxId", async (request, reply) => {
    requireAdmin(request);
    const params = request.params as { id?: string; mailboxId?: string };
    const targetId = params.id ?? "";
    const mailboxId = params.mailboxId ?? "";
    if (!/^[\w-]+$/.test(targetId) || !/^[\w-]+$/.test(mailboxId)) {
      throw new HttpError(404, "not_found");
    }
    const target = getUserById(db, targetId);
    if (!target) throw new HttpError(404, "not_found");
    rejectAdminTarget(request, target, true);
    const ok = revokeMailbox(db, targetId, mailboxId);
    if (!ok) throw new HttpError(404, "not_found");
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "admin",
      action: "mailbox_revoke",
      target: mailboxId,
      detail: `user=${targetId}`,
    });
    return reply.send({ ok: true });
  });
}

function requireAcceptDomain(db: Db, config: Config, domain: string): void {
  const normalized = domain.trim().toLowerCase().replace(/\.$/, "");
  const known = readAcceptDomains(db, config.acceptDomains);
  const allowedSms = Boolean(config.smsIngestToken) && normalized === config.smsDomain;
  if (!known.includes(normalized) && !allowedSms) {
    throw new HttpError(400, "domain is not accepted");
  }
}

function sessionIsOwner(request: FastifyRequest): boolean {
  return request.session.userId === OWNER_USER_ID;
}

function rejectAdminTarget(
  request: FastifyRequest,
  target: { id: string; role: string },
  allowSelf: boolean,
): void {
  if (target.role !== "admin" || sessionIsOwner(request)) return;
  if (allowSelf && request.session.userId === target.id) return;
  throw new HttpError(403, "only_owner_can_manage_admin");
}

function presentMailbox(box: ReturnType<typeof listUserMailboxes>[number]) {
  return {
    id: box.id,
    userId: box.userId,
    localpart: box.localpart,
    domain: box.domain,
    address: box.address,
    displayName: box.displayName,
    notes: box.notes,
    canSend: box.canSend,
    dkimSigned: box.dkimSigned,
    createdAt: iso(box.createdAt),
  };
}

function presentPublicUser(user: ReturnType<typeof listUsersWithDetails>[number]) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    recoveryEmail: user.recoveryEmail,
    role: user.role,
    status: user.status,
    quotaSendPerDay: user.quotaSendPerDay,
    notes: user.notes,
    lastLoginAt: user.lastLoginAt === null ? null : iso(user.lastLoginAt),
    createdAt: iso(user.createdAt),
    updatedAt: iso(user.updatedAt),
    mailboxes: user.mailboxes.map(presentMailbox),
    stats: user.stats,
  };
}
