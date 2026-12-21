import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildApi } from "../src/api/app.js";
import { gzipCodec } from "../src/compress.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { createLogger, prettyLine, quietLibraryLog, recentLogs, speak, type CompactLog } from "../src/log.js";
import { migrationsDir } from "../src/paths.js";

function readLines(dir: string): string[] {
  const file = path.join(dir, "flytrap.log");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
}

test("the log file is compact jsonl and a restart appends", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-log-"));
  const log = createLogger({ level: "info", dir, stdout: false, pretty: false });
  log.info(
    {
      messageId: "01MSG",
      jobId: "01JOB",
      provider: "gemini",
      model: "gemini-2.5-flash",
      ms: 842,
      fallback: true,
      key: "sk-1234567890abcdef",
      attempt: 2,
      status: "legit",
      sha256: "abc",
      remoteIp: "1.2.3.4",
      password: "secret-value",
    },
    "classified",
  );
  log.debug({ err: "hidden" }, "smtp chatter");
  const again = createLogger({ level: "info", dir, stdout: false, pretty: false });
  again.error({ err: "bad sk-abcdefghijklmnopqrstuvwxyz AIzaSyA1234567890" }, "job failed");

  const lines = readLines(dir);
  assert.equal(lines.length, 2);
  const rec = JSON.parse(lines[0] ?? "") as CompactLog;
  assert.match(rec.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(rec.level, "info");
  assert.equal(rec.msg, "classified");
  assert.equal(rec.msgId, "01MSG");
  assert.equal(rec.jobId, "01JOB");
  assert.equal(rec.provider, "gemini");
  assert.equal(rec.model, "gemini-2.5-flash");
  assert.equal(rec.ms, 842);
  assert.equal(rec.fallback, true);
  assert.equal(rec.key, "cdef");
  assert.equal(rec.attempt, 2);
  assert.equal(rec.status, "legit");
  assert.equal("sha256" in rec, false);
  assert.equal("remoteIp" in rec, false);
  assert.equal("password" in rec, false);
  assert.equal(lines[0]?.includes("1.2.3.4"), false);
  assert.equal(lines[0]?.includes("secret-value"), false);
  assert.equal(lines.join("\n").includes("sk-"), false);
  assert.equal(lines.join("\n").includes("AIza"), false);
  assert.match(lines[1] ?? "", /\[redacted\]/);
  assert.match(speak(rec), /^Classified: message 01MSG, job 01JOB, legit, gemini\/gemini-2\.5-flash, 842ms, fallback, key cdef, attempt 2\.$/);
  assert.match(prettyLine(rec), /INFO\s+Classified:/);
});

test("rotation keeps five files and drops the oldest", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-log-rot-"));
  const log = createLogger({ level: "info", dir, stdout: false, maxBytes: 80, maxFiles: 5 });
  for (let n = 1; n <= 8; n += 1) log.info({ status: `item-${n}` }, "tick");
  const names = fs.readdirSync(dir).filter((name) => name.startsWith("flytrap.log")).sort();
  assert.deepEqual(names, ["flytrap.log", "flytrap.log.1", "flytrap.log.2", "flytrap.log.3", "flytrap.log.4"]);
  const all = names.map((name) => fs.readFileSync(path.join(dir, name), "utf8")).join("\n");
  assert.match(fs.readFileSync(path.join(dir, "flytrap.log"), "utf8"), /item-8/);
  assert.equal(all.includes("item-1"), false);
});

test("smtp library info is dropped at info level and errors stay", () => {
  const seen: string[] = [];
  const log = createLogger({ level: "info", stdout: false, onLine: (line) => seen.push(line) });
  const quiet = quietLibraryLog(log);
  quiet.info({ tnx: "connection" }, "Connection from %s", "mx.example");
  quiet.error({ err: "socket reset" }, "smtp socket error");
  assert.equal(seen.length, 1);
  const rec = JSON.parse(seen[0] ?? "") as CompactLog;
  assert.equal(rec.msg, "smtp socket error");
  assert.equal(rec.err, "socket reset");
  assert.equal(rec.level, "error");
});

test("the panel ring stores the jsonl line", () => {
  const before = recentLogs().length;
  const log = createLogger({ level: "info", capture: true, stdout: false });
  log.warn("database ready");
  const lines = recentLogs();
  assert.equal(lines.length, before + 1);
  const rec = JSON.parse(lines.at(-1) ?? "") as CompactLog;
  assert.equal(rec.msg, "database ready");
  assert.equal(rec.level, "warn");
  assert.equal(speak(rec), "Database ready.");
});

test("successful requests stay quiet and a 4xx is one jsonl line", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-log-http-"));
  const lines: string[] = [];
  const log = createLogger({ level: "info", stdout: false, onLine: (line) => lines.push(line) });
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  const app = await buildApi({
    config: loadConfig({
      NODE_ENV: "test",
      ROLES: "api",
      MAIL_DATA_DIR: dir,
      ACCEPT_DOMAINS: "example.com",
      API_PASSWORD: "test-password-value",
      SESSION_SECRET: "0123456789abcdef0123456789abcdef",
      CLASSIFIER: "fake",
    }),
    db,
    codec: gzipCodec(),
    log,
  });
  try {
    const ok = await app.inject({ method: "GET", url: "/healthz" });
    assert.equal(ok.statusCode, 200);
    const missing = await app.inject({ method: "GET", url: "/v1/not-a-route" });
    assert.equal(missing.statusCode, 401);
    const httpLines = lines.filter((line) => line.includes('"msg":"http"'));
    assert.equal(httpLines.length, 1);
    const rec = JSON.parse(httpLines[0] ?? "") as CompactLog;
    assert.equal(rec.level, "warn");
    assert.equal(rec.status, 401);
    assert.equal(rec.err, "GET /v1/not-a-route");
    assert.match(speak(rec), /^HTTP GET \/v1\/not-a-route returned 401/);
  } finally {
    await app.close();
    db.close();
  }
});

test("an http record reads as one sentence", () => {
  const rec: CompactLog = {
    time: "2026-12-22T13:04:11.000Z",
    level: "warn",
    msg: "http",
    status: 404,
    ms: 3,
    err: "GET /v1/missing",
  };
  assert.equal(speak(rec), "HTTP GET /v1/missing returned 404 in 3ms.");
});
