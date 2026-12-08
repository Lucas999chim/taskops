# Custom operator plugins

Drop a Python file here to add a custom operator. The API and worker read
this directory through `TASKOPS_PLUGINS_DIR` (mounted read-only at `/plugins`
in `docker-compose.yml`). Editing or deleting a file is picked up on the next
`GET /operators/catalog` or operator lookup; no restart is needed.

A file (or a package directory with `__init__.py`) exposes:

```python
MANIFEST = {
    "id": "load_warehouse",          # required, never a built-in id
    "label": "Load Warehouse",
    "category": "Custom",            # default "Custom"
    "description": "Runs one query.",
    "icon": "Database",              # optional Lucide name
    "kind": "standard",              # "standard" (default) or "branch"
    "params": [
        {
            "name": "source",
            "label": "Source",
            "type": "connection",     # string|text|number|boolean|select|connection
            "connection_kind": "data_source",
            "required": True,
        },
        {
            "name": "sql",
            "label": "SQL",
            "type": "text",
            "required": True,
            "templateable": True,     # default true for string/text
        },
    ],
}


def run(params, ctx):
    from taskops import get_connection, push_xcom
    rows = get_connection(params["source"]).query(params["sql"])
    push_xcom(rows=str(len(rows)))
    return {"rows": len(rows)}
```

A `branch` plugin may return a node id or a list of node ids; the runtime
publishes it as the same `BRANCH` selection a `python_branch` node uses.

Files and directories whose name starts with `_` are not scanned, so
`_shared/` can hold helpers imported by several plugins.

Execution uses the same sandbox as the `python` operator: a separate
`python -I` process, the parent-side connection broker, log masking, cancel
watch, timeout, process group, and rlimits. A broken manifest only appears in
`GET /admin/plugins`; it never stops the API or another plugin.
