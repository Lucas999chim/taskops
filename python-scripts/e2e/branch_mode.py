"""E2E fixture: mounted Script file mode for the python_branch operator.

Selects the first direct downstream id from TASKOPS_DOWNSTREAM_IDS, or an id
passed as the first CLI argument.
"""

import json
import os
import sys

downstream = json.loads(os.environ.get("TASKOPS_DOWNSTREAM_IDS", "[]"))
chosen = sys.argv[1] if len(sys.argv) > 1 else (downstream[0] if downstream else None)
print("BRANCH " + json.dumps(chosen) if chosen else "BRANCH []")
