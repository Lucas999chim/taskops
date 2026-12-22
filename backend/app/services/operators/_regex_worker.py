"""Isolated regex search worker for ``http_sensor``.

Reads one JSON request from stdin and writes ``1`` or ``0`` to stdout. The
parent runs this file in a child process so a catastrophic backtracking
pattern can be killed with a hard timeout instead of pinning the API process.
"""

from __future__ import annotations

import json
import re
import sys


def main() -> int:
    request = json.loads(sys.stdin.read())
    pattern = re.compile(request["pattern"], request["flags"])
    matched = pattern.search(request["text"]) is not None
    sys.stdout.write("1" if matched else "0")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
