"""The node retry policy shared by both execution paths.

Node mode (``node_executor``) and the sequential executor must agree on how
many automatic retries a node receives and how long each retry waits;
otherwise the same task behaves differently depending on
``NODE_LEVEL_CONCURRENCY``.
"""

from __future__ import annotations

from app.config import get_settings

MAX_RETRY_DELAY_SECONDS = 86_400


def _node_config(node: object) -> dict:
    if isinstance(node, dict):
        config = node.get("config")
        if isinstance(config, dict):
            return config
    return {}


def node_retry_limit(node: object) -> int:
    """Node retry budget: config ``max_retries``, then the env default, capped at 5."""
    raw = _node_config(node).get("max_retries")
    if isinstance(raw, bool):
        value = int(raw)
    elif isinstance(raw, int):
        value = raw
    elif isinstance(raw, str) and raw.strip().lstrip("-").isdigit():
        value = int(raw.strip())
    else:
        value = int(get_settings().node_default_max_retries)
    return max(0, min(value, 5))


def node_retry_delay_seconds(node: object) -> int:
    """Base retry wait: config ``retry_delay_seconds``, then the env default.

    Explicit values are clamped to 0..86400. A non-integer value in an old
    snapshot falls back to the environment default.
    """
    raw = _node_config(node).get("retry_delay_seconds")
    if isinstance(raw, bool):
        value = int(get_settings().node_default_retry_delay_seconds)
    elif isinstance(raw, int):
        value = raw
    elif isinstance(raw, str) and raw.strip().lstrip("-").isdigit():
        value = int(raw.strip())
    else:
        value = int(get_settings().node_default_retry_delay_seconds)
    return max(0, min(value, MAX_RETRY_DELAY_SECONDS))


def node_retry_exponential_backoff(node: object) -> bool:
    """Whether the retry wait doubles after each failed attempt."""
    raw = _node_config(node).get("retry_exponential_backoff")
    return raw is True


def compute_retry_delay_seconds(node: object, failed_attempt_number: int) -> int:
    """Seconds to wait after the given failed attempt (1-based).

    ``base_delay <= 0`` keeps the historical immediate retry. With backoff on,
    the delay is ``min(base * 2 ** (n - 1), max_delay)``; otherwise it is
    ``min(base, max_delay)``. The result is always bounded by
    ``NODE_RETRY_MAX_DELAY_SECONDS``.
    """
    base_delay = node_retry_delay_seconds(node)
    if base_delay <= 0:
        return 0
    max_delay = int(get_settings().node_retry_max_delay_seconds)
    max_delay = max(1, min(max_delay, MAX_RETRY_DELAY_SECONDS))
    if node_retry_exponential_backoff(node):
        exponent = max(0, int(failed_attempt_number) - 1)
        # Avoid building an enormous integer for an absurd attempt number.
        if base_delay >= max_delay or exponent >= 63:
            return max_delay
        return min(base_delay * (2**exponent), max_delay)
    return min(base_delay, max_delay)
