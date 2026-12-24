import type { NodeOperator } from "@/lib/dagDefinition";
import { OPERATORS, operatorLabel } from "@/lib/dagDefinition";
import type { OperatorCatalogEntry } from "@/lib/operatorCatalog";
import { supportsPassOutput } from "@/lib/operatorHelp";
import { TRIGGER_RULES, triggerRuleDescription, type TriggerRule } from "@/lib/triggerRule";

/**
 * Single source of truth for the in-app operator guide.
 *
 * Every built-in operator (23 operators plus `start`) must have an entry in
 * `OPERATOR_GUIDE`. The Record<NodeOperator, ...> type makes a missing entry
 * a compile-time error when a built-in operator is added.
 *
 * Copy in this file follows the backend implementation in
 * backend/app/services/operators/, backend/app/services/xcom.py,
 * backend/app/services/timeouts.py, backend/app/services/retry_policy.py,
 * backend/app/services/reschedule.py, backend/app/services/run_files.py and
 * backend/app/services/trigger_rules.py. Do not change a limit here without
 * checking those modules.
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
  {
    id: "control",
    label: "Control",
    description: "Start, joins, branch routing, and cross-task triggers.",
  },
  {
    id: "script",
    label: "Script",
    description: "Bash and Python nodes, including branch and sensor variants.",
  },
  {
    id: "sql",
    label: "SQL",
    description: "Execute, check, branch, export, import, and poll a SQL data source.",
  },
  {
    id: "files",
    label: "Files",
    description: "Compress and extract ZIP and GZIP archives in the shared run file folder.",
  },
  {
    id: "network",
    label: "Network & Transfer",
    description: "HTTP requests, SSH commands, and SFTP transfers.",
  },
  {
    id: "sensors",
    label: "Sensors & Wait",
    description: "Reschedule-based waits that release their worker slot between pokes.",
  },
  {
    id: "notification",
    label: "Notification",
    description: "Send an HTML email or a file through SMTP.",
  },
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

export type OperatorGuideEntry = {
  readonly id: string;
  readonly label: string;
  readonly category: GuideCategoryId;
  readonly builtin: boolean;
  readonly kind: "standard" | "branch" | "sensor" | "control";
  readonly summary: string;
  readonly params: readonly GuideParam[];
  /** Config fields rendered through the {{ ... }} template pass. */
  readonly templateFields: readonly string[];
  readonly examples: readonly GuideCodeExample[];
  readonly rules: readonly GuideTopic[];
  /** Operator-specific notes shown at the top of the Advanced tab. */
  readonly advancedNotes: readonly string[];
  readonly xcom: {
    readonly supported: boolean;
    readonly note: string;
    readonly keys: readonly string[];
  };
};

export type GuideSectionId = "advanced" | "placeholders" | "trigger-rules";

export type TriggerRuleGuideRow = {
  readonly rule: TriggerRule;
  readonly label: string;
  readonly behavior: string;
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

const PASS_OUTPUT_OPERATORS = OPERATORS.filter((operator) => supportsPassOutput(operator));

/* ------------------------------------------------------------------ */
/* Global sections                                                     */
/* ------------------------------------------------------------------ */

export const ADVANCED_SETTINGS_GUIDE: AdvanceGuideSection = {
  id: "advanced",
  anchor: "advanced",
  title: "Advanced settings",
  summary:
    "Run limits, environment and working directories, and the XCom hand-off shared by executable nodes.",
  operatorMatrix: [
    {
      setting: "Control nodes (Start, Branch, Short Circuit inline modes, Empty)",
      behavior:
        "Evaluated inline with no timeout, retries, or Environment block. Start, Branch, and Empty publish no XCom; Short Circuit publishes proceed when Share output is on.",
    },
    {
      setting: "Environment & working directory",
      behavior:
        "Shown for Bash, Python, Python Branch, and Python Sensor. Other executable nodes do not expose env or keep_working_directory.",
    },
    {
      setting: "Share output (XCom)",
      behavior: `Switch appears for: ${PASS_OUTPUT_OPERATORS.join(", ")}, plus custom plugins. It is hidden for Start, Branch, SQL Branch, Empty, and Send Email.`,
    },
    {
      setting: "Reschedule sensors & Wait",
      behavior:
        "timeout_seconds bounds the entire wait from first_started_at, not one poke. soft_fail turns that timeout into cancelled instead of failed.",
    },
  ],
  topics: [
    {
      title: "timeout_seconds — deadline for the node",
      body:
        "Leave the field untouched (key omitted) to use the workspace default: NODE_DEFAULT_TIMEOUT_SECONDS, then OPERATOR_TIMEOUT_SECONDS. Both default to 0, which means no deadline. Click Clear (stored as null) or enter 0 to set an explicit no-deadline override that does not fall back to the workspace default. A positive value is a wall-clock deadline in seconds, validated up to the deployment ceiling OPERATOR_TIMEOUT_MAX_SECONDS (default and hard maximum 86400 seconds = 24 hours). An old snapshot above the ceiling runs clamped to the ceiling; Publish refuses a value above the current ceiling.",
      bullets: [
        "The clock starts at first_started_at. In node mode, waiting for a connection seat counts against it, and a reschedule wake never restarts it.",
        "When a regular executable node expires, TaskOps stops its process group (SIGTERM, then SIGKILL after a short grace) and marks the attempt failed with failure_cause timeout.",
        "Timeouts are deterministic: they are never retried, even when max_retries is above 0.",
        "For Wait and reschedule sensors, timeout_seconds bounds the total wait across all pokes. With soft_fail on, the attempt becomes cancelled with failure_cause timeout (semantically skipped; the stored status is cancelled, there is no separate skipped status); otherwise it becomes failed.",
        "Start, Branch, Empty, and Short Circuit in xcom or template mode are inline control nodes and have no timeout. Short Circuit sql mode is executable and accepts timeout_seconds.",
      ],
      example: {
        title: "Bound a sensor wait to 30 minutes",
        description:
          "The sensor can poke every 30 seconds, but the whole wait stops after 1800 seconds.",
        language: "json",
        code: '{\n  "poke_interval_seconds": 30,\n  "timeout_seconds": 1800,\n  "soft_fail": true\n}',
      },
    },
    {
      title: "max_retries, retry_delay_seconds and retry_exponential_backoff — retries",
      body:
        "max_retries is an integer from 0 to 5 (default 0). It is the number of extra attempts after the first failure: max_retries = 2 allows 3 tries in total. When the config key is absent, NODE_DEFAULT_MAX_RETRIES is used; an explicit value is clamped to 0..5 by the backend. retry_delay_seconds is an integer from 0 to 86400 (default 0, or NODE_DEFAULT_RETRY_DELAY_SECONDS when the key is absent) and is clamped to 0..86400. retry_exponential_backoff is a boolean (default false). NODE_RETRY_MAX_DELAY_SECONDS (default 3600, range 1..86400) caps one retry wait.",
      bullets: [
        "Only failures marked retryable are retried: transient runtime failures such as a command exiting non-zero, a network error, or a SQL driver error.",
        "Deterministic failures are not retried: validation or template errors, missing input/variable/XCom keys, refused operators, missing files, branch parse or unknown node-id errors, SQL check/branch mismatches, resource-limit errors, and timeouts.",
        "A manual cancellation ends the attempt as cancelled and is never retried. A reschedule sensor that times out with soft_fail is also cancelled and is not retried.",
        "Each retry creates a new attempt row with the same attempt_number and retry_index + 1, with its own attempt log. The previous failed row stays in history.",
        "retry_delay_seconds = 0 keeps the historical immediate retry: the next attempt is queued at once for the next worker claim.",
        "With retry_delay_seconds > 0 in node mode, the next attempt is created directly as rescheduled with reschedule_at = now + delay and sensor_state kind retry_backoff; it holds no worker slot or lease. A later wake_due_reschedules sweep moves it back to queued so a worker slot runs it normally.",
        "The fixed wait is min(base_delay, NODE_RETRY_MAX_DELAY_SECONDS). With retry_exponential_backoff on, the wait after failed attempt n is min(base_delay * 2^(n - 1), NODE_RETRY_MAX_DELAY_SECONDS): for base 5, failure 1 waits 5s, failure 2 waits 10s, failure 3 waits 20s.",
        "The node-mode /runs/:id page shows a Retry backoff notice with the 'Waiting Xs before retry …' summary and scheduled wake time. Cancelling the run immediately cancels a retry-waiting rescheduled attempt and it never wakes. Legacy NODE_LEVEL_CONCURRENCY=0 sequential mode does not render this node-mode retry-wait reschedule banner.",
        "In the legacy sequential executor the retry wait is a cancel-aware sleep in the same worker thread; debug and try-run previews skip the retry delay so the API request does not block.",
        "Start, Branch, Empty, and Short Circuit in xcom or template mode are inline control nodes and reject retry_delay_seconds and retry_exponential_backoff. Short Circuit sql mode is executable and accepts them.",
        "If the retry budget is exhausted, the attempt fails and the run fails fast.",
      ],
      example: {
        title: "Back off before retrying a flaky command",
        description:
          "Use the Advanced tab: set Retries to 2, Retry delay (seconds) to 5, and turn on Exponential backoff. The first retry waits 5s and the second waits 10s in rescheduled state without holding a worker slot.",
        language: "json",
        code: '{ "command": "./sync.sh", "max_retries": 2, "retry_delay_seconds": 5, "retry_exponential_backoff": true }',
      },
    },
    {
      title: "env and keep_working_directory — environment & files",
      body:
        "The Environment block appears on Bash, Python, Python Branch, and Python Sensor. Environment variables are entered one KEY=value per line; blank lines and lines starting with # are ignored, the first = separates key and value, and keys are trimmed. The process receives only a small baseline environment plus your node env and TaskOps variables — host secrets and credentials are not passed. keep_working_directory keeps that operator's working folder on disk.",
      bullets: [
        "Without keep_working_directory, the node runs in a temporary folder under OPERATOR_WORKDIR_ROOT (named to-work-<attempt_id>-*) that is deleted when the attempt ends, whether it succeeds or fails.",
        "With keep_working_directory on, Bash, Python, Python Branch, and Python Sensor use the persistent folder {OPERATOR_WORKDIR_ROOT}/{task_id}/{node_id}. It survives retries and later runs and is not deleted automatically, so clean it yourself when done.",
        "Each node has its own kept folder; keep_working_directory does not point two different nodes at the same directory.",
        "Cross-node file hand-off uses the run's shared file folder {OPERATOR_WORKDIR_ROOT}/files/{task_id}/{run_id}. SQL Export and HTTP write files there; SFTP local_path, HTTP Body file (body_file), Send Email attachments, and File Import source_path read from there. Relative paths must stay inside that folder (no absolute paths, '..', or backslashes). File Import also accepts an absolute Run Input file path rendered by {{ input.<field> }} inside the run's pinned input folder.",
        "Bash, Python, Python Branch, Python Sensor, and plugins receive TASKOPS_RUN_DIR pointing at this run's shared file folder. Write files there to make them available as run artifacts; taskops.get_context() also exposes run_dir.",
        "Run artifacts stay on disk while the run and its logs are kept. Open the run page's Artifacts tab at /runs/:id to view each file's path, size, and modified time and download it. RUN_HISTORY_RETENTION_DAYS removes the folder when the finished run is purged (pruning old debug attempts removes theirs too).",
        "Turn on Share output (XCom) on the producer so its output_path can be read with {{ xcom.<node_id>.output_path }} by downstream nodes.",
      ],
      example: {
        title: "SQL Export → SFTP / HTTP body_file / Send Email attachments",
        description:
          "The producer writes report-<attempt_id>.csv to the shared run folder and publishes output_path. Downstream files reference it via XCom instead of hardcoding the attempt id.",
        language: "json",
        code: '{\n  "export": { "operator": "sql_export", "config": { "format": "csv", "filename_prefix": "report-", "sql": "SELECT * FROM orders" }, "pass_output_to_downstream": true },\n  "upload": { "operator": "sftp", "config": { "direction": "put", "local_path": "{{ xcom.export.output_path }}", "remote_path": "/incoming/report.csv" } },\n  "post": { "operator": "http", "config": { "method": "POST", "path": "/import", "body_source": "file", "body_file": "{{ xcom.export.output_path }}" } },\n  "mail": { "operator": "send_email", "config": { "to": "ops@example.com", "subject": "Daily report", "attachments": "{{ xcom.export.output_path }}" } }\n}',
      },
    },
    {
      title: "Share output with downstream nodes (XCom)",
      body:
        'When Share output is on and the node succeeds, TaskOps reads every stdout log line that starts with "XCOM " followed by one JSON object, and stores the keys for this run. The prefix is XCOM followed by a space — not a colon: XCOM {"rows": 42} is parsed; XCOM: {"rows": 42} is ignored. Values must be strings, booleans, or numbers (no objects or arrays). Use strict JSON: NaN and Infinity are not finite values and must not be emitted (generated XCom payloads reject non-finite numbers, and NaN is rejected by the parser). At most 32 keys per attempt and at most 4096 characters per value after conversion to text; later lines override the same key.',
      bullets: [
        "If Share output is off, XCOM lines remain in the log but nothing is published or stored; downstream references then fail with xcom missing.",
        "Bash and SSH accept any stdout line starting with XCOM followed by a space and one JSON object; print it with echo or printf — printf is not required.",
        "Turning Share output on makes an invalid XCOM payload a publishing error: invalid JSON, a non-object, a bad key (keys must match [A-Za-z_][A-Za-z0-9_]*), an object/array value, or an oversized value fails the node.",
        "A direct downstream node reads one key with {{ xcom.<node_id>.<key> }} in a templated field. The upstream must be a direct parent (an edge from that node); otherwise the attempt fails with xcom upstream is not a direct parent.",
        "Template substitution uses the string form of the value. The Branch operator reads the original JSON type (bool, number, string), so JSON true is not the string \"true\".",
        "Python, Python Branch, Python Sensor, and plugins also receive direct-parent values in TASKOPS_XCOM_JSON; taskops.push_xcom(...) / ctx.push_xcom(...) writes the same XCOM protocol.",
        "Built-in XCom keys: SQL Execute fetch_mode scalar → scalar; first_row → first_row (JSON text). SQL Check → passed, check_mode, first_row. SQL Export → row_count, format, output_path, byte_size, and sheets (XLSX). File Import → rows_imported, target_table, source_path. HTTP → output_path, status_code, headers. SFTP → local_path, remote_path, byte_size, direction. SFTP Sensor → matched_path (JSON array text), host. SQL Sensor → first_row, success_condition. Python Sensor → ready, result_type, result (scalar only). External Task Sensor → external_run_id, external_status, external_node_id. Trigger Task → child_run_id, target_dag_id, child_status. Wait, Branch, SQL Branch, Empty, Start, and Send Email publish no XCom keys.",
        "Clear keeps stored XCom values of upstream nodes it does not re-run; a re-run node replaces its published keys.",
      ],
      example: {
        title: "Publish and read XCom",
        description:
          "The upstream Bash node prints one XCOM line per JSON object; the downstream node reads a key in a command, code, SQL, path, or other templated field.",
        language: "bash",
        code: "printf '%s\\n' 'XCOM {\"rows\": 42, \"file\": \"report.csv\"}'\n# downstream command:\necho \"{{ xcom.load.rows }} rows in {{ xcom.load.file }}\"",
      },
    },
  ],
};

export const PLACEHOLDERS_GUIDE: PlaceholderGuideSection = {
  id: "placeholders",
  anchor: "placeholders",
  title: "Placeholders",
  summary:
    "Template syntax for task inputs, task and centralized variables, upstream XCom values, and built-in date and run context macros — and which fields expand them.",
  syntaxRows: [
    {
      syntax: "{{ input.<name> }}",
      scope: "Task inputs defined on the Start node (via the Inputs drawer).",
      valueType:
        "Typed input: string, select, number, boolean, file, string[], number[]. Quoted for command/code/SQL fields; raw text in plain fields.",
    },
    {
      syntax: "{{ var.<name> }}",
      scope:
        "Task-local variables in the Inputs drawer, then a team-scoped centralized Variable for the run's team, then a Global centralized Variable (Variables page).",
      valueType:
        "Always text; substituted literally (no automatic shell/SQL quoting). Secret centralized Variables render as *** in log previews and are redacted from stdout/stderr; secrets shorter than 4 characters are masked only when they are the whole trimmed line.",
    },
    {
      syntax: "{{ xcom.<node_id>.<key> }}",
      scope:
        "One key published by a direct upstream node with Share output (XCom) enabled. Node id may contain letters, digits, underscores, and hyphens.",
      valueType:
        "String form of the published value in templates; the Branch operator reads the original JSON type.",
    },
    {
      syntax: "{{ ds }}",
      scope:
        "Built-in logical date of the run: run.scheduled_for when present, otherwise run.created_at, converted to the task's schedule timezone (defaults to Asia/Macau). Clear re-runs keep the original date.",
      valueType: "YYYY-MM-DD",
    },
    {
      syntax: "{{ ds_nodash }}",
      scope: "The same logical date as {{ ds }} without separators.",
      valueType: "YYYYMMDD",
    },
    {
      syntax: "{{ yesterday_ds }}",
      scope: "The logical date minus one calendar day in the resolved timezone.",
      valueType: "YYYY-MM-DD",
    },
    {
      syntax: "{{ yesterday_ds_nodash }}",
      scope: "Yesterday's logical date without separators.",
      valueType: "YYYYMMDD",
    },
    {
      syntax: "{{ tomorrow_ds }}",
      scope: "The logical date plus one calendar day in the resolved timezone.",
      valueType: "YYYY-MM-DD",
    },
    {
      syntax: "{{ tomorrow_ds_nodash }}",
      scope: "Tomorrow's logical date without separators.",
      valueType: "YYYYMMDD",
    },
    {
      syntax: "{{ ts }}",
      scope: "The anchored logical timestamp of the run in the resolved timezone.",
      valueType: "Timezone-aware ISO-8601, e.g. 2026-12-22T09:00:00+08:00",
    },
    {
      syntax: "{{ ts_nodash }}",
      scope: "Compact form of {{ ts }} in the resolved timezone.",
      valueType: "YYYYMMDDTHHMMSS",
    },
    {
      syntax: "{{ run.id }}",
      scope: "This run's id. The same run id is kept across Clear re-runs.",
      valueType: "Stringified run id",
    },
    {
      syntax: "{{ run.dag_id }}",
      scope: "The task's id.",
      valueType: "Stringified task id",
    },
    {
      syntax: "{{ run.dag_name }}",
      scope:
        "The task's name. In SQL fields, values containing a backslash, semicolon, or NUL are refused.",
      valueType: "Task name text",
    },
    {
      syntax: "{{ run.trigger_type }}",
      scope: "How the run was started.",
      valueType: '"scheduled", "manual", "debug", or "dry_run"',
    },
    {
      syntax: "{{ run.logical_date }}",
      scope: "Alias of {{ ts }}.",
      valueType: "Same as {{ ts }}",
    },
    {
      syntax: "{{ run.timezone }}",
      scope: "The resolved IANA timezone used by every date macro.",
      valueType: 'IANA zone name, e.g. "Asia/Macau"',
    },
  ],
  availability: [
    {
      scope: "Bash / SSH",
      fields: "command",
    },
    {
      scope: "Python / Python Branch",
      fields: "code, script, args (each item)",
    },
    {
      scope: "Python Sensor",
      fields: "code",
    },
    {
      scope: "SQL Execute / Check / Branch / Sensor",
      fields: "sql",
    },
    {
      scope: "SQL Export",
      fields: "sql, filename_prefix, sheets[].name, sheets[].sql",
    },
    {
      scope: "File Import",
      fields: "source_path",
    },
    {
      scope: "HTTP",
      fields: "path, headers[].name, headers[].value, body, body_file",
    },
    {
      scope: "SFTP",
      fields: "local_path, remote_path",
    },
    {
      scope: "SFTP Sensor",
      fields: "remote_path, match_pattern",
    },
    {
      scope: "External Task Sensor",
      fields: "external_run_id",
    },
    {
      scope: "Trigger Task",
      fields: "inputs (JSON string values, including nested object values and list items)",
    },
    {
      scope: "Wait",
      fields: "target_time, timezone",
    },
    {
      scope: "Send Email",
      fields: "to, cc, bcc, subject, body_html, attachments",
    },
    {
      scope: "Custom plugins",
      fields: "Parameters marked templateable in the plugin manifest (string and text default to true).",
    },
    {
      scope: "No template pass",
      fields: "Start, Branch, Empty. Branch reads XCom through its dropdown fields instead.",
    },
  ],
  topics: [
    {
      title: "Use input (singular), var, and xcom exactly",
      body:
        "The template pattern is {{ input.<name> }}, {{ var.<name> }}, or {{ xcom.<node_id>.<key> }}; whitespace inside the braces is allowed. Input and variable names match [A-Za-z_][A-Za-z0-9_]*. Writing {{ inputs.name }} (plural) does not match the template pattern and is left as literal text — it does not raise an error, which makes it easy to miss.",
      bullets: [
        "A missing variable fails the attempt with variable missing: <name>. A missing input fails with input missing: <name>.",
        "A missing XCom key fails with xcom missing: <node_id>.<key>. A non-parent node fails with xcom upstream is not a direct parent: <node_id>.",
        "Enable Share output on the upstream node first; without it, the key is never stored and the downstream fails with xcom missing.",
        "The value is substituted before the operator starts. Ordinary stdout is never copied into env or stdin.",
      ],
      example: {
        title: "Typical downstream command",
        language: "bash",
        code: 'echo "region={{ input.region }} batch={{ var.batch }} rows={{ xcom.load.rows }}"',
      },
    },
    {
      title: "Quoting differs by field and source",
      body:
        "input.* is typed and context-aware: in command fields it is shell-quoted, in code fields it becomes a Python literal (repr), and in SQL fields it becomes a properly quoted SQL literal for strings/numbers/booleans/lists. For SQL inputs, text containing a backslash, semicolon, or NUL is refused with input cannot be used in sql. In plain fields (paths, args, subjects, bodies, etc.) input.* is inserted as raw text. var.* and xcom.* are always inserted literally in every field, so use care when composing shell or SQL text from them.",
      bullets: [
        "Sensitive inputs are masked as *** in the attempt log and rendered as quoted values for the operator. Secrets shorter than 4 characters are masked only when they are the whole trimmed line.",
        "File inputs render as their saved file path.",
        "string[] renders as space-separated shell-quoted words in commands, a Python list in code, and comma-separated SQL literals in SQL. number[] renders space-separated in commands and comma-separated in SQL.",
      ],
      example: {
        title: "SQL input is quoted for you",
        description:
          "With input.region = \"O'Brien\", the SQL field SELECT * FROM orders WHERE region = {{ input.region }} becomes a safe SQL string literal.",
        language: "sql",
        code: "SELECT count(*) AS rows FROM orders WHERE region = {{ input.region }}",
      },
    },
    {
      title: "Centralized Variables resolve after task-local variables",
      body:
        "{{ var.<key> }} resolves in this order: a task-local variable in the Inputs drawer, a team-scoped centralized Variable for a team the run's triggering identity belongs to, then a Global centralized Variable. Keys match [A-Za-z_][A-Za-z0-9_]* and are managed on the Variables page. A missing key fails with variable missing: <name>. Existing tasks with task-local variables keep their value because task-local always wins.",
      bullets: [
        "Python and Python Branch nodes can call taskops.variable(\"KEY\") to read the same value at runtime with the same precedence: task-local first, then team-scoped, then Global.",
        "taskops.variable(\"KEY\", default=\"/tmp\") returns the default when the key is missing; without a default it raises KeyError and fails the script.",
        "Secret centralized Variables are decrypted only in the parent process, registered with the log masker, and rendered as *** in log previews while the operator still receives the real value. Secrets shorter than 4 characters (`_REDACT_MIN = 4`) are masked only when they are the whole trimmed line, not when embedded in a longer line.",
        "Team-scoped values win over Global values, so UAT and Prod teams can keep different endpoints under the same key.",
      ],
      example: {
        title: "Read a centralized Variable in Python",
        language: "python",
        code: 'import taskops\nroot = taskops.variable("REPORT_ROOT")\nbucket = taskops.variable("MISSING_BUCKET", default="sandbox")\nprint("root", root, bucket)',
      },
    },
    {
      title: "Built-in date and run macros are read-only and deterministic",
      body:
        "Every templateable field can use built-in date macros ({{ ds }}, {{ ds_nodash }}, {{ yesterday_ds }}, {{ yesterday_ds_nodash }}, {{ tomorrow_ds }}, {{ tomorrow_ds_nodash }}, {{ ts }}, {{ ts_nodash }}) and run metadata ({{ run.id }}, {{ run.dag_id }}, {{ run.dag_name }}, {{ run.trigger_type }}, {{ run.logical_date }}, {{ run.timezone }}) without defining a variable. The anchor is run.scheduled_for when present (scheduled runs), otherwise run.created_at (manual, debug, and dry-run runs), converted to the task's schedule timezone when it is a valid IANA zone and Asia/Macau otherwise. Clear re-runs on a later day still expand to the original scheduled date.",
      bullets: [
        "Macros are read-only: there is no arbitrary Jinja2 syntax, expressions, or arithmetic filters such as {{ ds | add_days(1) }}.",
        "An unknown field such as {{ run.unknown }} fails the node cleanly with unknown run macro: run.unknown.",
        "Macro values are inserted literally in every field. In SQL fields a value containing a backslash, semicolon, or NUL is refused, for example macro cannot be used in sql: run.dag_name.",
        "Python, Python Branch, Python Sensor, and plugins also receive ds, ds_nodash, yesterday_ds, yesterday_ds_nodash, tomorrow_ds, tomorrow_ds_nodash, ts, ts_nodash, logical_date, timezone, trigger_type, and dag_name in TASKOPS_CONTEXT_JSON and taskops.get_context().",
      ],
      example: {
        title: "Use the logical date and run id in Bash, SQL, and Python",
        language: "bash",
        code:
          "echo \"run={{ run.id }} date={{ ds }} tz={{ run.timezone }}\"\n" +
          "psql -c \"SELECT * FROM events WHERE day = '{{ ds }}'\"\n" +
          "python -c \"import taskops; print(taskops.get_context()['ds'])\"",
      },
    },
    {
      title: "XCom is visible only to direct children",
      body:
        "Only a node with a direct edge from the producer can read its XCom keys. A grandchild or sibling cannot read it with {{ xcom.* }}; pass the value along by having the middle node publish its own XCOM line or use TASKOPS_XCOM_JSON in Python. Python operators can read the typed object directly: os.environ['TASKOPS_XCOM_JSON'] is a JSON object keyed by direct parent node id; TASKOPS_DOWNSTREAM_IDS is a JSON array of direct child node ids.",
      bullets: [
        "In Python: import os, json; upstream = json.loads(os.environ[\"TASKOPS_XCOM_JSON\"]); rows = upstream[\"load\"][\"rows\"].",
        "In plugins: taskops.get_xcom() returns all direct-parent values; taskops.get_xcom('load', 'rows') returns one value.",
        "The task input syntax is input.<name> on every node; Start holds the input definitions.",
      ],
      example: {
        title: "Read upstream XCom in Python",
        language: "python",
        code: 'import json, os\nupstream = json.loads(os.environ["TASKOPS_XCOM_JSON"])\nprint("rows:", upstream["load"]["rows"])\nprint(\'XCOM {"copied_rows": \' + str(upstream["load"]["rows"]) + "}")',
      },
    },
  ],
};

const TRIGGER_RULE_ROWS: readonly TriggerRuleGuideRow[] = [
  {
    rule: "all_success",
    label: "All upstream succeeded (default)",
    behavior: triggerRuleDescription("all_success"),
    whenItRuns: "Every direct upstream node ended in success.",
    whenItSkips:
      "Any direct upstream failed or was cancelled (including an unselected branch path or a soft_fail timeout) — this node is cancelled and cancellation propagates.",
  },
  {
    rule: "none_failed_min_one_success",
    label: "None failed, at least one succeeded (branch join)",
    behavior: triggerRuleDescription("none_failed_min_one_success"),
    whenItRuns:
      "No direct upstream failed and at least one succeeded. Cancelled parents are treated as unselected branch paths or soft_fail-skipped waits.",
    whenItSkips:
      "Any direct upstream failed, or all direct upstream nodes were cancelled.",
  },
  {
    rule: "all_done",
    label: "All upstream finished",
    behavior: triggerRuleDescription("all_done"),
    whenItRuns:
      "Runs once every direct upstream reaches a terminal state (success, failed, or cancelled), whatever the outcome.",
    whenItSkips: "Never skipped for upstream failure or cancellation; waits until all direct parents are terminal.",
  },
];

export const TRIGGER_RULES_GUIDE: TriggerRulesGuideSection = {
  id: "trigger-rules",
  anchor: "trigger-rules",
  title: "Trigger rules",
  summary:
    "How a node decides whether to run, wait, or cancel based on its direct upstream nodes — including branch joins and soft_fail waits.",
  rules: TRIGGER_RULES.map((rule) => {
    const row = TRIGGER_RULE_ROWS.find((item) => item.rule === rule);
    if (!row) throw new Error(`missing trigger rule guide row: ${rule}`);
    return row;
  }),
  topics: [
    {
      title: "How evaluation works",
      body:
        "A node waits until every direct upstream node is terminal (success, failed, or cancelled), then reads only those direct parents' persisted states. A node with no upstream always runs. Trigger rules never race because the decision is deterministic from the parent states.",
      bullets: [
        "A run is failed if any node failed, even when an all_done tail later succeeds. A run whose only cancellations are unselected branch paths or soft_fail-skipped waits still succeeds.",
        "An already-doomed node can be cancelled before all parents finish: all_success is doomed by any terminal non-success parent, and none_failed_min_one_success by any failed parent. all_done always waits.",
      ],
    },
    {
      title: "Branch join with a soft_fail wait or sensor",
      body:
        "Put none_failed_min_one_success on the join node. A Wait or Sensor with Soft fail on timeout marks its attempt cancelled (failure_cause timeout) when its Advanced timeout_seconds expires: the attempt is semantically skipped rather than failed, and its stored status is cancelled. As long as another direct upstream succeeded, the join runs. Use all_done for cleanup or notification nodes that must run after failures too.",
      bullets: [
        "soft_fail on a sensor or Wait only changes the timeout outcome (cancelled instead of failed); it does not change the timeout deadline itself.",
        "Branch, SQL Branch, and Python Branch mark unselected children cancelled; join them with none_failed_min_one_success.",
        "A single branch path with all_success stays cancelled when its parent is cancelled — that is the default and usually what you want outside joins.",
      ],
      example: {
        title: "Join a fast path and a soft-fail sensor",
        description:
          "Use the Trigger rule dropdown on the join node and keep soft_fail on the sensor. If the sensor times out, its attempt is cancelled and the join still runs because the fast path succeeded.",
        language: "json",
        code: '{\n  "nodes": [\n    { "id": "fast", "operator": "bash", "config": { "command": "echo ready" } },\n    { "id": "sensor", "operator": "sql_sensor", "config": { "sql": "SELECT 1", "timeout_seconds": 600, "soft_fail": true } },\n    { "id": "join", "operator": "empty", "trigger_rule": "none_failed_min_one_success" }\n  ],\n  "edges": [\n    { "source": "fast", "target": "join" },\n    { "source": "sensor", "target": "join" }\n  ]\n}',
      },
    },
    {
      title: "Cleanup after a failure",
      body:
        "Use all_done on a notification or cleanup node so it runs after its direct upstreams finish even if one failed. The run still records failure, but the tail gets to send the alert or release resources.",
      example: {
        title: "Always send the failure notice",
        language: "json",
        code: '{\n  "id": "alert",\n  "operator": "send_email",\n  "trigger_rule": "all_done",\n  "config": { "smtp_connection": "ops", "to": "ops@example.com", "subject": "Task finished" }\n}',
      },
    },
  ],
};

export const GLOBAL_GUIDE_SECTIONS = [
  {
    id: "advanced",
    anchor: ADVANCED_SETTINGS_GUIDE.anchor,
    title: ADVANCED_SETTINGS_GUIDE.title,
    summary: ADVANCED_SETTINGS_GUIDE.summary,
  },
  {
    id: "placeholders",
    anchor: PLACEHOLDERS_GUIDE.anchor,
    title: PLACEHOLDERS_GUIDE.title,
    summary: PLACEHOLDERS_GUIDE.summary,
  },
  {
    id: "trigger-rules",
    anchor: TRIGGER_RULES_GUIDE.anchor,
    title: TRIGGER_RULES_GUIDE.title,
    summary: TRIGGER_RULES_GUIDE.summary,
  },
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
/* Built-in operators                                                  */
/* ------------------------------------------------------------------ */

export const OPERATOR_GUIDE: Record<NodeOperator, OperatorGuideEntry> = {
  start: {
    id: "start",
    label: operatorLabel("start"),
    category: "control",
    builtin: true,
    kind: "control",
    summary:
      "The Start node opens every run and holds the task's input definitions. It runs inline and succeeds immediately; it has no config, timeout, retries, environment, trigger rule, or XCom output.",
    params: [],
    templateFields: [],
    examples: [
      {
        title: "Use an input defined on Start",
        description:
          "Open the Inputs drawer from the Design toolbar and add an input named region on Start. Downstream nodes then read it with {{ input.region }}.",
        language: "bash",
        code: 'echo "Loading region {{ input.region }}"',
      },
    ],
    rules: [
      {
        title: "Inputs and variables live in the Inputs drawer",
        body:
          "Start holds the task input fields (string, select, number, boolean, file, string[], number[]) and the task stays together with its variables. Usually a task has exactly one Start node; every formal run evaluates it first when it has no upstream. Input values are supplied when the task is triggered and can be required, defaulted, sensitive, or limited to options.",
        bullets: [
          "Inputs are referenced as {{ input.<name> }} (singular). Variables are {{ var.<name> }}.",
          "Start is protected on the canvas: it cannot be deleted like other nodes.",
        ],
      },
    ],
    advancedNotes: [
      "Start is an inline control node: the Advanced tab has no timeout, retries, environment, or XCom switch.",
      "Edit inputs and task variables from the Inputs drawer, not from the Advanced tab.",
    ],
    xcom: { supported: false, note: "Start publishes no XCom output.", keys: [] },
  },

  empty: {
    id: "empty",
    label: operatorLabel("empty"),
    category: "control",
    builtin: true,
    kind: "control",
    summary:
      "Empty succeeds immediately as a join point, terminal anchor, or no-op placeholder. It has no configuration and is evaluated inline.",
    params: [],
    templateFields: [],
    examples: [
      {
        title: "Branch join with an Empty node",
        description:
          "Connect both branch paths to Empty and set its trigger rule to None failed, at least one succeeded so the join runs when one path is skipped.",
        language: "json",
        code: '{\n  "id": "join",\n  "operator": "empty",\n  "trigger_rule": "none_failed_min_one_success"\n}',
      },
    ],
    rules: [
      {
        title: "Use it to give a trigger rule a home",
        body:
          "Empty carries a Trigger rule like any non-start node and accepts multiple incoming edges, so it is the natural join or cleanup anchor when you want the graph to converge without running real work. It succeeds regardless of its own work (there is none).",
        bullets: [
          "A node with no parents always runs; root Empty nodes simply succeed.",
          "More than one Empty node may appear on the canvas.",
          "Unlike executable nodes, Empty takes no connection seat and no slot time.",
        ],
      },
    ],
    advancedNotes: [
      "Empty is an inline control node: no timeout, retries, environment, or XCom output.",
      "Configure its Trigger rule on the Config tab.",
    ],
    xcom: { supported: false, note: "Empty publishes no XCom output.", keys: [] },
  },

  branch: {
    id: "branch",
    label: operatorLabel("branch"),
    category: "control",
    builtin: true,
    kind: "branch",
    summary:
      "Compare one field from a direct upstream node's shared XCom output with a typed target and follow the outgoing edge labeled true or false.",
    params: [
      {
        name: "left_node",
        label: "Value from",
        required: true,
        summary: "Direct upstream node id whose shared XCom value is read.",
        details: [
          "The upstream node must have Share output (XCom) enabled and must be connected upstream of this Branch node.",
          "Reading a non-parent or a node without XCom is flagged in the inspector and fails validation/execution.",
        ],
      },
      {
        name: "left_field",
        label: "Output field",
        required: true,
        summary: "XCom key to read from the upstream node, for example row_count or ok.",
        details: ["Must match [A-Za-z_][A-Za-z0-9_]*. A missing key or null value fails the attempt; it does not take the false edge."],
      },
      {
        name: "op",
        label: "Condition",
        summary: "Comparison operator applied as Left op Right.",
        details: ["One of ==, !=, >, >=, <, <=."],
      },
      {
        name: "right_kind",
        label: "Target type",
        summary: "Type of the target value: number, string, or bool.",
        details: ["The left XCom value keeps its JSON type; both sides must have the same kind or the attempt fails with a type mismatch."],
      },
      {
        name: "right",
        label: "Target",
        required: true,
        summary: "Literal value to compare against, typed by right_kind.",
        details: ["Booleans support only == and !=; numeric and string comparisons support all six operators."],
      },
    ],
    templateFields: [],
    examples: [
      {
        title: "Follow a numeric comparison",
        description:
          "Upstream load publishes XCOM {\"rows\": 42}. This Branch takes the true edge when rows >= 10, otherwise the false edge.",
        language: "json",
        code: '{\n  "left_node": "load",\n  "left_field": "rows",\n  "op": ">=",\n  "right_kind": "number",\n  "right": 10\n}',
      },
    ],
    rules: [
      {
        title: "Exactly two outgoing edges: true and false",
        body:
          "Branch is a control node evaluated inline. It requires exactly two outgoing connections labeled true and false; validation refuses anything else. The matching edge runs and the other child is cancelled. Its decision is stored on the attempt as selected_edge.",
        bullets: [
          "JSON true/false, numbers, and strings keep their type. 1 is a number, not a bool, and \"true\" is a string, not a bool.",
          "Type mismatch, missing field, null, or an unknown upstream fails the node instead of silently choosing false.",
          "The upstream must have Share output (XCom) on; ordinary stdout is not enough.",
        ],
      },
    ],
    advancedNotes: [
      "Branch is an inline control node: no timeout, retries, environment, or XCom output.",
      "Make sure the upstream node you read from has Share output (XCom) enabled in its Advanced tab.",
    ],
    xcom: { supported: false, note: "Branch reads upstream XCom but publishes no output of its own.", keys: [] },
  },

  short_circuit: {
    id: "short_circuit",
    label: operatorLabel("short_circuit"),
    category: "control",
    builtin: true,
    kind: "branch",
    summary:
      "Evaluate a condition (upstream XCom value, rendered template, or read-only SQL). When it is false, succeed and skip every downstream node so the run finishes success without a failure alert.",
    params: [
      {
        name: "mode",
        label: "Condition mode",
        type: "select",
        summary: "xcom (default), template, or sql.",
        details: [
          "xcom and template are evaluated inline on the control lane with no child process, slot, timeout, or retries.",
          "sql runs as an executable node with a child process, connection seat, timeout_seconds, and retries.",
        ],
      },
      {
        name: "upstream_node_id",
        label: "Upstream node",
        summary: "xcom mode: direct upstream node id whose shared XCom value is read.",
        details: ["Must be a direct parent with Share output (XCom) enabled; an ancestor or unrelated node is rejected."],
      },
      {
        name: "key",
        label: "XCom key",
        summary: "xcom mode: XCom key to read; must match [A-Za-z_][A-Za-z0-9_]*.",
        details: ["A missing key, null value, or type mismatch fails the attempt; it does not silently short-circuit."],
      },
      {
        name: "comparator",
        label: "Comparator",
        summary: "xcom: truthy, equals, not_equals, gt, gte, lt, lte, contains. template: truthy, equals, not_equals, non_empty.",
        details: [
          "xcom comparisons reuse Branch's typed rules: booleans support only equals and not_equals, numbers compare numerically, strings compare lexicographically or by substring for contains.",
          "Template values are text. truthy treats empty, 0, false, no, off, null, and none as false; every other non-empty value is true.",
        ],
      },
      {
        name: "template",
        label: "Value template",
        summary: "template mode: rendered before comparison.",
        details: ["Supports {{ var.* }}, {{ input.* }}, {{ xcom.* }}, and built-in date macros such as {{ ds }}."],
      },
      {
        name: "value",
        label: "Compare value",
        summary: "Expected value for equals, not_equals, gt, gte, lt, lte, or contains.",
        details: ["Templateable. In xcom mode it is converted to the upstream value's type (true/false for booleans, a number for numbers, exact text for strings)."],
      },
      {
        name: "data_source",
        label: "Data source",
        type: "connection",
        required: true,
        summary: "sql mode: saved Data Source connection (Team Scope applies).",
        details: ["Only sql mode registers a data source reference for Team Scope, delete protection, export, import, and clone."],
      },
      {
        name: "sql",
        label: "SQL",
        type: "text",
        required: true,
        summary: "sql mode: one read-only result statement (SELECT or similar).",
        details: [
          "Write keywords (INSERT, UPDATE, DELETE, DDL) and SELECT INTO are refused; multi-statement SQL is refused.",
          "Supports templates; input.* is rendered as a SQL literal.",
        ],
      },
      {
        name: "check_mode",
        label: "Check mode",
        type: "select",
        summary: "sql mode: truthy (default) or row_exists.",
        details: [
          "truthy continues when the first row exists and every value is truthy; row_exists continues on any returned row.",
          "A falsy result or zero rows short-circuits instead of failing.",
        ],
      },
    ],
    templateFields: ["template", "value", "sql"],
    examples: [
      {
        title: "Continue only when loading is enabled",
        description:
          "Template mode renders the task-local or centralized variable before comparing it.",
        language: "json",
        code: '{\n  "mode": "template",\n  "template": "{{ var.run_enabled }}",\n  "comparator": "truthy"\n}',
      },
      {
        title: "Continue when an upstream batch is non-empty",
        description:
          "xcom mode reads rows from the direct upstream load node; 0 skips every downstream node without failing the run.",
        language: "json",
        code: '{\n  "mode": "xcom",\n  "upstream_node_id": "load",\n  "key": "rows",\n  "comparator": "gt",\n  "value": "0"\n}',
      },
      {
        title: "Continue only when a read-only SQL check finds work",
        description:
          "sql mode uses the SQL Check guard; zero rows or a falsy first row short-circuits gracefully.",
        language: "json",
        code: '{\n  "mode": "sql",\n  "data_source": "warehouse",\n  "sql": "SELECT count(*) > 0 FROM orders WHERE status = \'pending\'",\n  "check_mode": "truthy"\n}',
      },
    ],
    rules: [
      {
        title: "Graceful downstream skip",
        body:
          "When the condition is true every direct downstream node stays selected. When it is false the Short Circuit node itself succeeds with selected_nodes = [], existing branch-skip propagation cancels downstream nodes as a normal skip (never a failure), and the Run finishes success so no failure alert fires.",
        bullets: [
          "Downstream nodes with all_done still execute after a short-circuit, matching Airflow trigger-rule semantics, including through a skipped path.",
          "A join reachable from another successful branch with none_failed_min_one_success still runs; a default all_success join cancels.",
          "With Share output (XCom) on, success publishes proceed = true when the run continues and false when downstream is skipped.",
        ],
      },
      {
        title: "Modes and execution lanes",
        body:
          "xcom and template run on the inline control lane (no child process, lease, slot, timeout, retries, or environment). sql runs as an executable node in a child process with a connection seat, timeout_seconds, max_retries, and retry_delay_seconds.",
        bullets: [
          "xcom reads a direct parent's shared XCom value and reuses Branch's safe typed comparison rules; missing keys, null values, and type mismatches fail without retry.",
          "sql reuses the SQL Check / SQL Export read-only guard and truthy/row_exists parser; write statements and SELECT INTO are rejected deterministically.",
          "No arbitrary Python eval() expressions are supported; use Python Branch for arbitrary Python code.",
        ],
      },
    ],
    advancedNotes: [
      "xcom and template modes run inline: there is no timeout, retry, or Environment block. SQL mode is executable and adds timeout_seconds, max_retries, retry_delay_seconds, and retry_exponential_backoff.",
      "Share output (XCom): supported in every mode. On success publishes proceed (boolean): true continues downstream, false skips every downstream node.",
      "SQL mode enforces Team Scope and blocks Data Source deletion with HTTP 409 while any live version references it.",
    ],
    xcom: {
      supported: true,
      note: "On success publishes proceed (true continues, false skips downstream); stored when Share output is on.",
      keys: ["proceed"],
    },
  },

  bash: {
    id: "bash",
    label: operatorLabel("bash"),
    category: "script",
    builtin: true,
    kind: "standard",
    summary:
      "Run a shell command on the worker with bash -lc. Stdout and stderr share the attempt log, and XCOM lines printed to stdout can be shared downstream.",
    params: [
      {
        name: "command",
        label: "Command",
        type: "text",
        required: true,
        summary: "Shell command passed to bash -lc.",
        details: ["Supports {{ input.* }}, {{ var.* }}, and {{ xcom.* }} templates. input.* values are shell-quoted."],
      },
    ],
    templateFields: ["command"],
    examples: [
      {
        title: "Publish rows and a file name via XCom",
        description:
          "Print a valid XCOM line with echo or printf, then turn on Share output (XCom) in the Advanced tab so children can read {{ xcom.count.rows }}.",
        language: "bash",
        code: "echo 'XCOM {\"rows\": 42, \"file\": \"report.csv\"}'\n# or: printf '%s\\n' 'XCOM {\"rows\": 42, \"file\": \"report.csv\"}'\necho \"Wrote report.csv\"",
      },
      {
        title: "Use node environment variables",
        language: "bash",
        code: 'echo "Loading {{ input.region }} into $STAGE"\nexport STAGE=staging',
      },
    ],
    rules: [
      {
        title: "Process, output, and safety",
        body:
          "Bash runs as its own process group with standard output and error merged into the attempt log. Cancel or timeout kills the whole process group. The process receives a small baseline environment plus the node's Environment variables (Advanced) and does not receive connection credentials or the credential key. Resource limits apply to memory, open files, file size, and CPU.",
        bullets: [
          "Without keep_working_directory, the command runs in a temporary folder deleted when the attempt ends. With it on, the command runs in the persistent {OPERATOR_WORKDIR_ROOT}/{task_id}/{node_id} folder.",
          "Bash receives TASKOPS_RUN_DIR pointing at the run's shared file folder. Files written there appear in the run page's Artifacts tab at /runs/:id and stay until RUN_HISTORY_RETENTION_DAYS purges the run.",
          "A non-zero exit code fails the attempt; a timeout fails it with failure_cause timeout and is never retried.",
          "XCOM lines must start with XCOM and a space, followed by one JSON object per line. Any stdout line counts, whether printed with echo or printf; printf is not required. See the Advanced tab for the exact size and type limits.",
        ],
      },
    ],
    advancedNotes: [
      "Environment & working directory: supported. env accepts KEY=value per line, and keep_working_directory persists {OPERATOR_WORKDIR_ROOT}/{task_id}/{node_id}.",
      "timeout_seconds and max_retries apply. A timeout is not retried; transient non-zero failures can be retried.",
      "Share output (XCom): supported. Any stdout line starting with XCOM {json} is published when Share output is on; use echo or printf.",
    ],
    xcom: {
      supported: true,
      note: "Any stdout line starting with XCOM followed by a JSON object is parsed when the node succeeds with Share output on; print it with echo or printf.",
      keys: ["any key your command prints as XCOM {...} (max 32 keys, 4096 characters each)"],
    },
  },

  python: {
    id: "python",
    label: operatorLabel("python"),
    category: "script",
    builtin: true,
    kind: "standard",
    summary:
      "Run Python inline in an isolated interpreter, or run a .py script mounted under PYTHON_SCRIPTS_DIR. Publishes XCOM lines and receives direct-parent XCom through environment variables.",
    params: [
      {
        name: "mode",
        label: "Execution mode",
        type: "select",
        summary: "Inline code or Script file.",
        details: ["Default inline. A legacy config that only carries a path key is refused; choose Script file explicitly."],
      },
      {
        name: "code",
        label: "Code",
        type: "text",
        summary: "Inline Python source, shown when mode is inline.",
        details: [
          "Runs in a separate python -I interpreter with source fed through stdin; syntax is pre-checked before the process starts.",
          "Supports templates; input.* is rendered as a Python literal.",
          "Call taskops.variable(\"KEY\") to read a task-local or centralized Variable at runtime (task-local first, then Team, then Global); taskops.variable(\"KEY\", default=...) returns a fallback when missing.",
          "Print XCOM {json} lines (or use taskops.push_xcom) to publish outputs.",
        ],
      },
      {
        name: "script",
        label: "Script file",
        type: "string",
        summary: "Relative path to a .py file under PYTHON_SCRIPTS_DIR, shown when mode is file.",
        details: [
          "In Script file mode the designer queries read-only GET /operators/scripts to list discovered .py files in a searchable picker while still accepting manual or templated paths (for example jobs/{{ input.script }}.py).",
          "Absolute paths, .. segments, non-.py files, missing files, and symlinks escaping the script root are refused before start.",
          "Example: etl/daily_sync.py. The script folder is importable from the script.",
        ],
      },
      {
        name: "args",
        label: "Arguments",
        type: "string[]",
        summary: "Script CLI arguments, one per line, shown when mode is file.",
        details: ["Each line is one argv item and supports {{ var }}, {{ input }}, and {{ xcom }} templates."],
      },
      {
        name: "keep_working_directory",
        label: "Keep working directory",
        type: "boolean",
        summary: "Keep this node's working folder on disk under {OPERATOR_WORKDIR_ROOT}/{task_id}/{node_id}.",
        details: ["Off uses a temporary folder deleted when the attempt ends. The Environment block in Advanced also exposes this checkbox and env variables."],
      },
    ],
    templateFields: ["code", "script", "args[]"],
    examples: [
      {
        title: "Read upstream XCom and publish a result",
        language: "python",
        code: 'import json, os\nupstream = json.loads(os.environ["TASKOPS_XCOM_JSON"])\nrows = upstream["load"]["rows"]\nprint("got", rows, "rows")\nprint(\'XCOM {"total": \' + str(int(rows) * 2) + "}")',
      },
      {
        title: "Mounted script with arguments",
        description:
          "Set Execution mode to Script file, script etl/daily.py, and one argument per line.",
        language: "text",
        code: "etl/daily.py\n--date\n{{ var.run_date }}\n--region\n{{ input.region }}",
      },
    ],
    rules: [
      {
        title: "Environment injected for Python nodes",
        body:
          "Python, Python Branch, Python Sensor, and plugins receive TASKOPS_XCOM_JSON (direct parents' typed XCom values as JSON), TASKOPS_DOWNSTREAM_IDS (direct child node ids as JSON), TASKOPS_RUN_DIR (the run's shared file folder), and TASKOPS_CONTEXT_JSON (run_id, dag_id, attempt_id, node_id, mode, workdir, run_dir, attempt, retry_index, ds, ds_nodash, yesterday_ds, yesterday_ds_nodash, tomorrow_ds, tomorrow_ds_nodash, ts, ts_nodash, logical_date, timezone, trigger_type, dag_name). Node env can override TASKOPS_XCOM_JSON and TASKOPS_DOWNSTREAM_IDS. TASKOPS_RUN_DIR is injected after node env and cannot be overridden. TASKOPS_CONTEXT_JSON is always injected after node env and cannot be overridden. The taskops SDK is importable for get_connection, get_context, get_xcom, push_xcom, and variable.",
        bullets: [
          "A Python exception or non-zero exit fails the attempt; syntax errors are refused before the interpreter starts with only a line number (no source text) in the log.",
          "Cancel and timeout kill the process group. Memory, file size, open-file, and CPU limits apply; a limit failure reports resource limit exceeded.",
          "Use keep_working_directory to persist files across retries and runs; without it the folder is removed when the attempt finishes.",
        ],
      },
    ],
    advancedNotes: [
      "Environment & working directory: supported. Set env as KEY=value lines and/or turn on keep_working_directory; the folder is {OPERATOR_WORKDIR_ROOT}/{task_id}/{node_id} when kept.",
      "timeout_seconds and max_retries apply. Syntax/template errors and timeouts are not retried; runtime exceptions follow the retry policy.",
      "Share output (XCom): supported. Print XCOM {json} lines or call taskops.push_xcom(...) when Share output is on.",
    ],
    xcom: {
      supported: true,
      note: "Prints XCOM lines to stdout (or taskops.push_xcom). Direct-parent values are also available in TASKOPS_XCOM_JSON.",
      keys: ["any key printed as XCOM {...} or passed to taskops.push_xcom(...)"],
    },
  },

  python_branch: {
    id: "python_branch",
    label: operatorLabel("python_branch"),
    category: "script",
    builtin: true,
    kind: "branch",
    summary:
      "Run Python inline or from a mounted script and select direct downstream nodes by printing one BRANCH marker with a JSON node id or list of node ids.",
    params: [
      {
        name: "mode",
        label: "Execution mode",
        type: "select",
        summary: "Inline code or Script file.",
      },
      {
        name: "code",
        label: "Code",
        type: "text",
        summary: "Inline Python source used in inline mode.",
        details: ["Supports templates. Print a BRANCH line to choose children and optional XCOM lines to share values."],
      },
      {
        name: "script",
        label: "Script file",
        type: "string",
        summary: "Relative .py path under PYTHON_SCRIPTS_DIR used in file mode.",
        details: [
          "The designer offers a searchable read-only picker populated from GET /operators/scripts while keeping manual and templated path input enabled.",
        ],
      },
      {
        name: "args",
        label: "Arguments",
        type: "string[]",
        summary: "One CLI argument per line in file mode; supports templates.",
      },
      {
        name: "keep_working_directory",
        label: "Keep working directory",
        type: "boolean",
        summary: "Persist this node's working folder under {OPERATOR_WORKDIR_ROOT}/{task_id}/{node_id}.",
      },
    ],
    templateFields: ["code", "script", "args[]"],
    examples: [
      {
        title: "Select one or several downstream nodes",
        description:
          "Print exactly one BRANCH line. A JSON string selects one direct child, a JSON list selects several in parallel, and [] skips every child.",
        language: "python",
        code: 'import json\nchosen = ["load_a", "load_b"]\nprint("BRANCH " + json.dumps(chosen))\nprint(\'XCOM {"selected": \' + str(len(chosen)) + "}")',
      },
      {
        title: "Choose one child from a value",
        language: "python",
        code: 'ready = True\nprint(\'BRANCH "load_users"\' if ready else \'BRANCH "load_archive"\')',
      },
    ],
    rules: [
      {
        title: "BRANCH contract and selection semantics",
        body:
          "python_branch is an executable Python node (not an inline control node): it has a process, timeout, retries, environment, and XCom like any Python node. It prints one BRANCH marker; the last marker wins. Every selected id must be a direct downstream node id. Unselected children become cancelled. A non-direct id, unknown id, invalid JSON, or missing BRANCH marker fails the attempt without retry.",
        bullets: [
          "A code error, non-zero exit, timeout, or cancel follows normal Python node behavior.",
          "A normal XCOM line can still publish values to the selected children.",
          "It connects like a single-output node with any number of downstream edges, not with true/false edge labels.",
        ],
      },
    ],
    advancedNotes: [
      "Environment & working directory: supported (env and keep_working_directory, same behavior as Python).",
      "timeout_seconds and max_retries apply; branch-selection errors and timeouts are not retried.",
      "Share output (XCom): supported. Print XCOM lines in addition to the BRANCH line.",
    ],
    xcom: {
      supported: true,
      note: "Publishes XCOM lines like a Python node while selecting direct children with the BRANCH line.",
      keys: ["any key printed as XCOM {...}"],
    },
  },

  sql_execute: {
    id: "sql_execute",
    label: operatorLabel("sql_execute"),
    category: "sql",
    builtin: true,
    kind: "standard",
    summary:
      "Run SQL against a Data Source. By default one statement runs per attempt, in a transaction; multi-statement mode and autocommit are mutually exclusive, and fetch_mode can publish a scalar or first row as XCom.",
    params: [
      {
        name: "data_source",
        label: "Data source",
        type: "connection",
        required: true,
        summary: "Saved Data Source connection.",
        details: ["Takes one connection seat while executing; if the connection's concurrency limit is full the node waits and the wait counts against timeout_seconds."],
      },
      {
        name: "sql",
        label: "SQL",
        type: "text",
        required: true,
        summary: "SQL text to execute.",
        details: ["Supports templates. By default the SQL scanner allows exactly one statement; comments and quoted strings are handled."],
      },
      {
        name: "fetch_mode",
        label: "Publish result",
        type: "select",
        summary: "Whether to publish a result value: none (default), scalar, or first_row.",
        details: [
          "none publishes nothing. scalar publishes the first column of the first row of the last result set under XCom key scalar. first_row publishes that row as a JSON object string under key first_row.",
          "An empty result or a result with no rows logs a warning and still succeeds; it publishes nothing.",
          "Only useful when Share output (XCom) is enabled on the node.",
        ],
      },
      {
        name: "allow_multi_statement",
        label: "Allow multiple statements",
        type: "boolean",
        summary: "Run every scanned statement in order inside one transaction; any error rolls the whole batch back.",
        details: ["Mutually exclusive with autocommit. Turning one on in the inspector clears the other; the backend refuses both together."],
      },
      {
        name: "autocommit",
        label: "Autocommit",
        type: "boolean",
        summary: "Switch the connection to autocommit before the first statement, for DDL that cannot run in a transaction (VACUUM, CREATE INDEX CONCURRENTLY).",
        details: [
          "Restores the prior setting before the connection closes. Each statement commits immediately.",
          "Mutually exclusive with allow_multi_statement.",
        ],
      },
    ],
    templateFields: ["sql"],
    examples: [
      {
        title: "Publish a scalar count",
        description:
          "Set Publish result to Scalar and turn on Share output (XCom). Downstream nodes read {{ xcom.count.scalar }}.",
        language: "sql",
        code: "SELECT count(*) AS total_rows FROM orders WHERE status = 'loaded'",
      },
      {
        title: "Multi-statement batch in one transaction",
        description: "Enable Allow multiple statements and leave Autocommit off. Any error rolls back all statements.",
        language: "sql",
        code: "DELETE FROM staging_orders;\nINSERT INTO staging_orders SELECT * FROM orders WHERE created_at >= CURRENT_DATE;",
      },
      {
        title: "Autocommit DDL",
        description: "Enable Autocommit for statements that require their own transaction; keep Allow multiple statements off.",
        language: "sql",
        code: "CREATE INDEX CONCURRENTLY idx_orders_status ON orders (status)",
      },
    ],
    rules: [
      {
        title: "allow_multi_statement and autocommit are mutually exclusive",
        body:
          "With allow_multi_statement off, SQL Execute accepts a single statement and refuses a second one. With it on, all scanned statements run in order in one transaction and any error rolls the entire batch back. With autocommit on, each statement commits immediately, so the one-transaction guarantee cannot hold — enabling both is refused by validation and by the runtime.",
        bullets: [
          "The default (both off) runs one statement and commits once at the end; on error it rolls back.",
          "fetch_mode publishes the last result set produced by the batch when multi-statement is on.",
        ],
      },
      {
        title: "fetch_mode XCom key structure",
        body:
          "scalar wraps the first column of the first fetched row under key scalar. first_row stores a JSON object string under key first_row — downstream {{ xcom.<node_id>.first_row }} is a text value containing JSON, not a nested path lookup. Columns are serialized with strings for dates/decimals; non-finite floats become text. Publishing obeys the standard XCom limits (32 keys, 4096 characters per value) and requires Share output on; a value too large is logged and skipped without failing the statement.",
        bullets: [
          "scalar value: number, boolean, or string. A NULL first column publishes nothing.",
          "Publish XCom is off by default: fetch_mode none does not publish even if Share output is on.",
          "The statement timeout is derived from timeout_seconds where the driver supports it.",
        ],
      },
      {
        title: "Single-statement guard",
        body:
          "The SQL scanner splits statements while respecting quotes, comments, and PostgreSQL dollar quoting. With Allow multiple statements off, more than one statement fails before connecting. Data-modifying statements are allowed in SQL Execute (unlike the read-only SQL Check, Branch, Export, and Sensor nodes).",
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply. A timeout kills the statement/attempt with failure_cause timeout and is not retried; driver or SQL errors may be retried. Statement timeouts are applied where the driver supports them.",
      "allow_multi_statement and autocommit are mutually exclusive and are configured on the Config tab; fetch_mode controls the XCom keys.",
      "Share output (XCom): supported. Set Publish result to Scalar or First row and turn Share output on; scalar publishes key scalar, First row publishes key first_row.",
      "No Environment block: only the SQL-specific options are shown in Config.",
    ],
    xcom: {
      supported: true,
      note: "Publishes only when fetch_mode is scalar or first_row and Share output is on. An empty result logs a warning and publishes nothing.",
      keys: ["scalar", "first_row (JSON object text)"],
    },
  },

  sql_check: {
    id: "sql_check",
    label: operatorLabel("sql_check"),
    category: "sql",
    builtin: true,
    kind: "standard",
    summary:
      "Run one read-only SQL statement and fail unless the result passes the selected check mode. Failed checks are deterministic and never retried.",
    params: [
      {
        name: "data_source",
        label: "Data source",
        type: "connection",
        required: true,
        summary: "Saved Data Source connection.",
      },
      {
        name: "sql",
        label: "SQL",
        type: "text",
        required: true,
        summary: "One read-only result statement (SELECT or similar).",
        details: [
          "Write keywords (INSERT, UPDATE, DELETE, DDL, etc.) and SELECT INTO are refused. Multi-statement SQL is refused.",
          "Supports templates; input.* is rendered as a SQL literal.",
        ],
      },
      {
        name: "check_mode",
        label: "Check mode",
        type: "select",
        summary: "truthy (default) or row_exists.",
        details: [
          "truthy requires a first row and every value in that row to be truthy; false values fail the check and report the column names.",
          "row_exists requires at least one row; the first column value does not matter.",
        ],
      },
    ],
    templateFields: ["sql"],
    examples: [
      {
        title: "Check a count is greater than zero",
        language: "sql",
        code: "SELECT count(*) > 0 AS ok FROM orders WHERE loaded_at >= CURRENT_DATE",
      },
      {
        title: "Check that today's file record exists",
        description: "Use Row exists; any returned row passes.",
        language: "sql",
        code: "SELECT 1 FROM daily_files WHERE business_date = CURRENT_DATE",
      },
    ],
    rules: [
      {
        title: "Pass/fail and read-only guard",
        body:
          "The query must be exactly one read-only result statement. A query that returns no rows, returns no result set, or fails truthy evaluation ends the attempt with a deterministic failure (retryable = false), so max_retries does not retry it. The first row is always logged before the pass/fail decision. A SQL driver error still follows the normal retry policy.",
        bullets: [
          "On success the operator logs passed, check_mode, and first_row (JSON text) as XCom; they are stored only when Share output (XCom) is on.",
          "SELECT INTO and mutation keywords are rejected by the shared read-only guard.",
        ],
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply. A failed check is deterministic and never retried; a timeout is not retried.",
      "Share output (XCom): supported. On success the built-in keys are passed, check_mode, and first_row (JSON object text).",
    ],
    xcom: {
      supported: true,
      note: "On success publishes passed, check_mode, and first_row when Share output is on.",
      keys: ["passed", "check_mode", "first_row (JSON object text)"],
    },
  },

  sql_branch: {
    id: "sql_branch",
    label: operatorLabel("sql_branch"),
    category: "sql",
    builtin: true,
    kind: "branch",
    summary:
      "Run one read-only SQL query and route the run either by a boolean first column (true/false labeled edges) or by node ids returned in the first column.",
    params: [
      {
        name: "data_source",
        label: "Data source",
        type: "connection",
        required: true,
        summary: "Saved Data Source connection.",
      },
      {
        name: "sql",
        label: "SQL",
        type: "text",
        required: true,
        summary: "One read-only result statement; templates are supported.",
        details: ["Mutation keywords, SELECT INTO, and multiple statements are refused."],
      },
      {
        name: "mode",
        label: "Branch mode",
        type: "select",
        summary: "boolean (default) or node_id.",
        details: [
          "boolean reads the first column of the first row, parses an Airflow-style boolean, and follows the matching true or false labeled outgoing edge.",
          "node_id reads every row's first column as a direct downstream node id; it needs a text value for every row. Duplicates keep their first position; no rows selects no child.",
        ],
      },
    ],
    templateFields: ["sql"],
    examples: [
      {
        title: "Boolean branch",
        description:
          "Create exactly two outgoing edges labeled true and false. Accepted values: 1/true/t/yes/y/on and 0/false/f/no/n/off (case-insensitive strings).",
        language: "sql",
        code: "SELECT count(*) > 0 AS has_new_data FROM orders WHERE loaded_at >= CURRENT_DATE",
      },
      {
        title: "Node-id branch",
        description:
          "Every returned value must name a direct child node id. This example selects children load_a and load_b in parallel.",
        language: "sql",
        code: "SELECT 'load_a' AS next_node\nUNION ALL\nSELECT 'load_b'",
      },
    ],
    rules: [
      {
        title: "Mode pairing and failures",
        body:
          "boolean mode requires the first column to parse as boolean; an empty result, a value outside the accepted sets (including integers other than 0/1), or an unparseable value fails the attempt without retry. It also requires exactly two outgoing edges labeled true and false; the matching edge runs and the other child is cancelled. node_id mode requires every first-column value to be text and a direct downstream node id; an unknown or non-direct id fails without retry, no rows skips every child, and duplicates keep their first position. SQL driver errors follow the normal retry policy.",
        bullets: [
          "Unselected direct children become cancelled, and a none_failed_min_one_success join can wait for the selected path.",
          "SQL Branch is an executable node: it has timeout_seconds and max_retries in Advanced, but no Environment block and no XCom output switch.",
        ],
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply. Malformed results and timeouts are not retried; driver errors may be.",
      "Share output (XCom): not available for SQL Branch. It only routes the graph; publish values from a downstream or upstream SQL Execute instead.",
    ],
    xcom: { supported: false, note: "SQL Branch routes edges and publishes no XCom output.", keys: [] },
  },

  sql_export: {
    id: "sql_export",
    label: operatorLabel("sql_export"),
    category: "sql",
    builtin: true,
    kind: "standard",
    summary:
      "Export one read-only query to CSV, or several worksheets to XLSX, into the run's shared file folder for downstream transfers and emails.",
    params: [
      {
        name: "data_source",
        label: "Data source",
        type: "connection",
        required: true,
        summary: "Saved Data Source connection.",
      },
      {
        name: "format",
        label: "Format",
        type: "select",
        summary: "csv (one query, one file) or xlsx (one worksheet per sheet query).",
      },
      {
        name: "sql",
        label: "SQL",
        type: "text",
        required: true,
        summary: "CSV only: one read-only result statement.",
        details: ["Mutation keywords, SELECT INTO, and multiple statements are refused. Templates are supported."],
      },
      {
        name: "encoding",
        label: "Encoding",
        type: "select",
        summary: "CSV only: utf-8-sig (UTF-8 with BOM, default) or utf-8.",
      },
      {
        name: "filename_prefix",
        label: "File name prefix",
        type: "string",
        summary: "Optional prefix for the output file name; TaskOps appends the attempt id and extension with no extra separator.",
        details: [
          "Absent (the inspector omits a blank field) produces export-<attempt_id>.csv or .xlsx. Prefix \"report-\" produces report-<attempt_id>.csv; an explicit empty string is refused.",
          "Maximum 120 characters; '.', '..', slashes, backslashes, and NUL are refused.",
          "Supports templates.",
        ],
      },
      {
        name: "sheets",
        label: "Sheets",
        type: "array",
        summary: "XLSX only: list of { name, sql } worksheets, each with one read-only statement.",
        details: [
          "Sheet name: 1 to 31 characters, cannot start or end with an apostrophe, and cannot contain : \\ / ? * [ ] or control characters. Names are unique case-insensitively.",
          "A single sheet with a blank name becomes Sheet1; any other blank sheet name is refused.",
          "Each sheet query supports templates.",
        ],
      },
    ],
    templateFields: ["sql", "filename_prefix", "sheets[].name", "sheets[].sql"],
    examples: [
      {
        title: "Export CSV and hand off via XCom",
        description:
          "Turn on Share output (XCom). Downstream SFTP local_path, HTTP Body file, or Send Email attachments can use {{ xcom.export.output_path }}.",
        language: "sql",
        code: "SELECT order_id, customer, total\nFROM orders\nWHERE created_at >= CURRENT_DATE",
      },
      {
        title: "XLSX with two worksheets",
        description:
          "Set Format to Excel (XLSX), add sheets Orders and Totals, and give each a read-only query.",
        language: "json",
        code: '{\n  "format": "xlsx",\n  "filename_prefix": "daily-",\n  "sheets": [\n    { "name": "Orders", "sql": "SELECT * FROM orders" },\n    { "name": "Totals", "sql": "SELECT sum(total) AS total FROM orders" }\n  ]\n}',
      },
    ],
    rules: [
      {
        title: "Output path and downstream file transfer",
        body:
          "The file is written atomically to the run's shared file folder {OPERATOR_WORKDIR_ROOT}/files/{task_id}/{run_id}. When at least one row is exported, the operator publishes XCom keys row_count, format, output_path, and byte_size (plus sheets for XLSX, a JSON string of [{name,row_count}]). If the query returns zero rows, no file is created; it logs row_count 0, the format, and for XLSX sheets \"[]\", with no output_path. Downstream SFTP (local_path), HTTP (body_source=file, body_file), and Send Email (attachments) resolve paths relative to this same shared run folder — use {{ xcom.<node_id>.output_path }} instead of hardcoding the attempt-id filename. The upstream must have Share output (XCom) on. Values are streamed in batches; numeric and string cells are formatted as text for CSV and as inline strings/numbers for XLSX.",
        bullets: [
          "Read-only guard: one statement per query, no mutation keywords, and no SELECT INTO. Export rejects non-finite numeric values and control characters.",
          "The shared run folder is kept after the run finishes. Open the run page's Artifacts tab at /runs/:id to view and download exported CSV/XLSX files; they stay until the run is purged by RUN_HISTORY_RETENTION_DAYS.",
          "With Share output off, the file is still written and the XCOM line stays in the log, but downstream {{ xcom.* }} references fail with xcom missing.",
          "This operator does not use keep_working_directory; its output location is the run file folder, not the operator cwd.",
        ],
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply. Timeouts and export validation errors are not retried; transient SQL/network errors may be.",
      "Share output (XCom): supported. Publishes row_count, format, output_path, byte_size, and sheets (XLSX) when a file is produced.",
      "No Environment block: file hand-off uses the shared run file folder, not a per-node working directory.",
    ],
    xcom: {
      supported: true,
      note: "Publishes the output file metadata when at least one row is exported; zero rows publishes row_count 0 and no output_path.",
      keys: ["row_count", "format", "output_path", "byte_size", "sheets (XLSX, JSON text)"],
    },
  },

  file_import: {
    id: "file_import",
    label: operatorLabel("file_import"),
    category: "sql",
    builtin: true,
    kind: "standard",
    summary:
      "Import a CSV or XLSX file from the run file folder, or a pinned Run Input file, into an existing database table with parameterized batch inserts in one transaction.",
    params: [
      {
        name: "data_source",
        label: "Data source",
        type: "connection",
        required: true,
        summary: "Saved Data Source connection for the target database (PostgreSQL, MySQL, or Oracle).",
        details: ["Inherits Team Scope, credential encryption, connection seat limits, and the delete 409 guard."],
      },
      {
        name: "source_path",
        label: "Source path",
        type: "string",
        required: true,
        summary: "Relative path inside the run's shared file folder, such as orders.csv.",
        details: [
          "Supports templates such as {{ xcom.export.output_path }} and {{ input.<file_field> }}. Run Input file paths resolve inside this run's pinned input folder.",
          "Absolute paths outside the run folder or this run's pinned input folder, backslashes, drive paths, '..', and symlink escapes are rejected.",
        ],
      },
      {
        name: "file_format",
        label: "File format",
        type: "select",
        summary: "auto (default, inferred from .csv or .xlsx), csv, or xlsx.",
      },
      {
        name: "sheet_name",
        label: "Sheet name",
        type: "string",
        summary: "XLSX only: worksheet name to read. Blank uses the first sheet; an unknown sheet fails without writing.",
      },
      {
        name: "delimiter",
        label: "Delimiter",
        type: "string",
        summary: "CSV only: one-character field separator; default comma.",
        details: ["A literal tab is accepted. Empty, multi-character, CR, LF, and NUL delimiters are refused."],
      },
      {
        name: "encoding",
        label: "Encoding",
        type: "string",
        summary: "CSV text encoding; default utf-8. A UTF-8 BOM from SQL Export is accepted automatically.",
      },
      {
        name: "target_table",
        label: "Target table",
        type: "string",
        required: true,
        summary: "Existing target table as table or schema.table; must match ^[A-Za-z_][A-Za-z0-9_]*(\\.[A-Za-z_][A-Za-z0-9_]*)?$.",
        details: ["Never templated. SQL injection attempts in the table name are refused before connecting; CREATE TABLE and UPSERT/MERGE are out of scope."],
      },
      {
        name: "write_mode",
        label: "Write mode",
        type: "select",
        summary: "append (default) or truncate_insert.",
        details: ["truncate_insert clears the target and inserts in the same transaction; any error rolls the clear and all earlier batches back."],
      },
      {
        name: "column_mapping",
        label: "Column mapping",
        type: "object | string",
        summary: 'Optional JSON object mapping file headers to database columns, for example {"Order ID": "order_id"}.',
        details: [
          "When omitted or empty, the header row is used directly and every header must be a valid SQL column identifier (letters, digits, underscore).",
          "When present, only mapped headers are imported in mapping order; every mapped header must exist, mapped columns must be valid identifiers, and duplicate targets are refused.",
        ],
      },
      {
        name: "batch_size",
        label: "Batch size",
        type: "number",
        summary: "Rows per parameterized batch INSERT; default 1000, clamped to 1..10000.",
      },
      {
        name: "max_rows",
        label: "Max rows",
        type: "number",
        summary: "Safety ceiling for data rows; default 100000. Exceeding it fails the attempt and rolls the whole load back.",
      },
    ],
    templateFields: ["source_path"],
    examples: [
      {
        title: "Round-trip SQL Export CSV into an existing table",
        description:
          "Connect SQL Export → File Import and enable Share output (XCom) on the export. Auto detects .csv from the rendered output_path.",
        language: "json",
        code: '{\n  "data_source": "warehouse",\n  "source_path": "{{ xcom.export.output_path }}",\n  "target_table": "public.orders_import",\n  "write_mode": "append",\n  "batch_size": 1000\n}',
      },
      {
        title: "Import an uploaded XLSX sheet with column mapping",
        description:
          "Define a file input named feed on Start, choose the Orders worksheet, and map its formatted headers to database column names.",
        language: "json",
        code: '{\n  "data_source": "warehouse",\n  "source_path": "{{ input.feed }}",\n  "sheet_name": "Orders",\n  "target_table": "public.orders",\n  "write_mode": "truncate_insert",\n  "column_mapping": "{\\"Order ID\\": \\"order_id\\", \\"Customer\\": \\"customer_name\\"}"\n}',
      },
    ],
    rules: [
      {
        title: "Single-transaction parameterized load",
        body:
          "Every data row is inserted through DB-API parameter placeholders (executemany) in one transaction. Cell values are never interpolated into SQL, so quotes, semicolons, and SQL injection payloads are stored as data or rejected by the database. Any mid-batch database error rolls back every earlier batch and the truncate_insert clear, leaving zero partial rows. The target table must already exist; CREATE TABLE and UPSERT/MERGE conflict clauses are out of scope.",
        bullets: [
          "truncate_insert uses a transactional DELETE FROM before inserting so rollback works on PostgreSQL, MySQL, and Oracle alike.",
          "Headers must be non-empty and unique (case-insensitively); without column_mapping every header must be a valid SQL column identifier. Invalid target_table, mapped columns, headers, or SQL injection attempts are refused before any clear or insert executes.",
          "The file must be a regular file no larger than 64 MiB, and at most max_rows data rows are accepted. CSV rows must match the header column count; XLSX trailing empty cells are padded. Empty CSV cells import as NULL.",
        ],
      },
      {
        title: "Run-folder paths and pinned Run Input files",
        body:
          "Relative source_path resolves inside {OPERATOR_WORKDIR_ROOT}/files/{task_id}/{run_id}, matching SFTP and HTTP run-file rules; a missing file or a symlink pointing outside is refused. After template rendering, an absolute path is accepted only when it resolves inside this run's shared folder or this run's pinned to-input-<run_id>-<token> folder created for {{ input.<file_field> }}. Any other absolute path, '..', backslash, drive prefix, or pinned-folder symlink is rejected. Dry-run validates a static path and file existence, identifiers, mapping, and data source resolution/credentials, but never opens the database or writes rows; a dynamic path is checked at run time. Debug and try-run previews (ctx.preview) read the file, validate mapping and database types/constraints by executing the load inside a transaction that is always rolled back before returning — no DELETE, INSERT, or commit is persisted. The log clearly marks 'preview only' and validates the row count, and target table rows remain untouched (in a preview, XCom rows_imported is the validated row count, not persisted rows). Single-node Try-run uses a fresh empty run_dir, so test files produced earlier in the graph with full-task Debug or a formal run instead.",
        bullets: [
          "CSV supports delimiter (one character, default comma) and encoding (default utf-8); SQL Export's UTF-8 BOM round-trips cleanly. XLSX reads the first worksheet or the named sheet, handles shared and inline strings, numbers, booleans, and sparse cells.",
          "Uploaded Run Input files are temporary for the node attempt and removed when the attempt ends; the XCom source_path records the rendered path.",
        ],
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply. Debug and try-run previews validate the file, mapping, and database types/constraints in a transaction that is always rolled back and never committed, logging 'preview only' / validated rows without changing target data; dry-run validates static existence, identifiers, and connection resolution without opening the database. Cancel, timeout, file/identifier validation errors, sheet errors, and max_rows overflow are deterministic and not retried; transient database errors may be retried.",
      "Share output (XCom): supported. On success auto-publishes rows_imported, target_table, and source_path when Share output is on.",
      "Single-node Try-run starts with a fresh empty run_dir (it can use only its own pinned Run Input files), so test a file_import that consumes files produced earlier in the graph with full-task Debug or a formal run instead.",
      "No Environment block: File Import reads only the run file folder or pinned Run Input files and uses the saved Data Source Team Scope and delete 409 guard.",
    ],
    xcom: {
      supported: true,
      note: "On success publishes rows_imported (integer), target_table, and source_path when Share output is on. In debug/try-run previews the log marks preview only and rows_imported is the validated row count; no rows are persisted.",
      keys: ["rows_imported", "target_table", "source_path"],
    },
  },

  file_compress: {
    id: "file_compress",
    label: operatorLabel("file_compress"),
    category: "files",
    builtin: true,
    kind: "standard",
    summary:
      "Compress files into a ZIP or GZIP archive, or extract a ZIP or GZIP archive inside the shared run file folder, with Zip Slip and archive-size guards.",
    params: [
      {
        name: "action",
        label: "Action",
        type: "select",
        summary: "compress (default) packs source files into one archive; extract unpacks one archive.",
        details: [
          "Extract requires exactly one archive path and refuses glob wildcards.",
        ],
      },
      {
        name: "format",
        label: "Format",
        type: "select",
        summary: "zip (default) or gzip.",
        details: [
          "Python standard library zipfile and gzip only; password-protected ZIP, RAR, and 7z archives are out of scope.",
        ],
      },
      {
        name: "source_paths",
        label: "Source paths",
        type: "string | string[]",
        required: true,
        summary:
          "Compress: one or more relative paths or glob patterns inside the run folder, such as exports/*.xlsx, as a list or comma/newline-separated text. Extract: one archive path.",
        details: [
          "Supports templates such as {{ xcom.export.output_path }}. GZIP compression requires exactly one matched regular file; ZIP accepts one or more and stores clean run-folder-relative member names.",
          "Absolute paths, '..', backslashes, drive prefixes, and symlink components are rejected. Glob patterns match regular files under the run folder only; a glob match that hits a symlink is rejected and fails the attempt rather than being skipped, while hidden paths are skipped.",
        ],
      },
      {
        name: "output_path",
        label: "Output path",
        type: "string",
        required: true,
        summary:
          "Compress: target .zip/.gz archive file. Extract: destination folder (ZIP, or GZIP when it ends with / or already exists as a folder) or destination file.",
        details: [
          "Strictly relative inside the run folder; parent folders are created inside run_dir. Supports templates.",
          "For GZIP folder output the file name is derived from the archive name (report.csv.gz -> report.csv, bundle.tgz -> bundle.tar).",
        ],
      },
      {
        name: "overwrite",
        label: "Overwrite",
        type: "boolean",
        summary:
          "true (default) replaces existing output files; false fails before writing when the output archive or any extracted file already exists.",
      },
    ],
    templateFields: ["source_paths", "output_path"],
    examples: [
      {
        title: "Zip SQL Export files and hand off via XCom",
        description:
          "Connect SQL Export → File Compress with Share output (XCom) on the export; downstream SFTP, Send Email, or File Import can read {{ xcom.pack.output_path }} or an extracted path.",
        language: "json",
        code: '{\n  "action": "compress",\n  "format": "zip",\n  "source_paths": "{{ xcom.export.output_path }}",\n  "output_path": "archives/orders.zip",\n  "overwrite": true\n}',
      },
      {
        title: "Extract an archive inside the run folder",
        description:
          "The source_paths field accepts one archive path; output_path is the destination folder. {{ xcom.unpack.files }} is JSON text listing the extracted run-relative paths.",
        language: "json",
        code: '{\n  "action": "extract",\n  "format": "zip",\n  "source_paths": "archives/orders.zip",\n  "output_path": "unpacked/orders",\n  "overwrite": true\n}',
      },
    ],
    rules: [
      {
        title: "Strict path safety, Zip Slip and archive limits",
        body:
          "Every source and output path must stay strictly inside {OPERATOR_WORKDIR_ROOT}/files/{task_id}/{run_id}: absolute paths, '..', '.', empty segments, backslashes, drive prefixes, and symlinks at any component are rejected with clear errors. ZIP extraction validates every archive member before any bytes are written: absolute member names, '..' components, symlink or special entries, encrypted or duplicate members, and conflicting file/directory names are refused (Zip Slip protection). Uncompressed size is capped at 500 MiB by default (OPERATOR_MAX_ARCHIVE_BYTES, bytes) and total entries at 1000 (OPERATOR_MAX_ARCHIVE_FILES); the declared sizes are checked up front and the real decompressed stream is bounded while copying, so a lying header aborts cleanly before writing excessive data (Zip Bomb protection). Nothing is left behind on failure: extraction stages files in a hidden .partial folder inside run_dir and moves them into place only after the whole archive succeeds.",
        bullets: [
          "ZIP compression keeps clean run-folder-relative member names (for example exports/day1.csv); glob expansion skips hidden paths (including .partial) and the output archive itself, but a glob match that hits a symlink is rejected and fails the attempt rather than being skipped.",
          "GZIP compression requires exactly one matched regular source file (0 or more than 1 is refused) and writes a deterministic archive (mtime 0, no embedded filename). GZIP extraction derives the output file name from the archive when output_path is a folder (trailing / or an existing directory).",
          "Only Python standard library zipfile and gzip are used; password-encrypted ZIP, RAR, and 7z archives are out of scope and rejected.",
        ],
      },
      {
        title: "Outputs, XCom, and downstream hand-off",
        body:
          "Compressed archives and extracted files live in the shared run file folder, so they appear in the run page Artifacts tab at /runs/:id and can be downloaded until RUN_HISTORY_RETENTION_DAYS purges the run. On success the operator publishes XCom keys output_path (string), file_count (integer), size_bytes (integer; archive size for compress, total extracted bytes for extract), and files (bounded JSON array text of run-relative paths, at most 50 entries). Use {{ xcom.<node>.output_path }} in downstream file_import, sftp, HTTP body_file, Send Email attachments, or another file_compress node; {{ xcom.<node>.files }} is JSON text, not a plain path list.",
        bullets: [
          "overwrite=false refuses to replace an existing output archive or any existing extracted target file before writing; overwrite=true replaces files atomically through a .partial file.",
          "dry-run validates config shape and static paths (and static source existence) without writing files; dynamic template paths are validated at run time. Full-task Debug and try-run previews run the operation in that run's own shared run folder so downstream previews can use the output; single-node Try-run starts with a fresh empty run_dir (only its own pinned Run Input files are available), so use full-task Debug or a formal run to test files produced earlier in the graph.",
          "Share output (XCom) off still writes the files and leaves the XCOM line in the log, but downstream {{ xcom.* }} references fail with xcom missing.",
        ],
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply. Path, Zip Slip, symlink, archive-size, and overwrite validation errors are deterministic and not retried.",
      "Share output (XCom): supported. On success auto-publishes output_path, file_count, size_bytes, and files (bounded JSON array text).",
      "Single-node Try-run starts with a fresh empty run_dir (it can use only its own pinned Run Input files), so test a file_compress that consumes files produced earlier in the graph with full-task Debug or a formal run instead.",
      "No Environment block: file inputs and outputs live in the shared run file folder, not a per-node working directory.",
    ],
    xcom: {
      supported: true,
      note: "On success publishes output_path, file_count, size_bytes, and files (bounded JSON array text) when Share output is on.",
      keys: ["output_path", "file_count", "size_bytes", "files (JSON text)"],
    },
  },

  http: {
    id: "http",
    label: operatorLabel("http"),
    category: "network",
    builtin: true,
    kind: "standard",
    summary:
      "Call an HTTP connection with a chosen method, path, headers, and text or run-file body. The response body is saved as a run file and its metadata is published via XCom.",
    params: [
      {
        name: "http_connection",
        label: "HTTP connection",
        type: "connection",
        required: true,
        summary: "Saved HTTP connection with Base URL and optional auth.",
        details: [
          "With credentials configured, the final URL must stay on the connection's base origin (scheme, host, port); without auth, an absolute URL may target another host.",
          "Private, loopback, link-local, and reserved addresses are refused by default; the deployment can allow them with HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS or HTTP_OPERATOR_ALLOWED_HOSTS.",
        ],
      },
      {
        name: "method",
        label: "Method",
        type: "select",
        summary: "GET (default), POST, PUT, PATCH, or DELETE.",
      },
      {
        name: "path",
        label: "Path",
        type: "string",
        summary: "Path appended to the connection's Base URL (or an absolute http(s) URL under the rules above).",
        details: ["Supports templates."],
      },
      {
        name: "headers",
        label: "Headers",
        type: "array",
        summary: "Extra request headers as { name, value } pairs.",
        details: ["Names and values support templates and cannot contain CR, LF, or NUL; header name is required."],
      },
      {
        name: "body_source",
        label: "Body source",
        type: "select",
        summary: "text (inline body, default) or file (send a file from the run folder).",
      },
      {
        name: "body",
        label: "Body",
        type: "text",
        summary: "Inline request body text; supports templates.",
      },
      {
        name: "body_file",
        label: "Body file",
        type: "string",
        summary: "Relative path to an existing file in the run's shared file folder (for example {{ xcom.export.output_path }}).",
        details: ["Must exist, cannot be absolute, contain '..', or escape the run folder; supports templates."],
      },
      {
        name: "expected_status",
        label: "Expected status codes",
        type: "string",
        summary: "Comma-separated expected status matcher; default 2xx (200–299).",
        details: ["Each token is a single status such as 200 or 204, or a family such as 2xx, 3xx, 4xx. Invalid tokens are refused."],
      },
    ],
    templateFields: ["path", "headers[].name", "headers[].value", "body", "body_file"],
    examples: [
      {
        title: "POST a JSON body with a template",
        language: "json",
        code: '{\n  "method": "POST",\n  "path": "/v1/imports",\n  "headers": [{ "name": "Content-Type", "value": "application/json" }],\n  "body_source": "text",\n  "body": "{\\"region\\": \\"{{ input.region }}\\", \\"rows\\": {{ xcom.load.rows }}}",\n  "expected_status": "200,201,202"\n}',
      },
      {
        title: "Send a file produced by SQL Export",
        description:
          "Set Body source to Run file and Body file to {{ xcom.export.output_path }}; the upstream export needs Share output (XCom) enabled.",
        language: "json",
        code: '{\n  "method": "PUT",\n  "path": "/v1/reports/upload",\n  "body_source": "file",\n  "body_file": "{{ xcom.export.output_path }}"\n}',
      },
    ],
    rules: [
      {
        title: "Status handling, response files, and redirects",
        body:
          "A response outside expected_status fails the attempt and discards the partial response file. A matching response is published as http-<attempt_id>.body in the run's shared file folder, with XCom keys output_path, status_code, and headers (a JSON object string). The call never follows redirects — a 3xx is treated as its status unless expected_status accepts it. Cancel and timeout abort the call and discard the partial file.",
        bullets: [
          "The operator connects to a validated public address (or an explicitly allowed host/CIDR); DNS rebinding is closed by pinning the resolved address.",
          "Query strings are omitted from the log line after ?… so secrets in query parameters are not logged.",
          "Open the response from a downstream SFTP (local_path: {{ xcom.call.output_path }}), Send Email attachment, or another node that reads the run folder.",
        ],
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply to the HTTP call. A timeout discards the partial response file; transient network or unexpected-status failures may be retried.",
      "Share output (XCom): supported. Publishes output_path, status_code, and headers when the status matches.",
      "No Environment block: HTTP file inputs and outputs live in the shared run file folder.",
    ],
    xcom: {
      supported: true,
      note: "Publishes response metadata when the status matches expected_status; the response body is saved in the shared run folder.",
      keys: ["output_path", "status_code", "headers (JSON text)"],
    },
  },

  sftp: {
    id: "sftp",
    label: operatorLabel("sftp"),
    category: "network",
    builtin: true,
    kind: "standard",
    summary:
      "Upload a file from the run folder to a remote host, or download a remote file into the run folder, over SFTP.",
    params: [
      {
        name: "host",
        label: "Host",
        type: "connection",
        required: true,
        summary: "Saved Host connection with SFTP credentials.",
      },
      {
        name: "direction",
        label: "Direction",
        type: "select",
        required: true,
        summary: "put (upload, default) or get (download).",
      },
      {
        name: "local_path",
        label: "Local path",
        type: "string",
        required: true,
        summary: "Path relative to the run's shared file folder.",
        details: [
          "put requires the file to exist already (for example {{ xcom.export.output_path }} from SQL Export). get creates missing parent folders inside the run folder.",
          "Absolute paths, '..', backslashes, and symlink escapes are refused. Supports templates.",
        ],
      },
      {
        name: "remote_path",
        label: "Remote path",
        type: "string",
        required: true,
        summary: "Full path on the remote server; supports templates.",
      },
    ],
    templateFields: ["local_path", "remote_path"],
    examples: [
      {
        title: "Upload an exported report",
        description:
          "Connect SQL Export → SFTP; enable Share output on the export node.",
        language: "json",
        code: '{\n  "direction": "put",\n  "local_path": "{{ xcom.export.output_path }}",\n  "remote_path": "/incoming/daily/report.csv"\n}',
      },
      {
        title: "Download a remote file for a later node",
        language: "json",
        code: '{\n  "direction": "get",\n  "local_path": "vendor/feed.csv",\n  "remote_path": "/exports/feed.csv"\n}',
      },
    ],
    rules: [
      {
        title: "Run-folder paths and XCom metadata",
        body:
          "SFTP always resolves local_path inside {OPERATOR_WORKDIR_ROOT}/files/{task_id}/{run_id} (the shared run file folder), not the bash/python working directory. On success it logs XCom keys local_path, remote_path, byte_size, and direction; with Share output on, a later node (Send Email, HTTP body_file, another SFTP) can read them. A missing upload source or an out-of-folder path is refused before connecting. Transfer timeout is deterministic and not retried; other SFTP errors may be retried.",
        bullets: [
          "Downloaded files can be attached with Send Email using {{ xcom.download.local_path }}.",
          "The shared run folder is kept after the run finishes; downloaded files appear in the Artifacts tab at /runs/:id until the run is purged by RUN_HISTORY_RETENTION_DAYS.",
        ],
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply. A transfer timeout is not retried; other transient SFTP failures may be.",
      "Share output (XCom): supported. Publishes local_path, remote_path, byte_size, and direction.",
      "No Environment block: local paths always resolve in the shared run file folder.",
    ],
    xcom: {
      supported: true,
      note: "Publishes transfer metadata after a successful put or get.",
      keys: ["local_path", "remote_path", "byte_size", "direction"],
    },
  },

  ssh: {
    id: "ssh",
    label: operatorLabel("ssh"),
    category: "network",
    builtin: true,
    kind: "standard",
    summary:
      "Run a shell command on a remote Host over SSH. Output is captured in the attempt log and XCOM lines printed to stdout can be shared downstream.",
    params: [
      {
        name: "host",
        label: "Host",
        type: "connection",
        required: true,
        summary: "Saved Host connection with SSH password or private key.",
        details: ["Takes one connection seat while running when command is non-blank."],
      },
      {
        name: "command",
        label: "Command",
        type: "text",
        required: true,
        summary: "Command sent to the remote host.",
        details: ["Supports templates; input.* is shell-quoted."],
      },
    ],
    templateFields: ["command"],
    examples: [
      {
        title: "Run a remote check and publish a value",
        language: "bash",
        code: 'df -h /var | tail -1\necho \'XCOM {"host": "\'$(hostname)\'", "checked": true}\'',
      },
    ],
    rules: [
      {
        title: "SSH execution",
        body:
          "TaskOps starts ssh for the saved Host (private key when present, otherwise password) and runs your command; credentials never appear on the command line or in the log. Stdout and stderr go to the attempt log. A non-zero remote exit fails the attempt. Cancel and timeout kill the ssh process group; timeout is not retried.",
        bullets: [
          "Host connection extras such as ConnectTimeout, proxy_jump, and host-key checking are configured on the Connections page.",
          "Any remote stdout line starting with XCOM followed by a JSON object is published; print it with echo or printf (printf is not required). See the XCom section in Advanced.",
        ],
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply. A timeout is not retried; other transient SSH failures may be.",
      "Share output (XCom): supported. Any remote stdout line starting with XCOM {json} is published when Share output is on; use echo or printf.",
      "No Environment block: SSH runs on the remote host with its own environment.",
    ],
    xcom: {
      supported: true,
      note: "Any remote stdout line starting with XCOM followed by a JSON object is stored on success when Share output is on; print it with echo or printf.",
      keys: ["any key printed as XCOM {...}"],
    },
  },

  timedelta: {
    id: "timedelta",
    label: operatorLabel("timedelta"),
    category: "sensors",
    builtin: true,
    kind: "control",
    summary:
      "Wait until a duration elapses, until a schedule-relative offset, or until a specific target time. The attempt parks as rescheduled between checks and releases its worker slot.",
    params: [
      {
        name: "mode",
        label: "Mode",
        type: "select",
        summary: "duration (default), relative_schedule, or target_time.",
        details: [
          "duration counts seconds from this node's first start.",
          "relative_schedule waits until the run's scheduled time plus offset_seconds; for a manual run the run's creation time is used.",
          "target_time waits for one absolute instant parsed from target_time.",
        ],
      },
      {
        name: "seconds",
        label: "Wait (seconds)",
        type: "number",
        required: true,
        summary: "Duration mode: seconds to wait from the node's first start; 0 to 31536000 (one year).",
        details: ["The first start begins the countdown; a reschedule wake never restarts it."],
      },
      {
        name: "offset_seconds",
        label: "Offset (seconds)",
        type: "number",
        required: true,
        summary: "Schedule-relative mode: seconds after the run's scheduled time (or creation time for a manual run); 0 to 31536000.",
      },
      {
        name: "target_time",
        label: "Target time",
        type: "string",
        required: true,
        summary: "Specific-time mode: ISO-8601 datetime or a template such as {{ var.release_at }}.",
        details: ["If the parsed datetime has no UTC offset, the timezone field is applied. Supports templates."],
      },
      {
        name: "timezone",
        label: "Time zone",
        type: "string",
        summary: "IANA timezone used when target_time has no offset. Defaults to UTC (for example Asia/Macau or America/New_York).",
        details: ["Blank falls back to UTC; an unknown IANA name is refused. Ignored when target_time carries +hh:mm or Z. Supports templates."],
      },
      {
        name: "soft_fail",
        label: "Soft fail on timeout",
        type: "boolean",
        summary: "Mark the attempt cancelled instead of failed when timeout_seconds expires before the wait target.",
      },
    ],
    templateFields: ["target_time", "timezone"],
    examples: [
      {
        title: "Wait 30 seconds from first start",
        language: "json",
        code: '{ "mode": "duration", "seconds": 30 }',
      },
      {
        title: "Wait 10 minutes after the scheduled time",
        description:
          "For a scheduled run, the base is run.scheduled_for; for a manual run, run.created_at.",
        language: "json",
        code: '{ "mode": "relative_schedule", "offset_seconds": 600 }',
      },
      {
        title: "Wait until a local time in a specific timezone",
        language: "json",
        code: '{ "mode": "target_time", "target_time": "2026-12-18T09:30:00", "timezone": "Asia/Macau" }',
      },
    ],
    rules: [
      {
        title: "Three wait modes and timezone handling",
        body:
          "duration: seconds >= 0 and <= 31536000, counted from first_started_at. relative_schedule: offset_seconds >= 0 and <= 31536000 added to run.scheduled_for (or run.created_at when the run has no scheduled time). target_time: target_time must be ISO-8601; if it carries an offset or Z, timezone is ignored; without an offset, timezone (default UTC, valid IANA name) is applied before converting to UTC. Past target times succeed immediately. Invalid values fail without retry.",
        bullets: [
          "The Wait node is evaluated in the lightweight control lane in node mode: it parks the attempt as rescheduled until the target time and holds no worker slot, lease, or process.",
          "timeout_seconds in Advanced bounds the total wait. If it expires before the target, the attempt fails with failure_cause timeout — or becomes cancelled when soft_fail is on.",
          "In Test this node (debug/try-run preview), Wait does not actually sleep; it logs the would-be wake time and finishes as a preview.",
          "A manual cancel ends the wait immediately as cancelled.",
        ],
      },
    ],
    advancedNotes: [
      "Sensor & Wait timeout rule: timeout_seconds is the total wait budget measured from first_started_at, not a per-wake timeout. The deadline does not restart when the attempt wakes.",
      "Soft fail on timeout: when on, reaching timeout_seconds ends the attempt cancelled (failure_cause timeout), which satisfies a none_failed_min_one_success join. Otherwise it ends failed.",
      "Share output (XCom): the switch is available on Wait, but Wait itself does not print XCOM lines or publish keys; it cannot generate XCom data. Put XCom producers upstream.",
      "No Environment block: Wait runs in the control lane and has no subprocess or working directory.",
    ],
    xcom: {
      supported: true,
      note: "The Share output switch is shown, but the Wait node publishes no keys of its own.",
      keys: [],
    },
  },

  http_sensor: {
    id: "http_sensor",
    label: operatorLabel("http_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary:
      "Poll an HTTP endpoint over a saved HTTP connection on a wake interval until the response status, a JSON field, or a regex matches. Each poke releases the worker slot between checks.",
    params: [
      {
        name: "http_connection",
        label: "HTTP connection",
        type: "connection",
        required: true,
        summary: "Saved HTTP connection with Base URL and optional credentials.",
        details: [
          "Uses the same HTTP call path as HTTP Request: with credentials, the final URL must stay on the connection's base origin (scheme, host, port); without auth, an absolute URL may target another host.",
          "Private, loopback, link-local, and reserved addresses are refused by default; HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS and HTTP_OPERATOR_ALLOWED_HOSTS work as for HTTP Request. Redirects are never followed.",
        ],
      },
      {
        name: "method",
        label: "Method",
        type: "select",
        summary: "GET (default), HEAD, or POST.",
      },
      {
        name: "path",
        label: "Path",
        type: "string",
        required: true,
        summary: "Path appended to the connection's Base URL, for example /jobs/42, or an absolute http(s) URL under the same origin rules as HTTP Request.",
        details: ["Supports templates. Query strings are omitted from log lines after ?…"],
      },
      {
        name: "headers",
        label: "Headers (JSON)",
        type: "object | string",
        summary: "Optional JSON object of header names to string values, for example {\"Accept\": \"application/json\"}.",
        details: [
          "Values support templates. Names and values cannot contain CR, LF, or NUL; header name is required.",
          "An array of { name, value } pairs is also accepted for parity with HTTP Request.",
        ],
      },
      {
        name: "body",
        label: "Body",
        type: "text",
        summary: "Optional request body for POST: plain text or JSON. Supports templates.",
      },
      {
        name: "expected_status",
        label: "Expected status codes",
        type: "string",
        summary: "Status code or comma-separated list that counts as matched; default 200.",
        details: ["Examples: 200 or 200,202. Status families such as 2xx are also accepted; any other token is refused."],
      },
      {
        name: "response_check_mode",
        label: "Response check",
        type: "select",
        summary: "status_only (default), json_path_equals, or regex.",
        details: [
          "status_only succeeds when the response status is in expected_status.",
          "json_path_equals and regex require the status to match and the body check to pass; a miss parks the attempt for the next poke.",
        ],
      },
      {
        name: "json_path",
        label: "JSON path",
        type: "string",
        summary: "json_path_equals mode: dotted path to the field, for example data.status.",
        details: ["Numeric segments index arrays (data.items.0.status). Missing paths or invalid JSON keep the sensor waiting."],
      },
      {
        name: "expected_value",
        label: "Expected value",
        type: "text",
        summary: "json_path_equals mode: value compared with the JSON value at json_path. Supports templates.",
        details: [
          "JSON literals compare as JSON: true, false, null, numbers, arrays, and objects; plain text compares as a JSON string.",
          "Comparison is type-strict: JSON true does not equal 1.",
        ],
      },
      {
        name: "pattern",
        label: "Pattern",
        type: "string",
        summary: "regex mode: linear-time RE2 regular expression searched in the first 64 KiB of the response body; up to 512 characters.",
        details: [
          "Patterns use the RE2 engine, which matches in linear time, so catastrophic backtracking (ReDoS) cannot stall a worker and no subprocess is started.",
          "Lookahead, lookbehind, and backreferences are rejected with a syntax hint; rewrite them with linear-time regex syntax. Invalid or unsupported patterns are refused before any request is sent.",
          "RE2 semantics apply: \\w and \\d are ASCII shorthands, and $ matches only at the end of the text (it does not match before a trailing \\n).",
        ],
      },
      {
        name: "poke_interval_seconds",
        label: "Check every (seconds)",
        type: "number",
        summary: "Seconds between wakes: integer 5 to 3600, default 30.",
        details: ["Each wake sends one HTTP request and then releases the worker slot until the next wake."],
      },
      {
        name: "request_timeout_seconds",
        label: "Request timeout (seconds)",
        type: "number",
        summary: "Per-poke HTTP request timeout greater than 0 and at most 60; default 15.",
        details: ["A request that times out counts as not matched yet, so the sensor wakes again until timeout_seconds expires."],
      },
    ],
    templateFields: ["path", "headers", "body", "expected_value"],
    examples: [
      {
        title: "Wait until a job endpoint returns 200",
        description:
          "Each poke sends one GET; a different status (for example 202) parks the attempt as rescheduled until the next wake.",
        language: "json",
        code: '{\n  "http_connection": "orders-api",\n  "method": "GET",\n  "path": "/jobs/{{ input.job_id }}",\n  "expected_status": "200,204",\n  "poke_interval_seconds": 30,\n  "request_timeout_seconds": 15,\n  "timeout_seconds": 3600\n}',
      },
      {
        title: "Wait until a JSON field reaches a value",
        description:
          "The status must be 200 and data.status must equal the JSON string completed.",
        language: "json",
        code: '{\n  "http_connection": "orders-api",\n  "path": "/jobs/42",\n  "expected_status": "200",\n  "response_check_mode": "json_path_equals",\n  "json_path": "data.status",\n  "expected_value": "completed",\n  "poke_interval_seconds": 30,\n  "timeout_seconds": 3600\n}',
      },
      {
        title: "POST a JSON body and wait for a regex match",
        language: "json",
        code: '{\n  "http_connection": "search-api",\n  "method": "POST",\n  "path": "/search",\n  "headers": { "Content-Type": "application/json" },\n  "body": "{\\"query\\": \\"{{ input.query }}\\"}",\n  "response_check_mode": "regex",\n  "pattern": "READY-\\\\d+"\n}',
      },
    ],
    rules: [
      {
        title: "Poke matching, reschedule parking, and XCom",
        body:
          "Each poke sends one HTTP request through the saved HTTP connection. A status outside expected_status, a JSON path that is missing or does not equal expected_value, invalid or truncated JSON, a regex that does not match, and a per-request timeout or connection failure park the attempt as rescheduled for poke_interval_seconds and release the lease and worker slot. Regex mode compiles and matches with the linear-time RE2 engine (no backtracking and no subprocess), so a pattern like (a+)+$ completes in linear time; invalid or unsupported patterns such as lookahead, lookbehind, and backreferences are refused before any request is sent. RE2 semantics apply: \\w and \\d are ASCII shorthands, and $ matches only at the end of the text (it does not match before a trailing \\n). On a match the sensor succeeds and logs XCom keys status_code (integer), body (bounded to 4096 characters), and matched (true).",
        bullets: [
          "The base-origin credential guard, SSRF private-network guard, pinned target resolution, and no-redirect rule are inherited from the HTTP call path. A guard refusal fails the attempt without retry and sends no request.",
          "Responses are read up to 64 KiB; the regex and JSON checks only see that prefix, and the published XCom body is truncated to 4096 characters.",
          "Timeout: timeout_seconds bounds the total wait from first_started_at across reschedules, not one request; each poke also gets at most request_timeout_seconds (and never more than the remaining deadline).",
          "Test this node pokes once; if not matched it logs the would-be wake and finishes as a preview instead of waiting.",
        ],
      },
    ],
    advancedNotes: [
      "Sensor timeout rule: timeout_seconds is the total wait deadline from first_started_at across all reschedules, not a per-request timeout; each poke gets only the remaining time.",
      "No soft_fail switch: when timeout_seconds expires the attempt ends failed (failure_cause timeout) and is not retried. A per-poke request timeout is treated as not matched yet and parks again.",
      "Test this node performs one poke; if not matched it logs the would-be wake and finishes as a preview instead of waiting.",
      "Share output (XCom): supported. On match publishes status_code, body (bounded text), and matched (true).",
      "No Environment block: only the HTTP sensor fields plus Advanced timeout/retries/XCom are available.",
    ],
    xcom: {
      supported: true,
      note: "On match publishes status_code, body (bounded to 4096 characters), and matched when Share output is on.",
      keys: ["status_code", "body (bounded text)", "matched"],
    },
  },

  sftp_sensor: {
    id: "sftp_sensor",
    label: operatorLabel("sftp_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary:
      "Poll an SFTP directory on a wake interval until a file matching the glob pattern appears and its size is stable across two consecutive listings.",
    params: [
      {
        name: "host",
        label: "Host",
        type: "connection",
        required: true,
        summary: "Saved Host connection with SFTP credentials.",
      },
      {
        name: "remote_path",
        label: "Remote path",
        type: "string",
        required: true,
        summary: "Directory on the remote server to list.",
        details: ["Supports templates. A trailing slash is optional; matched paths join with /."],
      },
      {
        name: "match_pattern",
        label: "Match pattern",
        type: "string",
        required: true,
        summary: "Filename glob matched case-sensitively with Python fnmatch, for example orders-*.csv.",
        details: ["Must not contain '/', '\\\\', or NUL. Supports templates."],
      },
      {
        name: "poke_interval_seconds",
        label: "Check every (seconds)",
        type: "number",
        summary: "Seconds between checks: 5 to 86400, default 30.",
        details: ["Each wake opens one short SFTP connection, lists the directory once, and closes it."],
      },
      {
        name: "require_stable",
        label: "Require stable size",
        type: "boolean",
        summary: "Default on. Succeed only when two consecutive listings have matching filenames and identical sizes.",
        details: ["Turn off to accept the first matching listing. This engine key is stored in sensor_state between wakes so stability survives reschedules."],
      },
      {
        name: "soft_fail",
        label: "Soft fail on timeout",
        type: "boolean",
        summary: "On timeout mark the attempt cancelled instead of failed.",
      },
    ],
    templateFields: ["remote_path", "match_pattern"],
    examples: [
      {
        title: "Wait for a complete CSV from a vendor",
        description:
          "Require stable size is on by default, so a file still being uploaded must keep the same size across two pokes (about 2 × poke_interval_seconds) before it counts as ready.",
        language: "json",
        code: '{\n  "remote_path": "/incoming/orders",\n  "match_pattern": "orders-*.csv",\n  "poke_interval_seconds": 30,\n  "timeout_seconds": 3600,\n  "soft_fail": true\n}',
      },
    ],
    rules: [
      {
        title: "Glob matching and two-listing stability",
        body:
          "Each poke lists remote_path and keeps entries whose filename matches match_pattern (case-sensitive fnmatch). With Require stable size on, the first matching listing only stores the filename → size snapshot in sensor_state; the sensor succeeds only on a later poke when the same matched set still has identical sizes. A partially written file whose size changes between pokes keeps waiting, which avoids triggering on half-written uploads. If the file set keeps changing, the snapshot updates and the wait continues until timeout.",
        bullets: [
          "When ready, it publishes XCom keys matched_path (JSON array string of full remote paths, sorted) and host.",
          "The sensor is rescheduled, not blocking: it releases its worker slot between wakes. sensor_state is bounded to 4096 bytes.",
          "If the matched set becomes empty after being non-empty, the previous snapshot is replaced by the new empty set and waiting continues.",
        ],
      },
    ],
    advancedNotes: [
      "Sensor timeout rule: timeout_seconds bounds the total wait from first_started_at across all reschedules, not a single SFTP list. Leave it empty for no deadline.",
      "Soft fail on timeout: when on, timeout ends the attempt cancelled (failure_cause timeout) so a none_failed_min_one_success join can continue; otherwise failed. Neither outcome is retried.",
      "Test this node pokes once; if no stable file is ready it reports the would-be wake instead of waiting. Because stability needs two listings, Test this node normally previews a wait.",
      "Share output (XCom): supported. Publishes matched_path (JSON array string) and host on success.",
      "No Environment block: sensor_config poke_interval_seconds, require_stable, soft_fail, timeout_seconds and retries are set in Config/Advanced.",
    ],
    xcom: {
      supported: true,
      note: "Publishes matched_path and host on success when Share output is on.",
      keys: ["matched_path (JSON array text)", "host"],
    },
  },

  sql_sensor: {
    id: "sql_sensor",
    label: operatorLabel("sql_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary:
      "Poll one read-only SQL query on a wake interval until it passes the success condition. Each poke opens a short connection and releases the worker slot between checks.",
    params: [
      {
        name: "data_source",
        label: "Data source",
        type: "connection",
        required: true,
        summary: "Saved Data Source connection.",
      },
      {
        name: "sql",
        label: "SQL",
        type: "text",
        required: true,
        summary: "One read-only result statement; templates are supported.",
        details: ["Mutation keywords, SELECT INTO, and multiple statements are refused."],
      },
      {
        name: "success_condition",
        label: "Success condition",
        type: "select",
        summary: "truthy (default) or row_exists.",
        details: [
          "truthy: the query must return at least one row and the first column of the first row must be truthy.",
          "row_exists: any result with at least one row succeeds, regardless of column values.",
        ],
      },
      {
        name: "poke_interval_seconds",
        label: "Check every (seconds)",
        type: "number",
        summary: "Seconds between checks: 5 to 86400, default 30.",
      },
      {
        name: "fail_on_empty",
        label: "Fail on empty result",
        type: "boolean",
        summary: "When on, a zero-row result fails immediately (retryable = false) instead of waking again.",
        details: ["Use it when an empty result is a permanent error for the same data. Off keeps waiting until rows appear or the timeout expires."],
      },
      {
        name: "soft_fail",
        label: "Soft fail on timeout",
        type: "boolean",
        summary: "On timeout mark the attempt cancelled instead of failed.",
      },
    ],
    templateFields: ["sql"],
    examples: [
      {
        title: "Wait until a daily load marker appears",
        language: "sql",
        code: "SELECT 1 FROM etl_markers WHERE job = 'orders' AND business_date = CURRENT_DATE",
      },
      {
        title: "Wait until a count becomes positive",
        description: "Use First column is truthy; a row with a zero or false first column keeps waiting.",
        language: "sql",
        code: "SELECT count(*) FROM staging_orders WHERE status = 'ready'",
      },
    ],
    rules: [
      {
        title: "What one poke does",
        body:
          "Every wake runs one read-only query. If the first row is missing or the truthy condition is not met (and fail_on_empty is off), the attempt is rescheduled for poke_interval_seconds later and the worker slot is released. If the query passes, the sensor succeeds and logs XCom keys first_row (JSON object string of the first row) and success_condition. A SQL driver error fails the attempt and follows the normal retry policy; malformed configuration is refused without retry.",
        bullets: [
          "fail_on_empty only distinguishes zero rows from rows that failed truthy: a zero-row result with fail_on_empty on fails immediately without retry.",
          "Test this node performs one poke; if not ready it logs the would-be wake and finishes as a preview instead of waiting.",
          "Log lines for reschedules are throttled (first round, summary changes, and every 10th round).",
        ],
      },
    ],
    advancedNotes: [
      "Sensor timeout rule: timeout_seconds is the total wait deadline from first_started_at across all reschedules — not a per-query timeout. Each poke gets the remaining deadline.",
      "Soft fail on timeout: when on, timeout ends the attempt cancelled (failure_cause timeout), letting a none_failed_min_one_success join continue; otherwise failed. Timeout is never retried.",
      "Test this node pokes once and does not hold a worker slot while waiting.",
      "Share output (XCom): supported. On success publishes first_row (JSON object string) and success_condition.",
      "No Environment block: only the SQL sensor fields plus Advanced timeout/retries/XCom are available.",
    ],
    xcom: {
      supported: true,
      note: "On success publishes first_row and success_condition when Share output is on.",
      keys: ["first_row (JSON object text)", "success_condition"],
    },
  },

  external_task_sensor: {
    id: "external_task_sensor",
    label: operatorLabel("external_task_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary:
      "Wait for another task's run — or one node's current attempt in that task — to reach an allowed state. Supports aligned schedule, latest within window, and exact run id matching.",
    params: [
      {
        name: "external_dag_id",
        label: "Target task",
        type: "string",
        required: true,
        summary: "Numeric task id of the target task.",
      },
      {
        name: "match_mode",
        label: "Match mode",
        type: "select",
        summary: "aligned_schedule (default), latest_within_window, or exact_run_id.",
        details: [
          "aligned_schedule: picks the target task's latest formal run whose scheduled_for (or created_at for manual runs) is inside base + offset_seconds ± tolerance_seconds, where base is this run's scheduled_for or created_at.",
          "latest_within_window: picks the target task's newest formal run created in the last window_seconds.",
          "exact_run_id: targets one explicit formal run id, which may come from a template such as {{ xcom.upstream.run_id }}.",
        ],
      },
      {
        name: "offset_seconds",
        label: "Offset (seconds)",
        type: "number",
        summary: "Aligned mode only: added to this run's scheduled time (or creation time for a manual run). Range -31536000 to 31536000; default 0.",
        details: [
          "Negative values look into the past (an earlier target schedule), positive values look into the future (a later target schedule). Example: offset_seconds -3600 on a 02:00 run looks for a target run near 01:00.",
          "Effective window is [base + offset - tolerance, base + offset + tolerance].",
        ],
      },
      {
        name: "tolerance_seconds",
        label: "Tolerance (seconds)",
        type: "number",
        summary: "Aligned mode only: how far the target run's time may differ from base + offset. 0 to 86400; default 300.",
      },
      {
        name: "window_seconds",
        label: "Window (seconds)",
        type: "number",
        summary: "latest_within_window mode only: only target runs created within this many seconds before now are considered. 60 to 31536000; default 86400.",
      },
      {
        name: "external_run_id",
        label: "Run id",
        type: "string",
        required: true,
        summary: "exact_run_id mode only: numeric run id of the target task, or a template such as {{ xcom.upstream.run_id }}.",
        details: ["Supports templates. The resolved run must belong to the target task and be a formal (non-debug, non-dry-run) run."],
      },
      {
        name: "external_node_id",
        label: "Node id (optional)",
        type: "string",
        summary: "Blank checks the whole target run status. A node id checks that node's latest current attempt in the target run instead.",
        details: ["State may then include rescheduled in addition to queued, running, success, failed, cancelled."],
      },
      {
        name: "allowed_states",
        label: "Success states",
        type: "string[]",
        summary: "States that make the sensor succeed. Default [\"success\"].",
        details: ["Allowed values: queued, running, rescheduled, success, failed, cancelled. At least one value is required."],
      },
      {
        name: "failed_states",
        label: "Fail-fast states",
        type: "string[]",
        summary: "States that fail this attempt immediately. Default [\"failed\", \"cancelled\"].",
        details: ["Checked before allowed_states. A fail-fast state ends the attempt without retry even if it is also listed in allowed_states."],
      },
      {
        name: "poke_interval_seconds",
        label: "Check every (seconds)",
        type: "number",
        summary: "Seconds between checks: 5 to 86400, default 30.",
      },
      {
        name: "soft_fail",
        label: "Soft fail on timeout",
        type: "boolean",
        summary: "On timeout mark the attempt cancelled instead of failed.",
      },
    ],
    templateFields: ["external_run_id"],
    examples: [
      {
        title: "Wait for yesterday's aligned run (negative offset)",
        description:
          "On a daily 02:00 run, look for the target task's run near 01:00 the same day (one hour earlier): offset_seconds = -3600, tolerance_seconds = 300.",
        language: "json",
        code: '{\n  "external_dag_id": "42",\n  "match_mode": "aligned_schedule",\n  "offset_seconds": -3600,\n  "tolerance_seconds": 300,\n  "timeout_seconds": 7200,\n  "soft_fail": true\n}',
      },
      {
        title: "Exact run id from an upstream XCom value",
        language: "json",
        code: '{\n  "external_dag_id": "42",\n  "match_mode": "exact_run_id",\n  "external_run_id": "{{ xcom.upstream.run_id }}",\n  "timeout_seconds": 3600\n}',
      },
      {
        title: "Wait for a single node's attempt to succeed",
        language: "json",
        code: '{\n  "external_dag_id": "42",\n  "match_mode": "latest_within_window",\n  "window_seconds": 3600,\n  "external_node_id": "load_orders",\n  "allowed_states": ["success"],\n  "failed_states": ["failed", "cancelled"]\n}',
      },
    ],
    rules: [
      {
        title: "Match modes, offset direction, and target states",
        body:
          "Only formal runs (not debug or dry-run) are considered. aligned_schedule compares COALESCE(scheduled_for, created_at) against [base + offset_seconds - tolerance_seconds, base + offset_seconds + tolerance_seconds] and takes the newest matching target run; negative offset_seconds looks back in time, positive looks forward. latest_within_window takes the newest target run created from now - window_seconds to now. exact_run_id looks up that one run id (missing/wrong task/debug/dry-run fails). Blank external_node_id checks Run.status (queued, running, success, failed, cancelled); a node id checks that node's latest non-read-only attempt (which may also be rescheduled).",
        bullets: [
          "A target in failed_states fails immediately with retryable = false; otherwise a target in allowed_states succeeds; any other state waits for the next poke.",
          "A target task that this run's actor cannot read fails (no hidden task details are disclosed).",
          "Self-wait guard: the same task with aligned_schedule, no external_node_id, and offset_seconds <= 0 fails; the same current run with exact_run_id and no external_node_id fails. A node-scoped wait in the same task can target another node in the current run.",
          "If no target run matches yet, aligned and window modes keep waiting until a run appears or timeout_seconds expires; exact mode fails immediately when the run is missing or invalid.",
        ],
      },
      {
        title: "Reschedule, XCom, and preview",
        body:
          "The sensor is evaluated in the lightweight control lane in node mode: a waiting poke parks the attempt as rescheduled until poke_interval_seconds and releases the slot. On success it logs XCom keys external_run_id, external_status, and external_node_id (stored when Share output is on). Test this node performs one evaluation and reports the would-be wake instead of waiting.",
        bullets: [
          "If the target reaches a failed_state before timeout, the attempt fails immediately and is not retried.",
          "XCom values are the target run's id and the matched state, useful for downstream auditing.",
          "Default node mode (NODE_LEVEL_CONCURRENCY=1) reschedules waiting pokes without blocking a worker slot. Legacy sequential mode (NODE_LEVEL_CONCURRENCY=0) requires at least two live workers for blocking waits and fails fast (non-retryable) after the first waiting poke if only one live worker is present to avoid deadlock.",
        ],
      },
    ],
    advancedNotes: [
      "Sensor timeout rule: timeout_seconds bounds the total wait from first_started_at across all reschedules, not a single database read. If unset and no workspace default is configured, the sensor waits indefinitely.",
      "Soft fail on timeout: when on, timeout ends the attempt cancelled (failure_cause timeout) so a none_failed_min_one_success join can continue; otherwise failed. Neither is retried.",
      "Test this node evaluates once and does not wait.",
      "Share output (XCom): supported. Publishes external_run_id, external_status, and external_node_id on success.",
      "Legacy sequential mode (NODE_LEVEL_CONCURRENCY=0): blocking waits require at least two live workers; if only one live worker is present after the first waiting poke, the attempt fails fast (non-retryable) to avoid deadlock.",
      "No Environment block: this sensor reads TaskOps tables directly.",
    ],
    xcom: {
      supported: true,
      note: "Publishes target metadata on success when Share output is on.",
      keys: ["external_run_id", "external_status", "external_node_id"],
    },
  },

  python_sensor: {
    id: "python_sensor",
    label: operatorLabel("python_sensor"),
    category: "sensors",
    builtin: true,
    kind: "sensor",
    summary:
      "Run a Python snippet once per wake until it returns a truthy value. Define poke(context) or end the snippet with a final expression; a falsy result reschedules the attempt.",
    params: [
      {
        name: "code",
        label: "Code",
        type: "text",
        required: true,
        summary: "Python snippet run once per wake in an isolated interpreter.",
        details: [
          "Define poke(context) for a check function, or let the final expression be the value to test (REPL style). A truthy value succeeds; a falsy value or None reschedules.",
          "The snippet never appears in the attempt log; syntax errors are refused before execution with only the line number.",
          "Supports templates; direct-parent XCom is available through TASKOPS_XCOM_JSON and taskops.get_xcom().",
        ],
      },
      {
        name: "poke_interval_seconds",
        label: "Check every (seconds)",
        type: "number",
        summary: "Seconds between wakes: 5 to 86400, default 30.",
        details: ["Each wake runs one isolated Python process and releases the worker slot when it reschedules."],
      },
      {
        name: "soft_fail",
        label: "Soft fail on timeout",
        type: "boolean",
        summary: "On timeout mark the attempt cancelled instead of failed.",
      },
    ],
    templateFields: ["code"],
    examples: [
      {
        title: "Define poke(context)",
        language: "python",
        code: 'import json, os\n\ndef poke(context):\n    upstream = json.loads(os.environ["TASKOPS_XCOM_JSON"])\n    return int(upstream["export"]["row_count"]) > 0',
      },
      {
        title: "REPL-style final expression",
        description:
          "The value of the final expression is tested for truthiness. Return a scalar to publish it as the XCom result (string up to 512 chars, bool, 64-bit int, or finite float).",
        language: "python",
        code: 'import os\nos.path.exists("/tmp/ready.flag")',
      },
    ],
    rules: [
      {
        title: "Poke semantics, XCom, and failures",
        body:
          "Each wake runs the snippet once. A truthy result succeeds and publishes XCom keys ready (true), result_type (the Python type name), and result when the value is a scalar in the supported set; a non-scalar value is reported by type only. A falsy value or None reschedules the attempt after poke_interval_seconds. An exception follows the normal retry policy (it may be retried); timeout and malformed snippets are not retried.",
        bullets: [
          "The Environment block in Advanced supports KEY=value variables and Keep working directory for this sensor too.",
          "Sensor state is bounded to 4096 bytes by the engine; snippet state is not persisted between wakes.",
          "Test this node runs one poke; if not ready it reports the would-be wake and does not wait.",
        ],
      },
    ],
    advancedNotes: [
      "Sensor timeout rule: timeout_seconds is the total wait deadline from first_started_at across all reschedules; each poke gets only the remaining time. It is not a per-poke timeout.",
      "Soft fail on timeout: when on, timeout ends the attempt cancelled (failure_cause timeout) so a none_failed_min_one_success join can continue; otherwise failed. Timeouts are not retried.",
      "Test this node runs one poke and finishes as a preview instead of waiting.",
      "Environment & working directory: supported (same as Python). env sets process variables, and keep_working_directory persists {OPERATOR_WORKDIR_ROOT}/{task_id}/{node_id}.",
      "Share output (XCom): supported. On success publishes ready, result_type, and optionally result.",
    ],
    xcom: {
      supported: true,
      note: "On success publishes ready, result_type, and result (scalar only) when Share output is on.",
      keys: ["ready", "result_type", "result (scalar only)"],
    },
  },

  send_email: {
    id: "send_email",
    label: operatorLabel("send_email"),
    category: "notification",
    builtin: true,
    kind: "standard",
    summary:
      "Send an HTML email with a plain-text alternative and optional attachments through a saved SMTP connection. Attachments come from the run's shared file folder.",
    params: [
      {
        name: "smtp_connection",
        label: "SMTP connection",
        type: "connection",
        required: true,
        summary: "Saved SMTP connection (host, port, sender, credentials).",
      },
      {
        name: "to",
        label: "To",
        type: "text",
        required: true,
        summary: "Recipient addresses separated by commas or new lines; templates are supported.",
      },
      {
        name: "cc",
        label: "Cc",
        type: "text",
        summary: "Optional Cc addresses separated by commas or new lines.",
      },
      {
        name: "bcc",
        label: "Bcc",
        type: "text",
        summary: "Optional Bcc addresses separated by commas or new lines.",
      },
      {
        name: "subject",
        label: "Subject",
        type: "string",
        summary: "Email subject line; supports templates. CR/LF are refused.",
      },
      {
        name: "body_html",
        label: "Body",
        type: "text",
        summary: "HTML email body; a plain-text alternative is generated automatically (scripts/styles ignored, links keep their href).",
        details: ["Supports templates."],
      },
      {
        name: "attachments",
        label: "Attachments",
        type: "string",
        summary: "One file path per line relative to the run's shared file folder.",
        details: [
          "Templates are supported. Example: {{ xcom.export.output_path }} or a file downloaded earlier by SFTP.",
          "Each file must exist inside the run folder; absolute paths, '..', directories, and escapes are refused. This node does not upload arbitrary local files.",
        ],
      },
    ],
    templateFields: ["to", "cc", "bcc", "subject", "body_html", "attachments"],
    examples: [
      {
        title: "Email the exported report as an attachment",
        description:
          "Connect SQL Export → Send Email, enable Share output on the export, and use its output_path in Attachments. The attachment name is the file's basename.",
        language: "json",
        code: '{\n  "to": "ops@example.com",\n  "subject": "Daily report ready",\n  "body_html": "<p>Rows: {{ xcom.export.row_count }}</p>",\n  "attachments": "{{ xcom.export.output_path }}"\n}',
      },
    ],
    rules: [
      {
        title: "Delivery, preview, and failures",
        body:
          "Send Email validates addresses, the SMTP connection, and attachments before building the message. The message includes both text and HTML alternatives and, when attachments exist, the files are read from the shared run folder. In a preview (Test this node / debug/try-run), no email is sent; the attempt succeeds and logs 'preview: email not sent'. During a real run, delivery is attempted once; a delivery timeout is deterministic and not retried, while other delivery failures may be retried according to max_retries. The recipient envelope deduplicates To/Cc/Bcc while headers keep the original lists.",
        bullets: [
          "Attachments must already exist when this node runs — use XCom from an upstream SQL Export, HTTP, or SFTP node.",
          "Send Email has no XCom output switch and publishes no keys; use its success/failure in a downstream trigger rule (for example all_done for alerts).",
          "No Environment block or working directory; use the run's shared file folder.",
        ],
      },
    ],
    advancedNotes: [
      "timeout_seconds and max_retries apply to the SMTP delivery. A delivery timeout is not retried; other transient failures may be.",
      "Share output (XCom): not available for Send Email — the switch is hidden and the node publishes no keys.",
      "No Environment block: attachments are read only from the shared run file folder.",
    ],
    xcom: { supported: false, note: "Send Email publishes no XCom output.", keys: [] },
  },

  trigger_task: {
    id: "trigger_task",
    label: operatorLabel("trigger_task"),
    category: "control",
    builtin: true,
    kind: "standard",
    summary:
      "Trigger another task's active published version as a formal child run, optionally passing templated JSON inputs and optionally waiting for the child to finish without holding a worker slot.",
    params: [
      {
        name: "target_dag_id",
        label: "Target task",
        type: "string",
        required: true,
        summary: "Numeric id of the target task. The child always runs the target's active published version at trigger time.",
        details: ["The target must exist, be visible to the editor, and have an active published (non-archived, non-empty) version; otherwise the node fails without queuing a run."],
      },
      {
        name: "inputs",
        label: "Inputs (JSON)",
        type: "object | string",
        summary: "Optional JSON object passed to the child run and validated against the target's input schema. Accepts an object or JSON object text; templates render inside every string value.",
        details: [
          "When Target task is a numeric task id with an active published version defining start inputs, the inspector auto-discovers those parameters as named typed fields (preserving any extra saved keys with a warning and remove action) and provides a Raw JSON toggle.",
          "Supported templates: {{ ds }} and the other date/run macros, {{ xcom.<upstream>.<key> }}, {{ var.<name> }}, and {{ input.<name> }}.",
          "Invalid JSON, non-object values, or inputs rejected by the target input schema fail this node cleanly before a child run is queued.",
        ],
      },
      {
        name: "wait_for_completion",
        label: "Wait for completion",
        type: "boolean",
        summary: "Default true. On checks the child run on the control lane until it reaches a terminal state; Off queues the child run and succeeds immediately.",
        details: ["A waiting node parks as rescheduled between pokes, holding no worker slot and no lease."],
      },
      {
        name: "poke_interval_seconds",
        label: "Check every (seconds)",
        type: "number",
        summary: "Seconds between checks while waiting: 5 to 3600, default 15.",
      },
      {
        name: "on_conflict",
        label: "On concurrency conflict",
        type: "select",
        summary: "fail (default) fails this node when the target task is at its concurrency cap; wait parks the node as rescheduled and retries the trigger on each poke until a slot frees or timeout_seconds expires.",
        details: ["A concurrency rejection records one trigger_rejected audit row for the wait; later retries of the same park do not repeat it."],
      },
      {
        name: "propagate_failure",
        label: "Propagate child failure",
        type: "boolean",
        summary: "Default true. When waiting, a child run ending failed or cancelled fails this parent node. When off, this node still succeeds and publishes the child status.",
        details: ["Only relevant while waiting; wait_for_completion=false never inspects the child outcome."],
      },
    ],
    templateFields: ["inputs (every string value, nested included)"],
    examples: [
      {
        title: "Wait for a downstream task with templated inputs",
        language: "json",
        code: '{\n  "target_dag_id": "42",\n  "inputs": {\n    "region": "{{ input.region }}",\n    "triggered_for": "{{ ds }}",\n    "upstream_file": "{{ xcom.export.output_path }}"\n  },\n  "wait_for_completion": true,\n  "poke_interval_seconds": 15,\n  "propagate_failure": true,\n  "timeout_seconds": 3600\n}',
      },
      {
        title: "Fire and forget, retrying while the target is busy",
        language: "json",
        code: '{\n  "target_dag_id": "42",\n  "wait_for_completion": false,\n  "on_conflict": "wait",\n  "poke_interval_seconds": 15\n}',
      },
    ],
    rules: [
      {
        title: "Control lane, idempotent child, and failure propagation",
        body:
          "In node mode trigger_task runs on the inline control lane with no child process, lease, or worker slot. The first evaluation queues the child run through the same trigger lock as a manual trigger, with triggered_by task:<parent dag id>:run:<parent run id>, parent_run_id set to the parent run, and trigger_depth one higher than the parent's. The child run id is stored in the attempt's sensor_state in the same transaction as the child insert: every later poke polls that same child run and never queues a duplicate. With wait_for_completion=true the attempt parks as rescheduled every poke_interval_seconds and wakes until the child is success, failed, or cancelled; success succeeds, failed/cancelled fails when propagate_failure is on, otherwise the node succeeds with the child status in XCom. With wait_for_completion=false the node succeeds as soon as the child is queued (or, with on_conflict=wait, as soon as a slot is free and the child is queued).",
        bullets: [
          "The child runs the target task's active published version at trigger time; the target's own concurrency cap applies.",
          "XCom output (when Share output is on): child_run_id, target_dag_id, child_status. Values are stored as text.",
          "Cancelling the parent run cancels this waiting node but does NOT cancel a queued or running child run: child runs have independent lifecycles in v1.",
          "A target that fails or is cancelled propagates only as described above; the child's run history is linked back through parent_run_id and the Triggered Run link on the parent run page.",
        ],
      },
      {
        title: "Guards, permissions, and previews",
        body:
          "Saving a draft, publishing, importing, or cloning validates every trigger_task node: target_dag_id must be a positive task id, the target must exist, a task cannot trigger itself, and the editor needs task.trigger or task.view on the target (private tasks cannot be probed and their names are never disclosed in the refusal). At run time the root run's actor must still hold task.trigger on the target; scheduled runs keep the authorization recorded at publish time, and depth follows the parent_run_id chain. parent_run.trigger_depth + 1 must be <= 5 or the node fails with trigger_depth_exceeded (root runs start at depth 0). The target must have an active published version. Dry-run, debug, and try-run previews validate the target, active version, depth limit, runtime permission, and rendered inputs without queuing any formal child run, log 'debug/dry-run preview: would trigger task <name> (<id>)', and succeed.",
        bullets: [
          "Quick-start 1: the target task must already be published; drafts and archived-only tasks are refused at run time.",
          "Quick-start 2: grant the runner task.trigger on the target (Viewer is enough to edit the parent, not to run it).",
          "timeout_seconds bounds the whole wait from first_started_at across reschedules, including time spent waiting for a concurrency slot; when it expires the attempt fails (not retried).",
          "Test this node runs one debug/try-run preview; it never creates a formal child run.",
        ],
      },
    ],
    advancedNotes: [
      "Wait timeout rule: timeout_seconds is the total wait budget from first_started_at across reschedules and concurrency retries; it is not a per-poke timeout. On expiry the attempt fails and is not retried.",
      "Debug, dry-run, and try-run previews validate the target task, active version, depth limit, permissions, and rendered inputs, log 'debug/dry-run preview: would trigger task <name> (<id>)', and never queue a formal child run.",
      "Child runs have independent lifecycles: cancelling this parent run does not cancel a queued or running child run in v1.",
      "Share output (XCom): supported. Publishes child_run_id, target_dag_id, and child_status on success.",
      "No Environment block: this operator triggers TaskOps runs directly and needs no connection or workdir.",
    ],
    xcom: {
      supported: true,
      note: "Publishes child_run_id, target_dag_id, and child_status on success when Share output is on.",
      keys: ["child_run_id", "target_dag_id", "child_status"],
    },
  },
};

export type OperatorXComHint = {
  /** Compact operator-specific explanation lines shown under the XCom switch. */
  readonly lines: readonly string[];
  /** Optional concrete example snippet for operators that publish from code or stdout. */
  readonly example?: string;
};

const XCOM_BASH_EXAMPLE = `echo 'XCOM {"key": "value"}'  # or: printf '%s\\n' 'XCOM {"key": "value"}'`;

/**
 * Short, operator-specific instructions for the Advanced > Data hand-off block.
 * Returns null for operators that do not expose the Share output (XCom) switch.
 */
export function xcomUsageHint(operator: string): OperatorXComHint | null {
  switch (operator) {
    case "bash":
      return {
        lines: ['Print any stdout line starting with "XCOM " and one JSON object — echo and printf both work.'],
        example: XCOM_BASH_EXAMPLE,
      };
    case "ssh":
      return {
        lines: ['Print any remote stdout line starting with "XCOM " and one JSON object — echo and printf both work.'],
        example: XCOM_BASH_EXAMPLE,
      };
    case "python":
      return {
        lines: ["Print an XCOM line or call the Python SDK helper taskops.push_xcom(...)."],
        example: `print('XCOM {"key": 1}')  # or: taskops.push_xcom(key=1)`,
      };
    case "python_branch":
      return {
        lines: ["Print XCOM lines or call taskops.push_xcom(...) alongside the BRANCH line."],
        example: `print('XCOM {"key": 1}')`,
      };
    case "python_sensor":
      return {
        lines: ["On success auto-publishes ready, result_type, and result (scalar only)."],
      };
    case "sql_execute":
      return {
        lines: [
          "Auto-publishes via fetch_mode: scalar → key scalar; first_row → key first_row (JSON text).",
          "fetch_mode none publishes no keys.",
        ],
      };
    case "sql_check":
      return { lines: ["On success auto-publishes passed, check_mode, and first_row."] };
    case "sql_export":
      return {
        lines: [
          "When rows are exported, auto-publishes row_count, format, output_path, byte_size, and sheets (XLSX).",
          "Zero rows publishes row_count 0 and format without output_path.",
        ],
      };
    case "file_import":
      return {
        lines: [
          "On success auto-publishes rows_imported, target_table, and source_path.",
        ],
      };
    case "file_compress":
      return {
        lines: [
          "On success auto-publishes output_path, file_count, size_bytes, and files (bounded JSON array text).",
        ],
      };
    case "http":
      return {
        lines: ["When the response matches expected_status, auto-publishes output_path, status_code, and headers (JSON text)."],
      };
    case "http_sensor":
      return {
        lines: ["On match auto-publishes status_code, body (bounded text), and matched (true)."],
      };
    case "sftp":
      return {
        lines: ["After a successful put or get, auto-publishes local_path, remote_path, byte_size, and direction."],
      };
    case "sftp_sensor":
      return { lines: ["On success auto-publishes matched_path (JSON array text) and host."] };
    case "sql_sensor":
      return { lines: ["On success auto-publishes first_row and success_condition."] };
    case "external_task_sensor":
      return {
        lines: ["On success auto-publishes external_run_id, external_status, and external_node_id."],
      };
    case "trigger_task":
      return { lines: ["On success auto-publishes child_run_id, target_dag_id, and child_status."] };
    case "short_circuit":
      return {
        lines: [
          "On success auto-publishes proceed (true when downstream continues, false when skipped).",
        ],
      };
    case "timedelta":
      return { lines: ["Wait shows this switch but publishes no XCom keys of its own."] };
    default:
      if (!supportsPassOutput(operator)) return null;
      return {
        lines: ["Custom plugins publish with taskops.push_xcom(...) / ctx.push_xcom(...) or XCOM stdout lines."],
      };
  }
}

/* ------------------------------------------------------------------ */
/* Lookup & plugin fallback                                            */
/* ------------------------------------------------------------------ */

function isBuiltinGuideId(operator: string): operator is NodeOperator {
  return Object.prototype.hasOwnProperty.call(OPERATOR_GUIDE, operator);
}

/** Guide entry for any node operator, including custom plugins and removed plugins. */
export function guideForOperator(
  operator: string | null | undefined,
  pluginEntry: OperatorCatalogEntry | null = null,
): OperatorGuideEntry | null {
  if (!operator) return null;
  if (isBuiltinGuideId(operator)) return OPERATOR_GUIDE[operator];
  return buildPluginGuide(pluginEntry);
}

const PLUGIN_KIND_LABEL: Record<string, string> = {
  standard: "standard",
  branch: "branch",
  sensor: "sensor",
};

/**
 * Build a guide for a custom plugin from its manifest catalog entry.
 *
 * `entry` is null when the plugin is not loaded (removed, renamed, or still
 * loading). That returns a friendly fallback instead of throwing so generic
 * Advanced and placeholder sections remain readable.
 */
export function buildPluginGuide(entry: OperatorCatalogEntry | null): OperatorGuideEntry {
  if (entry === null) {
    return {
      id: "unavailable-plugin",
      label: "Plugin unavailable",
      category: "network",
      builtin: false,
      kind: "standard",
      summary:
        "This operator is not a built-in operator and its plugin is not loaded. It may have been removed, renamed, or the plugin catalog is still loading. The saved node and its configuration are kept read-only so no data is lost; use the Advanced and Placeholders & Rules tabs for the settings that still apply.",
      params: [],
      templateFields: [],
      examples: [
        {
          title: "Read an upstream value in a downstream node",
          description:
            "Generic XCom syntax available in any templated downstream field, regardless of which plugin was removed.",
          language: "bash",
          code: 'echo "{{ xcom.upstream.rows }}"',
        },
      ],
      rules: [
        {
          title: "What still works when a plugin is missing",
          body:
            "You can still read this guide for the shared Advanced settings and placeholder rules. The canvas shows the missing plugin notice and keeps the saved config for inspection; delete the node when it is no longer needed. Restore or reinstall the plugin file under TASKOPS_PLUGINS_DIR and reload Admin → Plugins to bring its own parameter list back.",
        },
      ],
      advancedNotes: [
        "The plugin is not loaded, so its parameter list and XCom keys are unavailable. Generic timeout, retry, and placeholder rules below still apply to executable plugins once restored.",
        "Custom plugins show the Share output (XCom) switch when loaded; sensor plugins also use poke_interval_seconds and soft_fail.",
      ],
      xcom: {
        supported: true,
        note: "Custom plugins can publish XCom when the Share output switch is on; the keys depend on the plugin.",
        keys: [],
      },
    };
  }

  const kind = PLUGIN_KIND_LABEL[entry.kind] ?? "standard";
  const kindSummary =
    kind === "sensor"
      ? " This is a sensor plugin: poke(context) runs once per wake, a truthy result succeeds, and a falsy result reschedules the attempt after poke_interval_seconds."
      : kind === "branch"
        ? " This is a branch plugin: it returns one direct downstream node id, a list of ids, or an empty list to skip every child."
        : "";

  const params: GuideParam[] = entry.params.map((param) => {
    const details: string[] = [];
    if (param.type === "connection") {
      details.push(
        `Connection kind: ${param.connectionKind ?? "any saved connection"}. The inspector shows saved connections of that kind.`,
      );
    }
    if (param.type === "select" && param.options.length > 0) {
      details.push(`Allowed options: ${param.options.map((option) => String(option)).join(", ")}.`);
    }
    if (param.default !== null && param.default !== undefined && param.default !== "") {
      details.push(`Default: ${String(param.default)}.`);
    }
    details.push(
      param.templateable
        ? "Supports {{ var }}, {{ input }}, and {{ xcom }} placeholders."
        : "Plain value; not passed through the template engine.",
    );
    return {
      name: param.name,
      label: param.label,
      type: param.type,
      required: param.required,
      summary:
        param.description.trim() ||
        `Value for ${param.label || param.name} (${param.type}${param.required ? ", required" : ", optional"}).`,
      details,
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
        `Operator id: ${entry.id}. Kind: ${kind}. Category: ${entry.category || "Custom"}.`,
        "The inspector fields are generated from the plugin's MANIFEST params list, including required flags, defaults, select options, and connection kinds.",
        kind === "sensor"
          ? "Sensor plugins read the engine keys poke_interval_seconds (5–86400, default 30) and soft_fail from the node config; those controls appear in the inspector."
          : kind === "branch"
            ? "Branch plugins select direct downstream nodes from their return value; an unknown or non-direct id fails the node."
            : "Standard plugins publish outputs with taskops.push_xcom(...) / ctx.push_xcom(...) or by printing XCOM {json} lines.",
      ],
    },
    {
      title: "Hand-off to downstream nodes",
      body:
        "With Share output (XCom) on, custom plugins (like built-in executable nodes) publish XCOM lines on success. A direct child reads {{ xcom.<node_id>.<key> }}; plugin code can read direct-parent values with taskops.get_xcom() or TASKOPS_XCOM_JSON. Only direct parents are visible.",
    },
  ];

  const advancedNotes: string[] = [
    "timeout_seconds and max_retries follow the shared rules below. Custom plugins are executable nodes; Start, Branch, and Empty are inline controls.",
    "Share output (XCom): available for custom plugins. The plugin must publish keys with taskops.push_xcom(...) or XCOM lines; valid XCom limits are the same as built-in nodes.",
  ];
  if (entry.kind === "sensor") {
    advancedNotes.push(
      "Sensor plugin timeout rule: timeout_seconds bounds the total wait from first_started_at across reschedules; soft_fail turns that timeout into cancelled instead of failed.",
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
        description:
          "Use the taskops SDK inside the plugin (or print an XCOM line) and turn on Share output (XCom) so downstream nodes can read it.",
        language: "python",
        code: 'def run(params, ctx):\n    ctx.push_xcom(rows="42", file="report.csv")\n    return {"status": "ok"}',
      },
      ...(entry.kind === "sensor"
        ? [
            {
              title: "Sensor plugin entry point",
              description:
                "Return a truthy value when ready; a falsy value reschedules after poke_interval_seconds.",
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
      note: "Custom plugins can publish XCom using taskops.push_xcom(...) / ctx.push_xcom(...) or XCOM lines when Share output is on.",
      keys: ["keys chosen by the plugin (max 32 keys, 4096 characters each)"],
    },
  };
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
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

const OPERATOR_ORDER = Array.from(OPERATORS) as string[];
OPERATOR_ORDER.unshift("start");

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
  return texts.filter((text) => text.trim() !== "");
}

function flattenSectionTexts(section: AdvanceGuideSection | PlaceholderGuideSection | TriggerRulesGuideSection): string[] {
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
      texts.push(row.rule, row.label, row.behavior, row.whenItRuns, row.whenItSkips);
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
  const prefix = start > 0 ? "…" : "";
  const suffix = end < chosen.length ? "…" : "";
  return prefix + chosen.slice(start, end) + suffix;
}

/**
 * Case-insensitive keyword search across all built-in operators, loaded custom
 * plugin metadata, and global guide sections.
 */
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

/** Operators grouped in guide display order, filtered by an optional category. */
export function operatorsByCategory(category?: GuideCategoryId): readonly OperatorGuideEntry[] {
  const entries = OPERATOR_ORDER.filter(isBuiltinGuideId).map((id) => OPERATOR_GUIDE[id]);
  const filtered = category ? entries.filter((entry) => entry.category === category) : entries;
  return [...filtered].sort(
    (first, second) => categorySortKey(first.category) - categorySortKey(second.category),
  );
}
