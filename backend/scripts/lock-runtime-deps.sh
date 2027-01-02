#!/usr/bin/env bash
# Regenerate backend/requirements-runtime.lock inside the pinned runtime base image
# so the lockfile captures the exact Linux/Python 3.13 dependency graph installed
# by backend/Dockerfile (`pip install --no-deps -r requirements-runtime.lock`).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PYTHON_IMAGE="${PYTHON_IMAGE:-python:3.13.18-slim-bookworm}"
TARGET_PLATFORM="${TARGET_PLATFORM:-linux/amd64}"
INPUT_FILE="${BACKEND_DIR}/requirements-runtime.txt"
OUTPUT_FILE="${BACKEND_DIR}/requirements-runtime.lock"

if [[ ! -f "${INPUT_FILE}" ]]; then
  echo "Missing ${INPUT_FILE}" >&2
  exit 1
fi

TMP_FILE="$(mktemp "${BACKEND_DIR}/.requirements-runtime.lock.XXXXXX")"
trap 'rm -f "${TMP_FILE}"' EXIT

{
  echo "# Exact runtime dependency lock generated from requirements-runtime.txt"
  echo "# Base image: ${PYTHON_IMAGE}"
  echo "# Platform: ${TARGET_PLATFORM}"
  echo "# Regenerate with: bash backend/scripts/lock-runtime-deps.sh"
  echo "# Installed in backend/Dockerfile via: pip install --no-deps -r requirements-runtime.lock"
  docker run --rm --platform "${TARGET_PLATFORM}" \
    -v "${INPUT_FILE}:/tmp/requirements-runtime.txt:ro" \
    "${PYTHON_IMAGE}" \
    sh -eu -c '
      python -m venv /tmp/lock-venv >/dev/null
      /tmp/lock-venv/bin/pip install --quiet --no-cache-dir -r /tmp/requirements-runtime.txt
      /tmp/lock-venv/bin/pip freeze --exclude-editable \
        | grep -viE "^(pip|setuptools|wheel)==" \
        | LC_ALL=C sort -f
    '
} > "${TMP_FILE}"

chmod 644 "${TMP_FILE}"
mv "${TMP_FILE}" "${OUTPUT_FILE}"
echo "Wrote ${OUTPUT_FILE}"
