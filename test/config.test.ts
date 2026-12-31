import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ConfigError, loadConfig, parseAcceptDomains, parseTrustProxy } from "../src/config.js";
import { appRoot } from "../src/paths.js";

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string | undefined> = {
    NODE_ENV: "test",
    ROLES: "smtp",
    MAIL_DATA_DIR: path.join(appRoot(), "data-test"),
    ACCEPT_DOMAINS: "Example.COM,example.net",
    SMTP_PORT: "2525",
    SMTP_HOST: "127.0.0.1",
    CLASSIFIER: "fake",
    API_PASSWORD: undefined,
    SESSION_SECRET: undefined,
    OPENAI_API_KEY: undefined,
    OPENAI_BASE_URL: undefined,
    OPENAI_MODEL: undefined,
  };
  return { ...base, ...overrides };
}

test("accept domains are normalized and wildcards are rejected", () => {
  assert.deepEqual(parseAcceptDomains(" Example.COM. , example.net "), ["example.com", "example.net"]);
  assert.throws(() => parseAcceptDomains("*.example.com"), ConfigError);
  assert.throws(() => parseAcceptDomains(""), ConfigError);
  assert.throws(() => parseAcceptDomains("not a domain"), ConfigError);
});

test("the ehlo name follows an explicit value, then a domain banner", () => {
  assert.equal(loadConfig(env({ SMTP_EHLO: "mail.example.com" })).smtpEhlo, "mail.example.com");
  assert.equal(loadConfig(env({ SMTP_BANNER: "mail.example.com" })).smtpEhlo, "mail.example.com");
});

test("smtp-only config loads without an api password", () => {
  const config = loadConfig(env());
  assert.deepEqual(config.roles, ["smtp"]);
  assert.equal(config.acceptDomains[0], "example.com");
  assert.equal(config.smtpPort, 2525);
  assert.equal(config.classifier, "fake");
});

test("api role refuses to start without a password or a long session secret", () => {
  assert.throws(() => loadConfig(env({ ROLES: "api" })), /API_PASSWORD/);
  assert.throws(
    () => loadConfig(env({ ROLES: "api", API_PASSWORD: "hunter2", SESSION_SECRET: "short" })),
    /SESSION_SECRET/,
  );
  const config = loadConfig(
    env({
      ROLES: "api",
      API_PASSWORD: "hunter2",
      SESSION_SECRET: "0123456789abcdef0123456789abcdef",
    }),
  );
  assert.equal(config.apiPassword, "hunter2");
  assert.equal(config.sessionDays, 15);
  const customDays = loadConfig(
    env({
      ROLES: "api",
      API_PASSWORD: "hunter2",
      SESSION_SECRET: "0123456789abcdef0123456789abcdef",
      SESSION_DAYS: "30",
    }),
  );
  assert.equal(customDays.sessionDays, 30);
  assert.throws(
    () =>
      loadConfig(
        env({
          ROLES: "api",
          API_PASSWORD: "hunter2",
          SESSION_SECRET: "0123456789abcdef0123456789abcdef",
          SESSION_DAYS: "0",
        }),
      ),
    /sessionDays/,
  );
});

test("production refuses the placeholder secret and the password admin", () => {
  assert.throws(
    () =>
      loadConfig(
        env({
          NODE_ENV: "production",
          ROLES: "api",
          API_PASSWORD: "admin",
          SESSION_SECRET: "0123456789abcdef0123456789abcdef",
        }),
      ),
    /API_PASSWORD|SESSION_SECRET/,
  );
  const config = loadConfig(
    env({
      NODE_ENV: "production",
      ROLES: "api",
      API_PASSWORD: "a-real-password-value",
      SESSION_SECRET: "another-secret-that-is-at-least-32-bytes",
    }),
  );
  assert.equal(config.nodeEnv, "production");
});

test("worker with openai-compat requires only the base URL; key and model may come from the panel", () => {
  assert.throws(() => loadConfig(env({ ROLES: "worker", CLASSIFIER: "openai-compat" })), /OPENAI_BASE_URL/);
  const config = loadConfig(
    env({
      ROLES: "worker",
      CLASSIFIER: "openai-compat",
      OPENAI_BASE_URL: "https://llm.example/v1",
    }),
  );
  assert.equal(config.openaiBaseUrl, "https://llm.example/v1");
  assert.equal(config.openaiApiKey, undefined);
  assert.equal(config.openaiModel, undefined);
});

test("worker with gemini boots with no key; classification waits for one", () => {
  const config = loadConfig(env({ ROLES: "worker", CLASSIFIER: "gemini" }));
  assert.equal(config.classifier, "gemini");
  assert.deepEqual(config.geminiApiKeys, []);
});

test("tls files must be paired and unknown roles fail", () => {
  assert.throws(() => loadConfig(env({ SMTP_TLS_KEY_FILE: "a.key" })), /SMTP_TLS/);
  assert.throws(() => loadConfig(env({ ROLES: "smtp,imap" })), /unknown role/);
});

test("sms ingest token and domain settings validate properly", () => {
  const defaults = loadConfig(env());
  assert.equal(defaults.smsIngestToken, undefined);
  assert.equal(defaults.smsDomain, "sms.local");

  const configured = loadConfig(
    env({
      SMS_INGEST_TOKEN: "sms-secret-token-0123456789abcdef",
      SMS_DOMAIN: "MSG.LOCAL.",
    }),
  );
  assert.equal(configured.smsIngestToken, "sms-secret-token-0123456789abcdef");
  assert.equal(configured.smsDomain, "msg.local");

  assert.throws(() => loadConfig(env({ SMS_INGEST_TOKEN: "short" })), /smsIngestToken/);
  assert.throws(() => loadConfig(env({ SMS_DOMAIN: "*.sms.local" })), /SMS_DOMAIN/);
});

test("TRUST_PROXY defaults to loopback/uniquelocal and validates entries", () => {
  assert.deepEqual(loadConfig(env()).trustProxy, ["loopback", "uniquelocal"]);
  assert.equal(parseTrustProxy("false"), false);
  assert.equal(parseTrustProxy("0"), false);
  assert.equal(parseTrustProxy("true"), true);
  assert.deepEqual(parseTrustProxy(" 127.0.0.1 , 172.16.0.0/12 , ::1 , fc00::/7 "), [
    "127.0.0.1",
    "172.16.0.0/12",
    "::1",
    "fc00::/7",
  ]);
  for (const invalid of ["1", "2", "10.0.0.0/33", "::1/129", "not-a-proxy", "127.0.0.1/abc"]) {
    assert.throws(() => parseTrustProxy(invalid), ConfigError, invalid);
  }
});

test(".env.example names the keys the process requires", () => {
  const example = fs.readFileSync(path.join(appRoot(), ".env.example"), "utf8");
  for (const key of [
    "ROLES",
    "MAIL_DATA_DIR",
    "ACCEPT_DOMAINS",
    "TRUST_PROXY",
    "API_PASSWORD",
    "SESSION_SECRET",
    "OPENAI_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_MODEL",
    "NOTIFY_WEBHOOK_URL",
    "BARK_URL",
    "NOTIFY_LABELS",
  ]) {
    assert.match(example, new RegExp(`^${key}=`, "m"), key);
  }
  assert.doesNotMatch(example, /sk-[a-zA-Z0-9]{20,}/);
});
