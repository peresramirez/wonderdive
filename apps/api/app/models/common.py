"""Shared enums, literals, base model, health, error, and source citation shapes."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

Audience = Literal["kid", "teen", "adult"]
VisualStyle = Literal["cutout", "clips", "photo"]
LessonStatus = Literal["queued", "building", "ready", "failed"]
SegmentStatus = Literal["queued", "building", "ready", "failed"]
JobStatus = Literal["queued", "running", "ready", "failed"]
ShareVisibility = Literal["private", "unlisted", "public"]
AllowedGeminiModel = Literal[
    "gemini-4-hydrogen",
    "gemini-4-argon",
    "gemini-4-carbon",
    "gemini-4-neon",
]


class ContractModel(BaseModel):
    """Strict base model for the Wonderdive HTTP & Realtime contract."""

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )


class ErrorDetail(ContractModel):
    """Machine-readable error code and safe human-facing message."""

    code: str = Field(min_length=1, max_length=64)
    message: str = Field(min_length=1, max_length=1000)


class ApiErrorResponse(ContractModel):
    """Standard JSON error envelope returned by all `/v1/*` endpoints."""

    error: ErrorDetail
    request_id: str | None = None
    timings: dict[str, Any] | None = None


class ServiceConfigured(ContractModel):
    """Boolean presence flags for server-side credentials (never exposes secret values)."""

    f13: bool = False
    gemini: bool = False
    gradium: bool = False
    tavily: bool = False
    supabase: bool = False


class HealthResponse(ContractModel):
    """Response for `GET /v1/health`."""

    ok: bool = True
    version: str = "0.1.0"
    versions: dict[str, str] = Field(default_factory=dict)
    flags: dict[str, bool] = Field(default_factory=dict)
    configured: ServiceConfigured = Field(default_factory=ServiceConfigured)


class SourceRef(ContractModel):
    """A researched web source citation (`LESSON_SOURCES` / Ask / Bonus level)."""

    id: str | None = None
    title: str = Field(min_length=1, max_length=300)
    url: str = Field(min_length=8, max_length=2048)
    snippet: str | None = Field(default=None, max_length=1000)
    domain: str | None = Field(default=None, max_length=255)
    used_for: str | None = Field(default=None, max_length=120)

    @field_validator("url")
    @classmethod
    def _validate_http_url(cls, value: str) -> str:
        cleaned = value.strip()
        if not (cleaned.startswith("https://") or cleaned.startswith("http://")):
            raise ValueError("Source URL must start with http:// or https://")
        return cleaned
