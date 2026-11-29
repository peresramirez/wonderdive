"""F13 SVG sandbox animation contract (`POST /v1/animate`), motion plan, and bonus level trigger."""

from __future__ import annotations

import math
import re
from typing import Literal

from pydantic import AliasChoices, Field, field_validator, model_validator

from .common import AllowedGeminiModel, ContractModel, JobStatus

MOTION_VOCABULARY: tuple[str, ...] = (
    "flow-along-path",
    "rotate-about-pivot",
    "hinge-open-close",
    "pulse-scale",
    "pump",
    "rise-fall",
    "glow",
    "draw-on",
    "none",
)

MotionKind = Literal[
    "flow-along-path",
    "rotate-about-pivot",
    "hinge-open-close",
    "pulse-scale",
    "pump",
    "rise-fall",
    "glow",
    "draw-on",
    "none",
]

PartRole = Literal[
    "part",
    "carrier",
    "support",
    "backdrop",
    "arrow",
    "annotation",
    "label",
]


def _check_finite_coord(value: float) -> float:
    if not math.isfinite(value) or abs(value) >= 1e6:
        raise ValueError("Coordinate must be finite and have magnitude < 1e6")
    return value


class ViewBox(ContractModel):
    """SVG bounding box in user units."""

    x: float
    y: float
    width: float = Field(gt=0.0)
    height: float = Field(gt=0.0)

    @field_validator("x", "y", "width", "height")
    @classmethod
    def _validate_finite(cls, value: float) -> float:
        return _check_finite_coord(value)


class AnimPart(ContractModel):
    """Named F13 component passed to `svg-animator` (`labs/f13-playground/animate.mjs`)."""

    id: int = Field(ge=0)
    name: str = Field(min_length=1, max_length=60)
    box: ViewBox
    part_key: str | None = Field(default=None, max_length=120)
    cx: float | None = None
    cy: float | None = None
    role: PartRole | None = None


class MotionPlanItem(ContractModel):
    """Structured per-part motion plan produced before animation code."""

    part_key: str = Field(min_length=1, max_length=120)
    motion: MotionKind
    pivot: list[float] | None = None
    path: list[list[float]] | None = None
    why: str = Field(min_length=3, max_length=300)

    @field_validator("part_key", mode="before")
    @classmethod
    def _normalize_part_key(cls, value: object) -> str:
        if not isinstance(value, str):
            raise ValueError("part_key must be a string")
        slug = re.sub(r"[^a-z0-9]+", "-", value.strip().lower()).strip("-")
        if not slug:
            raise ValueError("part_key must contain at least one alphanumeric character")
        return slug[:120]

    @field_validator("pivot", mode="before")
    @classmethod
    def _normalize_pivot(cls, value: object) -> list[float] | None:
        if value is None or value == []:
            return None
        if isinstance(value, (list, tuple)):
            if len(value) == 0:
                return None
            if len(value) != 2:
                raise ValueError("pivot must be empty or a [px, py] pair")
            return [_check_finite_coord(float(value[0])), _check_finite_coord(float(value[1]))]
        raise ValueError("pivot must be a [px, py] coordinate pair")

    @field_validator("path", mode="before")
    @classmethod
    def _normalize_path(cls, value: object) -> list[list[float]] | None:
        if value is None or value == []:
            return None
        if isinstance(value, (list, tuple)):
            if len(value) == 0:
                return None
            if len(value) < 2 or len(value) > 12:
                raise ValueError("path must contain 2..12 [x, y] waypoints when provided")
            out: list[list[float]] = []
            for pt in value:
                if not isinstance(pt, (list, tuple)) or len(pt) != 2:
                    raise ValueError("each path waypoint must be an [x, y] pair")
                out.append([_check_finite_coord(float(pt[0])), _check_finite_coord(float(pt[1]))])
            return out
        raise ValueError("path must be a list of [x, y] waypoints")


class AnimatePrevious(ContractModel):
    """Failed previous code + runtime/screen/visual error for Gemini's repair loop."""

    code: str = Field(min_length=1, max_length=12_000)
    error: str = Field(min_length=1, max_length=600)


class AnimateRequest(ContractModel):
    """Request body for `POST /v1/animate` (`scene_id` or `parts + viewBox`)."""

    wish: str = Field(min_length=1, max_length=300)
    narration: str | None = Field(default=None, max_length=600)
    scene_id: str | None = Field(default=None, max_length=128)
    lesson_id: str | None = Field(default=None, max_length=128)
    parts: list[AnimPart] | None = Field(default=None, max_length=400)
    viewBox: ViewBox | None = Field(
        default=None,
        validation_alias=AliasChoices("viewBox", "view_box"),
    )
    model: AllowedGeminiModel | None = None
    previous: AnimatePrevious | None = None

    @field_validator("wish")
    @classmethod
    def _non_blank_wish(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("wish must not be blank")
        return stripped

    @model_validator(mode="after")
    def _require_scene_or_parts(self) -> AnimateRequest:
        has_scene = bool(self.scene_id)
        has_inline = self.parts is not None and self.viewBox is not None
        if not has_scene and not has_inline:
            raise ValueError("Provide either scene_id or both parts and viewBox")
        return self


class AnimateTimings(ContractModel):
    """Latency breakdown for `/v1/animate`."""

    gemini_ms: int = Field(
        ge=0,
        validation_alias=AliasChoices("gemini_ms", "geminiMs"),
    )
    server_ms: int = Field(
        ge=0,
        validation_alias=AliasChoices("server_ms", "serverMs"),
    )
    sandbox_ms: int | None = Field(
        default=None,
        ge=0,
        validation_alias=AliasChoices("sandbox_ms", "sandboxMs"),
    )
    attempts: list[int] = Field(default_factory=list)


class AnimateResponse(ContractModel):
    """Screened and sandbox-verified JS function body returned by `POST /v1/animate`."""

    code: str = Field(min_length=1, max_length=12_000)
    summary: str = Field(min_length=1, max_length=300)
    plan: list[MotionPlanItem] = Field(default_factory=list)
    model: AllowedGeminiModel | str | None = None
    lines: int = Field(ge=1)
    verified: bool = False
    timings: AnimateTimings


class ExplainerCreateRequest(ContractModel):
    """Optional question context for `POST /v1/lessons/{id}/parts/{part_key}/explainer`."""

    question: str | None = Field(default=None, max_length=500)


class ExplainerCreateResponse(ContractModel):
    """`202 Accepted` response when launching an on-demand bonus level explainer job."""

    job_id: str = Field(min_length=1, max_length=128)
    lesson_id: str | None = Field(default=None, max_length=128)
    part_key: str | None = Field(default=None, max_length=120)
    status: JobStatus = "queued"
