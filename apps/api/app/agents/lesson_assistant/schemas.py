"""Request/response schemas for the ADK lesson assistant (`POST /v1/lessons/{lesson_id}/agent`)."""
from __future__ import annotations

import re
from typing import Literal

from pydantic import AliasChoices, Field, field_validator, model_validator

from app.models.common import ContractModel, SourceRef

MAX_QUESTION_CHARS = 500
MAX_BADGES_ENTRIES = 64
MAX_BADGE_KEY_CHARS = 16
MAX_BADGE_VALUE_CHARS = 120
MAX_CLARIFY_OPTIONS = 3

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")

AgentNavigateAction = Literal["dive", "back", "continue", "replay", "next", "open", "pause"]
AgentResponseKind = Literal[
    "answer",
    "select_part",
    "navigate",
    "chit_chat",
    "render_offer",
    "confirmation_required",
    "clarify",
]
ConfirmVariant = Literal["dive", "create", "default"]


class ConfirmationDecision(ContractModel):
    """Client approval or rejection sent to resume an ADK `adk_request_confirmation` pause."""

    call_id: str = Field(min_length=1, max_length=160)
    confirmed: bool

    @field_validator("call_id")
    @classmethod
    def _clean_call_id(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("call_id must not be blank")
        return stripped


class ConfirmationRequired(ContractModel):
    """Structured ADK tool confirmation card payload for the web Controls panel."""

    call_id: str = Field(min_length=1, max_length=160)
    tool_name: str = Field(min_length=1, max_length=80)
    hint: str = Field(min_length=1, max_length=400)
    title: str = Field(min_length=1, max_length=200)
    subtitle: str | None = Field(default=None, max_length=400)
    badge: str | None = Field(default=None, max_length=16)
    part_key: str | None = Field(default=None, max_length=120)
    part_name: str | None = Field(default=None, max_length=200)
    question: str | None = Field(default=None, max_length=MAX_QUESTION_CHARS)
    variant: ConfirmVariant = "create"
    eta_s: int | None = Field(default=None, gt=0, le=300)


class AgentTurnRequest(ContractModel):
    """Same request shape as `/ask`, plus optional `confirmation` resume and scene `badges` map."""

    question: str | None = Field(
        default=None,
        max_length=MAX_QUESTION_CHARS,
        validation_alias=AliasChoices("question", "text"),
    )
    scene_idx: int = Field(default=0, ge=0)
    t: float = Field(default=0.0, ge=0.0)
    part_key: str | None = Field(default=None, max_length=120)
    badges: dict[str, str] | None = Field(default=None)
    confirmation: ConfirmationDecision | None = Field(default=None)

    @field_validator("question")
    @classmethod
    def _clean_question(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        if not stripped:
            raise ValueError("question must not be blank")
        if len(stripped) > MAX_QUESTION_CHARS:
            raise ValueError(f"question must be at most {MAX_QUESTION_CHARS} characters")
        return stripped

    @field_validator("badges")
    @classmethod
    def _validate_badges(cls, value: dict[str, str] | None) -> dict[str, str] | None:
        if value is None:
            return None
        if len(value) > MAX_BADGES_ENTRIES:
            raise ValueError(f"badges must have at most {MAX_BADGES_ENTRIES} entries")
        cleaned: dict[str, str] = {}
        for raw_key, raw_val in value.items():
            if not isinstance(raw_key, str) or not isinstance(raw_val, str):
                raise ValueError("badges keys and values must be strings")
            key = _CTRL_RE.sub("", raw_key).strip()
            val = _CTRL_RE.sub("", raw_val).strip()
            if not (1 <= len(key) <= MAX_BADGE_KEY_CHARS):
                raise ValueError(f"badge label must be 1..{MAX_BADGE_KEY_CHARS} characters")
            if not (1 <= len(val) <= MAX_BADGE_VALUE_CHARS):
                raise ValueError(f"badge part_key must be 1..{MAX_BADGE_VALUE_CHARS} characters")
            cleaned[key] = val
        return cleaned

    @model_validator(mode="after")
    def _require_question_or_confirmation(self) -> AgentTurnRequest:
        if self.confirmation is None and not self.question:
            raise ValueError("Either 'question' (1..500 chars) or 'confirmation' must be provided.")
        return self


class AgentTurnResponse(ContractModel):
    """Same response shape as `/ask`, plus `confirmation_required` and resolved `target_label`."""

    kind: AgentResponseKind
    text: str = Field(min_length=1, max_length=2000)
    deeper_text: str | None = Field(default=None, max_length=3000)
    audio_url: str | None = Field(default=None, max_length=2048)
    part_key: str | None = Field(default=None, max_length=120)
    action: AgentNavigateAction | None = None
    target_label: str | None = Field(default=None, max_length=32)
    offer_explainer: bool = False
    resume: bool = False
    job_id: str | None = Field(default=None, max_length=128)
    eta_s: int | None = Field(default=None, gt=0, le=300)
    sources: list[SourceRef] = Field(default_factory=list)
    options: list[str] | None = Field(default=None, max_length=MAX_CLARIFY_OPTIONS)
    confirmation_required: ConfirmationRequired | None = None
    session_id: str | None = Field(default=None, max_length=256)
