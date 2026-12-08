"""The built-in TaskOps examples, seeded once when the API starts.

Eight small graphs that run with no external connection, no credentials, and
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
                    "printf 'XCOM {\"rows\": \"3\", \"source\": \"orders.csv\"}\\n'\n"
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
                    "echo 'XCOM loaded={{ xcom.transform.clean }}'\n"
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
        _node(
            "plan",
            "Plan three shards",
            "bash",
            {"command": "echo 'Fan-out: dispatching three parallel shards'"},
            position=(280, 180),
        ),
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
            "bash",
            {"command": "echo 'Diamond join: at least one lane succeeded'"},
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

EXAMPLES: tuple[ExampleSpec, ...] = (
    ExampleSpec(
        key="01-hello-parameters",
        name="01 Hello Parameters",
        description=(
            "Run input form with string, select, number, and boolean fields, "
            "rendered into a Python node with {{ input.* }} templates."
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
            "One node fans out to three parallel shards, then a single fan-in "
            "node waits for every shard and sums their XCom values."
        ),
        definition=FAN_OUT_DEFINITION,
    ),
    ExampleSpec(
        key="04-branch-and-diamond-join",
        name="04 Branch and Diamond Join",
        description=(
            "python_branch selects one or both lanes from a run input, and a "
            "diamond join with none_failed_min_one_success runs once."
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
            "A node with max_retries: 1 fails on its first try, reads the "
            "attempt number from taskops.get_context(), and succeeds on retry."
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
                    definition=spec.definition,
                    published=True,
                )
            )
            taken_names.add(spec.name)
            created += 1
        tx.commit()
    if created:
        logger.info("seeded %s built-in example task(s)", created)
    return created
