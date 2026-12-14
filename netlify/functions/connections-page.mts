/**
 * GET /connections -- the hosted page for adding and maintaining NSPB
 * connections (see lib/connections-page.ts for what the page does and its
 * security model). It talks to /api/connections with an Auth0 access token
 * obtained in the browser by the "NSPB connections page" SPA client.
 *
 * Env vars: AUTH0_DOMAIN and AUTH0_AUDIENCE (already used by the API), and
 * AUTH0_UI_CLIENT_ID (optional override). An Auth0 SPA client ID is public by
 * design -- it is sent to every browser -- so the default lives in code.
 */
import type { Config } from "@netlify/functions";
import { contentSecurityPolicy, renderPage } from "./lib/connections-page.js";

const DEFAULT_UI_CLIENT_ID = "BEC3l55JBlBl2DrErIDWauur4yhOqyh8"; // Auth0 SPA "NSPB connections page"

export default async (req: Request) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed.", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const domain = process.env.AUTH0_DOMAIN;
  const audience = process.env.AUTH0_AUDIENCE;
  const clientId = process.env.AUTH0_UI_CLIENT_ID || DEFAULT_UI_CLIENT_ID;
  if (!domain || !audience || !clientId) {
    console.error("connections page misconfigured: AUTH0_DOMAIN, AUTH0_AUDIENCE or the UI client ID is missing.");
    return new Response("The connections page is not configured yet.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  return new Response(renderPage({ domain, audience, clientId }), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": contentSecurityPolicy(domain),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "cache-control": "no-store",
    },
  });
};

export const config: Config = {
  path: "/connections",
};
