import type { FastifyInstance } from "fastify";
import { ulid } from "ulid";
import { z } from "zod";
import type { Config } from "../../config.js";
import type { Db } from "../../db/index.js";
import { writeAudit } from "../../db/repos/audit.js";
import { listDkimPublic } from "../../db/repos/dkim-keys.js";
import { countUserOutboxSince } from "../../db/repos/outbox.js";
import {
  clearResetSeal,
  readAcceptDomains,
  readOwnerProfile,
  readPasswordHash,
  readResetSeal,
  saveOwnerProfile,
  savePasswordHash,
  saveResetSeal,
  SettingsError,
} from "../../db/repos/settings.js";
import {
  findUserByUsername,
  findUserForPasswordReset,
  getUserById,
  hasAnyUsers,
  listUserMailboxes,
  OWNER_USER_ID,
  touchUserLogin,
  updateUser,
  updateUserPassword,
  UserError,
} from "../../db/repos/users.js";
import { normalizeAddress } from "../../mail/address.js";
import { submitOutbox } from "../../mail/submit.js";
import { type ApiContext, utcDayStart } from "../context.js";
import { actorName, HttpError } from "../http.js";
import {
  hashPassword,
  loginOk,
  makeResetCode,
  passwordMatches,
  RESET_MAX_ATTEMPTS,
  RESET_RESEND_MS,
  resetCodeOk,
  sameAccount,
  sealResetCode,
} from "../password.js";
import { clearSessions, clearUserSessions, clearUserSessionsExcept } from "../session-store.js";

const loginBody = z.object({
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(512),
}).strict();

const profileBody = z.object({
  displayName: z.string().max(40).nullable().optional(),
  recoveryEmail: z.string().max(254).nullable().optional(),
}).strict();

const passwordBody = z.object({
  current: z.string().min(1).max(200),
  next: z.string().min(8).max(200),
}).strict();

const resetRequestBody = z.object({
  email: z.string().min(1).max(254),
}).strict();

const resetBody = z.object({
  email: z.string().min(1).max(254),
  code: z.string().min(1).max(16),
  next: z.string().min(8).max(200),
}).strict();

export function registerAuthRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { config, db, codec, now, appVersion } = ctx;

  app.post("/v1/login", { config: { rateLimit: { max: 5, timeWindow: "5 minutes" } } }, async (request, reply) => {
    const body = loginBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);

    const typedUser = body.data.username.trim();
    const isOwnerMatch =
      typedUser === config.apiUsername ||
      (config.apiUsername.includes("@") && typedUser.toLowerCase() === config.apiUsername.toLowerCase());

    if (isOwnerMatch) {
      const ok = await loginOk(
        config.apiUsername,
        body.data.password,
        config.apiUsername,
        config.apiPassword ?? "",
        readPasswordHash(db),
      );
      if (!ok) {
        writeAudit(db, { id: ulid(), at: now(), actor: actorName(typedUser), action: "login_failed" });
        throw new HttpError(401, "unauthorized");
      }
      await request.session.regenerate();
      request.session.user = config.apiUsername;
      request.session.userId = OWNER_USER_ID;
      request.session.role = "admin";
      writeAudit(db, { id: ulid(), at: now(), actor: config.apiUsername, action: "login" });
      return reply.send({ user: config.apiUsername });
    }

    const member = findUserByUsername(db, typedUser);
    if (!member || member.status !== "active" || !(await passwordMatches(body.data.password, member.password_hash))) {
      writeAudit(db, { id: ulid(), at: now(), actor: actorName(typedUser), action: "login_failed" });
      throw new HttpError(401, "unauthorized");
    }

    const at = now();
    touchUserLogin(db, member.id, at);
    await request.session.regenerate();
    request.session.user = member.username;
    request.session.userId = member.id;
    request.session.role = member.role;
    writeAudit(db, { id: ulid(), at, actor: member.username, action: "login" });
    return reply.send({ user: member.username });
  });

  app.post("/v1/password/forgot", { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } }, async (request, reply) => {
    const body = resetRequestBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const email = normalizeAddress(body.data.email);
    if (email) {
      const targetId = resolveResetTargetId(db, config, email);
      if (targetId) {
        const at = now();
        const current = readResetSeal(db, targetId);
        const cooling =
          current &&
          current.attempts < RESET_MAX_ATTEMPTS &&
          at < current.expiresAt &&
          at < current.sentAt + RESET_RESEND_MS;
        if (!cooling) {
          const code = makeResetCode();
          const acceptList = readAcceptDomains(db, config.acceptDomains);
          const from = normalizeAddress(`noreply@${acceptList[0] ?? config.acceptDomains[0] ?? ""}`);
          if (from) {
            try {
              await submitOutbox(
                { db, dataDir: config.mailDataDir, codec, acceptDomains: config.acceptDomains, now },
                {
                  from,
                  to: [email],
                  subject: "登录验证码",
                  text: `验证码 ${code}\n\n10 分钟内有效。\n`,
                },
              );
              saveResetSeal(db, { ...sealResetCode(code, at), target: targetId }, at, targetId);
              writeAudit(db, { id: ulid(), at, actor: email, action: "password_reset_sent" });
            } catch (err) {
              request.log.error(
                { err: err instanceof Error ? err.name : "password reset send failed" },
                "password reset send failed",
              );
            }
          }
        }
      }
    }
    return reply.send({ ok: true });
  });

  app.post("/v1/password/reset", { config: { rateLimit: { max: 20, timeWindow: "15 minutes" } } }, async (request, reply) => {
    const body = resetBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    if (body.data.next === "admin") throw new HttpError(400);
    const email = normalizeAddress(body.data.email);
    const at = now();
    const targetId = email ? resolveResetTargetId(db, config, email) : null;
    const seal = targetId ? readResetSeal(db, targetId) : null;
    const verdict = seal ? resetCodeOk(body.data.code, seal, at) : { ok: false as const, seal: null };
    if (!verdict.ok || !targetId) {
      if (targetId && !verdict.ok) {
        if (verdict.seal) saveResetSeal(db, verdict.seal, at, targetId);
        else if (seal) clearResetSeal(db, targetId);
        writeAudit(db, { id: ulid(), at, actor: actorName(email ?? ""), action: "password_reset_failed" });
      }
      throw new HttpError(401, "unauthorized");
    }

    if (targetId === OWNER_USER_ID) {
      const nextHash = await hashPassword(body.data.next);
      db.transaction(() => {
        savePasswordHash(db, nextHash, at);
        clearResetSeal(db, OWNER_USER_ID);
        clearSessions(db);
        writeAudit(db, { id: ulid(), at, actor: email ?? config.apiUsername, action: "password_reset" });
      })();
    } else {
      const user = getUserById(db, targetId);
      if (!user || user.status !== "active") throw new HttpError(401, "unauthorized");
      const nextHash = await hashPassword(body.data.next);
      db.transaction(() => {
        updateUserPassword(db, targetId, nextHash, at);
        clearResetSeal(db, targetId);
        clearUserSessions(db, targetId, user.username);
        writeAudit(db, { id: ulid(), at, actor: user.username, action: "password_reset" });
      })();
    }
    return reply.send({ ok: true });
  });

  app.post("/v1/logout", async (request, reply) => {
    const actor = request.session.user ?? "unknown";
    writeAudit(db, { id: ulid(), at: now(), actor, action: "logout" });
    await request.session.destroy();
    return reply.send({ ok: true });
  });

  app.get("/v1/me", async (request) => ({ user: request.session.user }));

  app.get("/v1/session", async (request) => {
    const userId = request.session.userId ?? OWNER_USER_ID;
    const role = request.session.role ?? "admin";
    const todayStart = utcDayStart(now());
    const acceptDomains = readAcceptDomains(db, config.acceptDomains);
    const dkimDomains = [...new Set(listDkimPublic(db).map((item) => item.domain))];

    if (userId === OWNER_USER_ID) {
      const profile = readOwnerProfile(db);
      return {
        user: config.apiUsername,
        userId: OWNER_USER_ID,
        role: "admin",
        displayName: profile.displayName,
        recoveryEmail: profile.recoveryEmail,
        quotaSendPerDay: null,
        sentToday: countUserOutboxSince(db, OWNER_USER_ID, todayStart),
        mailboxes: [],
        acceptDomains,
        dkimDomains,
        hasMembers: hasAnyUsers(db),
        smsDomain: (config.smsIngestToken || hasDomainMessages(db, config.smsDomain)) ? config.smsDomain : null,
        version: appVersion,
      };
    }

    const member = getUserById(db, userId);
    if (!member) throw new HttpError(401, "unauthorized");
    const mailboxes = listUserMailboxes(db, userId);
    const memberDomains = [...new Set(mailboxes.map((b) => b.domain))];

    return {
      user: member.username,
      userId: member.id,
      role: member.role,
      displayName: member.display_name,
      recoveryEmail: member.recovery_email,
      quotaSendPerDay: role === "admin" ? null : member.quota_send_per_day,
      sentToday: countUserOutboxSince(db, member.id, todayStart),
      mailboxes,
      acceptDomains: role === "admin" ? acceptDomains : memberDomains,
      dkimDomains: role === "admin" ? dkimDomains : dkimDomains.filter((d) => memberDomains.includes(d)),
      hasMembers: role === "admin" ? hasAnyUsers(db) : false,
      smsDomain: role === "admin"
        ? ((config.smsIngestToken || hasDomainMessages(db, config.smsDomain)) ? config.smsDomain : null)
        : (memberDomains.includes(config.smsDomain) ? config.smsDomain : null),
      version: appVersion,
    };
  });

  app.patch("/v1/account/profile", async (request, reply) => {
    const body = profileBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const userId = request.session.userId ?? OWNER_USER_ID;
    const at = now();
    try {
      if (userId === OWNER_USER_ID) {
        const saved = saveOwnerProfile(db, body.data, at);
        writeAudit(db, { id: ulid(), at, actor: request.session.user ?? "admin", action: "profile_update" });
        return reply.send({ ok: true, ...saved });
      }
      const updated = updateUser(
        db,
        userId,
        { displayName: body.data.displayName, recoveryEmail: body.data.recoveryEmail },
        at,
      );
      writeAudit(db, { id: ulid(), at, actor: updated.username, action: "profile_update" });
      return reply.send({ ok: true, displayName: updated.displayName, recoveryEmail: updated.recoveryEmail });
    } catch (err) {
      if (err instanceof SettingsError || err instanceof UserError) throw new HttpError(400);
      throw err;
    }
  });

  app.put("/v1/settings/password", async (request, reply) => {
    const body = passwordBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    if (body.data.next === "admin") throw new HttpError(400);
    const userId = request.session.userId ?? OWNER_USER_ID;
    const at = now();

    if (userId === OWNER_USER_ID) {
      const currentOk = await loginOk(
        config.apiUsername,
        body.data.current,
        config.apiUsername,
        config.apiPassword ?? "",
        readPasswordHash(db),
      );
      if (!currentOk) throw new HttpError(401, "unauthorized");
      savePasswordHash(db, await hashPassword(body.data.next), at);
      clearResetSeal(db, OWNER_USER_ID);
      clearUserSessionsExcept(db, OWNER_USER_ID, request.session.sessionId, config.apiUsername);
    } else {
      const user = getUserById(db, userId);
      if (!user || !(await passwordMatches(body.data.current, user.password_hash))) {
        throw new HttpError(401, "unauthorized");
      }
      updateUserPassword(db, userId, await hashPassword(body.data.next), at);
      clearResetSeal(db, userId);
      clearUserSessionsExcept(db, userId, request.session.sessionId, user.username);
    }

    writeAudit(db, {
      id: ulid(),
      at,
      actor: request.session.user ?? "unknown",
      action: "password_change",
    });
    return reply.send({ ok: true });
  });
}

function hasDomainMessages(db: Db, domain: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM messages WHERE EXISTS (SELECT 1 FROM json_each(domains) jd WHERE lower(jd.value) = lower(?)) LIMIT 1")
    .get(domain) as { ok: number } | undefined;
  return Boolean(row);
}

function resolveResetTargetId(db: Db, config: Config, email: string): string | null {
  const ownerAccount = normalizeAddress(config.apiUsername);
  const ownerRecovery = readOwnerProfile(db).recoveryEmail;
  if ((ownerAccount && sameAccount(email, ownerAccount)) || (ownerRecovery && sameAccount(email, ownerRecovery))) {
    return OWNER_USER_ID;
  }
  const member = findUserForPasswordReset(db, email);
  return member ? member.id : null;
}
