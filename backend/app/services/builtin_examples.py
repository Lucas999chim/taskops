"""The built-in TaskOps examples, seeded once when the API starts.

Twelve small graphs that run with no external connection, no credentials, and
no schedule. They live in one ``Examples`` folder and are marked
``is_example = true`` so the Admin switch can hide the whole set without
deleting rows, versions, or run history.

Seeding is idempotent by stable ``example_key``: a renamed example keeps its
key and is never duplicated, and an existing task is never overwritten. There
is no environment variable and no background scan; a restart only adds rows
that are missing.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

from sqlalchemy import select

from app.database import immediate_transaction
from app.models.access import TaskFolder
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.services.system_settings import (
    DEFAULT_SHOW_BUILTIN_EXAMPLES,
    SHOW_BUILTIN_EXAMPLES,
    ensure_setting,
)

logger = logging.getLogger("task_orchestrator.builtin_examples")

EXAMPLES_FOLDER_NAME = "Examples"
HELLO_PARAMETERS_KEY = "01-hello-parameters"
CROSS_TASK_EXAMPLE_KEY = "12-cross-task-orchestration"


@dataclass(frozen=True)
class ExampleSpec:
    key: str
    name: str
    description: str
    definition: dict


def _node(
    node_id: str,
    display_name: str,
    operator: str,
    config: dict,
    *,
    position: tuple[int, int],
    inputs: list[dict] | None = None,
    pass_output: bool = False,
    trigger_rule: str | None = None,
) -> dict:
    node: dict = {
        "id": node_id,
        "display_name": display_name,
        "operator": operator,
        "config": config,
        "pass_output_to_downstream": pass_output,
        "position": {"x": position[0], "y": position[1]},
    }
    if inputs:
        node["inputs"] = inputs
    if trigger_rule:
        node["trigger_rule"] = trigger_rule
    return node


def _edge(source: str, target: str, label: str | None = None) -> dict:
    edge = {"source": source, "target": target}
    if label:
        edge["label"] = label
    return edge


PARAMETER_DEFINITION = {
    "nodes": [
        _node(
            "start",
            "Start",
            "start",
            {},
            position=(40, 160),
            inputs=[
                {
                    "name": "name",
                    "type": "string",
                    "required": True,
                    "default": "Ada",
                },
                {
                    "name": "greeting",
                    "type": "select",
                    "required": True,
                    "options": ["Hello", "Hi", "Welcome"],
                    "default": "Hello",
                },
                {
                    "name": "repeat",
                    "type": "number",
                    "required": True,
                    "default": 2,
                },
                {
                    "name": "excited",
                    "type": "boolean",
                    "required": False,
                    "default": True,
                },
            ],
        ),
        _node(
            "render",
            "Render greeting",
            "python",
            {
                "code": (
                    "repeat = {{ input.repeat }}\n"
                    "name = {{ input.name }}\n"
                    "greeting = {{ input.greeting }}\n"
                    "excited = {{ input.excited }}\n"
                    "suffix = \"!\" if excited else \".\"\n"
                    "for index in range(1, repeat + 1):\n"
                    "    print(f\"{index}. {greeting}, {name}{suffix}\")\n"
                    "print(\"Run macros: ds={{ ds }} run_id={{ run.id }} dag={{ run.dag_name }}\")\n"
                    "print(\"Rendered from the run input form at execution time.\")\n"
                )
            },
            position=(360, 160),
        ),
    ],
    "edges": [_edge("start", "render")],
}

XCOM_DEFINITION = {
    "nodes": [
        _node(
            "start",
            "Start",
            "start",
            {},
            position=(40, 180),
        ),
        _node(
            "extract",
            "Extract",
            "bash",
            {
                "command": (
                    "echo 'Extract: reading three sample rows'\n"
                    "echo 'XCOM {\"rows\": \"3\", \"source\": \"orders.csv\"}'\n"
                )
            },
            position=(300, 180),
            pass_output=True,
        ),
        _node(
            "transform",
            "Transform",
            "python",
            {
                "code": (
                    "from taskops import get_xcom, push_xcom\n"
                    "rows = get_xcom('extract', 'rows')\n"
                    "source = get_xcom('extract', 'source')\n"
                    "print(f'Transform: cleaning {rows} rows from {source}')\n"
                    "cleaned = int(rows) * 2\n"
                    "push_xcom(clean=cleaned, note=f'{source} normalized')\n"
                    "print(f'Transform: produced {cleaned} clean values')\n"
                )
            },
            position=(560, 180),
            pass_output=True,
        ),
        _node(
            "load",
            "Load",
            "bash",
            {
                "command": (
                    "echo 'Load: writing summary for {{ xcom.transform.note }}'\n"
                    "echo 'XCOM {\"loaded\": \"{{ xcom.transform.clean }}\"}'\n"
                )
            },
            position=(820, 180),
        ),
    ],
    "edges": [
        _edge("start", "extract"),
        _edge("extract", "transform"),
        _edge("transform", "load"),
    ],
}

FAN_OUT_DEFINITION = {
    "nodes": [
        _node("start", "Start", "start", {}, position=(40, 180)),
        _node("plan", "Fan-out anchor", "empty", {}, position=(280, 180)),
        _node(
            "shard-a",
            "Shard A",
            "python",
            {
                "code": (
                    "from taskops import push_xcom\n"
                    "print('Shard A: processed 10 rows')\n"
                    "push_xcom(count=10)\n"
                )
            },
            position=(540, 60),
            pass_output=True,
        ),
        _node(
            "shard-b",
            "Shard B",
            "python",
            {
                "code": (
                    "from taskops import push_xcom\n"
                    "print('Shard B: processed 20 rows')\n"
                    "push_xcom(count=20)\n"
                )
            },
            position=(540, 180),
            pass_output=True,
        ),
        _node(
            "shard-c",
            "Shard C",
            "python",
            {
                "code": (
                    "from taskops import push_xcom\n"
                    "print('Shard C: processed 30 rows')\n"
                    "push_xcom(count=30)\n"
                )
            },
            position=(540, 300),
            pass_output=True,
        ),
        _node(
            "collect",
            "Fan-in total",
            "python",
            {
                "code": (
                    "from taskops import get_xcom\n"
                    "names = ('shard-a', 'shard-b', 'shard-c')\n"
                    "total = sum(int(get_xcom(name, 'count')) for name in names)\n"
                    "print(f'Fan-in complete: {total} rows from three shards')\n"
                )
            },
            position=(820, 180),
        ),
    ],
    "edges": [
        _edge("start", "plan"),
        _edge("plan", "shard-a"),
        _edge("plan", "shard-b"),
        _edge("plan", "shard-c"),
        _edge("shard-a", "collect"),
        _edge("shard-b", "collect"),
        _edge("shard-c", "collect"),
    ],
}

BRANCH_DEFINITION = {
    "nodes": [
        _node(
            "start",
            "Start",
            "start",
            {},
            position=(40, 180),
            inputs=[
                {
                    "name": "lane",
                    "type": "select",
                    "required": True,
                    "options": ["left", "right", "both"],
                    "default": "both",
                }
            ],
        ),
        _node(
            "route",
            "Route by lane",
            "python_branch",
            {
                "code": (
                    "lane = {{ input.lane }}\n"
                    "if lane == 'both':\n"
                    "    print('BRANCH [\"left\", \"right\"]')\n"
                    "elif lane == 'left':\n"
                    "    print('BRANCH [\"left\"]')\n"
                    "else:\n"
                    "    print('BRANCH [\"right\"]')\n"
                )
            },
            position=(300, 180),
        ),
        _node(
            "left",
            "Left lane",
            "bash",
            {"command": "echo 'Left lane selected'"},
            position=(560, 80),
        ),
        _node(
            "right",
            "Right lane",
            "bash",
            {"command": "echo 'Right lane selected'"},
            position=(560, 280),
        ),
        _node(
            "join",
            "Diamond join",
            "empty",
            {},
            position=(820, 180),
            trigger_rule="none_failed_min_one_success",
        ),
    ],
    "edges": [
        _edge("start", "route"),
        _edge("route", "left"),
        _edge("route", "right"),
        _edge("left", "join"),
        _edge("right", "join"),
    ],
}

FAILURE_DEFINITION = {
    "nodes": [
        _node("start", "Start", "start", {}, position=(40, 180)),
        _node(
            "branch-a",
            "Branch A fails",
            "bash",
            {"command": "echo 'Branch A: failing on purpose'; exit 3"},
            position=(300, 80),
        ),
        _node(
            "branch-b",
            "Branch B succeeds",
            "bash",
            {"command": "echo 'Branch B: independent work completed'"},
            position=(300, 280),
        ),
        _node(
            "cleanup",
            "Cleanup (all_done)",
            "bash",
            {"command": "echo 'Cleanup: runs even though Branch A failed'"},
            position=(580, 180),
            trigger_rule="all_done",
        ),
    ],
    "edges": [
        _edge("start", "branch-a"),
        _edge("start", "branch-b"),
        _edge("branch-a", "cleanup"),
        _edge("branch-b", "cleanup"),
    ],
}

RETRY_DEFINITION = {
    "nodes": [
        _node("start", "Start", "start", {}, position=(40, 180)),
        _node(
            "flaky",
            "Flaky then retried",
            "python",
            {
                "code": (
                    "from taskops import get_context\n"
                    "attempt = get_context()['attempt']\n"
                    "print(f'Attempt {attempt}: reading the retry context')\n"
                    "if attempt == 1:\n"
                    "    raise SystemExit('first attempt fails on purpose')\n"
                    "print('Second attempt succeeded after an automatic retry')\n"
                ),
                "max_retries": 1,
                "retry_delay_seconds": 1,
            },
            position=(300, 180),
        ),
        _node(
            "after",
            "After retry",
            "bash",
            {"command": "echo 'Downstream node ran after the retry succeeded'"},
            position=(580, 180),
        ),
    ],
    "edges": [_edge("start", "flaky"), _edge("flaky", "after")],
}

HYBRID_DEFINITION = {
    "nodes": [
        _node("start", "Start", "start", {}, position=(40, 180)),
        _node(
            "shell",
            "Shell produces data",
            "bash",
            {
                "command": (
                    "echo 'Shell: generating values'\n"
                    "printf 'XCOM {\"lines\": \"4\"}\\n'\n"
                )
            },
            position=(300, 180),
            pass_output=True,
        ),
        _node(
            "python",
            "Python consumes data",
            "python",
            {
                "code": (
                    "from taskops import get_xcom\n"
                    "lines = int(get_xcom('shell', 'lines'))\n"
                    "print(f'Python: received {lines} lines from the shell node')\n"
                    "for index in range(1, lines + 1):\n"
                    "    print(f'  row {index}: value={index * index}')\n"
                )
            },
            position=(580, 180),
        ),
    ],
    "edges": [_edge("start", "shell"), _edge("shell", "python")],
}

PLUGIN_DEFINITION = {
    "nodes": [
        _node("start", "Start", "start", {}, position=(40, 180)),
        _node(
            "echo",
            "Example Echo plugin",
            "example_echo",
            {
                "message": "Hello from a custom operator",
                "notes": "Loaded from plugins/example_echo.py",
                "count": 3,
                "verbose": False,
                "mode": "fast",
            },
            position=(300, 180),
            pass_output=True,
        ),
        _node(
            "report",
            "Report plugin output",
            "python",
            {
                "code": (
                    "from taskops import get_xcom\n"
                    "message = get_xcom('echo', 'message')\n"
                    "mode = get_xcom('echo', 'mode')\n"
                    "print(f'Plugin returned message={message!r} mode={mode!r}')\n"
                )
            },
            position=(580, 180),
        ),
    ],
    "edges": [_edge("start", "echo"), _edge("echo", "report")],
}

SHORT_CIRCUIT_BRANCH_DEFINITION = {
    "nodes": [
        _node(
            "start",
            "Start",
            "start",
            {},
            position=(40, 180),
            inputs=[
                {
                    "name": "proceed",
                    "type": "boolean",
                    "required": False,
                    "default": True,
                },
                {
                    "name": "row_count",
                    "type": "number",
                    "required": True,
                    "default": 25,
                },
            ],
        ),
        _node(
            "gate",
            "Proceed gate",
            "short_circuit",
            {
                "mode": "template",
                "template": "{{ input.proceed }}",
                "comparator": "truthy",
            },
            position=(300, 180),
        ),
        _node(
            "prepare",
            "Prepare payload",
            "python",
            {
                "code": (
                    "from taskops import push_xcom\n"
                    "row_count = {{ input.row_count }}\n"
                    "push_xcom(row_count=row_count)\n"
                    "print(f'Prepared payload with row_count={row_count}')\n"
                )
            },
            position=(560, 180),
            pass_output=True,
        ),
        _node(
            "route",
            "Route by row count",
            "branch",
            {
                "left_node": "prepare",
                "left_field": "row_count",
                "op": ">=",
                "right": 10,
            },
            position=(820, 180),
        ),
        _node(
            "batch-path",
            "Batch path",
            "bash",
            {"command": "echo 'Batch path selected (row_count >= 10)'"},
            position=(1080, 90),
        ),
        _node(
            "light-path",
            "Light path",
            "bash",
            {"command": "echo 'Light path selected (row_count < 10)'"},
            position=(1080, 270),
        ),
        _node(
            "join",
            "Join branches",
            "empty",
            {},
            position=(1340, 180),
            trigger_rule="none_failed_min_one_success",
        ),
        _node(
            "audit-tail",
            "Audit tail (all_done)",
            "bash",
            {"command": "echo 'Audit tail executed (all_done)'"},
            position=(1600, 180),
            trigger_rule="all_done",
        ),
    ],
    "edges": [
        _edge("start", "gate"),
        _edge("gate", "prepare"),
        _edge("prepare", "route"),
        _edge("route", "batch-path", label="true"),
        _edge("route", "light-path", label="false"),
        _edge("batch-path", "join"),
        _edge("light-path", "join"),
        _edge("join", "audit-tail"),
    ],
}

MACROS_ARCHIVE_DEFINITION = {
    "nodes": [
        _node(
            "start",
            "Start",
            "start",
            {},
            position=(40, 180),
            inputs=[
                {
                    "name": "prefix",
                    "type": "string",
                    "required": True,
                    "default": "daily-report",
                }
            ],
        ),
        _node(
            "generate",
            "Generate files",
            "python",
            {
                "code": (
                    "import csv\n"
                    "import json\n"
                    "import os\n"
                    "from pathlib import Path\n"
                    "prefix = {{ input.prefix }}\n"
                    "ds = '{{ ds }}'\n"
                    "ds_nodash = '{{ ds_nodash }}'\n"
                    "yesterday_ds = '{{ yesterday_ds }}'\n"
                    "run_id = '{{ run.id }}'\n"
                    "dag_name = '{{ run.dag_name }}'\n"
                    "run_dir = Path(os.environ['TASKOPS_RUN_DIR'])\n"
                    "run_dir.mkdir(parents=True, exist_ok=True)\n"
                    "csv_name = f'{prefix}-{ds_nodash}.csv'\n"
                    "manifest_name = f'manifest-{ds_nodash}.json'\n"
                    "with (run_dir / csv_name).open('w', newline='', encoding='utf-8') as handle:\n"
                    "    writer = csv.writer(handle)\n"
                    "    writer.writerow(['ds', 'yesterday_ds', 'run_id', 'dag_name'])\n"
                    "    writer.writerow([ds, yesterday_ds, run_id, dag_name])\n"
                    "manifest = {\n"
                    "    'ds': ds,\n"
                    "    'ds_nodash': ds_nodash,\n"
                    "    'yesterday_ds': yesterday_ds,\n"
                    "    'run_id': run_id,\n"
                    "    'dag_name': dag_name,\n"
                    "    'csv_file': csv_name,\n"
                    "}\n"
                    "(run_dir / manifest_name).write_text(\n"
                    "    json.dumps(manifest, indent=2), encoding='utf-8'\n"
                    ")\n"
                    "print(f'Generated {csv_name} and {manifest_name} for ds={ds} yesterday={yesterday_ds}')\n"
                )
            },
            position=(300, 180),
        ),
        _node(
            "archive",
            "Archive ZIP",
            "file_compress",
            {
                "action": "compress",
                "format": "zip",
                "source_paths": "{{ input.prefix }}-{{ ds_nodash }}.csv\nmanifest-{{ ds_nodash }}.json",
                "output_path": "artifacts/{{ input.prefix }}-{{ ds_nodash }}.zip",
                "overwrite": True,
            },
            position=(560, 180),
            pass_output=True,
        ),
        _node(
            "unpack",
            "Extract ZIP",
            "file_compress",
            {
                "action": "extract",
                "format": "zip",
                "source_paths": "artifacts/{{ input.prefix }}-{{ ds_nodash }}.zip",
                "output_path": "verified",
                "overwrite": True,
            },
            position=(820, 180),
        ),
        _node(
            "verify",
            "Verify archive",
            "python",
            {
                "code": (
                    "import json\n"
                    "import os\n"
                    "from pathlib import Path\n"
                    "prefix = {{ input.prefix }}\n"
                    "ds = '{{ ds }}'\n"
                    "ds_nodash = '{{ ds_nodash }}'\n"
                    "run_dir = Path(os.environ['TASKOPS_RUN_DIR'])\n"
                    "csv_name = f'{prefix}-{ds_nodash}.csv'\n"
                    "manifest_name = f'manifest-{ds_nodash}.json'\n"
                    "csv_path = run_dir / 'verified' / csv_name\n"
                    "manifest_path = run_dir / 'verified' / manifest_name\n"
                    "if not csv_path.exists():\n"
                    "    raise SystemExit(f'missing extracted csv: {csv_path}')\n"
                    "if not manifest_path.exists():\n"
                    "    raise SystemExit(f'missing extracted manifest: {manifest_path}')\n"
                    "manifest = json.loads(manifest_path.read_text(encoding='utf-8'))\n"
                    "assert manifest['ds'] == ds, manifest\n"
                    "assert manifest['csv_file'] == csv_name, manifest\n"
                    "artifact_path = f'artifacts/{prefix}-{ds_nodash}.zip'\n"
                    "csv_text = csv_path.read_text(encoding='utf-8')\n"
                    "assert ds in csv_text, csv_text\n"
                    "print(f'Verified ZIP round-trip for {artifact_path} (ds={ds})')\n"
                )
            },
            position=(1080, 180),
        ),
    ],
    "edges": [
        _edge("start", "generate"),
        _edge("generate", "archive"),
        _edge("archive", "unpack"),
        _edge("unpack", "verify"),
    ],
}

WAIT_SENSOR_DEFINITION = {
    "nodes": [
        _node("start", "Start", "start", {}, position=(40, 180)),
        _node(
            "brief-wait",
            "Brief wait",
            "timedelta",
            {
                "mode": "duration",
                "seconds": 1,
            },
            position=(300, 180),
        ),
        _node(
            "write-marker",
            "Write marker",
            "python",
            {
                "code": (
                    "import json\n"
                    "import os\n"
                    "from pathlib import Path\n"
                    "run_dir = Path(os.environ['TASKOPS_RUN_DIR'])\n"
                    "run_dir.mkdir(parents=True, exist_ok=True)\n"
                    "marker_name = 'ready-{{ ds_nodash }}.json'\n"
                    "payload = {'ds': '{{ ds }}', 'run_id': '{{ run.id }}', 'ready': True}\n"
                    "(run_dir / marker_name).write_text(\n"
                    "    json.dumps(payload, indent=2), encoding='utf-8'\n"
                    ")\n"
                    "print(f'Wrote marker file {marker_name}')\n"
                )
            },
            position=(560, 180),
        ),
        _node(
            "wait-marker",
            "Wait for marker",
            "python_sensor",
            {
                "code": (
                    "import os\n"
                    "from pathlib import Path\n"
                    "\n"
                    "def poke(context):\n"
                    "    marker_name = 'ready-{{ ds_nodash }}.json'\n"
                    "    marker = Path(os.environ['TASKOPS_RUN_DIR']) / marker_name\n"
                    "    if marker.exists():\n"
                    "        return marker_name\n"
                    "    return False\n"
                ),
                "poke_interval_seconds": 5,
                "soft_fail": False,
            },
            position=(820, 180),
            pass_output=True,
        ),
        _node(
            "finish",
            "Confirm marker",
            "python",
            {
                "code": (
                    "from taskops import get_xcom\n"
                    "ready = get_xcom('wait-marker', 'ready')\n"
                    "marker = get_xcom('wait-marker', 'result')\n"
                    "print(f'Sensor confirmed marker={marker} ready={ready}')\n"
                )
            },
            position=(1080, 180),
        ),
    ],
    "edges": [
        _edge("start", "brief-wait"),
        _edge("brief-wait", "write-marker"),
        _edge("write-marker", "wait-marker"),
        _edge("wait-marker", "finish"),
    ],
}


def _cross_task_definition(target_dag_id: int) -> dict:
    return {
        "nodes": [
            _node(
                "start",
                "Start",
                "start",
                {},
                position=(40, 180),
                inputs=[
                    {
                        "name": "callee_name",
                        "type": "string",
                        "required": True,
                        "default": "TaskOps",
                    }
                ],
            ),
            _node(
                "trigger-child",
                "Trigger child task",
                "trigger_task",
                {
                    "target_dag_id": str(target_dag_id),
                    "wait_for_completion": False,
                    "inputs": {
                        "name": "{{ input.callee_name }}",
                        "greeting": "Welcome",
                        "repeat": 2,
                        "excited": True,
                    },
                },
                position=(300, 180),
                pass_output=True,
            ),
            _node(
                "wait-child",
                "Wait for child run",
                "external_task_sensor",
                {
                    "external_dag_id": str(target_dag_id),
                    "match_mode": "exact_run_id",
                    "external_run_id": "{{ xcom.trigger-child.child_run_id }}",
                    "poke_interval_seconds": 5,
                    "allowed_states": ["success"],
                    "failed_states": ["failed", "cancelled"],
                },
                position=(580, 180),
                pass_output=True,
            ),
            _node(
                "summarize",
                "Summarize child run",
                "python",
                {
                    "code": (
                        "from taskops import get_xcom\n"
                        "child_run_id = get_xcom('wait-child', 'external_run_id')\n"
                        "child_status = get_xcom('wait-child', 'external_status')\n"
                        "print(\n"
                        "    f'Cross-task orchestration complete: '\n"
                        "    f'child_run_id={child_run_id} status={child_status}'\n"
                        ")\n"
                    )
                },
                position=(860, 180),
            ),
        ],
        "edges": [
            _edge("start", "trigger-child"),
            _edge("trigger-child", "wait-child"),
            _edge("wait-child", "summarize"),
        ],
    }

EXAMPLES: tuple[ExampleSpec, ...] = (
    ExampleSpec(
        key="01-hello-parameters",
        name="01 Hello Parameters",
        description=(
            "Run input form with string, select, number, and boolean fields, "
            "rendered into a Python node alongside built-in macros "
            "({{ ds }}, {{ run.id }}, {{ run.dag_name }})."
        ),
        definition=PARAMETER_DEFINITION,
    ),
    ExampleSpec(
        key="02-xcom-etl-pipeline",
        name="02 XCom ETL Pipeline",
        description=(
            "Extract, transform, and load across three nodes, passing values "
            "with taskops.push_xcom and taskops.get_xcom."
        ),
        definition=XCOM_DEFINITION,
    ),
    ExampleSpec(
        key="03-fan-out-fan-in",
        name="03 Fan-out Fan-in",
        description=(
            "An empty fan-out anchor dispatches three parallel shards, then a "
            "single fan-in node waits for every shard and sums their XCom values."
        ),
        definition=FAN_OUT_DEFINITION,
    ),
    ExampleSpec(
        key="04-branch-and-diamond-join",
        name="04 Branch and Diamond Join",
        description=(
            "python_branch selects one or both lanes from a run input, and an "
            "empty diamond join with none_failed_min_one_success runs once."
        ),
        definition=BRANCH_DEFINITION,
    ),
    ExampleSpec(
        key="05-partial-failure-and-cleanup",
        name="05 Partial Failure and Cleanup",
        description=(
            "Branch A fails while the independent Branch B succeeds; a cleanup "
            "node with trigger_rule all_done still runs."
        ),
        definition=FAILURE_DEFINITION,
    ),
    ExampleSpec(
        key="06-retry-and-context",
        name="06 Retry and Context",
        description=(
            "A node with max_retries: 1 and retry_delay_seconds: 1 fails on its "
            "first try, reads the attempt number from taskops.get_context(), "
            "and succeeds on retry."
        ),
        definition=RETRY_DEFINITION,
    ),
    ExampleSpec(
        key="07-shell-and-python-hybrid",
        name="07 Shell and Python Hybrid",
        description=(
            "A Bash node publishes data through XCom and a Python node consumes "
            "it, showing both stdout logs and cross-operator hand-off."
        ),
        definition=HYBRID_DEFINITION,
    ),
    ExampleSpec(
        key="08-custom-plugin-demo",
        name="08 Custom Plugin Demo",
        description=(
            "Calls the example_echo custom operator from plugins/ and reports "
            "the XCom values it returns."
        ),
        definition=PLUGIN_DEFINITION,
    ),
    ExampleSpec(
        key="09-branch-and-short-circuit",
        name="09 Branch and Short Circuit",
        description=(
            "Combines a template-mode short_circuit gate, a no-code branch "
            "comparison on XCom output, an empty diamond join, and an all_done "
            "audit tail."
        ),
        definition=SHORT_CIRCUIT_BRANCH_DEFINITION,
    ),
    ExampleSpec(
        key="10-date-macros-and-file-archive",
        name="10 Date Macros and File Archive",
        description=(
            "Uses built-in date and run macros to generate CSV and JSON files "
            "in the run folder, compresses and extracts a ZIP archive with "
            "file_compress, and exposes the archive in Run Artifacts."
        ),
        definition=MACROS_ARCHIVE_DEFINITION,
    ),
    ExampleSpec(
        key="11-wait-and-python-sensor",
        name="11 Wait and Python Sensor",
        description=(
            "Demonstrates reschedule-backed timedelta waits and a python_sensor "
            "poke(context) check that publishes its matched marker through XCom."
        ),
        definition=WAIT_SENSOR_DEFINITION,
    ),
    ExampleSpec(
        key=CROSS_TASK_EXAMPLE_KEY,
        name="12 Cross-Task Orchestration",
        description=(
            "Triggers 01 Hello Parameters with trigger_task using templated "
            "inputs, then waits for that exact child run with "
            "external_task_sensor."
        ),
        # Resolved dynamically against the seeded 01-hello-parameters DAG id.
        definition=_cross_task_definition(0),
    ),
)


def seed_builtin_examples() -> int:
    """Create the Examples folder and any missing example task.

    Returns the number of tasks created. Existing tasks are never modified:
    the stable ``example_key`` (not the display name) decides whether a task
    already exists, so renaming one cannot create a duplicate.
    """
    created = 0
    # One transaction under the shared advisory lock: two API replicas that
    # start together cannot both create the folder or the same example.
    with immediate_transaction() as tx:
        session = tx.session
        # Persist the documented default so the switch exists from day one.
        ensure_setting(session, SHOW_BUILTIN_EXAMPLES, DEFAULT_SHOW_BUILTIN_EXAMPLES)
        folder = session.scalar(
            select(TaskFolder).where(TaskFolder.name == EXAMPLES_FOLDER_NAME)
        )
        if folder is None:
            folder = TaskFolder(name=EXAMPLES_FOLDER_NAME, is_example=True)
            session.add(folder)
            session.flush()
        elif not folder.is_example:
            folder.is_example = True

        existing_keys = set(
            session.scalars(
                select(Dag.example_key).where(Dag.example_key.is_not(None))
            ).all()
        )
        taken_names = set(session.scalars(select(Dag.name)).all())
        for spec in EXAMPLES:
            if spec.key in existing_keys:
                continue
            if spec.name in taken_names:
                # A user task already owns the display name. Never rename or
                # overwrite it; leave this example out and keep starting clean.
                logger.warning(
                    "built-in example %s skipped: task name %r already exists",
                    spec.key,
                    spec.name,
                )
                continue
            definition = spec.definition
            if spec.key == CROSS_TASK_EXAMPLE_KEY:
                target_dag_id = session.scalar(
                    select(Dag.id).where(Dag.example_key == HELLO_PARAMETERS_KEY)
                )
                if target_dag_id is None:
                    logger.warning(
                        "built-in example %s skipped: prerequisite example %r not found",
                        spec.key,
                        HELLO_PARAMETERS_KEY,
                    )
                    continue
                definition = _cross_task_definition(int(target_dag_id))
            dag = Dag(
                name=spec.name,
                description=spec.description,
                folder_id=folder.id,
                is_example=True,
                example_key=spec.key,
            )
            session.add(dag)
            session.flush()
            session.add(
                DagVersion(
                    dag_id=dag.id,
                    version=1,
                    definition=definition,
                    published=True,
                )
            )
            taken_names.add(spec.name)
            created += 1
        tx.commit()
    if created:
        logger.info("seeded %s built-in example task(s)", created)
    return created
