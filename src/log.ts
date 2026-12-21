import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import pino, { type Logger } from "pino";
import { keyTail } from "./ai/secret.js";

export interface AppLog {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
  fatal(obj: object, msg?: string): void;
  trace(obj: object, msg?: string): void;
}

/** One stored record. The file, piped stdout, and the panel all share this shape. */
export interface CompactLog {
  time: string;
  level: string;
  msg: string;
  msgId?: string;
  jobId?: string;
  provider?: string;
  model?: string;
  ms?: number;
  fallback?: boolean;
  key?: string;
  attempt?: number;
  status?: string | number;
  err?: string;
}

export interface LoggerOptions {
  level: string;
  /** Keep the last lines for the panel. */
  capture?: boolean;
  /** Directory that receives flytrap.log. Omit to skip the file. */
  dir?: string;
  /** English sentences on stdout. Default: stdout is a TTY. */
  pretty?: boolean;
  /** Write stdout at all. Tests pass false. */
  stdout?: boolean;
  /** Rotate past this size. Default 2 MiB. */
  maxBytes?: number;
  /** Active file plus rotated copies. Default 5. */
  maxFiles?: number;
  onLine?: (line: string) => void;
}

const REDACT_PATHS = [
  "password",
  "apiPassword",
  "sessionSecret",
  "authorization",
  "cookie",
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers['set-cookie']",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GEMINI_API_KEYS",
  "secret",
  "apiKey",
  "openaiApiKey",
  "geminiApiKeys",
  "TELEGRAM_BOT_TOKEN",
  "NOTIFY_WEBHOOK_BEARER",
  "API_PASSWORD",
  "SESSION_SECRET",
  "smsIngestToken",
  "SMS_INGEST_TOKEN",
  "barkUrl",
  "BARK_URL",
];

const LEVEL_NAME: Record<number, string> = {
  10: "trace",
  20: "debug",
  30: "info",
  40: "warn",
  50: "error",
  60: "fatal",
};

const LEVEL_COLOR: Record<string, string> = {
  trace: "90",
  debug: "90",
  info: "36",
  warn: "33",
  error: "31",
  fatal: "31",
};

const RECENT_LIMIT = 200;
const recentLines: string[] = [];
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;

export function recentLogs(): string[] {
  return recentLines.slice();
}

/** Scrub tokens that sometimes land inside a free-text field. */
export function redactSecrets(line: string): string {
  return line
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, "[redacted]");
}

/** English sentence for one compact record. The panel keeps a copy of this. */
export function speak(rec: CompactLog): string {
  if (rec.msg === "http") {
    const ms = rec.ms != null ? ` in ${rec.ms}ms` : "";
    return `HTTP ${rec.err || "request"} returned ${rec.status ?? "?"}${ms}.`;
  }
  const head = rec.msg ? rec.msg.charAt(0).toUpperCase() + rec.msg.slice(1) : "Log";
  const parts: string[] = [];
  if (rec.msgId) parts.push(`message ${rec.msgId}`);
  if (rec.jobId) parts.push(`job ${rec.jobId}`);
  if (rec.status != null && rec.status !== "") parts.push(String(rec.status));
  if (rec.provider || rec.model) parts.push([rec.provider, rec.model].filter(Boolean).join("/"));
  if (rec.ms != null) parts.push(`${rec.ms}ms`);
  if (rec.fallback) parts.push("fallback");
  if (rec.key) parts.push(`key ${rec.key}`);
  if (rec.attempt != null) parts.push(`attempt ${rec.attempt}`);
  if (rec.err) parts.push(rec.err);
  if (parts.length === 0) return `${head}.`;
  return `${head}: ${parts.join(", ")}.`;
}

export function prettyLine(rec: CompactLog): string {
  const level = (rec.level || "info").toUpperCase().padEnd(5, " ");
  return `${localStamp(rec.time)}  ${level}  ${speak(rec)}`;
}

/**
 * smtp-server logs every connection and command at info.
 * Those lines stay available at debug; warn and error pass through.
 */
export function quietLibraryLog<T extends object>(log: T): T {
  return new Proxy(log, {
    get(target, prop, receiver) {
      if (prop === "info") {
        const debug = (target as { debug?: unknown }).debug;
        if (typeof debug === "function") return debug.bind(target);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

export function createLogger(level: string, capture?: boolean): Logger;
export function createLogger(options: LoggerOptions): Logger;
export function createLogger(levelOrOptions: string | LoggerOptions, capture = false): Logger {
  const options: LoggerOptions =
    typeof levelOrOptions === "string" ? { level: levelOrOptions, capture } : levelOrOptions;
  const pretty = options.pretty ?? process.stdout.isTTY === true;
  const color = pretty && process.stdout.isTTY === true;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const file = options.dir ? openLogFile(options.dir) : undefined;
  let warned = false;
  let buffer = "";

  const stream = new Writable({
    write(chunk, _encoding, callback) {
      buffer += chunk.toString("utf8");
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        if (part) emit(part);
      }
      callback();
    },
  });

  function emit(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const record = compact(parsed);
    const line = redactSecrets(JSON.stringify(record));
    if (options.capture) {
      recentLines.push(line);
      while (recentLines.length > RECENT_LIMIT) recentLines.shift();
    }
    options.onLine?.(line);
    if (file) {
      try {
        const bytes = Buffer.byteLength(line) + 1;
        if (file.size > 0 && file.size + bytes > maxBytes) {
          rotate(file.path, maxFiles);
          file.size = 0;
        }
        appendFileSync(file.path, `${line}\n`);
        file.size += bytes;
      } catch (err) {
        if (!warned) {
          warned = true;
          const message = err instanceof Error ? err.message : "write failed";
          process.stderr.write(`log file unavailable: ${message}\n`);
        }
      }
    }
    if (options.stdout === false) return;
    const text = pretty ? paint(record.level, prettyLine(record), color) : line;
    process.stdout.write(`${text}\n`);
  }

  return pino(
    {
      level: options.level,
      redact: { paths: REDACT_PATHS, censor: "[redacted]" },
      base: undefined,
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    stream,
  );
}

function compact(value: unknown): CompactLog {
  const src = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const level = levelName(src.level);
  const time = typeof src.time === "string" && src.time ? src.time : new Date().toISOString();
  const msg = typeof src.msg === "string" ? clean(src.msg) : "";
  const record: CompactLog = { time, level, msg };
  const msgId = text(src.messageId) ?? text(src.msgId) ?? text(src.id);
  const jobId = text(src.jobId);
  const provider = text(src.provider);
  const model = text(src.model);
  const key = logKey(src.key) ?? logKey(src.keyTail);
  const ms = num(src.ms) ?? num(src.latencyMs) ?? num(src.responseTime) ?? num(src.retryInMs);
  const attempt = num(src.attempt) ?? num(src.attempts);
  const status = statusOf(src.status) ?? statusOf(src.statusCode);
  const err = errText(src.err);
  if (msgId) record.msgId = msgId;
  if (jobId) record.jobId = jobId;
  if (provider) record.provider = provider;
  if (model) record.model = model;
  if (ms != null) record.ms = ms;
  if (src.fallback === true) record.fallback = true;
  if (key) record.key = key;
  if (attempt != null) record.attempt = attempt;
  if (status != null) record.status = status;
  if (err) record.err = err;
  return record;
}

function levelName(value: unknown): string {
  if (typeof value === "string" && value) return value;
  if (typeof value === "number" && LEVEL_NAME[value]) return LEVEL_NAME[value];
  return "info";
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = clean(value);
  return cleaned || undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.round(value);
}

function statusOf(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) return clean(value);
  return undefined;
}

function errText(value: unknown): string | undefined {
  if (typeof value === "string") return text(value);
  if (value instanceof Error) return text(value.message);
  if (value && typeof value === "object" && "message" in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string") return text(message);
  }
  return undefined;
}

/** A full secret becomes its tail. A tail that is already short is kept. Anything in between is dropped. */
function logKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "[redacted]") return undefined;
  if (trimmed.length >= 12) return keyTail(trimmed) || undefined;
  if (trimmed.length <= 6 && /^[A-Za-z0-9_-]+$/.test(trimmed)) return trimmed;
  return undefined;
}

function clean(value: string): string {
  return redactSecrets(value).replace(/\s+/g, " ").trim().slice(0, 300);
}

function localStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function paint(level: string, line: string, color: boolean): string {
  if (!color) return line;
  const code = LEVEL_COLOR[level];
  if (!code) return line;
  const token = level.toUpperCase().padEnd(5, " ");
  const at = line.indexOf(token);
  if (at < 0) return line;
  return `${line.slice(0, at)}\x1b[${code}m${token}\x1b[0m${line.slice(at + token.length)}`;
}

function openLogFile(dir: string): { path: string; size: number } {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "flytrap.log");
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    size = 0;
  }
  return { path: file, size };
}

/** Active file plus archives stay at maxFiles. A restart appends; rotation is the only time a file is replaced. */
function rotate(file: string, maxFiles: number): void {
  const last = Math.max(1, maxFiles - 1);
  rmSync(`${file}.${last}`, { force: true });
  for (let n = last - 1; n >= 1; n -= 1) {
    move(`${file}.${n}`, `${file}.${n + 1}`);
  }
  move(file, `${file}.1`);
}

function move(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch {
    // The slot may not exist yet.
  }
}
