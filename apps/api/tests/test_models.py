"""Contract validation tests for `app.models`, `apps/web/lib/types.ts`, and web fixtures."""

from __future__ import annotations

import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.models import (
    MAX_AUDIO_BYTES,
    MAX_IMAGE_BYTES,
    MAX_PDF_BYTES,
    RENDER_OFFER_TEXT,
    AnimateRequest,
    AnimateResponse,
    AnswersFixture,
    ApiErrorResponse,
    AskRequest,
    AskResponse,
    ExplainerCreateRequest,
    ExplainerCreateResponse,
    ExplainerFailedEvent,
    ExplainerPlacement,
    ExplainerReadyEvent,
    HealthResponse,
    JobFailedEvent,
    LeaderboardResponse,
    Lesson,
    LessonCreateRequest,
    LessonCreateResponse,
    PlayJoinRequest,
    PlayJoinResponse,
    PointsResponse,
    QuizAnswerRequest,
    QuizAnswerResponse,
    RealtimeEventAdapter,
    RealtimeEventListAdapter,
    ShareRequest,
    ShareResponse,
    SourceRef,
    TtsRequest,
    UploadSignRequest,
    UploadSignResponse,
    VoiceTokenRequest,
    VoiceTokenResponse,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
WEB_DIR = REPO_ROOT / "apps" / "web"
FIXTURES_DIR = WEB_DIR / "fixtures"
PUBLIC_DIR = WEB_DIR / "public"
TYPES_TS = WEB_DIR / "lib" / "types.ts"

MAX_TOTAL_FIXTURE_BYTES = 3 * 1024 * 1024  # 3 MB (base offline web fixtures)
MAX_DEMO_BUNDLE_BYTES = 25 * 1024 * 1024  # 25 MB (Issue #108 3-demo bundle ceiling)


def _svg_data_labels(svg_path: Path) -> set[str]:
    text = svg_path.read_text(encoding="utf-8")
    return set(re.findall(r'<g data-label="([^"]+)">', text))


def _assert_safe_valid_svg(svg_path: Path) -> None:
    assert svg_path.is_file(), f"Missing SVG file: {svg_path}"
    raw = svg_path.read_text(encoding="utf-8")
    assert len(raw) > 100
    root = ET.fromstring(raw)
    assert root.tag.endswith("svg")
    assert "viewBox" in root.attrib

    forbidden_tags = {"script", "foreignobject", "iframe", "object", "embed"}
    for elem in root.iter():
        local_tag = elem.tag.rsplit("}", 1)[-1].lower()
        assert local_tag not in forbidden_tags, f"Unsafe tag <{local_tag}> in {svg_path}"
        for attr_name, attr_val in elem.attrib.items():
            clean_attr = attr_name.rsplit("}", 1)[-1].lower()
            assert not clean_attr.startswith("on"), f"Event attribute {clean_attr} in {svg_path}"
            assert not attr_val.strip().lower().startswith("javascript:")


def _assert_valid_audio_asset(audio_path: Path) -> None:
    assert audio_path.is_file(), f"Missing audio file: {audio_path}"
    head = audio_path.read_bytes()[:16]
    assert len(head) >= 4
    is_id3 = head[:3] == b"ID3"
    is_mp3_sync = head[0] == 0xFF and (head[1] & 0xE0) == 0xE0
    is_ogg = head[:4] == b"OggS"
    assert is_id3 or is_mp3_sync or is_ogg, f"Invalid browser audio header in {audio_path}"


def test_lesson_heart_fixture_validates_and_assets_exist() -> None:
    raw = (FIXTURES_DIR / "lesson-heart.json").read_text(encoding="utf-8")
    lesson = Lesson.model_validate_json(raw)

    assert lesson.id == "heart"
    assert lesson.status == "ready"
    assert len(lesson.scenes) == 6
    assert len(lesson.segments) >= 6
    assert len(lesson.checkpoints) == 2
    assert len(lesson.sources) >= 3

    flattened = [p for s in lesson.scenes for p in s.parts]
    assert lesson.parts == flattened
    assert len(lesson.parts) == 46

    scene_labels: dict[int, set[str]] = {}
    for idx, scene in enumerate(lesson.scenes):
        assert scene.idx == idx
        assert scene.svg_url and scene.svg_url.startswith("/fixtures/heart/")
        svg_path = PUBLIC_DIR / scene.svg_url.lstrip("/")
        _assert_safe_valid_svg(svg_path)
        labels = _svg_data_labels(svg_path)
        scene_labels[idx] = labels

        if idx < len(lesson.scenes) - 1:
            assert scene.dive_into in labels
        else:
            assert scene.dive_into is None

        for part in scene.parts:
            assert part.scene_idx == idx
            assert part.part_key in labels
            assert part.note_audio_url and part.note_audio_url.startswith("/fixtures/heart/")
            _assert_valid_audio_asset(PUBLIC_DIR / part.note_audio_url.lstrip("/"))

    cursor_ms = 0
    for idx, seg in enumerate(lesson.segments):
        assert seg.id == f"seg-{idx}"
        assert seg.idx == idx
        assert 0 <= seg.scene < len(lesson.scenes)
        assert seg.start_ms == cursor_ms
        assert 5000 <= seg.duration_ms <= 10_000, f"Segment {idx} duration {seg.duration_ms} not in 5-10s"
        assert seg.narration
        assert seg.svg.startswith("/fixtures/heart/")
        _assert_safe_valid_svg(PUBLIC_DIR / seg.svg.lstrip("/"))
        assert seg.audio and seg.audio.startswith("/fixtures/heart/")
        _assert_valid_audio_asset(PUBLIC_DIR / seg.audio.lstrip("/"))
        assert len(seg.captions) >= 5
        assert all(0 <= c.t <= seg.duration_ms for c in seg.captions)

        for hl in seg.highlights:
            assert hl.part in scene_labels[seg.scene]
            assert 0 <= hl.at <= seg.duration_ms

        cursor_ms += seg.duration_ms

    for cp in lesson.checkpoints:
        assert cp.about_scene < cp.after_scene
        assert cp.replay is not None
        assert cp.replay.scene_idx == cp.about_scene


def test_events_heart_fixture_validates_progressive_timings_and_bonus_explainer() -> None:
    lesson = Lesson.model_validate_json(
        (FIXTURES_DIR / "lesson-heart.json").read_text(encoding="utf-8")
    )
    answers = AnswersFixture.model_validate_json(
        (FIXTURES_DIR / "answers.json").read_text(encoding="utf-8")
    )
    raw = (FIXTURES_DIR / "events-heart.json").read_text(encoding="utf-8")
    events = RealtimeEventListAdapter.validate_json(raw)
    assert len(events) >= 14

    times = [ev.at_ms for ev in events]
    assert all(t is not None for t in times)
    assert times == sorted(times), "Realtime fixture events must be ordered by at_ms"

    seg_ready = [ev for ev in events if ev.type == "segment.ready"]
    assert len(seg_ready) == len(lesson.segments)

    # First segment ready ~3s
    assert seg_ready[0].at_ms is not None
    assert 2000 <= seg_ready[0].at_ms <= 4000

    # >= 15s buffered playable ~10s
    buffered_ms = 0
    playable_at_ms: int | None = None
    for ev in seg_ready:
        buffered_ms += ev.manifest.duration_ms
        if buffered_ms >= 15_000:
            playable_at_ms = ev.at_ms
            break
    assert playable_at_ms is not None
    assert 8000 <= playable_at_ms <= 11_500

    # Lesson ready ~25s
    lesson_ready = [ev for ev in events if ev.type == "lesson.ready"]
    assert len(lesson_ready) == 1
    assert lesson_ready[0].at_ms is not None
    assert 23_000 <= lesson_ready[0].at_ms <= 27_000
    assert lesson_ready[0].lesson_id == lesson.id

    # Bonus level explainer.ready ~20s after offer, 2 segments, placed at a true scene boundary
    exp_ready_list = [ev for ev in events if ev.type == "explainer.ready"]
    assert len(exp_ready_list) == 1
    exp_ev = exp_ready_list[0]
    assert exp_ev.lesson_id == lesson.id
    assert exp_ev.job_id == answers.render_offer.job_id
    assert exp_ev.source == "question"
    assert len(exp_ev.segments) == 2

    offer_start = [
        ev for ev in events if ev.type == "job.progress" and ev.job_id == exp_ev.job_id
    ]
    assert len(offer_start) == 1 and offer_start[0].at_ms is not None
    assert exp_ev.at_ms is not None
    assert 18_000 <= (exp_ev.at_ms - offer_start[0].at_ms) <= 22_000

    # Verify placement sits on a genuine scene boundary in lesson-heart.json
    assert exp_ev.placement.at_end is False
    after_id = exp_ev.placement.after_segment_id
    assert after_id is not None
    seg_by_id = {s.id: i for i, s in enumerate(lesson.segments) if s.id}
    assert after_id in seg_by_id
    b_idx = seg_by_id[after_id]
    if b_idx < len(lesson.segments) - 1:
        assert lesson.segments[b_idx].scene != lesson.segments[b_idx + 1].scene, (
            f"Placement after {after_id} must be at a scene boundary, never inside a scene"
        )

    # Validate bonus segment SVGs, MP3s, durations, and highlights
    for b_seg in exp_ev.segments:
        assert b_seg.id
        assert 5000 <= b_seg.duration_ms <= 10_000
        svg_path = PUBLIC_DIR / b_seg.svg.lstrip("/")
        _assert_safe_valid_svg(svg_path)
        bonus_labels = _svg_data_labels(svg_path)
        assert b_seg.audio
        _assert_valid_audio_asset(PUBLIC_DIR / b_seg.audio.lstrip("/"))
        for hl in b_seg.highlights:
            assert hl.part in bonus_labels

    event_types = {ev.type for ev in events}
    assert {
        "job.progress",
        "segment.ready",
        "lesson.ready",
        "explainer.ready",
        "leaderboard.updated",
    } <= event_types


def test_answers_fixture_validates_against_lesson_and_render_offer() -> None:
    lesson = Lesson.model_validate_json(
        (FIXTURES_DIR / "lesson-heart.json").read_text(encoding="utf-8")
    )
    raw = (FIXTURES_DIR / "answers.json").read_text(encoding="utf-8")
    answers = AnswersFixture.model_validate_json(raw)

    assert answers.lesson_id == lesson.id
    assert answers.select_part_prompt.kind == "select_part"

    # Canned render_offer validation
    assert answers.render_offer.kind == "render_offer"
    assert answers.render_offer.text == RENDER_OFFER_TEXT
    assert answers.render_offer.job_id == "job-exp-rbc"
    assert answers.render_offer.eta_s == 20
    assert answers.render_offer.audio_url
    _assert_valid_audio_asset(PUBLIC_DIR / answers.render_offer.audio_url.lstrip("/"))

    valid_part_keys = {p.part_key for p in lesson.parts}
    part_answers = {k: v for k, v in answers.ask.items() if v.kind == "answer"}
    offer_answers = {k: v for k, v in answers.ask.items() if v.kind == "render_offer"}
    assert len(part_answers) >= 3
    assert len(offer_answers) >= 1

    for part_key, resp in part_answers.items():
        assert part_key in valid_part_keys
        assert resp.part_key == part_key
        assert len(resp.sources) >= 1
        assert resp.audio_url and resp.audio_url.startswith("/fixtures/heart/")
        _assert_valid_audio_asset(PUBLIC_DIR / resp.audio_url.lstrip("/"))

    checkpoint_ids = {cp.quiz_id for cp in lesson.checkpoints}
    assert set(answers.quiz.keys()) == checkpoint_ids
    for quiz_id, canned in answers.quiz.items():
        assert canned.correct.quiz_id == quiz_id
        assert canned.correct.points_delta > 0
        assert canned.wrong.quiz_id == quiz_id
        assert canned.wrong.points_delta == 0
        assert canned.wrong.replay is not None


def test_total_fixture_bundle_under_3mb() -> None:
    demo_dir = FIXTURES_DIR / "demo"
    base_fixture_files = [
        p
        for base in (FIXTURES_DIR, PUBLIC_DIR / "fixtures")
        for p in base.rglob("*")
        if p.is_file() and not p.is_relative_to(demo_dir)
    ]
    assert len(base_fixture_files) >= 55
    total_base_bytes = sum(p.stat().st_size for p in base_fixture_files)
    assert total_base_bytes < MAX_TOTAL_FIXTURE_BYTES, (
        f"Base offline fixture size {total_base_bytes} exceeds 3 MB ({MAX_TOTAL_FIXTURE_BYTES})"
    )
    if demo_dir.is_dir():
        demo_bytes = sum(p.stat().st_size for p in demo_dir.rglob("*") if p.is_file())
        assert demo_bytes < MAX_DEMO_BUNDLE_BYTES, (
            f"Demo bundle size {demo_bytes} exceeds 25 MB ({MAX_DEMO_BUNDLE_BYTES})"
        )


def test_every_api_endpoint_and_realtime_model_roundtrips() -> None:
    health = HealthResponse(
        ok=True,
        version="0.1.0",
        versions={"api": "0.1.0"},
        flags={"FLAG_PROGRESSIVE_PLAYBACK": True},
        configured={"f13": True, "gemini": True, "gradium": True, "tavily": True, "supabase": False},
    )
    assert health.configured.f13 is True

    err = ApiErrorResponse(
        error={"code": "f13_timeout", "message": "F13 timed out"},
        request_id="req-123",
    )
    assert err.error.code == "f13_timeout"

    up_req = UploadSignRequest(filename="notes.pdf", mime="application/pdf", bytes=MAX_PDF_BYTES)
    assert up_req.kind == "pdf"
    up_res = UploadSignResponse(
        upload_id="upl-1",
        signed_url="https://example.supabase.co/storage/v1/upload/sign/uploads/u1/notes.pdf",
        path="uploads/u1/notes.pdf",
        expires_in=600,
    )
    assert up_res.upload_id == "upl-1"

    lc_req = LessonCreateRequest.model_validate(
        {"topic": "How do bike gears work?", "audience": "teen", "style": "cutout"}
    )
    assert lc_req.prompt == "How do bike gears work?"
    lc_res = LessonCreateResponse(lesson_id="les-1", job_id="job-1")
    assert lc_res.status == "queued"

    ask_req = AskRequest.model_validate({"text": "What is inside a red blood cell?", "t": 15.0})
    assert ask_req.question == "What is inside a red blood cell?"
    offer_res = AskResponse(
        kind="render_offer",
        text=RENDER_OFFER_TEXT,
        job_id="job-exp-1",
        eta_s=25,
        offer_explainer=False,
        sources=[],
    )
    assert offer_res.kind == "render_offer" and offer_res.eta_s == 25

    vt_req = VoiceTokenRequest(lesson_id="heart")
    vt_res = VoiceTokenResponse(token="gradium-single-use", expires_at="2026-11-28T18:00:00Z")
    assert vt_req.lesson_id == "heart" and vt_res.token == "gradium-single-use"

    tts = TtsRequest(text="Short explanation.")
    assert tts.text == "Short explanation."

    anim_req = AnimateRequest(
        wish="make the heart pulse gently",
        parts=[{"id": 1, "name": "heart", "box": {"x": 0, "y": 0, "width": 100, "height": 90}}],
        viewBox={"x": 0, "y": 0, "width": 640, "height": 480},
        model="gemini-4-hydrogen",
    )
    assert anim_req.viewBox is not None
    anim_res = AnimateResponse(
        code="api.loop((t) => api.set(api.root, { scale: 1 + 0.04 * api.wave(t, 1.2) }));",
        summary="Gentle heartbeat scale pulse.",
        model="gemini-4-hydrogen",
        lines=1,
        verified=True,
        timings={"geminiMs": 4200, "serverMs": 5100, "sandboxMs": 800, "attempts": [4200]},
    )
    assert anim_res.timings.gemini_ms == 4200

    exp_req = ExplainerCreateRequest(question="What anchors the valve leaflets?")
    exp_res = ExplainerCreateResponse(job_id="job-exp-1", lesson_id="heart", part_key="tricuspid-valve")
    assert exp_req.question and exp_res.status == "queued"

    qa_req = QuizAnswerRequest(quiz_id="quiz-heart-1", answer="Left atrium", ms=3400)
    qa_res = QuizAnswerResponse(
        quiz_id="quiz-heart-1",
        correct=True,
        feedback="Nice!",
        points_delta=10,
        total_points=10,
        streak=1,
    )
    assert qa_req.answer == "Left atrium" and qa_res.correct is True

    pts = PointsResponse(
        total=25,
        streak=2,
        recent=[{"lesson_id": "heart", "delta": 10, "reason": "checkpoint_correct"}],
    )
    assert pts.total == 25

    sh_req = ShareRequest(visibility="unlisted")
    sh_res = ShareResponse(url="/play/heart-demo", slug="heart-demo", visibility=sh_req.visibility)
    assert sh_res.slug == "heart-demo"

    pj_req = PlayJoinRequest(display_name="Ada")
    pj_res = PlayJoinResponse(
        lesson_id="heart",
        player={"user_id": "anon-1", "display_name": pj_req.display_name, "points": 0, "streak": 0},
    )
    assert pj_res.player.display_name == "Ada"

    lb = LeaderboardResponse(
        lesson_id="heart",
        players=[{"rank": 1, "name": "Ada", "points": 20, "streak": 2, "is_me": True}],
        me={"rank": 1, "name": "Ada", "points": 20, "streak": 2, "is_me": True},
    )
    assert lb.players[0].rank == 1

    # explainer.ready (at_end=True variant, source="part")
    exp_ev = RealtimeEventAdapter.validate_python(
        {
            "type": "explainer.ready",
            "lesson_id": "heart",
            "job_id": "job-exp-valve",
            "source": "part",
            "part_key": "tricuspid-valve",
            "title": "Inside the Tricuspid Valve",
            "segments": [
                {
                    "id": "bonus-valve-0",
                    "idx": 0,
                    "scene": 0,
                    "start_ms": 0,
                    "duration_ms": 6500,
                    "status": "ready",
                    "narration": "Three leaflets tethered by chordae tendineae.",
                    "svg": "/fixtures/heart/b2-heart.svg",
                    "audio": "/fixtures/heart/seg-1.mp3",
                }
            ],
            "placement": {
                "after_segment_id": None,
                "at_end": True,
                "reason": "Asked during the final scene, so queued as an end bonus round.",
            },
            "sources": [{"title": "NHLBI", "url": "https://www.nhlbi.nih.gov/health/heart"}],
        }
    )
    assert isinstance(exp_ev, ExplainerReadyEvent)
    assert exp_ev.placement.at_end is True

    # explainer.failed event
    exp_fail_ev = RealtimeEventAdapter.validate_python(
        {
            "type": "explainer.failed",
            "lesson_id": "heart",
            "job_id": "job-exp-99",
            "message": "Could not render the bonus diagram right now — here are trusted links to explore.",
            "sources": [{"title": "NHLBI", "url": "https://www.nhlbi.nih.gov/health/heart"}],
        }
    )
    assert isinstance(exp_fail_ev, ExplainerFailedEvent)
    assert len(exp_fail_ev.sources) == 1

    fail_ev = RealtimeEventAdapter.validate_python(
        {"type": "job.failed", "job_id": "job-99", "code": "f13_timeout", "message": "Timed out"}
    )
    assert isinstance(fail_ev, JobFailedEvent)


def test_security_and_boundary_constraints_reject_invalid_inputs() -> None:
    with pytest.raises(ValidationError):
        SourceRef(title="Bad link", url="javascript:alert(1)")

    with pytest.raises(ValidationError):
        UploadSignRequest(filename="huge.png", mime="image/png", bytes=MAX_IMAGE_BYTES + 1)
    with pytest.raises(ValidationError):
        UploadSignRequest(filename="huge.pdf", mime="application/pdf", bytes=MAX_PDF_BYTES + 1)
    assert UploadSignRequest(filename="voice.mp3", mime="audio/mpeg", bytes=MAX_AUDIO_BYTES).kind == "audio"

    with pytest.raises(ValidationError):
        QuizAnswerRequest(answer="x" * 81, ms=100)

    with pytest.raises(ValidationError):
        PlayJoinRequest(display_name="a" * 25)
    with pytest.raises(ValidationError):
        PlayJoinRequest(display_name="bad\x00name")

    with pytest.raises(ValidationError):
        TtsRequest(text="w" * 401)

    with pytest.raises(ValidationError):
        AnimateRequest(wish="spin")
    with pytest.raises(ValidationError):
        AnimateRequest(
            wish="spin",
            parts=[],
            viewBox={"x": float("inf"), "y": 0, "width": 100, "height": 100},
        )

    # ExplainerPlacement consistency checks
    with pytest.raises(ValidationError):
        ExplainerPlacement(after_segment_id="seg-3", at_end=True, reason="contradiction")
    with pytest.raises(ValidationError):
        ExplainerPlacement(after_segment_id=None, at_end=False, reason="missing boundary id")

    with pytest.raises(ValidationError):
        json_payload = json.dumps({"prompt": "Heart", "is_admin": True})
        LessonCreateRequest.model_validate_json(json_payload)


def test_typescript_contract_exports_match_pydantic_models() -> None:
    ts_source = TYPES_TS.read_text(encoding="utf-8")
    assert "hand-written" in ts_source.lower(), "Header comment must state hand-written vs OpenAPI"
    assert RENDER_OFFER_TEXT in ts_source
    ts_exports = set(
        re.findall(r"export\s+(?:interface|type|const)\s+([A-Za-z0-9_]+)", ts_source)
    )
    expected_shared_names = {
        "RENDER_OFFER_TEXT",
        "Audience",
        "VisualStyle",
        "LessonStatus",
        "SegmentStatus",
        "JobStatus",
        "ShareVisibility",
        "UploadKind",
        "AllowedUploadMime",
        "AllowedGeminiModel",
        "ErrorDetail",
        "ApiErrorResponse",
        "ServiceConfigured",
        "HealthResponse",
        "SourceRef",
        "UploadSignRequest",
        "UploadSignResponse",
        "CameraHold",
        "CheckpointKind",
        "CaptionWord",
        "CameraSpec",
        "PartHighlight",
        "SegmentManifest",
        "ScenePart",
        "Scene",
        "QuizReplay",
        "Checkpoint",
        "LessonCreateRequest",
        "LessonCreateResponse",
        "Lesson",
        "LessonResponse",
        "AskResponseKind",
        "NavigateAction",
        "AskRequest",
        "AskResponse",
        "VoiceTokenRequest",
        "VoiceTokenResponse",
        "TtsRequest",
        "ViewBox",
        "AnimPart",
        "AnimatePrevious",
        "AnimateRequest",
        "AnimateTimings",
        "AnimateResponse",
        "ExplainerCreateRequest",
        "ExplainerCreateResponse",
        "QuizAnswerRequest",
        "QuizAnswerResponse",
        "PointsEntry",
        "PointsResponse",
        "ShareRequest",
        "ShareResponse",
        "PlayJoinRequest",
        "PlayerInfo",
        "PlayJoinResponse",
        "LeaderboardEntry",
        "LeaderboardResponse",
        "ExplainerSource",
        "ExplainerPlacement",
        "JobProgressEvent",
        "StoryReadyEvent",
        "SegmentBuildingEvent",
        "SegmentReadyEvent",
        "SceneReadyEvent",
        "LessonReadyEvent",
        "ExplainerReadyEvent",
        "ExplainerFailedEvent",
        "LeaderboardUpdatedEvent",
        "JobFailedEvent",
        "RealtimeEvent",
        "CannedQuizResult",
        "AnswersFixture",
    }
    missing = expected_shared_names - ts_exports
    assert not missing, f"Missing TypeScript contract types in apps/web/lib/types.ts: {sorted(missing)}"
