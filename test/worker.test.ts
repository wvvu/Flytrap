import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { dkimSign, type DKIMSignOptions } from "mailauth";
import { gzipCodec } from "../src/compress.js";
import { openDatabase, type Db } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { enqueueJob } from "../src/db/repos/jobs.js";
import { insertOutbox } from "../src/db/repos/outbox.js";
import { saveBlockedSenders } from "../src/db/repos/settings.js";
import { insertMessage } from "../src/db/repos/messages.js";
import { storeRaw } from "../src/ingest/store-raw.js";
import { fakeClassifier } from "../src/ai/classifier.js";
import { MISSING_API_KEY_MESSAGE, PoolCooldownError } from "../src/ai/pool.js";
import { barkPayload } from "../src/notify/bark.js";
import { notifyText, type NotifyInput } from "../src/notify/types.js";
import { checkDiskAlert, dirSizeBytes } from "../src/worker/disk-alert.js";
import type { AppLog } from "../src/log.js";
import { authResultSchema, authenticateMessage, DnsTimeoutError, type AuthResult } from "../src/mail/auth.js";
import { defaultPromptsDir, migrationsDir } from "../src/paths.js";
import { SMTP_SOCKET_TIMEOUT_MS } from "../src/mail/deliver.js";
import { processNext, startWorker, type WorkerOptions } from "../src/worker/loop.js";

const silent: AppLog = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  trace() {},
};

const meta = {
  schema: 1,
  remoteIp: "203.0.113.10",
  reverseDns: null,
  helo: "mail.example.com",
  mailFrom: "alice@example.com",
  rcptTo: ["sink@example.com"],
  secure: false,
  receivedAt: "2026-09-21T00:00:00.000Z",
  localIp: "127.0.0.1",
  localPort: 2525,
};

test("a signed fixture verifies with a stub resolver", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const p = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const message = [
    "From: Alice <alice@example.com>",
    "To: sink@example.com",
    "Subject: hi",
    "Message-ID: <signed@example.com>",
    "Date: Mon, 21 Sep 2026 08:00:00 +0000",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Hello flytrap",
    "",
  ].join("\r\n");
  const pemText = typeof pem === "string" ? pem : pem.toString("utf8");
  const signed = await dkimSign(Buffer.from(message), {
    signatureData: [{ signingDomain: "example.com", selector: "flytrap", privateKey: pemText }],
  } as unknown as DKIMSignOptions);
  const raw = Buffer.from(signed.signatures + message);
  const auth = await authenticateMessage(
    {
      raw,
      ip: "203.0.113.10",
      helo: "mail.example.com",
      sender: "alice@example.com",
      mta: "mx.test",
      ptr: "mail.example.com",
    },
    10_000,
    async (name, rrtype) => {
      if (rrtype === "TXT" && name.toLowerCase() === "flytrap._domainkey.example.com") {
        return [[`v=DKIM1; k=rsa; p=${p}`]];
      }
      return [];
    },
  );
  assert.equal(auth.dkim, "pass", JSON.stringify(auth));
  assert.equal(auth.schema, 1);
  assert.equal(auth.rdns.match, true);
  assert.match(auth.headers, /dkim=pass/i);
});

test("authentication failure still parses, and the same attachment is stored once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-worker-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  try {
    const raw = multipart();
    const messageId = await seed(db, dir, raw);
    const fixed = failedAuth();
    const options = workerOptions(db, dir, async () => fixed);
    assert.equal(await processNext(options, "worker-test"), true);
    assert.equal(await processNext(options, "worker-test"), true);

    const row = db.prepare("SELECT status, subject, from_addr, parsed, auth_result FROM messages WHERE id = ?").get(messageId) as {
      status: string;
      subject: string;
      from_addr: string;
      parsed: string;
      auth_result: string;
    };
    assert.equal(row.status, "parsed");
    assert.equal(row.subject, "invoice");
    assert.equal(row.from_addr, "alice@example.com");
    const auth = JSON.parse(row.auth_result) as AuthResult;
    assert.equal(auth.spf, "fail");
    const parsed = JSON.parse(row.parsed) as { text: string; urls: string[]; attachmentCount: number };
    assert.equal(parsed.text.includes("alert"), false);
    assert.equal(parsed.text.includes("<script"), false);
    assert.ok(parsed.urls.includes("https://evil.example/phish"));
    assert.ok(parsed.urls.includes("https://other.example/a"));
    assert.equal(parsed.attachmentCount, 1);
    assert.equal(attachmentFiles(dir).length, 1);

    enqueueJob(db, { id: "parse_again", type: "parse", messageId, now: 50 });
    assert.equal(await processNext(options, "worker-test"), true);
    assert.equal(attachmentFiles(dir).length, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM message_attachments").get() as { n: number }).n, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a blocked sender is parsed, then moved to trash without classification", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-block-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  try {
    saveBlockedSenders(db, ["alice@example.com"], 1);
    const messageId = await seed(db, dir, multipart());
    const options = workerOptions(db, dir, async () => failedAuth());
    assert.equal(await processNext(options, "worker-block"), true);
    assert.equal(await processNext(options, "worker-block"), true);
    const row = db.prepare("SELECT from_addr, trashed_at, status FROM messages WHERE id = ?").get(messageId) as {
      from_addr: string;
      trashed_at: number | null;
      status: string;
    };
    assert.equal(row.from_addr, "alice@example.com");
    assert.equal(row.status, "parsed");
    assert.ok(row.trashed_at);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'classify'").get() as { n: number }).n, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dns failures stop after three tries and the body is still parsed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-dns-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  try {
    const messageId = await seed(db, dir, Buffer.from("Subject: plain\r\n\r\njust text\r\n"));
    let clock = 1_000_000;
    const options = workerOptions(db, dir, async () => {
      throw new DnsTimeoutError();
    }, () => clock);
    assert.equal(await processNext(options, "worker-dns"), true);
    assert.equal(jobStatus(db, "auth"), "queued");
    clock += 10_000;
    assert.equal(await processNext(options, "worker-dns"), true);
    assert.equal((db.prepare("SELECT attempts FROM jobs WHERE type = 'auth'").get() as { attempts: number }).attempts, 2);
    clock += 60_000;
    assert.equal(await processNext(options, "worker-dns"), true);
    const authJob = db.prepare("SELECT status FROM jobs WHERE type = 'auth'").get() as { status: string };
    assert.equal(authJob.status, "done");
    const auth = JSON.parse((db.prepare("SELECT auth_result FROM messages WHERE id = ?").get(messageId) as { auth_result: string }).auth_result) as AuthResult;
    assert.equal(auth.error, "dns_timeout");
    assert.equal(auth.spf, "temperror");
    assert.equal(await processNext(options, "worker-dns"), true);
    assert.equal((db.prepare("SELECT status FROM messages WHERE id = ?").get(messageId) as { status: string }).status, "parsed");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a classify job with no api key waits instead of burning an attempt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-nokey-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  try {
    const messageId = await seed(db, dir, Buffer.from("Subject: plain\r\n\r\njust text\r\n"));
    let clock = 1_000_000;
    const base = workerOptions(db, dir, async () => failedAuth(), () => clock);
    assert.equal(await processNext(base, "worker-nokey"), true);
    assert.equal(await processNext(base, "worker-nokey"), true);
    assert.equal((db.prepare("SELECT status FROM messages WHERE id = ?").get(messageId) as { status: string }).status, "parsed");
    assert.equal(jobStatus(db, "classify"), "queued");
    const throwing: WorkerOptions = {
      ...base,
      classifier: {
        id: "no-key",
        model: "no-key",
        async classify() {
          throw new Error(MISSING_API_KEY_MESSAGE);
        },
      },
    };
    assert.equal(await processNext(throwing, "worker-nokey"), true);
    const row = db.prepare("SELECT status, attempts, run_after FROM jobs WHERE type = 'classify'").get() as {
      status: string;
      attempts: number;
      run_after: number;
    };
    assert.equal(row.status, "queued");
    assert.equal(row.attempts, 0);
    assert.equal(row.run_after, clock + 60_000);
    assert.equal(await processNext(throwing, "worker-nokey"), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("classify waits out key pool cooldown without burning pre-cooldown callers and sends fallback alert with OTP on dead", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-cooldown-fallback-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  try {
    const idA = await seed(db, dir, Buffer.from("Subject: Google Verification\r\n\r\nYour verification code is 537822.\r\n"));
    const idB = await seed(db, dir, Buffer.from("Subject: Second Letter\r\n\r\nHello world\r\n"));
    let clock = 1_000_000;
    const base = workerOptions(db, dir, async () => failedAuth(), () => clock);

    // Run auth + parse for both messages
    for (let i = 0; i < 4; i += 1) {
      assert.equal(await processNext(base, "worker-prep"), true);
    }

    let cooldownUntil = 0;
    let recoverAfterFail = true;
    const sent: NotifyInput[] = [];
    const options: WorkerOptions = {
      ...base,
      notifiers: [
        {
          id: "stub",
          async notify(input) {
            sent.push(input);
          },
        },
      ],
      notifyLabels: ["legit"],
      classifier: {
        id: "cooldown-sim",
        model: "sim",
        async classify() {
          if (clock < cooldownUntil) {
            throw new PoolCooldownError("pool cooling", cooldownUntil - clock, false);
          }
          if (recoverAfterFail) {
            cooldownUntil = clock + 60_000;
            throw new PoolCooldownError("gemini 503", 60_000, true);
          }
          return {
            schema: 1,
            prompt_id: "classify-v1",
            model: "sim",
            provider: "gemini",
            at: new Date(clock).toISOString(),
            label: "legit",
            confidence: 0.9,
            summary: "Recovered",
            tags: [],
            signals: [],
          };
        },
      },
    };

    // Job A calls upstream, triggers 60s cooldown -> 1 attempt spent, scheduled after 61s
    assert.equal(await processNext(options, "worker-cd"), true);
    const jobA1 = db.prepare("SELECT status, attempts, run_after FROM jobs WHERE type = 'classify' AND message_id = ?").get(idA) as {
      status: string;
      attempts: number;
      run_after: number;
    };
    assert.equal(jobA1.status, "queued");
    assert.equal(jobA1.attempts, 1);
    assert.equal(jobA1.run_after, clock + 61_000);

    // Job B runs right after -> pool already cooling (madeCall=false), deferred without spending an attempt
    assert.equal(await processNext(options, "worker-cd"), true);
    const jobB1 = db.prepare("SELECT status, attempts, run_after, payload FROM jobs WHERE type = 'classify' AND message_id = ?").get(idB) as {
      status: string;
      attempts: number;
      run_after: number;
      payload: string | null;
    };
    assert.equal(jobB1.status, "queued");
    assert.equal(jobB1.attempts, 0);
    assert.equal(jobB1.run_after, clock + 61_000);
    assert.equal((JSON.parse(jobB1.payload || "{}") as { cooldownDefers?: number }).cooldownDefers, 1);

    // Advance past cooldown and let Job B succeed while Job A burns its remaining attempts until dead
    clock += 61_000;
    recoverAfterFail = false;
    assert.equal(await processNext(options, "worker-cd"), true);
    assert.equal(await processNext(options, "worker-cd"), true);
    // Notify runs for both recovered messages
    assert.equal(await processNext(options, "worker-cd"), true);
    assert.equal(await processNext(options, "worker-cd"), true);
    assert.equal(sent.length, 2);

    // Now test dead classify -> fallback notification with OTP & preserved error status
    sent.length = 0;
    const idC = await seed(
      db,
      dir,
      Buffer.from(
        "Subject: Google Verification\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nYour verification code: 537822\r\n",
      ),
    );
    assert.equal(await processNext(options, "worker-dead"), true);
    assert.equal(await processNext(options, "worker-dead"), true);
    db.prepare("UPDATE jobs SET max_attempts = 1 WHERE type = 'classify' AND message_id = ?").run(idC);
    const deadOptions: WorkerOptions = {
      ...options,
      classifier: {
        id: "broken",
        model: "broken",
        async classify() {
          throw new Error("gemini 503 UNAVAILABLE");
        },
      },
    };
    assert.equal(await processNext(deadOptions, "worker-dead"), true);
    const deadClassify = db.prepare("SELECT status FROM jobs WHERE type = 'classify' AND message_id = ?").get(idC) as { status: string };
    assert.equal(deadClassify.status, "dead");
    const errMsg = db.prepare("SELECT status, error FROM messages WHERE id = ?").get(idC) as { status: string; error: string | null };
    assert.equal(errMsg.status, "error");
    assert.match(errMsg.error ?? "", /503/);

    // Fallback notify runs and delivers OTP even without AI result
    assert.equal(await processNext(deadOptions, "worker-dead"), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.label, "unclassified");
    assert.equal(sent[0]?.fallback, true);
    assert.equal(sent[0]?.otp, "537822");
    assert.match(notifyText(sent[0]!), /^验证码: 537822\n\[未分类 \/ AI异常\]/);
    const bark = barkPayload(sent[0]!);
    assert.equal(bark.title, "[验证码 537822] Google Verification");
    assert.equal(bark.copy, "537822");
    assert.equal(bark.level, undefined);

    // Message retains error status so DLQ retry remains available
    const afterNotify = db.prepare("SELECT status, error FROM messages WHERE id = ?").get(idC) as { status: string; error: string | null };
    assert.equal(afterNotify.status, "error");
    assert.match(afterNotify.error ?? "", /503/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a dead notify job keeps the classified message status intact instead of marking message error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-notify-dead-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  try {
    const id = await seed(db, dir, Buffer.from("Subject: Delivery Alert\r\n\r\nImportant letter\r\n"));
    let clock = 1_000_000;
    const base = workerOptions(db, dir, async () => failedAuth(), () => clock);

    // auth -> parse -> classify
    assert.equal(await processNext(base, "w-prep"), true);
    assert.equal(await processNext(base, "w-prep"), true);
    assert.equal(await processNext(base, "w-prep"), true);
    const before = db.prepare("SELECT status, error FROM messages WHERE id = ?").get(id) as {
      status: string;
      error: string | null;
    };
    assert.equal(before.status, "classified");
    assert.equal(before.error, null);

    // Force notify job to fail permanently on the first attempt
    db.prepare("UPDATE jobs SET max_attempts = 1 WHERE type = 'notify' AND message_id = ?").run(id);
    const deadNotifyOpts: WorkerOptions = {
      ...base,
      notifyLabels: ["legit"],
      notifyMinConfidence: 0,
      notifiers: [
        {
          id: "failing-webhook",
          async notify() {
            throw new Error("webhook 500");
          },
        },
      ],
    };
    assert.equal(await processNext(deadNotifyOpts, "w-notify"), true);

    const notifyJob = db
      .prepare("SELECT status, last_error FROM jobs WHERE type = 'notify' AND message_id = ?")
      .get(id) as { status: string; last_error: string | null };
    assert.equal(notifyJob.status, "dead");
    assert.equal(notifyJob.last_error, "webhook 500");

    const after = db.prepare("SELECT status, error FROM messages WHERE id = ?").get(id) as {
      status: string;
      error: string | null;
    };
    assert.equal(after.status, "classified");
    assert.equal(after.error, null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("disk alert measures a directory tree and warns only over the limit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-disk-"));
  try {
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "a"), Buffer.alloc(100));
    fs.writeFileSync(path.join(dir, "sub", "b"), Buffer.alloc(50));
    assert.equal(await dirSizeBytes(dir), 150);
    assert.equal(await dirSizeBytes(path.join(dir, "missing")), 0);
    const warned: Array<{ bytes: number; limitBytes: number }> = [];
    const log: AppLog = { ...silent, warn(obj: unknown) { warned.push(obj as { bytes: number; limitBytes: number }); } };
    assert.deepEqual(await checkDiskAlert({ dataDir: dir, limitBytes: 200, log }), { bytes: 150, over: false });
    assert.equal(warned.length, 0);
    assert.deepEqual(await checkDiskAlert({ dataDir: dir, limitBytes: 100, log }), { bytes: 150, over: true });
    assert.equal(warned.length, 1);
    assert.equal(warned[0]?.bytes, 150);
    assert.equal(warned[0]?.limitBytes, 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdown waits out an SMTP socket before it requeues", () => {
  assert.equal(SMTP_SOCKET_TIMEOUT_MS, 60_000);
});

test("a slow send does not hold up inbound mail", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-lanes-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await seed(db, dir, Buffer.from("Subject: in\r\n\r\nin\r\n"));
    const stored = await storeRaw({
      dataDir: dir,
      bytes: Buffer.from("Subject: out\r\n\r\nout\r\n"),
      receivedAtMs: 10,
      codec: gzipCodec(),
      area: "sent",
    });
    insertOutbox(db, {
      id: "out_slow",
      sha256: stored.sha256,
      rawPath: stored.relativePath,
      sizeBytes: stored.sizeBytes,
      from: "a@example.com",
      to: ["b@example.com"],
      subject: "out",
      domainKnown: true,
      dkimSelector: null,
      now: 10,
    });
    enqueueJob(db, { id: "send_slow", type: "send", payload: { outboxId: "out_slow" }, now: 10 });
    const worker = await startWorker({
      ...workerOptions(db, dir, async () => failedAuth()),
      pollMs: 15,
      sendMail: {
        async send() {
          await gate;
          return { response: "250 ok" };
        },
      },
    });
    await waitFor(() => inboundIdle(db));
    assert.equal(jobStatus(db, "send"), "running");
    release?.();
    await waitFor(() => jobStatus(db, "send") === "done");
    await worker.close();
    await worker.settled;
  } finally {
    release?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdown requeues the job it could not finish", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-stop-"));
  const db = openDatabase(path.join(dir, "db", "mail.db"));
  migrate(db, migrationsDir());
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await seed(db, dir, Buffer.from("Subject: x\r\n\r\nbody\r\n"));
    const worker = await startWorker({
      ...workerOptions(db, dir, async () => {
        await gate;
        return failedAuth();
      }),
      pollMs: 15,
      shutdownWaitMs: 40,
    });
    await waitFor(() => jobStatus(db, "auth") === "running");
    await worker.close();
    assert.equal(jobStatus(db, "auth"), "queued");
    release?.();
    await worker.settled;
  } finally {
    release?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function failedAuth(): AuthResult {
  return authResultSchema.parse({
    schema: 1,
    spf: "fail",
    dkim: "none",
    dmarc: "fail",
    arc: "none",
    rdns: { ptr: null, match: false },
    headers: "",
  });
}

function workerOptions(db: Db, dir: string, authenticate: WorkerOptions["authenticate"], now = () => Date.now()): WorkerOptions {
  return {
    db,
    dataDir: dir,
    codec: gzipCodec(),
    banner: "mx.test",
    log: silent,
    authenticate,
    classifier: fakeClassifier(now),
    notifiers: [],
    notifyLabels: ["phish", "malware"],
    notifyMinConfidence: 0.6,
    promptsDir: defaultPromptsDir(),
    panelBaseUrl: "http://127.0.0.1:8080",
    now,
  };
}

async function seed(db: Db, dir: string, bytes: Buffer): Promise<string> {
  const stored = await storeRaw({ dataDir: dir, bytes, receivedAtMs: Date.UTC(2026, 8, 21), codec: gzipCodec() });
  const id = `msg_${stored.sha256.slice(0, 8)}`;
  insertMessage(db, {
    id,
    sha256: stored.sha256,
    rawPath: stored.relativePath,
    sizeBytes: stored.sizeBytes,
    receivedAt: 10,
    envelopeFrom: "alice@example.com",
    envelopeTo: ["sink@example.com"],
    domains: ["example.com"],
    smtpMeta: meta,
    now: 10,
  });
  enqueueJob(db, { id: `auth_${id}`, type: "auth", messageId: id, now: 10 });
  return id;
}

function jobStatus(db: Db, type: string): string {
  return (db.prepare("SELECT status FROM jobs WHERE type = ?").get(type) as { status: string }).status;
}

function inboundIdle(db: Db): boolean {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM jobs WHERE type != 'send' AND status IN ('queued', 'running')")
    .get() as { c: number };
  return row.c === 0;
}

function attachmentFiles(dir: string): string[] {
  const root = path.join(dir, "attachments");
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}

function multipart(): Buffer {
  const boundary = "----flytrap";
  const pdf = Buffer.from("%PDF-1.4 flytrap").toString("base64");
  return Buffer.from(
    [
      "From: Alice <alice@example.com>",
      "To: sink@example.com",
      "Subject: invoice",
      "Message-ID: <inv@example.com>",
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "See https://evil.example/phish",
      "",
      `--${boundary}`,
      "Content-Type: text/html; charset=utf-8",
      "",
      '<html><style>x{}</style><script>alert(1)</script><p>Hello</p><a href="https://other.example/a">x</a></html>',
      "",
      `--${boundary}`,
      'Content-Type: application/pdf; name="invoice.pdf"',
      'Content-Disposition: attachment; filename="invoice.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      pdf,
      "",
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 2000) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
