/**
 * Unit tests for the remote surface's Oracle client + tool registry.
 * Run with `npm test` (compiles with tsc into .test-build/, then node:test).
 * fetch is replaced via oracle-client's `transport` -- no network.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { call, transport, unwrapItems, redactBody, type OracleConnection } from "../functions/lib/oracle-client.js";
import { EPM_TOOLS, EPM_TOOLS_BY_NAME, toMcpTool, missingArgs, isDestructiveJob, formatFilter } from "../functions/lib/tools.js";

const CONN: OracleConnection = {
  slug: "acme",
  baseUrl: "https://acme.example.com/",
  authMethod: "basic",
  basicUsername: "alice",
  basicPassword: "hunter2",
  bearerToken: null,
};

interface Seen { url: URL; method: string; headers: Record<string, string>; body?: string }
let seen: Seen[];
let replies: Array<{ status: number; body: string; headers?: Record<string, string> }>;

beforeEach(() => {
  seen = [];
  replies = [];
  transport.sleep = async () => {};
  transport.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url: new URL(url), method: init.method!, headers: init.headers as Record<string, string>, body: init.body as string | undefined });
    const r = replies.shift() ?? { status: 200, body: '{"items":[]}' };
    return new Response(r.status === 204 ? null : r.body, { status: r.status, headers: r.headers });
  }) as typeof fetch;
});

/** Fill a tool's required args with type-appropriate dummies. */
function dummyArgs(name: string): Record<string, unknown> {
  const t = EPM_TOOLS_BY_NAME.get(name)!;
  const args: Record<string, unknown> = {};
  for (const k of t.required) {
    const type = (t.properties[k] as any).type;
    const en = (t.properties[k] as any).enum;
    args[k] = en ? en[0] : type === "object" ? {} : type === "array" ? [] : type === "integer" ? 1 : "X";
  }
  return args;
}

const EXPECTED_DESTRUCTIVE = new Set([
  "add_member", "write_form_data", "clear_data_slice", "run_business_rule", "import_security",
  "import_cell_level_security", "export_snapshot", "import_snapshot", "set_substitution_variables",
  "delete_substitution_variables", "change_planning_unit_status", "run_pipeline", "run_data_rule", "run_batch",
]);

test("registry has parity with the local Python MCP surface (minus the two blocking poll tools)", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // .test-build/netlify/tests -> repo root
  const repo = path.resolve(here, "../../..");
  const py = readFileSync(path.join(repo, "src/nspb_rest_toolkit/mcp_server.py"), "utf-8");
  const pyTools = [...py.matchAll(/@mcp\.tool\(\)\s*\nasync def (\w+)/g)].map((m) => m[1]);
  assert.ok(pyTools.length >= 39, `parsed ${pyTools.length} python tools`);
  const expected = pyTools.filter((n) => !["poll_job_status", "poll_migration_job"].includes(n)).sort();
  assert.deepEqual(EPM_TOOLS.map((t) => t.name).sort(), expected);
});

test("tool names are unique", () => {
  assert.equal(EPM_TOOLS_BY_NAME.size, EPM_TOOLS.length);
});

test("destructive flags match the Python endpoints", () => {
  for (const t of EPM_TOOLS) {
    if (t.name === "submit_job") continue;
    assert.equal(t.destructive, EXPECTED_DESTRUCTIVE.has(t.name), t.name);
  }
  assert.equal(isDestructiveJob("EXPORT_DATA"), false);
  assert.equal(isDestructiveJob("CUBE_REFRESH"), true);
  assert.equal(isDestructiveJob("SOMETHING_NEW"), true, "unknown job types fail closed");
});

test("every destructive tool refuses without confirm=true and never touches the network", async () => {
  for (const name of [...EXPECTED_DESTRUCTIVE, "submit_job"]) {
    const t = EPM_TOOLS_BY_NAME.get(name)!;
    const args = { ...dummyArgs(name), job_type: "CUBE_REFRESH" };
    for (const confirm of [undefined, false, "true", 1]) {
      await assert.rejects(t.run(CONN, { ...args, confirm }), /requires confirm=true/, `${name} confirm=${confirm}`);
    }
  }
  assert.equal(seen.length, 0);
});

test("every destructive tool runs exactly one request when confirm=true", async () => {
  for (const name of EXPECTED_DESTRUCTIVE) {
    seen = [];
    await EPM_TOOLS_BY_NAME.get(name)!.run(CONN, { ...dummyArgs(name), confirm: true });
    assert.equal(seen.length, 1, name);
    assert.notEqual(seen[0].method, "GET", name);
  }
});

test("every read-only tool makes one authenticated request with no confirm needed", async () => {
  for (const t of EPM_TOOLS.filter((t) => t.destructive === false)) {
    seen = [];
    await t.run(CONN, dummyArgs(t.name));
    assert.equal(seen.length, 1, t.name);
    assert.equal(seen[0].headers.Authorization, `Basic ${Buffer.from("alice:hunter2").toString("base64")}`);
  }
  seen = [];
  await EPM_TOOLS_BY_NAME.get("submit_job")!.run(CONN, { application: "Vision", job_type: "EXPORT_DATA", job_name: "Exp" });
  assert.equal(seen.length, 1, "read-only job types need no confirm");
});

test("API families resolve to the right base paths", async () => {
  await EPM_TOOLS_BY_NAME.get("list_applications")!.run(CONN, {});
  await EPM_TOOLS_BY_NAME.get("get_migration_status")!.run(CONN, {});
  await EPM_TOOLS_BY_NAME.get("get_data_management_job_status")!.run(CONN, { job_id: "7" });
  await EPM_TOOLS_BY_NAME.get("get_migration_api_versions")!.run(CONN, {});
  assert.deepEqual(seen.map((s) => s.url.pathname), [
    "/HyperionPlanning/rest/v3/applications",
    "/interop/rest/v2/migration/status",
    "/aif/rest/v1/jobs/7",
    "/interop/rest/",
  ]);
});

test("list_planning_units: scenario/version in q param, filters form-urlencoded with Oracle's unquoted-key shape", async () => {
  await EPM_TOOLS_BY_NAME.get("list_planning_units")!.run(CONN, {
    application: "Vision", scenario: "Forecast", version: "BU Version_1",
    filter: [{ name: "Status", type: 4, values: [2, 5] }, { name: "SubStatus", type: 3, values: [0, 4] }], limit: 25,
  });
  const s = seen[0];
  assert.equal(s.method, "POST");
  assert.equal(s.url.searchParams.get("q"), '{"scenario":"Forecast","version":"BU Version_1"}');
  assert.equal(s.url.searchParams.get("limit"), "25");
  assert.equal(s.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.deepEqual(new URLSearchParams(s.body).getAll("filter"), [
    '{name:"Status",type:4,values:[2,5]}',
    '{name:"SubStatus",type:3,values:[0,4]}',
  ]);
});

test("list_planning_units without filters sends no body", async () => {
  await EPM_TOOLS_BY_NAME.get("list_planning_units")!.run(CONN, { application: "V", scenario: "S", version: "W" });
  assert.equal(seen[0].body, undefined);
});

test("change_planning_unit_status sends form actionId and URL-encodes the identifier", async () => {
  await EPM_TOOLS_BY_NAME.get("change_planning_unit_status")!.run(CONN, {
    application: "Vision", puh_identifier: 'Forecast::"BU Version_1"', action: "PROMOTE", comments: "ok", confirm: true,
  });
  const s = seen[0];
  assert.ok(s.url.pathname.endsWith("/planningunits/Forecast%3A%3A%22BU%20Version_1%22/actions"), s.url.pathname);
  const form = new URLSearchParams(s.body);
  assert.equal(form.get("actionId"), "6");
  assert.equal(form.get("comments"), "ok");
});

test("JSON bodies carry an explicit utf-8 charset and Oracle key names", async () => {
  await EPM_TOOLS_BY_NAME.get("run_data_rule")!.run(CONN, { rule_name: "R1", start_period: "Jan-26", import_mode: "REPLACE", confirm: true });
  assert.equal(seen[0].headers["Content-Type"], "application/json; charset=utf-8");
  assert.deepEqual(JSON.parse(seen[0].body!), { jobType: "DATARULE", jobName: "R1", startPeriod: "Jan-26", importMode: "REPLACE" });
});

test("security wrappers submit the right job type with fileName parameter", async () => {
  await EPM_TOOLS_BY_NAME.get("import_security")!.run(CONN, { application: "V", file_name: "acl.csv", clear_all: true, confirm: true });
  assert.deepEqual(JSON.parse(seen[0].body!), {
    jobType: "IMPORT_SECURITY", jobName: "acl.csv", parameters: { fileName: "acl.csv", clearAll: true },
  });
});

test("collection responses are unwrapped from {items: [...]}", async () => {
  replies.push({ status: 200, body: '{"items":[{"name":"Vision"}],"links":[]}' });
  assert.deepEqual(await EPM_TOOLS_BY_NAME.get("list_applications")!.run(CONN, {}), [{ name: "Vision" }]);
  assert.deepEqual(unwrapItems([1]), [1]);
  assert.deepEqual(unwrapItems(null), []);
});

test("get_application_summary returns text, not parsed JSON", async () => {
  replies.push({ status: 200, body: "# Vision\nnot json" });
  assert.equal(await EPM_TOOLS_BY_NAME.get("get_application_summary")!.run(CONN, { application: "Vision" }), "# Vision\nnot json");
  // Live 2026-12-14: Oracle answers 406 UNSUPPORTED_ACCEPT to Accept: application/json here.
  assert.equal(seen[0].headers.Accept, "text/plain, text/markdown");
});

test("get_substitution_variable returns null on Oracle's 204 quirk", async () => {
  replies.push({ status: 204, body: "" });
  assert.equal(await EPM_TOOLS_BY_NAME.get("get_substitution_variable")!.run(CONN, { application: "V", name: "CurYr" }), null);
});

test("retries 503 then succeeds; gives up after maxRetries", async () => {
  replies.push({ status: 503, body: "" }, { status: 200, body: '{"items":[1]}' });
  assert.deepEqual(await EPM_TOOLS_BY_NAME.get("list_applications")!.run(CONN, {}), [1]);
  assert.equal(seen.length, 2);
  seen = [];
  replies.push({ status: 503, body: "" }, { status: 503, body: "" }, { status: 503, body: "" });
  await assert.rejects(call(CONN, "GET", "/applications"), /HTTP 503/);
  assert.equal(seen.length, transport.maxRetries + 1);
});

test("errors redact secret-shaped fields", async () => {
  replies.push({ status: 400, body: '{"userPassword":"s3cret","detail":"bad"}' });
  await assert.rejects(call(CONN, "GET", "/x"), (err: Error) => !err.message.includes("s3cret") && err.message.includes("bad"));
  assert.equal(redactBody('{"access_token": "abc"}'), '{"access_token": "***"}');
});

test("bearer_token 401 gives actionable guidance; oauth2 is refused before any request", async () => {
  const bearer: OracleConnection = { ...CONN, authMethod: "bearer_token", bearerToken: "jwt" };
  replies.push({ status: 401, body: "" });
  await assert.rejects(call(bearer, "GET", "/applications"), /likely expired/);
  assert.equal(seen[0].headers.Authorization, "Bearer jwt");
  seen = [];
  await assert.rejects(call({ ...CONN, authMethod: "oauth2" }, "GET", "/applications"), /oauth2 isn't supported/);
  assert.equal(seen.length, 0);
});

test("toMcpTool: connection always required; confirm + destructiveHint only on destructive-capable tools", () => {
  for (const t of EPM_TOOLS) {
    const m = toMcpTool(t) as any;
    assert.equal(m.inputSchema.required[0], "connection");
    const canDestroy = t.destructive !== false;
    assert.equal("confirm" in m.inputSchema.properties, canDestroy, t.name);
    assert.equal(m.annotations.destructiveHint, canDestroy, t.name);
    assert.equal(m.annotations.readOnlyHint, !canDestroy, t.name);
    for (const r of t.required) assert.ok(r in m.inputSchema.properties, `${t.name}.${r} in schema`);
  }
});

test("missingArgs flags absent and empty required arguments", () => {
  const t = EPM_TOOLS_BY_NAME.get("get_member")!;
  assert.deepEqual(missingArgs(t, { application: "V", dimension: "" }), ["dimension", "member"]);
  assert.equal(formatFilter({ name: "A", type: 1, values: ["x"] }), '{name:"A",type:1,values:["x"]}');
});
