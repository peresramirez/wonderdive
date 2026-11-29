"""Quiz grading (`POST /v1/quiz/{quiz_id}/answer`) and points ledger (`GET /v1/me/points`)."""

from __future__ import annotations

from datetime import datetime

from pydantic import Field, field_validator

from .common import ContractModel
from .lessons import QuizReplay


class QuizAnswerRequest(ContractModel):
    """Untrusted learner quiz answer (capped at 80 chars, never executed or trusted)."""

    quiz_id: str | None = Field(default=None, max_length=128)
    attempt_id: str | None = Field(default=None, max_length=128)
    answer: str = Field(min_length=1, max_length=80)
    ms: int = Field(default=0, ge=0, le=600_000)

    @field_validator("answer")
    @classmethod
    def _non_blank_answer(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("answer must not be blank")
        return stripped


class QuizAnswerResponse(ContractModel):
    """Server-graded checkpoint outcome with points delta and optional rewind target."""

    quiz_id: str | None = Field(default=None, max_length=128)
    correct: bool
    feedback: str = Field(min_length=1, max_length=600)
    points_delta: int = Field(ge=0, le=1000)
    total_points: int | None = Field(default=None, ge=0)
    streak: int | None = Field(default=None, ge=0)
    replay: QuizReplay | None = None


class PointsEntry(ContractModel):
    """Single ledger entry in `GET /v1/me/points`."""

    id: str | None = Field(default=None, max_length=128)
    lesson_id: str = Field(min_length=1, max_length=128)
    delta: int
    reason: str = Field(min_length=1, max_length=120)
    created_at: datetime | None = None


class PointsResponse(ContractModel):
    """Learner XP total, current streak, and recent ledger entries."""

    total: int = Field(ge=0)
    streak: int = Field(ge=0)
    recent: list[PointsEntry] = Field(default_factory=list)
