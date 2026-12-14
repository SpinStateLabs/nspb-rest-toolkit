/**
 * The hosted connections page (served by connections-page.mts at
 * /connections). A single self-contained HTML document:
 *
 * - Sign-in: Auth0 Authorization Code + PKCE, done in the browser by a
 *   public "Single Page Application" client. The access token lives only in
 *   a JS variable (never localStorage/cookies); a reload signs in again,
 *   silently if the Auth0 session is still alive.
 * - Data: the existing /api/connections REST API with that token.
 * - Secrets: password/token inputs are write-only. The API never returns
 *   them, and the page clears the inputs after every save.
 * - CSP: no inline handlers, no third-party scripts. The one inline script
 *   and style block are pinned by SHA-256 hash; runtime config is passed in
 *   a non-executable JSON data block, so the hashes never change per deploy.
 * - All server data is rendered with textContent, never innerHTML.
 */
import { createHash } from "node:crypto";

export interface PageConfig {
  domain: string;
  audience: string;
  clientId: string;
}

export const STYLE = `
:root{--bg:#0f1115;--panel:#171a21;--line:#2a2f3a;--text:#e6e8ee;--muted:#9aa3b2;--accent:#5b8cff;--bad:#ff6b6b;--good:#3ecf8e}
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--text)}
header{display:flex;align-items:center;justify-content:space-between;padding:16px 24px;border-bottom:1px solid var(--line)}
h1{font-size:18px;margin:0}
main{max-width:980px;margin:24px auto;padding:0 24px}
.muted{color:var(--muted)}
button{font:inherit;border:1px solid var(--line);background:var(--panel);color:var(--text);padding:6px 12px;border-radius:6px;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.danger{color:var(--bad)}
button:disabled{opacity:.5;cursor:default}
table{width:100%;border-collapse:collapse;margin-top:16px}
th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500}
td.actions{white-space:nowrap}
td.actions button{margin-right:6px}
#status{min-height:20px;margin:12px 0}
#status.bad{color:var(--bad)}
#status.good{color:var(--good)}
form{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:16px;margin-top:16px}
label{display:block;margin:10px 0 4px;color:var(--muted)}
input,select{width:100%;font:inherit;padding:7px 9px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--text)}
.row{display:flex;gap:8px;margin-top:16px}
.hidden{display:none}
.result{font-size:13px;color:var(--muted)}
`;

export const SCRIPT = `
(() => {
  "use strict";
  const cfg = JSON.parse(document.getElementById("cfg").textContent);
  const redirectUri = location.origin + "/connections";
  let token = null;
  let editing = null;
  const $ = (id) => document.getElementById(id);

  function setStatus(msg, kind) {
    const el = $("status");
    el.textContent = msg || "";
    el.className = kind || "";
  }
  function b64url(bytes) {
    let s = "";
    bytes.forEach((b) => { s += String.fromCharCode(b); });
    return btoa(s).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  }
  function random(n) {
    const a = new Uint8Array(n);
    crypto.getRandomValues(a);
    return b64url(a);
  }
  async function challenge(verifier) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return b64url(new Uint8Array(d));
  }

  async function signIn() {
    const verifier = random(48);
    const state = random(16);
    sessionStorage.setItem("nspb_pkce", JSON.stringify({ verifier, state }));
    const p = new URLSearchParams({
      response_type: "code",
      client_id: cfg.clientId,
      redirect_uri: redirectUri,
      audience: cfg.audience,
      scope: "openid profile email",
      state,
      code_challenge: await challenge(verifier),
      code_challenge_method: "S256",
    });
    location.assign("https://" + cfg.domain + "/authorize?" + p.toString());
  }

  function signOut() {
    token = null;
    const p = new URLSearchParams({ client_id: cfg.clientId, returnTo: redirectUri });
    location.assign("https://" + cfg.domain + "/v2/logout?" + p.toString());
  }

  async function finishSignIn() {
    const q = new URLSearchParams(location.search);
    if (!q.has("code") && !q.has("error")) return false;
    history.replaceState(null, "", "/connections");
    const saved = JSON.parse(sessionStorage.getItem("nspb_pkce") || "null");
    sessionStorage.removeItem("nspb_pkce");
    if (q.has("error")) throw new Error(q.get("error_description") || q.get("error"));
    if (!saved || saved.state !== q.get("state")) throw new Error("Sign-in state did not match. Please sign in again.");
    const r = await fetch("https://" + cfg.domain + "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: cfg.clientId,
        code_verifier: saved.verifier,
        code: q.get("code"),
        redirect_uri: redirectUri,
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(j.error_description || "Sign-in failed.");
    token = j.access_token;
    return true;
  }

  async function api(path, opts) {
    const o = opts || {};
    const headers = { authorization: "Bearer " + token };
    if (o.body) headers["content-type"] = "application/json";
    const r = await fetch(path, { method: o.method || "GET", headers, body: o.body });
    if (r.status === 401) { token = null; showSignedOut(); throw new Error("Session expired. Please sign in again."); }
    if (r.status === 204) return null;
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || j.message || ("HTTP " + r.status));
    return j;
  }

  function showSignedOut() {
    $("signedOut").classList.remove("hidden");
    $("signedIn").classList.add("hidden");
    $("signOutBtn").classList.add("hidden");
  }
  function showSignedIn() {
    $("signedOut").classList.add("hidden");
    $("signedIn").classList.remove("hidden");
    $("signOutBtn").classList.remove("hidden");
  }

  function cell(text) {
    const td = document.createElement("td");
    td.textContent = text == null ? "" : String(text);
    return td;
  }
  function button(label, cls, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener("click", onClick);
    return b;
  }

  async function refresh() {
    const rows = await api("/api/connections");
    const tbody = $("rows");
    tbody.replaceChildren();
    $("empty").classList.toggle("hidden", rows.length > 0);
    for (const c of rows) {
      const tr = document.createElement("tr");
      tr.append(cell(c.slug), cell(c.displayName), cell(c.baseUrl), cell(c.authMethod), cell(c.defaultApplication));
      const actions = document.createElement("td");
      actions.className = "actions";
      const result = document.createElement("div");
      result.className = "result";
      actions.append(
        button("Edit", "", () => openForm(c)),
        button("Test", "", () => testConnection(c, result)),
        button("Delete", "danger", () => removeConnection(c)),
        result
      );
      tr.append(actions);
      tbody.append(tr);
    }
  }

  function openForm(c) {
    editing = c || null;
    const f = $("form");
    f.reset();
    $("formTitle").textContent = c ? "Edit connection" : "Add connection";
    $("slug").value = c ? c.slug : "";
    $("slug").readOnly = !!c;
    $("displayName").value = c ? c.displayName : "";
    $("baseUrl").value = c ? c.baseUrl : "";
    $("authMethod").value = c ? c.authMethod : "basic";
    $("defaultApplication").value = c && c.defaultApplication ? c.defaultApplication : "";
    $("basicUsername").value = c && c.basicUsername ? c.basicUsername : "";
    const keep = c ? "Leave blank to keep the stored value" : "";
    $("basicPassword").placeholder = keep;
    $("bearerToken").placeholder = keep;
    syncAuthFields();
    f.classList.remove("hidden");
    $(c ? "displayName" : "slug").focus();
  }
  function closeForm() {
    $("form").reset();
    $("form").classList.add("hidden");
    editing = null;
  }
  function syncAuthFields() {
    const basic = $("authMethod").value === "basic";
    $("basicFields").classList.toggle("hidden", !basic);
    $("bearerFields").classList.toggle("hidden", basic);
  }

  async function save(ev) {
    ev.preventDefault();
    const slug = $("slug").value.trim();
    const method = $("authMethod").value;
    const body = {
      displayName: $("displayName").value,
      baseUrl: $("baseUrl").value,
      authMethod: method,
      defaultApplication: $("defaultApplication").value || null,
      basicUsername: method === "basic" ? $("basicUsername").value : null,
      basicPassword: method === "basic" ? ($("basicPassword").value || null) : null,
      bearerToken: method === "bearer_token" ? ($("bearerToken").value || null) : null,
    };
    $("saveBtn").disabled = true;
    try {
      await api("/api/connections/" + encodeURIComponent(slug), {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify(body),
      });
      closeForm();
      setStatus("Saved '" + slug + "'. Credentials are encrypted at rest and are never shown again.", "good");
      await refresh();
    } catch (e) {
      setStatus(e.message, "bad");
    } finally {
      $("basicPassword").value = "";
      $("bearerToken").value = "";
      $("saveBtn").disabled = false;
    }
  }

  async function testConnection(c, resultEl) {
    if (!confirm("Test '" + c.slug + "'? This sends one read-only request (list applications) to " + c.baseUrl + ".")) return;
    resultEl.textContent = "Testing...";
    try {
      const r = await api("/api/connections/" + encodeURIComponent(c.slug) + "/test", { method: "POST" });
      resultEl.textContent = r.ok
        ? "OK: " + (r.applications.length ? r.applications.join(", ") : "no applications returned")
        : "Failed: " + r.error;
    } catch (e) {
      resultEl.textContent = "Failed: " + e.message;
    }
  }

  async function removeConnection(c) {
    if (!confirm("Delete connection '" + c.slug + "'? Its stored credentials are deleted too. This cannot be undone.")) return;
    try {
      await api("/api/connections/" + encodeURIComponent(c.slug), { method: "DELETE" });
      setStatus("Deleted '" + c.slug + "'.", "good");
      await refresh();
    } catch (e) {
      setStatus(e.message, "bad");
    }
  }

  $("signInBtn").addEventListener("click", () => { signIn().catch((e) => setStatus(e.message, "bad")); });
  $("signOutBtn").addEventListener("click", signOut);
  $("addBtn").addEventListener("click", () => openForm(null));
  $("cancelBtn").addEventListener("click", closeForm);
  $("authMethod").addEventListener("change", syncAuthFields);
  $("form").addEventListener("submit", save);

  (async () => {
    try {
      if (await finishSignIn()) {
        showSignedIn();
        await refresh();
      } else {
        showSignedOut();
      }
    } catch (e) {
      showSignedOut();
      setStatus(e.message, "bad");
    }
  })();
})();
`;

function sha256Base64(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64");
}

export const SCRIPT_HASH = `sha256-${sha256Base64(SCRIPT)}`;
export const STYLE_HASH = `sha256-${sha256Base64(STYLE)}`;

/** Auth0 domains are host names only; refuse anything that could break out of the CSP or a URL. */
export function isSafeHost(domain: string): boolean {
  return /^[a-z0-9.-]+$/i.test(domain);
}

export function contentSecurityPolicy(domain: string): string {
  if (!isSafeHost(domain)) throw new Error("AUTH0_DOMAIN is not a plain host name.");
  return [
    "default-src 'none'",
    `script-src '${SCRIPT_HASH}'`,
    `style-src '${STYLE_HASH}'`,
    `connect-src 'self' https://${domain}`,
    "img-src 'self' data:",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
}

/** JSON for a <script type="application/json"> block, safe against "</script>" breakout. */
export function configJson(cfg: PageConfig): string {
  return JSON.stringify(cfg).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

export function renderPage(cfg: PageConfig): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>NSPB connections</title>
<style>${STYLE}</style>
</head>
<body>
<header>
  <h1>NSPB connections</h1>
  <button type="button" id="signOutBtn" class="hidden">Sign out</button>
</header>
<main>
  <div id="status" role="status" aria-live="polite"></div>
  <section id="signedOut" class="hidden">
    <p class="muted">Sign in with the same account you use for the NSPB Rest Tools connector in Claude. Connections you add here are the ones the connector can use.</p>
    <button type="button" id="signInBtn" class="primary">Sign in</button>
  </section>
  <section id="signedIn" class="hidden">
    <button type="button" id="addBtn" class="primary">Add connection</button>
    <table>
      <thead><tr><th>Slug</th><th>Name</th><th>Base URL</th><th>Auth</th><th>Default app</th><th></th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
    <p id="empty" class="muted hidden">No connections yet.</p>
    <form id="form" class="hidden" autocomplete="off" novalidate>
      <h2 id="formTitle">Add connection</h2>
      <label for="slug">Slug (used as the connection name in Claude)</label>
      <input id="slug" required maxlength="63" pattern="[a-z0-9][a-z0-9_-]*" placeholder="e.g. acme-prod">
      <label for="displayName">Display name</label>
      <input id="displayName" required maxlength="200">
      <label for="baseUrl">EPM base URL</label>
      <input id="baseUrl" type="url" required placeholder="https://epm-tenant.epm.region.ocs.oraclecloud.com">
      <label for="authMethod">Authentication</label>
      <select id="authMethod">
        <option value="basic">Basic (username and password)</option>
        <option value="bearer_token">Bearer token</option>
      </select>
      <div id="basicFields">
        <label for="basicUsername">Username</label>
        <input id="basicUsername" autocomplete="off">
        <label for="basicPassword">Password</label>
        <input id="basicPassword" type="password" autocomplete="new-password">
      </div>
      <div id="bearerFields" class="hidden">
        <label for="bearerToken">Bearer token</label>
        <input id="bearerToken" type="password" autocomplete="off">
      </div>
      <label for="defaultApplication">Default application (optional)</label>
      <input id="defaultApplication">
      <div class="row">
        <button type="submit" id="saveBtn" class="primary">Save</button>
        <button type="button" id="cancelBtn">Cancel</button>
      </div>
    </form>
  </section>
</main>
<script type="application/json" id="cfg">${configJson(cfg)}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
