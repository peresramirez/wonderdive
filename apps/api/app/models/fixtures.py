"""Validation models for offline/fixture mode bundles (`apps/web/fixtures/*.json`)."""

from __future__ import annotations

from pydantic import Field, model_validator

from .ask import AskResponse
from .common import ContractModel
from .quiz import QuizAnswerResponse


class CannedQuizResult(ContractModel):
    """Fixture-mode grading lookup for a single checkpoint quiz."""

    accepted_answers: list[str] = Field(min_length=1)
    correct: QuizAnswerResponse
    wrong: QuizAnswerResponse

    @model_validator(mode="after")
    def _validate_outcomes(self) -> CannedQuizResult:
        if not self.correct.correct:
            raise ValueError("correct outcome must have correct=True")
        if self.wrong.correct:
            raise ValueError("wrong outcome must have correct=False")
        return self


class AnswersFixture(ContractModel):
    """Shape of `apps/web/fixtures/answers.json`."""

    lesson_id: str = Field(min_length=1, max_length=128)
    select_part_prompt: AskResponse
    render_offer: AskResponse
    ask: dict[str, AskResponse] = Field(min_length=3)
    quiz: dict[str, CannedQuizResult] = Field(min_length=1)

    @model_validator(mode="after")
    def _validate_prompts(self) -> AnswersFixture:
        if self.select_part_prompt.kind != "select_part":
            raise ValueError("select_part_prompt must have kind='select_part'")
        if self.render_offer.kind != "render_offer":
            raise ValueError("render_offer must have kind='render_offer'")
        return self
