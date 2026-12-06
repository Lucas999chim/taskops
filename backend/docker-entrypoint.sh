#!/bin/sh
# Shared by the api and worker containers. An empty CREDENTIAL_KEY is filled
# from the data volume so both processes decrypt with the same key.
#
# The key is published atomically (write a private temp file, then hard-link
# it into place) with mode 0600. It is owned by root, and the unprivileged
# operator account cannot read it.
set -eu
mkdir -p /app/data /app/logs
if [ -z "${CREDENTIAL_KEY:-}" ]; then
  python - <<'PY'
import os
import pathlib
import tempfile

from cryptography.fernet import Fernet

path = pathlib.Path("/app/data/credential.key")
if not path.is_file() or path.stat().st_size == 0:
    fd, temporary = tempfile.mkstemp(prefix=".credential-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as handle:
            handle.write(Fernet.generate_key().decode("ascii") + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.link(temporary, path)
        except FileExistsError:
            if path.stat().st_size == 0:
                try:
                    path.unlink()
                except FileNotFoundError:
                    pass
                os.link(temporary, path)
        except OSError:
            os.replace(temporary, path)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
os.chmod(path, 0o600)
PY
fi
exec "$@"
