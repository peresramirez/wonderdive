# Backend Interaction Logs (`fastapi cloud logs`)

Wonderdive emits **one single-line JSON object per HTTP request and per interaction stage** to `stdout` so live runs and debugging sessions can be inspected directly via `fastapi cloud logs`.

Source modules:
- [`apps/api/app/core/logging.py`](../apps/api/app/core/logging.py): `LOG_LEVEL` configuration (default `INFO`), `StdoutJsonHandler`, `safe_log()`, 60-character user-text summarizer, and secret/token/email/audio redaction.
- [`apps/api/app/core/interaction_log.py`](../apps/api/app/core/interaction_log.py): `InteractionLogMiddleware`, `log_event(stage, **fields)`, `interaction_context`, `X-Request-Id` validation, and `contextvars` propagation.
- [`apps/api/app/agents/lesson_assistant/logging_utils.py`](../apps/api/app/agents/lesson_assistant/logging_utils.py): ADK agent structured turn/model/tool/TTS/confirmation event emitter (`agent.turn`, `agent.model`, `agent.tool`, `agent.tts_queue`, `agent.confirm`), hashing both `user` and `session` via `hash_user_id()`.

## Reading logs on FastAPI Cloud

`fastapi cloud logs` requires a linked app (otherwise it exits with `error: App ID is required`). Link once or pass `--app-id`:

```bash
# Link your FastAPI Cloud app once (or pass --app-id <app-id> on each call)
cd apps/api && uv run fastapi cloud link

# Tail live structured JSON logs
cd apps/api && uv run fastapi cloud logs
# Or without linking:
cd apps/api && uv run fastapi cloud logs --app-id <app-id>

# Filter a single request + all its stage/background-job logs with jq
cd apps/api && uv run fastapi cloud logs | jq -c 'select(.req_id == "req-abc-12345")'

# Inspect slow stages (> 1500 ms) or failures
cd apps/api && uv run fastapi cloud logs | jq -c 'select((.ms // 0) > 1500 or .level != "INFO" or .outcome == "err" or .outcome == "fail")'
```

Set `LOG_LEVEL=DEBUG` (or `WARNING` / `ERROR`) via environment variables to adjust verbosity. At the default `LOG_LEVEL=INFO`, `/health` and `/v1/health` probes log at `DEBUG` so health checks never clutter live logs.

---

## 1. Request log line (`stage = "http.request"`)

`InteractionLogMiddleware` emits one JSON line when every HTTP request completes:

```json
{"ts":"2026-11-28T23:55:01.120Z","level":"INFO","stage":"http.request","req_id":"7f8c9a0b1d2e3f4a5b6c7d8e9f0a1b2c","method":"POST","route":"/v1/lessons/{lesson_id}/ask","status":200,"ms":842,"lesson_id":"demo-heart","user":"9c14e8a02f7b","client":"web"}
```

| Field | Description |
|---|---|
| `req_id` | Returned on every response as `X-Request-Id` / `X-Request-ID`. Accepted from the caller's `X-Request-Id` header **only** if it matches `^[A-Za-z0-9-]{8,64}$`; otherwise generated (`uuid4().hex`). |
| `method` | HTTP verb (`GET`, `POST`, etc.). |
| `route` | Matched FastAPI route template (e.g. `/v1/lessons/{lesson_id}/ask`), **never** the raw URL path. Unmatched 404 paths log `"unmatched"`. |
| `status` | HTTP status code (`200`, `202`, `401`, `422`, `500`, etc.). |
| `ms` | End-to-end server duration in milliseconds. |
| `lesson_id` / `job_id` | Extracted from route `path_params` when present and bound into `contextvars` for downstream stage logs. |
| `user` | 12-hex HMAC-SHA256 prefix of the authenticated `user.id` keyed by `LOG_HASH_SECRET` (or a random 32-byte ephemeral per-process key when unset; `null` if unauthenticated). **Never** logs the Bearer token, raw UUID, or email. |
| `client` | `"web"` (matching `WEB_ORIGINS`, `X-Client: web`, or browser fetch headers) or `"unknown"`. |
| `error_type` / `error` | Included on unhandled 500 exceptions, passed through `SecretRedactingFilter` + `safe_log()`. |

---

## 2. Stage & agent logs

Use `log_event(stage, **fields)` from `app.core.interaction_log` to emit stage telemetry that automatically inherits `req_id`, `job_id` (from `app.core.jobs.current_job()`), and `lesson_id` via `contextvars`:

```python
from app.core.interaction_log import log_event

log_event("sandbox.acquire", lesson_id=lesson_id, env_id=env.id, reused=False, ms=cold_ms, outcome="ok")
```

### Active instrumentation & canonical stage taxonomy

| `stage` / event | Module | Status | Key fields |
|---|---|---|---|
| `http.request` | `app/core/interaction_log.py` | Active (every route) | `req_id`, `method`, `route`, `status`, `ms`, `lesson_id`, `job_id`, `user`, `client` |
| `sandbox.acquire` | `app/services/gemini/sandbox.py` | Active | `lesson_id`, `env_id`, `reused`, `forked_from_base`, `ms`, `outcome` (`ok\|err`), `err` |
| `sandbox.check` | `app/services/gemini/sandbox.py` | Active | `lesson_id`, `env_id`, `exit_code`, `timed_out`, `reused`, `exec_ms`, `ms`, `outcome` (`ok\|timeout\|fail\|err`), `err` |
| `agent.turn` | `app/agents/lesson_assistant/` | Active (`FLAG_ADK_AGENT=on`, prod) | `lesson_id`, `user` (HMAC), `session` (HMAC), `path` (`fast\|adk`), `kind`, `ms`, `outcome` |
| `agent.model` | `app/agents/lesson_assistant/` | Active (`FLAG_ADK_AGENT=on`, prod) | `lesson_id`, `model`, `llm_calls`, `ms`, `outcome` |
| `agent.tool` | `app/agents/lesson_assistant/` | Active (`FLAG_ADK_AGENT=on`, prod) | `tool_name`, `part_key`, `action`, `ms`, `outcome` |
| `agent.tts_queue` | `app/routers/agent.py` | Active (`FLAG_ADK_AGENT=on`, prod) | `lesson_id`, `cached`, `ms`, `outcome` |
| `agent.confirm` | `app/agents/lesson_assistant/` | Active (`FLAG_ADK_AGENT=on`, prod) | `call_id`, `tool_name`, `confirmed`, `part_key` |
| `voice.token_issued` | `app/routers/voice.py` | Active (structured logger) | `user`, `lesson`, `ms` (plus `X-Token-Ms` response header) |
| `ask.received` / `ask.intent` / `ask.answer` | `app/routers/ask.py` | Canonical schema | `question_len` + 60-char preview, `intent`, `source`, `offer_explainer`, `ms` |
| `tts.request` / `tts.done` / `tts.fail` | `app/services/gradium/client.py` | Canonical schema | `voice_id`, `chars`, `ms`, `retry`, `cached`, `err` |
| `explainer.stage` / `bonus.ready` | `app/jobs/build_explainer.py` | Canonical schema | `substage` (`research\|script\|f13\|sandbox\|tts\|placement`), `segments_count`, `at_end`, `after_segment_id`, `ms` |

---

## 3. Privacy, truncation & redaction guarantees

1. **User text is never logged in full:** Passing `question`, `text`, `prompt`, `topic`, `wish`, `answer`, `utterance`, `transcript`, `display_name`, or any string > 60 chars to `log_event` automatically records `<field>_len` (full character count) and truncates `<field>` to at most **60 characters** sanitized through `safe_log()` (stripping `\r`, `\n`, `\u2028`, `\u2029`, and control characters).
2. **No keys, tokens, emails, or audio:**
   - Sensitive field names (`token`, `access_token`, `authorization`, `api_key`, `secret`, `password`, `email`, `audio`, `wav`, `pcm`, etc.) and raw `bytes` / `bytearray` values are dropped automatically.
   - Configured `.env` secrets (`SecretRedactingFilter`), active request `Bearer` tokens, JWTs (`eyJ...`), common API key prefixes, URL query secrets, email addresses, and `data:audio/...` URIs are scrubbed to `[REDACTED]`.
3. **Redacted error logging:** Passing an exception via `err=exc` (or `exc=exc` / `error=exc`) records `"error_type": type(exc).__name__` and `"error"` sanitized through `redact_sensitive_text()` + `safe_log()`.
