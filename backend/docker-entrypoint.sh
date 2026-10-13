#!/bin/sh
# Shared by the api and worker containers. An empty CREDENTIAL_KEY is filled
# from the data volume so both processes decrypt with the same key.
set -eu
mkdir -p /app/data /app/logs
if [ -z "${CREDENTIAL_KEY:-}" ] && [ ! -s /app/data/credential.key ]; then
  python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())" > /app/data/credential.key
  chmod 600 /app/data/credential.key
fi
exec "$@"
