import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Config } from "../../config.js";
import {
  bearerTokenMatches,
  ingestSms,
  resolveSmsBarkTarget,
  resolveSmsRecipient,
  smsIngestBody,
} from "../../ingest/sms.js";
import { type ApiContext, optionalString } from "../context.js";
import { HttpError } from "../http.js";

export function registerSmsRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { config, db, codec } = ctx;

  app.get("/v1/ingest/sms/config", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    if (!requireSmsBearer(request, reply, config)) return;
    const query = request.query as Record<string, unknown>;
    const device = optionalString(query?.device);
    const slot = optionalString(query?.slot);
    const to = optionalString(query?.to);
    const recipient = device || to ? resolveSmsRecipient(to, device ?? "sms", slot, config.smsDomain) : undefined;
    const bark = resolveSmsBarkTarget(db, config, recipient);
    return reply.send({ ok: true, smsDomain: config.smsDomain, bark });
  });

  app.post("/v1/ingest/sms", {
    bodyLimit: 256 * 1024,
    config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    if (!requireSmsBearer(request, reply, config)) return;
    const body = smsIngestBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const result = await ingestSms(
      { db, dataDir: config.mailDataDir, codec, smsDomain: config.smsDomain },
      body.data,
      request.ip,
    );
    if (!result) throw new HttpError(400);
    const bark = resolveSmsBarkTarget(db, config, result.recipient);
    return reply.send({
      ok: true,
      id: result.id,
      ...(result.duplicate ? { duplicate: true } : {}),
      ...(bark ? { bark } : {}),
    });
  });
}

function requireSmsBearer(
  request: FastifyRequest,
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  config: Config,
): boolean {
  if (!config.smsIngestToken) {
    reply.code(503).send({ error: "sms_ingest_disabled" });
    return false;
  }
  const auth = typeof request.headers.authorization === "string" ? request.headers.authorization : undefined;
  if (!bearerTokenMatches(auth, config.smsIngestToken)) {
    reply.code(401).send({ error: "unauthorized" });
    return false;
  }
  return true;
}
