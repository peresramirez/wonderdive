"""Lesson creation, scenes, progressive segment manifests, parts, and checkpoints."""

from __future__ import annotations

from typing import Literal

from pydantic import AliasChoices, Field, field_validator, model_validator

from .common import (
    Audience,
    ContractModel,
    JobStatus,
    LessonStatus,
    SegmentStatus,
    ShareVisibility,
    SourceRef,
    VisualStyle,
)

CameraHold = Literal["full", "part", "tight"]
CameraTransition = Literal["zoom_dive", "step_reveal", "morph", "pan", "fade"]
AnimationProvenanceStatus = Literal["verified", "fallback", "pending"]
CheckpointKind = Literal["multiple_choice", "short_answer"]


class AnimationProvenance(ContractModel):
    """Per-segment Gemini animation & Google DeepMind sandbox provenance (#106)."""

    status: AnimationProvenanceStatus
    model: str | None = Field(default=None, max_length=128)
    sandbox_ms: int | None = Field(default=None, ge=0)
    checks_passed: list[str] = Field(default_factory=list, max_length=16)
    reason: str | None = Field(default=None, max_length=500)
    url: str | None = Field(default=None, max_length=2048)

    def startswith(self, prefix: str | tuple[str, ...]) -> bool:
        """String-prefix compatibility shim for asset URL rewriters (`demo.py`)."""
        _ = prefix
        return False


class CaptionWord(ContractModel):
    """Single word timing entry in a segment manifest (`t` in ms from segment start)."""

    w: str = Field(min_length=1, max_length=120)
    t: int = Field(ge=0)
    d: int | None = Field(default=None, ge=0)


class CameraSpec(ContractModel):
    """Camera behaviour during a segment (`architecture.md` §3b)."""

    hold: CameraHold = "full"
    push_to: str | None = Field(default=None, max_length=160)
    dive_at_end: bool = False
    zoom: float | None = Field(default=None, gt=0.0, le=200.0)
    transition: CameraTransition = "fade"


class PartHighlight(ContractModel):
    """Timed visual pulse/highlight on a named SVG part during a segment."""

    part: str = Field(min_length=1, max_length=120)
    at: int = Field(ge=0)
    duration_ms: int | None = Field(default=None, gt=0)


class SegmentManifest(ContractModel):
    """Progressive 5–10 s playback block (`architecture.md` §3b & §5)."""

    id: str | None = Field(default=None, max_length=128)
    idx: int = Field(ge=0)
    scene: int = Field(ge=0, validation_alias=AliasChoices("scene", "scene_idx"))
    start_ms: int = Field(ge=0)
    duration_ms: int = Field(gt=0, le=60_000)
    status: SegmentStatus = "ready"
    narration: str = Field(default="", max_length=2000)
    svg: str = Field(min_length=1, max_length=2048)
    audio: str | None = Field(default=None, max_length=2048)
    captions: list[CaptionWord] = Field(default_factory=list)
    camera: CameraSpec = Field(default_factory=CameraSpec)
    animation: AnimationProvenance | str | None = Field(default=None)
    animation_code: str | None = Field(default=None, max_length=12_000)
    highlights: list[PartHighlight] = Field(default_factory=list)

    @field_validator("animation")
    @classmethod
    def _validate_animation_field(
        cls, value: AnimationProvenance | str | None
    ) -> AnimationProvenance | str | None:
        if isinstance(value, str) and len(value) > 2048:
            raise ValueError("animation URL string must be <= 2048 characters")
        return value


class ScenePart(ContractModel):
    """A labelled or addressable part inside a scene's F13 SVG."""

    part_key: str = Field(min_length=1, max_length=120)
    scene_idx: int = Field(ge=0)
    name: str = Field(min_length=1, max_length=200)
    note: str = Field(default="", max_length=1000)
    note_audio_url: str | None = Field(default=None, max_length=2048)
    has_explainer: bool = False


class Scene(ContractModel):
    """One zoom level / vector scene in a lesson (`SCENES`)."""

    idx: int = Field(ge=0)
    title: str = Field(min_length=1, max_length=200)
    f13_request: str = Field(min_length=1, max_length=8000)
    svg_url: str | None = Field(default=None, max_length=2048)
    scale: str | None = Field(default=None, max_length=64)
    dive_into: str | None = Field(default=None, max_length=120)
    transition: CameraTransition | None = None
    narration: str | None = Field(default=None, max_length=4000)
    audio_url: str | None = Field(default=None, max_length=2048)
    animation_code: str | None = Field(default=None, max_length=12_000)
    parts: list[ScenePart] = Field(default_factory=list)


class QuizReplay(ContractModel):
    """Target position to rewind to when a learner misses a checkpoint."""

    scene_idx: int = Field(ge=0)
    segment_idx: int | None = Field(default=None, ge=0)
    t: float = Field(ge=0.0)


class Checkpoint(ContractModel):
    """Client-safe checkpoint question (`QUIZZES` without exposing the secret answer key)."""

    quiz_id: str = Field(min_length=1, max_length=128)
    after_scene: int = Field(ge=0)
    after_segment: int = Field(ge=0)
    about_scene: int = Field(ge=0)
    kind: CheckpointKind = "multiple_choice"
    question: str = Field(min_length=1, max_length=600)
    options: list[str] = Field(default_factory=list, max_length=6)
    points: int = Field(default=10, ge=0, le=1000)
    replay: QuizReplay | None = None
    audio_url: str | None = Field(default=None, max_length=2048)

    @model_validator(mode="after")
    def _validate_checkpoint(self) -> Checkpoint:
        if self.about_scene > self.after_scene:
            raise ValueError("about_scene must be earlier than or equal to after_scene")
        if self.kind == "multiple_choice" and len(self.options) < 2:
            raise ValueError("multiple_choice checkpoints require at least 2 options")
        return self


class LessonPresentationProfile(ContractModel):
    """Lesson-wide voice, language, audience, and visual style locked at lesson creation."""

    voice_id: str = Field(min_length=1, max_length=128)
    language: str = Field(default="en", min_length=2, max_length=10)
    audience: Audience = "teen"
    visual_style: VisualStyle = "cutout"
    speaking_rate: float | None = Field(default=None, gt=0.25, le=4.0)


class LessonCreateRequest(ContractModel):
    """Request body for `POST /v1/lessons`."""

    prompt: str = Field(
        min_length=1,
        max_length=4000,
        validation_alias=AliasChoices("prompt", "topic"),
    )
    upload_ids: list[str] = Field(default_factory=list, max_length=10)
    audience: Audience = "teen"
    style: VisualStyle = "cutout"
    language: str = Field(default="en", min_length=2, max_length=10)

    @field_validator("prompt")
    @classmethod
    def _non_blank_prompt(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("prompt must not be blank")
        return stripped


class LessonCreateResponse(ContractModel):
    """`202 Accepted` response for `POST /v1/lessons`."""

    lesson_id: str = Field(min_length=1, max_length=128)
    job_id: str = Field(min_length=1, max_length=128)
    status: JobStatus = "queued"


class Lesson(ContractModel):
    """Complete or in-progress lesson returned by `GET /v1/lessons/{id}`."""

    id: str = Field(min_length=1, max_length=128)
    title: str = Field(min_length=1, max_length=300)
    prompt: str = Field(min_length=1, max_length=4000)
    audience: Audience = "teen"
    style: VisualStyle = "cutout"
    language: str = Field(default="en", min_length=2, max_length=10)
    voice_id: str | None = Field(default=None, max_length=128)
    speaking_rate: float | None = Field(default=None, gt=0.25, le=4.0)
    presentation_profile: LessonPresentationProfile | None = None
    status: LessonStatus = "ready"
    visibility: ShareVisibility = "private"
    share_slug: str | None = Field(default=None, max_length=128)
    outro: str | None = Field(default=None, max_length=1000)
    scenes: list[Scene] = Field(default_factory=list)
    segments: list[SegmentManifest] = Field(default_factory=list)
    parts: list[ScenePart] = Field(default_factory=list)
    checkpoints: list[Checkpoint] = Field(default_factory=list)
    sources: list[SourceRef] = Field(default_factory=list)


LessonResponse = Lesson
