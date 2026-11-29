"""Voice & typed Q&A contract (`POST /v1/lessons/{id}/ask`)."""

from __future__ import annotations

from typing import Literal

from pydantic import AliasChoices, Field, field_validator

from .common import ContractModel, SourceRef

RENDER_OFFER_TEXT = (
    "That is an interesting question! Let me draw that for you. Let us keep watching meanwhile."
)

AskResponseKind = Literal["answer", "select_part", "navigate", "chit_chat", "render_offer"]
NavigateAction = Literal["continue", "back", "dive", "replay"]


class AskRequest(ContractModel):
    """Learner spoken transcript or typed question during hover/pause."""

    question: str = Field(
        min_length=1,
        max_length=500,
        validation_alias=AliasChoices("question", "text"),
    )
    scene_idx: int = Field(default=0, ge=0)
    t: float = Field(default=0.0, ge=0.0)
    part_key: str | None = Field(default=None, max_length=120)

    @field_validator("question")
    @classmethod
    def _non_blank_question(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("question must not be blank")
        return stripped


class AskResponse(ContractModel):
    """Agent reply, part prompt, navigation command, or background bonus-level render offer."""

    kind: AskResponseKind
    text: str = Field(min_length=1, max_length=2000)
    deeper_text: str | None = Field(default=None, max_length=3000)
    audio_url: str | None = Field(default=None, max_length=2048)
    part_key: str | None = Field(default=None, max_length=120)
    action: NavigateAction | None = None
    offer_explainer: bool = False
    job_id: str | None = Field(default=None, max_length=128)
    eta_s: int | None = Field(default=None, gt=0, le=300)
    sources: list[SourceRef] = Field(default_factory=list)
