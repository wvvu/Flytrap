import cookie from "@fastify/cookie";
import csrf from "@fastify/csrf-protection";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import session from "@fastify/session";
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from "fastify";
import { findUserByUsername, getUserById, OWNER_USER_ID } from "../db/repos/users.js";
import { APP_VERSION, type ApiContext, type ApiOptions, type RunningApi } from "./context.js";
import { errorName, HttpError } from "./http.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerMessageRoutes } from "./routes/messages.js";
import { registerOpsRoutes } from "./routes/ops.js";
import { registerOutboxRoutes } from "./routes/outbox.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerSmsRoutes } from "./routes/sms.js";
import { registerUserRoutes } from "./routes/users.js";
import { sqliteSessionStore } from "./session-store.js";
import { isPanelAsset, registerPanel } from "./static.js";

export type { ApiOptions, RunningApi } from "./context.js";

export async function buildApi(options: ApiOptions): Promise<FastifyInstance> {
  const now = options.now ?? Date.now;
  const appLogger = typeof options.log === "boolean" ? undefined : options.log;
  const httpErr = new WeakMap<FastifyRequest, string>();
  const { config, db, codec } = options;
  const app = Fastify({
    trustProxy: config.trustProxy,
    ...(typeof options.log === "boolean"
      ? { logger: options.log }
      : appLogger
        ? {
            loggerInstance: appLogger,
            logController: new LogController({ disableRequestLogging: true }),
          }
        : { logger: false }),
  });

  await app.register(helmet, {
    strictTransportSecurity: false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:", "https:", "http:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: null,
      },
    },
  });
  await app.register(cookie);
  const sessionTtlMs = config.sessionDays * 24 * 60 * 60 * 1000;
  await app.register(session, {
    secret: config.sessionSecret ?? "",
    cookieName: "mail.sid",
    saveUninitialized: false,
    rolling: true,
    store: sqliteSessionStore(db, sessionTtlMs),
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: config.nodeEnv === "production",
      path: "/",
      maxAge: sessionTtlMs,
    },
  });
  await app.register(csrf, { sessionPlugin: "@fastify/session" });
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: () => new HttpError(429, "rate_limited"),
  });

  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).send({ error: "not_found" });
  });
  app.setErrorHandler((err: unknown, request, reply) => {
    const error = err instanceof Error ? err : new Error("request failed");
    const statusCode =
      typeof err === "object" && err !== null && "statusCode" in err && typeof err.statusCode === "number"
        ? err.statusCode
        : 500;
    const status = statusCode >= 400 && statusCode < 600 ? statusCode : 500;
    if (status >= 500) {
      httpErr.set(request, error.name);
      return reply.code(500).send({ error: "internal_error" });
    }
    const payload: Record<string, string> = { error: errorName(status) };
    if (err instanceof HttpError && err.message && err.message !== errorName(status) && err.message !== "bad_request") {
      payload.reason = err.message;
    }
    return reply.code(status).send(payload);
  });

  if (appLogger) {
    app.addHook("onResponse", (request, reply, done) => {
      const status = reply.statusCode;
      if (status >= 400) {
        const where = `${request.method} ${requestPath(request.url)}`;
        const name = httpErr.get(request);
        const ms = Number.isFinite(reply.elapsedTime) ? Math.round(reply.elapsedTime) : undefined;
        const fields = { status, ...(ms != null ? { ms } : {}), err: name ? `${where} ${name}` : where };
        if (status >= 500) request.log.error(fields, "http");
        else request.log.warn(fields, "http");
      }
      done();
    });
  }

  app.addHook("onRequest", (request, reply, done) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
      done();
      return;
    }
    if (request.method === "POST" && requestPath(request.url) === "/v1/ingest/sms") {
      done();
      return;
    }
    app.csrfProtection(request, reply, done);
  });

  app.addHook("onRequest", async (request, reply) => {
    if (reply.sent || isPublic(request.url)) return;
    if (!request.session.user) return reply.code(401).send({ error: "unauthorized" });

    if (!request.session.userId) {
      if (request.session.user === config.apiUsername) {
        request.session.userId = OWNER_USER_ID;
        request.session.role = "admin";
      } else {
        const found = findUserByUsername(db, request.session.user);
        if (!found || found.status !== "active") {
          await request.session.destroy();
          return reply.code(401).send({ error: "unauthorized" });
        }
        request.session.userId = found.id;
        request.session.role = found.role;
      }
    } else if (request.session.userId !== OWNER_USER_ID) {
      const found = getUserById(db, request.session.userId);
      if (!found || found.status !== "active") {
        await request.session.destroy();
        return reply.code(401).send({ error: "unauthorized" });
      }
      request.session.user = found.username;
      request.session.role = found.role;
    } else {
      request.session.role = "admin";
    }
  });

  app.get("/healthz", async () => {
    db.prepare("SELECT 1").get();
    return { ok: true, roles: config.roles, db: "ok" };
  });

  app.get("/v1/csrf", async (_request, reply) => {
    return { token: reply.generateCsrf() };
  });

  const ctx: ApiContext = {
    config,
    db,
    codec,
    now,
    probeFetch: options.probeFetch,
    appVersion: APP_VERSION,
  };

  registerSmsRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerMessageRoutes(app, ctx);
  registerOpsRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerOutboxRoutes(app, ctx);
  registerUserRoutes(app, ctx);
  registerPanel(app);
  return app;
}

export async function startApi(options: ApiOptions): Promise<RunningApi> {
  const app = await buildApi(options);
  await app.listen({ host: options.config.apiHost, port: options.config.apiPort });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : options.config.apiPort;
  return { port, close: () => app.close() };
}

function requestPath(url: string): string {
  return url.split("?")[0] ?? url;
}

function isPublic(url: string): boolean {
  const p = requestPath(url);
  return (
    p === "/healthz" ||
    p === "/v1/login" ||
    p === "/v1/csrf" ||
    p === "/v1/password/forgot" ||
    p === "/v1/password/reset" ||
    p === "/v1/ingest/sms" ||
    p === "/v1/ingest/sms/config" ||
    isPanelAsset(p)
  );
}
