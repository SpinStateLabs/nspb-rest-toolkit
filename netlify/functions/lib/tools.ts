/**
 * Oracle EPM tool registry for the remote MCP surface -- a port of the 39
 * operations in src/nspb_rest_toolkit/endpoints/ (paths, bodies and the
 * read/destructive split match the Python modules one for one; see those
 * modules' docstrings for which shapes are live-confirmed vs doc-confirmed).
 *
 * Deliberately NOT ported: poll_job_status and poll_migration_job. They
 * block for up to 15-30 minutes, longer than a serverless function may
 * run. The model polls get_job_status / get_migration_job_status instead.
 *
 * Destructive tools take a `confirm` argument and refuse to run unless it
 * is exactly true; their descriptions tell the model to describe the change
 * and get the user's explicit yes first. Each tool also carries MCP
 * annotations (readOnlyHint / destructiveHint) so clients can gate them.
 */

import { call, unwrapItems, OracleApiError, type OracleConnection } from "./oracle-client.js";

type Args = Record<string, any>;
type JsonSchema = Record<string, unknown>;

export interface EpmTool {
  name: string;
  description: string;
  properties: Record<string, JsonSchema>;
  required: string[];
  /** true, false, or decided per call (submit_job depends on job_type). */
  destructive: boolean | ((args: Args) => boolean);
  run(conn: OracleConnection, args: Args): Promise<unknown>;
}

const enc = encodeURIComponent;
const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description });
const bool = (description: string): JsonSchema => ({ type: "boolean", description });
const obj = (description: string): JsonSchema => ({ type: "object", description, additionalProperties: true });
const strList = (description: string): JsonSchema => ({ type: "array", items: { type: "string" }, description });

const APP = { application: str("Planning application name, e.g. from list_applications.") };
const PLANTYPE = { plantype: str("Plan type (cube) name, e.g. from list_plan_types.") };
const FILE = { file_name: str("File name in the Planning repository (inbox/outbox).") };
const DESTRUCTIVE_NOTE =
  " DESTRUCTIVE: never pass confirm=true on the same turn as the user's first request -- describe exactly " +
  "what will change, wait for the user's explicit yes, then call again with confirm=true.";

/** Copy only the defined args into an object under Oracle's key names. */
function pick(args: Args, mapping: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [argKey, oracleKey] of Object.entries(mapping)) {
    if (args[argKey] !== undefined && args[argKey] !== null) out[oracleKey] = args[argKey];
  }
  return out;
}

// ---- jobs ------------------------------------------------------------------

export const JOB_TYPE_TAGS: Record<string, "read" | "destructive"> = {
  RULES: "destructive", RULESET: "destructive", PLAN_TYPE_MAP: "destructive", IMPORT_DATA: "destructive",
  EXPORT_DATA: "read", IMPORT_METADATA: "destructive", EXPORT_METADATA: "read", CUBE_REFRESH: "destructive",
  CLEAR_CUBE: "destructive", ADMINISTRATION_MODE: "destructive", COMPACT_CUBE: "destructive",
  RESTRUCTURE_CUBE: "destructive", MERGE_DATA_SLICES: "destructive", OPTIMIZE_AGGREGATION: "destructive",
  IMPORT_SECURITY: "destructive", EXPORT_SECURITY: "read", EXPORT_AUDIT: "read", EXPORT_JOB_CONSOLE: "read",
  SORT_MEMBERS: "destructive", IMPORT_EXCHANGE_RATES: "destructive", AUTO_PREDICT: "destructive",
  IMPORT_CELL_LEVEL_SECURITY: "destructive", EXPORT_CELL_LEVEL_SECURITY: "read",
  IMPORT_VALID_INTERSECTIONS: "destructive", EXPORT_VALID_INTERSECTIONS: "read", REPORT_BURSTING: "destructive",
  EXPORT_LIBRARY_DOCUMENTS: "read", IMPORT_LIBRARY_DOCUMENTS: "destructive", DELETE_LIBRARY_DOCUMENTS: "destructive",
  CONFIGURE_OGL_SERVER: "destructive",
};

/** Unknown job types fail closed (destructive). */
export const isDestructiveJob = (jobType: string) => (JOB_TYPE_TAGS[jobType] ?? "destructive") === "destructive";

async function submitJob(conn: OracleConnection, a: Args, jobType: string, jobName: string, parameters?: unknown) {
  const body: Record<string, unknown> = { jobType, jobName };
  if (parameters && Object.keys(parameters as object).length) body.parameters = parameters;
  return (
    await call(conn, "POST", `/applications/${enc(a.application)}/jobs`, {
      json: body,
      destructive: isDestructiveJob(jobType),
      confirm: a.confirm,
    })
  ).json();
}

// ---- approvals -------------------------------------------------------------

export const PLANNING_UNIT_ACTIONS: Record<string, number> = {
  APPROVE: 2, SIGN_OFF: 3, PROMOTE: 6, DELEGATE: 7, TAKE_OWNERSHIP: 8, ORIGINATE: 9, FREEZE: 10,
};

/** Oracle's filter shape `{name:"X",type:N,values:[...]}` -- deliberately NOT valid JSON (unquoted keys). */
export function formatFilter(f: { name: string; type: number; values: unknown[] }): string {
  return `{name:${JSON.stringify(f.name)},type:${f.type},values:${JSON.stringify(f.values)}}`;
}

// ---- registry --------------------------------------------------------------

export const EPM_TOOLS: EpmTool[] = [
  // Applications
  {
    name: "list_applications",
    description: "List the Planning applications the connection's credentials are assigned to. Read-only.",
    properties: {}, required: [], destructive: false,
    run: async (c) => unwrapItems((await call(c, "GET", "/applications")).json()),
  },
  {
    name: "get_application_summary",
    description: "Get a text summary of an application's structure (not JSON; format may change between Oracle releases). Read-only.",
    properties: { ...APP }, required: ["application"], destructive: false,
    run: async (c, a) => (await call(c, "GET", `/applications/${enc(a.application)}/summary`, { accept: "text/plain, text/markdown" })).text,
  },
  // Dimensions
  {
    name: "list_plan_types",
    description: "List plan types (cubes) for an application. Read-only.",
    properties: { ...APP }, required: ["application"], destructive: false,
    run: async (c, a) => unwrapItems((await call(c, "GET", `/applications/${enc(a.application)}/plantypes`)).json()),
  },
  {
    name: "list_dimensions",
    description: "List dimensions associated with a plan type. Read-only.",
    properties: { ...APP, ...PLANTYPE, q: str("Optional Oracle query filter.") },
    required: ["application", "plantype"], destructive: false,
    run: async (c, a) =>
      unwrapItems(
        (await call(c, "GET", `/applications/${enc(a.application)}/plantypes/${enc(a.plantype)}/dimensions`, {
          params: { q: a.q },
        })).json()
      ),
  },
  {
    name: "get_dimension",
    description: "Get a dimension's hierarchy/details, including hidden and attribute dimensions. Read-only.",
    properties: { ...APP, ...PLANTYPE, dimension: str("Dimension name.") },
    required: ["application", "plantype", "dimension"], destructive: false,
    run: async (c, a) =>
      (await call(c, "GET", `/applications/${enc(a.application)}/plantypes/${enc(a.plantype)}/dimensions/${enc(a.dimension)}`)).json(),
  },
  {
    name: "get_member",
    description: "Get a single member's properties (parent, data storage, data type, etc.). Read-only.",
    properties: { ...APP, dimension: str("Dimension name."), member: str("Member name.") },
    required: ["application", "dimension", "member"], destructive: false,
    run: async (c, a) =>
      (await call(c, "GET", `/applications/${enc(a.application)}/dimensions/${enc(a.dimension)}/members/${enc(a.member)}`)).json(),
  },
  {
    name: "add_member",
    description:
      "Add a new member under a parent in a dimension outline. The parent must be enabled for dynamic children " +
      "and the cube refreshed beforehand." + DESTRUCTIVE_NOTE,
    properties: { ...APP, dimension: str("Dimension name."), member_name: str("New member name."), parent_name: str("Existing parent member.") },
    required: ["application", "dimension", "member_name", "parent_name"], destructive: true,
    run: async (c, a) =>
      (await call(c, "POST", `/applications/${enc(a.application)}/dimensions/${enc(a.dimension)}/members`, {
        json: { memberName: a.member_name, parentName: a.parent_name },
        destructive: true, confirm: a.confirm,
      })).json(),
  },
  // Forms / data
  {
    name: "read_form_grid_shape",
    description:
      "Discover a form's POV/grid shape without pulling full data. Call this FIRST for any form not yet " +
      "inspected in this conversation -- never guess a grid shape. Read-only.",
    properties: { ...APP, form: str("Form name.") }, required: ["application", "form"], destructive: false,
    run: async (c, a) =>
      (await call(c, "GET", `/applications/${enc(a.application)}/forms/${enc(a.form)}/data`, { params: { fields: "gridInfo,pov" } })).json(),
  },
  {
    name: "read_form_data",
    description: "Read the full data grid (POV, rows, columns, cell values) for a Planning form. Read-only.",
    properties: {
      ...APP, form: str("Form name."),
      page_member_list: str("Optional pageMbrList."), display_member_as: str("Optional displayMemberAs."),
      force_start_expanded: bool("Optional forceStartExpanded."), filter_members: str("Optional filterMembers."),
      fields: str("Optional fields selector."),
    },
    required: ["application", "form"], destructive: false,
    run: async (c, a) =>
      (await call(c, "GET", `/applications/${enc(a.application)}/forms/${enc(a.form)}/data`, {
        params: pick(a, {
          page_member_list: "pageMbrList", display_member_as: "displayMemberAs",
          force_start_expanded: "forceStartExpanded", filter_members: "filterMembers", fields: "fields",
        }) as CallParams,
      })).json(),
  },
  {
    name: "export_data_slice",
    description:
      "Export a JSON data grid for an arbitrary region. grid_definition must be learned from a real form via " +
      "read_form_grid_shape/read_form_data first, never guessed. Read-only.",
    properties: { ...APP, ...PLANTYPE, grid_definition: obj("Oracle exportdataslice body.") },
    required: ["application", "plantype", "grid_definition"], destructive: false,
    run: async (c, a) =>
      (await call(c, "POST", `/applications/${enc(a.application)}/plantypes/${enc(a.plantype)}/exportdataslice`, { json: a.grid_definition })).json(),
  },
  {
    name: "export_data",
    description: "Export data via an axis-based query (PovAxisDefinition/ColumnAxisDefinition/RowAxisDefinition). Read-only.",
    properties: { ...APP, ...PLANTYPE, query_definition: obj("Oracle exportdata body.") },
    required: ["application", "plantype", "query_definition"], destructive: false,
    run: async (c, a) =>
      (await call(c, "POST", `/applications/${enc(a.application)}/plantypes/${enc(a.plantype)}/exportdata`, { json: a.query_definition })).json(),
  },
  {
    name: "write_form_data",
    description:
      "Write a data grid into a plan type (Oracle Import Data Slice). grid MUST come from a read_form_grid_shape/" +
      "read_form_data call in this conversation." + DESTRUCTIVE_NOTE,
    properties: {
      ...APP, ...PLANTYPE, grid: obj("POV/columns/rows/cell values."),
      aggregate_essbase_data: bool("Optional aggregateEssbaseData."), cell_notes_option: str("Optional cellNotesOption."),
      date_format: str("Optional dateFormat."),
    },
    required: ["application", "plantype", "grid"], destructive: true,
    run: async (c, a) =>
      (await call(c, "POST", `/applications/${enc(a.application)}/plantypes/${enc(a.plantype)}/importdataslice`, {
        json: { ...a.grid, ...pick(a, { aggregate_essbase_data: "aggregateEssbaseData", cell_notes_option: "cellNotesOption", date_format: "dateFormat" }) },
        destructive: true, confirm: a.confirm,
      })).json(),
  },
  {
    name: "clear_data_slice",
    description: "Clear Planning/Essbase data for a region defined by grid_definition." + DESTRUCTIVE_NOTE,
    properties: {
      ...APP, ...PLANTYPE, grid_definition: obj("Region to clear."),
      clear_essbase_data: bool("Optional clearEssbaseData."), clear_planning_data: bool("Optional clearPlanningData."),
    },
    required: ["application", "plantype", "grid_definition"], destructive: true,
    run: async (c, a) =>
      (await call(c, "POST", `/applications/${enc(a.application)}/plantypes/${enc(a.plantype)}/cleardataslice`, {
        json: { ...a.grid_definition, ...pick(a, { clear_essbase_data: "clearEssbaseData", clear_planning_data: "clearPlanningData" }) },
        destructive: true, confirm: a.confirm,
      })).json(),
  },
  // Jobs
  {
    name: "submit_job",
    description:
      "Submit any Planning job by jobType (e.g. CUBE_REFRESH, EXPORT_DATA). Export-type jobs are read-only; all " +
      "others, and any unrecognised job type, are destructive and need confirm=true after the user's explicit yes. " +
      "Returns the submission response with a jobId -- then call get_job_status." + DESTRUCTIVE_NOTE,
    properties: { ...APP, job_type: str("Oracle jobType."), job_name: str("Job name as defined in the application."), parameters: obj("Optional job parameters.") },
    required: ["application", "job_type", "job_name"],
    destructive: (a) => isDestructiveJob(a.job_type),
    run: (c, a) => submitJob(c, a, a.job_type, a.job_name, a.parameters),
  },
  {
    name: "get_job_status",
    description:
      "Get a submitted Planning job's status by ID. Read-only. Status: -1 in progress, 0 success, 1 error, " +
      "2 cancel pending, 3 cancelled, 4 invalid parameter. Call again to poll; long polls are not run server-side.",
    properties: { ...APP, job_id: str("Job ID from the submission response.") },
    required: ["application", "job_id"], destructive: false,
    run: async (c, a) => (await call(c, "GET", `/applications/${enc(a.application)}/jobs/${enc(String(a.job_id))}`)).json(),
  },
  {
    name: "run_business_rule",
    description: "Launch a Planning business rule by exact name (jobType RULES)." + DESTRUCTIVE_NOTE,
    properties: { ...APP, rule_name: str("Exact business rule name."), runtime_prompts: obj("Optional runtime prompt values.") },
    required: ["application", "rule_name"], destructive: true,
    run: (c, a) => submitJob(c, a, "RULES", a.rule_name, a.runtime_prompts),
  },
  // Security (job wrappers)
  {
    name: "import_security",
    description: "Import ACL/security records from a CSV in the Planning repository. clear_all=true wipes existing permissions first." + DESTRUCTIVE_NOTE,
    properties: { ...APP, ...FILE, clear_all: bool("Wipe existing permissions before import."), error_file: str("Optional error file name.") },
    required: ["application", "file_name"], destructive: true,
    run: (c, a) => submitJob(c, a, "IMPORT_SECURITY", a.file_name, { fileName: a.file_name, ...pick(a, { clear_all: "clearAll", error_file: "errorFile" }) }),
  },
  {
    name: "export_security",
    description: "Export ACL/security records to a CSV in the Planning repository. Read-only.",
    properties: { ...APP, ...FILE }, required: ["application", "file_name"], destructive: false,
    run: (c, a) => submitJob(c, a, "EXPORT_SECURITY", a.file_name, { fileName: a.file_name }),
  },
  {
    name: "import_cell_level_security",
    description: "Import cell-level security from a ZIP in the Planning repository." + DESTRUCTIVE_NOTE,
    properties: { ...APP, ...FILE }, required: ["application", "file_name"], destructive: true,
    run: (c, a) => submitJob(c, a, "IMPORT_CELL_LEVEL_SECURITY", a.file_name, { fileName: a.file_name }),
  },
  {
    name: "export_cell_level_security",
    description: "Export cell-level security to a ZIP in the Planning repository. Read-only.",
    properties: { ...APP, ...FILE }, required: ["application", "file_name"], destructive: false,
    run: (c, a) => submitJob(c, a, "EXPORT_CELL_LEVEL_SECURITY", a.file_name, { fileName: a.file_name }),
  },
  // Migration / LCM
  {
    name: "export_snapshot",
    description: "Trigger a repeat export of a Migration artifact snapshot." + DESTRUCTIVE_NOTE,
    properties: { snapshot_name: str("Snapshot name.") }, required: ["snapshot_name"], destructive: true,
    run: async (c, a) =>
      (await call(c, "POST", "/snapshots/export", { family: "migration", json: { SnapshotName: a.snapshot_name }, destructive: true, confirm: a.confirm })).json(),
  },
  {
    name: "import_snapshot",
    description: "Import an application snapshot -- OVERWRITES application content. Importing users needs Identity Domain Administrator." + DESTRUCTIVE_NOTE,
    properties: {
      snapshot_name: str("Snapshot name."), import_users: bool("Also import users."),
      user_password: str("Optional password for imported users (passed straight to Oracle)."), reset_password: bool("Force password reset."),
    },
    required: ["snapshot_name"], destructive: true,
    run: async (c, a) =>
      (await call(c, "POST", "/snapshots/import", {
        family: "migration",
        json: { SnapshotName: a.snapshot_name, ...pick(a, { import_users: "importUsers", user_password: "userPassword", reset_password: "resetPassword" }) },
        destructive: true, confirm: a.confirm,
      })).json(),
  },
  {
    name: "get_migration_status",
    description: "Get migration (export/import) history: action, duration, status, per-artifact report. Read-only.",
    properties: {}, required: [], destructive: false,
    run: async (c) => (await call(c, "GET", "/migration/status", { family: "migration" })).json(),
  },
  {
    name: "get_migration_job_status",
    description: "Get an in-flight migration job's status by ID (-1 in progress, 0 success, 1 completed with issues). Read-only. Call again to poll.",
    properties: { job_id: str("Migration job ID.") }, required: ["job_id"], destructive: false,
    run: async (c, a) => (await call(c, "GET", `/status/migration/${enc(String(a.job_id))}`, { family: "migration" })).json(),
  },
  {
    name: "get_migration_job_task_details",
    description: "Get task-level messages for a migration job (use after status 1). Read-only.",
    properties: { job_id: str("Migration job ID."), task_id: str("Task ID."), limit: int("Optional page size."), offset: int("Optional offset."), msgtype: str("Optional message type filter.") },
    required: ["job_id", "task_id"], destructive: false,
    run: async (c, a) =>
      (await call(c, "GET", `/status/migration/${enc(String(a.job_id))}/${enc(String(a.task_id))}/details`, {
        family: "migration", params: pick(a, { limit: "limit", offset: "offset", msgtype: "msgtype" }) as CallParams,
      })).json(),
  },
  {
    name: "get_migration_api_versions",
    description: "List available Migration API versions with lifecycle/latest metadata. Read-only.",
    properties: {}, required: [], destructive: false,
    run: async (c) => (await call(c, "GET", `${c.baseUrl.replace(/\/+$/, "")}/interop/rest/`)).json(),
  },
  // Substitution variables
  {
    name: "list_substitution_variables",
    description: "List all substitution variables for an application across plan types. Read-only.",
    properties: { ...APP }, required: ["application"], destructive: false,
    run: async (c, a) => unwrapItems((await call(c, "GET", `/applications/${enc(a.application)}/substitutionvariables`)).json()),
  },
  {
    name: "get_substitution_variable",
    description:
      "Get one substitution variable by name. Read-only. Oracle often answers 204 (no body) for this resource; " +
      "this then returns null -- prefer list_substitution_variables.",
    properties: { ...APP, name: str("Variable name.") }, required: ["application", "name"], destructive: false,
    run: async (c, a) => {
      const r = await call(c, "GET", `/applications/${enc(a.application)}/substitutionvariables/${enc(a.name)}`);
      return r.status === 204 || !r.text ? null : r.json();
    },
  },
  {
    name: "set_substitution_variables",
    description: 'Create or update substitution variables: variables = [{"name","value","planType"}] (planType "ALL" or a cube).' + DESTRUCTIVE_NOTE,
    properties: { ...APP, variables: { type: "array", items: { type: "object" }, description: "Variables to upsert." } },
    required: ["application", "variables"], destructive: true,
    run: async (c, a) => {
      await call(c, "POST", `/applications/${enc(a.application)}/substitutionvariables`, { json: { items: a.variables }, destructive: true, confirm: a.confirm });
      return "ok";
    },
  },
  {
    name: "delete_substitution_variables",
    description: 'Delete substitution variables identified by name+planType, e.g. [{"name":"CurYr","planType":"ALL"}].' + DESTRUCTIVE_NOTE,
    properties: { ...APP, variables: { type: "array", items: { type: "object" }, description: "Variables to delete." } },
    required: ["application", "variables"], destructive: true,
    run: async (c, a) => {
      await call(c, "POST", `/applications/${enc(a.application)}/substitutionvariables:delete`, { json: { items: a.variables }, destructive: true, confirm: a.confirm });
      return "ok";
    },
  },
  // Approvals (Planning Units) -- form-urlencoded, not JSON
  {
    name: "list_planning_units",
    description: "List planning units owned by the caller for a scenario/version. Read-only.",
    properties: {
      ...APP, scenario: str("Scenario member, e.g. Forecast."), version: str("Version member, e.g. Working."),
      filter: { type: "array", items: { type: "object" }, description: 'Optional filters: [{"name":"Status","type":4,"values":[2,5]}].' },
      offset: int("Optional offset."), limit: int("Optional page size."),
    },
    required: ["application", "scenario", "version"], destructive: false,
    run: async (c, a) =>
      (await call(c, "POST", `/applications/${enc(a.application)}/planningunits`, {
        params: { q: JSON.stringify({ scenario: a.scenario, version: a.version }), offset: a.offset, limit: a.limit },
        form: Array.isArray(a.filter) && a.filter.length ? a.filter.map((f: any) => ["filter", formatFilter(f)] as [string, string]) : undefined,
      })).json(),
  },
  {
    name: "get_available_actions",
    description: "List the valid next workflow actions for a planning unit owned by the caller. Read-only.",
    properties: {
      ...APP, pu_identifier: str('Planning unit identifier, e.g. Forecast::"BU Version_1".'),
      pm_members: strList("Optional secondary members."), full_approvals: bool("Default true; false = limited (mobile) options."),
    },
    required: ["application", "pu_identifier"], destructive: false,
    run: async (c, a) =>
      (await call(c, "POST", `/applications/${enc(a.application)}/planningunits/${enc(a.pu_identifier)}/availableactions`, {
        params: { q: JSON.stringify({ options: a.full_approvals === false ? 0 : 1 }) },
        form: a.pm_members?.length ? [["pmMembers", a.pm_members.join(",")]] : undefined,
      })).json(),
  },
  {
    name: "change_planning_unit_status",
    description:
      `Run a Planning Unit workflow action (${Object.keys(PLANNING_UNIT_ACTIONS).join(", ")}). Call get_available_actions ` +
      "first to confirm the action is valid." + DESTRUCTIVE_NOTE,
    properties: {
      ...APP, puh_identifier: str("Planning unit hierarchy identifier."),
      action: { type: "string", enum: Object.keys(PLANNING_UNIT_ACTIONS), description: "Workflow action." },
      pm_members: strList("Optional secondary members."), comments: str("Optional comment."),
    },
    required: ["application", "puh_identifier", "action"], destructive: true,
    run: async (c, a) => {
      const actionId = PLANNING_UNIT_ACTIONS[a.action];
      if (actionId === undefined) throw new OracleApiError(`Unknown planning unit action '${a.action}'.`, 400);
      const form: Array<[string, string]> = [["actionId", String(actionId)]];
      if (a.pm_members) form.push(["pmMembers", a.pm_members.join(",")]);
      if (a.comments !== undefined) form.push(["comments", a.comments]);
      return (await call(c, "POST", `/applications/${enc(a.application)}/planningunits/${enc(a.puh_identifier)}/actions`, {
        form, destructive: true, confirm: a.confirm,
      })).json();
    },
  },
  // Data Management (aif/rest/v1)
  {
    name: "run_pipeline",
    description: "Execute a Data Integration pipeline by code." + DESTRUCTIVE_NOTE,
    properties: {
      pipeline_code: str("Pipeline code."), start_period: str("Optional start period."), end_period: str("Optional end period."),
      import_mode: str("Optional import mode."), export_mode: str("Optional export mode."), attach_logs: bool("Attach logs to mail."),
      send_mail: bool("Send completion mail."), send_to: str("Mail recipients."),
    },
    required: ["pipeline_code"], destructive: true,
    run: async (c, a) => {
      const variables = pick(a, {
        start_period: "STARTPERIOD", end_period: "ENDPERIOD", import_mode: "IMPORTMODE", export_mode: "EXPORTMODE",
        attach_logs: "ATTACH_LOGS", send_mail: "SEND_MAIL", send_to: "SEND_TO",
      });
      const body: Record<string, unknown> = { jobType: "pipeline", jobName: a.pipeline_code };
      if (Object.keys(variables).length) body.variables = variables;
      return (await call(c, "POST", "/jobs", { family: "data_management", json: body, destructive: true, confirm: a.confirm })).json();
    },
  },
  {
    name: "run_data_rule",
    description: "Execute a Data Management data load rule. import_mode: APPEND/REPLACE/RECALCULATE/NONE." + DESTRUCTIVE_NOTE,
    properties: {
      rule_name: str("Data load rule name."), start_period: str("Optional start period."), end_period: str("Optional end period."),
      import_mode: str("Optional import mode."), export_mode: str("Optional export mode."), file_name: str("Optional file name."),
    },
    required: ["rule_name"], destructive: true,
    run: async (c, a) =>
      (await call(c, "POST", "/jobs", {
        family: "data_management",
        json: {
          jobType: "DATARULE", jobName: a.rule_name,
          ...pick(a, { start_period: "startPeriod", end_period: "endPeriod", import_mode: "importMode", export_mode: "exportMode", file_name: "fileName" }),
        },
        destructive: true, confirm: a.confirm,
      })).json(),
  },
  {
    name: "run_batch",
    description: "Execute a batch of Data Management load rules (request shape not yet live-verified)." + DESTRUCTIVE_NOTE,
    properties: { batch_name: str("Batch name.") }, required: ["batch_name"], destructive: true,
    run: async (c, a) =>
      (await call(c, "POST", "/jobs", { family: "data_management", json: { jobType: "BATCH", jobName: a.batch_name }, destructive: true, confirm: a.confirm })).json(),
  },
  {
    name: "get_data_management_job_status",
    description: "Get a Data Management job's status (path not yet live-verified). Read-only. Call again to poll.",
    properties: { job_id: str("Data Management job ID.") }, required: ["job_id"], destructive: false,
    run: async (c, a) => (await call(c, "GET", `/jobs/${enc(String(a.job_id))}`, { family: "data_management" })).json(),
  },
];

type CallParams = Record<string, string | number | boolean | undefined | null>;

export const EPM_TOOLS_BY_NAME = new Map(EPM_TOOLS.map((t) => [t.name, t]));

/** MCP tools/list entry for an EPM tool: adds `connection`, `confirm` (if it can be destructive) and annotations. */
export function toMcpTool(t: EpmTool) {
  const canDestroy = t.destructive !== false;
  const properties: Record<string, JsonSchema> = {
    connection: str("Connection slug from list_connections."),
    ...t.properties,
  };
  if (canDestroy) {
    properties.confirm = bool("Must be true to execute a destructive operation -- only after the user explicitly approved this exact change.");
  }
  return {
    name: t.name,
    description: t.description,
    inputSchema: { type: "object", properties, required: ["connection", ...t.required] },
    annotations: {
      readOnlyHint: !canDestroy,
      destructiveHint: canDestroy,
      openWorldHint: true,
    },
  };
}

/** Returns the names of required arguments that are missing or empty. */
export function missingArgs(t: EpmTool, args: Args): string[] {
  return t.required.filter((k) => args[k] === undefined || args[k] === null || args[k] === "");
}
