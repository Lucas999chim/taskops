"""Late-bound lookups on the ``node_executor`` facade.

Every helper in this package is re-exported by ``app.services.node_executor``
so existing imports and monkeypatches keep working. Submodules therefore never
call a sibling through a direct local reference; they resolve the current
attribute on the facade at call time.
"""

from __future__ import annotations

import sys
from collections.abc import Callable
from typing import Any

_FACADE = "app.services.node_executor"


def facade(name: str) -> Callable[..., Any]:
    """Return the facade's current attribute ``name``."""
    module = sys.modules.get(_FACADE)
    if module is not None and hasattr(module, name):
        return getattr(module, name)
    raise AttributeError(f"node_executor facade has no attribute {name!r}")
