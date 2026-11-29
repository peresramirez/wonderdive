"""Feature-flag and timeout config helpers for the ADK lesson assistant (`FLAG_ADK_AGENT`, `AGENT_MODEL_TIMEOUT_S`)."""
from __future__ import annotations

import math
import os
from pathlib import Path
import re

from app.core.config import DEFAULT_ENV_FILES, Settings

FLAG_ADK_AGENT_ENV = "FLAG_ADK_AGENT"
AGENT_MODEL_TIMEOUT_ENV = "AGENT_MODEL_TIMEOUT_S"
AGENT_TURN_TIMEOUT_ENV = "AGENT_TURN_TIMEOUT_S"
GEMINI_MODEL_AGENT_ENV = "GEMINI_MODEL_AGENT"

DEFAULT_AGENT_MODEL_TIMEOUT_S = 6.0
DEFAULT_AGENT_TURN_TIMEOUT_S = 8.0
DEFAULT_GEMINI_MODEL_AGENT = "gemini-3.1-flash-lite"
MAX_AGENT_TIMEOUT_S = 60.0
GEMINI_MIN_SERVER_DEADLINE_MS = 10_000

_TRUTHY_FLAGS: frozenset[str] = frozenset({"1", "true", "yes", "on"})
_FALSY_FLAGS: frozenset[str] = frozenset({"0", "false", "no", "off", ""})


def _parse_bool_flag(raw: str | bool | int | None) -> bool | None:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, int):
        return bool(raw)
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().strip('"').strip("'").lower()
    if cleaned in _TRUTHY_FLAGS:
        return True
    if cleaned in _FALSY_FLAGS:
        return False
    return None


def _parse_positive_seconds(raw: object) -> float | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        val = float(raw)
    elif isinstance(raw, str):
        cleaned = raw.strip().strip('"').strip("'")
        if not cleaned:
            return None
        try:
            val = float(cleaned)
        except ValueError:
            return None
    else:
        return None
    if not math.isfinite(val) or val <= 0.0:
        return None
    return min(val, MAX_AGENT_TIMEOUT_S)


def _read_raw_var_from_env_files(var_name: str) -> str | None:
    """Safely inspect only `var_name` lines in `.env` files (never reads or logs secret keys)."""
    pattern = re.compile(rf"^\s*(?:export\s+)?{re.escape(var_name)}\s*=\s*(.+?)\s*$")
    for candidate in DEFAULT_ENV_FILES:
        path = Path(candidate)
        try:
            if not path.is_file():
                continue
            for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
                if not line or line.lstrip().startswith("#"):
                    continue
                match = pattern.match(line)
                if match:
                    return match.group(1).split("#", 1)[0].strip()
        except OSError:
            continue
    return None


def _read_flag_from_env_files(flag_name: str = FLAG_ADK_AGENT_ENV) -> bool | None:
    """Safely inspect only `FLAG_ADK_AGENT` lines in `.env` files (never reads or logs other keys)."""
    raw = _read_raw_var_from_env_files(flag_name)
    return _parse_bool_flag(raw) if raw is not None else None


def is_adk_agent_enabled(settings: Settings | None = None) -> bool:
    """Return True when `FLAG_ADK_AGENT` is explicitly enabled via env, Settings, or `.env` (default False)."""
    env_val = _parse_bool_flag(os.environ.get(FLAG_ADK_AGENT_ENV))
    if env_val is not None:
        return env_val

    if settings is not None:
        attr_val = _parse_bool_flag(getattr(settings, FLAG_ADK_AGENT_ENV, None))
        if attr_val is not None:
            return attr_val

    file_val = _read_flag_from_env_files(FLAG_ADK_AGENT_ENV)
    if file_val is not None:
        return file_val

    return False


def resolve_agent_model_timeout_s(
    settings: Settings | None = None,
    *,
    default: float = DEFAULT_AGENT_MODEL_TIMEOUT_S,
) -> float:
    """Resolve per-model-call timeout in seconds (`AGENT_MODEL_TIMEOUT_S`, default 6s)."""
    env_val = _parse_positive_seconds(os.environ.get(AGENT_MODEL_TIMEOUT_ENV))
    if env_val is not None:
        return env_val

    if settings is not None:
        attr_val = _parse_positive_seconds(getattr(settings, AGENT_MODEL_TIMEOUT_ENV, None))
        if attr_val is not None:
            return attr_val

    file_val = _parse_positive_seconds(_read_raw_var_from_env_files(AGENT_MODEL_TIMEOUT_ENV))
    if file_val is not None:
        return file_val

    parsed_default = _parse_positive_seconds(default)
    return parsed_default if parsed_default is not None else DEFAULT_AGENT_MODEL_TIMEOUT_S


def resolve_agent_turn_timeout_s(
    settings: Settings | None = None,
    *,
    default: float = DEFAULT_AGENT_TURN_TIMEOUT_S,
) -> float:
    """Resolve total ADK turn budget in seconds (`AGENT_TURN_TIMEOUT_S`, default 8s)."""
    env_val = _parse_positive_seconds(os.environ.get(AGENT_TURN_TIMEOUT_ENV))
    if env_val is not None:
        return env_val

    if settings is not None:
        attr_val = _parse_positive_seconds(getattr(settings, AGENT_TURN_TIMEOUT_ENV, None))
        if attr_val is not None:
            return attr_val

    file_val = _parse_positive_seconds(_read_raw_var_from_env_files(AGENT_TURN_TIMEOUT_ENV))
    if file_val is not None:
        return file_val

    parsed_default = _parse_positive_seconds(default)
    return parsed_default if parsed_default is not None else DEFAULT_AGENT_TURN_TIMEOUT_S


def resolve_gemini_http_timeout_ms(model_timeout_s: float) -> int:
    """Return `HttpOptions.timeout` in ms, never below `GEMINI_MIN_SERVER_DEADLINE_MS` (10 000 ms)."""
    return max(GEMINI_MIN_SERVER_DEADLINE_MS, int(round(model_timeout_s * 1000)))


def _clean_model_name(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().strip('"').strip("'")
    return cleaned or None


def resolve_agent_model(
    settings: Settings | None = None,
    *,
    default: str = DEFAULT_GEMINI_MODEL_AGENT,
) -> str:
    """Resolve the voice-agent-only model (`GEMINI_MODEL_AGENT`, keeping `GEMINI_MODEL_LIVE` for other roles)."""
    env_val = _clean_model_name(os.environ.get(GEMINI_MODEL_AGENT_ENV))
    if env_val is not None:
        return env_val

    if settings is not None:
        attr_val = _clean_model_name(getattr(settings, GEMINI_MODEL_AGENT_ENV, None))
        if attr_val is not None:
            return attr_val

    file_val = _clean_model_name(_read_raw_var_from_env_files(GEMINI_MODEL_AGENT_ENV))
    if file_val is not None:
        return file_val

    return _clean_model_name(default) or DEFAULT_GEMINI_MODEL_AGENT
