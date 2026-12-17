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
import { migrationsDir } from "../src/paths.js";

function cookieHeader(setCookie: string | string[] | undefined, current = ""): string {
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

test("the panel is static and the mail API stays behind the session", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flytrap-ui-"));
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
    log: false,
  });
  try {
    // --- static assets serve correctly ---
    const page = await app.inject({ method: "GET", url: "/" });
    assert.equal(page.statusCode, 200);
    assert.match(page.headers["content-type"] ?? "", /text\/html/);
    assert.match(page.body, /\/app\.js/);
    assert.match(page.body, /\/app\.css/);

    const script = await app.inject({ method: "GET", url: "/app.js" });
    assert.equal(script.statusCode, 200);
    assert.match(script.headers["content-type"] ?? "", /javascript/);

    // Panel JS is split into ES modules; every module must serve, and the
    // safety baselines below apply to all of them, not just the entry.
    const panelModules = [
      "constants.js",
      "state.js",
      "dom.js",
      "util.js",
      "net.js",
      "ui.js",
      "nav.js",
      "shell.js",
      "auth.js",
      "mail-view.js",
      "dlq-view.js",
      "settings-names.js",
      "settings-domains.js",
      "settings-ai.js",
      "settings-view.js",
      "users-view.js",
      "send-view.js",
    ];
    let panelJs = script.body;
    for (const mod of panelModules) {
      const res = await app.inject({ method: "GET", url: "/" + mod });
      assert.equal(res.statusCode, 200, mod);
      assert.match(res.headers["content-type"] ?? "", /javascript/, mod);
      panelJs += "\n" + res.body;
    }

    for (const css of ["tokens.css", "app.css", "shell.css", "mail.css", "settings.css"]) {
      const style = await app.inject({ method: "GET", url: "/" + css });
      assert.equal(style.statusCode, 200, css);
      assert.match(style.headers["content-type"] ?? "", /text\/css/, css);
    }

    const boot = await app.inject({ method: "GET", url: "/boot.js" });
    assert.equal(boot.statusCode, 200);

    const manifest = await app.inject({ method: "GET", url: "/manifest.webmanifest" });
    assert.equal(manifest.statusCode, 200);
    assert.match(manifest.headers["content-type"] ?? "", /manifest\+json/);

    const icon = await app.inject({ method: "GET", url: "/icon.svg" });
    assert.equal(icon.statusCode, 200);
    assert.match(icon.headers["content-type"] ?? "", /image\/svg\+xml/);

    // --- security: iframe sandbox must never allow same-origin or scripts ---
    assert.equal(page.body.includes("allow-same-origin"), false);
    assert.equal(page.body.includes("allow-top-navigation"), false);
    assert.equal(page.body.includes("allow-scripts"), false);
    assert.match(page.body, /sandbox="allow-popups allow-popups-to-escape-sandbox"/);

    // --- security: CSP header ---
    assert.match(String(page.headers["content-security-policy"] ?? ""), /script-src 'self'/);

    // --- security: no innerHTML anywhere in panel JS ---
    assert.equal(panelJs.includes("innerHTML"), false);

    // --- security: no first/second/third person pronouns (style rule) ---
    assert.equal(/[你我他]/.test(page.body), false);
    assert.equal(/[你我他]/.test(panelJs), false);

    // --- security: no legacy branding leaks ---
    assert.equal(page.body.includes("蜜罐"), false);
    assert.equal(page.body.includes("威胁研判"), false);

    // --- security: no emoji in source (style rule) ---
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(page.body), false);
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(panelJs), false);

    // --- security: remote images stripped by default, sandbox iframe present ---
    assert.match(panelJs, /stripRemoteImages/);
    assert.match(panelJs, /base-uri 'none'/);
    const guardAt = page.body.indexOf('id="preview-guard"');
    const imageAt = page.body.indexOf('id="btn-load-images"');
    assert.ok(guardAt > 0 && imageAt > guardAt);

    // --- auth: API is gated behind session ---
    const closed = await app.inject({ method: "GET", url: "/v1/messages" });
    assert.equal(closed.statusCode, 401);
    assert.deepEqual(closed.json(), { error: "unauthorized" });

    // --- auth: path traversal blocked (unauthenticated) ---
    const anonymous = await app.inject({ method: "GET", url: "/%2e%2e/%2e%2e/package.json" });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(anonymous.body.includes("better-sqlite3"), false);

    // --- auth: login works, path traversal blocked (authenticated) ---
    const csrf = await app.inject({ method: "GET", url: "/v1/csrf" });
    let cookie = cookieHeader(csrf.headers["set-cookie"]);
    const token = csrf.json().token as string;
    const login = await app.inject({
      method: "POST",
      url: "/v1/login",
      headers: { cookie, "x-csrf-token": token, "content-type": "application/json" },
      payload: { username: "admin", password: "test-password-value" },
    });
    assert.equal(login.statusCode, 200);
    cookie = cookieHeader(login.headers["set-cookie"], cookie);
    const escaped = await app.inject({ method: "GET", url: "/%2e%2e/%2e%2e/package.json", headers: { cookie } });
    assert.equal(escaped.statusCode, 404);
    assert.equal(escaped.body.includes("better-sqlite3"), false);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
