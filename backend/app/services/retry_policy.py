"""The node retry budget shared by both execution paths.

Node mode (``node_executor``) and the sequential executor must agree on how
many automatic retries a node receives; otherwise the same task behaves
differently depending on ``NODE_LEVEL_CONCURRENCY``.
"""

from __future__ import annotations

from app.config import get_settings


def node_retry_limit(node: object) -> int:
    """Node retry budget: config ``max_retries``, then the env default, capped at 5."""
    raw = None
    if isinstance(node, dict):
        config = node.get("config")
        if isinstance(config, dict):
            raw = config.get("max_retries")
    if isinstance(raw, bool):
        value = int(raw)
    elif isinstance(raw, int):
        value = raw
    elif isinstance(raw, str) and raw.strip().lstrip("-").isdigit():
        value = int(raw.strip())
    else:
        value = int(get_settings().node_default_max_retries)
    return max(0, min(value, 5))
