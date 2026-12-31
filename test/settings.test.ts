import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigError } from "../src/config.js";
import { openDatabase } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { enqueueJob } from "../src/db/repos/jobs.js";
import { insertMessage } from "../src/db/repos/messages.js";
import { readPrompt, savePrompt, listPrompts } from "../src/ai/prompt.js";
import {
  presentAiChannels,
  readEffectiveAiChannels,
  readEffectiveAiPool,
  readRuntimeSettings,
  saveAcceptDomains,
  saveAiChannels,
  saveAiPool,
  saveJobMaxAttempts,
  saveNameSettings,
  saveNotifySettings,
  isBlockedSender,
  readBlockedSenders,
  saveBlockedSenders,
  SettingsError,
} from "../src/db/repos/settings.js";
import { migrationsDir } from "../src/paths.js";
import { createBarkNotifier } from "../src/notify/bark.js";
import { isForbiddenIp, resolvePublicAddresses, validateWebhookUrl } from "../src/notify/url-guard.js";
import { createWebhookNotifier } from "../src/notify/webhook.js";
import { runNotifyJob } from "../src/worker/job-notify.js";

const silent = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  trace() {},
};

const defaults = {
  notifyLabels: ["phish", "malware"],
  notifyMinConfidence: 0.6,
  acceptDomains: ["example.com"],
};

test("an empty settings table keeps the environment defaults", () => {
  const db = tempDb();
  try {
    const settings = readRuntimeSettings(db, defaults);
    assert.deepEqual(settings.notifyLabels, ["phish", "malware"]);
    assert.equal(settings.notifyMinConfidence, 0.6);
    assert.deepEqual(settings.acceptDomains, ["example.com"]);
    assert.equal(settings.jobMaxAttempts, 5);
    assert.equal(settings.panelTitle, "邮箱");
    assert.equal(settings.labelNames.phish, "钓鱼");
    assert.deepEqual(settings.domainNames, {});
    assert.deepEqual(settings.senderNames, []);
  } finally {
    db.close();
  }
});

test("a stored pre-debrand panel title reads as the new default", () => {
  const db = tempDb();
  try {
    saveNameSettings(db, { panelTitle: "Flytrap", labelNames: {}, domainNames: {}, senderNames: [] }, 1);
    assert.equal(readRuntimeSettings(db, defaults).panelTitle, "邮箱");
  } finally {
    db.close();
  }
});

test("a blocked sender is stored once, and a bad address is refused", () => {
  const db = tempDb();
  try {
    assert.deepEqual(readBlockedSenders(db), []);
    assert.equal(isBlockedSender(db, "Alice@Example.com"), false);
    const saved = saveBlockedSenders(db, ["Alice@Example.com", "alice@example.com"], 9);
    assert.deepEqual(saved, ["alice@example.com"]);
    assert.equal(isBlockedSender(db, "alice@example.com"), true);
    assert.equal(isBlockedSender(db, null), false);
    assert.throws(() => saveBlockedSenders(db, ["not-an-email"], 10), SettingsError);
    assert.deepEqual(readBlockedSenders(db), ["alice@example.com"]);
  } finally {
    db.close();
  }
});

test("names can be renamed, and a bad name is refused", () => {
  const db = tempDb();
  try {
    const saved = saveNameSettings(
      db,
      {
        panelTitle: "  工资箱 ",
        labelNames: { phish: "诈骗", legit: "正常" },
        domainNames: { "Example.COM": "工资", "other.test": "" },
        senderNames: [
          { address: "Payroll@Example.com", name: "会计" },
          { address: "payroll@example.com", name: "财务" },
        ],
      },
      7,
    );
    assert.equal(saved.panelTitle, "工资箱");
    assert.equal(saved.labelNames.phish, "诈骗");
    assert.equal(saved.labelNames.legit, "正常");
    assert.deepEqual(saved.domainNames, { "example.com": "工资" });
    assert.deepEqual(saved.senderNames, [{ address: "payroll@example.com", name: "财务" }]);
    assert.throws(
      () => saveNameSettings(db, { panelTitle: "ok", labelNames: { nope: "x" }, domainNames: {}, senderNames: [] }, 8),
      SettingsError,
    );
    assert.throws(
      () => saveNameSettings(db, { panelTitle: "ok", labelNames: {}, domainNames: { "*": "x" }, senderNames: [] }, 8),
      SettingsError,
    );
    assert.throws(() => saveNameSettings(db, { panelTitle: " ", labelNames: {}, domainNames: {}, senderNames: [] }, 9), SettingsError);
  } finally {
    db.close();
  }
});

test("saved api keys keep their order and the secret is not part of the public tail", () => {
  const db = tempDb();
  try {
    const secret = "sk-live-secret-value-wxyz";
    const saved = saveAiPool(
      db,
      {
        models: ["gemini-2.5-flash", "gemini-2.0-flash"],
        keys: [{ id: "env:0" }, { secret }],
      },
      [{ id: "env:0", secret: "env-secret-value-abcd" }],
      11,
    );
    assert.deepEqual(saved.models, ["gemini-2.5-flash", "gemini-2.0-flash"]);
    assert.equal(saved.keys.length, 2);
    assert.equal(saved.keys[0]?.tail, "abcd");
    assert.equal(saved.keys[1]?.tail, "wxyz");
    assert.equal(JSON.stringify(saved).includes(secret), false);
    assert.equal(JSON.stringify(saved).includes("env-secret-value"), false);
    const again = saveAiPool(
      db,
      { models: ["gemini-2.0-flash"], keys: [{ id: saved.keys[1]!.id }, { id: saved.keys[0]!.id }] },
      [],
      12,
    );
    assert.deepEqual(again.models, ["gemini-2.0-flash"]);
    assert.equal(again.keys[0]?.tail, "wxyz");
    assert.equal(again.keys[1]?.tail, "abcd");
    const stored = readEffectiveAiPool(db, { models: ["fallback"], keys: [] });
    assert.equal(stored.keys[0]?.secret, secret);
    assert.equal(stored.keys[1]?.secret, "env-secret-value-abcd");
    assert.equal(stored.models[0], "gemini-2.0-flash");

    // Legacy models+keys automatically bridge into readEffectiveAiChannels, and saveAiChannels preserves key secrets across channels
    const bridged = readEffectiveAiChannels(db, {
      classifier: "gemini",
      geminiModel: "gemini-2.5-flash",
      geminiKeys: [],
      openaiKeys: [],
    });
    assert.equal(bridged.from, "legacy");
    assert.equal(bridged.channels[0]?.provider, "gemini");
    assert.equal(bridged.channels[0]?.model, "gemini-2.0-flash");
    assert.equal(bridged.channels[0]?.keys.length, 2);

    const oaiSecret = "sk-deepseek-secret-9876";
    const savedChannels = saveAiChannels(
      db,
      [
        {
          provider: "openai-compat",
          baseUrl: "https://api.deepseek.com/v1/",
          model: "deepseek-chat",
          keys: [{ secret: oaiSecret }],
        },
        {
          provider: "gemini",
          baseUrl: "",
          model: "gemini-flash-lite-latest",
          keys: [{ id: bridged.channels[0]!.keys[0]!.id }],
        },
      ],
      [],
      15,
    );
    assert.equal(savedChannels.from, "saved");
    assert.equal(savedChannels.channels[0]?.baseUrl, "https://api.deepseek.com/v1");
    assert.equal(savedChannels.channels[0]?.keys[0]?.tail, "9876");
    assert.equal(savedChannels.channels[1]?.keys[0]?.tail, "wxyz");
    assert.equal(JSON.stringify(savedChannels).includes(oaiSecret), false);
    assert.equal(JSON.stringify(savedChannels).includes(secret), false);

    assert.throws(
      () =>
        saveAiChannels(
          db,
          [{ provider: "openai-compat", baseUrl: "ftp://bad.host", model: "m", keys: [] }],
          [],
          16,
        ),
      SettingsError,
    );
    const pub = presentAiChannels(
      readEffectiveAiChannels(db, { classifier: "gemini", geminiModel: "g", geminiKeys: [], openaiKeys: [] }),
    );
    assert.equal(pub.channels.length, 2);
  } finally {
    db.close();
  }
});

test("saved settings replace the defaults, and a bad value is refused", () => {
  const db = tempDb();
  try {
    assert.deepEqual(saveNotifySettings(db, ["gray", "gray"], 0, 1), ["gray"]);
    assert.throws(() => saveNotifySettings(db, ["nope"], 0.5, 2), SettingsError);
    assert.throws(() => saveNotifySettings(db, ["spam"], 2, 2), SettingsError);
    assert.deepEqual(saveAcceptDomains(db, ["Example.NET"], 3), ["example.net"]);
    assert.throws(() => saveAcceptDomains(db, ["*"], 4), ConfigError);
    assert.throws(() => saveJobMaxAttempts(db, 0, 5), SettingsError);
    assert.equal(saveJobMaxAttempts(db, 3, 6), 3);

    const settings = readRuntimeSettings(db, defaults);
    assert.deepEqual(settings.notifyLabels, ["gray"]);
    assert.equal(settings.notifyMinConfidence, 0);
    assert.deepEqual(settings.acceptDomains, ["example.net"]);
    assert.equal(settings.jobMaxAttempts, 3);
  } finally {
    db.close();
  }
});

test("new jobs take the saved attempt limit unless the caller sets one", () => {
  const db = tempDb();
  try {
    saveJobMaxAttempts(db, 2, 1);
    enqueueJob(db, { id: "job_saved", type: "auth", messageId: "msg_1", now: 10 });
    enqueueJob(db, { id: "job_explicit", type: "parse", messageId: "msg_1", now: 10, maxAttempts: 9 });
    const saved = db.prepare("SELECT max_attempts FROM jobs WHERE id = 'job_saved'").get() as { max_attempts: number };
    const explicit = db.prepare("SELECT max_attempts FROM jobs WHERE id = 'job_explicit'").get() as { max_attempts: number };
    assert.equal(saved.max_attempts, 2);
    assert.equal(explicit.max_attempts, 9);
  } finally {
    db.close();
  }
});

test("prompts can be saved to settings table and override disk", () => {
  const db = tempDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-prompts-"));
  fs.writeFileSync(path.join(dir, "classify-v1.txt"), "disk prompt", "utf8");
  try {
    assert.equal(readPrompt(dir, "classify-v1", db), "disk prompt");
    savePrompt(dir, "classify-v1", "db prompt", db, 100);
    assert.equal(readPrompt(dir, "classify-v1", db), "db prompt");
    const list = listPrompts(dir, db);
    assert.ok(list.some((p) => p.id === "classify-v1"));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved notify policy is what the notify step uses", async () => {
  const db = tempDb();
  try {
    insertMessage(db, {
      id: "msg_1",
      sha256: "cd".repeat(32),
      rawPath: "raw/a",
      sizeBytes: 1,
      receivedAt: 1,
      envelopeFrom: "a@example.com",
      envelopeTo: ["me@example.com"],
      domains: ["example.com"],
      smtpMeta: {},
      now: 1,
    });
    db.prepare("UPDATE messages SET subject = ?, from_addr = ?, ai_result = ? WHERE id = ?").run(
      "工资条",
      "payroll@example.com",
      JSON.stringify({
        schema: 1,
        prompt_id: "classify-v1",
        model: "fake",
        provider: "fake",
        at: "2026-09-21T00:00:00.000Z",
        label: "phish",
        confidence: 0.9,
        summary: "looks like a phish",
        tags: [],
        signals: [],
      }),
      "msg_1",
    );
    const calls: string[] = [];
    const notifier = {
      id: "fake",
      async notify(input: { label: string }) {
        calls.push(input.label);
      },
    };
    const job = {
      id: "job_n",
      type: "notify" as const,
      message_id: "msg_1",
      payload: null,
      status: "running" as const,
      attempts: 1,
      max_attempts: 5,
      run_after: 1,
      locked_at: 1,
      locked_by: "t",
      last_error: null,
      created_at: 1,
      updated_at: 1,
    };
    await runNotifyJob(
      {
        db,
        log: silent,
        now: () => 2,
        notifiers: [notifier],
        notifyLabels: ["phish", "malware"],
        notifyMinConfidence: 0.6,
        panelBaseUrl: "http://127.0.0.1:8080",
      },
      job,
    );
    assert.deepEqual(calls, ["phish"]);

    saveNotifySettings(db, ["spam"], 0.6, 3);
    await runNotifyJob(
      {
        db,
        log: silent,
        now: () => 4,
        notifiers: [notifier],
        notifyLabels: ["phish", "malware"],
        notifyMinConfidence: 0.6,
        panelBaseUrl: "http://127.0.0.1:8080",
      },
      job,
    );
    assert.deepEqual(calls, ["phish"]);
  } finally {
    db.close();
  }
});

test("validateWebhookUrl checks scheme, control chars, and private/reserved IPv4/IPv6 ranges", () => {
  assert.equal(validateWebhookUrl("https://hooks.example/in", { blockPrivate: true }), "https://hooks.example/in");
  assert.equal(validateWebhookUrl("  https://hooks.example/in  ", { blockPrivate: true }), "https://hooks.example/in");
  assert.equal(validateWebhookUrl("http://127.0.0.1:8080/hook", { blockPrivate: false }), "http://127.0.0.1:8080/hook");

  for (const invalid of ["", "ftp://hooks.example/in", "https://hooks.example/\n", "https://hooks.example/a\rb", "not a url"]) {
    assert.throws(() => validateWebhookUrl(invalid, { blockPrivate: true }), { message: "invalid webhook url" });
  }

  for (const forbidden of [
    "http://localhost/hook",
    "http://sub.localhost/hook",
    "http://printer.local/hook",
    "http://svc.internal/hook",
    "http://redis:6379/hook",
    "http://0.0.0.0/hook",
    "http://10.0.0.1/hook",
    "http://100.64.0.1/hook",
    "http://127.0.0.1/hook",
    "http://169.254.169.254/hook",
    "http://172.16.0.1/hook",
    "http://192.168.1.1/hook",
    "http://[::]/hook",
    "http://[::1]/hook",
    "http://[100::1]/hook",
    "http://[fc00::1]/hook",
    "http://[fd12:3456::1]/hook",
    "http://[fe80::1]/hook",
    "http://[fec0::1]/hook",
    "http://[::ffff:127.0.0.1]/hook",
    "http://[::ffff:7f00:1]/hook",
    "http://[::ffff:192.168.1.1]/hook",
    "http://[64:ff9b::127.0.0.1]/hook",
    "http://[2002:7f00:0001::1]/hook",
  ]) {
    assert.throws(() => validateWebhookUrl(forbidden, { blockPrivate: true }), { message: "forbidden webhook url" }, forbidden);
  }
});

test("DNS-pinned webhook and Bark guard blocks domains resolving to private/loopback IPs before connect", async () => {
  assert.equal(isForbiddenIp("93.184.216.34"), false);
  assert.equal(isForbiddenIp("2606:2800:220:1:248:1893:25c8:1946"), false);
  assert.equal(isForbiddenIp("127.0.0.1"), true);
  assert.equal(isForbiddenIp("64:ff9b::169.254.169.254"), true);

  const ok = await resolvePublicAddresses("hooks.example", async () => [{ address: "93.184.216.34", family: 4 }]);
  assert.deepEqual(ok, [{ address: "93.184.216.34", family: 4 }]);

  for (const resolved of [
    [{ address: "127.0.0.1", family: 4 as const }],
    [{ address: "169.254.169.254", family: 4 as const }],
    [{ address: "::1", family: 6 as const }],
    [{ address: "fc00::1", family: 6 as const }],
    [{ address: "93.184.216.34", family: 4 as const }, { address: "10.0.0.5", family: 4 as const }],
  ]) {
    await assert.rejects(
      () => resolvePublicAddresses("rebind.example", async () => resolved),
      { message: "forbidden webhook url" },
    );
  }

  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const sampleInput = {
    messageId: "msg_1",
    subject: "hi",
    from: "a@example.com",
    label: "legit",
    confidence: 0.9,
    summary: "ok",
    panelUrl: "http://127.0.0.1:8080/#/m/msg_1",
  };

  try {
    const webhook = createWebhookNotifier({
      url: `http://rebind.example:${address.port}/hook`,
      blockPrivate: true,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    await assert.rejects(() => webhook.notify(sampleInput), { message: "forbidden webhook url" });

    const bark = createBarkNotifier({
      url: `http://rebind.example:${address.port}/device-key`,
      blockPrivate: true,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    await assert.rejects(() => bark.notify(sampleInput), { message: "forbidden webhook url" });
    assert.equal(hits, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-settings-"));
  const db = openDatabase(path.join(dir, "mail.db"));
  migrate(db, migrationsDir());
  return db;
}
