"""Example custom operator used by the frontend catalog tests and demos.

It exercises every parameter type the manifest supports and returns the values
as XCom, so an end-to-end run proves the schema-driven inspector saved them.
"""

MANIFEST = {
    "id": "example_echo",
    "label": "Example Echo",
    "category": "Examples",
    "description": "Echoes its parameters into XCom. Safe, side-effect free.",
    "icon": "Sparkles",
    "kind": "standard",
    "params": [
        {
            "name": "message",
            "label": "Message",
            "type": "string",
            "required": True,
            "default": "hello",
            "templateable": True,
            "description": "A short one-line value.",
        },
        {
            "name": "notes",
            "label": "Notes",
            "type": "text",
            "description": "Free-form text, stored as-is.",
        },
        {
            "name": "count",
            "label": "Count",
            "type": "number",
            "default": 1,
        },
        {
            "name": "verbose",
            "label": "Verbose",
            "type": "boolean",
            "default": False,
        },
        {
            "name": "mode",
            "label": "Mode",
            "type": "select",
            "options": ["fast", "safe"],
            "default": "fast",
        },
        {
            "name": "source",
            "label": "Data source",
            "type": "connection",
            "connection_kind": "data_source",
            "required": False,
            "description": "Optional. The demo runs without a connection.",
        },
    ],
}


def run(params, ctx):
    from taskops import push_xcom

    push_xcom(
        message=str(params.get("message", "")),
        notes=str(params.get("notes", "")),
        count=str(params.get("count", "")),
        verbose=str(params.get("verbose", False)).lower(),
        mode=str(params.get("mode", "")),
        source=str(params.get("source", "")),
    )
    return {"status": "ok", "message": params.get("message", "")}
