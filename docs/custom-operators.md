# Custom operator plugins

TaskOps can load custom operators from Python files outside the application
image. The API and worker scan one directory, `TASKOPS_PLUGINS_DIR`, and merge
the loaded plugins into `GET /operators/catalog` next to the twenty-three built-in
operators. Editing, adding, or deleting a file is picked up without a restart;
the Admin → Plugins page also offers a one-click reload.

## Mount the directory

The directory is a read-only input to the API and worker:

```yaml
# docker-compose.yml
services:
  api:
    environment:
      TASKOPS_PLUGINS_DIR: /plugins
    volumes:
      - ./plugins:/plugins:ro
```

- `TASKOPS_PLUGINS_DIR` may be absolute or relative to the process working
  directory. Empty or unset means no custom operators; a missing directory is
  reported by the admin page but never fails the catalog.
- A plugin is either a top-level `*.py` file or a package directory that has an
  `__init__.py`. Nested directories are not scanned as separate plugins.
- Names starting with `_` or `.` are never loaded as plugins, so `_shared/` can
  hold helper modules. The plugins root is placed on `sys.path`, so plugins can
  import them with `from _shared.helper import value`.
- A symlink must resolve inside the plugins root. A link that escapes the root
  is reported as a load error.

## MANIFEST

A file or package exposes a `MANIFEST` mapping:

```python
MANIFEST = {
    "id": "load_warehouse",
    "label": "Load Warehouse",
    "category": "Custom",
    "description": "Runs one query and publishes the row count.",
    "icon": "Database",
    "kind": "standard",
    "params": [
        {
            "name": "source",
            "label": "Source",
            "type": "connection",
            "connection_kind": "data_source",
            "required": True,
        },
        {
            "name": "sql",
            "label": "SQL",
            "type": "text",
            "required": True,
            "templateable": True,
        },
    ],
}
```

| Key | Required | Meaning |
| --- | --- | --- |
| `id` | Yes | Operator ID, `[A-Za-z_][A-Za-z0-9_-]{0,63}`. Must not match a built-in operator or another loaded plugin. |
| `label` | Yes | Display name in the palette and inspector. |
| `category` | No | Palette group; default `Custom`. Built-in categories include `Code`, `Command`, `Database`, `Network`, `Remote`, `Control`, `Messaging`, and `Examples`. |
| `description` | No | One-line help text. |
| `icon` | No | Lucide icon name. Unknown names fall back to `Puzzle`. |
| `kind` | No | `standard` (default), `branch`, or `sensor`. |
| `params` | No | List of parameter objects. |

Each parameter accepts:

| Field | Meaning |
| --- | --- |
| `name` | Config key, `[A-Za-z_][A-Za-z0-9_]{0,63}`. |
| `label` | Field label; defaults to the name with spaces. |
| `type` | `string`, `text`, `number`, `boolean`, `select`, or `connection`. |
| `required` | Rejects publish and debug when the value is empty. |
| `default` | Used for a fresh node and when the saved config omits the key. |
| `options` | Allowed values for `select`. |
| `connection_kind` | Required for `connection`: `data_source`, `host`, `http_connection`, or `smtp_connection`. |
| `templateable` | Allows `{{ xcom.up.key }}` substitution; defaults to true for `string` and `text`. |
| `description` | Help text shown in the inspector. |

### Parameter types

| Type | Stored value | Inspector control |
| --- | --- | --- |
| `string` | String | Single-line input |
| `text` | String | Multi-line editor |
| `number` | Number | Numeric input |
| `boolean` | Boolean | Switch |
| `select` | One of `options` | Dropdown |
| `connection` | Connection name or ID | Dropdown filtered by `connection_kind` |

Missing required values fail the attempt before the plugin runs. A `select`
value must be one of `options` when `options` is non-empty. Connection values
are resolved by the parent process, so no credential is sent to the plugin.

## Entry point

A plugin defines `run(params, ctx)`; `execute(params, ctx)` is accepted as an
alias. `params` contains the saved config, with manifest defaults filled in.
For a `connection` parameter the value is the saved connection name or ID, not
a credential.

`ctx` exposes the same helpers as the `taskops` module:

```python
def run(params, ctx):
    ctx.push_xcom(rows="2")
    upstream = ctx.get_xcom("seed", "token", default="none")
    me = ctx.get_context()
    connection = ctx.get_connection(params["source"])
    return {"status": "ok"}
```

For a `standard` plugin the return value is ignored; publish outputs with
`push_xcom`. For a `kind: "branch"` plugin the return value selects downstream
nodes: return a node ID or a list of node IDs. An empty list follows no branch.
Every returned node must be a direct downstream node.

## Sensor plugins

A plugin with `"kind": "sensor"` waits instead of holding a worker slot. It
defines `poke(context)` and does not define the standard `run` entry point:

```python
MANIFEST = {
    "id": "wait_for_file",
    "label": "Wait for File",
    "category": "Custom",
    "kind": "sensor",
    "params": [
        {"name": "path", "label": "Path", "type": "string", "required": True},
    ],
}

def poke(context):
    import os
    return os.path.exists(context.params["path"])
```

- `poke(context)` runs once per wake in the same isolated interpreter as the
  `python` operator: same connection broker, log masking, limits, environment,
  and working directory.
- The return value follows normal Python truthiness. A truthy value succeeds
  the attempt. A falsy value or `None` parks it as `rescheduled` and releases
  all worker slots until the next check.
- `context.params` holds the saved manifest parameters, with defaults filled
  in. `context.push_xcom`, `context.get_xcom`, `context.get_connection`, and
  `context.get_context` work exactly as they do for a standard plugin.
- An exception follows the normal retry policy: the traceback is written to
  the attempt log and the attempt fails (a retryable failure when retries are
  configured).
- The engine keys `poke_interval_seconds` (integer or float, 5–86400, default
  30) and `soft_fail` (boolean, default false) are read from the node config.
  The inspector shows both controls for a sensor plugin. With `soft_fail` on,
  a timeout marks the attempt `cancelled` instead of `failed`.
- A debug or try-run pokes once. If the condition is not ready, it finishes
  as a successful preview and reports the would-be wake instead of waiting.
- A tag in the Admin → Plugins table and the operator catalog shows the
  `sensor` kind. A plugin without `kind` keeps the original `standard`
  behaviour.

## TaskOps Python SDK

`python`, `python_branch`, and plugin nodes can import the bundled SDK:

```python
from taskops import get_connection, get_context, get_xcom, push_xcom, variable
```

### Connections

`get_connection(name, kind=None)` returns a hook for an existing saved
connection. `kind` is optional when the name is unique across all four kinds.
It accepts the storage name or a friendly alias.

| Kind | Aliases | Hook methods |
| --- | --- | --- |
| `data_source` | — | `query(sql, params=None)`, `execute(sql, params=None)`, `connect()` (DB-API-shaped proxy) |
| `host` | `ssh`, `sftp` | `run(cmd)`, `get_file(remote, local)`, `put_file(local, remote)`, `listdir(path)`, `exists(path)` |
| `http_connection` | `http` | `request(method, path, headers=None, body=None, json=None)`, `get`, `post`, `put`, `patch`, `delete` |
| `smtp_connection` | `smtp`, `email` | `send_email(to, subject, body_text="", body_html="", cc=None, bcc=None, attachments=None)` |

```python
rows = get_connection("warehouse").query("select 1 as n")
host = get_connection("edge", kind="host")
result = host.run("hostname")
response = get_connection("billing", kind="http").get("/health")
```

An unknown name raises `ConnectionNotFoundError`. A name that exists in more
than one kind without `kind` raises `AmbiguousConnectionError`. The hooks print
only metadata in `repr`/`str`; the parent performs the operation and masks
credential values from the attempt log.

### XCom

- `get_xcom()` returns `{node_id: {key: value}}` for every direct parent.
- `get_xcom("up")` returns that parent's values.
- `get_xcom("up", "token")` returns one value.
- `get_xcom(key="token")` searches direct parents and raises
  `XcomLookupError` when more than one publishes that key.

`push_xcom(**kwargs)` publishes string, number, or boolean values through the
existing `XCOM` stdout protocol. Only direct parents are visible; a node that is
not upstream returns the default.

### Variables

`variable(key, default=...)` reads a task-local variable first, then a
team-scoped centralized Variable for a team the run's triggering identity
belongs to, then a Global centralized Variable. It returns the string value. A
missing key raises `KeyError` unless `default` is supplied. Secret centralized
Variables are decrypted in the parent process, registered with the log masker,
and masked in the attempt log. The masker only redacts secrets of at least 4
characters (`_REDACT_MIN = 4`) inside a line; a shorter secret is masked only
when it is the whole trimmed line.

### Context

`get_context()` returns `run_id`, `dag_id`, `attempt_id`, `node_id`, `mode`,
`workdir`, and `run_dir`. Outside a node the identity fields are `None` and
`workdir` is the current directory. Inside a node, `run_dir` (also
`TASKOPS_RUN_DIR`) is a per-attempt staged view whose new or changed files are
promoted into the shared run folder when the node finishes; pass relative file
paths to downstream nodes, never that attempt's literal absolute `run_dir` path.

### Local tests

`taskops.testing.mock_connections` replaces the broker with in-process fakes:

```python
import taskops
from taskops.testing import mock_connections

with mock_connections({
    "warehouse": {"kind": "data_source", "rows": [{"n": 1}]},
    "edge": {"kind": "ssh", "run": lambda command: {"exit_code": 0, "stdout": "ok"}},
    "api": {"kind": "http", "status_code": 200},
    "mail": {"kind": "smtp", "to": ["ops@example.com"]},
}):
    assert taskops.get_connection("warehouse").query("select 1") == [{"n": 1}]
```

The mock also accepts `query`, `execute`, `get_file`, `put_file`, `listdir`,
`exists`, `http_request`, `smtp_send`, `connect`, and `rows`. Each spec needs a
`kind`; a list of specs with `name` is accepted as well.

## Admin → Plugins

The Admin page has a **Plugins** tab for global admins. It calls
`GET /admin/plugins` and shows:

- the configured directory and whether it is ready, missing, or unset;
- the loaded plugin count, load-error count, and the last scan time;
- every loaded plugin with name, operator ID, category, kind, file path, and
  modification time;
- a red card per file that failed to load, including the parse or manifest
  error;
- an empty state with the `TASKOPS_PLUGINS_DIR` and Compose mount examples.

**Reload plugins** calls `POST /admin/plugins/reload`, which forces a rescan and
returns the same shape. The page then clears the browser's operator catalog
cache, so returning to Design shows the new catalog immediately instead of
waiting for the normal 30-second refresh window. Both endpoints are global-admin
only.

## Failures and limits

Each plugin is compiled, executed, and scanned in a separate interpreter. A
syntax error, invalid manifest, duplicate ID, built-in ID collision, or symlink
escape becomes one entry in the error list; it never stops the API, the worker,
or another plugin. The manifest probe has a wall-clock limit
(`PLUGIN_MANIFEST_TIMEOUT_SECONDS`, default 5 seconds).

Execution uses the same sandbox as the `python` operator: `python -I`, the
parent-side connection broker, log masking, cancel watch, timeout, process
group, and resource limits. A plugin that raises or exits non-zero fails its
attempt and writes the traceback to the attempt log.

See [`plugins/example_echo.py`](../plugins/example_echo.py) for a working plugin
that exercises all six parameter types.
