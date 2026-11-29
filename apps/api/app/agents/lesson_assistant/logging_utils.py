"""Structured event logging for the ADK lesson assistant (`agent.turn`, `agent.model`, `agent.tool`, `agent.tts_queue`, `agent.confirm`).

Delegates directly to `app.core.interaction_log.log_event` (#105) so `fastapi cloud logs` shows
single-line JSON stage timings correlated by `req_id` and `lesson_id`. Never logs raw `user_id`
or `session_id` (both are hashed to 12-hex SHA-256 digests).
"""
from __future__ import annotations

import json
import logging
from typing import Any

from app.core.config import redact_secrets
from app.core.interaction_log import hash_user_id, log_event
from app.core.logging import safe_log

logger = logging.getLogger("app.agents.lesson_assistant")


def _sanitize_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, float, BaseException)):
        return value
    if isinstance(value, str):
        return safe_log(redact_secrets(value), max_len=240)
    if isinstance(value, (list, tuple)):
        return [_sanitize_value(v) for v in value[:12]]
    if isinstance(value, dict):
        return {safe_log(str(k), max_len=64): _sanitize_value(v) for k, v in list(value.items())[:16]}
    return safe_log(redact_secrets(str(value)), max_len=240)


def log_agent_event(event: str, **fields: Any) -> dict[str, Any] | None:
    """Emit a safe structured event (`agent.turn`, `agent.model`, `agent.tool`, `agent.tts_queue`, `agent.confirm`)."""
    clean_event = safe_log(event, max_len=64) or "agent.event"

    clean_fields: dict[str, Any] = {}
    for raw_key, raw_val in fields.items():
        if raw_val is None:
            continue
        key = safe_log(raw_key, max_len=64)
        key_lower = key.lower()
        if key_lower in ("user_id", "userid"):
            hashed_u = hash_user_id(str(raw_val))
            if hashed_u:
                clean_fields["user"] = hashed_u
            continue
        if key_lower in ("session_id", "sessionid"):
            hashed_s = hash_user_id(str(raw_val))
            if hashed_s:
                clean_fields["session"] = hashed_s
            continue
        clean_fields[key] = _sanitize_value(raw_val)

    try:
        return log_event(clean_event, **clean_fields)
    except Exception:
        fallback_fields = {
            k: (type(v).__name__ if isinstance(v, BaseException) else v)
            for k, v in clean_fields.items()
        }
        payload = json.dumps(
            {"event": clean_event, **fallback_fields},
            ensure_ascii=False,
            separators=(",", ":"),
        )
        logger.info("%s %s", clean_event, payload)
        return None
