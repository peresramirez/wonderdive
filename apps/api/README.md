# Wonderdive API (`apps/api`)

FastAPI backend for **Wonderdive** (`docs/api.md`, `docs/architecture.md`). All third-party calls (F13 Espresso, Gemini, Gradium, Tavily, Supabase service role) run here so secret keys never leave the server.

## Run locally

```bash
cd apps/api
uv venv
uv pip install -e ".[dev]"
uv run fastapi dev app/main.py
```

- Health check: `http://127.0.0.1:8000/v1/health`
- Interactive OpenAPI docs: `http://127.0.0.1:8000/docs`

Environment variables are read from the repo root `.env` (copy `.env.example` to `.env`; never commit `.env`).

## Architecture & conventions

- **Router autodiscovery (`app/main.py`)**: every non-private module in `app/routers/` that exposes `router = APIRouter(...)` is automatically mounted under `/v1` at startup. Feature branches add their own router file without editing `app/main.py`.
  ```python
  from fastapi import APIRouter

  router = APIRouter(prefix="/lessons", tags=["lessons"])  # mounted at /v1/lessons
  ```
- **Settings & flags (`app/core/config.py`)**: `get_settings()` / `settings` loads `.env.example` variables, `WEB_ORIGINS`, `SUPABASE_JWT_SECRET`, and every `FLAG_*` from `docs/flags.md`. `settings.configured()` returns `{f13, gemini, gradium, tavily, supabase}` booleans only—never secret values.
- **Errors & request IDs (`app/core/errors.py`)**: every response carries `X-Request-ID`, and errors follow `docs/api.md`:
  ```json
  { "error": { "code": "rate_limited", "message": "..." }, "request_id": "..." }
  ```
  Raise `ApiError(code, message, status)` from routes or services.
- **Auth & rate limiting (`app/core/security.py`)**:
  - `Depends(current_user)` verifies a `Bearer` Supabase JWT when `SUPABASE_JWT_SECRET` is set, and falls back to an anonymous dev user (logged) when unset.
  - `Depends(rate_limit("ask", per_minute=20))` enforces a per-caller token bucket.
- **Background jobs (`app/core/jobs.py`)**: `submit(name, coro)` runs an `asyncio` task with `id`, `status`, and per-stage timings recorded via `with stage("plan"):` or `async with stage("plan"):`.

## Test

```bash
cd apps/api
uv run pytest -q
```

Unit tests run offline with mocked transports and isolated settings. Live smoke tests (such as F13's `test_live_heart`) run only when the corresponding API key is exported in the environment.

From the repository root, also run the secret scan before committing or pushing:

```bash
npm run security:scan
```

## Deploy (FastAPI Cloud)

```bash
cd apps/api
uv run fastapi login
uv run fastapi cloud env set --secret ESPRESSO_API_KEY
uv run fastapi cloud env set --secret GEMINI_API_KEY
uv run fastapi cloud env set --secret GRADIUM_API_KEY
uv run fastapi cloud env set --secret TAVILY_API_KEY
uv run fastapi cloud env set --secret SUPABASE_SERVICE_ROLE_KEY
uv run fastapi cloud env set --secret SUPABASE_JWT_SECRET
uv run fastapi cloud env set SUPABASE_URL https://<project>.supabase.co
uv run fastapi cloud env set WEB_ORIGINS https://wonderdive.vercel.app
uv run fastapi deploy
```
