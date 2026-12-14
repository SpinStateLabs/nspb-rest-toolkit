/**
 * Per-customer connections management API -- the remote surface's
 * equivalent of dashboard_api.py, backed by Netlify DB instead of
 * connections.yaml. OAuth-protected the same way as mcp.mts: every request
 * is scoped to the authenticated customer only.
 *
 *   GET    /api/connections           list this customer's connections (no credentials)
 *   POST   /api/connections/:slug     create
 *   PUT    /api/connections/:slug     update
 *   DELETE /api/connections/:slug     delete
 *   POST   /api/connections/:slug/test  run list_applications once against the
 *                                       tenant (only on an explicit user click
 *                                       in the connections page; never automatic)
 *
 * Never returns a decrypted credential -- ConnectionRecord (what these
 * routes read/write) has no credential fields at all; only
 * getResolvedConnection (lib/connections-repo.ts), used solely inside
 * mcp.mts's tool-call handling, ever decrypts one.
 */
import type { Config } from "@netlify/functions";
import { authenticate, AuthError } from "./lib/auth.js";
import {
  listConnections,
  upsertConnection,
  deleteConnection,
  getResolvedConnection,
  type ConnectionWrite,
} from "./lib/connections-repo.js";
import { corsGuard } from "./lib/cors.js";
import { listApplications, OracleApiError } from "./lib/oracle-client.js";
import { parseConnectionRoute, validateConnectionWrite } from "./lib/validation.js";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export default async (req: Request) => corsGuard(req, handle);

async function handle(req: Request): Promise<Response> {
  let customer;
  try {
    customer = await authenticate(req);
  } catch (err) {
    if (err instanceof AuthError) return json({ error: err.message }, err.status);
    throw err;
  }

  const route = parseConnectionRoute(new URL(req.url).pathname);
  if (!route) return json({ error: "Not found." }, 404);

  if (route.slug === null) {
    if (req.method === "GET") return json(await listConnections(customer.customerId));
    return json({ error: "A connection slug is required in the path for this method." }, 400);
  }
  const slug = route.slug;

  if (route.action === "test") {
    if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);
    const conn = await getResolvedConnection(customer.customerId, slug);
    if (!conn) return json({ error: `No connection named '${slug}'.` }, 404);
    try {
      const apps = await listApplications(conn);
      const names = apps.map((a) =>
        a && typeof a === "object" && "name" in a ? String((a as { name: unknown }).name) : String(a)
      );
      return json({ ok: true, applications: names });
    } catch (err) {
      // Only our own credential-free error type is echoed back.
      const message = err instanceof OracleApiError ? err.message : `Test failed: ${err instanceof Error ? err.name : "error"}.`;
      return json({ ok: false, error: message });
    }
  }

  if (req.method === "POST" || req.method === "PUT") {
    let body: ConnectionWrite;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Invalid JSON body." }, 400);
    }
    const isCreate = req.method === "POST";
    const existing = (await listConnections(customer.customerId)).find((c) => c.slug === slug);
    if (isCreate && existing) return json({ error: `Connection '${slug}' already exists; edit it instead.` }, 409);
    if (!isCreate && !existing) return json({ error: `No connection named '${slug}'.` }, 404);

    // Switching auth method on an update has no stored credential to keep,
    // so it needs the new one just like a create does.
    const needsCredential = isCreate || existing?.authMethod !== body?.authMethod;
    const problem = validateConnectionWrite(slug, body, needsCredential);
    if (problem) return json({ error: problem }, 400);

    const write: ConnectionWrite = {
      displayName: body.displayName.trim(),
      baseUrl: body.baseUrl.trim(),
      authMethod: body.authMethod,
      defaultApplication: body.defaultApplication?.trim() || null,
      basicUsername: body.authMethod === "basic" ? body.basicUsername ?? null : null,
      basicPassword: body.authMethod === "basic" ? body.basicPassword || null : null,
      bearerToken: body.authMethod === "bearer_token" ? body.bearerToken || null : null,
    };
    const conn = await upsertConnection(customer.customerId, slug, write);
    return json(conn, isCreate ? 201 : 200);
  }

  if (req.method === "DELETE") {
    const deleted = await deleteConnection(customer.customerId, slug);
    return deleted ? new Response(null, { status: 204 }) : json({ error: `No connection named '${slug}'.` }, 404);
  }

  return json({ error: "Method not allowed." }, 405);
}

export const config: Config = {
  path: ["/api/connections", "/api/connections/*"],
};
