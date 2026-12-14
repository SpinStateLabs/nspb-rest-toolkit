/**
 * Input validation for connection writes, shared by the REST API
 * (connections.mts) and the connections page. Pure functions, no I/O, so
 * they are unit-tested directly (netlify/tests/connections-ui.test.ts).
 */
import type { AuthMethod, ConnectionWrite } from "./connections-repo.js";

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const WRITABLE_AUTH_METHODS: readonly AuthMethod[] = ["basic", "bearer_token"];

export interface ConnectionRoute {
  slug: string | null;
  action: "test" | null;
}

/**
 * /api/connections            -> { slug: null, action: null }
 * /api/connections/acme       -> { slug: "acme", action: null }
 * /api/connections/acme/test  -> { slug: "acme", action: "test" }
 * Anything else returns null (unknown route).
 */
export function parseConnectionRoute(pathname: string): ConnectionRoute | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "api" || parts[1] !== "connections") return null;
  if (parts.length === 2) return { slug: null, action: null };
  let slug: string;
  try {
    slug = decodeURIComponent(parts[2]);
  } catch {
    return null;
  }
  if (parts.length === 3) return { slug, action: null };
  if (parts.length === 4 && parts[3] === "test") return { slug, action: "test" };
  return null;
}

/**
 * Returns an error message, or null when the write is acceptable.
 * `isCreate` requires the credential for the chosen auth method; an update
 * may leave it blank to keep the stored (encrypted) value.
 */
export function validateConnectionWrite(slug: string, body: unknown, isCreate: boolean): string | null {
  if (!SLUG_PATTERN.test(slug)) {
    return "Slug must be 1-63 characters: lowercase letters, digits, '-' or '_', starting with a letter or digit.";
  }
  if (!body || typeof body !== "object") return "Body must be a JSON object.";
  const b = body as Partial<ConnectionWrite>;

  if (typeof b.displayName !== "string" || !b.displayName.trim()) return "displayName is required.";
  if (b.displayName.length > 200) return "displayName is too long (max 200).";

  if (typeof b.baseUrl !== "string" || !b.baseUrl.trim()) return "baseUrl is required.";
  let url: URL;
  try {
    url = new URL(b.baseUrl);
  } catch {
    return "baseUrl is not a valid URL.";
  }
  if (url.protocol !== "https:") return "baseUrl must use https.";
  if (url.username || url.password) return "baseUrl must not contain credentials.";

  if (!WRITABLE_AUTH_METHODS.includes(b.authMethod as AuthMethod)) {
    return "authMethod must be 'basic' or 'bearer_token' on the hosted connector.";
  }

  for (const key of ["defaultApplication", "basicUsername", "basicPassword", "bearerToken"] as const) {
    const v = b[key];
    if (v !== undefined && v !== null && typeof v !== "string") return `${key} must be a string.`;
  }

  if (b.authMethod === "basic") {
    if (!b.basicUsername) return "basicUsername is required for basic auth.";
    if (isCreate && !b.basicPassword) return "basicPassword is required when creating a basic-auth connection.";
  }
  if (b.authMethod === "bearer_token" && isCreate && !b.bearerToken) {
    return "bearerToken is required when creating a bearer-token connection.";
  }
  return null;
}
