import type { NodeOperator } from "@/lib/dagDefinition";
import { OPERATORS, operatorLabel } from "@/lib/dagDefinition";
import type { OperatorCatalogEntry } from "@/lib/operatorCatalog";
import { supportsPassOutput } from "@/lib/operatorHelp";
import { TRIGGER_RULES, triggerRuleDescription, type TriggerRule } from "@/lib/triggerRule";

/**
 * Single source of truth for the in-app Operator Guide.
 *
 * Every built-in operator (23 operators plus `start`) must have an entry in
 * `OPERATOR_GUIDE`. The `Record<NodeOperator, ...>` type makes a missing entry
 * a compile-time error. Keep all numeric limits aligned with the backend.
 */

export type GuideCategoryId =
  | "control"
  | "script"
  | "sql"
  | "files"
  | "network"
  | "sensors"
  | "notification";

export type GuideCategory = {
  readonly id: GuideCategoryId;
  readonly label: string;
  readonly description: string;
};

export const GUIDE_CATEGORIES: readonly GuideCategory[] = [
  { id: "control", label: "Control", description: "Start, joins, branch routing, and cross-task triggers." },
  { id: "script", label: "Script", description: "Bash and Python steps, including Python branching." },
  { id: "sql", label: "SQL", description: "Query, validate, branch, export, and import database tables." },
  { id: "files", label: "Files", description: "Compress and extract ZIP and GZIP archives in the run folder." },
  { id: "network", label: "Network & Transfer", description: "HTTP requests, SSH commands, and SFTP file transfers." },
  { id: "sensors", label: "Sensors & Wait", description: "Pause or poll for a condition without tying up a worker." },
  { id: "notification", label: "Notification", description: "Send HTML emails and attachments over SMTP." },
];

export type GuideCodeExample = {
  readonly title: string;
  readonly description?: string;
  readonly language?: "bash" | "python" | "sql" | "json" | "text";
  readonly code: string;
};

export type GuideParam = {
  readonly name: string;
  readonly label?: string;
  readonly type?: string;
  readonly required?: boolean;
  readonly summary: string;
  readonly details?: readonly string[];
};

export type GuideTopic = {
  readonly title: string;
  readonly body: string;
  readonly bullets?: readonly string[];
  readonly example?: GuideCodeExample;
};

export type GuideXComOutput = {
  readonly key: string;
  readonly meaning: string;
};

export type OperatorGuideEntry = {
  readonly id: string;
  readonly label: string;
  readonly category: GuideCategoryId;
  readonly builtin: boolean;
  readonly kind: "standard" | "branch" | "sensor" | "control";
  readonly summary: string;
  readonly params: readonly GuideParam[];
  /** Config fields that expand {{ ... }} placeholders. */
  readonly templateFields: readonly string[];
  readonly examples: readonly GuideCodeExample[];
  readonly rules: readonly GuideTopic[];
  /** Operator-specific notes shown at the top of the drawer's Advanced tab. */
  readonly advancedNotes: readonly string[];
  readonly xcom: {
    readonly supported: boolean;
    readonly note: string;
    readonly keys: readonly string[];
    readonly outputs?: readonly GuideXComOutput[];
  };
};

export type GuideSectionId = "advanced" | "placeholders" | "trigger-rules";

export type TriggerRuleGuideRow = {
  readonly rule: TriggerRule;
  readonly label: string;
  readonly behavior: string;
  readonly whenToUse: string;
  readonly whenItRuns: string;
  readonly whenItSkips: string;
};

export type GlobalGuideSection<TExtra extends object = object> = {
  readonly id: GuideSectionId;
  readonly anchor: string;
  readonly title: string;
  readonly summary: string;
  readonly topics: readonly GuideTopic[];
} & TExtra;

export type AdvanceGuideSection = GlobalGuideSection<{
  readonly operatorMatrix: readonly {
    readonly setting: string;
    readonly behavior: string;
  }[];
}>;

export type PlaceholderGuideSection = GlobalGuideSection<{
  readonly syntaxRows: readonly {
    readonly syntax: string;
    readonly scope: string;
    readonly valueType: string;
  }[];
  readonly availability: readonly {
    readonly scope: string;
    readonly fields: string;
  }[];
}>;

export type TriggerRulesGuideSection = GlobalGuideSection<{
  readonly rules: readonly TriggerRuleGuideRow[];
}>;

const param = (
  name: string,
  label: string,
  type: string,
  summary: string,
  required?: boolean,
): GuideParam => (required ? { name, label, type, required, summary } : { name, label, type, summary });

const out = (key: string, meaning: string): GuideXComOutput => ({ key, meaning });

const PASS_OUTPUT_OPERATORS = OPERATORS.filter((operator) => supportsPassOutput(operator));
const XCOM_BASH_EXAMPLE = `echo 'XCOM {"key": "value"}'  # printf works too`;

/* ------------------------------------------------------------------ */
/* Global sections                                                     */
/* ------------------------------------------------------------------ */

export const ADVANCED_SETTINGS_GUIDE: AdvanceGuideSection = {
  id: "advanced",
  anchor: "advanced",
  title: "Advanced settings",
  summary:
    "Quick reference for Timeout, Retries, Environment variables, working folders, and Share output (XCom).",
  operatorMatrix: [
    {
      setting: "Timeout & Retries",
      behavior:
        "All runnable nodes. Not shown on Start, Branch, Empty, or Short Circuit (xcom/template modes).",
    },
    {
      setting: "Environment & Keep working directory",
      behavior: "Bash, Python, Python Branch, and Python Sensor only.",
    },
    {
      setting: "Share output (XCom)",
      behavior: `Shown for: ${PASS_OUTPUT_OPERATORS.join(", ")}, plus custom plugins. Hidden for Start, Branch, SQL Branch, Empty, and Send Email.`,
    },
    { setting: "Wait & Sensors", behavior: "Timeout covers the entire wait across all checks. Soft fail on timeout skips downstream instead of failing the run." },
  ],
  topics: [
    {
      title: "Timeout",
      body: "Maximum wall-clock time (in seconds) before a step is stopped. Defaults to 0 (no deadline), up to 86,400 s (24 hours).",
      bullets: [
        "Leave untouched to use the workspace default; enter 0 or click Clear to force no deadline.",
        "The timer starts when the step first begins and keeps running across sensor waits and retries.",
        "Timeouts are never retried. On Wait and sensors, Soft fail on timeout marks the step skipped instead of failed.",
      ],
      example: {
        title: "Cap a sensor wait at 30 minutes",
        language: "json",
        code: '{\n  "poke_interval_seconds": 30,\n  "timeout_seconds": 1800,\n  "soft_fail": true\n}',
      },
    },
    {
      title: "Retries, Retry delay & Exp. backoff",
      body: "Automatically retry temporary errors (non-zero exit, network drop, transient database error) up to 5 extra times.",
      bullets: [
        "Retries: 0–5 extra attempts (2 means 3 total tries). Config, template, missing-key, limit, and timeout errors never retry.",
        "Retry delay (s): 0–86,400 s wait before retrying (0 retries right away). Waiting releases the worker slot.",
        "Exp. backoff: doubles the wait after each failed try (e.g. 5s → 10s → 20s), capped at the workspace limit (default 3,600 s, max 86,400 s).",
        "Test this node skips retry delays so previews return immediately.",
      ],
      example: {
        title: "Retry twice with exponential backoff",
        language: "json",
        code: '{ "command": "./sync.sh", "max_retries": 2, "retry_delay_seconds": 5, "retry_exponential_backoff": true }',
      },
    },
    {
      title: "Environment & shared run folder",
      body: "Bash and Python steps run with a clean minimal environment plus your custom KEY=value lines (one per line; # starts a comment).",
      bullets: [
        "Host secrets are never inherited. Scripts keep isolated temp folders unless Keep working directory is on (reuses one persistent folder per node).",
        "Cross-node files live in the run's shared folder. Relative paths cannot use '..', backslashes, or absolute paths.",
        "Bash, Python, and plugins receive TASKOPS_RUN_DIR pointing to that folder; files written there appear under the run's Artifacts tab (/runs/:id).",
      ],
    },
    {
      title: "Share output (XCom)",
      body: "Pass small JSON values to direct downstream nodes. Turn on Share output (XCom) on the producer node first.",
      bullets: [
        'Scripts print any stdout line starting with "XCOM " (space, not colon) followed by a JSON object — echo and printf both work.',
        "Limits: up to 32 keys per node, 4,096 characters per value. NaN and Infinity are rejected.",
        "Downstream nodes read {{ xcom.<node_id>.<key> }}. Only direct children can read a node's XCom.",
      ],
      example: {
        title: "Emit XCom values from a script",
        language: "bash",
        code: 'echo \'XCOM {"rows": 42, "file": "report.csv"}\'',
      },
    },
  ],
};

export const PLACEHOLDERS_GUIDE: PlaceholderGuideSection = {
  id: "placeholders",
  anchor: "placeholders",
  title: "Placeholders",
  summary:
    "Copy-ready {{ ... }} syntax for Run Inputs, Variables, upstream XCom, and built-in date/run macros.",
  syntaxRows: [
    { syntax: "{{ input.<name> }}", scope: "Run Input defined on the Start node.", valueType: "Typed; auto-quoted in shell, Python, and SQL fields. Raw text elsewhere." },
    { syntax: "{{ var.<name> }}", scope: "Task Variable → team Variable → Global Variable (Variables page).", valueType: "Raw text (not auto-quoted). Secret values show as *** in logs." },
    { syntax: "{{ xcom.<node_id>.<key> }}", scope: "Key published by a direct upstream node with Share output (XCom) on.", valueType: "Text in templates; original JSON type in Branch." },
    { syntax: "{{ ds }}", scope: "Run logical date (default Asia/Macau).", valueType: "YYYY-MM-DD" },
    { syntax: "{{ ds_nodash }}", scope: "Logical date, compact.", valueType: "YYYYMMDD" },
    { syntax: "{{ yesterday_ds }}", scope: "Logical date minus 1 day.", valueType: "YYYY-MM-DD" },
    { syntax: "{{ yesterday_ds_nodash }}", scope: "Yesterday, compact.", valueType: "YYYYMMDD" },
    { syntax: "{{ tomorrow_ds }}", scope: "Logical date plus 1 day.", valueType: "YYYY-MM-DD" },
    { syntax: "{{ tomorrow_ds_nodash }}", scope: "Tomorrow, compact.", valueType: "YYYYMMDD" },
    { syntax: "{{ ts }}", scope: "Logical timestamp in task timezone.", valueType: "ISO-8601 (e.g. 2026-12-22T09:00:00+08:00)" },
    { syntax: "{{ ts_nodash }}", scope: "Logical timestamp, compact.", valueType: "YYYYMMDDTHHMMSS" },
    { syntax: "{{ run.id }}", scope: "Current run ID (same across re-runs).", valueType: "ID string" },
    { syntax: "{{ run.dag_id }}", scope: "Current task ID.", valueType: "ID string" },
    { syntax: "{{ run.dag_name }}", scope: "Task name (no \\, ;, or NUL in SQL).", valueType: "Text" },
    {
      syntax: "{{ run.trigger_type }}",
      scope: "How the run started.",
      valueType: '"scheduled", "manual", "debug", or "dry_run"',
    },
    { syntax: "{{ run.logical_date }}", scope: "Alias of {{ ts }}.", valueType: "ISO-8601" },
    { syntax: "{{ run.timezone }}", scope: "IANA timezone for date macros.", valueType: 'e.g. "Asia/Macau"' },
  ],
  availability: [
    { scope: "Bash / SSH", fields: "command" },
    { scope: "Python / Python Branch", fields: "code, script, args[]" },
    { scope: "Python Sensor", fields: "code" },
    { scope: "SQL Execute / Check / Branch / Sensor", fields: "sql" },
    { scope: "SQL Export", fields: "sql, filename, filename_prefix, sheets[].name, sheets[].sql" },
    { scope: "File Import", fields: "source_path" },
    { scope: "File Compress", fields: "source_paths, output_path" },
    { scope: "HTTP / HTTP Sensor", fields: "path, headers[], body, body_file (HTTP), expected_value (Sensor)" },
    { scope: "SFTP / SFTP Sensor", fields: "local_path, remote_path, match_pattern (Sensor)" },
    { scope: "External Task Sensor", fields: "external_run_id" },
    { scope: "Short Circuit", fields: "template, value, sql" },
    { scope: "Trigger Task", fields: "inputs (all string values, including nested)" },
    { scope: "Wait", fields: "target_time, timezone" },
    { scope: "Send Email", fields: "to, cc, bcc, subject, body_html, attachments" },
    { scope: "Custom plugins", fields: "Fields marked templateable in plugin manifest" },
    { scope: "Not templated", fields: "Start, Branch, Empty" },
  ],
  topics: [
    {
      title: "Key rules for inputs, variables & XCom",
      body: "Always use singular {{ input.<name> }} — {{ inputs.name }} stays literal text without an error. Names match [A-Za-z_][A-Za-z0-9_]*.",
      bullets: [
        "Precedence for {{ var.<name> }}: Start node Task Variables → team Variable → Global Variable.",
        "Missing input, variable, or XCom key fails the step immediately. Reading a non-parent XCom fails too.",
        "In Python, read taskops.variable(\"KEY\", default=\"...\"), taskops.get_xcom(), or os.environ[\"TASKOPS_XCOM_JSON\"].",
        "Secrets under 4 characters are only masked when they occupy an entire trimmed log line.",
      ],
      example: {
        title: "Use all three in one command",
        language: "bash",
        code: 'echo "region={{ input.region }} env={{ var.env }} rows={{ xcom.load.rows }}"',
      },
    },
    {
      title: "Date & run macros stay fixed on re-runs",
      body: "Macros anchor to the scheduled time (or creation time for manual/debug runs) in the task's schedule timezone (default Asia/Macau). Re-running a past run keeps its original date.",
      bullets: [
        "Read-only values only — Jinja2 expressions and filters (like | add_days(1)) are not supported.",
        "Unknown macro names fail cleanly. Values containing \\, ;, or NUL are blocked inside SQL fields.",
        "Python and plugins also receive all macros in TASKOPS_CONTEXT_JSON and taskops.get_context().",
      ],
      example: {
        title: "Read date macros in SQL and Python",
        language: "sql",
        code: "SELECT *\nFROM events\nWHERE event_date = '{{ ds }}'",
      },
    },
  ],
};

const TRIGGER_RULE_ROWS: readonly TriggerRuleGuideRow[] = [
  {
    rule: "all_success",
    label: "All upstream succeeded (default)",
    behavior: triggerRuleDescription("all_success"),
    whenToUse: "Normal sequential steps where every parent must succeed.",
    whenItRuns: "Every direct upstream succeeded.",
    whenItSkips: "A failed or cancelled upstream cancels it; a skipped upstream skips it.",
  },
  {
    rule: "none_failed_min_one_success",
    label: "None failed, at least one succeeded (branch join)",
    behavior: triggerRuleDescription("none_failed_min_one_success"),
    whenToUse: "Join nodes after a Branch, Short Circuit, or Soft fail sensor.",
    whenItRuns: "Zero direct upstreams failed and at least one succeeded.",
    whenItSkips: "Any direct upstream failed or was cancelled, or every direct upstream was skipped.",
  },
  {
    rule: "all_done",
    label: "All upstream finished",
    behavior: triggerRuleDescription("all_done"),
    whenToUse: "Cleanup steps or failure-alert emails that must always run.",
    whenItRuns: "Every direct upstream has finished (success, failed, cancelled, or skipped).",
    whenItSkips: "Never skipped for upstream failures; waits for all direct parents.",
  },
];

export const TRIGGER_RULES_GUIDE: TriggerRulesGuideSection = {
  id: "trigger-rules",
  anchor: "trigger-rules",
  title: "Trigger rules",
  summary:
    "Choose when a node runs, joins skipped branches, or fires cleanup after its direct parents finish.",
  rules: TRIGGER_RULES.map((rule) => {
    const row = TRIGGER_RULE_ROWS.find((item) => item.rule === rule);
    if (!row) throw new Error(`missing trigger rule guide row: ${rule}`);
    return row;
  }),
  topics: [
    {
      title: "Branch joins & Soft fail on timeout",
      body: "Use none_failed_min_one_success on the join node after Branch, SQL Branch, Python Branch, or a sensor with Soft fail on timeout (soft_fail). A timed-out soft-fail sensor becomes skipped so the run still succeeds if another path finished.",
      bullets: [
        "If any node fails, the overall run is marked failed — even when an all_done cleanup node succeeds.",
        "Nodes with no upstream always run.",
      ],
      example: {
        title: "Join a fast path with a soft-fail sensor",
        language: "json",
        code: '{\n  "id": "join",\n  "operator": "empty",\n  "trigger_rule": "none_failed_min_one_success"\n}',
      },
    },
  ],
};

export const GLOBAL_GUIDE_SECTIONS = [
  { id: "advanced", anchor: ADVANCED_SETTINGS_GUIDE.anchor, title: ADVANCED_SETTINGS_GUIDE.title, summary: ADVANCED_SETTINGS_GUIDE.summary },
  { id: "placeholders", anchor: PLACEHOLDERS_GUIDE.anchor, title: PLACEHOLDERS_GUIDE.title, summary: PLACEHOLDERS_GUIDE.summary },
  { id: "trigger-rules", anchor: TRIGGER_RULES_GUIDE.anchor, title: TRIGGER_RULES_GUIDE.title, summary: TRIGGER_RULES_GUIDE.summary },
] as const;

export function globalGuideSection(id: GuideSectionId) {
  switch (id) {
    case "advanced":
      return ADVANCED_SETTINGS_GUIDE;
    case "placeholders":
      return PLACEHOLDERS_GUIDE;
    case "trigger-rules":
      return TRIGGER_RULES_GUIDE;
  }
}

/* ------------------------------------------------------------------ */
/* Built-in operators (23 operators + start)                           */
/* ------------------------------------------------------------------ */

export const OPERATOR_GUIDE: Record<NodeOperator, OperatorGuideEntry> = {
  start: {
    id: "start",
    label: operatorLabel("start"),
    category: "control",
    builtin: true,
    kind: "control",
    summary: "Defines your task's Run Inputs and Task Variables and kicks off every run from the canvas.",
    params: [],
    templateFields: [],
    examples: [
      { title: "Read a Start node input and variable downstream", language: "bash", code: 'echo "region={{ input.region }} env={{ var.env }}"' },
    ],
    rules: [
      {
        title: "Configured directly on the Start node",
        body: "Select the Start node on the canvas to edit Run Inputs (string, select, number, boolean, file, string[], number[]) and Task Variables.",
        bullets: [
          "Reference inputs with {{ input.<name> }} (singular) and task variables with {{ var.<name> }}.",
          "Task Variables override team and Global Variables with the same name.",
          "Start cannot be deleted and has no Timeout, Retries, or XCom settings.",
        ],
      },
    ],
    advancedNotes: [
      "Start runs inline with no Timeout, Retries, Environment, or Share output (XCom) switch.",
      "Edit Run Inputs and Task Variables in the Start node's Config tab.",
    ],
    xcom: { supported: false, note: "Start does not publish XCom output.", keys: [] },
  },

  empty: {
    id: "empty",
    label: operatorLabel("empty"),
    category: "control",
    builtin: true,
    kind: "control",
    summary: "No-op placeholder that succeeds immediately — ideal for joining branches or anchoring a graph.",
    params: [],
    templateFields: [],
    examples: [
      {
        title: "Join two branches",
        language: "json",
        code: '{\n  "id": "join",\n  "operator": "empty",\n  "trigger_rule": "none_failed_min_one_success"\n}',
      },
    ],
    rules: [{ title: "Joining branches", body: "Set Trigger rule to none_failed_min_one_success when connecting multiple branch paths to an Empty node.", bullets: ["Runs inline with no Timeout, Retries, Environment, or XCom output."] }],
    advancedNotes: ["Empty runs inline with no Timeout, Retries, Environment, or Share output (XCom) switch."],
    xcom: { supported: false, note: "Empty does not publish XCom output.", keys: [] },
  },

  branch: {
    id: "branch",
    label: operatorLabel("branch"),
    category: "control",
    builtin: true,
    kind: "branch",
    summary: "Compares one upstream XCom value against a target and routes to the true or false branch.",
    params: [
      param("left_node", "Left node", "string", "Direct upstream node ID that published the XCom value.", true),
      param("left_field", "Left field", "string", "XCom key name to read from that upstream node.", true),
      param("op", "Operator", "select", "Comparison operator: ==, !=, >, >=, <, or <=.", true),
      param("right_kind", "Right kind", "select", "Type to compare as: number, string, or bool.", true),
      param("right", "Right", "string", "Target value to compare against (parsed using Right kind).", true),
    ],
    templateFields: [],
    examples: [
      {
        title: "Route when row count is above zero",
        language: "json",
        code: '{\n  "left_node": "load",\n  "left_field": "rows",\n  "op": ">",\n  "right_kind": "number",\n  "right": "0"\n}',
      },
    ],
    rules: [
      {
        title: "Edge labels & type safety",
        body: "Connect one outgoing edge labeled true and one labeled false. The unselected path is skipped.",
        bullets: [
          "Enable Share output (XCom) on the left node, or Branch fails with missing XCom.",
          "Type mismatches fail cleanly (e.g. comparing text with > or a non-numeric string as number).",
          "Join reconverging branches downstream with Trigger rule: none_failed_min_one_success.",
        ],
      },
    ],
    advancedNotes: ["Branch runs inline with no Timeout, Retries, Environment, or Share output (XCom) switch."],
    xcom: { supported: false, note: "Branch reads upstream XCom but publishes none.", keys: [] },
  },

  short_circuit: {
    id: "short_circuit",
    label: operatorLabel("short_circuit"),
    category: "control",
    builtin: true,
    kind: "branch",
    summary: "Checks a condition and cleanly skips every downstream node when the check evaluates to false.",
    params: [
      param("mode", "Mode", "select", "Condition source: xcom (upstream key), template (expression), or sql (read-only query).", true),
      param("upstream_node_id", "Upstream node", "string", "xcom mode: direct upstream node ID that published the key."),
      param("key", "XCom key", "string", "xcom mode: key name to inspect (enable Share output on that upstream node)."),
      param("comparator", "Comparator", "select", "Shared: truthy, equals, not_equals. xcom mode only: gt, gte, lt, lte, contains. template mode only: non_empty."),
      param("template", "Value template", "string", "template mode: placeholder expression to evaluate (e.g. {{ input.env }})."),
      param("value", "Compare value", "string", "Target value used by equals, not_equals, gt, gte, lt, lte, and contains."),
      param("data_source", "Data source", "connection", "sql mode: saved Data Source connection (respects Team Scope)."),
      param("sql", "SQL", "text", "sql mode: single read-only query; writes and SELECT INTO are blocked."),
      param("check_mode", "Check mode", "select", "sql mode: truthy (row 1, col 1 is truthy) or row_exists (at least one row)."),
    ],
    templateFields: ["template", "value", "sql"],
    examples: [
      {
        title: "Skip downstream when rows == 0 (xcom mode)",
        language: "json",
        code: '{\n  "mode": "xcom",\n  "upstream_node_id": "load",\n  "key": "rows",\n  "comparator": "gt",\n  "value": "0"\n}',
      },
      {
        title: "Run only when pending orders exist (sql mode)",
        language: "sql",
        code: "SELECT COUNT(*) > 0\nFROM orders\nWHERE status = 'pending'",
      },
    ],
    rules: [
      {
        title: "Graceful skip vs failure",
        body: "When false, Short Circuit succeeds and cancels all downstream nodes without raising a failure alert.",
        bullets: [
          "xcom and template modes run inline with no Timeout or Retries; sql mode supports both.",
          "No arbitrary Python code is allowed — use Python Branch for custom logic.",
          "With Trigger rule all_done on a tail node, that tail still runs even when skipped.",
          "Team Scope conflicts return 409 when using a disallowed Data Source.",
        ],
      },
    ],
    advancedNotes: [
      "xcom and template modes run inline; only sql mode exposes Timeout and Retries.",
      "Publishes proceed (true/false) when Share output (XCom) is on.",
    ],
    xcom: {
      supported: true,
      note: "Publishes proceed when Share output (XCom) is on.",
      keys: ["proceed"],
      outputs: [out("proceed", "true continues, false skips downstream")],
    },
  },

  trigger_task: {
    id: "trigger_task",
    label: operatorLabel("trigger_task"),
    category: "control",
    builtin: true,
    kind: "standard",
    summary: "Triggers another task's active published version and optionally waits until that child run finishes.",
    params: [
      param("target_dag_id", "Target task", "string", "Task to trigger (must have an active published version; cannot be this task itself).", true),
      param("inputs", "Inputs JSON", "text", "JSON object of Run Inputs passed to the child task; string values expand templates."),
      param("wait_for_completion", "Wait for completion", "boolean", "On (default): wait for the child run to finish. Off: queue and succeed immediately."),
      param("poke_interval_seconds", "Poke interval (s)", "number", "Seconds between status checks while waiting (5–3,600, default 15)."),
      param("on_conflict", "On conflict", "select", "If the target is already running: fail (default) or wait until it clears."),
      param("propagate_failure", "Propagate failure", "boolean", "When waiting, fail this step if the child run ends failed or cancelled (default on)."),
    ],
    templateFields: ["inputs (every string value, nested included)"],
    examples: [
      {
        title: "Trigger a downstream ETL and wait",
        language: "json",
        code: '{\n  "target_dag_id": "42",\n  "inputs": { "date": "{{ ds }}", "region": "{{ input.region }}" },\n  "wait_for_completion": true,\n  "poke_interval_seconds": 15,\n  "on_conflict": "wait",\n  "propagate_failure": true\n}',
      },
    ],
    rules: [
      {
        title: "Permissions, depth limit & lifecycle",
        body: "Requires trigger permission on the target task. Child runs stay independent from the parent.",
        bullets: [
          "Max nested trigger depth is 5 hops; deeper chains fail with trigger depth exceeded.",
          "Cancelling the parent run does not cancel an already-queued child run.",
          "Test this node previews the target task name and inputs without starting a real child run.",
          "Waiting releases the worker slot between checks; Timeout bounds the entire wait.",
        ],
      },
    ],
    advancedNotes: [
      "Timeout bounds the entire wait across status checks (and retry checks keep the same child run without duplicating it).",
      "Publishes child_run_id, target_dag_id, and child_status when Share output (XCom) is on.",
    ],
    xcom: {
      supported: true,
      note: "Published on success when Share output (XCom) is on.",
      keys: ["child_run_id", "target_dag_id", "child_status"],
      outputs: [
        out("child_run_id", "ID of the triggered child run"),
        out("target_dag_id", "ID of the triggered task"),
        out("child_status", "Final or queued child status"),
      ],
    },
  },

  bash: {
    id: "bash",
    label: operatorLabel("bash"),
    category: "script",
    builtin: true,
    kind: "standard",
    summary: "Runs a shell command on the worker with access to the shared run folder and XCom output.",
    params: [
      param("command", "Command", "text", "Shell command or script to execute; supports {{ ... }} placeholders.", true),
    ],
    templateFields: ["command"],
    examples: [
      { title: "Process a file and publish XCom", language: "bash", code: 'rows=$(wc -l < "$TASKOPS_RUN_DIR/export.csv")\necho "XCOM {\\"rows\\": $rows}"' },
    ],
    rules: [
      {
        title: "Output, files & environment",
        body: "Write shared artifacts to $TASKOPS_RUN_DIR so downstream nodes and the /runs/:id Artifacts tab can access them.",
        bullets: [
          'Any stdout line starting with "XCOM " followed by a JSON object is saved (echo or printf both work).',
          "Non-zero exit codes fail the step and are eligible for Retries.",
          "Host secrets are excluded; add custom KEY=value pairs under Environment in Advanced.",
          "Keep working directory reuses one persistent folder per node across runs.",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, Environment, Keep working directory, and Share output (XCom).",
      "Print XCOM {json} lines to stdout (echo or printf) to pass values downstream.",
    ],
    xcom: {
      supported: true,
      note: 'Parses any stdout line starting with "XCOM " + JSON object when Share output (XCom) is on.',
      keys: ['any key printed as XCOM {...}'],
      outputs: [out("<your_key>", 'Any JSON key from XCOM {"key": ...}')],
    },
  },

  python: {
    id: "python",
    label: operatorLabel("python"),
    category: "script",
    builtin: true,
    kind: "standard",
    summary: "Runs inline Python code or a mounted script file with the taskops SDK for XCom, variables, and context.",
    params: [
      param("mode", "Mode", "select", "inline (paste code below, default) or file (pick a mounted script)."),
      param("code", "Code", "text", "inline mode: Python script source code."),
      param("script", "Script", "string", "file mode: script path selected from the configured scripts folder."),
      param("args", "Arguments", "string[]", "file mode: command-line arguments passed to the script (each supports templates)."),
      param("keep_working_directory", "Keep working directory", "boolean", "Reuse this node's folder across runs instead of deleting a temp folder each time."),
    ],
    templateFields: ["code", "script", "args[]"],
    examples: [
      {
        title: "Read context, variable, and push XCom",
        language: "python",
        code: 'import taskops\nctx = taskops.get_context()\nroot = taskops.variable("REPORT_ROOT", default=ctx["run_dir"])\ntaskops.push_xcom(date=ctx["ds"], root=root)',
      },
      {
        title: "Skip the node without failing the run",
        language: "python",
        code: 'from taskops import TaskSkipException\n\nif no_new_files():\n    raise TaskSkipException("no data")',
      },
    ],
    rules: [
      {
        title: "Built-in taskops SDK & environment",
        body: "Use taskops.get_context(), taskops.get_xcom(), taskops.push_xcom(), and taskops.variable() inside inline or file scripts.",
        bullets: [
          "Raise TaskSkipException(\"reason\") to skip this node with no retry; trigger rules decide downstream.",
          "TASKOPS_CONTEXT_JSON is always injected after node env and cannot be overridden.",
          "Node env can override TASKOPS_XCOM_JSON and TASKOPS_DOWNSTREAM_IDS.",
          "TASKOPS_RUN_DIR (also ctx['run_dir']) points to the shared run folder shown in Artifacts.",
          "Context includes ds, ds_nodash, yesterday_ds, tomorrow_ds, ts, logical_date, and timezone.",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, Environment, Keep working directory, and Share output (XCom).",
      "TASKOPS_CONTEXT_JSON cannot be overridden by node env; TASKOPS_XCOM_JSON and TASKOPS_DOWNSTREAM_IDS can.",
    ],
    xcom: {
      supported: true,
      note: 'Use taskops.push_xcom(...) or print "XCOM {json}" with Share output (XCom) on.',
      keys: ['any key printed as XCOM {...}'],
      outputs: [out("<your_key>", "Any key from push_xcom or XCOM line")],
    },
  },

  python_branch: {
    id: "python_branch",
    label: operatorLabel("python_branch"),
    category: "script",
    builtin: true,
    kind: "branch",
    summary: "Runs Python logic to pick one or more direct downstream nodes to run while skipping the rest.",
    params: [
      param("mode", "Mode", "select", "inline (default) or file (mounted Python script)."),
      param("code", "Code", "text", "inline mode: Python code that prints a BRANCH line."),
      param("script", "Script", "string", "file mode: script path selected from the configured scripts folder."),
      param("args", "Arguments", "string[]", "file mode: command-line arguments passed to the script."),
      param("keep_working_directory", "Keep working directory", "boolean", "Reuse this node's folder across runs instead of deleting a temp folder each time."),
    ],
    templateFields: ["code", "script", "args[]"],
    examples: [
      {
        title: "Choose a branch from upstream XCom",
        language: "python",
        code: 'import json, os\nrows = json.loads(os.environ["TASKOPS_XCOM_JSON"])["load"]["rows"]\nprint("BRANCH load_big" if rows > 1000 else "BRANCH load_small")',
      },
      {
        title: "Skip the whole branch step",
        language: "python",
        code: 'from taskops import TaskSkipException\n\nif no_new_files():\n    raise TaskSkipException("no new files")\nprint("BRANCH load_small")',
      },
    ],
    rules: [
      {
        title: "BRANCH line & downstream rules",
        body: 'Print "BRANCH <node_id>" (or a comma-separated list / JSON array) matching direct downstream node IDs.',
        bullets: [
          "TASKOPS_DOWNSTREAM_IDS lists valid direct children; unknown or non-direct IDs fail the step.",
          "TASKOPS_CONTEXT_JSON is always injected after node env and cannot be overridden.",
          "Unselected direct children are skipped; join them with Trigger rule none_failed_min_one_success.",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, Environment, Keep working directory, and Share output (XCom).",
      "Can publish XCOM lines alongside the BRANCH line.",
    ],
    xcom: {
      supported: true,
      note: 'Publishes XCOM lines or taskops.push_xcom(...) alongside the BRANCH selection.',
      keys: ['any key printed as XCOM {...}'],
      outputs: [out("<your_key>", "Any key from push_xcom or XCOM line")],
    },
  },

  sql_execute: {
    id: "sql_execute",
    label: operatorLabel("sql_execute"),
    category: "sql",
    builtin: true,
    kind: "standard",
    summary: "Runs SQL statements against a saved Data Source and optionally publishes the first row or scalar value.",
    params: [
      param("data_source", "Data source", "connection", "Saved database connection to execute against.", true),
      param("sql", "SQL", "text", "SQL query or DML statement; supports {{ ... }} placeholders.", true),
      param("fetch_mode", "Publish result", "select", "none (Do not publish, default), scalar (row 1 col 1; last result set in multi-statement mode), or first_row (row 1 as JSON object; last result set in multi-statement mode). Automatically toggles Share output (XCom) when switching between Do not publish and Scalar/First row."),
      param("transaction_mode", "Transaction mode", "select", "Single control in Design: Single statement (commit on success, default), Multiple statements (one transaction), or No transaction / DDL (autocommit)."),
      param("allow_multi_statement", "Multiple statements", "boolean", "Set automatically by Transaction mode = Multiple statements (one transaction). Mutually exclusive with autocommit."),
      param("autocommit", "Autocommit", "boolean", "Set automatically by Transaction mode = No transaction / DDL (autocommit), e.g. VACUUM or CREATE INDEX CONCURRENTLY."),
    ],
    templateFields: ["sql"],
    examples: [
      {
        title: "Fetch a single count to pass downstream",
        language: "sql",
        code: "SELECT COUNT(*)\nFROM orders\nWHERE order_date = '{{ ds }}'",
      },
    ],
    rules: [
      {
        title: "Transaction mode & empty results",
        body: "Single statement runs inside a transaction and commits automatically when the node succeeds (rolling back on error).",
        bullets: [
          "Multiple statements (allow_multi_statement) and No transaction / DDL (autocommit) are mutually exclusive — pick one Transaction mode option.",
          "Use No transaction / DDL (autocommit) only for commands such as VACUUM or CREATE INDEX CONCURRENTLY.",
          "With scalar or first_row fetch mode, an empty result logs a warning and publishes no XCom keys.",
          "Use {{ input.<name> }} for safe SQL quoting; {{ var.* }} and {{ xcom.* }} insert literal text.",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, and Share output (XCom).",
      "Fetch mode scalar publishes key scalar; first_row publishes key first_row (JSON object text).",
      "Oracle 11g / <12.1 requires Thick mode: mount Instant Client and set ORACLE_CLIENT_LIB_DIR on both api and worker.",
    ],
    xcom: {
      supported: true,
      note: "Published only when Fetch mode is scalar or first_row and Share output (XCom) is on.",
      keys: ["scalar", "first_row"],
      outputs: [
        out("scalar", "Single value from row 1, col 1 (last result set in multi-statement mode)"),
        out("first_row", "First row as JSON object text (last result set in multi-statement mode)"),
      ],
    },
  },

  sql_check: {
    id: "sql_check",
    label: operatorLabel("sql_check"),
    category: "sql",
    builtin: true,
    kind: "standard",
    summary: "Runs a read-only SQL quality check and fails the step unless the result passes.",
    params: [
      param("data_source", "Data source", "connection", "Saved database connection to query.", true),
      param("sql", "SQL", "text", "Single read-only SELECT query to validate data.", true),
      param("check_mode", "Check mode", "select", "truthy (default: row 1 col 1 must be truthy) or row_exists (at least one row)."),
    ],
    templateFields: ["sql"],
    examples: [
      {
        title: "Ensure today's batch has rows",
        language: "sql",
        code: "SELECT COUNT(*) > 0\nFROM orders\nWHERE order_date = '{{ ds }}'",
      },
    ],
    rules: [
      {
        title: "Read-only & failure behavior",
        body: "Write statements (INSERT, UPDATE, DELETE, DDL, SELECT INTO) and multiple statements are blocked.",
        bullets: [
          "Empty results fail both truthy and row_exists checks.",
          "Failed checks are not retried (only connection errors retry).",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries (for connection errors only), and Share output (XCom).",
      "Publishes passed, check_mode, and first_row on success.",
    ],
    xcom: {
      supported: true,
      note: "Published on success when Share output (XCom) is on.",
      keys: ["passed", "check_mode", "first_row"],
      outputs: [
        out("passed", "Always true on success"),
        out("check_mode", "truthy or row_exists"),
        out("first_row", "First row as JSON object text"),
      ],
    },
  },

  sql_branch: {
    id: "sql_branch",
    label: operatorLabel("sql_branch"),
    category: "sql",
    builtin: true,
    kind: "branch",
    summary: "Runs a read-only SQL query and chooses the next downstream node(s) from the result.",
    params: [
      param("data_source", "Data source", "connection", "Saved database connection to query.", true),
      param("sql", "SQL", "text", "Single read-only query returning a boolean or downstream node ID(s).", true),
      param("mode", "Mode", "select", "boolean (routes true and false edges) or node_id (routes matching direct child IDs)."),
    ],
    templateFields: ["sql"],
    examples: [
      {
        title: "Route true/false based on row count",
        language: "sql",
        code: "SELECT COUNT(*) > 0\nFROM staging_events\nWHERE day = '{{ ds }}'",
      },
    ],
    rules: [
      {
        title: "Routing rules",
        body: "Read-only single statement only; writes and multi-statement SQL are rejected.",
        bullets: [
          "boolean mode requires outgoing edges labeled true and false.",
          "node_id mode matches direct child IDs; unknown IDs fail the step.",
          "Join reconverging paths downstream with Trigger rule none_failed_min_one_success.",
        ],
      },
    ],
    advancedNotes: ["Supports Timeout and Retries (transient DB errors only). No Share output (XCom) switch."],
    xcom: { supported: false, note: "SQL Branch routes edges and publishes no XCom.", keys: [] },
  },

  sql_export: {
    id: "sql_export",
    label: operatorLabel("sql_export"),
    category: "sql",
    builtin: true,
    kind: "standard",
    summary: "Exports SQL query results to a CSV or multi-sheet XLSX file in the shared run folder.",
    params: [
      param("data_source", "Data source", "connection", "Saved database connection to export from.", true),
      param("format", "Format", "select", "csv (default) or xlsx (supports multiple sheets)."),
      param("sql", "SQL", "text", "Read-only query to export (used for CSV or single-sheet XLSX)."),
      param("encoding", "Encoding", "select", "CSV character encoding: utf-8-sig (Excel-friendly default) or utf-8."),
      param("filename", "Filename", "string", "Optional exact filename (max 120 chars; no slashes or '..'). Extension .csv/.xlsx is appended if omitted. Empty defaults to export.csv/xlsx. Legacy filename_prefix is still accepted without appending an attempt ID."),
      param("allow_download", "Allow download", "boolean", "When off, downstream nodes can still read this file, but it is hidden from Run Artifacts and downloads."),
      param("sheets", "Sheets", "array", "XLSX only: list of { name, sql } tabs (name 1–31 chars, unique)."),
    ],
    templateFields: ["sql", "filename", "filename_prefix", "sheets[].name", "sheets[].sql"],
    examples: [
      {
        title: "Daily CSV report ready for email or SFTP",
        language: "json",
        code: '{\n  "data_source": "warehouse",\n  "format": "csv",\n  "filename": "orders_{{ ds_nodash }}.csv",\n  "sql":\n    "SELECT * FROM orders WHERE ds = \'{{ ds }}\'"\n}',
      },
    ],
    rules: [
      {
        title: "Using the exported file downstream",
        body: "Turn on Share output (XCom) and pass {{ xcom.<node>.output_path }} to SFTP, HTTP body_file, File Import, or Send Email attachments.",
        bullets: [
          "Files are saved inside the run folder and downloadable from the /runs/:id Artifacts tab.",
          "If multiple parallel sql_export nodes run in the same run, give each a distinct filename so they do not overwrite export.csv.",
          "If zero rows match, row_count is 0 and no file or output_path is created.",
          "XLSX sheet names: 1–31 chars, cannot start/end with apostrophe or contain : \\ / ? * [ ].",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, and Share output (XCom).",
      "Exports write to the run's shared folder; zero rows publishes row_count 0 without output_path.",
    ],
    xcom: {
      supported: true,
      note: "File metadata published when rows > 0; zero rows emits row_count 0 without output_path.",
      keys: ["row_count", "format", "output_path", "byte_size", "sheets"],
      outputs: [
        out("output_path", "Relative path in run folder"),
        out("row_count", "Total exported rows"),
        out("format", "csv or xlsx"),
        out("byte_size", "Exported file size in bytes"),
        out("sheets", "XLSX sheet stats (JSON text)"),
      ],
    },
  },

  file_import: {
    id: "file_import",
    label: operatorLabel("file_import"),
    category: "sql",
    builtin: true,
    kind: "standard",
    summary: "Loads a CSV or XLSX file from the run folder or a Run Input into an existing database table.",
    params: [
      param("data_source", "Data source", "connection", "Saved database connection containing the target table (respects Team Scope).", true),
      param("source_path", "Source path", "string", "Run-folder path (e.g. {{ xcom.export.output_path }}) or a file Run Input ({{ input.file }}).", true),
      param("file_format", "File format", "select", "auto (detect from extension, default), csv, or xlsx."),
      param("sheet_name", "Sheet name", "string", "XLSX only: sheet tab to import (defaults to first sheet)."),
      param("delimiter", "Delimiter", "string", "CSV column separator (default comma ',')."),
      param("encoding", "Encoding", "string", "CSV text encoding (default utf-8)."),
      param("target_table", "Target table", "string", "Existing table name to insert rows into (not templated).", true),
      param("write_mode", "Write mode", "select", "append (add rows, default) or truncate_insert (clear table first in the same transaction)."),
      param("column_mapping", "Column mapping", "text", "Optional JSON object mapping file headers to database column names."),
      param("batch_size", "Batch size", "number", "Rows per batch INSERT (default 1,000, range 1–10,000)."),
      param("max_rows", "Max rows", "number", "Safety cap on imported rows (default 100,000). Exceeding it rolls back the load."),
    ],
    templateFields: ["source_path"],
    examples: [
      {
        title: "Import an exported CSV into staging",
        language: "json",
        code: '{\n  "data_source": "warehouse",\n  "source_path": "{{ xcom.export.output_path }}",\n  "target_table": "staging_orders",\n  "write_mode": "truncate_insert"\n}',
      },
    ],
    rules: [
      {
        title: "Limits, safety & preview mode",
        body: "All rows load inside one transaction using parameterized inserts — any error rolls back the entire import.",
        bullets: [
          "Max file size is 64 MiB; symlinks and paths outside the run/input folder are blocked.",
          "Target table must already exist (CREATE TABLE and UPSERT are not supported).",
          "Test this node validates and counts rows in a rolled-back preview without committing changes.",
          "Disallowed Team Scope connections return 409.",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, and Share output (XCom). No Environment block.",
      "Publishes rows_imported, target_table, and source_path on success.",
    ],
    xcom: {
      supported: true,
      note: "Published on success when Share output (XCom) is on (preview reports validated row count).",
      keys: ["rows_imported", "target_table", "source_path"],
      outputs: [
        out("rows_imported", "Number of imported rows"),
        out("target_table", "Destination table name"),
        out("source_path", "Resolved input file path"),
      ],
    },
  },

  file_compress: {
    id: "file_compress",
    label: operatorLabel("file_compress"),
    category: "files",
    builtin: true,
    kind: "standard",
    summary: "Creates or extracts ZIP and GZIP archives strictly inside the run's shared file folder.",
    params: [
      param("action", "Action", "select", "compress (pack files, default) or extract (unpack archive)."),
      param("format", "Format", "select", "zip (multi-file archive, default) or gzip (single file)."),
      param("source_paths", "Source paths", "string", "Relative run-folder path(s); ZIP compress accepts comma-separated or glob patterns.", true),
      param("output_path", "Output path", "string", "Relative output archive file (compress) or destination folder/file (extract).", true),
      param("overwrite", "Overwrite", "boolean", "Allow replacing existing output files (default on)."),
      param("allow_download", "Allow download", "boolean", "When off, downstream nodes can still read this file, but it is hidden from Run Artifacts and downloads."),
    ],
    templateFields: ["source_paths", "output_path"],
    examples: [
      {
        title: "Zip an exported CSV for SFTP upload",
        language: "json",
        code: '{\n  "action": "compress",\n  "format": "zip",\n  "source_paths": "{{ xcom.export.output_path }}",\n  "output_path": "archives/orders-{{ ds }}.zip"\n}',
      },
    ],
    rules: [
      {
        title: "Archive safety & limits",
        body: "All paths must stay inside the run's shared folder — absolute paths, '..', and symlinks are blocked.",
        bullets: [
          "Protected against Zip Slip (path escape) and Zip Bomb (oversized expansion).",
          "Default caps: 500 MiB total archive bytes and 1,000 files per archive.",
          "Outputs appear in the /runs/:id Artifacts tab and pair easily with File Import or SFTP.",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, and Share output (XCom). No Environment block.",
      "Publishes output_path, file_count, size_bytes, and files (JSON array text).",
    ],
    xcom: {
      supported: true,
      note: "Published on success when Share output (XCom) is on.",
      keys: ["output_path", "file_count", "size_bytes", "files"],
      outputs: [
        out("output_path", "Archive or output path"),
        out("file_count", "Files packed or extracted"),
        out("size_bytes", "Total size in bytes"),
        out("files", "File list as JSON array text"),
      ],
    },
  },

  http: {
    id: "http",
    label: operatorLabel("http"),
    category: "network",
    builtin: true,
    kind: "standard",
    summary: "Sends an HTTP request using a saved connection and saves the response body to the run folder.",
    params: [
      param("http_connection", "HTTP connection", "connection", "Saved HTTP base URL and auth settings.", true),
      param("method", "Method", "select", "HTTP method: GET (default), POST, PUT, PATCH, or DELETE."),
      param("path", "Path", "string", "Relative endpoint path appended to the connection's base URL."),
      param("headers", "Headers", "array", "Optional list of { name, value } request headers (both support templates)."),
      param("body_source", "Body source", "select", "text (inline Body field, default) or file (read from run folder via Body file)."),
      param("body", "Body", "text", "text mode: inline request payload (e.g. JSON)."),
      param("body_file", "Body file", "string", "file mode: relative path inside the shared run folder to send as the body."),
      param("expected_status", "Expected status", "string", "Accepted HTTP status code(s) or range (default 2xx, i.e. 200–299)."),
      param("allow_download", "Allow download", "boolean", "When off, downstream nodes can still read this file, but it is hidden from Run Artifacts and downloads."),
    ],
    templateFields: ["path", "headers[]", "body", "body_file"],
    examples: [
      {
        title: "POST a JSON payload with template values",
        language: "json",
        code: '{\n  "http_connection": "api_service",\n  "method": "POST",\n  "path": "/v1/reports",\n  "body": "{\\"date\\": \\"{{ ds }}\\", \\"rows\\": {{ xcom.load.rows }}}",\n  "expected_status": "200,201"\n}',
      },
    ],
    rules: [
      {
        title: "Response handling & retries",
        body: "Unexpected status codes fail the step. Response bodies are written to the run folder as an artifact.",
        bullets: [
          "Set Share output (XCom) on to pass output_path, status_code, and headers downstream.",
          "File bodies must stay inside the shared run folder (no '..', backslashes, or absolute paths).",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, and Share output (XCom).",
      "Response body is saved to the run folder and referenced via output_path.",
    ],
    xcom: {
      supported: true,
      note: "Published when the status matches Expected status and Share output (XCom) is on.",
      keys: ["output_path", "status_code", "headers"],
      outputs: [
        out("output_path", "Saved response body file path"),
        out("status_code", "HTTP response status code"),
        out("headers", "Response headers (JSON text)"),
      ],
    },
  },

  sftp: {
    id: "sftp",
    label: operatorLabel("sftp"),
    category: "network",
    builtin: true,
    kind: "standard",
    summary: "Uploads or downloads a file between the shared run folder and a remote SSH host over SFTP.",
    params: [
      param("host", "Host", "connection", "Saved SSH host connection.", true),
      param("direction", "Direction", "select", "put (upload from run folder, default) or get (download into run folder)."),
      param("local_path", "Local path", "string", "Relative file path inside the shared run folder (supports {{ xcom.* }}).", true),
      param("remote_path", "Remote path", "string", "Destination (put) or source (get) path on the remote host.", true),
      param("allow_download", "Allow download", "boolean", "Download (get) only: when off, downstream nodes can still read this file, but it is hidden from Run Artifacts and downloads."),
    ],
    templateFields: ["local_path", "remote_path"],
    examples: [
      {
        title: "Upload an exported CSV to a partner host",
        language: "json",
        code: '{\n  "host": "partner_sftp",\n  "direction": "put",\n  "local_path": "{{ xcom.export.output_path }}",\n  "remote_path": "/incoming/orders-{{ ds }}.csv"\n}',
      },
    ],
    rules: [
      {
        title: "Run-folder boundary",
        body: "Local path must stay inside the shared run folder (no absolute paths, '..', or backslashes).",
        bullets: [
          "Downloaded files appear in the /runs/:id Artifacts tab automatically.",
          "Pair put directly with SQL Export or File Compress via {{ xcom.<node>.output_path }}.",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, and Share output (XCom).",
      "Publishes local_path, remote_path, byte_size, and direction on success.",
    ],
    xcom: {
      supported: true,
      note: "Published after a successful upload or download when Share output (XCom) is on.",
      keys: ["local_path", "remote_path", "byte_size", "direction"],
      outputs: [
        out("local_path", "Local run-folder path"),
        out("remote_path", "Remote server file path"),
        out("byte_size", "Transferred bytes"),
        out("direction", "put or get"),
      ],
    },
  },

  ssh: {
    id: "ssh",
    label: operatorLabel("ssh"),
    category: "network",
    builtin: true,
    kind: "standard",
    summary: "Runs a shell command on a remote server over SSH using a saved host connection.",
    params: [
      param("host", "Host", "connection", "Saved SSH host connection.", true),
      param("command", "Command", "text", "Remote shell command to execute; supports {{ ... }} placeholders.", true),
    ],
    templateFields: ["command"],
    examples: [
      { title: "Count incoming files on a remote host", language: "bash", code: 'count=$(ls -1 /data/in/*.csv | wc -l)\necho "XCOM {\\"files\\": $count}"' },
    ],
    rules: [
      {
        title: "XCom & exit codes",
        body: 'Any remote stdout line starting with "XCOM " followed by a JSON object is saved when Share output (XCom) is on.',
        bullets: [
          "Both echo and printf work; non-zero exit codes fail and may retry.",
          "Host credentials are injected securely from the saved Host connection.",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries, and Share output (XCom). No local Environment block.",
      "Print XCOM {json} lines to remote stdout (echo or printf) to share values downstream.",
    ],
    xcom: {
      supported: true,
      note: 'Parses any remote stdout line starting with "XCOM " + JSON object when Share output (XCom) is on.',
      keys: ['any key printed as XCOM {...}'],
      outputs: [out("<your_key>", 'Any JSON key from XCOM {"key": ...}')],
    },
  },

  timedelta: {
    id: "timedelta",
    label: operatorLabel("timedelta"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary: "Pauses execution for a fixed duration, relative to the run's schedule time, or until a clock time.",
    params: [
      param("mode", "Mode", "select", "duration (default), relative_schedule (offset from schedule), or target_time (clock time)."),
      param("seconds", "Seconds", "number", "duration mode: seconds to wait from start (0–31,536,000, i.e. up to 1 year)."),
      param("offset_seconds", "Offset seconds", "number", "relative_schedule mode: seconds before (negative) or after (positive) the scheduled time."),
      param("target_time", "Target time", "string", "target_time mode: ISO timestamp or HH:MM time to wait until."),
      param("timezone", "Timezone", "string", "IANA timezone for target_time (defaults to UTC, e.g. Asia/Macau)."),
      param("soft_fail", "Soft fail on timeout", "boolean", "On timeout, mark skipped instead of failing the run."),
    ],
    templateFields: ["target_time", "timezone"],
    examples: [
      {
        title: "Wait until 09:00 Macao time",
        language: "json",
        code: '{\n  "mode": "target_time",\n  "target_time": "09:00",\n  "timezone": "Asia/Macau",\n  "timeout_seconds": 3600,\n  "soft_fail": true\n}',
      },
    ],
    rules: [
      {
        title: "Rescheduling & Test this node",
        body: "Releases its worker slot while waiting so other steps keep running.",
        bullets: [
          "Timezone defaults to UTC when left blank.",
          "Timeout bounds the total wait; Soft fail on timeout turns timeout into skipped.",
          "Test this node previews the resolved wake time without actually waiting.",
        ],
      },
    ],
    advancedNotes: [
      "Timeout bounds the total wait time; Soft fail on timeout marks the step skipped instead of failed.",
      "Wait shows the Share output (XCom) switch but publishes no keys of its own.",
    ],
    xcom: { supported: true, note: "Wait publishes no XCom keys of its own.", keys: [] },
  },

  http_sensor: {
    id: "http_sensor",
    label: operatorLabel("http_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary: "Polls an HTTP endpoint without blocking a worker until the status, JSON field, or regex matches.",
    params: [
      param("http_connection", "HTTP connection", "connection", "Saved HTTP base URL and auth settings.", true),
      param("method", "Method", "select", "GET (default), HEAD, or POST."),
      param("path", "Path", "string", "Endpoint path appended to the connection's base URL."),
      param("headers", "Headers", "array", "Optional list of { name, value } request headers."),
      param("body", "Body", "text", "Optional request body (typically for POST checks)."),
      param("expected_status", "Expected status", "string", "HTTP status code(s) required before checking the body (default 200)."),
      param("response_check_mode", "Response check mode", "select", "status_only (default), json_path_equals (match a JSON key), or regex (match body text)."),
      param("json_path", "JSON path", "string", "json_path_equals mode: dotted path to check (e.g. data.status)."),
      param("expected_value", "Expected value", "text", "json_path_equals mode: value the JSON field must equal."),
      param("pattern", "Pattern", "text", "regex mode: linear-time RE2 pattern (max 512 chars) matched against first 64 KiB."),
      param("poke_interval_seconds", "Poke interval (s)", "number", "Seconds between polls (integer 5–3,600, default 30)."),
      param("request_timeout_seconds", "Request timeout (s)", "number", "Per-request HTTP timeout in seconds (default 15)."),
    ],
    templateFields: ["path", "headers[]", "body", "expected_value"],
    examples: [
      {
        title: "Wait for an API job status to equal ready",
        language: "json",
        code: '{\n  "http_connection": "job_api",\n  "path": "/jobs/{{ xcom.start_job.id }}",\n  "response_check_mode": "json_path_equals",\n  "json_path": "status",\n  "expected_value": "ready",\n  "poke_interval_seconds": 30,\n  "timeout_seconds": 1800\n}',
      },
    ],
    rules: [
      {
        title: "Security, regex & timeout limits",
        body: "Redirects are never followed, and private, loopback, link-local, and reserved IPs are blocked by default (override with HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS or HTTP_OPERATOR_ALLOWED_HOSTS).",
        bullets: [
          "Responses are capped at 64 KiB; body XCom is capped at 4,096 chars.",
          "Regex uses linear-time RE2 (max 512 chars) — no lookahead, lookbehind, or backreferences.",
          "No Soft fail on timeout (soft_fail) option — exceeding Timeout fails the step. Test this node runs one check.",
        ],
      },
    ],
    advancedNotes: [
      "Timeout bounds the total wait across all polls; Soft fail on timeout is not supported on HTTP Sensor.",
      "Publishes status_code, body (up to 4,096 chars), and matched when Share output (XCom) is on.",
    ],
    xcom: {
      supported: true,
      note: "Published when the check matches and Share output (XCom) is on.",
      keys: ["status_code", "body", "matched"],
      outputs: [
        out("status_code", "Matched HTTP status code"),
        out("body", "Response text (max 4,096 chars)"),
        out("matched", "Always true on success"),
      ],
    },
  },

  sftp_sensor: {
    id: "sftp_sensor",
    label: operatorLabel("sftp_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary: "Polls a remote SFTP directory without blocking a worker until matching file(s) arrive.",
    params: [
      param("host", "Host", "connection", "Saved SSH host connection to inspect.", true),
      param("remote_path", "Remote path", "string", "Remote directory path to scan.", true),
      param("match_pattern", "Match pattern", "string", "Glob pattern to match filenames (e.g. orders-{{ ds }}-*.csv).", true),
      param("poke_interval_seconds", "Poke interval (s)", "number", "Seconds between directory checks (5–86,400, default 30)."),
      param("require_stable", "Require stable", "boolean", "Wait until matched file size stays unchanged between two checks (avoids partial uploads)."),
      param("soft_fail", "Soft fail on timeout", "boolean", "On timeout, mark skipped instead of failing the run."),
    ],
    templateFields: ["remote_path", "match_pattern"],
    examples: [
      {
        title: "Wait for today's CSV to finish uploading",
        language: "json",
        code: '{\n  "host": "partner_sftp",\n  "remote_path": "/incoming",\n  "match_pattern": "orders-{{ ds }}-*.csv",\n  "poke_interval_seconds": 30,\n  "require_stable": true,\n  "soft_fail": true\n}',
      },
    ],
    rules: [
      {
        title: "Timeout & preview behavior",
        body: "Releases its worker slot between polls; Timeout bounds the entire wait.",
        bullets: [
          "Soft fail on timeout marks the attempt skipped so branch joins can continue.",
          "Test this node performs a single check and reports what matched.",
        ],
      },
    ],
    advancedNotes: [
      "Timeout bounds the total wait across all polls; Soft fail on timeout turns timeout into skipped.",
      "Publishes matched_path (JSON array text) and host when Share output (XCom) is on.",
    ],
    xcom: {
      supported: true,
      note: "Published when a matching file is found and Share output (XCom) is on.",
      keys: ["matched_path", "host"],
      outputs: [
        out("matched_path", "Matched paths (JSON array text)"),
        out("host", "SSH host connection name"),
      ],
    },
  },

  sql_sensor: {
    id: "sql_sensor",
    label: operatorLabel("sql_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary: "Polls a read-only SQL query until it returns a truthy value or at least one row.",
    params: [
      param("data_source", "Data source", "connection", "Saved database connection to poll.", true),
      param("sql", "SQL", "text", "Single read-only SELECT query to re-run on each check.", true),
      param("success_condition", "Success condition", "select", "truthy (row 1 col 1 is truthy, default) or row_exists (at least one row)."),
      param("poke_interval_seconds", "Poke interval (s)", "number", "Seconds between checks (5–86,400, default 30)."),
      param("fail_on_empty", "Fail on empty", "boolean", "Fail immediately if the query returns zero rows instead of waiting."),
      param("soft_fail", "Soft fail on timeout", "boolean", "On timeout, mark skipped instead of failing the run."),
    ],
    templateFields: ["sql"],
    examples: [
      {
        title: "Wait until today's partition is loaded",
        language: "sql",
        code: "SELECT COUNT(*) > 0\nFROM warehouse.load_status\nWHERE day = '{{ ds }}'\n  AND state = 'ready'",
      },
    ],
    rules: [
      {
        title: "Read-only & wait behavior",
        body: "Write statements and multi-statement SQL are blocked. Worker slot is released between checks.",
        bullets: [
          "Timeout covers the entire wait across all checks; Soft fail on timeout skips instead of failing.",
          "Test this node runs the query once and reports whether it matched.",
        ],
      },
    ],
    advancedNotes: [
      "Timeout bounds the total wait across all polls; Soft fail on timeout turns timeout into skipped.",
      "Publishes first_row and success_condition when Share output (XCom) is on.",
    ],
    xcom: {
      supported: true,
      note: "Published on match when Share output (XCom) is on.",
      keys: ["first_row", "success_condition"],
      outputs: [
        out("first_row", "First matching row (JSON text)"),
        out("success_condition", "truthy or row_exists"),
      ],
    },
  },

  external_task_sensor: {
    id: "external_task_sensor",
    label: operatorLabel("external_task_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary: "Waits for another task's run or specific node to reach an allowed state before continuing.",
    params: [
      param("external_dag_id", "External task", "string", "Task to monitor.", true),
      param("match_mode", "Match mode", "select", "aligned_schedule (default), latest_within_window, or exact_run_id."),
      param("offset_seconds", "Offset seconds", "number", "Shift target time: negative looks in the past, positive looks in the future."),
      param("tolerance_seconds", "Tolerance seconds", "number", "aligned_schedule: allowed difference in seconds around target time (default 300)."),
      param("window_seconds", "Window seconds", "number", "latest_within_window: lookback window in seconds (default 86,400 = 24h)."),
      param("external_run_id", "External run ID", "string", "exact_run_id mode: specific run ID to wait for (supports templates)."),
      param("external_node_id", "External node", "string", "Optional node ID inside the target task (leave blank to watch the whole run)."),
      param("allowed_states", "Allowed states", "string[]", 'States that succeed the sensor (default ["success"]).'),
      param("failed_states", "Failed states", "string[]", 'States that fail the sensor immediately (default ["failed", "cancelled"]).'),
      param("poke_interval_seconds", "Poke interval (s)", "number", "Seconds between checks (5–86,400, default 30)."),
      param("soft_fail", "Soft fail on timeout", "boolean", "On timeout, mark skipped instead of failing the run."),
    ],
    templateFields: ["external_run_id"],
    examples: [
      {
        title: "Wait for an upstream daily task",
        language: "json",
        code: '{\n  "external_dag_id": "12",\n  "match_mode": "aligned_schedule",\n  "offset_seconds": 0,\n  "tolerance_seconds": 300,\n  "poke_interval_seconds": 30,\n  "soft_fail": true\n}',
      },
    ],
    rules: [
      {
        title: "Offset direction, timeouts & preview",
        body: "Negative offset_seconds looks in the past; positive values look in the future.",
        bullets: [
          "Releases its worker slot between checks. In single-worker mode, run at least two workers so waiting does not block the target task.",
          "Timeout bounds the total wait; Soft fail on timeout turns timeout into skipped.",
          "Test this node performs one lookup without waiting.",
        ],
      },
    ],
    advancedNotes: [
      "Timeout bounds the total wait across all polls; Soft fail on timeout turns timeout into skipped.",
      "Publishes external_run_id, external_status, and external_node_id when Share output (XCom) is on.",
    ],
    xcom: {
      supported: true,
      note: "Published when the target reaches an allowed state and Share output (XCom) is on.",
      keys: ["external_run_id", "external_status", "external_node_id"],
      outputs: [
        out("external_run_id", "Matched upstream run ID"),
        out("external_status", "Terminal status observed"),
        out("external_node_id", "Watched node ID (if set)"),
      ],
    },
  },

  python_sensor: {
    id: "python_sensor",
    label: operatorLabel("python_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary: "Runs a Python check once per wake and releases its worker until the script returns truthy.",
    params: [
      param("code", "Code", "text", "Python code returning truthy when ready or falsy to wait and check again.", true),
      param("poke_interval_seconds", "Poke interval (s)", "number", "Seconds between checks (5–86,400, default 30)."),
      param("soft_fail", "Soft fail on timeout", "boolean", "On timeout, mark skipped instead of failing the run."),
    ],
    templateFields: ["code"],
    examples: [
      {
        title: "Wait for a marker file in the run folder",
        language: "python",
        code: 'import os, taskops\npath = os.path.join(taskops.get_context()["run_dir"], "ready.flag")\nresult = os.path.exists(path)',
      },
      {
        title: "Skip the sensor when no check is needed",
        language: "python",
        code: 'from taskops import TaskSkipException\n\nif paused():\n    raise TaskSkipException("checks paused")\nresult = ready()',
      },
    ],
    rules: [
      {
        title: "Environment & scalar output",
        body: "Runs in a fresh process each check with TASKOPS_CONTEXT_JSON, TASKOPS_XCOM_JSON, and TASKOPS_RUN_DIR.",
        bullets: [
          "Only scalar results are stored in XCom (strings, numbers, booleans).",
          "Timeout bounds the total wait; Soft fail on timeout turns timeout into skipped.",
          "Test this node runs one check immediately.",
        ],
      },
    ],
    advancedNotes: [
      "Supports Timeout, Retries (runtime errors), Environment, Keep working directory, and Share output (XCom).",
      "Soft fail on timeout turns timeout into skipped instead of failed.",
    ],
    xcom: {
      supported: true,
      note: "Published when the check returns truthy and Share output (XCom) is on.",
      keys: ["ready", "result_type", "result"],
      outputs: [
        out("ready", "Always true on success"),
        out("result_type", "Python type of returned value"),
        out("result", "Returned scalar value"),
      ],
    },
  },

  send_email: {
    id: "send_email",
    label: operatorLabel("send_email"),
    category: "notification",
    builtin: true,
    kind: "standard",
    summary: "Sends an HTML email with optional run-folder attachments through a saved SMTP connection.",
    params: [
      param("smtp_connection", "SMTP connection", "connection", "Saved SMTP server and sender credentials.", true),
      param("to", "To", "string", "Recipient email address(es), comma-separated.", true),
      param("cc", "Cc", "string", "Optional CC recipient email address(es)."),
      param("bcc", "Bcc", "string", "Optional BCC recipient email address(es)."),
      param("subject", "Subject", "string", "Email subject line; supports {{ ... }} placeholders.", true),
      param("body_html", "Body HTML", "text", "HTML message body; supports {{ ... }} placeholders."),
      param("attachments", "Attachments", "string", "Optional comma-separated relative paths inside the shared run folder."),
    ],
    templateFields: ["to", "cc", "bcc", "subject", "body_html", "attachments"],
    examples: [
      {
        title: "Email an exported report after all steps finish",
        language: "json",
        code: '{\n  "smtp_connection": "ops_smtp",\n  "to": "ops@example.com",\n  "subject": "Daily report {{ ds }} ({{ xcom.export.row_count }} rows)",\n  "body_html": "<p>Report attached for run {{ run.id }}.</p>",\n  "attachments": "{{ xcom.export.output_path }}"\n}',
      },
    ],
    rules: [
      {
        title: "Attachments & failure alerts",
        body: "Attachment paths must stay inside the shared run folder (no absolute paths or '..').",
        bullets: [
          "Set Trigger rule to all_done to send alerts even when an upstream step fails.",
          "Supports Timeout and Retries, but publishes no XCom output.",
        ],
      },
    ],
    advancedNotes: ["Supports Timeout and Retries. Share output (XCom) is hidden because Send Email publishes no XCom."],
    xcom: { supported: false, note: "Send Email does not publish XCom output.", keys: [] },
  },
};

/* ------------------------------------------------------------------ */
/* Compact XCom hints for the Inspector                                */
/* ------------------------------------------------------------------ */

export type OperatorXComHint = {
  readonly lines: readonly string[];
  readonly example?: string;
};

/**
 * Short operator-specific XCom instructions shown inside the Inspector's
 * Advanced tab when Share output (XCom) is available.
 */
export function xcomUsageHint(operator: string): OperatorXComHint | null {
  switch (operator) {
    case "bash":
      return {
        lines: ['Print any stdout line starting with "XCOM " and a JSON object (echo or printf).'],
        example: XCOM_BASH_EXAMPLE,
      };
    case "ssh":
      return {
        lines: ['Print any remote stdout line starting with "XCOM " and a JSON object (echo or printf).'],
        example: XCOM_BASH_EXAMPLE,
      };
    case "python":
      return {
        lines: ["Print an XCOM line or call taskops.push_xcom(...)."],
        example: `print('XCOM {"key": 1}')  # or: taskops.push_xcom(key=1)`,
      };
    case "python_branch":
      return {
        lines: ["Print XCOM lines or call taskops.push_xcom(...) alongside the BRANCH line."],
        example: `print('XCOM {"key": 1}')`,
      };
    case "python_sensor":
      return { lines: ["Auto-publishes ready, result_type, and result (scalar only)."] };
    case "sql_execute":
      return {
        lines: [
          "Auto-publishes scalar (fetch_mode scalar) or first_row (fetch_mode first_row).",
          "fetch_mode none publishes no keys.",
        ],
      };
    case "sql_check":
      return { lines: ["Auto-publishes passed, check_mode, and first_row on success."] };
    case "sql_export":
      return {
        lines: [
          "Auto-publishes row_count, format, output_path, byte_size, and sheets (XLSX).",
          "Zero rows publishes row_count 0 and format without output_path.",
        ],
      };
    case "file_import":
      return { lines: ["Auto-publishes rows_imported, target_table, and source_path."] };
    case "file_compress":
      return { lines: ["Auto-publishes output_path, file_count, size_bytes, and files."] };
    case "http":
      return { lines: ["Auto-publishes output_path, status_code, and headers (JSON text)."] };
    case "http_sensor":
      return { lines: ["Auto-publishes status_code, body (max 4,096 chars), and matched."] };
    case "sftp":
      return { lines: ["Auto-publishes local_path, remote_path, byte_size, and direction."] };
    case "sftp_sensor":
      return { lines: ["Auto-publishes matched_path (JSON array text) and host."] };
    case "sql_sensor":
      return { lines: ["Auto-publishes first_row and success_condition on match."] };
    case "external_task_sensor":
      return { lines: ["Auto-publishes external_run_id, external_status, and external_node_id."] };
    case "trigger_task":
      return { lines: ["Auto-publishes child_run_id, target_dag_id, and child_status."] };
    case "short_circuit":
      return { lines: ["Auto-publishes proceed (true continues, false skips downstream)."] };
    case "timedelta":
      return { lines: ["Wait publishes no XCom keys of its own."] };
    default:
      if (!supportsPassOutput(operator)) return null;
      return { lines: ["Publish with taskops.push_xcom(...) / ctx.push_xcom(...) or XCOM stdout lines."] };
  }
}

/* ------------------------------------------------------------------ */
/* Lookup & custom plugin fallback                                     */
/* ------------------------------------------------------------------ */

function isBuiltinGuideId(operator: string): operator is NodeOperator {
  return Object.prototype.hasOwnProperty.call(OPERATOR_GUIDE, operator);
}

/** Guide entry for any operator, including loaded custom plugins and missing plugins. */
export function guideForOperator(
  operator: string | null | undefined,
  pluginEntry: OperatorCatalogEntry | null = null,
): OperatorGuideEntry | null {
  if (!operator) return null;
  if (isBuiltinGuideId(operator)) return OPERATOR_GUIDE[operator];
  return buildPluginGuide(pluginEntry);
}

const PLUGIN_KIND_LABEL: Record<string, string> = { standard: "standard", branch: "branch", sensor: "sensor" };

/** Build a guide entry from a custom plugin manifest (or a friendly fallback when null). */
export function buildPluginGuide(entry: OperatorCatalogEntry | null): OperatorGuideEntry {
  if (entry === null) {
    return {
      id: "unavailable-plugin",
      label: "Plugin unavailable",
      category: "network",
      builtin: false,
      kind: "standard",
      summary:
        "This custom plugin is not loaded — it may have been removed, renamed, or is still loading.",
      params: [],
      templateFields: [],
      examples: [
        { title: "Read an upstream XCom value downstream", language: "bash", code: 'echo "{{ xcom.upstream.rows }}"' },
      ],
      rules: [
        {
          title: "Missing plugin behavior",
          body: "Saved node settings remain read-only so no data is lost.",
          bullets: [
            "Shared Advanced settings and Placeholders rules still apply.",
            "Reinstall the plugin and reload Admin → Plugins to restore its parameters.",
          ],
        },
      ],
      advancedNotes: [
        "Generic Timeout, Retries, and placeholder rules apply once the plugin is restored.",
        "Share output (XCom) is available for custom plugins when loaded.",
      ],
      xcom: { supported: true, note: "Custom plugins can publish XCom keys when Share output (XCom) is on.", keys: [] },
    };
  }

  const kind = PLUGIN_KIND_LABEL[entry.kind] ?? "standard";
  const kindSummary =
    kind === "sensor"
      ? " Runs poke(context) each wake until truthy."
      : kind === "branch"
        ? " Returns direct child node ID(s) to follow."
        : "";

  const params: GuideParam[] = entry.params.map((param) => {
    const details: string[] = [];
    if (param.type === "connection") {
      details.push(`Connection kind: ${param.connectionKind ?? "any saved connection"}.`);
    }
    if (param.type === "select" && param.options.length > 0) {
      details.push(`Options: ${param.options.map((option) => String(option)).join(", ")}.`);
    }
    if (param.default !== null && param.default !== undefined && param.default !== "") {
      details.push(`Default: ${String(param.default)}.`);
    }
    if (param.templateable) {
      details.push("Supports {{ ... }} placeholders.");
    }
    return {
      name: param.name,
      label: param.label,
      type: param.type,
      required: param.required,
      summary:
        param.description.trim() ||
        `Value for ${param.label || param.name} (${param.type}${param.required ? ", required" : ", optional"}).`,
      details: details.length > 0 ? details : undefined,
    };
  });

  const templateFields = entry.params
    .filter((param) => param.templateable)
    .map((param) => param.name);

  const rules: GuideTopic[] = [
    {
      title: "Plugin manifest",
      body:
        entry.description.trim() ||
        `Custom ${kind} operator "${entry.label}" loaded from the plugins directory.`,
      bullets: [
        `ID: ${entry.id} · Kind: ${kind} · Category: ${entry.category || "Custom"}.`,
        kind === "sensor"
          ? "Supports poke_interval_seconds (5–86,400, default 30) and Soft fail on timeout."
          : kind === "branch"
            ? "Return value must match direct child node IDs; unknown IDs fail the step."
            : "Publish outputs with taskops.push_xcom(...), ctx.push_xcom(...), or XCOM lines.",
      ],
    },
  ];

  const advancedNotes: string[] = [
    "Follows shared Timeout, Retries, and Share output (XCom) rules (max 32 keys, 4,096 chars each).",
  ];
  if (entry.kind === "sensor") {
    advancedNotes.push(
      "Timeout covers the entire wait; Soft fail on timeout cancels instead of failing.",
    );
  }

  return {
    id: entry.id,
    label: entry.label,
    category: "network",
    builtin: false,
    kind: entry.kind,
    summary: (entry.description.trim() || `Custom ${kind} operator "${entry.label}".`) + kindSummary,
    params,
    templateFields,
    examples: [
      {
        title: "Publish an XCom value from a plugin",
        language: "python",
        code: 'def run(params, ctx):\n    ctx.push_xcom(rows="42", file="report.csv")\n    return {"status": "ok"}',
      },
      ...(entry.kind === "sensor"
        ? [
            {
              title: "Sensor plugin entry point",
              language: "python" as const,
              code: 'def poke(context):\n    return context.params.get("ready") is True',
            },
          ]
        : []),
    ],
    rules,
    advancedNotes,
    xcom: {
      supported: true,
      note: "Publish with taskops.push_xcom(...), ctx.push_xcom(...), or XCOM lines when Share output (XCom) is on.",
      keys: ["keys chosen by the plugin (max 32 keys, 4,096 chars each)"],
    },
  };
}

/* ------------------------------------------------------------------ */
/* Search & helpers                                                    */
/* ------------------------------------------------------------------ */

export type OperatorSearchCategory = GuideCategoryId | "Custom plugin";

export type OperatorSearchHit = {
  readonly id: string;
  readonly label: string;
  readonly category: OperatorSearchCategory;
  readonly snippet: string;
};

export type SectionSearchHit = {
  readonly section: GuideSectionId;
  readonly title: string;
  readonly snippet: string;
};

export type GuideSearchResults = {
  readonly query: string;
  readonly operators: readonly OperatorSearchHit[];
  readonly sections: readonly SectionSearchHit[];
};

const OPERATOR_ORDER: string[] = ["start", ...OPERATORS];

function flattenEntryTexts(entry: OperatorGuideEntry): string[] {
  const texts: string[] = [entry.id, entry.label, entry.summary, entry.category, entry.kind];
  if (!entry.builtin) texts.push("plugin custom");
  for (const field of entry.templateFields) texts.push(field);
  for (const param of entry.params) {
    texts.push(param.name, param.label ?? "", param.summary, ...(param.details ?? []));
  }
  for (const example of entry.examples) {
    texts.push(example.title, example.description ?? "", example.code);
  }
  for (const rule of entry.rules) {
    texts.push(rule.title, rule.body, ...(rule.bullets ?? []));
    if (rule.example) texts.push(rule.example.title, rule.example.description ?? "", rule.example.code);
  }
  for (const note of entry.advancedNotes) texts.push(note);
  texts.push(entry.xcom.note, ...entry.xcom.keys);
  for (const output of entry.xcom.outputs ?? []) texts.push(output.key, output.meaning);
  return texts.filter((text) => text.trim() !== "");
}

function flattenSectionTexts(
  section: AdvanceGuideSection | PlaceholderGuideSection | TriggerRulesGuideSection,
): string[] {
  const texts: string[] = [section.title, section.summary];
  for (const topic of section.topics) {
    texts.push(topic.title, topic.body, ...(topic.bullets ?? []));
    if (topic.example) texts.push(topic.example.title, topic.example.description ?? "", topic.example.code);
  }
  if ("operatorMatrix" in section) {
    for (const row of section.operatorMatrix) texts.push(row.setting, row.behavior);
  }
  if ("syntaxRows" in section) {
    for (const row of section.syntaxRows) texts.push(row.syntax, row.scope, row.valueType);
    for (const row of section.availability) texts.push(row.scope, row.fields);
  }
  if ("rules" in section) {
    for (const row of section.rules) {
      texts.push(row.rule, row.label, row.behavior, row.whenToUse, row.whenItRuns, row.whenItSkips);
    }
  }
  return texts.filter((text) => text.trim() !== "");
}

function flattenPluginTexts(entry: OperatorCatalogEntry): string[] {
  const texts: string[] = [
    "custom plugin",
    "plugin",
    entry.id,
    entry.label,
    entry.category,
    entry.description,
    entry.kind,
  ];
  for (const param of entry.params) {
    texts.push(
      param.name,
      param.label,
      param.type,
      param.description,
      param.connectionKind ?? "",
      ...param.options.map((option) => String(option)),
    );
  }
  return texts.filter((text) => text.trim() !== "");
}

function matchesAllTokens(texts: string[], tokens: string[]): boolean {
  const haystack = texts.join("\n").toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function snippetFor(texts: string[], tokens: string[]): string {
  const cleaned = texts.map((text) => text.replace(/\s+/g, " ").trim()).filter(Boolean);
  const exact = cleaned.find((text) => text.toLowerCase().includes(tokens[0]));
  const containingAll = cleaned.find((text) => {
    const lower = text.toLowerCase();
    return tokens.every((token) => lower.includes(token));
  });
  const chosen = containingAll ?? exact ?? cleaned[0] ?? "";
  if (chosen.length <= 180) return chosen;
  const index = Math.max(0, chosen.toLowerCase().indexOf(tokens[0]));
  const start = Math.max(0, index - 60);
  const end = Math.min(chosen.length, start + 180);
  return (start > 0 ? "…" : "") + chosen.slice(start, end) + (end < chosen.length ? "…" : "");
}

/** Case-insensitive search across built-in operators, loaded custom plugins, and global sections. */
export function searchOperatorGuide(
  rawQuery: string,
  plugins: readonly OperatorCatalogEntry[] = [],
): GuideSearchResults {
  const query = rawQuery.trim();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { query, operators: [], sections: [] };

  const operators: OperatorSearchHit[] = [];
  const seenIds = new Set<string>();
  for (const id of OPERATOR_ORDER) {
    if (!isBuiltinGuideId(id)) continue;
    const entry = OPERATOR_GUIDE[id];
    const texts = flattenEntryTexts(entry);
    if (!matchesAllTokens(texts, tokens)) continue;
    seenIds.add(entry.id);
    operators.push({
      id: entry.id,
      label: entry.label,
      category: entry.category,
      snippet: snippetFor(texts, tokens),
    });
  }

  const seenPluginIds = new Set<string>();
  for (const plugin of plugins) {
    if (plugin.builtin || isBuiltinGuideId(plugin.id) || seenPluginIds.has(plugin.id)) continue;
    if (seenIds.has(plugin.id)) continue;
    const texts = flattenPluginTexts(plugin);
    if (!matchesAllTokens(texts, tokens)) continue;
    seenPluginIds.add(plugin.id);
    operators.push({
      id: plugin.id,
      label: plugin.label,
      category: "Custom plugin",
      snippet: snippetFor(texts, tokens),
    });
  }

  const sections: SectionSearchHit[] = [];
  for (const section of [ADVANCED_SETTINGS_GUIDE, PLACEHOLDERS_GUIDE, TRIGGER_RULES_GUIDE]) {
    const texts = flattenSectionTexts(section);
    if (!matchesAllTokens(texts, tokens)) continue;
    sections.push({
      section: section.id,
      title: section.title,
      snippet: snippetFor(texts, tokens),
    });
  }

  return { query, operators, sections };
}

/** Build the in-app deep link for an operator guide entry. */
export function operatorGuideHref(operator: string | null | undefined): string {
  if (!operator) return "/operator-guide";
  return `/operator-guide?operator=${encodeURIComponent(operator)}`;
}

function categorySortKey(category: GuideCategoryId): number {
  return GUIDE_CATEGORIES.findIndex((item) => item.id === category);
}

/** Built-in operators grouped in guide display order, filtered by an optional category. */
export function operatorsByCategory(category?: GuideCategoryId): readonly OperatorGuideEntry[] {
  const entries = OPERATOR_ORDER.filter(isBuiltinGuideId).map((id) => OPERATOR_GUIDE[id]);
  const filtered = category ? entries.filter((entry) => entry.category === category) : entries;
  return [...filtered].sort(
    (first, second) => categorySortKey(first.category) - categorySortKey(second.category),
  );
}
