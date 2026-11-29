"""Multi-demo lesson router (`/v1/demo/*` and `/v1/lessons/{heart,demo-heart,demo-volcano,demo-photosynthesis}`).

Serves three live-generated, pre-exported Wonderdive demo bundles stored in
`apps/web/fixtures/demo/<demo>/` (`heart`, `volcano`, `photosynthesis`):
- Each bundle has 5–8 zoom chapters (`scenes`), >= 14 narrated & sandbox-verified
  animated blocks (`segments`, >= 2 min), >= 3 prepared dive-ins (`explainers.json`)
  attached to real spatial parts (`has_explainer=True`), Tavily sources, and quiz checkpoints.
- `POST /v1/demo/start {demo: heart|volcano|photosynthesis}` -> `demo-<name>` (`202 Accepted`).
- `GET /v1/lessons/demo-<name>` (plus `GET /v1/lessons/heart` alias) and assets serve
  instantly from the bundle.
- Prepared dive-ins resolve in < 10 ms from the bundle cache.
- New typed/spoken questions inside a demo that are not prepared dive-ins run the
  real live `build_explainer` pipeline (Tavily research -> F13 SVG -> Gemini animation
  verified in Google DeepMind sandbox -> Gradium voice -> `placement-planner` boundary)
  into an isolated per-user overlay without ever mutating the cached bundle.
"""
from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import json
import logging
import os
from pathlib import Path
import re
import threading
import time
from typing import Any, Literal, cast

from fastapi import APIRouter, Body, Depends, FastAPI, Query, Request, Response
from fastapi.responses import FileResponse
from fastapi.routing import APIRoute
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import Field, TypeAdapter, field_validator

import app.core.config as config_module
from app.core.config import API_ROOT, REPO_ROOT, Settings, get_settings, redact_secrets
from app.core.errors import ApiError
from app.core.interaction_log import hash_user_id
from app.core.jobs import get_job, submit
from app.core.logging import safe_log
from app.core.security import AuthUser, current_user, rate_limit
import app.jobs.build_explainer as build_explainer_module
from app.jobs.build_explainer import (
    MAX_RENDERS_IN_FLIGHT_PER_LEARNER,
    get_explainer_job_snapshot,
    match_lesson_part,
    record_learner_playhead,
    resolve_scene_and_area_subject,
    start_build_explainer,
)
from app.jobs.build_lesson import LESSON_STORE, sanitize_svg
from app.models.animate import ExplainerCreateRequest, ExplainerCreateResponse
from app.models.ask import RENDER_OFFER_TEXT, AskRequest, AskResponse, NavigateAction
from app.models.common import ContractModel
from app.models.events import (
    ExplainerReadyEvent,
    ExplainerSource,
    LeaderboardUpdatedEvent,
    RealtimeEvent,
    RealtimeEventListAdapter,
)
from app.models.fixtures import AnswersFixture
from app.models.lessons import (
    AnimationProvenance,
    Lesson,
    LessonCreateRequest,
    LessonCreateResponse,
    ScenePart,
    SegmentManifest,
)
from app.models.quiz import QuizAnswerRequest, QuizAnswerResponse
from app.models.share import (
    LeaderboardEntry,
    LeaderboardResponse,
    PlayerInfo,
    PlayJoinRequest,
    PlayJoinResponse,
    ShareRequest,
    ShareResponse,
)
from app.routers import ask as ask_router_module
from app.routers import explainer as explainer_router_module
from app.routers import lessons as lessons_router_module
from app.routers import play as play_router_module
from app.routers import quiz as quiz_router_module
from app.routers import share as share_router_module
from app.routers.explainer import AreaExplainerCreateRequest, ExplainerStatusResponse
from app.routers.lessons import LESSONS_READ_BURST, LESSONS_READ_RPM
from app.routers.play import (
    PLAY_JOIN_BURST,
    PLAY_JOIN_RPM,
    PLAY_LEADERBOARD_BURST,
    PLAY_LEADERBOARD_RPM,
    _resolve_max_players,
    validate_player_display_name,
)
from app.routers.quiz import QUIZ_ANSWER_BURST, QUIZ_ANSWER_RPM, is_prompt_injection_answer, normalize_quiz_answer
from app.routers.share import (
    LEADERBOARD_BURST,
    LEADERBOARD_RPM,
    SHARE_BURST,
    SHARE_RPM,
    resolve_share_url,
)
import app.services.gemini as gemini_service
from app.services.gemini.client import run_role as _default_gemini_run_role
from app.services.gradium import GradiumService, get_gradium_service
from app.services.supabase import SupabaseError, emit as sb_emit, is_supabase_configured

logger = logging.getLogger("app.routers.demo")

DemoName = Literal["solar-system", "dinosaurs", "heart", "volcano", "photosynthesis"]

FLAG_DEMO_CACHE_ENV = "FLAG_DEMO_CACHE"
DEMO_ASSET_PREFIX = "/v1/demo/"
LEGACY_DEMO_ASSET_PREFIX = "/v1/demo/assets/"

DEMO_FEATURED_NAMES: tuple[DemoName, ...] = ("solar-system", "dinosaurs", "heart")
DEMO_NAMES: tuple[DemoName, ...] = (
    "solar-system",
    "dinosaurs",
    "heart",
    "volcano",
    "photosynthesis",
)
DEMO_DEFAULT_NAME: DemoName = "heart"
DEMO_DEFAULT_LESSON_ID = "demo-heart"
DEMO_HEART_LESSON_ID = "heart"
DEMO_DEFAULT_JOB_ID = "job-demo-heart"
DEMO_DEFAULT_EXPLAINER_JOB_ID = "job-demo-explainer-rbc"
DEMO_DEFAULT_SHARE_SLUG = "heart-demo"
DEMO_IMMUTABLE_OWNER_ID = "__demo_cache__"

DEMO_CANONICAL_LESSON_ID: dict[DemoName, str] = {
    "solar-system": "demo-solar-system",
    "dinosaurs": "demo-dinosaurs",
    "heart": "demo-heart",
    "volcano": "demo-volcano",
    "photosynthesis": "demo-photosynthesis",
}
DEMO_LESSON_IDS_BY_NAME: dict[DemoName, tuple[str, ...]] = {
    "solar-system": ("demo-solar-system",),
    "dinosaurs": ("demo-dinosaurs",),
    "heart": ("demo-heart", "heart"),
    "volcano": ("demo-volcano",),
    "photosynthesis": ("demo-photosynthesis",),
}
DEMO_LESSON_IDS: tuple[str, ...] = (
    "demo-solar-system",
    "demo-dinosaurs",
    "demo-heart",
    "heart",
    "demo-volcano",
    "demo-photosynthesis",
)
DEMO_LESSON_ID_TO_NAME: dict[str, DemoName] = {
    "demo-solar-system": "solar-system",
    "demo-dinosaurs": "dinosaurs",
    "heart": "heart",
    "demo-heart": "heart",
    "demo-volcano": "volcano",
    "demo-photosynthesis": "photosynthesis",
}
DEMO_JOB_ID_BY_NAME: dict[DemoName, str] = {
    "solar-system": "job-demo-solar-system",
    "dinosaurs": "job-demo-dinosaurs",
    "heart": "job-demo-heart",
    "volcano": "job-demo-volcano",
    "photosynthesis": "job-demo-photosynthesis",
}
DEMO_SHARE_SLUG_BY_NAME: dict[DemoName, str] = {
    "solar-system": "solar-system-demo",
    "dinosaurs": "dinosaurs-demo",
    "heart": "heart-demo",
    "volcano": "volcano-demo",
    "photosynthesis": "photosynthesis-demo",
}
DEMO_SLUG_TO_LESSON_ID: dict[str, str] = {
    "solar-system-demo": "demo-solar-system",
    "solar-system": "demo-solar-system",
    "demo-solar-system": "demo-solar-system",
    "dinosaurs-demo": "demo-dinosaurs",
    "dinosaurs": "demo-dinosaurs",
    "demo-dinosaurs": "demo-dinosaurs",
    "heart-demo": "heart",
    "heart": "heart",
    "demo-heart": "demo-heart",
    "volcano-demo": "demo-volcano",
    "volcano": "demo-volcano",
    "demo-volcano": "demo-volcano",
    "photosynthesis-demo": "demo-photosynthesis",
    "photosynthesis": "demo-photosynthesis",
    "demo-photosynthesis": "demo-photosynthesis",
}
DEMO_SHARE_SLUGS: frozenset[str] = frozenset(DEMO_SLUG_TO_LESSON_ID.keys())

LIVE_DIVE_MAX_PER_MINUTE = 6
LIVE_DIVE_BURST = 3
LIVE_DIVE_GLOBAL_MAX_PER_MINUTE = 20
LIVE_DIVE_GLOBAL_MAX_RUNNING = 4
DEMO_STATE_TTL_SECONDS = 30 * 60
DEMO_MAX_TRACKED_USERS = 1024
DEMO_MAX_TRACKED_JOBS = 2048
DEMO_MAX_USER_OVERLAY_EVENTS = 64
MAX_QUESTION_MATCH_CHARS = 500

_optional_bearer = HTTPBearer(auto_error=False)

_TRUTHY_FLAGS = frozenset({"1", "true", "yes", "on"})
_FALSY_FLAGS = frozenset({"0", "false", "no", "off"})

# ReDoS-safe bounded character-class patterns (zero nested or overlapping quantifiers).
_SAFE_ASSET_NAME_RE = re.compile(r"^[A-Za-z0-9._\-]{1,160}$")
_BADGE_TOKEN_RE = re.compile(r"^d([1-9][0-9]?)$")

_ASSET_MIME_BY_EXT: dict[str, str] = {
    ".svg": "image/svg+xml; charset=utf-8",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".txt": "text/plain; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
}

_RECORDING_CANDIDATES: tuple[tuple[str, str], ...] = (
    ("recording.mp4", "video/mp4"),
    ("recording.webm", "video/webm"),
)

_SEED_PLAYERS: tuple[tuple[str, int, int], ...] = (
    ("Mila", 30, 2),
    ("Leo", 20, 1),
    ("Tariq", 10, 1),
)

_DEFAULT_HEART_BONUS_PHRASES: tuple[str, ...] = (
    "red blood cell",
    "rbc",
    "hemoglobin",
    "haemoglobin",
    "what's inside",
    "what’s inside",
    "whats inside",
    "bonus level",
)

_DEICTIC_SELECT_PHRASES: tuple[str, ...] = (
    "this part",
    "that part",
    "which part",
    "this one",
    "that thing",
    "what is this",
)

_CHIT_CHAT_EXACT: frozenset[str] = frozenset(
    {"hi", "hello", "hey", "thanks", "thank you", "cool", "awesome", "nice"}
)

_DIRECT_PART_QUESTION_PREFIXES: tuple[str, ...] = (
    "what is ",
    "what are ",
    "what does ",
    "what do ",
    "explain ",
    "describe ",
    "tell me about ",
    "what is the role of ",
    "what is the function of ",
    "what is the job of ",
)

_EXPLICIT_DIVE_PREFIXES: tuple[str, ...] = (
    "dive into ",
    "dive in to ",
    "zoom into ",
    "open ",
    "explore ",
)

_NAV_PHRASE_TO_ACTION: dict[str, NavigateAction] = {
    "continue": "continue",
    "resume": "continue",
    "play": "continue",
    "keep playing": "continue",
    "keep going": "continue",
    "keep watching": "continue",
    "go back": "back",
    "back up": "back",
    "previous scene": "back",
    "dive in": "dive",
    "dive deeper": "dive",
    "zoom in": "dive",
    "replay": "replay",
    "replay this": "replay",
    "replay this scene": "replay",
    "repeat that": "replay",
    "say that again": "replay",
}
_NAV_REPLIES: dict[NavigateAction, str] = {
    "continue": "Continuing the lesson.",
    "back": "Going back to the previous scene.",
    "dive": "Diving deeper!",
    "replay": "Replaying this scene for you.",
}

_ExplainerListAdapter: TypeAdapter[list[ExplainerReadyEvent]] = TypeAdapter(list[ExplainerReadyEvent])
_ExplainerMapAdapter: TypeAdapter[dict[str, ExplainerReadyEvent]] = TypeAdapter(
    dict[str, ExplainerReadyEvent]
)


def _normalize_demo_name(raw: str | None) -> DemoName:
    """Normalize `'solar-system' | 'dinosaurs' | 'heart' | 'volcano' | 'photosynthesis'` (accepts `'demo-<name>'`)."""
    if raw is None:
        return DEMO_DEFAULT_NAME
    cleaned = raw.strip().lower()
    if cleaned.startswith("demo-"):
        cleaned = cleaned[len("demo-") :]
    if cleaned in DEMO_NAMES:
        return cast(DemoName, cleaned)
    raise ValueError(f"demo must be one of: {', '.join(DEMO_NAMES)}")


def _demo_name_for_lesson_id(lesson_id: str) -> DemoName | None:
    return DEMO_LESSON_ID_TO_NAME.get(lesson_id.strip())


def _bounded_words_text(raw: str, *, max_chars: int = MAX_QUESTION_MATCH_CHARS) -> str:
    """Linear-time ASCII/Unicode word normalization with hard length cap (zero regex backtracking)."""
    clipped = raw[:max_chars].lower()
    chars: list[str] = []
    prev_space = True
    for ch in clipped:
        if ch.isalnum() or ch in ("'", "’"):
            chars.append("'" if ch == "’" else ch)
            prev_space = False
        elif not prev_space:
            chars.append(" ")
            prev_space = True
    return "".join(chars).strip()


def _contains_phrase(bounded_norm_text: str, phrase: str) -> bool:
    """Word-bounded substring check in O(n) time with zero regex."""
    norm_phrase = _bounded_words_text(phrase, max_chars=160)
    if not norm_phrase:
        return False
    padded_text = f" {bounded_norm_text} "
    return f" {norm_phrase} " in padded_text


def _match_nav_utterance(raw_question: str) -> NavigateAction | None:
    """Linear-time phrase match for explicit voice navigation commands (zero regex backtracking)."""
    if len(raw_question) > 120:
        return None
    cleaned = " ".join(raw_question.strip().rstrip(".!?").strip().lower().split())
    for suffix in (" please", " now"):
        if cleaned.endswith(suffix):
            cleaned = cleaned[: -len(suffix)].strip()
            break
    return _NAV_PHRASE_TO_ACTION.get(cleaned)


def _extract_badge_dive_target(raw_question: str) -> tuple[Literal["dive", "open"], str] | None:
    """Linear-time parser for `'dive into D2'` / `'open D3'` badge commands."""
    if len(raw_question) > 120:
        return None
    cleaned = " ".join(raw_question.strip().rstrip(".!?").strip().lower().split())
    for prefix in ("please ", "can you ", "could you "):
        if cleaned.startswith(prefix):
            cleaned = cleaned[len(prefix) :].strip()
            break
    for suffix in (" please", " now"):
        if cleaned.endswith(suffix):
            cleaned = cleaned[: -len(suffix)].strip()
            break

    for phrase, act in (
        ("dive into ", "dive"),
        ("dive in to ", "dive"),
        ("zoom into ", "dive"),
        ("open ", "open"),
    ):
        if cleaned.startswith(phrase):
            rest = cleaned[len(phrase) :].strip()
            m = _BADGE_TOKEN_RE.match(rest)
            if m:
                return (cast(Literal["dive", "open"], act), f"D{m.group(1)}")
    return None


# ── Response & Request models ───────────────────────────────────────────────────────────────────────────────


class DemoBundleSummary(ContractModel):
    """Summary metadata for a single cached demo bundle in `GET /v1/demo/status`."""

    demo: DemoName
    lesson_id: str
    share_slug: str
    title: str
    duration_ms: int = 0
    scenes_count: int = 0
    segments_count: int = 0
    prepared_dives_count: int = 0
    checkpoints_count: int = 0
    bundle_bytes: int = 0


class DemoStatusResponse(ContractModel):
    """Read-only status payload for `GET /v1/demo/status` (never exposes secrets)."""

    enabled: bool
    ready: bool
    lesson_id: str | None = None
    lesson_ids: list[str] = Field(default_factory=list)
    share_slug: str | None = None
    title: str | None = None
    scenes_count: int = 0
    segments_count: int = 0
    checkpoints_count: int = 0
    prepared_dives_count: int = 0
    has_explainer: bool = False
    has_recording: bool = False
    recording_bytes: int = 0
    generated_at: str | None = None
    bundle_bytes: int = 0
    total_demos_bytes: int = 0
    demos: list[DemoBundleSummary] = Field(default_factory=list)


class DemoStartRequest(ContractModel):
    """Configuration for `POST /v1/demo/start` (`{demo: heart|volcano|photosynthesis}`)."""

    demo: DemoName = "heart"
    prompt: str | None = Field(default=None, max_length=4000)
    replay_realtime: bool = False
    speed_multiplier: float = Field(default=0.2, ge=0.0, le=5.0)
    reset_leaderboard: bool = False

    @field_validator("demo", mode="before")
    @classmethod
    def _validate_demo_name(cls, value: Any) -> DemoName:
        if value is None:
            return DEMO_DEFAULT_NAME
        if not isinstance(value, str):
            raise ValueError(f"demo must be one of: {', '.join(DEMO_NAMES)}")
        return _normalize_demo_name(value)


# ── Flag & directory resolution ─────────────────────────────────────────────────────────────────────────────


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


def _read_flag_from_env_files(flag_name: str = FLAG_DEMO_CACHE_ENV) -> bool | None:
    """Safely inspect only `FLAG_DEMO_CACHE` lines in active `.env` files (never reads or logs other keys)."""
    for candidate in config_module.DEFAULT_ENV_FILES:
        path = Path(candidate)
        try:
            if not path.is_file():
                continue
            for raw_line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
                stripped = raw_line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if stripped.startswith("export "):
                    stripped = stripped[len("export ") :].lstrip()
                key, sep, rhs = stripped.partition("=")
                if sep and key.strip() == flag_name:
                    val = rhs.split("#", 1)[0].strip()
                    parsed = _parse_bool_flag(val)
                    if parsed is not None:
                        return parsed
        except OSError:
            continue
    return None


def _explicit_demo_cache_flag(settings: Settings | None = None) -> bool | None:
    """Return explicit `True`/`False` when `FLAG_DEMO_CACHE` is set, or `None` when unset."""
    env_val = _parse_bool_flag(os.environ.get(FLAG_DEMO_CACHE_ENV))
    if env_val is not None:
        return env_val

    if settings is not None:
        raw_dict = getattr(settings, "__dict__", {})
        if FLAG_DEMO_CACHE_ENV in raw_dict:
            attr_val = _parse_bool_flag(raw_dict[FLAG_DEMO_CACHE_ENV])
            if attr_val is not None:
                return attr_val

    return _read_flag_from_env_files(FLAG_DEMO_CACHE_ENV)


def is_demo_cache_enabled(settings: Settings | None = None) -> bool:
    """Return True when `FLAG_DEMO_CACHE` is explicitly enabled via env var, Settings, or `.env`."""
    return bool(_explicit_demo_cache_flag(settings) is True)


def is_demo_lesson_enabled(lesson_id: str, settings: Settings | None = None) -> bool:
    """Return whether `lesson_id` should be served from its cached demo bundle.

    - When `FLAG_DEMO_CACHE=off` is explicitly set: returns `False` for all demo IDs (`404`).
    - When `FLAG_DEMO_CACHE=on` is explicitly set: returns `True` for `heart` and all `demo-<name>`.
    - When `FLAG_DEMO_CACHE` is unset: returns `True` for explicit `demo-<name>` routes
      (`demo-heart`, `demo-volcano`, `demo-photosynthesis`) so production demo cards work
      out of the box, while keeping bare `heart` unintercepted for unit tests against `ask.py`/`explainer.py`.
    """
    explicit = _explicit_demo_cache_flag(settings)
    if explicit is False:
        return False
    if explicit is True:
        return lesson_id.strip() in DEMO_LESSON_IDS
    return lesson_id.strip() in DEMO_CANONICAL_LESSON_ID.values()


def is_demo_start_enabled(
    demo_explicitly_selected: bool,
    settings: Settings | None = None,
) -> bool:
    """Allow `POST /v1/demo/start {demo: ...}` unless `FLAG_DEMO_CACHE=off`, preserving legacy no-arg 403 when unset."""
    explicit = _explicit_demo_cache_flag(settings)
    if explicit is False:
        return False
    if explicit is True:
        return True
    return demo_explicitly_selected


def _require_demo_cache(settings: Settings, *, allow_unset: bool = False) -> None:
    explicit = _explicit_demo_cache_flag(settings)
    if explicit is True or (allow_unset and explicit is not False):
        return
    raise ApiError(
        "demo_cache_disabled",
        "FLAG_DEMO_CACHE is disabled. Set FLAG_DEMO_CACHE=on to serve the cached demo lesson.",
        403,
    )


def _resolve_public_base_url(request: Request) -> str:
    """Resolve the externally reachable API origin, honouring `X-Forwarded-Proto: https` behind TLS proxies."""
    base = str(request.base_url).rstrip("/")
    forwarded_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    if forwarded_proto == "https" and base.startswith("http://"):
        return f"https://{base[len('http://') :]}"
    return base


def resolve_demo_dir() -> Path:
    """Locate `apps/web/fixtures/demo` root (supports monorepo, standalone API deploy, or `DEMO_FIXTURES_DIR`)."""
    override = os.environ.get("DEMO_FIXTURES_DIR", "").strip()
    if override:
        return Path(override).expanduser().resolve()

    candidates = (
        REPO_ROOT / "apps" / "web" / "fixtures" / "demo",
        API_ROOT / "fixtures" / "demo",
        API_ROOT / "demo",
    )
    for candidate in candidates:
        try:
            if (candidate / "heart" / "lesson.json").is_file() or (candidate / "lesson.json").is_file():
                return candidate.resolve()
        except OSError:
            continue
    return (REPO_ROOT / "apps" / "web" / "fixtures" / "demo").resolve()


def resolve_named_demo_dir(demo_name: DemoName) -> Path:
    """Locate `<demo_root>/<demo_name>` (falling back to `<demo_root>` for legacy single-bundle `heart`)."""
    root = resolve_demo_dir()
    sub = root / demo_name
    try:
        if (sub / "lesson.json").is_file():
            return sub.resolve()
        if demo_name == "heart" and (root / "lesson.json").is_file():
            return root.resolve()
    except OSError:
        pass
    return sub.resolve()


def _find_recording_file(demo_root: Path) -> tuple[Path, str] | None:
    search_dirs = (demo_root, demo_root / "heart")
    for folder in search_dirs:
        for filename, media_type in _RECORDING_CANDIDATES:
            candidate = folder / filename
            try:
                if candidate.is_file() and candidate.stat().st_size > 0:
                    return candidate, media_type
            except OSError:
                continue
    return None


# ── Cached bundle loader, prepared dive-ins & isolated per-user live dive-in overlays ───────────────────────


@dataclass
class DemoBundle:
    """Loaded, schema-validated demo bundle from `apps/web/fixtures/demo/<demo>/`."""

    demo_name: DemoName
    demo_dir: Path
    lesson: Lesson
    events: list[RealtimeEvent]
    answers: AnswersFixture
    explainer: ExplainerReadyEvent | None
    prepared_explainers: tuple[ExplainerReadyEvent, ...]
    explainers_by_part: dict[str, ExplainerReadyEvent]
    explainers_by_job: dict[str, ExplainerReadyEvent]
    prepared_triggers: dict[str, tuple[str, ...]]
    metadata: dict[str, Any]
    asset_blobs: dict[str, tuple[bytes, str]]
    bundle_bytes: int
    mtime_ns: int


@dataclass
class _DemoPlayerScore:
    user_id: str
    display_name: str
    points: int = 0
    streak: int = 0
    solved_quizzes: set[str] = field(default_factory=set)
    joined_at: str = "2026-11-28T20:00:00Z"


@dataclass
class _DemoExplainerRecord:
    job_id: str
    demo_name: DemoName
    lesson_id: str
    user_id: str
    source: ExplainerSource
    is_live: bool = False
    part_key: str | None = None
    prepared_event: ExplainerReadyEvent | None = None
    created_at: float = field(default_factory=time.monotonic)


class _DemoRuntimeState:
    """Thread-safe multi-demo bundle cache, per-demo leaderboards, and isolated per-user live overlays."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._bundles: dict[DemoName, DemoBundle] = {}
        self._players_by_demo: dict[DemoName, dict[str, _DemoPlayerScore]] = {}
        self._attempts: dict[tuple[str, str, str], QuizAnswerResponse] = {}
        self._explainer_jobs: dict[tuple[str, str], _DemoExplainerRecord] = {}
        self._user_overlays: dict[tuple[str, DemoName], list[ExplainerReadyEvent]] = {}
        self._user_overlay_updated_at: dict[tuple[str, DemoName], float] = {}
        self._user_overlay_events: dict[tuple[str, DemoName], deque[dict[str, Any]]] = {}
        self._user_overlay_events_updated_at: dict[tuple[str, DemoName], float] = {}
        self._live_dive_windows: dict[str, deque[float]] = {}
        self._global_live_dive_window: deque[float] = deque()
        self._active_live_dive_jobs: dict[str, float] = {}
        self._seeded_base_urls: dict[str, str] = {}
        self._last_prepared_emit_at: dict[str, float] = {}
        self._reset_players_locked(None)

    def _seed_players_dict(self) -> dict[str, _DemoPlayerScore]:
        return {
            f"seed-{name.lower()}": _DemoPlayerScore(
                user_id=f"seed-{name.lower()}",
                display_name=name,
                points=pts,
                streak=streak,
            )
            for name, pts, streak in _SEED_PLAYERS
        }

    def _reset_players_locked(self, demo_name: DemoName | None) -> None:
        targets = (demo_name,) if demo_name is not None else DEMO_NAMES
        for name in targets:
            self._players_by_demo[name] = self._seed_players_dict()
        if demo_name is None:
            self._attempts = {}
            self._explainer_jobs = {}
            self._user_overlays = {}
            self._user_overlay_updated_at = {}
            self._user_overlay_events = {}
            self._user_overlay_events_updated_at = {}
            self._live_dive_windows = {}
            self._global_live_dive_window = deque()
            self._active_live_dive_jobs = {}
            self._last_prepared_emit_at = {}

    def clear_cache(self) -> None:
        with self._lock:
            self._bundles = {}
            self._seeded_base_urls = {}
            self._reset_players_locked(None)

    def reset_leaderboard(self, demo_name: DemoName | None = None) -> None:
        with self._lock:
            self._reset_players_locked(demo_name)

    def mark_seeded(self, lesson_id: str, base_url: str | None) -> bool:
        normalized_base = (base_url or "").rstrip("/")
        with self._lock:
            rec = LESSON_STORE.get(lesson_id)
            if (
                rec is not None
                and rec.owner_id == DEMO_IMMUTABLE_OWNER_ID
                and self._seeded_base_urls.get(lesson_id) == normalized_base
            ):
                return True
            return False

    def record_seeded(self, lesson_id: str, base_url: str | None) -> None:
        with self._lock:
            self._seeded_base_urls[lesson_id] = (base_url or "").rstrip("/")

    def clear_seeded_tracking(self) -> None:
        with self._lock:
            self._seeded_base_urls = {}

    def should_emit_prepared_on_open(self, lesson_id: str, *, cooldown_s: float = 3.0) -> bool:
        now = time.monotonic()
        with self._lock:
            last = self._last_prepared_emit_at.get(lesson_id, 0.0)
            if now - last < cooldown_s:
                return False
            self._last_prepared_emit_at[lesson_id] = now
            return True

    def _prune_stale_locked(self, now: float) -> None:
        """Prune expired per-user windows, overlays, events, and job records (TTL 30 min) and enforce hard caps."""
        ttl = DEMO_STATE_TTL_SECONDS

        # 1. Global live dive-in 60s window
        while self._global_live_dive_window and now - self._global_live_dive_window[0] >= 60.0:
            self._global_live_dive_window.popleft()

        # 2. Active running live dive-in jobs (drop completed/failed or TTL-expired)
        stale_active: list[str] = []
        for jid, started_at in self._active_live_dive_jobs.items():
            if now - started_at >= ttl:
                stale_active.append(jid)
                continue
            job_obj = get_job(jid)
            if job_obj is not None:
                task = getattr(job_obj, "_task", None)
                if job_obj.status not in ("queued", "running") or (task is not None and task.done()):
                    stale_active.append(jid)
        for jid in stale_active:
            self._active_live_dive_jobs.pop(jid, None)

        # 3. Per-user sliding windows
        stale_users: list[str] = []
        for uid, win in self._live_dive_windows.items():
            while win and now - win[0] >= 60.0:
                win.popleft()
            if not win or now - win[-1] >= ttl:
                stale_users.append(uid)
        for uid in stale_users:
            self._live_dive_windows.pop(uid, None)
        if len(self._live_dive_windows) > DEMO_MAX_TRACKED_USERS:
            ordered_uids = sorted(
                self._live_dive_windows,
                key=lambda k: self._live_dive_windows[k][-1] if self._live_dive_windows[k] else 0.0,
            )
            for uid in ordered_uids[: len(self._live_dive_windows) - DEMO_MAX_TRACKED_USERS]:
                self._live_dive_windows.pop(uid, None)

        # 4. Per-user overlays (TTL 30 min)
        stale_overlays = [
            key
            for key in list(self._user_overlays.keys())
            if now - self._user_overlay_updated_at.get(key, 0.0) >= ttl
        ]
        for key in stale_overlays:
            self._user_overlays.pop(key, None)
            self._user_overlay_updated_at.pop(key, None)
        if len(self._user_overlays) > DEMO_MAX_TRACKED_USERS:
            ordered_keys = sorted(
                self._user_overlays,
                key=lambda k: self._user_overlay_updated_at.get(k, 0.0),
            )
            for key in ordered_keys[: len(self._user_overlays) - DEMO_MAX_TRACKED_USERS]:
                self._user_overlays.pop(key, None)
                self._user_overlay_updated_at.pop(key, None)

        # 5. Per-user private event logs (TTL 30 min)
        stale_ev_keys = [
            key
            for key in list(self._user_overlay_events.keys())
            if now - self._user_overlay_events_updated_at.get(key, 0.0) >= ttl
        ]
        for key in stale_ev_keys:
            self._user_overlay_events.pop(key, None)
            self._user_overlay_events_updated_at.pop(key, None)
        if len(self._user_overlay_events) > DEMO_MAX_TRACKED_USERS:
            ordered_ev_keys = sorted(
                self._user_overlay_events,
                key=lambda k: self._user_overlay_events_updated_at.get(k, 0.0),
            )
            for key in ordered_ev_keys[: len(self._user_overlay_events) - DEMO_MAX_TRACKED_USERS]:
                self._user_overlay_events.pop(key, None)
                self._user_overlay_events_updated_at.pop(key, None)

        # 6. Explainer job ownership records (TTL 30 min)
        stale_jobs = [
            key
            for key, rec in list(self._explainer_jobs.items())
            if now - rec.created_at >= ttl
        ]
        for key in stale_jobs:
            self._explainer_jobs.pop(key, None)
        if len(self._explainer_jobs) > DEMO_MAX_TRACKED_JOBS:
            ordered_jobs = sorted(
                self._explainer_jobs,
                key=lambda k: self._explainer_jobs[k].created_at,
            )
            for key in ordered_jobs[: len(self._explainer_jobs) - DEMO_MAX_TRACKED_JOBS]:
                self._explainer_jobs.pop(key, None)

        # 7. Prepared open-emit cooldown tracking
        stale_emits = [lid for lid, ts in self._last_prepared_emit_at.items() if now - ts >= ttl]
        for lid in stale_emits:
            self._last_prepared_emit_at.pop(lid, None)

    def prune_stale(self, now: float | None = None) -> None:
        """Prune expired TTL entries from all demo runtime dictionaries."""
        with self._lock:
            self._prune_stale_locked(time.monotonic() if now is None else now)

    def track_active_live_dive(self, job_id: str) -> None:
        now = time.monotonic()
        with self._lock:
            self._active_live_dive_jobs[job_id] = now

    def release_active_live_dive(self, job_id: str) -> None:
        with self._lock:
            self._active_live_dive_jobs.pop(job_id, None)

    def enforce_live_dive_rate_limit(self, user_id: str) -> None:
        """Enforce process-wide cap (per-min + max running) and per-user sliding-window limit on live demo dive-ins."""
        now = time.monotonic()
        uid = user_id.strip() or "anon"
        with self._lock:
            self._prune_stale_locked(now)

            if len(self._active_live_dive_jobs) >= LIVE_DIVE_GLOBAL_MAX_RUNNING:
                raise ApiError(
                    "rate_limited",
                    "Demo live dive-in capacity is full right now. Please wait a few seconds and try again.",
                    429,
                    headers={"Retry-After": "15"},
                )

            if len(self._global_live_dive_window) >= LIVE_DIVE_GLOBAL_MAX_PER_MINUTE:
                raise ApiError(
                    "rate_limited",
                    "Too many live demo dive-in generations across all sessions right now. Please wait a moment and try again.",
                    429,
                    headers={"Retry-After": "15"},
                )

            win = self._live_dive_windows.setdefault(uid, deque())
            while win and now - win[0] >= 60.0:
                win.popleft()
            recent_burst = sum(1 for ts in win if now - ts < 10.0)
            if len(win) >= LIVE_DIVE_MAX_PER_MINUTE or recent_burst >= LIVE_DIVE_BURST:
                raise ApiError(
                    "rate_limited",
                    "Too many live dive-in generations right now. Please wait a few seconds and try again.",
                    429,
                    headers={"Retry-After": "15"},
                )
            win.append(now)
            self._global_live_dive_window.append(now)

    def load_bundle(self, demo_name: DemoName = "heart") -> DemoBundle | None:
        demo_dir = resolve_named_demo_dir(demo_name)
        lesson_path = demo_dir / "lesson.json"
        events_path = demo_dir / "events.json"
        answers_path = demo_dir / "answers.json"
        explainer_path = demo_dir / "explainer.json"
        explainers_path = demo_dir / "explainers.json"
        meta_path = demo_dir / "metadata.json"

        if not (lesson_path.is_file() and events_path.is_file() and answers_path.is_file()):
            return None

        try:
            mtime_ns = max(
                p.stat().st_mtime_ns
                for p in (lesson_path, events_path, answers_path, explainer_path, explainers_path, meta_path)
                if p.is_file()
            )
        except OSError:
            return None

        with self._lock:
            cached = self._bundles.get(demo_name)
            if cached is not None and cached.demo_dir == demo_dir and cached.mtime_ns == mtime_ns:
                return cached

        lesson = Lesson.model_validate_json(lesson_path.read_text(encoding="utf-8"))
        events = RealtimeEventListAdapter.validate_json(events_path.read_text(encoding="utf-8"))
        answers = AnswersFixture.model_validate_json(answers_path.read_text(encoding="utf-8"))

        single_explainer = (
            ExplainerReadyEvent.model_validate_json(explainer_path.read_text(encoding="utf-8"))
            if explainer_path.is_file()
            else None
        )

        prepared_list: list[ExplainerReadyEvent] = []
        explainers_by_part: dict[str, ExplainerReadyEvent] = {}
        explainers_by_job: dict[str, ExplainerReadyEvent] = {}

        if explainers_path.is_file():
            raw_exp_text = explainers_path.read_text(encoding="utf-8")
            parsed_raw = json.loads(raw_exp_text)
            if isinstance(parsed_raw, list):
                validated_list = _ExplainerListAdapter.validate_python(parsed_raw)
                for ev in validated_list:
                    prepared_list.append(ev)
                    explainers_by_job[ev.job_id] = ev
                    if ev.part_key:
                        explainers_by_part[ev.part_key] = ev
                        explainers_by_part[normalize_quiz_answer(ev.part_key)] = ev
            elif isinstance(parsed_raw, dict):
                validated_map = _ExplainerMapAdapter.validate_python(parsed_raw)
                for key, ev in validated_map.items():
                    prepared_list.append(ev)
                    explainers_by_job[ev.job_id] = ev
                    explainers_by_part[key] = ev
                    explainers_by_part[normalize_quiz_answer(key)] = ev
                    if ev.part_key:
                        explainers_by_part[ev.part_key] = ev
                        explainers_by_part[normalize_quiz_answer(ev.part_key)] = ev

        if single_explainer is not None and single_explainer.job_id not in explainers_by_job:
            prepared_list.append(single_explainer)
            explainers_by_job[single_explainer.job_id] = single_explainer
            if single_explainer.part_key:
                explainers_by_part.setdefault(single_explainer.part_key, single_explainer)
                explainers_by_part.setdefault(
                    normalize_quiz_answer(single_explainer.part_key), single_explainer
                )

        for ev in events:
            if isinstance(ev, ExplainerReadyEvent) and ev.job_id not in explainers_by_job:
                prepared_list.append(ev)
                explainers_by_job[ev.job_id] = ev
                if ev.part_key:
                    explainers_by_part.setdefault(ev.part_key, ev)
                    explainers_by_part.setdefault(normalize_quiz_answer(ev.part_key), ev)

        primary_explainer = single_explainer or (prepared_list[0] if prepared_list else None)

        metadata: dict[str, Any] = {}
        if meta_path.is_file():
            try:
                parsed_meta = json.loads(meta_path.read_text(encoding="utf-8"))
                if isinstance(parsed_meta, dict):
                    metadata = parsed_meta
            except ValueError:
                metadata = {}

        prepared_triggers: dict[str, tuple[str, ...]] = {}
        raw_triggers = metadata.get("prepared_triggers")
        if isinstance(raw_triggers, Mapping):
            for raw_jid, phrases in raw_triggers.items():
                if isinstance(raw_jid, str) and isinstance(phrases, list):
                    cleaned_phrases = tuple(
                        str(p).strip() for p in phrases if isinstance(p, str) and str(p).strip()
                    )
                    if cleaned_phrases:
                        prepared_triggers[raw_jid] = cleaned_phrases
        if demo_name == "heart" and primary_explainer is not None:
            prepared_triggers.setdefault(primary_explainer.job_id, _DEFAULT_HEART_BONUS_PHRASES)

        # Ensure every part with a prepared explainer in `explainers_by_part` carries `has_explainer=True`
        prepared_part_norms = {normalize_quiz_answer(pk) for pk in explainers_by_part if pk}
        if prepared_part_norms:
            updated_scenes = [
                sc.model_copy(
                    update={
                        "parts": [
                            pt.model_copy(
                                update={
                                    "has_explainer": bool(
                                        pt.has_explainer
                                        or pt.part_key in explainers_by_part
                                        or normalize_quiz_answer(pt.part_key) in prepared_part_norms
                                    )
                                }
                            )
                            for pt in sc.parts
                        ]
                    }
                )
                for sc in lesson.scenes
            ]
            lesson = lesson.model_copy(
                update={
                    "scenes": updated_scenes,
                    "parts": [pt for sc in updated_scenes for pt in sc.parts],
                }
            )

        asset_blobs: dict[str, tuple[bytes, str]] = {}
        assets_dir = demo_dir / "assets"
        if assets_dir.is_dir():
            for asset_file in sorted(assets_dir.iterdir()):
                if asset_file.is_file() and _SAFE_ASSET_NAME_RE.match(asset_file.name):
                    mime = _ASSET_MIME_BY_EXT.get(asset_file.suffix.lower())
                    if mime:
                        raw_bytes = asset_file.read_bytes()
                        if asset_file.suffix.lower() == ".svg":
                            raw_bytes = sanitize_svg(
                                raw_bytes.decode("utf-8", errors="replace")
                            ).encode("utf-8")
                        asset_blobs[asset_file.name] = (raw_bytes, mime)

        # Compute size strictly within `demo_dir` (excluding sibling `<demo>/` dirs if legacy root)
        bundle_bytes = 0
        for p in demo_dir.rglob("*"):
            if not p.is_file():
                continue
            try:
                rel_parts = p.relative_to(demo_dir).parts
            except ValueError:
                continue
            if rel_parts and rel_parts[0] in DEMO_NAMES:
                continue
            bundle_bytes += p.stat().st_size

        bundle = DemoBundle(
            demo_name=demo_name,
            demo_dir=demo_dir,
            lesson=lesson,
            events=events,
            answers=answers,
            explainer=primary_explainer,
            prepared_explainers=tuple(prepared_list),
            explainers_by_part=explainers_by_part,
            explainers_by_job=explainers_by_job,
            prepared_triggers=prepared_triggers,
            metadata=metadata,
            asset_blobs=asset_blobs,
            bundle_bytes=bundle_bytes,
            mtime_ns=mtime_ns,
        )
        with self._lock:
            self._bundles[demo_name] = bundle
            for lid in DEMO_LESSON_IDS_BY_NAME[demo_name]:
                self._seeded_base_urls.pop(lid, None)
        return bundle

    def load_all_bundles(self) -> dict[DemoName, DemoBundle]:
        loaded: dict[DemoName, DemoBundle] = {}
        for name in DEMO_NAMES:
            bundle = self.load_bundle(name)
            if bundle is not None:
                loaded[name] = bundle
        return loaded

    def find_bundle_for_quiz(self, quiz_id: str) -> DemoBundle | None:
        for name in DEMO_NAMES:
            bundle = self.load_bundle(name)
            if bundle is not None and quiz_id in bundle.answers.quiz:
                return bundle
        return None

    def join_player(
        self,
        demo_name: DemoName,
        user_id: str,
        display_name: str,
        *,
        max_players: int | None = None,
    ) -> PlayerInfo:
        with self._lock:
            players = self._players_by_demo.setdefault(demo_name, self._seed_players_dict())
            existing = players.get(user_id)
            if existing is None:
                if max_players is not None and len(players) >= max_players:
                    raise ApiError(
                        "lesson_full",
                        f"This lesson has reached its player limit ({max_players}).",
                        409,
                    )
                existing = _DemoPlayerScore(user_id=user_id, display_name=display_name)
                players[user_id] = existing
            else:
                existing.display_name = display_name
            return PlayerInfo(
                user_id=existing.user_id,
                display_name=existing.display_name,
                points=existing.points,
                streak=existing.streak,
                joined_at=existing.joined_at,
            )

    def get_cached_attempt(
        self,
        user_id: str,
        quiz_id: str,
        attempt_id: str | None,
    ) -> QuizAnswerResponse | None:
        if not attempt_id or not attempt_id.strip():
            return None
        with self._lock:
            cached = self._attempts.get((user_id, quiz_id, attempt_id.strip()))
            return cached.model_copy(deep=True) if cached is not None else None

    def store_cached_attempt(
        self,
        user_id: str,
        quiz_id: str,
        attempt_id: str | None,
        response: QuizAnswerResponse,
    ) -> None:
        if not attempt_id or not attempt_id.strip():
            return
        with self._lock:
            if len(self._attempts) >= 2_048:
                self._attempts.clear()
            self._attempts[(user_id, quiz_id, attempt_id.strip())] = response.model_copy(deep=True)

    def record_quiz_outcome(
        self,
        demo_name: DemoName,
        user_id: str,
        quiz_id: str,
        *,
        correct: bool,
        base_points: int,
    ) -> tuple[int, int, int]:
        with self._lock:
            players = self._players_by_demo.setdefault(demo_name, self._seed_players_dict())
            player = players.get(user_id)
            if player is None:
                player = _DemoPlayerScore(user_id=user_id, display_name="You")
                players[user_id] = player

            if not correct:
                player.streak = 0
                return 0, player.points, 0

            if quiz_id in player.solved_quizzes:
                return 0, player.points, player.streak

            player.solved_quizzes.add(quiz_id)
            player.streak += 1
            streak_bonus = 5 * min(max(0, player.streak - 1), 3)
            delta = max(1, base_points) + streak_bonus
            player.points += delta
            return delta, player.points, player.streak

    def record_explainer_job(
        self,
        *,
        demo_name: DemoName,
        lesson_id: str,
        job_id: str,
        user_id: str,
        source: ExplainerSource,
        is_live: bool = False,
        part_key: str | None = None,
        prepared_event: ExplainerReadyEvent | None = None,
    ) -> _DemoExplainerRecord:
        now = time.monotonic()
        rec = _DemoExplainerRecord(
            job_id=job_id,
            demo_name=demo_name,
            lesson_id=lesson_id,
            user_id=user_id,
            source=source,
            is_live=is_live,
            part_key=part_key,
            prepared_event=prepared_event.model_copy(deep=True) if prepared_event is not None else None,
            created_at=now,
        )
        with self._lock:
            self._prune_stale_locked(now)
            self._explainer_jobs[(lesson_id, job_id)] = rec
        return rec

    def get_explainer_job(self, lesson_id: str, job_id: str) -> _DemoExplainerRecord | None:
        with self._lock:
            self._prune_stale_locked(time.monotonic())
            rec = self._explainer_jobs.get((lesson_id, job_id))
            if rec is not None:
                return rec
            demo_name = _demo_name_for_lesson_id(lesson_id)
            if demo_name is not None:
                for alt_id in DEMO_LESSON_IDS_BY_NAME[demo_name]:
                    rec = self._explainer_jobs.get((alt_id, job_id))
                    if rec is not None:
                        return rec
            return None

    def record_user_overlay_event(
        self,
        user_id: str,
        demo_name: DemoName,
        payload: dict[str, Any],
    ) -> None:
        """Record a live demo dive-in event strictly inside `(user_id, demo_name)`'s private event ring."""
        uid = user_id.strip() or "anon"
        now = time.monotonic()
        key = (uid, demo_name)
        with self._lock:
            self._prune_stale_locked(now)
            ring = self._user_overlay_events.setdefault(
                key, deque(maxlen=DEMO_MAX_USER_OVERLAY_EVENTS)
            )
            ring.append(dict(payload))
            self._user_overlay_events_updated_at[key] = now

    def get_user_overlay_events(
        self,
        user_id: str | None,
        demo_name: DemoName,
    ) -> list[dict[str, Any]]:
        if not user_id or not user_id.strip():
            return []
        with self._lock:
            self._prune_stale_locked(time.monotonic())
            ring = self._user_overlay_events.get((user_id.strip(), demo_name))
            return [dict(item) for item in ring] if ring else []

    def store_user_overlay_explainer(
        self,
        user_id: str,
        demo_name: DemoName,
        event: ExplainerReadyEvent,
    ) -> None:
        """Record a completed live dive-in strictly inside `(user_id, demo_name)`'s isolated overlay."""
        uid = user_id.strip() or "anon"
        now = time.monotonic()
        key = (uid, demo_name)
        cloned = event.model_copy(deep=True)
        with self._lock:
            self._prune_stale_locked(now)
            bucket = self._user_overlays.setdefault(key, [])
            bucket[:] = [item for item in bucket if item.job_id != cloned.job_id]
            bucket.append(cloned)
            if len(bucket) > 12:
                del bucket[:-12]
            self._user_overlay_updated_at[key] = now

    def get_user_overlay_explainers(
        self,
        user_id: str | None,
        demo_name: DemoName,
    ) -> list[ExplainerReadyEvent]:
        if not user_id or not user_id.strip():
            return []
        with self._lock:
            self._prune_stale_locked(time.monotonic())
            items = self._user_overlays.get((user_id.strip(), demo_name), [])
            return [ev.model_copy(deep=True) for ev in items]

    def get_user_overlay_job(
        self,
        user_id: str,
        demo_name: DemoName,
        job_id: str,
    ) -> ExplainerReadyEvent | None:
        with self._lock:
            self._prune_stale_locked(time.monotonic())
            for ev in self._user_overlays.get((user_id.strip(), demo_name), []):
                if ev.job_id == job_id:
                    return ev.model_copy(deep=True)
        return None

    def get_leaderboard(
        self,
        demo_name: DemoName,
        lesson_id: str,
        viewer_user_id: str,
    ) -> LeaderboardResponse:
        with self._lock:
            players = self._players_by_demo.setdefault(demo_name, self._seed_players_dict())
            ordered = sorted(
                players.values(),
                key=lambda p: (-p.points, -p.streak, p.display_name.lower()),
            )
            entries: list[LeaderboardEntry] = []
            me_entry: LeaderboardEntry | None = None
            for idx, p in enumerate(ordered, start=1):
                is_me = p.user_id == viewer_user_id
                entry = LeaderboardEntry(
                    rank=idx,
                    user_id=p.user_id,
                    name=p.display_name,
                    points=p.points,
                    streak=p.streak,
                    is_me=is_me,
                )
                entries.append(entry)
                if is_me:
                    me_entry = entry
            return LeaderboardResponse(lesson_id=lesson_id, players=entries, me=me_entry)


_DEMO_STATE = _DemoRuntimeState()


def evict_demo_lessons_from_store() -> None:
    """Remove all demo-seeded records from `LESSON_STORE` without touching user lessons."""
    with LESSON_STORE._lock:
        for lid in DEMO_LESSON_IDS:
            rec = LESSON_STORE._records.get(lid)
            if rec is not None and rec.owner_id == DEMO_IMMUTABLE_OWNER_ID:
                LESSON_STORE._records.pop(lid, None)
    _DEMO_STATE.clear_seeded_tracking()


def clear_demo_state() -> None:
    """Reset cached demo bundles, leaderboards, per-user overlays, and demo-seeded `LESSON_STORE` entries."""
    evict_demo_lessons_from_store()
    _DEMO_STATE.clear_cache()


def _require_bundle(demo_name: DemoName = "heart") -> DemoBundle:
    bundle = _DEMO_STATE.load_bundle(demo_name)
    if bundle is None:
        raise ApiError(
            "demo_cache_unavailable",
            f"Cached demo bundle {demo_name!r} was not found in apps/web/fixtures/demo/.",
            503,
        )
    return bundle


# ── URL rewriting, LESSON_STORE seeding & per-user overlay application ──────────────────────────────────────


def _resolve_asset_url(url: str | None, base_url: str | None) -> str | None:
    if not url or not base_url:
        return url
    if url.startswith(DEMO_ASSET_PREFIX) or url.startswith("/v1/lessons/"):
        return f"{base_url.rstrip('/')}{url}"
    return url


def _resolve_animation_field(
    anim: AnimationProvenance | Mapping[str, Any] | str | None,
    base_url: str | None,
) -> AnimationProvenance | str | None:
    """Rewrite relative asset URLs inside `SegmentManifest.animation` while preserving `AnimationProvenance`."""
    if anim is None:
        return None
    if isinstance(anim, AnimationProvenance):
        if anim.url:
            return anim.model_copy(update={"url": _resolve_asset_url(anim.url, base_url)})
        return anim.model_copy(deep=True)
    if isinstance(anim, Mapping):
        prov = AnimationProvenance.model_validate(anim)
        if prov.url:
            return prov.model_copy(update={"url": _resolve_asset_url(prov.url, base_url)})
        return prov
    return _resolve_asset_url(anim, base_url)


def _lesson_with_base_url(
    lesson: Lesson,
    base_url: str | None,
    *,
    demo_name: DemoName = "heart",
    lesson_id: str | None = None,
) -> Lesson:
    target_id = lesson_id or lesson.id
    slug = lesson.share_slug or DEMO_SHARE_SLUG_BY_NAME[demo_name]
    if not base_url:
        return lesson.model_copy(
            deep=True,
            update={
                "id": target_id,
                "visibility": "public",
                "share_slug": slug,
            },
        )
    scenes = [
        sc.model_copy(
            update={
                "svg_url": _resolve_asset_url(sc.svg_url, base_url),
                "audio_url": _resolve_asset_url(sc.audio_url, base_url),
                "parts": [
                    pt.model_copy(update={"note_audio_url": _resolve_asset_url(pt.note_audio_url, base_url)})
                    for pt in sc.parts
                ],
            }
        )
        for sc in lesson.scenes
    ]
    segments = [
        seg.model_copy(
            update={
                "svg": _resolve_asset_url(seg.svg, base_url) or seg.svg,
                "audio": _resolve_asset_url(seg.audio, base_url),
                "animation": _resolve_animation_field(seg.animation, base_url),
            }
        )
        for seg in lesson.segments
    ]
    parts = [pt for sc in scenes for pt in sc.parts]
    return lesson.model_copy(
        update={
            "id": target_id,
            "visibility": "public",
            "share_slug": slug,
            "scenes": scenes,
            "segments": segments,
            "parts": parts,
        }
    )


def _explainer_with_base_url(
    explainer: ExplainerReadyEvent,
    base_url: str | None,
    *,
    lesson_id: str | None = None,
    job_id: str | None = None,
    source: ExplainerSource | None = None,
    part_key: str | None = None,
) -> ExplainerReadyEvent:
    updates: dict[str, Any] = {}
    if lesson_id is not None:
        updates["lesson_id"] = lesson_id
    if job_id is not None:
        updates["job_id"] = job_id
    if source is not None:
        updates["source"] = source
    if part_key is not None:
        updates["part_key"] = part_key
    if base_url:
        updates["segments"] = [
            seg.model_copy(
                update={
                    "svg": _resolve_asset_url(seg.svg, base_url) or seg.svg,
                    "audio": _resolve_asset_url(seg.audio, base_url),
                    "animation": _resolve_animation_field(seg.animation, base_url),
                }
            )
            for seg in explainer.segments
        ]
    if not updates:
        return explainer.model_copy(deep=True)
    return explainer.model_copy(deep=True, update=updates)


def _apply_user_overlay_to_lesson(
    lesson: Lesson,
    overlays: list[ExplainerReadyEvent],
    base_url: str | None,
) -> Lesson:
    """Return a fresh per-user `Lesson` copy with that user's live dive-in segments slotted at scene boundaries.

    Never mutates the cached `DemoBundle` or `LESSON_STORE`.
    """
    if not overlays:
        return lesson

    cloned = lesson.model_copy(deep=True)
    segments = list(cloned.segments)
    overlay_part_keys: set[str] = set()
    extra_sources = list(cloned.sources)
    seen_source_urls = {src.url for src in extra_sources}

    for raw_ev in overlays:
        ev = _explainer_with_base_url(raw_ev, base_url, lesson_id=cloned.id)
        if ev.part_key:
            overlay_part_keys.add(ev.part_key)
            overlay_part_keys.add(normalize_quiz_answer(ev.part_key))
        for src in ev.sources:
            if src.url not in seen_source_urls:
                seen_source_urls.add(src.url)
                extra_sources.append(src)

        insert_at = len(segments)
        anchor_scene_idx = cloned.scenes[-1].idx if cloned.scenes else 0
        if not ev.placement.at_end and ev.placement.after_segment_id:
            req_id = ev.placement.after_segment_id
            found_idx = next((i for i, s in enumerate(segments) if s.id == req_id), -1)
            if found_idx != -1:
                sc_val = segments[found_idx].scene
                anchor_scene_idx = sc_val
                # Advance to scene boundary so we never split a multi-segment scene
                while found_idx + 1 < len(segments) and segments[found_idx + 1].scene == sc_val:
                    found_idx += 1
                insert_at = found_idx + 1

        bonus_segs = [
            seg.model_copy(
                deep=True,
                update={
                    "id": seg.id or f"bonus-{ev.job_id}-{pos}",
                    "scene": anchor_scene_idx,
                    "status": "ready",
                },
            )
            for pos, seg in enumerate(ev.segments)
        ]
        segments[insert_at:insert_at] = bonus_segs

    # Recompute monotonic `idx` and `start_ms` on the per-user copy
    running_ms = 0
    reindexed: list[SegmentManifest] = []
    for idx, seg in enumerate(segments):
        reindexed.append(seg.model_copy(update={"idx": idx, "start_ms": running_ms}))
        running_ms += seg.duration_ms

    scenes = cloned.scenes
    if overlay_part_keys:
        scenes = [
            sc.model_copy(
                update={
                    "parts": [
                        pt.model_copy(
                            update={
                                "has_explainer": bool(
                                    pt.has_explainer
                                    or pt.part_key in overlay_part_keys
                                    or normalize_quiz_answer(pt.part_key) in overlay_part_keys
                                )
                            }
                        )
                        for pt in sc.parts
                    ]
                }
            )
            for sc in cloned.scenes
        ]

    return cloned.model_copy(
        update={
            "scenes": scenes,
            "parts": [pt for sc in scenes for pt in sc.parts],
            "segments": reindexed,
            "sources": extra_sources,
        }
    )


def _answers_with_base_url(answers: AnswersFixture, base_url: str | None) -> AnswersFixture:
    if not base_url:
        return answers.model_copy(deep=True)
    ask_map = {
        k: resp.model_copy(update={"audio_url": _resolve_asset_url(resp.audio_url, base_url)})
        for k, resp in answers.ask.items()
    }
    render_offer = answers.render_offer.model_copy(
        update={"audio_url": _resolve_asset_url(answers.render_offer.audio_url, base_url)}
    )
    return answers.model_copy(update={"ask": ask_map, "render_offer": render_offer})


def _event_with_base_url(
    event: RealtimeEvent,
    base_url: str | None,
    *,
    lesson_id: str | None = None,
) -> dict[str, Any]:
    dumped = event.model_dump(mode="json", exclude_none=True)
    if lesson_id and "lesson_id" in dumped:
        dumped["lesson_id"] = lesson_id
    if not base_url:
        return dumped
    prefix = base_url.rstrip("/")

    def _patch(obj: Any) -> Any:
        if isinstance(obj, str):
            return f"{prefix}{obj}" if obj.startswith(DEMO_ASSET_PREFIX) else obj
        if isinstance(obj, list):
            return [_patch(item) for item in obj]
        if isinstance(obj, dict):
            return {k: _patch(v) for k, v in obj.items()}
        return obj

    return _patch(dumped)


def seed_demo_lesson_in_store(
    bundle: DemoBundle,
    *,
    owner_id: str = DEMO_IMMUTABLE_OWNER_ID,
    base_url: str | None = None,
    lesson_id: str | None = None,
    include_heart_alias: bool = True,
) -> Lesson:
    """Seed `demo-<name>` (and `heart` alias when applicable) in `LESSON_STORE` as read-only public lessons."""
    _ = owner_id
    demo_name = bundle.demo_name
    default_id = DEMO_CANONICAL_LESSON_ID[demo_name]
    requested_id = lesson_id or default_id

    target_ids: tuple[str, ...]
    if demo_name == "heart" and include_heart_alias:
        target_ids = DEMO_LESSON_IDS_BY_NAME["heart"]
    elif demo_name == "heart":
        target_ids = ("demo-heart",)
    else:
        target_ids = DEMO_LESSON_IDS_BY_NAME[demo_name]

    quiz_answers = {
        qid: entry.accepted_answers[0]
        for qid, entry in bundle.answers.quiz.items()
        if entry.accepted_answers
    }
    hydrated_by_id: dict[str, Lesson] = {}
    for target_id in target_ids:
        if _DEMO_STATE.mark_seeded(target_id, base_url):
            existing = LESSON_STORE.get(target_id)
            if existing is not None:
                hydrated_by_id[target_id] = existing.lesson.model_copy(deep=True)
                continue
        hydrated = _lesson_with_base_url(
            bundle.lesson,
            base_url,
            demo_name=demo_name,
            lesson_id=target_id,
        )
        rec = LESSON_STORE.create(
            hydrated,
            owner_id=DEMO_IMMUTABLE_OWNER_ID,
            job_id=DEMO_JOB_ID_BY_NAME[demo_name],
        )
        rec.quiz_answers = dict(quiz_answers)
        for asset_name, (raw_bytes, mime) in bundle.asset_blobs.items():
            LESSON_STORE.put_asset(target_id, asset_name, raw_bytes, mime)
        for idx, sc in enumerate(bundle.lesson.scenes):
            if sc.svg_url:
                svg_name = sc.svg_url.rsplit("/", 1)[-1]
                if svg_name in bundle.asset_blobs:
                    raw_svg, svg_mime = bundle.asset_blobs[svg_name]
                    LESSON_STORE.put_asset(target_id, f"scenes/{idx}.svg", raw_svg, svg_mime)
        _DEMO_STATE.record_seeded(target_id, base_url)
        hydrated_by_id[target_id] = hydrated.model_copy(deep=True)

    if requested_id in hydrated_by_id:
        return hydrated_by_id[requested_id]
    return _lesson_with_base_url(bundle.lesson, base_url, demo_name=demo_name, lesson_id=requested_id)


def seed_demo_lessons_on_startup(settings: Settings | None = None) -> list[str]:
    """Seed demo lessons at startup according to `FLAG_DEMO_CACHE`; evict when `FLAG_DEMO_CACHE=off`."""
    cfg = settings or get_settings()
    explicit = _explicit_demo_cache_flag(cfg)
    if explicit is False:
        evict_demo_lessons_from_store()
        return []

    include_heart_alias = explicit is True
    seeded: list[str] = []
    for name in DEMO_NAMES:
        bundle = _DEMO_STATE.load_bundle(name)
        if bundle is None:
            continue
        seed_demo_lesson_in_store(
            bundle,
            base_url=None,
            include_heart_alias=include_heart_alias,
        )
        if name == "heart" and include_heart_alias:
            seeded.extend(DEMO_LESSON_IDS_BY_NAME["heart"])
        else:
            seeded.append(DEMO_CANONICAL_LESSON_ID[name])
    return seeded


def maybe_serve_demo_cache(
    _body: LessonCreateRequest | None = None,
    *,
    demo: DemoName = "heart",
    owner_id: str = DEMO_IMMUTABLE_OWNER_ID,
    base_url: str | None = None,
    settings: Settings | None = None,
) -> LessonCreateResponse | None:
    """Explicit helper returning `LessonCreateResponse` for a demo bundle when `FLAG_DEMO_CACHE=on`."""
    if not is_demo_cache_enabled(settings):
        return None
    bundle = _DEMO_STATE.load_bundle(demo)
    if bundle is None:
        return None
    hydrated = seed_demo_lesson_in_store(bundle, owner_id=owner_id, base_url=base_url)
    return LessonCreateResponse(
        lesson_id=hydrated.id,
        job_id=DEMO_JOB_ID_BY_NAME[demo],
        status="ready",
    )


async def _emit_demo_event_safely(
    lesson_id: str,
    event: Any,
    *,
    settings: Settings,
    delay_s: float = 0.0,
) -> None:
    if not is_supabase_configured(settings):
        return
    if delay_s > 0:
        await asyncio.sleep(delay_s)
    try:
        await sb_emit(lesson_id, event, settings=settings)
    except SupabaseError as exc:
        logger.warning(
            "Demo realtime broadcast skipped for %s: %s",
            safe_log(lesson_id),
            safe_log(exc.code),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "Demo realtime broadcast skipped for %s: %s",
            safe_log(lesson_id),
            safe_log(type(exc).__name__),
        )


async def _emit_prepared_explainers_on_open(
    bundle: DemoBundle,
    lesson_id: str,
    *,
    base_url: str | None,
    settings: Settings,
    delay_s: float = 0.85,
) -> None:
    if not is_supabase_configured(settings) or not bundle.prepared_explainers:
        return
    if delay_s > 0:
        await asyncio.sleep(delay_s)
    for exp in bundle.prepared_explainers:
        hydrated_exp = _explainer_with_base_url(exp, base_url, lesson_id=lesson_id)
        await _emit_demo_event_safely(lesson_id, hydrated_exp, settings=settings)


async def _broadcast_demo_leaderboard(
    demo_name: DemoName,
    settings: Settings,
    viewer_user_id: str,
) -> None:
    if not (settings.FLAG_LEADERBOARD and is_supabase_configured(settings)):
        return
    for lid in DEMO_LESSON_IDS_BY_NAME[demo_name]:
        lb = _DEMO_STATE.get_leaderboard(demo_name, lid, viewer_user_id=viewer_user_id)
        await _emit_demo_event_safely(
            lid,
            LeaderboardUpdatedEvent(lesson_id=lid, players=lb.players),
            settings=settings,
        )


async def _replay_demo_events_to_realtime(
    bundle: DemoBundle,
    *,
    base_url: str | None,
    speed_multiplier: float,
    settings: Settings,
) -> dict[str, Any]:
    if not is_supabase_configured(settings):
        return {"replayed": 0, "skipped": True}
    target_ids = DEMO_LESSON_IDS_BY_NAME[bundle.demo_name]
    prev_at_ms = 0
    replayed = 0
    for ev in bundle.events:
        at_ms = ev.at_ms or 0
        delta_ms = max(0, at_ms - prev_at_ms)
        prev_at_ms = at_ms
        if delta_ms > 0 and speed_multiplier > 0:
            await asyncio.sleep(min(2.5, (delta_ms * speed_multiplier) / 1000.0))
        for lid in target_ids:
            patched = _event_with_base_url(ev, base_url, lesson_id=lid)
            try:
                await sb_emit(lid, patched, settings=settings)
                replayed += 1
            except SupabaseError as exc:
                logger.warning(
                    "Demo realtime replay skipped for event %s: %s",
                    safe_log(ev.type),
                    safe_log(exc.code),
                )
    return {"replayed": replayed, "lesson_ids": list(target_ids)}


# ── Prepared Q&A / Prepared Dive-In vs Live Dive-In Resolution ──────────────────────────────────────────────


def _can_run_live_demo_dive(settings: Settings) -> bool:
    """Return True when real upstream providers or injected test mocks are available for live dive-ins."""
    if getattr(gemini_service, "run_role", None) is not _default_gemini_run_role:
        return True
    if getattr(build_explainer_module, "build_explainer", None).__qualname__ != "build_explainer":
        return True
    if getattr(build_explainer_module, "start_build_explainer", None).__qualname__ != "start_build_explainer":
        return True
    gemini_ok = bool(settings.GEMINI_API_KEY.strip() or os.environ.get("GEMINI_API_KEY", "").strip())
    f13_ok = bool(settings.ESPRESSO_API_KEY.strip() or os.environ.get("ESPRESSO_API_KEY", "").strip())
    return gemini_ok and f13_ok


def _match_prepared_explainer(
    bundle: DemoBundle,
    part_key: str | None = None,
    question: str | None = None,
) -> ExplainerReadyEvent | None:
    """Match a prepared cached `ExplainerReadyEvent` by `part_key` or prepared trigger phrase."""
    if part_key:
        pk_clean = part_key.strip()
        if pk_clean in bundle.explainers_by_part:
            return bundle.explainers_by_part[pk_clean]
        pk_norm = normalize_quiz_answer(pk_clean)
        if pk_norm in bundle.explainers_by_part:
            return bundle.explainers_by_part[pk_norm]

    if question:
        q_norm = _bounded_words_text(question)
        if not q_norm:
            return None

        # Explicit "dive into <prepared_part>"
        for prefix in _EXPLICIT_DIVE_PREFIXES:
            if q_norm.startswith(prefix):
                rest = normalize_quiz_answer(q_norm[len(prefix) :].strip())
                if rest.startswith("the "):
                    rest = rest[4:].strip()
                if rest in bundle.explainers_by_part:
                    return bundle.explainers_by_part[rest]

        # Prepared trigger phrases per job_id
        for jid, phrases in bundle.prepared_triggers.items():
            exp = bundle.explainers_by_job.get(jid)
            if exp is None:
                continue
            for phrase in phrases:
                if _contains_phrase(q_norm, phrase):
                    return exp

    return None


def _is_direct_part_question(question: str, part: ScenePart | None) -> bool:
    """Return True when `question` is a direct inspection question about `part` (not a new dive-in topic)."""
    if part is None:
        return False
    q_norm = _bounded_words_text(question)
    if not q_norm:
        return True
    pk_norm = _bounded_words_text(part.part_key)
    name_norm = _bounded_words_text(part.name)
    if q_norm in (pk_norm, name_norm, f"the {name_norm}", "this part", "what does this part do"):
        return True
    for prefix in _DIRECT_PART_QUESTION_PREFIXES:
        if q_norm.startswith(prefix):
            tail = q_norm[len(prefix) :].strip()
            if tail.endswith(" do"):
                tail = tail[:-3].strip()
            if tail.endswith(" for"):
                tail = tail[:-4].strip()
            for art in ("the ", "a ", "an "):
                if tail.startswith(art):
                    tail = tail[len(art) :].strip()
            if tail in (pk_norm, name_norm, "this", "this part", "it"):
                return True
    return False


def _find_part_in_lesson(lesson: Lesson, raw_key: str | None) -> ScenePart | None:
    if not raw_key or not raw_key.strip():
        return None
    pk_clean = raw_key.strip()
    pk_norm = normalize_quiz_answer(pk_clean)
    for part in lesson.parts:
        if (
            part.part_key == pk_clean
            or normalize_quiz_answer(part.part_key) == pk_norm
            or normalize_quiz_answer(part.name) == pk_norm
        ):
            return part
    return None


def _build_cached_part_answer(
    bundle: DemoBundle,
    part_key: str,
    answers: AnswersFixture,
    base_url: str | None,
) -> AskResponse | None:
    pk_norm = normalize_quiz_answer(part_key)
    for key, resp in answers.ask.items():
        if resp.kind == "answer" and (key == part_key or normalize_quiz_answer(key) == pk_norm):
            return resp.model_copy(deep=True)
    part = _find_part_in_lesson(bundle.lesson, part_key)
    if part is not None:
        return AskResponse(
            kind="answer",
            part_key=part.part_key,
            text=part.note or f"{part.name} is a key part of {bundle.lesson.title}.",
            deeper_text=part.note or None,
            audio_url=_resolve_asset_url(part.note_audio_url, base_url),
            offer_explainer=True,
            sources=bundle.lesson.sources[:2],
        )
    return None


def _match_cached_ask(
    bundle: DemoBundle,
    body: AskRequest,
    base_url: str | None,
) -> AskResponse:
    """Fast (< 5 ms) deterministic Q&A matcher against a cached `DemoBundle`."""
    answers = _answers_with_base_url(bundle.answers, base_url)
    question = body.question.strip()
    q_norm = _bounded_words_text(question)

    # 0. Explicit playback navigation command when no part is selected
    if not body.part_key:
        nav_action = _match_nav_utterance(question)
        if nav_action is not None:
            dive_pk: str | None = None
            if nav_action == "dive" and bundle.lesson.scenes:
                sc_idx = max(0, min(body.scene_idx, len(bundle.lesson.scenes) - 1))
                dive_pk = bundle.lesson.scenes[sc_idx].dive_into
            return AskResponse(
                kind="navigate",
                text=_NAV_REPLIES[nav_action],
                audio_url=None,
                part_key=dive_pk,
                action=nav_action,
                offer_explainer=False,
                sources=[],
            )

    # 1. Explicit part_key match
    if body.part_key:
        pk_norm = normalize_quiz_answer(body.part_key)
        for key, resp in answers.ask.items():
            if key == body.part_key or normalize_quiz_answer(key) == pk_norm:
                return resp.model_copy(deep=True)
        part_ans = _build_cached_part_answer(bundle, body.part_key, answers, base_url)
        if part_ans is not None:
            return part_ans

    # 2. Prepared dive-in trigger match
    prep = _match_prepared_explainer(bundle, part_key=None, question=question)
    if prep is not None:
        return answers.render_offer.model_copy(
            deep=True,
            update={
                "job_id": prep.job_id,
                "part_key": prep.part_key,
            },
        )

    # 3. Deictic question without selected part -> prompt learner to click a part
    if not body.part_key and any(_contains_phrase(q_norm, p) for p in _DEICTIC_SELECT_PHRASES):
        return answers.select_part_prompt.model_copy(deep=True)

    # 4. Mention of a cached part name inside the question text
    for key, resp in answers.ask.items():
        if resp.kind != "answer":
            continue
        k_norm = _bounded_words_text(key)
        if len(k_norm) >= 4 and _contains_phrase(q_norm, k_norm):
            return resp.model_copy(deep=True)

    for part in bundle.lesson.parts:
        p_norm = _bounded_words_text(part.name)
        if len(p_norm) >= 4 and _contains_phrase(q_norm, p_norm):
            return AskResponse(
                kind="answer",
                part_key=part.part_key,
                text=part.note or f"{part.name} is part of {bundle.lesson.title}.",
                deeper_text=part.note or None,
                audio_url=_resolve_asset_url(part.note_audio_url, base_url),
                offer_explainer=True,
                sources=bundle.lesson.sources[:2],
            )

    # 5. Deterministic fallback: first cached part answer or select_part prompt
    for resp in answers.ask.values():
        if resp.kind == "answer":
            return resp.model_copy(deep=True)
    return answers.select_part_prompt.model_copy(deep=True)


def _start_live_demo_dive_in(
    *,
    bundle: DemoBundle,
    lesson_id: str,
    user: AuthUser,
    source: ExplainerSource,
    question: str | None,
    part: ScenePart | None,
    part_key: str | None,
    scene_idx: int,
    t: float,
    base_url: str | None,
    settings: Settings,
    area: Mapping[str, Any] | None = None,
    selected_parts: list[ScenePart] | None = None,
    area_metadata: Mapping[str, Any] | None = None,
) -> str:
    """Launch a real `build_explainer` job for a demo lesson and isolate the result in `user`'s overlay."""
    _DEMO_STATE.enforce_live_dive_rate_limit(user.id)

    playhead = {"scene_idx": max(0, scene_idx), "t": max(0.0, float(t))}
    record_learner_playhead(lesson_id, playhead, user_id=user.id)

    # Pass an isolated copy of the demo lesson so the shared bundle is never mutated.
    lesson_copy = _lesson_with_base_url(
        bundle.lesson,
        base_url,
        demo_name=bundle.demo_name,
        lesson_id=lesson_id,
    )
    extra_kwargs: dict[str, Any] = {}
    if selected_parts is not None:
        extra_kwargs["selected_parts"] = selected_parts
    if area_metadata is not None:
        extra_kwargs["area_metadata"] = dict(area_metadata)

    async def _private_demo_emit(_lid: str, ev: Any) -> dict[str, Any]:
        """Record live demo dive-in events strictly per-user — never broadcast on shared demo channel or LESSON_STORE."""
        if hasattr(ev, "model_dump"):
            payload = ev.model_dump(mode="json", exclude_none=True)
        elif isinstance(ev, Mapping):
            payload = dict(ev)
        else:
            payload = {"type": "unknown"}
        _DEMO_STATE.record_user_overlay_event(user.id, bundle.demo_name, payload)
        if isinstance(ev, ExplainerReadyEvent):
            hydrated_ready = _explainer_with_base_url(ev, base_url, lesson_id=lesson_id)
            _DEMO_STATE.store_user_overlay_explainer(user.id, bundle.demo_name, hydrated_ready)
        return payload

    job = start_build_explainer(
        lesson_id=lesson_id,
        source=source,
        question=question,
        part=part,
        part_key=part_key,
        area=area,
        playhead=playhead,
        scene_idx=max(0, scene_idx),
        t=max(0.0, float(t)),
        lesson=lesson_copy,
        user_id=user.id,
        audience=lesson_copy.audience,
        language=lesson_copy.language,
        emit_fn=_private_demo_emit,
        settings=settings,
        **extra_kwargs,
    )
    if job is None:
        raise ApiError(
            "too_many_explainers",
            f"At most {MAX_RENDERS_IN_FLIGHT_PER_LEARNER} bonus level renders can run at once. Let one finish first.",
            429,
            headers={"Retry-After": "15"},
        )

    _DEMO_STATE.track_active_live_dive(job.id)
    _DEMO_STATE.record_explainer_job(
        demo_name=bundle.demo_name,
        lesson_id=lesson_id,
        job_id=job.id,
        user_id=user.id,
        source=source,
        is_live=True,
        part_key=part_key,
    )

    if job._task is not None:

        def _capture_overlay(done_task: asyncio.Task[Any]) -> None:
            _DEMO_STATE.release_active_live_dive(job.id)
            if done_task.cancelled():
                return
            try:
                res = done_task.result()
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "demo.live_dive_failed lesson=%s job=%s err=%s",
                    safe_log(lesson_id),
                    safe_log(job.id),
                    safe_log(redact_secrets(str(exc), settings)),
                )
                return
            if res is None:
                return
            try:
                ready_ev = ExplainerReadyEvent(
                    lesson_id=lesson_id,
                    job_id=res.job_id,
                    source=res.source,
                    part_key=res.part_key,
                    title=res.title,
                    segments=res.segments,
                    placement=res.placement,
                    sources=res.sources,
                )
                hydrated_ev = _explainer_with_base_url(ready_ev, base_url, lesson_id=lesson_id)
                _DEMO_STATE.store_user_overlay_explainer(user.id, bundle.demo_name, hydrated_ev)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "demo.live_dive_overlay_store_error job=%s err=%s",
                    safe_log(job.id),
                    safe_log(type(exc).__name__),
                )

        job._task.add_done_callback(_capture_overlay)
    else:
        _DEMO_STATE.release_active_live_dive(job.id)

    logger.info(
        "demo.live_dive_started demo=%s lesson=%s job=%s source=%s user=%s",
        safe_log(bundle.demo_name),
        safe_log(lesson_id),
        safe_log(job.id),
        safe_log(source),
        safe_log(hash_user_id(user.id)),
    )
    return job.id


def is_demo_lesson_for_agent(lesson_id: str, settings: Settings | None = None) -> bool:
    """Return True when `lesson_id` is an active demo lesson whose live dive-ins must use per-user overlays."""
    cleaned = (lesson_id or "").strip()
    return _demo_name_for_lesson_id(cleaned) is not None and is_demo_lesson_enabled(cleaned, settings)


def start_live_demo_dive_in_for_agent(
    *,
    lesson_id: str,
    user: AuthUser,
    source: ExplainerSource,
    question: str | None,
    part: ScenePart | None,
    part_key: str | None,
    scene_idx: int,
    t: float,
    settings: Settings,
    base_url: str | None = None,
) -> str:
    """Entry point for the ADK `create_dive_in` tool on demo lessons (enforces per-user overlay + global cap)."""
    cleaned = (lesson_id or "").strip()
    demo_name = _demo_name_for_lesson_id(cleaned)
    if demo_name is None or not is_demo_lesson_enabled(cleaned, settings):
        raise ApiError("lesson_not_found", f"Demo lesson {cleaned!r} is not enabled.", 404)
    bundle = _require_bundle(demo_name)
    return _start_live_demo_dive_in(
        bundle=bundle,
        lesson_id=cleaned,
        user=user,
        source=source,
        question=question,
        part=part,
        part_key=part_key,
        scene_idx=scene_idx,
        t=t,
        base_url=base_url,
        settings=settings,
    )


# ── Asset & Quiz Helpers ────────────────────────────────────────────────────────────────────────────────────


def _serve_demo_asset_response(
    asset_path: str,
    *,
    preferred_demo: DemoName | None = None,
) -> Response:
    stripped = asset_path.strip().lstrip("/")
    if not stripped or "\\" in stripped or ".." in stripped:
        raise ApiError("invalid_asset_path", "Invalid demo asset path.", 400)

    explicit_demo: DemoName | None = preferred_demo
    clean_name = stripped
    if "/" in stripped:
        prefix, rest = stripped.split("/", 1)
        if prefix in DEMO_NAMES and "/" not in rest:
            explicit_demo = cast(DemoName, prefix)
            clean_name = rest
        else:
            raise ApiError("invalid_asset_path", "Invalid demo asset path.", 400)

    if not _SAFE_ASSET_NAME_RE.match(clean_name):
        raise ApiError("invalid_asset_path", "Invalid demo asset path.", 400)

    candidate_demos: tuple[DemoName, ...] = (
        (explicit_demo,)
        if explicit_demo is not None
        else ("heart", *(n for n in DEMO_NAMES if n != "heart"))
    )
    for name in candidate_demos:
        bundle = _DEMO_STATE.load_bundle(name)
        if bundle is not None and clean_name in bundle.asset_blobs:
            raw_bytes, mime = bundle.asset_blobs[clean_name]
            headers = {
                "Cache-Control": "public, max-age=3600",
                "X-Content-Type-Options": "nosniff",
            }
            if clean_name.lower().endswith(".svg"):
                headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'"
            return Response(content=raw_bytes, media_type=mime, headers=headers)

        demo_dir = resolve_named_demo_dir(name)
        assets_dir = (demo_dir / "assets").resolve()
        target = (assets_dir / clean_name).resolve()
        try:
            target.relative_to(assets_dir)
        except ValueError as exc:
            raise ApiError("invalid_asset_path", "Invalid demo asset path.", 400) from exc

        mime_disk = _ASSET_MIME_BY_EXT.get(target.suffix.lower())
        if mime_disk and target.is_file():
            raw_bytes = target.read_bytes()
            headers = {
                "Cache-Control": "public, max-age=3600",
                "X-Content-Type-Options": "nosniff",
            }
            if target.suffix.lower() == ".svg":
                raw_bytes = sanitize_svg(raw_bytes.decode("utf-8", errors="replace")).encode("utf-8")
                headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'"
            return Response(content=raw_bytes, media_type=mime_disk, headers=headers)

    raise ApiError("asset_not_found", f"Demo asset {clean_name!r} was not found.", 404)


async def _grade_cached_demo_quiz(
    *,
    bundle: DemoBundle,
    quiz_id: str,
    body: QuizAnswerRequest,
    user: AuthUser,
    settings: Settings,
) -> QuizAnswerResponse:
    entry = bundle.answers.quiz.get(quiz_id)
    if entry is None:
        raise ApiError("quiz_not_found", f"Demo checkpoint {quiz_id!r} was not found.", 404)

    cached_attempt = _DEMO_STATE.get_cached_attempt(user.id, quiz_id, body.attempt_id)
    if cached_attempt is not None:
        return cached_attempt

    cp = next((c for c in bundle.lesson.checkpoints if c.quiz_id == quiz_id), None)
    base_points = cp.points if cp is not None else max(1, entry.correct.points_delta)

    if is_prompt_injection_answer(body.answer):
        is_correct = False
    else:
        norm_ans = normalize_quiz_answer(body.answer)
        accepted_norms = {normalize_quiz_answer(a) for a in entry.accepted_answers if a.strip()}
        is_correct = bool(norm_ans) and norm_ans in accepted_norms

    delta, total_pts, streak = _DEMO_STATE.record_quiz_outcome(
        bundle.demo_name,
        user.id,
        quiz_id,
        correct=is_correct,
        base_points=base_points,
    )
    if not settings.FLAG_POINTS:
        delta = 0
        total_pts = 0

    template = entry.correct if is_correct else entry.wrong
    result = template.model_copy(
        update={
            "quiz_id": quiz_id,
            "correct": is_correct,
            "points_delta": delta,
            "total_points": total_pts,
            "streak": streak,
        }
    )
    _DEMO_STATE.store_cached_attempt(user.id, quiz_id, body.attempt_id, result)

    if delta > 0:
        await _broadcast_demo_leaderboard(bundle.demo_name, settings, viewer_user_id=user.id)

    return result


# ── Ask router hook (`ask.py` is autodiscovered alphabetically before `demo.py`) ─────────────────────────────

_ORIG_ASK_ENDPOINT = ask_router_module.ask_lesson_agent


async def _demo_aware_ask_lesson_agent(
    lesson_id: str,
    body: ask_router_module.AskRouteRequest,
    request: Request,
    response: Response,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
    gradium_svc: GradiumService = Depends(get_gradium_service),
    tavily_search: Any = Depends(ask_router_module.get_tavily_quick_search),
) -> AskResponse | ask_router_module.AskRouteResponse:
    """Serve prepared demo Q&A / dive-ins in < 5 ms, and run real live dive-in generation on new questions."""
    cleaned_id = lesson_id.strip()
    demo_name = _demo_name_for_lesson_id(cleaned_id)
    if demo_name is not None and is_demo_lesson_enabled(cleaned_id, settings):
        t0 = time.perf_counter()
        bundle = _require_bundle(demo_name)
        base_url = _resolve_public_base_url(request)
        seed_demo_lesson_in_store(
            bundle,
            base_url=base_url,
            lesson_id=cleaned_id,
            include_heart_alias=is_demo_cache_enabled(settings),
        )
        answers = _answers_with_base_url(bundle.answers, base_url)
        question = body.question.strip()
        q_norm = _bounded_words_text(question)

        # 0. Explicit badge voice navigation ("dive into D2" / "open D3")
        badge_cmd = _extract_badge_dive_target(question)
        if badge_cmd is not None:
            act_name, badge_lbl = badge_cmd
            target_pk: str | None = None
            req_badges = getattr(body, "badges", None) or []
            for b in req_badges:
                if str(getattr(b, "label", "")).upper() == badge_lbl:
                    target_pk = str(getattr(b, "part_key", "")) or None
                    break
            if target_pk is None and bundle.lesson.scenes:
                sc_idx = max(0, min(body.scene_idx, len(bundle.lesson.scenes) - 1))
                sc = bundle.lesson.scenes[sc_idx]
                idx_num = int(badge_lbl[1:]) - 1
                if 0 <= idx_num < len(sc.parts):
                    target_pk = sc.parts[idx_num].part_key
                else:
                    target_pk = sc.dive_into
            elapsed_ms = str(round((time.perf_counter() - t0) * 1000))
            response.headers["X-First-Text-Ms"] = elapsed_ms
            response.headers["X-Total-Ms"] = elapsed_ms
            return ask_router_module.AskRouteResponse(
                kind="navigate",
                text="Sure, let me show you around!" if act_name == "dive" else "Opening that part for you.",
                audio_url=None,
                part_key=target_pk,
                action=act_name,
                navigate=ask_router_module.NavigatePayload(
                    action=act_name,
                    target=target_pk,
                    label=badge_lbl,
                ),
                offer_explainer=False,
                sources=[],
            )

        # 1. Explicit playback navigation command when no part is selected
        if not body.part_key:
            nav_action = _match_nav_utterance(question)
            if nav_action is not None:
                dive_pk: str | None = None
                if nav_action == "dive" and bundle.lesson.scenes:
                    sc_idx = max(0, min(body.scene_idx, len(bundle.lesson.scenes) - 1))
                    dive_pk = bundle.lesson.scenes[sc_idx].dive_into
                elapsed_ms = str(round((time.perf_counter() - t0) * 1000))
                response.headers["X-First-Text-Ms"] = elapsed_ms
                response.headers["X-Total-Ms"] = elapsed_ms
                return AskResponse(
                    kind="navigate",
                    text=_NAV_REPLIES[nav_action],
                    audio_url=None,
                    part_key=dive_pk,
                    action=nav_action,
                    offer_explainer=False,
                    sources=[],
                )

        # 2. Deictic question without selected part -> prompt learner to select a part
        if not body.part_key and any(_contains_phrase(q_norm, p) for p in _DEICTIC_SELECT_PHRASES):
            elapsed_ms = str(round((time.perf_counter() - t0) * 1000))
            response.headers["X-First-Text-Ms"] = elapsed_ms
            response.headers["X-Total-Ms"] = elapsed_ms
            return answers.select_part_prompt.model_copy(deep=True)

        # 3. Prepared dive-in match -> instant cached `render_offer` + emit cached `explainer.ready`
        prep_exp = _match_prepared_explainer(bundle, part_key=None, question=question)
        if prep_exp is None and body.part_key:
            # Also match when the caller clicked a `render_offer` part key in `answers.ask` (e.g. `red-blood-cell`)
            pk_ans = answers.ask.get(body.part_key)
            if pk_ans is not None and pk_ans.kind == "render_offer":
                prep_exp = (
                    bundle.explainers_by_job.get(pk_ans.job_id or "")
                    or bundle.explainer
                )
        if prep_exp is not None:
            jid = prep_exp.job_id or DEMO_DEFAULT_EXPLAINER_JOB_ID
            _DEMO_STATE.record_explainer_job(
                demo_name=demo_name,
                lesson_id=cleaned_id,
                job_id=jid,
                user_id=user.id,
                source="question",
                is_live=False,
                part_key=prep_exp.part_key,
                prepared_event=prep_exp,
            )
            if is_supabase_configured(settings):
                hydrated_exp = _explainer_with_base_url(
                    prep_exp,
                    base_url,
                    lesson_id=cleaned_id,
                    job_id=jid,
                    source="question",
                )
                submit(
                    "demo_explainer_emit",
                    _emit_demo_event_safely(cleaned_id, hydrated_exp, settings=settings, delay_s=0.35),
                    job_id=f"{jid}-{int(time.time() * 1000)}",
                )
            elapsed_ms = str(round((time.perf_counter() - t0) * 1000))
            response.headers["X-First-Text-Ms"] = elapsed_ms
            response.headers["X-Total-Ms"] = elapsed_ms
            return answers.render_offer.model_copy(
                deep=True,
                update={
                    "job_id": jid,
                    "part_key": prep_exp.part_key,
                },
            )

        # 4. Direct part Q&A lookup from the bundle cache
        selected_part = _find_part_in_lesson(bundle.lesson, body.part_key)
        if body.part_key and _is_direct_part_question(question, selected_part):
            cached_ans = _build_cached_part_answer(bundle, body.part_key, answers, base_url)
            if cached_ans is not None:
                elapsed_ms = str(round((time.perf_counter() - t0) * 1000))
                response.headers["X-First-Text-Ms"] = elapsed_ms
                response.headers["X-Total-Ms"] = elapsed_ms
                return cached_ans

        if not body.part_key:
            for part in bundle.lesson.parts:
                if _is_direct_part_question(question, part):
                    cached_ans = _build_cached_part_answer(bundle, part.part_key, answers, base_url)
                    if cached_ans is not None:
                        elapsed_ms = str(round((time.perf_counter() - t0) * 1000))
                        response.headers["X-First-Text-Ms"] = elapsed_ms
                        response.headers["X-Total-Ms"] = elapsed_ms
                        return cached_ans

        # 5. Quick greeting / thanks -> friendly chit_chat without triggering a heavy render
        if q_norm in _CHIT_CHAT_EXACT:
            elapsed_ms = str(round((time.perf_counter() - t0) * 1000))
            response.headers["X-First-Text-Ms"] = elapsed_ms
            response.headers["X-Total-Ms"] = elapsed_ms
            return AskResponse(
                kind="chit_chat",
                text=f"Happy to explore {bundle.lesson.title} with you! Click any part to dive in, or ask a new question to generate a live dive-in.",
                audio_url=None,
                offer_explainer=False,
                sources=[],
            )

        # 6. LIVE DIVE-IN GENERATION for any new question inside a demo when live providers/mocks are active!
        if settings.FLAG_PART_EXPLAINER and _can_run_live_demo_dive(settings):
            live_job_id = _start_live_demo_dive_in(
                bundle=bundle,
                lesson_id=cleaned_id,
                user=user,
                source="question",
                question=question,
                part=selected_part,
                part_key=selected_part.part_key if selected_part else None,
                scene_idx=body.scene_idx,
                t=body.t,
                base_url=base_url,
                settings=settings,
            )
            elapsed_ms = str(round((time.perf_counter() - t0) * 1000))
            response.headers["X-First-Text-Ms"] = elapsed_ms
            response.headers["X-Total-Ms"] = elapsed_ms
            return AskResponse(
                kind="render_offer",
                text=RENDER_OFFER_TEXT,
                audio_url=answers.render_offer.audio_url,
                part_key=selected_part.part_key if selected_part else None,
                offer_explainer=False,
                job_id=live_job_id,
                eta_s=25,
                sources=[],
            )

        # 7. Offline fallback (e.g. unit tests with empty API keys) -> deterministic cached answer
        fallback_ans = _match_cached_ask(bundle, body, base_url)
        elapsed_ms = str(round((time.perf_counter() - t0) * 1000))
        response.headers["X-First-Text-Ms"] = elapsed_ms
        response.headers["X-Total-Ms"] = elapsed_ms
        return fallback_ans

    return await _ORIG_ASK_ENDPOINT(
        lesson_id=lesson_id,
        body=body,
        request=request,
        response=response,
        user=user,
        settings=settings,
        gradium_svc=gradium_svc,
        tavily_search=tavily_search,
    )


def _install_demo_ask_hook(target_routes: list[Any]) -> None:
    """Ensure `/lessons/{lesson_id}/ask` routes demo lessons through `_demo_aware_ask_lesson_agent`."""
    for idx, route in enumerate(target_routes):
        if (
            isinstance(route, APIRoute)
            and route.path in ("/lessons/{lesson_id}/ask", "/v1/lessons/{lesson_id}/ask")
            and "POST" in (route.methods or set())
            and route.endpoint is not _demo_aware_ask_lesson_agent
        ):
            target_routes[idx] = APIRoute(
                path=route.path,
                endpoint=_demo_aware_ask_lesson_agent,
                response_model=route.response_model,
                status_code=route.status_code,
                tags=list(route.tags) if route.tags else None,
                dependencies=list(route.dependencies) if route.dependencies else None,
                summary=route.summary,
                description=route.description,
                response_description=route.response_description,
                responses=dict(route.responses) if route.responses else None,
                deprecated=route.deprecated,
                methods=list(route.methods) if route.methods else ["POST"],
                operation_id=route.operation_id,
                response_model_include=route.response_model_include,
                response_model_exclude=route.response_model_exclude,
                response_model_by_alias=route.response_model_by_alias,
                response_model_exclude_unset=route.response_model_exclude_unset,
                response_model_exclude_defaults=route.response_model_exclude_defaults,
                response_model_exclude_none=route.response_model_exclude_none,
                include_in_schema=route.include_in_schema,
                response_class=route.response_class,
                name=route.name,
            )


@asynccontextmanager
async def _demo_router_lifespan(app: FastAPI) -> AsyncIterator[None]:
    _install_demo_ask_hook(app.router.routes)
    seed_demo_lessons_on_startup()
    yield


router = APIRouter(tags=["demo"], lifespan=_demo_router_lifespan)


# ── Shared Handlers for `heart`, `demo-heart`, `demo-volcano`, `demo-photosynthesis` ─────────────────────────


async def _serve_demo_or_delegate_lesson(
    lesson_id: str,
    request: Request,
    user: AuthUser,
    settings: Settings,
) -> Lesson:
    demo_name = _demo_name_for_lesson_id(lesson_id)
    if demo_name is not None and is_demo_lesson_enabled(lesson_id, settings):
        bundle = _require_bundle(demo_name)
        base_url = _resolve_public_base_url(request)
        hydrated = seed_demo_lesson_in_store(
            bundle,
            base_url=base_url,
            lesson_id=lesson_id,
            include_heart_alias=is_demo_cache_enabled(settings),
        )
        # Emit prepared dive-ins once shortly after opening so `Dive in` & `ChaptersStrip` are pre-loaded
        if (
            is_supabase_configured(settings)
            and bundle.prepared_explainers
            and _DEMO_STATE.should_emit_prepared_on_open(lesson_id)
        ):
            submit(
                "demo_prepared_explainers_open",
                _emit_prepared_explainers_on_open(
                    bundle,
                    lesson_id,
                    base_url=base_url,
                    settings=settings,
                ),
                job_id=f"job-prep-open-{lesson_id}-{int(time.time() * 1000)}",
            )
        overlays = _DEMO_STATE.get_user_overlay_explainers(user.id, demo_name)
        return _apply_user_overlay_to_lesson(hydrated, overlays, base_url)

    if _explicit_demo_cache_flag(settings) is False:
        evict_demo_lessons_from_store()
    return await lessons_router_module.get_lesson(
        lesson_id=lesson_id,
        user=user,
        settings=settings,
    )


def _raise_demo_read_only(lid: str, settings: Settings) -> Response:
    if not is_demo_lesson_enabled(lid, settings):
        raise ApiError("not_found", f"Lesson {lid!r} was not found.", 404)
    raise ApiError(
        "demo_lesson_read_only",
        f"Cached demo lesson {lid!r} is read-only and cannot be modified.",
        403,
    )


async def _serve_demo_segments(
    lesson_id: str,
    request: Request,
    user: AuthUser,
    settings: Settings,
) -> list[SegmentManifest]:
    demo_name = _demo_name_for_lesson_id(lesson_id)
    if demo_name is None or not is_demo_lesson_enabled(lesson_id, settings):
        if _explicit_demo_cache_flag(settings) is False:
            evict_demo_lessons_from_store()
        raise ApiError("not_found", f"Lesson {lesson_id!r} was not found.", 404)
    bundle = _require_bundle(demo_name)
    base_url = _resolve_public_base_url(request)
    hydrated = seed_demo_lesson_in_store(
        bundle,
        base_url=base_url,
        lesson_id=lesson_id,
        include_heart_alias=is_demo_cache_enabled(settings),
    )
    overlays = _DEMO_STATE.get_user_overlay_explainers(user.id, demo_name)
    return _apply_user_overlay_to_lesson(hydrated, overlays, base_url).segments


async def _serve_demo_or_delegate_lesson_asset(
    lesson_id: str,
    asset_path: str,
    request: Request,
    credentials: HTTPAuthorizationCredentials | None,
    settings: Settings,
) -> Response:
    demo_name = _demo_name_for_lesson_id(lesson_id)
    if demo_name is not None and is_demo_lesson_enabled(lesson_id, settings):
        if credentials is not None:
            await current_user(request, credentials, settings)
        return _serve_demo_asset_response(asset_path, preferred_demo=demo_name)

    if _explicit_demo_cache_flag(settings) is False:
        evict_demo_lessons_from_store()
    user = await current_user(request, credentials, settings)
    return await lessons_router_module.get_lesson_asset(
        lesson_id=lesson_id,
        asset_path=asset_path,
        user=user,
        settings=settings,
    )


async def _create_demo_or_delegate_part_explainer(
    lesson_id: str,
    part_key: str,
    request: Request,
    body: ExplainerCreateRequest | None,
    scene_idx: int | None,
    t: float | None,
    user: AuthUser,
    settings: Settings,
) -> ExplainerCreateResponse:
    demo_name = _demo_name_for_lesson_id(lesson_id)
    if demo_name is None or not is_demo_lesson_enabled(lesson_id, settings):
        if _explicit_demo_cache_flag(settings) is False:
            evict_demo_lessons_from_store()
        return await explainer_router_module.create_part_explainer(
            lesson_id=lesson_id,
            part_key=part_key,
            body=body,
            scene_idx=scene_idx,
            t=t,
            user=user,
            settings=settings,
        )

    if not settings.FLAG_PART_EXPLAINER:
        raise ApiError(
            "feature_disabled",
            "On-demand part explainers are currently disabled.",
            403,
        )

    bundle = _require_bundle(demo_name)
    decoded_key = explainer_router_module._normalize_part_key(part_key)
    base_url = _resolve_public_base_url(request)
    hydrated_lesson = seed_demo_lesson_in_store(
        bundle,
        base_url=base_url,
        lesson_id=lesson_id,
        include_heart_alias=is_demo_cache_enabled(settings),
    )
    matched_part = match_lesson_part(hydrated_lesson, decoded_key)
    if matched_part is not None:
        canonical_pk = matched_part.part_key
    elif normalize_quiz_answer(decoded_key) in {
        normalize_quiz_answer(k) for k in bundle.answers.ask
    }:
        canonical_pk = decoded_key
    else:
        raise ApiError(
            "part_not_found",
            f"Part {decoded_key!r} was not found in lesson {lesson_id!r}.",
            404,
        )

    custom_q = body.question.strip() if (body and body.question and body.question.strip()) else None
    is_default_dive_prompt = bool(
        not custom_q or _bounded_words_text(custom_q).startswith("dive deeper into ")
    )

    prepared_exp = (
        _match_prepared_explainer(bundle, part_key=canonical_pk)
        if is_default_dive_prompt
        else _match_prepared_explainer(bundle, part_key=None, question=custom_q)
    )

    # 1. Prepared dive-in -> instant from bundle cache
    if prepared_exp is not None:
        job_id = prepared_exp.job_id or DEMO_DEFAULT_EXPLAINER_JOB_ID
        _DEMO_STATE.record_explainer_job(
            demo_name=demo_name,
            lesson_id=lesson_id,
            job_id=job_id,
            user_id=user.id,
            source="part",
            is_live=False,
            part_key=canonical_pk,
            prepared_event=prepared_exp,
        )
        if is_supabase_configured(settings):
            hydrated_exp = _explainer_with_base_url(
                prepared_exp,
                base_url,
                lesson_id=lesson_id,
                job_id=job_id,
                source="part",
                part_key=canonical_pk,
            )
            submit(
                "demo_part_explainer_emit",
                _emit_demo_event_safely(lesson_id, hydrated_exp, settings=settings, delay_s=0.3),
                job_id=f"{job_id}-{int(time.time() * 1000)}",
            )
        return ExplainerCreateResponse(
            job_id=job_id,
            lesson_id=lesson_id,
            part_key=canonical_pk,
            status="queued",
        )

    # 2. Unprepared part or custom question -> run live `build_explainer` in user's isolated overlay
    if _can_run_live_demo_dive(settings):
        eff_scene = scene_idx if scene_idx is not None else (matched_part.scene_idx if matched_part else 0)
        eff_t = t if t is not None else 0.0
        live_job_id = _start_live_demo_dive_in(
            bundle=bundle,
            lesson_id=lesson_id,
            user=user,
            source="part",
            question=custom_q,
            part=matched_part,
            part_key=canonical_pk,
            scene_idx=eff_scene,
            t=eff_t,
            base_url=base_url,
            settings=settings,
        )
        return ExplainerCreateResponse(
            job_id=live_job_id,
            lesson_id=lesson_id,
            part_key=canonical_pk,
            status="queued",
        )

    # 3. Offline fallback when upstream keys are empty (e.g. unit tests)
    if bundle.explainer is None:
        raise ApiError("demo_explainer_missing", "Cached bonus explainer is not available.", 404)

    fallback_jid = bundle.explainer.job_id or DEMO_DEFAULT_EXPLAINER_JOB_ID
    _DEMO_STATE.record_explainer_job(
        demo_name=demo_name,
        lesson_id=lesson_id,
        job_id=fallback_jid,
        user_id=user.id,
        source="part",
        is_live=False,
        part_key=canonical_pk,
        prepared_event=bundle.explainer,
    )
    if is_supabase_configured(settings):
        hydrated_fb = _explainer_with_base_url(
            bundle.explainer,
            base_url,
            lesson_id=lesson_id,
            job_id=fallback_jid,
            source="part",
            part_key=canonical_pk,
        )
        submit(
            "demo_part_explainer_emit",
            _emit_demo_event_safely(lesson_id, hydrated_fb, settings=settings, delay_s=0.35),
            job_id=f"{fallback_jid}-{int(time.time() * 1000)}",
        )
    return ExplainerCreateResponse(
        job_id=fallback_jid,
        lesson_id=lesson_id,
        part_key=canonical_pk,
        status="queued",
    )


async def _create_demo_or_delegate_area_explainer(
    lesson_id: str,
    request: Request,
    body: AreaExplainerCreateRequest,
    scene_idx: int | None,
    t: float | None,
    user: AuthUser,
    settings: Settings,
) -> ExplainerCreateResponse:
    demo_name = _demo_name_for_lesson_id(lesson_id)
    if demo_name is None or not is_demo_lesson_enabled(lesson_id, settings):
        if _explicit_demo_cache_flag(settings) is False:
            evict_demo_lessons_from_store()
        return await explainer_router_module.create_area_explainer(
            lesson_id=lesson_id,
            body=body,
            scene_idx=scene_idx,
            t=t,
            user=user,
            settings=settings,
        )

    if not settings.FLAG_PART_EXPLAINER:
        raise ApiError(
            "feature_disabled",
            "On-demand part explainers are currently disabled.",
            403,
        )

    bundle = _require_bundle(demo_name)
    base_url = _resolve_public_base_url(request)
    hydrated_lesson = seed_demo_lesson_in_store(
        bundle,
        base_url=base_url,
        lesson_id=lesson_id,
        include_heart_alias=is_demo_cache_enabled(settings),
    )

    raw_sid = body.area.scene_id
    scene_exists = any(
        (isinstance(raw_sid, int) and sc.idx == raw_sid)
        or (isinstance(raw_sid, str) and (str(sc.idx) == raw_sid or f"scene-{sc.idx}" == raw_sid))
        for sc in hydrated_lesson.scenes
    )
    if not scene_exists:
        raise ApiError(
            "scene_not_found",
            f"Scene {raw_sid!r} was not found in lesson {lesson_id!r}.",
            404,
        )

    if _can_run_live_demo_dive(settings):
        user_q = body.question.strip() if (body.question and body.question.strip()) else None
        area_res = await resolve_scene_and_area_subject(
            lesson_id,
            hydrated_lesson,
            scene_id=body.area.scene_id,
            bbox=body.area.bbox,
            question=user_q,
            settings=settings,
        )
        if area_res is not None:
            eff_scene_idx = (
                body.scene_idx
                if body.scene_idx is not None
                else (scene_idx if scene_idx is not None else area_res.scene.idx)
            )
            eff_t = body.t if body.t is not None else (t if t is not None else 0.0)
            live_jid = _start_live_demo_dive_in(
                bundle=bundle,
                lesson_id=lesson_id,
                user=user,
                source="part",
                question=area_res.subject_question,
                part=area_res.primary_part,
                part_key=area_res.primary_part_key,
                scene_idx=eff_scene_idx,
                t=eff_t,
                base_url=base_url,
                settings=settings,
                area={"scene_id": body.area.scene_id, "bbox": list(body.area.bbox)},
                selected_parts=area_res.matched_parts,
                area_metadata={
                    "scene_idx": area_res.scene.idx,
                    "scene_title": area_res.scene.title,
                    "bbox": list(area_res.bbox),
                    "region": area_res.region_description,
                    "matched_parts": [p.part_key for p in area_res.matched_parts],
                },
            )
            return ExplainerCreateResponse(
                job_id=live_jid,
                lesson_id=lesson_id,
                part_key=area_res.primary_part_key,
                status="queued",
            )

    if bundle.explainer is None:
        raise ApiError("demo_explainer_missing", "Cached bonus explainer is not available.", 404)

    job_id = bundle.explainer.job_id or DEMO_DEFAULT_EXPLAINER_JOB_ID
    _DEMO_STATE.record_explainer_job(
        demo_name=demo_name,
        lesson_id=lesson_id,
        job_id=job_id,
        user_id=user.id,
        source="part",
        is_live=False,
        part_key=None,
        prepared_event=bundle.explainer,
    )
    if is_supabase_configured(settings):
        hydrated_exp = _explainer_with_base_url(
            bundle.explainer,
            base_url,
            lesson_id=lesson_id,
            job_id=job_id,
            source="part",
        )
        submit(
            "demo_area_explainer_emit",
            _emit_demo_event_safely(lesson_id, hydrated_exp, settings=settings, delay_s=0.35),
            job_id=f"{job_id}-{int(time.time() * 1000)}",
        )
    return ExplainerCreateResponse(
        job_id=job_id,
        lesson_id=lesson_id,
        part_key=None,
        status="queued",
    )


async def _get_demo_or_delegate_explainer_status(
    lesson_id: str,
    job_id: str,
    request: Request,
    user: AuthUser,
    settings: Settings,
) -> ExplainerStatusResponse:
    demo_name = _demo_name_for_lesson_id(lesson_id)
    if demo_name is None or not is_demo_lesson_enabled(lesson_id, settings):
        if _explicit_demo_cache_flag(settings) is False:
            evict_demo_lessons_from_store()
        return await explainer_router_module.get_explainer_status(
            lesson_id=lesson_id,
            job_id=job_id,
            user=user,
            settings=settings,
        )

    jid = explainer_router_module._validate_job_id(job_id)
    bundle = _require_bundle(demo_name)
    base_url = _resolve_public_base_url(request)

    rec = _DEMO_STATE.get_explainer_job(lesson_id, jid)
    if rec is not None and rec.is_live:
        # Enforce per-user isolation on live-generated demo dive-ins
        if not user.is_dev and rec.user_id != user.id:
            raise ApiError(
                "explainer_not_found",
                f"Explainer job {jid!r} was not found for lesson {lesson_id!r}.",
                404,
            )
        overlay_ev = _DEMO_STATE.get_user_overlay_job(user.id, demo_name, jid)
        if overlay_ev is not None:
            hydrated_live = _explainer_with_base_url(overlay_ev, base_url, lesson_id=lesson_id, job_id=jid)
            return ExplainerStatusResponse(
                job_id=jid,
                lesson_id=lesson_id,
                status="ready",
                stage="ready",
                pct=100,
                source=hydrated_live.source,
                part_key=hydrated_live.part_key,
                title=hydrated_live.title,
                placement=hydrated_live.placement,
                segments=hydrated_live.segments,
                sources=hydrated_live.sources,
                timings={"live_overlay": True},
            )
        snapshot = await get_explainer_job_snapshot(rec.lesson_id, jid, settings=settings)
        if snapshot is None:
            raise ApiError(
                "explainer_not_found",
                f"Explainer job {jid!r} was not found for lesson {lesson_id!r}.",
                404,
            )
        snap_copy = dict(snapshot)
        snap_copy["lesson_id"] = lesson_id
        if snap_copy.get("segments") and base_url:
            snap_copy["segments"] = [
                SegmentManifest.model_validate(seg).model_copy(
                    update={
                        "svg": _resolve_asset_url(seg.svg if isinstance(seg, SegmentManifest) else seg.get("svg"), base_url)
                        or (seg.svg if isinstance(seg, SegmentManifest) else seg.get("svg")),
                        "audio": _resolve_asset_url(
                            seg.audio if isinstance(seg, SegmentManifest) else seg.get("audio"), base_url
                        ),
                        "animation": _resolve_animation_field(
                            seg.animation if isinstance(seg, SegmentManifest) else seg.get("animation"), base_url
                        ),
                    }
                )
                for seg in snap_copy["segments"]
            ]
        return ExplainerStatusResponse.model_validate(snap_copy)

    target_exp = (
        (rec.prepared_event if rec is not None else None)
        or bundle.explainers_by_job.get(jid)
        or (
            bundle.explainer
            if bundle.explainer is not None
            and jid == (bundle.explainer.job_id or DEMO_DEFAULT_EXPLAINER_JOB_ID)
            else None
        )
    )
    if target_exp is None:
        raise ApiError(
            "explainer_not_found",
            f"Explainer job {jid!r} was not found for lesson {lesson_id!r}.",
            404,
        )

    hydrated_exp = _explainer_with_base_url(
        target_exp,
        base_url,
        lesson_id=lesson_id,
        job_id=jid,
        source=rec.source if rec is not None else target_exp.source,
        part_key=(rec.part_key if (rec is not None and rec.part_key is not None) else target_exp.part_key),
    )
    return ExplainerStatusResponse(
        job_id=jid,
        lesson_id=lesson_id,
        status="ready",
        stage="done",
        pct=100,
        source=hydrated_exp.source,
        part_key=hydrated_exp.part_key,
        title=hydrated_exp.title,
        placement=hydrated_exp.placement,
        segments=hydrated_exp.segments,
        sources=hydrated_exp.sources,
        duration_ms=5,
        timings={"cached": True},
    )


async def _serve_demo_or_live_explainer_asset(
    lesson_id: str,
    job_id: str,
    asset_name: str,
    settings: Settings,
) -> Response:
    demo_name = _demo_name_for_lesson_id(lesson_id)
    if demo_name is not None and is_demo_lesson_enabled(lesson_id, settings):
        jid = explainer_router_module._validate_job_id(job_id)
        rec = _DEMO_STATE.get_explainer_job(lesson_id, jid)
        if rec is None or not rec.is_live:
            try:
                return _serve_demo_asset_response(asset_name, preferred_demo=demo_name)
            except ApiError as exc:
                if exc.status != 404:
                    raise
    return await explainer_router_module.get_explainer_local_asset(
        lesson_id=lesson_id,
        job_id=job_id,
        asset_name=asset_name,
        settings=settings,
    )


async def _share_demo_or_delegate(
    lesson_id: str,
    request: Request,
    body: ShareRequest | None,
    user: AuthUser,
    settings: Settings,
) -> ShareResponse:
    demo_name = _demo_name_for_lesson_id(lesson_id)
    if demo_name is None or not is_demo_lesson_enabled(lesson_id, settings):
        if _explicit_demo_cache_flag(settings) is False:
            evict_demo_lessons_from_store()
        return await share_router_module.share_lesson(
            lesson_id=lesson_id,
            request=request,
            body=body,
            user=user,
            settings=settings,
        )

    if not settings.FLAG_SHARE:
        raise ApiError("share_disabled", "Lesson sharing is disabled.", 403)

    bundle = _require_bundle(demo_name)
    base_url = _resolve_public_base_url(request)
    seed_demo_lesson_in_store(
        bundle,
        base_url=base_url,
        lesson_id=lesson_id,
        include_heart_alias=is_demo_cache_enabled(settings),
    )
    slug = bundle.lesson.share_slug or DEMO_SHARE_SLUG_BY_NAME[demo_name]
    return ShareResponse(
        url=resolve_share_url(slug, request, settings),
        slug=slug,
        visibility="public",
    )


async def _leaderboard_demo_or_delegate(
    lesson_id: str,
    user: AuthUser,
    settings: Settings,
) -> LeaderboardResponse:
    demo_name = _demo_name_for_lesson_id(lesson_id)
    if demo_name is None or not is_demo_lesson_enabled(lesson_id, settings):
        if _explicit_demo_cache_flag(settings) is False:
            evict_demo_lessons_from_store()
        return await share_router_module.get_lesson_leaderboard(
            lesson_id=lesson_id,
            user=user,
            settings=settings,
        )

    if not settings.FLAG_LEADERBOARD:
        raise ApiError("leaderboard_disabled", "Leaderboard feature is disabled.", 403)

    _require_bundle(demo_name)
    return _DEMO_STATE.get_leaderboard(demo_name, lesson_id, viewer_user_id=user.id)


async def _resolve_demo_play_slug_target(
    slug: str,
    settings: Settings,
) -> tuple[DemoName, str] | None:
    """Resolve `(demo_name, target_lesson_id)` for `/play/{slug}/*` respecting `FLAG_DEMO_CACHE`."""
    cleaned_slug = slug.strip()
    target_lesson_id = DEMO_SLUG_TO_LESSON_ID.get(cleaned_slug)
    demo_name = _demo_name_for_lesson_id(target_lesson_id) if target_lesson_id else None
    if demo_name is None or target_lesson_id is None:
        return None

    explicit_flag = _explicit_demo_cache_flag(settings)
    if explicit_flag is False:
        return None
    if explicit_flag is True:
        return demo_name, target_lesson_id
    if demo_name != "heart" or cleaned_slug == "demo-heart":
        return demo_name, target_lesson_id

    # `FLAG_DEMO_CACHE` is unset and `slug` is `heart-demo` (returned by `POST /v1/lessons/demo-heart/share`):
    # yield to Supabase only if a real DB lesson already owns `share_slug = 'heart-demo'`, else serve `demo-heart`.
    from app.routers._access import has_supabase_or_override

    if has_supabase_or_override(settings):
        try:
            db_row = await play_router_module.lessons.get_by_slug(cleaned_slug, include_private=True)
            if db_row is not None:
                return None
        except Exception:  # noqa: BLE001
            pass
    return "heart", "demo-heart"


async def _join_demo_slug_or_delegate(
    slug: str,
    request: Request,
    body: PlayJoinRequest,
    user: AuthUser,
    settings: Settings,
) -> PlayJoinResponse:
    resolved = await _resolve_demo_play_slug_target(slug, settings)
    if resolved is None:
        if _explicit_demo_cache_flag(settings) is False:
            evict_demo_lessons_from_store()
        return await play_router_module.join_shared_lesson(
            slug=slug,
            body=body,
            user=user,
            settings=settings,
        )
    demo_name, target_lesson_id = resolved

    if not settings.FLAG_SHARE:
        raise ApiError("share_disabled", "Shared lessons are disabled.", 403)

    clean_name = validate_player_display_name(body.display_name)
    bundle = _require_bundle(demo_name)
    base_url = _resolve_public_base_url(request)
    seed_demo_lesson_in_store(
        bundle,
        base_url=base_url,
        lesson_id=target_lesson_id,
        include_heart_alias=is_demo_cache_enabled(settings),
    )

    player = _DEMO_STATE.join_player(
        demo_name,
        user.id,
        clean_name,
        max_players=_resolve_max_players(),
    )
    await _broadcast_demo_leaderboard(demo_name, settings, viewer_user_id=user.id)
    return PlayJoinResponse(lesson_id=target_lesson_id, player=player)


async def _shared_leaderboard_demo_or_delegate(
    slug: str,
    user: AuthUser,
    settings: Settings,
) -> LeaderboardResponse:
    resolved = await _resolve_demo_play_slug_target(slug, settings)
    if resolved is None:
        if _explicit_demo_cache_flag(settings) is False:
            evict_demo_lessons_from_store()
        return await play_router_module.get_shared_leaderboard(
            slug=slug,
            user=user,
            settings=settings,
        )
    demo_name, target_lesson_id = resolved

    if not settings.FLAG_LEADERBOARD:
        raise ApiError("leaderboard_disabled", "Leaderboard feature is disabled.", 403)

    _require_bundle(demo_name)
    return _DEMO_STATE.get_leaderboard(demo_name, target_lesson_id, viewer_user_id=user.id)


# ── Registered Lesson, Asset, Explainer, Share, Play & Quiz Routes ──────────────────────────────────────────


def _register_demo_lesson_routes(lesson_id: str) -> None:
    """Register read, write-guard, segments, assets, explainer, share, and leaderboard routes for `lesson_id`."""
    safe_suffix = lesson_id.replace("-", "_")

    @router.get(
        f"/lessons/{lesson_id}",
        response_model=Lesson,
        include_in_schema=False,
        name=f"get_{safe_suffix}_lesson",
        dependencies=[
            Depends(rate_limit("lessons_read", per_minute=LESSONS_READ_RPM, burst=LESSONS_READ_BURST))
        ],
    )
    async def _get_lesson(
        request: Request,
        user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> Lesson:
        return await _serve_demo_or_delegate_lesson(lesson_id, request, user, settings)

    @router.api_route(
        f"/lessons/{lesson_id}",
        methods=["POST", "PUT", "PATCH", "DELETE"],
        include_in_schema=False,
        name=f"reject_{safe_suffix}_mutation",
        dependencies=[Depends(rate_limit("demo_lesson_write_guard", per_minute=30, burst=10))],
    )
    async def _reject_mutation(
        _user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> Response:
        return _raise_demo_read_only(lesson_id, settings)

    @router.get(
        f"/lessons/{lesson_id}/segments",
        response_model=list[SegmentManifest],
        include_in_schema=False,
        name=f"get_{safe_suffix}_segments",
        dependencies=[
            Depends(rate_limit("lessons_read", per_minute=LESSONS_READ_RPM, burst=LESSONS_READ_BURST))
        ],
    )
    async def _get_segments(
        request: Request,
        user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> list[SegmentManifest]:
        return await _serve_demo_segments(lesson_id, request, user, settings)

    @router.get(
        f"/lessons/{lesson_id}/assets/{{asset_path:path}}",
        include_in_schema=False,
        name=f"get_{safe_suffix}_asset",
    )
    async def _get_asset(
        asset_path: str,
        request: Request,
        credentials: HTTPAuthorizationCredentials | None = Depends(_optional_bearer),
        settings: Settings = Depends(get_settings),
    ) -> Response:
        return await _serve_demo_or_delegate_lesson_asset(
            lesson_id, asset_path, request, credentials, settings
        )

    @router.post(
        f"/lessons/{lesson_id}/parts/{{part_key}}/explainer",
        status_code=202,
        response_model=ExplainerCreateResponse,
        include_in_schema=False,
        name=f"create_{safe_suffix}_part_explainer",
        dependencies=[Depends(rate_limit("explainer_create", per_minute=12))],
    )
    async def _create_part_explainer(
        part_key: str,
        request: Request,
        body: ExplainerCreateRequest | None = Body(default=None),
        scene_idx: int | None = Query(default=None, ge=0),
        t: float | None = Query(default=None, ge=0.0),
        user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> ExplainerCreateResponse:
        return await _create_demo_or_delegate_part_explainer(
            lesson_id, part_key, request, body, scene_idx, t, user, settings
        )

    @router.post(
        f"/lessons/{lesson_id}/explainer",
        status_code=202,
        response_model=ExplainerCreateResponse,
        include_in_schema=False,
        name=f"create_{safe_suffix}_area_explainer",
        dependencies=[Depends(rate_limit("explainer_create", per_minute=12))],
    )
    async def _create_area_explainer(
        request: Request,
        body: AreaExplainerCreateRequest,
        scene_idx: int | None = Query(default=None, ge=0),
        t: float | None = Query(default=None, ge=0.0),
        user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> ExplainerCreateResponse:
        return await _create_demo_or_delegate_area_explainer(
            lesson_id, request, body, scene_idx, t, user, settings
        )

    @router.get(
        f"/lessons/{lesson_id}/explainers/{{job_id}}",
        response_model=ExplainerStatusResponse,
        include_in_schema=False,
        name=f"get_{safe_suffix}_explainer_status",
        dependencies=[Depends(rate_limit("explainer_read", per_minute=120, burst=40))],
    )
    async def _get_explainer_status(
        job_id: str,
        request: Request,
        user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> ExplainerStatusResponse:
        return await _get_demo_or_delegate_explainer_status(
            lesson_id, job_id, request, user, settings
        )

    @router.get(
        f"/lessons/{lesson_id}/explainers/{{job_id}}/assets/{{asset_name}}",
        include_in_schema=False,
        name=f"get_{safe_suffix}_explainer_asset",
    )
    async def _get_explainer_asset(
        job_id: str,
        asset_name: str,
        settings: Settings = Depends(get_settings),
    ) -> Response:
        return await _serve_demo_or_live_explainer_asset(
            lesson_id, job_id, asset_name, settings
        )

    @router.post(
        f"/lessons/{lesson_id}/share",
        response_model=ShareResponse,
        include_in_schema=False,
        name=f"share_{safe_suffix}_lesson",
        dependencies=[Depends(rate_limit("lesson_share", per_minute=SHARE_RPM, burst=SHARE_BURST))],
    )
    async def _share_lesson(
        request: Request,
        body: ShareRequest | None = Body(default=None),
        user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> ShareResponse:
        return await _share_demo_or_delegate(lesson_id, request, body, user, settings)

    @router.get(
        f"/lessons/{lesson_id}/leaderboard",
        response_model=LeaderboardResponse,
        include_in_schema=False,
        name=f"get_{safe_suffix}_leaderboard",
        dependencies=[
            Depends(rate_limit("lesson_leaderboard", per_minute=LEADERBOARD_RPM, burst=LEADERBOARD_BURST))
        ],
    )
    async def _get_leaderboard(
        user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> LeaderboardResponse:
        return await _leaderboard_demo_or_delegate(lesson_id, user, settings)


for _lid in DEMO_LESSON_IDS:
    _register_demo_lesson_routes(_lid)


def _register_demo_play_slug_routes(slug: str) -> None:
    safe_suffix = slug.replace("-", "_")

    @router.post(
        f"/play/{slug}/join",
        response_model=PlayJoinResponse,
        include_in_schema=False,
        name=f"join_{safe_suffix}_slug",
        dependencies=[Depends(rate_limit("play_join", per_minute=PLAY_JOIN_RPM, burst=PLAY_JOIN_BURST))],
    )
    async def _join_slug(
        request: Request,
        body: PlayJoinRequest,
        user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> PlayJoinResponse:
        return await _join_demo_slug_or_delegate(slug, request, body, user, settings)

    @router.get(
        f"/play/{slug}/leaderboard",
        response_model=LeaderboardResponse,
        include_in_schema=False,
        name=f"get_{safe_suffix}_slug_leaderboard",
        dependencies=[
            Depends(
                rate_limit(
                    "play_leaderboard",
                    per_minute=PLAY_LEADERBOARD_RPM,
                    burst=PLAY_LEADERBOARD_BURST,
                )
            )
        ],
    )
    async def _slug_leaderboard(
        user: AuthUser = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> LeaderboardResponse:
        return await _shared_leaderboard_demo_or_delegate(slug, user, settings)


for _slug in sorted(DEMO_SHARE_SLUGS):
    _register_demo_play_slug_routes(_slug)


async def _submit_demo_or_delegate_quiz_answer(
    *,
    path_quiz_id: str | None,
    body: QuizAnswerRequest,
    user: AuthUser,
    settings: Settings,
) -> QuizAnswerResponse:
    if path_quiz_id and body.quiz_id and path_quiz_id.strip() != body.quiz_id.strip():
        raise ApiError("quiz_id_mismatch", "Path quiz_id and body quiz_id must match.", 400)

    target_quiz_id = (path_quiz_id or body.quiz_id or "").strip()
    if target_quiz_id and _explicit_demo_cache_flag(settings) is not False:
        bundle = _DEMO_STATE.find_bundle_for_quiz(target_quiz_id)
        if bundle is not None and (
            is_demo_cache_enabled(settings) or bundle.demo_name != "heart"
        ):
            if not settings.FLAG_QUIZ:
                raise ApiError("quiz_disabled", "Quiz checkpoints are disabled.", 403)
            return await _grade_cached_demo_quiz(
                bundle=bundle,
                quiz_id=target_quiz_id,
                body=body,
                user=user,
                settings=settings,
            )

    return await quiz_router_module._submit_answer_impl(
        path_quiz_id=path_quiz_id,
        body=body,
        user=user,
        settings=settings,
    )


@router.post(
    "/quiz/answer",
    response_model=QuizAnswerResponse,
    include_in_schema=False,
    dependencies=[
        Depends(rate_limit("quiz_answer", per_minute=QUIZ_ANSWER_RPM, burst=QUIZ_ANSWER_BURST))
    ],
)
async def submit_demo_aware_quiz_answer_body(
    body: QuizAnswerRequest,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> QuizAnswerResponse:
    return await _submit_demo_or_delegate_quiz_answer(
        path_quiz_id=None,
        body=body,
        user=user,
        settings=settings,
    )


@router.post(
    "/quiz/{quiz_id}/answer",
    response_model=QuizAnswerResponse,
    include_in_schema=False,
    dependencies=[
        Depends(rate_limit("quiz_answer", per_minute=QUIZ_ANSWER_RPM, burst=QUIZ_ANSWER_BURST))
    ],
)
async def submit_demo_aware_quiz_answer_path(
    quiz_id: str,
    body: QuizAnswerRequest,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> QuizAnswerResponse:
    return await _submit_demo_or_delegate_quiz_answer(
        path_quiz_id=quiz_id,
        body=body,
        user=user,
        settings=settings,
    )


# ── Explicit `/v1/demo/*` Endpoints (all write endpoints enforce `current_user` + `rate_limit`) ─────────────


@router.get("/demo/status", response_model=DemoStatusResponse)
async def get_demo_status(
    settings: Settings = Depends(get_settings),
) -> DemoStatusResponse:
    """Report status of `FLAG_DEMO_CACHE`, all three demo bundles, and fallback recording."""
    enabled = is_demo_cache_enabled(settings)
    demo_root = resolve_demo_dir()
    rec_info = _find_recording_file(demo_root)
    loaded = _DEMO_STATE.load_all_bundles()
    heart_bundle = loaded.get("heart")

    summaries: list[DemoBundleSummary] = []
    total_demos_bytes = 0
    for name in DEMO_NAMES:
        b = loaded.get(name)
        if b is None:
            continue
        total_demos_bytes += b.bundle_bytes
        dur_ms = sum(seg.duration_ms for seg in b.lesson.segments)
        summaries.append(
            DemoBundleSummary(
                demo=name,
                lesson_id=DEMO_CANONICAL_LESSON_ID[name],
                share_slug=b.lesson.share_slug or DEMO_SHARE_SLUG_BY_NAME[name],
                title=b.lesson.title,
                duration_ms=dur_ms,
                scenes_count=len(b.lesson.scenes),
                segments_count=len(b.lesson.segments),
                prepared_dives_count=len(b.prepared_explainers),
                checkpoints_count=len(b.lesson.checkpoints),
                bundle_bytes=b.bundle_bytes,
            )
        )

    if heart_bundle is None:
        return DemoStatusResponse(
            enabled=enabled,
            ready=False,
            has_recording=rec_info is not None,
            recording_bytes=rec_info[0].stat().st_size if rec_info is not None else 0,
            total_demos_bytes=total_demos_bytes,
            demos=summaries,
        )

    return DemoStatusResponse(
        enabled=enabled,
        ready=True,
        lesson_id=DEMO_CANONICAL_LESSON_ID["heart"],
        lesson_ids=list(DEMO_LESSON_IDS),
        share_slug=heart_bundle.lesson.share_slug or DEMO_DEFAULT_SHARE_SLUG,
        title=heart_bundle.lesson.title,
        scenes_count=len(heart_bundle.lesson.scenes),
        segments_count=len(heart_bundle.lesson.segments),
        checkpoints_count=len(heart_bundle.lesson.checkpoints),
        prepared_dives_count=len(heart_bundle.prepared_explainers),
        has_explainer=heart_bundle.explainer is not None,
        has_recording=rec_info is not None,
        recording_bytes=rec_info[0].stat().st_size if rec_info is not None else 0,
        generated_at=str(heart_bundle.metadata.get("generated_at"))
        if heart_bundle.metadata.get("generated_at")
        else None,
        bundle_bytes=heart_bundle.bundle_bytes,
        total_demos_bytes=total_demos_bytes,
        demos=summaries,
    )


async def _start_cached_demo_impl(
    request: Request,
    body: DemoStartRequest | None,
    settings: Settings,
) -> LessonCreateResponse:
    demo_explicit = body is not None and "demo" in body.model_fields_set
    if not is_demo_start_enabled(demo_explicit, settings):
        _require_demo_cache(settings)

    req = body or DemoStartRequest()
    demo_name = req.demo
    bundle = _require_bundle(demo_name)
    if req.reset_leaderboard:
        _DEMO_STATE.reset_leaderboard(demo_name)

    base_url = _resolve_public_base_url(request)
    target_id = DEMO_CANONICAL_LESSON_ID[demo_name]
    hydrated = seed_demo_lesson_in_store(
        bundle,
        base_url=base_url,
        lesson_id=target_id,
        include_heart_alias=is_demo_cache_enabled(settings),
    )

    if req.replay_realtime and is_supabase_configured(settings):
        submit(
            "demo_realtime_replay",
            _replay_demo_events_to_realtime(
                bundle,
                base_url=base_url,
                speed_multiplier=req.speed_multiplier,
                settings=settings,
            ),
            job_id=f"{DEMO_JOB_ID_BY_NAME[demo_name]}-{int(time.time())}",
        )

    return LessonCreateResponse(
        lesson_id=hydrated.id,
        job_id=DEMO_JOB_ID_BY_NAME[demo_name],
        status="ready",
    )


@router.post(
    "/demo/start",
    status_code=202,
    response_model=LessonCreateResponse,
    dependencies=[Depends(rate_limit("demo_start", per_minute=60, burst=20))],
)
async def start_cached_demo(
    request: Request,
    body: DemoStartRequest | None = Body(default=None),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> LessonCreateResponse:
    """Seed `LESSON_STORE` with `demo-<name>` (`heart|volcano|photosynthesis`) and return `demo-<name>`."""
    _ = user
    return await _start_cached_demo_impl(request, body, settings)


@router.post(
    "/demo/lessons",
    status_code=202,
    response_model=LessonCreateResponse,
    dependencies=[Depends(rate_limit("demo_start", per_minute=60, burst=20))],
)
async def start_cached_demo_lessons(
    request: Request,
    body: DemoStartRequest | None = Body(default=None),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> LessonCreateResponse:
    """Alias for `POST /v1/demo/start` enforcing `current_user` and `rate_limit`."""
    _ = user
    return await _start_cached_demo_impl(request, body, settings)


@router.get(
    "/demo/lesson",
    response_model=Lesson,
    dependencies=[Depends(rate_limit("demo_read", per_minute=180, burst=60))],
)
async def get_cached_demo_lesson(
    request: Request,
    demo: DemoName = Query(default="heart"),
    absolute_urls: bool = Query(default=True),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> Lesson:
    """Serve the full cached demo `Lesson` manifest instantly when `FLAG_DEMO_CACHE=on`."""
    _require_demo_cache(settings)
    bundle = _require_bundle(demo)
    base_url = _resolve_public_base_url(request) if absolute_urls else None
    hydrated = seed_demo_lesson_in_store(bundle, base_url=base_url, lesson_id=DEMO_CANONICAL_LESSON_ID[demo])
    overlays = _DEMO_STATE.get_user_overlay_explainers(user.id, demo)
    return _apply_user_overlay_to_lesson(hydrated, overlays, base_url)


@router.get(
    "/demo/events",
    dependencies=[Depends(rate_limit("demo_read", per_minute=180, burst=60))],
)
async def get_cached_demo_events(
    request: Request,
    demo: DemoName = Query(default="heart"),
    absolute_urls: bool = Query(default=True),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> list[dict[str, Any]]:
    """Serve the timed Realtime event stream (`events.json`) for deterministic stage replay."""
    _ = user
    _require_demo_cache(settings)
    bundle = _require_bundle(demo)
    base_url = _resolve_public_base_url(request) if absolute_urls else None
    return [_event_with_base_url(ev, base_url) for ev in bundle.events]


@router.get(
    "/demo/answers",
    response_model=AnswersFixture,
    dependencies=[Depends(rate_limit("demo_read", per_minute=180, burst=60))],
)
async def get_cached_demo_answers(
    request: Request,
    demo: DemoName = Query(default="heart"),
    absolute_urls: bool = Query(default=True),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> AnswersFixture:
    """Serve the cached Q&A and checkpoint lookup bundle (`answers.json`)."""
    _ = user
    _require_demo_cache(settings)
    bundle = _require_bundle(demo)
    base_url = _resolve_public_base_url(request) if absolute_urls else None
    return _answers_with_base_url(bundle.answers, base_url)


@router.post(
    "/demo/ask",
    response_model=AskResponse,
    dependencies=[Depends(rate_limit("demo_ask", per_minute=120, burst=30))],
)
async def ask_cached_demo(
    request: Request,
    body: AskRequest,
    demo: DemoName = Query(default="heart"),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> AskResponse:
    """Answer part questions or trigger a prepared bonus-level render offer instantly (< 5 ms)."""
    _ = user
    _require_demo_cache(settings)
    bundle = _require_bundle(demo)
    base_url = _resolve_public_base_url(request)
    return _match_cached_ask(bundle, body, base_url)


@router.post(
    "/demo/explainer",
    response_model=ExplainerReadyEvent,
    dependencies=[Depends(rate_limit("demo_explainer", per_minute=60, burst=15))],
)
async def get_cached_demo_explainer(
    request: Request,
    _body: ExplainerCreateRequest | None = Body(default=None),
    demo: DemoName = Query(default="heart"),
    part_key: str | None = Query(default=None, max_length=120),
    emit_realtime: bool = Query(default=False),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> ExplainerReadyEvent:
    """Return a pre-built, sandbox-verified prepared dive-in (`explainer.ready`) instantly."""
    _ = user
    _require_demo_cache(settings)
    bundle = _require_bundle(demo)
    chosen = _match_prepared_explainer(bundle, part_key=part_key) or bundle.explainer
    if chosen is None:
        raise ApiError("demo_explainer_missing", "Cached bonus explainer is not available.", 404)

    base_url = _resolve_public_base_url(request)
    hydrated = _explainer_with_base_url(chosen, base_url)
    if emit_realtime and is_supabase_configured(settings):
        for lid in DEMO_LESSON_IDS_BY_NAME[demo]:
            await _emit_demo_event_safely(
                lid,
                _explainer_with_base_url(chosen, base_url, lesson_id=lid),
                settings=settings,
            )
    return hydrated


@router.post(
    "/demo/quiz/{quiz_id}/answer",
    response_model=QuizAnswerResponse,
    dependencies=[Depends(rate_limit("demo_quiz", per_minute=120, burst=30))],
)
async def answer_cached_demo_quiz(
    quiz_id: str,
    body: QuizAnswerRequest,
    demo: DemoName | None = Query(default=None),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> QuizAnswerResponse:
    """Grade a checkpoint answer deterministically (wrong -> rewind replay, right -> XP + streak)."""
    _require_demo_cache(settings)
    bundle = (
        _require_bundle(demo)
        if demo is not None
        else (_DEMO_STATE.find_bundle_for_quiz(quiz_id) or _require_bundle("heart"))
    )
    return await _grade_cached_demo_quiz(
        bundle=bundle,
        quiz_id=quiz_id,
        body=body,
        user=user,
        settings=settings,
    )


@router.post(
    "/demo/share",
    response_model=ShareResponse,
    dependencies=[Depends(rate_limit("demo_share", per_minute=60, burst=15))],
)
async def share_cached_demo(
    request: Request,
    body: ShareRequest | None = Body(default=None),
    demo: DemoName = Query(default="heart"),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> ShareResponse:
    """Return the demo lesson's fixed public `/play/<demo>-demo` URL (never mutates cached lesson)."""
    _ = (body, user)
    _require_demo_cache(settings)
    bundle = _require_bundle(demo)
    slug = bundle.lesson.share_slug or DEMO_SHARE_SLUG_BY_NAME[demo]
    return ShareResponse(
        url=resolve_share_url(slug, request, settings),
        slug=slug,
        visibility="public",
    )


@router.post(
    "/demo/play/{slug}/join",
    response_model=PlayJoinResponse,
    dependencies=[Depends(rate_limit("demo_join", per_minute=60, burst=15))],
)
async def join_cached_demo(
    slug: str,
    body: PlayJoinRequest,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> PlayJoinResponse:
    """Join a cached demo lesson by share slug with display-name validation."""
    _require_demo_cache(settings)
    target_lesson_id = DEMO_SLUG_TO_LESSON_ID.get(slug.strip())
    demo_name = _demo_name_for_lesson_id(target_lesson_id) if target_lesson_id else None
    if target_lesson_id is None or demo_name is None:
        raise ApiError("lesson_not_found", f"Demo share slug {slug!r} was not found.", 404)

    _require_bundle(demo_name)
    clean_name = validate_player_display_name(body.display_name)
    player = _DEMO_STATE.join_player(demo_name, user.id, clean_name, max_players=_resolve_max_players())
    await _broadcast_demo_leaderboard(demo_name, settings, viewer_user_id=user.id)
    return PlayJoinResponse(lesson_id=target_lesson_id, player=player)


@router.get(
    "/demo/leaderboard",
    response_model=LeaderboardResponse,
    dependencies=[Depends(rate_limit("demo_read", per_minute=180, burst=60))],
)
async def get_cached_demo_leaderboard(
    demo: DemoName = Query(default="heart"),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> LeaderboardResponse:
    """Return the cached demo lesson's live multiplayer leaderboard."""
    _require_demo_cache(settings)
    bundle = _require_bundle(demo)
    return _DEMO_STATE.get_leaderboard(demo, bundle.lesson.id, viewer_user_id=user.id)


@router.get("/demo/{demo_name}/assets/{asset_path:path}", include_in_schema=False)
async def get_named_demo_asset(
    demo_name: DemoName,
    asset_path: str,
    settings: Settings = Depends(get_settings),
) -> Response:
    """Serve sanitized SVGs, MP3s, and animation snippets for a specific demo (`heart|volcano|photosynthesis`)."""
    _require_demo_cache(settings, allow_unset=True)
    return _serve_demo_asset_response(asset_path, preferred_demo=demo_name)


@router.get("/demo/assets/{asset_path:path}", include_in_schema=False)
async def get_cached_demo_asset(
    asset_path: str,
    settings: Settings = Depends(get_settings),
) -> Response:
    """Serve sanitized SVGs, MP3s, and animation snippets from `apps/web/fixtures/demo/**/assets/`."""
    _require_demo_cache(settings, allow_unset=True)
    return _serve_demo_asset_response(asset_path)


@router.get("/demo/recording")
async def get_demo_recording() -> FileResponse:
    """Stream the recorded fallback demo run (`recording.mp4` / `recording.webm`) with HTTP Range support."""
    demo_dir = resolve_demo_dir()
    found = _find_recording_file(demo_dir)
    if found is None:
        raise ApiError(
            "recording_not_found",
            "Recorded fallback video is not present in apps/web/fixtures/demo/.",
            404,
        )
    rec_path, media_type = found
    return FileResponse(
        path=rec_path,
        media_type=media_type,
        filename=rec_path.name,
        headers={
            "Cache-Control": "public, max-age=3600",
            "X-Content-Type-Options": "nosniff",
        },
    )


# Install ask hook on `ask.router` at import time and seed demo store entries.
_install_demo_ask_hook(ask_router_module.router.routes)
seed_demo_lessons_on_startup()


# ── Built-in self-verification (`python -m app.routers.demo --verify`) ──────────────────────────────────────


def _run_self_verify() -> int:
    """Run end-to-end verification of `FLAG_DEMO_CACHE`, all available demo bundles, and security guards."""
    from fastapi.testclient import TestClient

    from app.main import create_app

    prev_flag = os.environ.get(FLAG_DEMO_CACHE_ENV)
    offline_cfg = Settings(
        _env_file=None,  # type: ignore[arg-type]
        SUPABASE_URL="",
        SUPABASE_ANON_KEY="",
        SUPABASE_SERVICE_ROLE_KEY="",
        SUPABASE_JWT_SECRET="",
        GEMINI_API_KEY="",
        ESPRESSO_API_KEY="",
        GRADIUM_API_KEY="",
        TAVILY_API_KEY="",
    )
    try:
        os.environ[FLAG_DEMO_CACHE_ENV] = "off"
        clear_demo_state()
        off_app = create_app(settings_override=offline_cfg)
        off_app.dependency_overrides[current_user] = lambda: AuthUser(
            id="00000000-0000-0000-0000-00000000de01",
            is_anonymous=True,
            is_dev=False,
        )
        with TestClient(off_app) as client:
            st_off = client.get("/v1/demo/status")
            assert st_off.status_code == 200, st_off.text
            assert st_off.json()["enabled"] is False
            assert st_off.json()["ready"] is True
            assert client.get("/v1/demo/lesson").status_code == 403
            assert client.post("/v1/demo/start").status_code == 403
            for lid in DEMO_LESSON_IDS:
                assert client.get(f"/v1/lessons/{lid}").status_code == 404

        os.environ[FLAG_DEMO_CACHE_ENV] = "on"
        clear_demo_state()
        verify_app = create_app(settings_override=offline_cfg)
        verify_app.dependency_overrides[current_user] = lambda: AuthUser(
            id="00000000-0000-0000-0000-00000000de00",
            is_anonymous=True,
            is_dev=False,
        )
        with TestClient(verify_app) as client:
            st_on = client.get("/v1/demo/status")
            assert st_on.status_code == 200 and st_on.json()["enabled"] is True

            for demo_summary in st_on.json()["demos"]:
                dname = demo_summary["demo"]
                start_res = client.post("/v1/demo/start", json={"demo": dname, "reset_leaderboard": True})
                assert start_res.status_code == 202, start_res.text
                expected_lid = f"demo-{dname}"
                assert start_res.json()["lesson_id"] == expected_lid

                std_lesson = client.get(f"/v1/lessons/{expected_lid}")
                assert std_lesson.status_code == 200, std_lesson.text
                lesson = Lesson.model_validate(std_lesson.json())
                assert len(lesson.scenes) >= 3
                assert len(lesson.segments) >= 3
                assert len(lesson.checkpoints) >= 1

                for seg in lesson.segments:
                    svg_rel = seg.svg.split("/v1/demo/", 1)[-1]
                    r_svg = client.get(f"/v1/demo/{svg_rel}")
                    assert r_svg.status_code == 200, f"Missing SVG {seg.svg}"
                    assert "image/svg+xml" in r_svg.headers["content-type"]
                    assert "default-src 'none'" in r_svg.headers.get("content-security-policy", "")
                    assert b"<script" not in r_svg.content.lower()

            # Heart alias check
            heart_res = client.get("/v1/lessons/heart")
            assert heart_res.status_code == 200
            assert heart_res.json()["id"] == "heart"
            assert client.put("/v1/lessons/heart", json={}).status_code == 403
            assert client.get("/v1/demo/assets/../lesson.json").status_code in (400, 404)

        print(f"demo.py --verify PASSED! (demos={[d['demo'] for d in st_on.json()['demos']]})")
        return 0
    finally:
        if prev_flag is None:
            os.environ.pop(FLAG_DEMO_CACHE_ENV, None)
        else:
            os.environ[FLAG_DEMO_CACHE_ENV] = prev_flag
        clear_demo_state()


if __name__ == "__main__":
    import sys

    if "--verify" in sys.argv:
        raise SystemExit(_run_self_verify())
    print("Usage: python -m app.routers.demo --verify")
