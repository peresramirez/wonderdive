"""Supabase Realtime channel events (`lesson:{id}`) and fixture replay stream."""

from __future__ import annotations

from typing import Annotated, Literal, Union

from pydantic import Field, TypeAdapter, model_validator

from .common import ContractModel, SourceRef
from .lessons import Scene, SegmentManifest
from .share import LeaderboardEntry

ExplainerSource = Literal["question", "part"]


class ExplainerPlacement(ContractModel):
    """Where `placement-planner` slots a finished bonus level (`architecture.md` §5)."""

    after_segment_id: str | None = Field(default=None, max_length=128)
    at_end: bool = False
    reason: str = Field(min_length=1, max_length=500)

    @model_validator(mode="after")
    def _validate_boundary_or_end(self) -> ExplainerPlacement:
        if self.at_end and self.after_segment_id is not None:
            raise ValueError("after_segment_id must be null when at_end is True")
        if not self.at_end and not self.after_segment_id:
            raise ValueError("after_segment_id is required when at_end is False")
        return self


class BaseRealtimeEvent(ContractModel):
    """Common base for realtime events; `at_ms` is used by deterministic fixture replay."""

    at_ms: int | None = Field(default=None, ge=0)


class JobProgressEvent(BaseRealtimeEvent):
    """Stage progress update while building a lesson or explainer."""

    type: Literal["job.progress"] = "job.progress"
    job_id: str | None = Field(default=None, max_length=128)
    stage: str = Field(min_length=1, max_length=64)
    pct: int = Field(ge=0, le=100)
    message: str = Field(min_length=1, max_length=500)


class StoryReadyEvent(BaseRealtimeEvent):
    """Fast storyboard outline ready so the block timeline knows total segment count."""

    type: Literal["story.ready"] = "story.ready"
    title: str | None = Field(default=None, max_length=300)
    segments: int = Field(gt=0, le=100)
    scenes: int | None = Field(default=None, gt=0, le=50)


class SegmentBuildingEvent(BaseRealtimeEvent):
    """Marks a segment block as actively building in the timeline."""

    type: Literal["segment.building"] = "segment.building"
    idx: int = Field(ge=0)
    scene: int | None = Field(default=None, ge=0)


class SegmentReadyEvent(BaseRealtimeEvent):
    """Delivers a finished 5–10 s segment manifest ready to buffer/play."""

    type: Literal["segment.ready"] = "segment.ready"
    idx: int = Field(ge=0)
    manifest: SegmentManifest


class SceneReadyEvent(BaseRealtimeEvent):
    """Notifies that all metadata/SVG for scene `idx` are ready."""

    type: Literal["scene.ready"] = "scene.ready"
    idx: int = Field(ge=0)
    scene: Scene | None = None


class LessonReadyEvent(BaseRealtimeEvent):
    """All segments, checkpoints, and sources for the lesson are complete."""

    type: Literal["lesson.ready"] = "lesson.ready"
    lesson_id: str = Field(min_length=1, max_length=128)
    duration_ms: int | None = Field(default=None, gt=0)
    segments_count: int | None = Field(default=None, gt=0)


class ExplainerReadyEvent(BaseRealtimeEvent):
    """On-demand bonus level ready to slot into the lesson queue (`architecture.md` §5)."""

    type: Literal["explainer.ready"] = "explainer.ready"
    lesson_id: str = Field(min_length=1, max_length=128)
    job_id: str = Field(min_length=1, max_length=128)
    source: ExplainerSource
    part_key: str | None = Field(default=None, max_length=120)
    title: str = Field(min_length=1, max_length=300)
    segments: list[SegmentManifest] = Field(min_length=1)
    placement: ExplainerPlacement
    sources: list[SourceRef] = Field(default_factory=list)


class ExplainerFailedEvent(BaseRealtimeEvent):
    """Fallback notification with learn-more links when a bonus-level render fails."""

    type: Literal["explainer.failed"] = "explainer.failed"
    lesson_id: str = Field(min_length=1, max_length=128)
    job_id: str = Field(min_length=1, max_length=128)
    message: str = Field(min_length=1, max_length=1000)
    sources: list[SourceRef] = Field(default_factory=list)


class LeaderboardUpdatedEvent(BaseRealtimeEvent):
    """Live leaderboard push when a player joins or earns checkpoint points."""

    type: Literal["leaderboard.updated"] = "leaderboard.updated"
    lesson_id: str | None = Field(default=None, max_length=128)
    players: list[LeaderboardEntry] = Field(default_factory=list)


class JobFailedEvent(BaseRealtimeEvent):
    """Terminal background job error."""

    type: Literal["job.failed"] = "job.failed"
    job_id: str | None = Field(default=None, max_length=128)
    code: str = Field(min_length=1, max_length=64)
    message: str = Field(min_length=1, max_length=1000)


RealtimeEvent = Annotated[
    Union[
        JobProgressEvent,
        StoryReadyEvent,
        SegmentBuildingEvent,
        SegmentReadyEvent,
        SceneReadyEvent,
        LessonReadyEvent,
        ExplainerReadyEvent,
        ExplainerFailedEvent,
        LeaderboardUpdatedEvent,
        JobFailedEvent,
    ],
    Field(discriminator="type"),
]

RealtimeEventAdapter: TypeAdapter[RealtimeEvent] = TypeAdapter(RealtimeEvent)
RealtimeEventListAdapter: TypeAdapter[list[RealtimeEvent]] = TypeAdapter(list[RealtimeEvent])
