/**
 * Tests for the hosted connections page and the API's input handling.
 * Pure functions only -- no DB, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { parseConnectionRoute, validateConnectionWrite } from "../functions/lib/validation.js";
import {
  SCRIPT,
  STYLE,
  SCRIPT_HASH,
  STYLE_HASH,
  contentSecurityPolicy,
  configJson,
  renderPage,
} from "../functions/lib/connections-page.js";

const BASIC = {
  displayName: "Acme prod",
  baseUrl: "https://acme.epm.example.oraclecloud.com",
  authMethod: "basic",
  basicUsername: "svc",
  basicPassword: "pw",
};

test("routes: collection, item, test action, and junk", () => {
  assert.deepEqual(parseConnectionRoute("/api/connections"), { slug: null, action: null });
  assert.deepEqual(parseConnectionRoute("/api/connections/"), { slug: null, action: null });
  assert.deepEqual(parseConnectionRoute("/api/connections/acme"), { slug: "acme", action: null });
  assert.deepEqual(parseConnectionRoute("/api/connections/acme/test"), { slug: "acme", action: "test" });
  assert.equal(parseConnectionRoute("/api/connections/acme/other"), null);
  assert.equal(parseConnectionRoute("/api/connections/a/test/x"), null);
  assert.equal(parseConnectionRoute("/api/other"), null);
  assert.equal(parseConnectionRoute("/api/connections/%E0%A4%A"), null);
});

test("validation accepts a well-formed basic create and a password-less update", () => {
  assert.equal(validateConnectionWrite("acme-prod", BASIC, true), null);
  assert.equal(validateConnectionWrite("acme_prod", { ...BASIC, basicPassword: null }, false), null);
  assert.equal(
    validateConnectionWrite("acme", { ...BASIC, authMethod: "bearer_token", bearerToken: "t" }, true),
    null
  );
});

test("validation rejects bad slugs, URLs, auth methods and missing credentials", () => {
  const bad: Array<[string, unknown, boolean, RegExp]> = [
    ["Acme", BASIC, true, /Slug/],
    ["-acme", BASIC, true, /Slug/],
    ["a".repeat(64), BASIC, true, /Slug/],
    ["acme", null, true, /JSON object/],
    ["acme", { ...BASIC, displayName: " " }, true, /displayName/],
    ["acme", { ...BASIC, baseUrl: "http://acme.example.com" }, true, /https/],
    ["acme", { ...BASIC, baseUrl: "not a url" }, true, /valid URL/],
    ["acme", { ...BASIC, baseUrl: "https://u:p@acme.example.com" }, true, /credentials/],
    ["acme", { ...BASIC, authMethod: "oauth2" }, true, /authMethod/],
    ["acme", { ...BASIC, basicPassword: "" }, true, /basicPassword/],
    ["acme", { ...BASIC, basicUsername: "" }, false, /basicUsername/],
    ["acme", { ...BASIC, authMethod: "bearer_token" }, true, /bearerToken/],
    ["acme", { ...BASIC, basicPassword: 5 }, true, /must be a string/],
  ];
  for (const [slug, body, isCreate, pattern] of bad) {
    const msg = validateConnectionWrite(slug, body, isCreate);
    assert.ok(msg && pattern.test(msg), `${slug} ${JSON.stringify(body)} -> ${msg}`);
  }
});

test("page script parses as JavaScript", () => {
  assert.doesNotThrow(() => new Function(SCRIPT));
});

test("CSP pins the exact inline script and style by hash, with no unsafe-inline", () => {
  const h = (s: string) => `sha256-${createHash("sha256").update(s, "utf8").digest("base64")}`;
  assert.equal(SCRIPT_HASH, h(SCRIPT));
  assert.equal(STYLE_HASH, h(STYLE));
  const csp = contentSecurityPolicy("tenant.us.auth0.com");
  assert.ok(csp.includes(`script-src '${SCRIPT_HASH}'`));
  assert.ok(csp.includes(`style-src '${STYLE_HASH}'`));
  assert.ok(csp.includes("connect-src 'self' https://tenant.us.auth0.com"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(!csp.includes("unsafe-inline"));
  assert.throws(() => contentSecurityPolicy("evil.com; script-src *"));
});

test("rendered page embeds the hashed script verbatim and has no inline handlers", () => {
  const html = renderPage({ domain: "tenant.us.auth0.com", audience: "https://x/mcp", clientId: "abc" });
  assert.ok(html.includes(`<script>${SCRIPT}</script>`));
  assert.ok(html.includes(`<style>${STYLE}</style>`));
  assert.ok(!/\son[a-z]+\s*=/i.test(html), "inline event handler attribute found");
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(SCRIPT));
  assert.ok(!/localStorage/.test(SCRIPT), "token must not be persisted");
});

test("config JSON cannot break out of its script block", () => {
  const out = configJson({ domain: "d", audience: "</script><script>alert(1)</script>", clientId: "&" });
  assert.ok(!out.includes("<") && !out.includes(">") && !out.includes("&"));
  assert.equal(JSON.parse(out).audience, "</script><script>alert(1)</script>");
});
