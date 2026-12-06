"""E2E fixture: mounted Script file mode for the python operator."""

import json
import os
import sys

upstream = json.loads(os.environ.get("TASKOPS_XCOM_JSON", "{}"))
print("mounted python file", sys.argv[1:], file=sys.stderr)
print(f"XCOM {{\"file_mode\": \"ok\", \"upstream\": \"{sorted(upstream)}\"}}")
