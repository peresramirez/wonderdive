#!/usr/bin/env bash
set -euo pipefail

# Starts an isolated local FastAPI server for Playwright shared-lesson leaderboard E2E checks.
# Kept under apps/web/e2e/leaderboard/ so no server-side env var names appear in apps/web outside e2e/tests.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API_ROOT="$(cd "${SCRIPT_DIR}/../../../api" && pwd)"
API_PYTHON="${API_ROOT}/.venv/bin/python"

API_PORT="${PLAYWRIGHT_LEADERBOARD_API_PORT:-8198}"
WEB_PORT="${PLAYWRIGHT_LEADERBOARD_WEB_PORT:-3198}"
WEB_BASE_URL="http://127.0.0.1:${WEB_PORT}"
E2E_HMAC="${PW_E2E_HMAC:-playwright-e2e-hmac}"

cd "${API_ROOT}"
exec env -i \
  PATH="${PATH:-/usr/bin:/bin}" \
  HOME="${HOME:-/tmp}" \
  AUTH_DEV_FALLBACK="true" \
  FLAG_DEMO_CACHE="on" \
  FLAG_ADK_AGENT="on" \
  SUPABASE_JWT_SECRET="${E2E_HMAC}" \
  WEB_ORIGINS="${WEB_BASE_URL},http://localhost:${WEB_PORT}" \
  "${API_PYTHON}" -c "import app.core.config as c, uvicorn; c.DEFAULT_ENV_FILES = (); uvicorn.run('app.main:app', host='127.0.0.1', port=${API_PORT})"
