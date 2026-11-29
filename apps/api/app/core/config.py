"""Application settings, feature flags, service readiness checks, and secret redaction.

Reads environment variables and `.env` (never prints or returns secret values).
"""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Annotated, Any

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

def _resolve_api_root(config_file: Path) -> Path:
    """Return the `apps/api` root (`<api_root>/app/core/config.py`) safely at any directory depth."""
    return config_file.resolve().parent.parent.parent


def _resolve_repo_root(api_root: Path) -> Path:
    """Walk up bounded parents looking for monorepo markers; fall back to `api_root` when deployed standalone."""
    for candidate in (api_root, *tuple(api_root.parents)[:3]):
        try:
            if (candidate / ".env.example").is_file() or (candidate / ".git").exists():
                return candidate
        except OSError:
            continue
    return api_root


def _default_env_files(api_root: Path, repo_root: Path) -> tuple[str, ...]:
    """Ordered `.env` candidates (repo root first, then API root, then cwd); missing files are fine."""
    candidates: dict[str, None] = {}
    for directory in (repo_root, api_root):
        candidates[str(directory / ".env")] = None
    candidates[".env"] = None
    return tuple(candidates.keys())


API_ROOT = _resolve_api_root(Path(__file__))
REPO_ROOT = _resolve_repo_root(API_ROOT)
DEFAULT_ENV_FILES: tuple[str, ...] = _default_env_files(API_ROOT, REPO_ROOT)
DEFAULT_WEB_ORIGINS: tuple[str, ...] = ("http://localhost:3000", "http://127.0.0.1:3000")

FLAG_NAMES: tuple[str, ...] = (
    "FLAG_PROGRESSIVE_PLAYBACK",
    "FLAG_UPLOADS",
    "FLAG_UPLOAD_AUDIO",
    "FLAG_VOICE_AGENT",
    "FLAG_HOVER_LISTEN",
    "FLAG_PART_EXPLAINER",
    "FLAG_REMOTE_SANDBOX",
    "FLAG_QUIZ",
    "FLAG_POINTS",
    "FLAG_SHARE",
    "FLAG_LEADERBOARD",
    "FLAG_OMNI_CLIPS",
    "FLAG_PHOTO_REVEAL",
    "FLAG_GAME_HUD",
    "FLAG_RESEARCH",
)

_SECRET_FIELD_NAMES: tuple[str, ...] = (
    "ESPRESSO_API_KEY",
    "GEMINI_API_KEY",
    "GRADIUM_API_KEY",
    "TAVILY_API_KEY",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_DB_PASSWORD",
    "SUPABASE_JWT_SECRET",
)


class Settings(BaseSettings):
    """Server-side configuration and feature flags (`docs/flags.md`, `.env.example`)."""

    model_config = SettingsConfigDict(
        env_file=DEFAULT_ENV_FILES,
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_VERSION: str = "0.1.0"
    WEB_ORIGINS: Annotated[list[str], NoDecode] = Field(
        default_factory=lambda: list(DEFAULT_WEB_ORIGINS)
    )

    # F13 Espresso API
    ESPRESSO_API_KEY: str = Field(default="", repr=False)
    ESPRESSO_BASE_URL: str = "https://ls-espresso-openai-yezmxbhcwq-ew.a.run.app/v1"
    ESPRESSO_MODEL: str = "espresso"

    # Gemini
    GEMINI_API_KEY: str = Field(default="", repr=False)
    GEMINI_MODEL_LIVE: str = "gemini-4-hydrogen"
    GEMINI_MODEL_PREP: str = "gemini-4-carbon"
    GEMINI_MODEL_SMART: str = "gemini-4-carbon"
    GEMINI_MODEL_IMAGE: str = "gemini-3.1-flash-image"
    GEMINI_MODEL_VIDEO: str = "gemini-omni-flash-preview"
    GEMINI_SANDBOX_AGENT: str = "antigravity-preview-latest"
    GEMINI_STORE: bool = False

    # Gradium realtime voice
    GRADIUM_API_KEY: str = Field(default="", repr=False)

    # Tavily research
    TAVILY_API_KEY: str = Field(default="", repr=False)

    # Supabase
    SUPABASE_PROJECT_REF: str = ""
    SUPABASE_URL: str = ""
    SUPABASE_ANON_KEY: str = Field(default="", repr=False)
    SUPABASE_SERVICE_ROLE_KEY: str = Field(default="", repr=False)
    SUPABASE_DB_PASSWORD: str = Field(default="", repr=False)
    SUPABASE_JWT_SECRET: str = Field(default="", repr=False)

    # Feature flags (docs/flags.md §8)
    FLAG_PROGRESSIVE_PLAYBACK: bool = True
    FLAG_UPLOADS: bool = True
    FLAG_UPLOAD_AUDIO: bool = True
    FLAG_VOICE_AGENT: bool = True
    FLAG_HOVER_LISTEN: bool = True
    FLAG_PART_EXPLAINER: bool = True
    FLAG_REMOTE_SANDBOX: bool = True
    FLAG_QUIZ: bool = True
    FLAG_POINTS: bool = True
    FLAG_SHARE: bool = True
    FLAG_LEADERBOARD: bool = True
    FLAG_OMNI_CLIPS: bool = False
    FLAG_PHOTO_REVEAL: bool = True
    FLAG_GAME_HUD: bool = True
    FLAG_RESEARCH: bool = True

    @field_validator("WEB_ORIGINS", mode="before")
    @classmethod
    def _parse_web_origins(cls, value: Any) -> list[str]:
        if value is None:
            return list(DEFAULT_WEB_ORIGINS)
        if isinstance(value, str):
            raw = value.strip()
            if not raw:
                return list(DEFAULT_WEB_ORIGINS)
            if raw.startswith("["):
                parsed = json.loads(raw)
                if not isinstance(parsed, list):
                    raise ValueError("WEB_ORIGINS JSON value must be a list of origin strings.")
                items = [str(item) for item in parsed]
            else:
                items = raw.split(",")
        elif isinstance(value, (list, tuple, set)):
            items = [str(item) for item in value]
        else:
            raise ValueError("WEB_ORIGINS must be a comma-separated string or list of strings.")

        cleaned = [origin.strip().rstrip("/") for origin in items if origin.strip()]
        return cleaned or list(DEFAULT_WEB_ORIGINS)

    def configured(self) -> dict[str, bool]:
        """Return booleans per external service, never secret values."""
        return {
            "f13": bool(self.ESPRESSO_API_KEY.strip()),
            "gemini": bool(self.GEMINI_API_KEY.strip()),
            "gradium": bool(self.GRADIUM_API_KEY.strip()),
            "tavily": bool(self.TAVILY_API_KEY.strip()),
            "supabase": bool(self.SUPABASE_URL.strip() and self.SUPABASE_SERVICE_ROLE_KEY.strip()),
        }

    def flags(self) -> dict[str, bool]:
        """Return every feature flag as a boolean dictionary."""
        return {name: bool(getattr(self, name)) for name in FLAG_NAMES}

    def _secret_values(self) -> tuple[str, ...]:
        values: list[str] = []
        for field_name in _SECRET_FIELD_NAMES:
            val = getattr(self, field_name, "")
            if isinstance(val, str):
                stripped = val.strip()
                if len(stripped) >= 4:
                    values.append(stripped)
        # Replace longest secrets first so prefixes don't leave partial tails.
        values.sort(key=len, reverse=True)
        return tuple(values)

    def __getattr__(self, name: str) -> Any:
        upper = name.upper()
        if upper != name and upper in type(self).model_fields:
            return getattr(self, upper)
        raise AttributeError(f"{type(self).__name__!r} object has no attribute {name!r}")

    def __repr__(self) -> str:
        return (
            f"Settings(version={self.APP_VERSION!r}, web_origins={self.WEB_ORIGINS!r}, "
            f"configured={self.configured()!r})"
        )

    __str__ = __repr__


def _active_env_files() -> tuple[str, ...]:
    readable: list[str] = []
    for candidate in DEFAULT_ENV_FILES:
        try:
            path = Path(candidate)
            if path.is_file() and os.access(path, os.R_OK):
                readable.append(str(path))
        except OSError:
            continue
    return tuple(readable)


def get_settings() -> Settings:
    """Load current settings (honours runtime env overrides and test fixtures)."""
    return Settings(_env_file=_active_env_files())


class _SettingsProxy:
    """Lazy module-level proxy so `from app.core.config import settings` stays live in tests."""

    def __getattr__(self, name: str) -> Any:
        return getattr(get_settings(), name)

    def __repr__(self) -> str:
        return repr(get_settings())

    __str__ = __repr__


settings: Settings = _SettingsProxy()  # type: ignore[assignment]


_ORIGINAL_RECORD_FACTORY = logging.getLogRecordFactory()
_FACTORY_INSTALLED = False


def _redact_record_in_place(record: logging.LogRecord, secrets: tuple[str, ...]) -> None:
    if not secrets:
        return
    if isinstance(record.msg, str):
        msg = record.msg
        for secret in secrets:
            if secret in msg:
                msg = msg.replace(secret, "[REDACTED]")
        record.msg = msg
    if record.args:
        if isinstance(record.args, dict):
            record.args = {
                k: _replace_all(v, secrets) if isinstance(v, str) else v
                for k, v in record.args.items()
            }
        elif isinstance(record.args, tuple):
            record.args = tuple(
                _replace_all(a, secrets) if isinstance(a, str) else a for a in record.args
            )


def _replace_all(text: str, secrets: tuple[str, ...]) -> str:
    out = text
    for secret in secrets:
        if secret in out:
            out = out.replace(secret, "[REDACTED]")
    return out


def redact_secrets(text: str, current: Settings | None = None) -> str:
    """Strip any configured secret values from log or error messages."""
    if not text:
        return text
    cfg = current or get_settings()
    return _replace_all(text, cfg._secret_values())


class SecretRedactingFilter(logging.Filter):
    """Logging filter ensuring configured secret values never appear in log output."""

    def filter(self, record: logging.LogRecord) -> bool:
        _redact_record_in_place(record, get_settings()._secret_values())
        return True


def install_secret_log_filter() -> None:
    """Redact configured secrets across every logger and handler idempotently."""
    global _FACTORY_INSTALLED
    if not _FACTORY_INSTALLED:
        prev_factory = _ORIGINAL_RECORD_FACTORY

        def _redacting_record_factory(*args: Any, **kwargs: Any) -> logging.LogRecord:
            record = prev_factory(*args, **kwargs)
            _redact_record_in_place(record, get_settings()._secret_values())
            return record

        logging.setLogRecordFactory(_redacting_record_factory)
        _FACTORY_INSTALLED = True

    root = logging.getLogger()
    if not any(isinstance(f, SecretRedactingFilter) for f in root.filters):
        root.addFilter(SecretRedactingFilter())
    for handler in root.handlers:
        if not any(isinstance(f, SecretRedactingFilter) for f in handler.filters):
            handler.addFilter(SecretRedactingFilter())
