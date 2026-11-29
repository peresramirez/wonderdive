#!/usr/bin/env bash
set -euo pipefail

# Starts the local FastAPI server for Playwright cross-browser audio E2E checks.
# Kept under apps/web/e2e/audio/ so no server-side env var names appear in apps/web outside e2e/tests.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API_ROOT="$(cd "${SCRIPT_DIR}/../../../api" && pwd)"
API_PYTHON="${API_ROOT}/.venv/bin/python"

API_PORT="${PLAYWRIGHT_API_PORT:-8197}"
WEB_PORT="${PLAYWRIGHT_WEB_PORT:-3197}"
WEB_BASE_URL="http://127.0.0.1:${WEB_PORT}"

cd "${API_ROOT}"
exec env \
  AUTH_DEV_FALLBACK="true" \
  FLAG_DEMO_CACHE="on" \
  SUPABASE_JWT_SECRET="" \
  WEB_ORIGINS="${WEB_BASE_URL},http://localhost:${WEB_PORT}" \
  "${API_PYTHON}" -m uvicorn app.main:app --host 127.0.0.1 --port "${API_PORT}"
