import type { FastifyInstance } from "fastify";
import { ulid } from "ulid";
import { z } from "zod";
import { fallbackAiChannelsConfig } from "../../ai/pool.js";
import { probeAiKey } from "../../ai/probe.js";
import { listPrompts, readPrompt, savePrompt } from "../../ai/prompt.js";
import { LABELS } from "../../ai/types.js";
import { ConfigError, type Config } from "../../config.js";
import type { Db } from "../../db/index.js";
import { writeAudit } from "../../db/repos/audit.js";
import { wakeClassifyJobs } from "../../db/repos/jobs.js";
import {
  AI_PROVIDERS,
  presentAiChannels,
  readAiEnabled,
  readAiThinking,
  readBlockedSenders,
  readEffectiveAiChannels,
  readNameSettings,
  readPasswordHash,
  readPersonalNotifySettings,
  readRuntimeSettings,
  saveAcceptDomains,
  saveAiChannels,
  saveAiControls,
  saveBlockedSenders,
  saveJobMaxAttempts,
  saveNameSettings,
  saveNotifySettings,
  savePersonalNotifySettings,
  SettingsError,
  WEBHOOK_FORMATS,
} from "../../db/repos/settings.js";
import { listUserMailboxes, OWNER_USER_ID } from "../../db/repos/users.js";
import { type ApiContext, requireAdmin } from "../context.js";
import { HttpError } from "../http.js";

const notifySettingsBody = z.object({
  labels: z.array(z.string()).max(LABELS.length),
  minConfidence: z.number().min(0).max(1),
}).strict();

const personalNotifyBody = z.object({
  labels: z.array(z.string()).max(LABELS.length),
  minConfidence: z.number().min(0).max(1),
  webhookUrl: z.string().max(500),
  webhookBearer: z.string().max(512).optional(),
  webhookFormat: z.enum(WEBHOOK_FORMATS).optional(),
}).strict();

const domainSettingsBody = z.object({
  domains: z.array(z.string().min(1).max(253)).min(1).max(50),
}).strict();

const jobSettingsBody = z.object({
  maxAttempts: z.number().int().min(1).max(20),
}).strict();

const nameSettingsBody = z.object({
  panelTitle: z.string().min(1).max(40),
  labelNames: z.record(z.string(), z.string().max(16)),
  domainNames: z.record(z.string(), z.string().max(24)),
  senderNames: z.array(z.object({
    address: z.string().min(3).max(254),
    name: z.string().min(1).max(40),
  }).strict()).max(200),
}).strict();

const aiKeyRefBody = z.object({
  id: z.string().min(1).max(80).optional(),
  secret: z.string().min(8).max(512).optional(),
}).strict();

const aiChannelBody = z.object({
  id: z.string().min(1).max(80).optional(),
  provider: z.enum(AI_PROVIDERS),
  baseUrl: z.string().max(300).optional(),
  model: z.string().max(80).optional(),
  keys: z.array(aiKeyRefBody).max(20),
}).strict();

const aiSettingsBody = z.object({
  channels: z.array(aiChannelBody).max(8),
  enabled: z.boolean().optional(),
  thinking: z.enum(["off", "low", "medium", "high"]).optional(),
}).strict();

const testKeyBody = z.object({
  id: z.string().min(1).max(80),
  channelId: z.string().min(1).max(80).optional(),
  provider: z.enum(AI_PROVIDERS).optional(),
  baseUrl: z.string().max(300).optional(),
  model: z.string().max(80).optional(),
}).strict();

const blocklistBody = z.object({
  addresses: z.array(z.string().min(1).max(254)).max(500),
}).strict();

export function registerSettingsRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { config, db, now, probeFetch, appVersion } = ctx;

  app.get("/v1/prompts", async (request) => {
    requireAdmin(request);
    const list = listPrompts(config.promptsDir, db);
    return {
      items: list.map((item) => ({
        id: item.id,
        name: item.name,
      })),
      defaultPromptId: "classify-v1",
    };
  });

  app.get("/v1/prompts/:id", async (request) => {
    requireAdmin(request);
    const params = request.params as Record<string, string>;
    const id = params.id;
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new HttpError(400);
    try {
      const content = readPrompt(config.promptsDir, id, db);
      return { id, content };
    } catch {
      throw new HttpError(404, "not_found");
    }
  });

  app.put("/v1/prompts/:id", async (request, reply) => {
    requireAdmin(request);
    const params = request.params as Record<string, string>;
    const id = params.id;
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new HttpError(400);
    const body = request.body as { content?: unknown };
    if (!body || typeof body.content !== "string" || body.content.trim().length === 0 || body.content.length > 100_000) {
      throw new HttpError(400);
    }
    savePrompt(config.promptsDir, id, body.content, db, now());
    writeAudit(db, { id: ulid(), at: now(), actor: request.session.user ?? "unknown", action: "prompt_update", target: id });
    return reply.send({ ok: true, id });
  });

  app.get("/v1/ai/status", async (request) => {
    requireAdmin(request);
    return aiStatus(db, config);
  });

  app.get("/v1/settings", async (request) => {
    const userId = request.session.userId ?? OWNER_USER_ID;
    const role = request.session.role ?? "admin";
    if (role !== "admin") {
      const names = readNameSettings(db, userId);
      const boxes = listUserMailboxes(db, userId);
      const memberDomains = [...new Set(boxes.map((b) => b.domain))];
      return {
        role: "member",
        acceptDomains: memberDomains,
        panelTitle: names.panelTitle,
        labelNames: names.labelNames,
        domainNames: names.domainNames,
        senderNames: names.senderNames,
        blockedSenders: readBlockedSenders(db, userId),
        passwordSet: true,
        personalNotify: personalNotifyView(db, userId),
        version: appVersion,
      };
    }

    const runtime = readRuntimeSettings(
      db,
      {
        notifyLabels: config.notifyLabels,
        notifyMinConfidence: config.notifyMinConfidence,
        acceptDomains: config.acceptDomains,
      },
      userId,
    );
    const effectiveChannels = readEffectiveAiChannels(db, fallbackAiChannelsConfig(config));
    return {
      role: "admin",
      notifyLabels: runtime.notifyLabels,
      notifyMinConfidence: runtime.notifyMinConfidence,
      acceptDomains: runtime.acceptDomains,
      jobMaxAttempts: runtime.jobMaxAttempts,
      panelTitle: runtime.panelTitle,
      labelNames: runtime.labelNames,
      domainNames: runtime.domainNames,
      senderNames: runtime.senderNames,
      channels: {
        telegram: Boolean(config.telegramBotToken && config.telegramChatId),
        bark: Boolean(config.barkUrl),
        webhook: Boolean(config.notifyWebhookUrl),
      },
      ai: aiStatus(db, config),
      aiChannels: presentAiChannels(effectiveChannels),
      aiEnabled: readAiEnabled(db),
      aiThinking: readAiThinking(db),
      blockedSenders: readBlockedSenders(db, userId),
      passwordSet: userId === OWNER_USER_ID ? readPasswordHash(db) !== null : true,
      personalNotify: personalNotifyView(db, userId),
      version: appVersion,
    };
  });

  app.put("/v1/settings/ai", async (request, reply) => {
    requireAdmin(request);
    const body = aiSettingsBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const fallbackCfg = fallbackAiChannelsConfig(config);
    const allFallbackKeys = [...fallbackCfg.geminiKeys, ...fallbackCfg.openaiKeys];
    let savedChannels;
    try {
      savedChannels = saveAiChannels(db, body.data.channels, allFallbackKeys, now());
    } catch (err) {
      if (err instanceof SettingsError) throw new HttpError(400);
      throw err;
    }
    if (body.data.enabled !== undefined && body.data.thinking !== undefined) {
      saveAiControls(db, body.data.enabled, body.data.thinking, now());
    }
    if (readAiEnabled(db)) wakeClassifyJobs(db, now());
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "settings_ai",
      detail: `channels=${savedChannels.channels.length} keys=${savedChannels.channels.reduce((sum, ch) => sum + ch.keys.length, 0)}`,
    });
    return reply.send({
      ok: true,
      aiChannels: savedChannels,
      aiEnabled: readAiEnabled(db),
      aiThinking: readAiThinking(db),
    });
  });

  app.post("/v1/settings/ai/test-key", async (request, reply) => {
    requireAdmin(request);
    const body = testKeyBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const channels = readEffectiveAiChannels(db, fallbackAiChannelsConfig(config)).channels;
    const matchedChannel = body.data.channelId
      ? channels.find((ch) => ch.id === body.data.channelId && ch.keys.some((k) => k.id === body.data.id))
      : channels.find((ch) => ch.keys.some((k) => k.id === body.data.id));
    const targetKey = matchedChannel?.keys.find((k) => k.id === body.data.id);
    if (!targetKey || !matchedChannel) throw new HttpError(404, "not_found");

    const classifier = body.data.provider ?? matchedChannel.provider;
    const defaultModel = classifier === "gemini" ? config.geminiModel : config.openaiModel ?? "";
    const chosenModel = body.data.model?.trim() || matchedChannel.model || defaultModel;
    const baseUrlOverride = body.data.baseUrl !== undefined ? body.data.baseUrl.trim() : matchedChannel.baseUrl;
    if (classifier === "openai-compat" && !(baseUrlOverride || config.openaiBaseUrl)) {
      return reply.send({ ok: false, model: chosenModel, latencyMs: 0, error: "请先填写接口地址 (Base URL)" });
    }
    if (!chosenModel) {
      return reply.send({ ok: false, model: "", latencyMs: 0, error: "请先填写模型名称" });
    }
    const probe = await probeAiKey({
      classifier,
      secret: targetKey.secret,
      model: chosenModel,
      geminiBaseUrl: classifier === "gemini" ? (baseUrlOverride || config.geminiBaseUrl) : config.geminiBaseUrl,
      openaiBaseUrl: classifier === "openai-compat" ? (baseUrlOverride || config.openaiBaseUrl) : config.openaiBaseUrl,
      fetchImpl: probeFetch,
    });
    return reply.send(probe);
  });

  app.put("/v1/settings/blocklist", async (request, reply) => {
    const body = blocklistBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const userId = request.session.userId ?? OWNER_USER_ID;
    let blockedSenders: string[];
    try {
      blockedSenders = saveBlockedSenders(db, body.data.addresses, now(), userId);
    } catch (err) {
      if (err instanceof SettingsError) throw new HttpError(400);
      throw err;
    }
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "settings_blocklist",
      detail: `count=${blockedSenders.length}`,
    });
    return reply.send({ ok: true, blockedSenders });
  });

  app.put("/v1/settings/notify", async (request, reply) => {
    requireAdmin(request);
    const body = notifySettingsBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    let labels;
    try {
      labels = saveNotifySettings(db, body.data.labels, body.data.minConfidence, now());
    } catch (err) {
      if (err instanceof SettingsError) throw new HttpError(400);
      throw err;
    }
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "settings_notify",
      detail: labels.join(",") || "none",
    });
    return reply.send({ ok: true, notifyLabels: labels, notifyMinConfidence: body.data.minConfidence });
  });

  app.put("/v1/settings/notify/personal", async (request, reply) => {
    const body = personalNotifyBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const userId = request.session.userId ?? OWNER_USER_ID;
    let saved;
    try {
      saved = savePersonalNotifySettings(db, userId, {
        labels: body.data.labels,
        minConfidence: body.data.minConfidence,
        webhookUrl: body.data.webhookUrl,
        webhookBearer: body.data.webhookBearer,
        webhookFormat: body.data.webhookFormat,
      }, now());
    } catch (err) {
      if (
        err instanceof SettingsError &&
        (err.message === "invalid webhook url" || err.message === "forbidden webhook url")
      ) {
        throw new HttpError(400, err.message);
      }
      if (err instanceof SettingsError) throw new HttpError(400);
      throw err;
    }
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "settings_notify_personal",
      detail: saved.notifyLabels.join(",") || "none",
    });
    return reply.send({
      ok: true,
      notifyLabels: saved.notifyLabels,
      notifyMinConfidence: saved.notifyMinConfidence,
      notifyWebhookUrl: saved.notifyWebhookUrl,
      notifyWebhookBearerSet: saved.notifyWebhookBearer.length > 0,
      notifyWebhookFormat: saved.notifyWebhookFormat,
    });
  });

  app.put("/v1/settings/domains", async (request, reply) => {
    requireAdmin(request);
    const body = domainSettingsBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    let domains;
    try {
      domains = saveAcceptDomains(db, body.data.domains, now());
    } catch (err) {
      if (err instanceof ConfigError) throw new HttpError(400);
      throw err;
    }
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "settings_domains",
      detail: domains.join(","),
    });
    return reply.send({ ok: true, acceptDomains: domains });
  });

  app.put("/v1/settings/jobs", async (request, reply) => {
    requireAdmin(request);
    const body = jobSettingsBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    let maxAttempts;
    try {
      maxAttempts = saveJobMaxAttempts(db, body.data.maxAttempts, now());
    } catch (err) {
      if (err instanceof SettingsError) throw new HttpError(400);
      throw err;
    }
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "settings_jobs",
      detail: `maxAttempts=${maxAttempts}`,
    });
    return reply.send({ ok: true, jobMaxAttempts: maxAttempts });
  });

  app.put("/v1/settings/names", async (request, reply) => {
    const body = nameSettingsBody.safeParse(request.body);
    if (!body.success) throw new HttpError(400);
    const userId = request.session.userId ?? OWNER_USER_ID;
    let saved;
    try {
      saved = saveNameSettings(db, body.data, now(), userId);
    } catch (err) {
      if (err instanceof SettingsError || err instanceof ConfigError) throw new HttpError(400);
      throw err;
    }
    writeAudit(db, {
      id: ulid(),
      at: now(),
      actor: request.session.user ?? "unknown",
      action: "settings_names",
      detail: saved.panelTitle,
    });
    return reply.send({ ok: true, ...saved });
  });
}

function personalNotifyView(db: Db, userId: string) {
  const personal = readPersonalNotifySettings(db, userId);
  return {
    notifyLabels: personal.notifyLabels,
    notifyMinConfidence: personal.notifyMinConfidence,
    notifyWebhookUrl: personal.notifyWebhookUrl,
    notifyWebhookBearerSet: personal.notifyWebhookBearer.length > 0,
    notifyWebhookFormat: personal.notifyWebhookFormat,
  };
}

function aiStatus(db: Db, config: Config): { classifier: string; model: string; keyCount: number; channelCount?: number } {
  if (config.classifier === "fake") return { classifier: "fake", model: "fake", keyCount: 0 };
  const channels = readEffectiveAiChannels(db, fallbackAiChannelsConfig(config)).channels;
  const runnable = channels.filter((ch) => ch.model.trim() && ch.keys.length > 0 && (ch.provider !== "openai-compat" || Boolean(ch.baseUrl.trim())));
  const primary = runnable[0] ?? channels[0];
  const totalKeys = channels.reduce((sum, ch) => sum + ch.keys.length, 0);
  return {
    classifier: primary?.provider ?? config.classifier,
    model: primary?.model || (config.classifier === "gemini" ? config.geminiModel : config.openaiModel ?? ""),
    keyCount: totalKeys,
    channelCount: runnable.length,
  };
}
