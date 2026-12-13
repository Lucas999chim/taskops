"""Write the shared operator contract the frontend imports.

From ``backend/``::

    PYTHONPATH=. python scripts/export_operator_contract.py

The output is ``frontend/lib/operatorCatalogContract.json``. It is committed so
the Next.js fallback has no build-time dependency on Python; both test suites
compare their definitions with it, so a hand edit fails CI until the source is
regenerated.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path


def main() -> None:
    root = Path(__file__).resolve().parents[2]
    sys.path.insert(0, str(root / "backend"))
    from app.services.operators.contract import contract_snapshot

    target = root / "frontend" / "lib" / "operatorCatalogContract.json"
    payload = contract_snapshot()
    target.write_text(
        json.dumps(payload, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    print(f"wrote {target} ({len(payload['operators'])} operators)")


if __name__ == "__main__":
    main()
