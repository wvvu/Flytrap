import { readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyBaseLogger, FastifyRequest } from "fastify";
import type { Codec } from "../compress.js";
import type { Config } from "../config.js";
import type { Db } from "../db/index.js";
import type { ViewerContext } from "../db/repos/messages.js";
import { OWNER_USER_ID } from "../db/repos/users.js";
import { appRoot } from "../paths.js";
import { HttpError } from "./http.js";

declare module "fastify" {
  interface Session {
    user?: string;
    userId?: string;
    role?: "admin" | "member";
  }
}

export interface ApiOptions {
  config: Config;
  db: Db;
  codec: Codec;
  log?: FastifyBaseLogger | boolean;
  now?: () => number;
  probeFetch?: typeof fetch;
}

export interface RunningApi {
  port: number;
  close: () => Promise<void>;
}

export interface ApiContext {
  config: Config;
  db: Db;
  codec: Codec;
  now: () => number;
  probeFetch?: typeof fetch;
  appVersion: string;
}

export const APP_VERSION = readAppVersion();

function readAppVersion(): string {
  const fromEnv = process.env.APP_VERSION?.trim();
  if (fromEnv) return fromEnv;
  try {
    const pkg = JSON.parse(readFileSync(path.join(appRoot(), "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "1.0.0";
  } catch {
    return "1.0.0";
  }
}

export function requireAdmin(request: FastifyRequest): void {
  if (request.session.role !== "admin") {
    throw new HttpError(403, "forbidden");
  }
}

export function viewerOf(request: FastifyRequest, scopeHint?: string): ViewerContext {
  const userId = request.session.userId ?? OWNER_USER_ID;
  const role = request.session.role ?? "admin";
  if (role !== "admin") {
    return { userId, role: "member" };
  }
  if (scopeHint === "allIfAdmin" || scopeHint === "all") {
    return { userId, role: "admin", scope: "all" };
  }
  if (scopeHint && scopeHint.startsWith("user:")) {
    return { userId, role: "admin", scope: scopeHint };
  }
  return { userId, role: "admin", scope: "mine" };
}

export function routeId(request: FastifyRequest): string {
  const id = (request.params as { id?: unknown }).id;
  if (typeof id !== "string" || !/^[\w-]+$/.test(id)) throw new HttpError(404, "not_found");
  return id;
}

export function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw new HttpError(400);
  return value;
}

export function parseTime(value: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new HttpError(400);
  return ms;
}

export function utcDayStart(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}
