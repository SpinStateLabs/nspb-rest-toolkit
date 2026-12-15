/**
 * Oracle EPM Cloud REST client for the remote (Netlify) surface -- a port of
 * src/nspb_rest_toolkit/client.py's single-chokepoint `call()`, keeping the
 * behaviours that were live-tested against a real tenant in the Python
 * client:
 *   - unwrapItems(): Oracle wraps list responses in {"items": [...]}.
 *   - JSON bodies carry `Content-Type: application/json; charset=utf-8`.
 *   - Form bodies (Planning Unit endpoints) are
 *     `application/x-www-form-urlencoded` with repeatable keys, NOT JSON --
 *     Oracle answers a JSON body there with HTTP 415.
 *   - Three API families with separate base paths (planning / migration /
 *     data_management), plus absolute URLs for unversioned resources.
 *   - Retry on 429/502/503/504 with backoff (kept short: this runs inside a
 *     serverless function with a hard execution limit).
 *   - destructive calls refuse to run unless confirm === true was passed on
 *     the same call.
 *
 * Auth: basic and bearer_token. oauth2 is not supported here -- Oracle's
 * flow needs a per-user device-code login in a browser plus a rotating
 * refresh token, which has no home on this surface yet.
 */

import type { ResolvedConnection } from "./connections-repo.js";

export type ApiFamily = "planning" | "migration" | "data_management";

export class OracleApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export class ConfirmationRequiredError extends Error {}

/** The subset of ResolvedConnection this client needs (keeps it testable without the DB layer). */
export type OracleConnection = Pick<
  ResolvedConnection,
  "slug" | "baseUrl" | "authMethod" | "basicUsername" | "basicPassword" | "bearerToken"
>;

export interface CallOptions {
  family?: ApiFamily;
  params?: Record<string, string | number | boolean | undefined | null>;
  json?: unknown;
  /** Form-urlencoded body as ordered pairs; keys may repeat. */
  form?: Array<[string, string]>;
  destructive?: boolean;
  confirm?: boolean;
  /** Accept header; defaults to application/json. Some endpoints (e.g. app summary) only serve text. */
  accept?: string;
}

export interface OracleResponse {
  status: number;
  text: string;
  json<T = any>(): T;
}

const RETRYABLE = new Set([429, 502, 503, 504]);

/** Injectable for tests. */
export const transport: { fetch: typeof fetch; sleep: (ms: number) => Promise<void>; maxRetries: number } = {
  fetch: (...args) => fetch(...args),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  maxRetries: 2,
};

export function baseUrlFor(conn: OracleConnection, family: ApiFamily): string {
  const root = conn.baseUrl.replace(/\/+$/, "");
  switch (family) {
    case "planning":
      return `${root}/HyperionPlanning/rest/v3`;
    case "migration":
      return `${root}/interop/rest/v2`;
    case "data_management":
      return `${root}/aif/rest/v1`;
  }
}

/** Back-compat alias for earlier callers. */
export const planningBaseUrl = (conn: OracleConnection) => baseUrlFor(conn, "planning");

function authHeader(conn: OracleConnection): string {
  if (conn.authMethod === "basic") {
    if (!conn.basicUsername || !conn.basicPassword) {
      throw new OracleApiError(`Connection '${conn.slug}' is auth_method=basic but has no stored username/password.`, 400);
    }
    return `Basic ${Buffer.from(`${conn.basicUsername}:${conn.basicPassword}`).toString("base64")}`;
  }
  if (conn.authMethod === "bearer_token") {
    if (!conn.bearerToken) {
      throw new OracleApiError(`Connection '${conn.slug}' is auth_method=bearer_token but has no stored token.`, 400);
    }
    return `Bearer ${conn.bearerToken}`;
  }
  throw new OracleApiError(
    "auth_method=oauth2 isn't supported on the remote surface -- use 'basic' or 'bearer_token', " +
      "or the local desktop/CLI toolkit for oauth2 connections.",
    501
  );
}

/** Oracle wraps collection responses in {"items": [...], "links": [...]}, not a bare array. */
export function unwrapItems(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object" && Array.isArray((payload as any).items)) return (payload as any).items;
  return [];
}

/** Redact anything secret-shaped from an error body before it can reach a client or log. */
export function redactBody(text: string, limit = 500): string {
  return text
    .replace(/("(?:password|userPassword|access_token|refresh_token|token|client_secret)"\s*:\s*)"[^"]*"/gi, '$1"***"')
    .slice(0, limit);
}

export async function call(conn: OracleConnection, method: string, path: string, opts: CallOptions = {}): Promise<OracleResponse> {
  method = method.toUpperCase();
  if (opts.destructive && opts.confirm !== true) {
    throw new ConfirmationRequiredError(
      `${method} ${path} is a destructive operation and requires confirm=true. Describe the change to the ` +
        `user, wait for their explicit confirmation, then call again with confirm=true.`
    );
  }
  if (opts.json !== undefined && opts.form !== undefined) throw new Error("json and form are mutually exclusive");

  const base = /^https?:\/\//.test(path) ? path : `${baseUrlFor(conn, opts.family ?? "planning")}${path}`;
  const url = new URL(base);
  for (const [k, v] of Object.entries(opts.params ?? {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }

  const headers: Record<string, string> = { Authorization: authHeader(conn), Accept: opts.accept ?? "application/json" };
  let body: string | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json; charset=utf-8";
    body = JSON.stringify(opts.json);
  } else if (opts.form !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(opts.form).toString();
  }

  for (let attempt = 0; ; attempt++) {
    let resp: Response;
    try {
      resp = await transport.fetch(url.toString(), { method, headers, body });
    } catch (err) {
      if (attempt >= transport.maxRetries) {
        throw new OracleApiError(`${method} ${path} failed after ${attempt + 1} attempt(s): network error`, 502);
      }
      await transport.sleep(500 * 2 ** attempt);
      continue;
    }
    if (RETRYABLE.has(resp.status) && attempt < transport.maxRetries) {
      const ra = Number(resp.headers.get("Retry-After"));
      await transport.sleep(Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 500 * 2 ** attempt, 4000));
      continue;
    }
    const text = await resp.text();
    if (resp.status === 401 && conn.authMethod === "bearer_token") {
      throw new OracleApiError(
        `Connection '${conn.slug}' bearer_token was rejected (HTTP 401) -- it has likely expired. Generate a new ` +
          `token in the Oracle Identity Domain console and update it with add_connection.`,
        401
      );
    }
    if (resp.status >= 400) {
      throw new OracleApiError(`Oracle returned HTTP ${resp.status} for ${method} ${path}: ${redactBody(text)}`, resp.status);
    }
    return {
      status: resp.status,
      text,
      json: () => (text ? JSON.parse(text) : null),
    };
  }
}

export async function listApplications(conn: OracleConnection): Promise<unknown[]> {
  return unwrapItems((await call(conn, "GET", "/applications")).json());
}
