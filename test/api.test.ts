import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

interface Injected {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  json: () => any;
}
import { buildApi } from "../src/api/app.js";
import { gzipCodec } from "../src/compress.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { insertMessage } from "../src/db/repos/messages.js";
import { readRaw } from "../src/ingest/read-raw.js";
import { storeRaw } from "../src/ingest/store-raw.js";
import { migrationsDir } from "../src/paths.js";

const password = "test-password-value";
const secret = "0123456789abcdef0123456789abcdef";

test("the api requires a session, hides paths, and pages the list", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-api-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  const outside = path.join(dir, "..", "outside.txt");
  fs.writeFileSync(outside, "secret-outside");
  const app = await buildApi({
    config: loadConfig({
      NODE_ENV: "test",
      ROLES: "api",
      MAIL_DATA_DIR: dir,
      ACCEPT_DOMAINS: "example.com",
      API_USERNAME: "admin",
      API_PASSWORD: password,
      SESSION_SECRET: secret,
      CLASSIFIER: "fake",
      API_HOST: "127.0.0.1",
      API_PORT: "8080",
    }),
    db,
    codec: gzipCodec(),
    log: false,
    now: () => Date.UTC(2026, 8, 21, 12),
  });
  const client = cookieJar();
  try {
    const health = await app.inject({ method: "GET", url: "/healthz" });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true, roles: ["api"], db: "ok" });
    assert.equal(JSON.stringify(health.json()).includes(dir), false);

    const closed = await app.inject({ method: "GET", url: "/v1/messages" });
    assert.equal(closed.statusCode, 401);
    assert.deepEqual(closed.json(), { error: "unauthorized" });

    const noToken = await app.inject({
      method: "POST",
      url: "/v1/login",
      headers: { "content-type": "application/json" },
      payload: { username: "admin", password },
    });
    assert.equal(noToken.statusCode, 403);

    await client.csrf(app);
    const bad = await client.post(app, "/v1/login", { username: "admin", password: "nope" });
    assert.equal(bad.statusCode, 401);
    assert.equal((db.prepare("SELECT action FROM audit_log WHERE action = 'login_failed'").get() as { action: string }).action, "login_failed");

    const login = await client.post(app, "/v1/login", { username: "admin", password });
    assert.equal(login.statusCode, 200);
    assert.deepEqual(login.json(), { user: "admin" });

    const bytes = Buffer.from("Subject: invoice\r\n\r\nSECRET-BODY-NEEDLE\r\n");
    const stored = await storeRaw({ dataDir: dir, bytes, receivedAtMs: Date.UTC(2026, 8, 21, 1), codec: gzipCodec() });
    insertMessage(db, {
      id: "msg_visible",
      sha256: stored.sha256,
      rawPath: stored.relativePath,
      sizeBytes: bytes.length,
      receivedAt: Date.UTC(2026, 8, 21, 1),
      envelopeFrom: "alice@evil.example",
      envelopeTo: ["sink@example.com"],
      domains: ["example.com"],
      smtpMeta: { schema: 1, remoteIp: "203.0.113.10" },
      now: Date.UTC(2026, 8, 21, 1),
    });
    db.prepare(
      `UPDATE messages
       SET subject = 'invoice', from_addr = 'alice@evil.example', message_id = '<inv@evil.example>',
           parsed = ?, ai_result = ?, status = 'classified'
       WHERE id = 'msg_visible'`,
    ).run(
      JSON.stringify({ schema: 1, text: "SECRET-BODY-NEEDLE", urls: ["https://evil.example/a"] }),
      JSON.stringify({ schema: 1, label: "phish", confidence: 0.9, summary: "仿冒", tags: ["lookalike"], raw: { secret: true } }),
    );
    insertMessage(db, {
      id: "msg_hidden",
      sha256: "cd".repeat(32),
      rawPath: outside,
      sizeBytes: 4,
      receivedAt: Date.UTC(2026, 8, 20),
      envelopeFrom: "",
      envelopeTo: ["other@example.com"],
      domains: ["example.com"],
      smtpMeta: { schema: 1 },
      now: Date.UTC(2026, 8, 20),
    });
    db.prepare("UPDATE messages SET subject = 'older', status = 'received' WHERE id = 'msg_hidden'").run();
    db.prepare(
      `INSERT INTO attachments (sha256, path, mime, size_bytes, created_at) VALUES (?, ?, 'text/plain', 4, 1)`,
    ).run("ab".repeat(32), outside);

    const list = await client.get(app, "/v1/messages");
    assert.equal(list.statusCode, 200);
    const listed = list.json() as { items: Array<{ id: string; label: string | null; summary: string | null }>; nextCursor: string | null };
    assert.equal(listed.items[0]?.id, "msg_visible");
    assert.equal(listed.items[0]?.label, "phish");
    assert.equal(JSON.stringify(listed).includes("SECRET-BODY-NEEDLE"), false);
    assert.equal(JSON.stringify(listed).includes("rawPath"), false);
    assert.equal(listed.nextCursor, null);

    const page = await client.get(app, "/v1/messages?limit=1");
    const paged = page.json() as { items: Array<{ id: string }>; nextCursor: string | null };
    assert.equal(paged.items.length, 1);
    assert.equal(paged.items[0]?.id, "msg_visible");
    assert.ok(paged.nextCursor);
    const next = await client.get(app, `/v1/messages?limit=1&cursor=${encodeURIComponent(paged.nextCursor ?? "")}`);
    assert.equal((next.json() as { items: Array<{ id: string }> }).items[0]?.id, "msg_hidden");

    const needle = await client.get(app, "/v1/messages?q=SECRET-BODY-NEEDLE");
    const needleBody = needle.json() as { items: Array<{ id: string }> };
    assert.equal(needleBody.items.length, 1);
    assert.equal(needleBody.items[0]?.id, "msg_visible");
    assert.equal(JSON.stringify(needleBody).includes("SECRET-BODY-NEEDLE"), false);
    const byRecipient = await client.get(app, "/v1/messages?q=sink@example.com&label=phish");
    assert.equal((byRecipient.json() as { items: Array<{ id: string }> }).items[0]?.id, "msg_visible");
    const bySubject = await client.get(app, "/v1/messages?q=invoice&label=phish");
    assert.equal((bySubject.json() as { items: Array<{ id: string }> }).items[0]?.id, "msg_visible");
    const junk = await client.get(app, "/v1/messages?label=not-legit");
    const junkIds = (junk.json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
    assert.equal(junkIds.includes("msg_visible"), true);
    assert.equal(junkIds.includes("msg_hidden"), false);
    const badLabel = await client.get(app, "/v1/messages?label=nope");
    assert.equal(badLabel.statusCode, 400);

    const detail = await client.get(app, "/v1/messages/msg_visible");
    const body = detail.json() as { parsed: { text: string }; aiResult: { raw: { secret: boolean } }; rawPath?: string };
    assert.equal(detail.statusCode, 200);
    assert.equal(body.parsed.text, "SECRET-BODY-NEEDLE");
    assert.equal(body.aiResult.raw.secret, true);
    assert.equal(body.rawPath, undefined);
    assert.equal(JSON.stringify(body).includes(stored.relativePath), false);

    const raw = await client.get(app, "/v1/messages/msg_visible/raw");
    assert.equal(raw.statusCode, 200);
    assert.match(String(raw.headers["content-type"] ?? ""), /message\/rfc822/);
    assert.match(String(raw.headers["content-disposition"] ?? ""), /filename="[0-9a-f]{64}\.eml"/);
    assert.equal(raw.body, bytes.toString("utf8"));

    const headers = await client.get(app, "/v1/messages/msg_visible/headers");
    assert.equal(headers.statusCode, 200);
    assert.match(headers.json().headers, /Subject: invoice/);
    assert.equal(String(headers.json().headers).includes("SECRET-BODY-NEEDLE"), false);

    const escaped = await client.get(app, "/v1/messages/msg_hidden/raw");
    assert.equal(escaped.statusCode, 404);
    assert.equal(JSON.stringify(escaped.json()).includes("outside"), false);
    assert.equal(JSON.stringify(escaped.json()).includes("secret-outside"), false);

    const attachment = await client.get(app, `/v1/attachments/${"ab".repeat(32)}`);
    assert.equal(attachment.statusCode, 404);
    assert.equal(JSON.stringify(attachment.json()).includes("outside"), false);

    const text = await client.get(app, "/v1/messages/msg_visible/text");
    assert.equal(text.json().text, "SECRET-BODY-NEEDLE");

    const htmlRes = await client.get(app, "/v1/messages/msg_visible/html");
    assert.equal(htmlRes.statusCode, 200);
    assert.equal(typeof htmlRes.json().html, "string");
    assert.equal(htmlRes.json().subject, "invoice");
    // The html response carries the RFC822 headers too, so the panel opens a mail with one request.
    assert.match(htmlRes.json().headers, /Subject: invoice/);

    await client.csrf(app);
    const reclassify = await client.post(app, "/v1/messages/msg_visible/reclassify", {});
    assert.equal(reclassify.statusCode, 202);
    assert.equal((db.prepare("SELECT type FROM jobs WHERE message_id = 'msg_visible'").get() as { type: string }).type, "classify");
    assert.equal((db.prepare("SELECT action FROM audit_log WHERE action = 'reclassify'").get() as { action: string }).action, "reclassify");

    const stats = await client.get(app, "/v1/stats");
    assert.equal(stats.json().total.phish, 1);
    assert.equal(stats.json().total.unlabeled, 1);

    const saved = await client.post(app, "/v1/mailbox-history", {
      domain: "Example.com",
      localpart: "Admin",
      firstSeen: "2019-01-01T00:00:00.000Z",
      notes: "旧面板",
    });
    assert.equal(saved.statusCode, 201);
    const history = await client.get(app, "/v1/mailbox-history?domain=example.com");
    const items = history.json().items as Array<{ localpart: string; notes: string; firstSeen: string; displayName: string | null }>;
    assert.equal(items[0]?.localpart, "admin");
    assert.equal(items[0]?.notes, "旧面板");
    assert.equal(items[0]?.firstSeen, "2019-01-01T00:00:00.000Z");
    assert.equal(items[0]?.displayName ?? null, null);

    const named = await client.post(app, "/v1/mailbox-history", {
      domain: "example.com",
      localpart: "admin",
      notes: "旧面板",
      displayName: "管理",
    });
    assert.equal(named.statusCode, 201);
    const namedHistory = await client.get(app, "/v1/mailbox-history?domain=example.com");
    assert.equal((namedHistory.json().items as Array<{ displayName: string | null }>)[0]?.displayName, "管理");

    // The name from mailbox history goes on the From line of outgoing mail.
    const queued = await client.post(app, "/v1/outbox", {
      from: "admin@example.com",
      to: ["friend@example.net"],
      subject: "你好",
      text: "正文",
    });
    assert.equal(queued.statusCode, 202);
    const letter = await client.get(app, `/v1/outbox/${queued.json().id}/raw`);
    assert.equal(letter.statusCode, 200);
    assert.match(letter.body, /^From: =\?UTF-8\?B\?[^ ]+ <admin@example\.com>/m);

    const patchRes = await client.patch(app, "/v1/messages/msg_visible/label", { label: "legit" });
    assert.equal(patchRes.statusCode, 200);
    assert.deepEqual(patchRes.json(), {
      ok: true,
      id: "msg_visible",
      label: "legit",
      originalLabel: "phish",
      originalConfidence: 0.9,
    });
    const updatedDetail = await client.get(app, "/v1/messages/msg_visible");
    assert.equal(updatedDetail.json().aiResult.label, "legit");
    assert.equal(updatedDetail.json().aiResult.originalLabel, "phish");
    assert.equal(updatedDetail.json().aiResult.manualOverride, true);
    assert.equal(
      (db.prepare("SELECT action FROM audit_log WHERE action = 'override_label'").get() as { action: string }).action,
      "override_label",
    );

    // Trash tests
    const trashRes = await client.post(app, "/v1/messages/msg_visible/trash", {});
    assert.equal(trashRes.statusCode, 200);
    assert.deepEqual(trashRes.json(), { ok: true, id: "msg_visible", trashed: true });

    // Inbox should not list trashed messages
    const inboxAfterTrash = await client.get(app, "/v1/messages");
    assert.equal((inboxAfterTrash.json().items as Array<{ id: string }>).some((m) => m.id === "msg_visible"), false);

    // Trashed list should include msg_visible
    const trashedList = await client.get(app, "/v1/messages?trashed=true");
    assert.equal((trashedList.json().items as Array<{ id: string }>)[0]?.id, "msg_visible");

    // Trash count
    const trashCount = await client.get(app, "/v1/trash/count");
    assert.equal(trashCount.json().count, 1);

    // Restore message
    const restoreRes = await client.post(app, "/v1/messages/msg_visible/restore", {});
    assert.equal(restoreRes.statusCode, 200);
    assert.deepEqual(restoreRes.json(), { ok: true, id: "msg_visible", trashed: false });

    // Inbox should have msg_visible back
    const inboxAfterRestore = await client.get(app, "/v1/messages");
    assert.equal((inboxAfterRestore.json().items as Array<{ id: string }>).some((m) => m.id === "msg_visible"), true);

    // Permanent delete
    const deleteRes = await client.delete(app, "/v1/messages/msg_visible");
    assert.equal(deleteRes.statusCode, 200);
    assert.deepEqual(deleteRes.json(), { ok: true, id: "msg_visible", deleted: true });

    const deletedDetail = await client.get(app, "/v1/messages/msg_visible");
    assert.equal(deletedDetail.statusCode, 404);

    const odd = await client.get(app, "/v1/messages/%2e%2e%2f%2e%2e%2fetc%2fpasswd");
    assert.equal(odd.statusCode, 404);
    assert.equal(JSON.stringify(odd.json()).includes("passwd"), false);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

test("login is limited to five attempts in five minutes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-api-limit-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  const app = await buildApi({
    config: loadConfig({
      NODE_ENV: "test",
      ROLES: "api",
      MAIL_DATA_DIR: dir,
      ACCEPT_DOMAINS: "example.com",
      API_PASSWORD: password,
      SESSION_SECRET: secret,
      CLASSIFIER: "fake",
    }),
    db,
    codec: gzipCodec(),
    log: false,
  });
  const client = cookieJar();
  try {
    await client.csrf(app);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await client.post(app, "/v1/login", { username: "admin", password: "nope" });
      assert.equal(response.statusCode, 401);
    }
    const blocked = await client.post(app, "/v1/login", { username: "admin", password: "nope" });
    assert.equal(blocked.statusCode, 429);
    assert.deepEqual(blocked.json(), { error: "rate_limited" });
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("default TRUST_PROXY rejects forged X-Forwarded-For from public peers and trusts local/docker proxies", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-api-proxy-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  const app = await buildApi({
    config: loadConfig({
      NODE_ENV: "test",
      ROLES: "api",
      MAIL_DATA_DIR: dir,
      ACCEPT_DOMAINS: "example.com",
      API_PASSWORD: password,
      SESSION_SECRET: secret,
      CLASSIFIER: "fake",
    }),
    db,
    codec: gzipCodec(),
    log: false,
  });
  try {
    const csrfRes = await app.inject({ method: "GET", url: "/v1/csrf", remoteAddress: "203.0.113.9" });
    const cookie = mergeCookie("", csrfRes.headers["set-cookie"]);
    const token = csrfRes.json().token as string;

    // A public peer forging a different X-Forwarded-For per request stays in one rate-limit bucket
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/login",
        remoteAddress: "203.0.113.9",
        headers: {
          cookie,
          "x-csrf-token": token,
          "content-type": "application/json",
          "x-forwarded-for": `198.51.100.${attempt}`,
        },
        payload: { username: "admin", password: "nope" },
      });
      assert.equal(res.statusCode, 401);
    }
    const spoofBlocked = await app.inject({
      method: "POST",
      url: "/v1/login",
      remoteAddress: "203.0.113.9",
      headers: {
        cookie,
        "x-csrf-token": token,
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.99",
      },
      payload: { username: "admin", password: "nope" },
    });
    assert.equal(spoofBlocked.statusCode, 429);

    // A Docker bridge proxy (uniquelocal) forwarding distinct client IPs isolates their buckets
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/login",
        remoteAddress: "172.18.0.1",
        headers: {
          cookie,
          "x-csrf-token": token,
          "content-type": "application/json",
          "x-forwarded-for": `198.51.100.${10 + attempt}`,
        },
        payload: { username: "admin", password: "nope" },
      });
      assert.equal(res.statusCode, 401);
    }
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dlq endpoints list, retry single and retry all dead jobs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-dlq-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  const now = Date.UTC(2026, 8, 21, 12);
  const app = await buildApi({
    config: loadConfig({
      NODE_ENV: "test",
      ROLES: "api",
      MAIL_DATA_DIR: dir,
      ACCEPT_DOMAINS: "example.com",
      API_PASSWORD: password,
      SESSION_SECRET: secret,
      CLASSIFIER: "fake",
    }),
    db,
    codec: gzipCodec(),
    log: false,
    now: () => now,
  });
  const client = cookieJar();
  try {
    await client.csrf(app);
    const login = await client.post(app, "/v1/login", { username: "admin", password });
    assert.equal(login.statusCode, 200);

    // Insert dead jobs
    db.prepare(
      `INSERT INTO jobs (id, type, message_id, status, attempts, max_attempts, run_after, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("job-1", "classify", "msg-1", "dead", 5, 5, now, "openai 503 Service Unavailable", now, now);

    db.prepare(
      `INSERT INTO jobs (id, type, message_id, status, attempts, max_attempts, run_after, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("job-2", "parse", "msg-2", "dead", 5, 5, now, "corrupt body", now, now);

    // List dead jobs
    const listRes = await client.get(app, "/v1/jobs?status=dead");
    assert.equal(listRes.statusCode, 200);
    const list = listRes.json();
    assert.equal(list.items.length, 2);
    assert.equal(list.items[0].lastError, "openai 503 Service Unavailable");

    // Retry single job
    await client.csrf(app);
    const retryOne = await client.post(app, "/v1/jobs/job-1/retry", {});
    assert.equal(retryOne.statusCode, 200);
    assert.deepEqual(retryOne.json(), { ok: true, retried: "job-1" });

    const job1 = db.prepare("SELECT status, attempts, last_error FROM jobs WHERE id = 'job-1'").get() as any;
    assert.equal(job1.status, "queued");
    assert.equal(job1.attempts, 0);
    assert.equal(job1.last_error, null);

    // Retry all dead jobs
    const retryAll = await client.post(app, "/v1/jobs/retry-all", {});
    assert.equal(retryAll.statusCode, 200);
    assert.deepEqual(retryAll.json(), { ok: true, count: 1 });

    const job2 = db.prepare("SELECT status, attempts FROM jobs WHERE id = 'job-2'").get() as any;
    assert.equal(job2.status, "queued");
    assert.equal(job2.attempts, 0);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("settings override notify, domains, and the failure list", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-settings-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  const now = Date.UTC(2026, 8, 21, 12);
  const app = await buildApi({
    config: loadConfig({
      NODE_ENV: "test",
      ROLES: "api",
      MAIL_DATA_DIR: dir,
      ACCEPT_DOMAINS: "example.com",
      NOTIFY_LABELS: "phish,malware",
      NOTIFY_MIN_CONFIDENCE: "0.6",
      API_PASSWORD: password,
      SESSION_SECRET: secret,
      CLASSIFIER: "fake",
      TELEGRAM_BOT_TOKEN: "token",
      TELEGRAM_CHAT_ID: "1",
    }),
    db,
    codec: gzipCodec(),
    log: false,
    now: () => now,
  });
  const client = cookieJar();
  try {
    await client.csrf(app);
    const login = await client.post(app, "/v1/login", { username: "admin", password });
    assert.equal(login.statusCode, 200);

    const initial = await client.get(app, "/v1/settings");
    assert.equal(initial.statusCode, 200);
    assert.deepEqual(initial.json().notifyLabels, ["phish", "malware"]);
    assert.equal(initial.json().notifyMinConfidence, 0.6);
    assert.deepEqual(initial.json().acceptDomains, ["example.com"]);
    assert.equal(initial.json().jobMaxAttempts, 5);
    assert.equal(initial.json().channels.telegram, true);
    assert.equal(initial.json().channels.webhook, false);

    await client.csrf(app);
    const notify = await client.put(app, "/v1/settings/notify", { labels: ["spam"], minConfidence: 0.2 });
    assert.equal(notify.statusCode, 200);
    assert.deepEqual(notify.json().notifyLabels, ["spam"]);

    const domains = await client.put(app, "/v1/settings/domains", { domains: ["example.com", "other.test"] });
    assert.equal(domains.statusCode, 200);
    assert.deepEqual(domains.json().acceptDomains, ["example.com", "other.test"]);
    const empty = await client.put(app, "/v1/settings/domains", { domains: [] });
    assert.equal(empty.statusCode, 400);
    const bogus = await client.put(app, "/v1/settings/domains", { domains: ["*.example.com"] });
    assert.equal(bogus.statusCode, 400);

    const attempts = await client.put(app, "/v1/settings/jobs", { maxAttempts: 3 });
    assert.equal(attempts.statusCode, 200);
    assert.equal(attempts.json().jobMaxAttempts, 3);
    const tooMany = await client.put(app, "/v1/settings/jobs", { maxAttempts: 99 });
    assert.equal(tooMany.statusCode, 400);

    const saved = await client.get(app, "/v1/settings");
    assert.deepEqual(saved.json().acceptDomains, ["example.com", "other.test"]);
    assert.equal(saved.json().jobMaxAttempts, 3);
    assert.equal(saved.json().panelTitle, "邮箱");
    assert.equal(saved.json().labelNames.phish, "钓鱼");

    const names = await client.put(app, "/v1/settings/names", {
      panelTitle: "工资箱",
      labelNames: { phish: "诈骗" },
      domainNames: { "example.com": "主号" },
      senderNames: [{ address: "Payroll@Example.com", name: "会计" }],
    });
    assert.equal(names.statusCode, 200);
    assert.equal(names.json().panelTitle, "工资箱");
    assert.equal(names.json().labelNames.phish, "诈骗");
    assert.equal(names.json().labelNames.spam, "垃圾");
    assert.deepEqual(names.json().domainNames, { "example.com": "主号" });
    assert.deepEqual(names.json().senderNames, [{ address: "payroll@example.com", name: "会计" }]);
    const badName = await client.put(app, "/v1/settings/names", {
      panelTitle: "工资箱",
      labelNames: {},
      domainNames: {},
      senderNames: [{ address: "not an email", name: "x" }],
    });
    assert.equal(badName.statusCode, 400);

    const secret = "sk-live-secret-value-wxyz";
    const ai = await client.put(app, "/v1/settings/ai", {
      channels: [{ provider: "gemini", model: "gemini-2.5-flash", keys: [{ secret }] }],
    });
    assert.equal(ai.statusCode, 200);
    const aiBody = JSON.stringify(ai.json());
    assert.equal(aiBody.includes(secret), false);
    assert.equal(aiBody.includes("sk-live"), false);
    assert.equal(ai.json().aiPool, undefined);
    const savedKey = ai.json().aiChannels.channels[0].keys[0];
    assert.equal(savedKey.tail, "wxyz");
    assert.equal(savedKey.tail.length, 4);
    const listed = await client.get(app, "/v1/settings");
    const listedBody = JSON.stringify(listed.json());
    assert.equal(listedBody.includes(secret), false);
    assert.equal(listed.json().aiChannels.channels[0].keys[0].tail, "wxyz");
    assert.equal(listed.json().aiEnabled, true);
    assert.equal(listed.json().aiThinking, "low");
    assert.equal(listed.json().passwordSet, false);
    const behavior = await client.put(app, "/v1/settings/ai", {
      channels: [{ provider: "gemini", model: "gemini-2.5-flash", keys: [{ id: savedKey.id }] }],
      enabled: false,
      thinking: "high",
    });
    assert.equal(behavior.statusCode, 200);
    assert.equal(behavior.json().aiEnabled, false);
    assert.equal(behavior.json().aiThinking, "high");
    const changed = await client.put(app, "/v1/settings/password", {
      current: password,
      next: "replacement-password",
    });
    assert.equal(changed.statusCode, 200);
    const stale = await client.post(app, "/v1/login", { username: "admin", password });
    assert.equal(stale.statusCode, 401);
    const renewed = await client.post(app, "/v1/login", { username: "admin", password: "replacement-password" });
    assert.equal(renewed.statusCode, 200);
    await client.csrf(app);
    assert.equal(JSON.stringify((await client.get(app, "/v1/settings")).json()).includes("scrypt:"), false);

    db.prepare(
      `INSERT INTO messages (id, sha256, raw_path, size_bytes, received_at, envelope_to, domains, smtp_meta, subject, from_addr, status, created_at, updated_at)
       VALUES ('msg-1', ?, 'raw/a', 1, ?, '["a@example.com"]', '["example.com"]', '{}', '工资条', 'payroll@example.com', 'received', ?, ?)`,
    ).run("ab".repeat(32), now, now, now);
    const unread = await client.get(app, "/v1/messages?limit=10");
    const unreadItems = unread.json().items as Array<{ id: string; read: boolean }>;
    assert.equal(unreadItems.find((item) => item.id === "msg-1")?.read, false);
    const counts = await client.get(app, "/v1/unread");
    assert.equal(counts.statusCode, 200);
    const before = counts.json() as { inbox: number; spam: number };
    assert.equal(before.inbox >= 1, true);
    const seen = await client.post(app, "/v1/messages/msg-1/read", {});
    assert.equal(seen.statusCode, 200);
    const read = await client.get(app, "/v1/messages?limit=10");
    const readItems = read.json().items as Array<{ id: string; read: boolean }>;
    assert.equal(readItems.find((item) => item.id === "msg-1")?.read, true);
    const after = (await client.get(app, "/v1/unread")).json() as { inbox: number; spam: number };
    assert.equal(after.inbox, before.inbox - 1);
    assert.equal(after.spam, before.spam);
    const insertJob = (id: string, type: string, status: string, attempts: number) => {
      db.prepare(
        `INSERT INTO jobs (id, type, message_id, status, attempts, max_attempts, run_after, last_error, created_at, updated_at)
         VALUES (?, ?, 'msg-1', ?, ?, 5, ?, 'boom', ?, ?)`,
      ).run(id, type, status, attempts, now, now, now);
    };
    insertJob("job-dead", "classify", "dead", 5);
    insertJob("job-retry", "parse", "queued", 2);
    insertJob("job-fresh", "auth", "queued", 0);
    insertJob("job-done", "notify", "done", 1);

    const open = await client.get(app, "/v1/jobs?scope=open");
    const openIds = open.json().items.map((item: { id: string }) => item.id).sort();
    assert.deepEqual(openIds, ["job-dead", "job-retry"]);
    const letter = open.json().items.find((item: { id: string }) => item.id === "job-dead");
    assert.equal(letter.messageSubject, "工资条");
    assert.equal(letter.messageFrom, "payroll@example.com");
    assert.equal(letter.messageTo, "a@example.com");

    const retrying = await client.get(app, "/v1/jobs?scope=retrying");
    assert.deepEqual(retrying.json().items.map((item: { id: string }) => item.id), ["job-retry"]);

    const summary = await client.get(app, "/v1/jobs/summary");
    assert.equal(summary.json().dead, 1);
    assert.equal(summary.json().retrying, 1);
    assert.equal(summary.json().open, 2);

    const stopped = await client.get(app, "/v1/jobs?scope=stopped");
    assert.deepEqual(stopped.json().items.map((item: { id: string }) => item.id), ["job-dead"]);

    const dismiss = await client.post(app, "/v1/jobs/job-dead/dismiss", {});
    assert.equal(dismiss.statusCode, 200);
    assert.deepEqual(dismiss.json(), { ok: true, dismissed: "job-dead" });
    const afterDismiss = await client.get(app, "/v1/jobs/summary");
    assert.equal(afterDismiss.json().dead, 0);
    assert.equal(afterDismiss.json().dismissed, 1);
    assert.equal(afterDismiss.json().open, 1);

    const retryLetter = await client.post(app, "/v1/jobs/retry-message", { messageId: "msg-1" });
    assert.equal(retryLetter.statusCode, 200);
    assert.equal(retryLetter.json().count, 0);
    const revive = await client.post(app, "/v1/jobs/job-dead/retry", {});
    assert.equal(revive.statusCode, 404);
    db.prepare("UPDATE jobs SET status = 'dead', attempts = 5 WHERE id = 'job-dead'").run();
    const again = await client.post(app, "/v1/jobs/retry-message", { messageId: "msg-1" });
    assert.equal(again.json().count, 1);
    const revived = db.prepare("SELECT status, attempts FROM jobs WHERE id = 'job-dead'").get() as { status: string; attempts: number };
    assert.equal(revived.status, "queued");
    assert.equal(revived.attempts, 0);

    const badBlock = await client.put(app, "/v1/settings/blocklist", { addresses: ["not an email"] });
    assert.equal(badBlock.statusCode, 400);
    const savedBlock = await client.put(app, "/v1/settings/blocklist", { addresses: ["Keep@Example.com"] });
    assert.equal(savedBlock.statusCode, 200);
    assert.deepEqual(savedBlock.json().blockedSenders, ["keep@example.com"]);
    const blocked = await client.post(app, "/v1/messages/msg-1/block", {});
    assert.equal(blocked.statusCode, 200);
    assert.equal(blocked.json().trashed, true);
    assert.deepEqual(blocked.json().blockedSenders, ["keep@example.com", "payroll@example.com"]);
    const stillThere = await client.get(app, "/v1/messages?trashed=true&limit=10");
    const trashedIds = stillThere.json().items.map((item: { id: string }) => item.id);
    assert.equal(trashedIds.includes("msg-1"), true);
    const visible = await client.get(app, "/v1/messages?limit=10");
    const visibleIds = visible.json().items.map((item: { id: string }) => item.id);
    assert.equal(visibleIds.includes("msg-1"), false);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a restarted api keeps the signed-in session", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-session-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  const config = loadConfig({
    NODE_ENV: "test",
    ROLES: "api",
    MAIL_DATA_DIR: dir,
    ACCEPT_DOMAINS: "example.com",
    API_USERNAME: "admin",
    API_PASSWORD: password,
    SESSION_SECRET: secret,
    CLASSIFIER: "fake",
    API_HOST: "127.0.0.1",
    API_PORT: "8080",
  });
  const first = await buildApi({ config, db, codec: gzipCodec(), log: false });
  const client = cookieJar();
  try {
    await client.csrf(first);
    const login = await client.post(first, "/v1/login", { username: "admin", password });
    assert.equal(login.statusCode, 200);
    const loginCookie = String(login.headers["set-cookie"]);
    assert.match(loginCookie, /Expires=/);
    const loginExpires = loginCookie.match(/Expires=([^;]+)/);
    assert.ok(loginExpires && loginExpires[1]);
    const loginDays = (new Date(loginExpires[1]).getTime() - Date.now()) / 86400000;
    assert.ok(loginDays > 14 && loginDays <= 15.1);
    await first.close();
    const second = await buildApi({ config, db, codec: gzipCodec(), log: false });
    try {
      const me = await client.get(second, "/v1/me");
      assert.equal(me.statusCode, 200);
      assert.deepEqual(me.json(), { user: "admin" });
      const meCookie = String(me.headers["set-cookie"]);
      assert.match(meCookie, /Expires=/);
      const meExpires = meCookie.match(/Expires=([^;]+)/);
      assert.ok(meExpires && meExpires[1]);
      const meDays = (new Date(meExpires[1]).getTime() - Date.now()) / 86400000;
      assert.ok(meDays > 14 && meDays <= 15.1);
    } finally {
      await second.close();
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a reset code mailed to the account email replaces the password", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-reset-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  const account = "owner@example.com";
  let clock = Date.UTC(2026, 9, 14, 9, 0, 0);
  const app = await buildApi({
    config: loadConfig({
      NODE_ENV: "test",
      ROLES: "api",
      MAIL_DATA_DIR: dir,
      ACCEPT_DOMAINS: "example.com",
      API_USERNAME: account,
      API_PASSWORD: password,
      SESSION_SECRET: secret,
      CLASSIFIER: "fake",
    }),
    db,
    codec: gzipCodec(),
    log: false,
    now: () => clock,
  });
  const owner = cookieJar();
  const other = cookieJar();
  try {
    await owner.csrf(app);
    const login = await owner.post(app, "/v1/login", { username: account, password });
    assert.equal(login.statusCode, 200);

    await other.csrf(app);
    const missing = await other.post(app, "/v1/password/forgot", { email: "nope@example.com" });
    assert.equal(missing.statusCode, 200);
    assert.deepEqual(missing.json(), { ok: true });
    assert.equal(outboxCount(db), 0);

    const sent = await other.post(app, "/v1/password/forgot", { email: "Owner@Example.com" });
    assert.equal(sent.statusCode, 200);
    assert.equal(JSON.stringify(sent.json()).includes("验证码"), false);
    const again = await other.post(app, "/v1/password/forgot", { email: account });
    assert.equal(again.statusCode, 200);
    assert.equal(outboxCount(db), 1);

    const code = await readResetCode(dir, db);
    const stored = db.prepare("SELECT value FROM settings WHERE key = 'password_reset'").get() as { value: string };
    assert.equal(stored.value.includes(code), false);
    const letter = db.prepare("SELECT from_addr, to_addrs, subject FROM outbox").get() as { from_addr: string; to_addrs: string; subject: string };
    assert.equal(letter.from_addr, "noreply@example.com");
    assert.deepEqual(JSON.parse(letter.to_addrs), ["owner@example.com"]);
    assert.equal(letter.subject, "登录验证码");

    const wrong = code === "000000" ? "111111" : "000000";
    const bad = await other.post(app, "/v1/password/reset", { email: account, code: wrong, next: "replacement-password" });
    assert.equal(bad.statusCode, 401);
    const stranger = await other.post(app, "/v1/password/reset", { email: "nope@example.com", code, next: "replacement-password" });
    assert.equal(stranger.statusCode, 401);
    assert.equal(outboxCount(db), 1);

    const reset = await other.post(app, "/v1/password/reset", { email: account, code, next: "replacement-password" });
    assert.equal(reset.statusCode, 200);
    const reused = await other.post(app, "/v1/password/reset", { email: account, code, next: "replacement-password-2" });
    assert.equal(reused.statusCode, 401);
    assert.equal((await owner.get(app, "/v1/me")).statusCode, 401);

    await other.csrf(app);
    const stale = await other.post(app, "/v1/login", { username: account, password });
    assert.equal(stale.statusCode, 401);
    const renewed = await other.post(app, "/v1/login", { username: account, password: "replacement-password" });
    assert.equal(renewed.statusCode, 200);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'password_reset'").get(), undefined);

    clock += 61_000;
    await other.csrf(app);
    const resent = await other.post(app, "/v1/password/forgot", { email: account });
    assert.equal(resent.statusCode, 200);
    assert.equal(outboxCount(db), 2);
    const nextCode = await readResetCode(dir, db);
    assert.notEqual(nextCode, code);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const guess = nextCode === "222222" ? "333333" : "222222";
      const failed = await other.post(app, "/v1/password/reset", { email: account, code: guess, next: "another-password-value" });
      assert.equal(failed.statusCode, 401);
    }
    const burned = await other.post(app, "/v1/password/reset", { email: account, code: nextCode, next: "another-password-value" });
    assert.equal(burned.statusCode, 401);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function outboxCount(db: ReturnType<typeof openDatabase>): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }).n;
}

async function readSent(dir: string, db: ReturnType<typeof openDatabase>): Promise<string> {
  const row = db.prepare("SELECT raw_path, sha256 FROM outbox ORDER BY created_at DESC LIMIT 1").get() as { raw_path: string; sha256: string };
  const raw = (await readRaw(dir, row.raw_path, gzipCodec(), row.sha256)).toString("utf8");
  const splitAt = raw.indexOf("\r\n\r\n");
  const head = splitAt >= 0 ? raw.slice(0, splitAt) : raw;
  const body = splitAt >= 0 ? raw.slice(splitAt + 4) : "";
  if (/Content-Transfer-Encoding: base64/i.test(head)) return Buffer.from(body.replace(/\s/g, ""), "base64").toString("utf8");
  return body;
}

async function readResetCode(dir: string, db: ReturnType<typeof openDatabase>): Promise<string> {
  const text = await readSent(dir, db);
  const found = text.match(/验证码 (\d{6})/);
  assert.ok(found && found[1]);
  return found[1];
}

function cookieJar() {
  let cookie = "";
  let token = "";
  return {
    async csrf(app: Awaited<ReturnType<typeof buildApi>>) {
      const response = await app.inject({ method: "GET", url: "/v1/csrf", headers: cookie ? { cookie } : {} });
      cookie = mergeCookie(cookie, response.headers["set-cookie"]);
      token = response.json().token as string;
      assert.equal(response.statusCode, 200);
      assert.equal(typeof token, "string");
    },
    async get(app: Awaited<ReturnType<typeof buildApi>>, url: string): Promise<Injected> {
      const response = (await app.inject({ method: "GET", url, headers: { cookie } })) as Injected;
      cookie = mergeCookie(cookie, response.headers["set-cookie"]);
      return response;
    },
    async post(
      app: Awaited<ReturnType<typeof buildApi>>,
      url: string,
      payload: Record<string, unknown>,
    ): Promise<Injected> {
      const response = (await app.inject({
        method: "POST",
        url,
        headers: { cookie, "x-csrf-token": token, "content-type": "application/json" },
        payload,
      })) as Injected;
      cookie = mergeCookie(cookie, response.headers["set-cookie"]);
      return response;
    },
    async put(
      app: Awaited<ReturnType<typeof buildApi>>,
      url: string,
      payload: Record<string, unknown>,
    ): Promise<Injected> {
      const response = (await app.inject({
        method: "PUT",
        url,
        headers: { cookie, "x-csrf-token": token, "content-type": "application/json" },
        payload,
      })) as Injected;
      cookie = mergeCookie(cookie, response.headers["set-cookie"]);
      return response;
    },
    async patch(
      app: Awaited<ReturnType<typeof buildApi>>,
      url: string,
      payload: Record<string, unknown>,
    ): Promise<Injected> {
      const response = (await app.inject({
        method: "PATCH",
        url,
        headers: { cookie, "x-csrf-token": token, "content-type": "application/json" },
        payload,
      })) as Injected;
      cookie = mergeCookie(cookie, response.headers["set-cookie"]);
      return response;
    },
    async delete(app: Awaited<ReturnType<typeof buildApi>>, url: string): Promise<Injected> {
      const response = (await app.inject({
        method: "DELETE",
        url,
        headers: { cookie, "x-csrf-token": token },
      })) as Injected;
      cookie = mergeCookie(cookie, response.headers["set-cookie"]);
      return response;
    },
  };
}

function mergeCookie(current: string, setCookie: string | string[] | undefined): string {
  const jar = new Map<string, string>();
  for (const part of current.split(";").filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq > 0) jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const lines = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const line of lines) {
    const pair = (line.split(";")[0] ?? "").trim();
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return [...jar].map(([key, value]) => `${key}=${value}`).join("; ");
}
