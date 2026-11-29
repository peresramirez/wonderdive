"""Access-control, ledger, and private per-player dive-in isolation tests for Issue #142."""
from __future__ import annotations

import asyncio
import time
from typing import Any

import httpx
import jwt
import pytest

from app.agents.lesson_assistant import AgentTurnResponse
from app.core.config import FLAG_NAMES
from app.core.jobs import job_runner
from app.core.security import reset_rate_limits
import app.jobs.build_explainer as build_explainer_module
from app.jobs.build_explainer import ExplainerBuildResult, reset_explainer_state
from app.jobs.build_lesson import LESSON_STORE
from app.main import create_app
from app.models.common import SourceRef
from app.models.events import ExplainerPlacement, ExplainerReadyEvent
from app.models.lessons import Lesson, Scene, ScenePart, SegmentManifest
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from app.routers import agent as agent_router, voice as voice_router
from app.routers._access import PLAYER_ACCESS_STATE, clear_player_access_state
from app.services.supabase import (
    capture_emitted_events,
    lessons as lessons_repo,
    override_async_service_client,
    players as players_repo,
    reset_supabase_clients,
    segments as segments_repo,
)
from tests.test_supabase import FakeSupabaseClient

JWT_SECRET = "issue-142-shared-player-access-jwt-secret-32b"

CREATOR_ID = "11111111-1111-4111-8111-111111111101"
PEPE_ID = "22222222-2222-4222-8222-222222222202"
LUNA_ID = "33333333-3333-4333-8333-333333333303"
STRANGER_ID = "44444444-4444-4444-8444-444444444404"

_ENV_KEYS_TO_CLEAR = (
    "GEMINI_API_KEY",
    "GRADIUM_API_KEY",
    "TAVILY_API_KEY",
    "ESPRESSO_API_KEY",
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_JWT_SECRET",
    *FLAG_NAMES,
)


def _headers(user_id: str, *, is_anonymous: bool = True) -> dict[str, str]:
    token = jwt.encode(
        {
            "sub": user_id,
            "aud": "authenticated",
            "role": "authenticated",
            "is_anonymous": is_anonymous,
            "exp": int(time.time()) + 3600,
        },
        JWT_SECRET,
        algorithm="HS256",
    )
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture(autouse=True)
async def _isolated_issue142_state(monkeypatch: pytest.MonkeyPatch) -> Any:
    for key in _ENV_KEYS_TO_CLEAR:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("AUTH_DEV_FALLBACK", "false")
    monkeypatch.setenv("SUPABASE_JWT_SECRET", JWT_SECRET)
    monkeypatch.setenv("FLAG_ADK_AGENT", "on")
    monkeypatch.setenv("FLAG_PART_EXPLAINER", "on")

    await job_runner.shutdown()
    job_runner.clear()
    LESSON_STORE.clear()
    reset_explainer_state()
    clear_player_access_state()
    reset_rate_limits()
    reset_supabase_clients()
    yield
    await job_runner.shutdown()
    job_runner.clear()
    LESSON_STORE.clear()
    reset_explainer_state()
    clear_player_access_state()
    reset_rate_limits()
    reset_supabase_clients()


async def _seed_db_lesson(
    fake: FakeSupabaseClient,
    *,
    owner_id: str = CREATOR_ID,
    visibility: str = "private",
    share_slug: str | None = None,
    mirror_in_lesson_store: bool = False,
) -> tuple[str, list[str]]:
    """Seed a realistic lesson with parts, segments, and two checkpoints in `FakeSupabaseClient`."""
    with override_async_service_client(fake):
        row = await lessons_repo.create(
            owner_id,
            {
                "prompt": "How the human heart pumps blood",
                "audience": "teen",
                "style": "cutout",
                "language": "en",
            },
            title="Inside the Heart",
        )
        lesson_id = str(row["id"])
        await lessons_repo.update(
            lesson_id,
            status="ready",
            visibility=visibility,  # type: ignore[arg-type]
            share_slug=share_slug,
        )

        sc0 = await lessons_repo.upsert_scene(
            lesson_id,
            idx=0,
            title="Chambers and Valves",
            f13_request="the human heart cross section, labelled",
            svg_path=f"/v1/lessons/{lesson_id}/assets/scenes/0.svg",
            dive_part="left-ventricle",
            scale="12 cm",
        )
        sc1 = await lessons_repo.upsert_scene(
            lesson_id,
            idx=1,
            title="Muscle Fibers",
            f13_request="cardiac muscle fibers, labelled",
            svg_path=f"/v1/lessons/{lesson_id}/assets/scenes/1.svg",
            dive_part=None,
            scale="50 µm",
        )
        await lessons_repo.upsert_parts(
            sc0["id"],
            [
                {
                    "part_key": "left-ventricle",
                    "name": "Left ventricle",
                    "note": "The thick-walled left ventricle pumps oxygenated blood into the aorta.",
                },
                {
                    "part_key": "left-atrium",
                    "name": "Left atrium",
                    "note": "Receives oxygen-rich blood returning from the lungs.",
                },
            ],
        )

        await segments_repo.upsert(
            scene_id=sc0["id"],
            idx=0,
            start_ms=0,
            duration_ms=5500,
            status="ready",
        )
        await segments_repo.upsert(
            scene_id=sc1["id"],
            idx=1,
            start_ms=5500,
            duration_ms=6000,
            status="ready",
        )

        quiz_rows = await lessons_repo.create_quizzes(
            lesson_id,
            [
                {
                    "after_scene": 0,
                    "about_scene": 0,
                    "replay_ms": 0,
                    "question": "Which chamber receives oxygen-rich blood from the lungs first?",
                    "options": ["Right atrium", "Left atrium", "Right ventricle", "Aorta"],
                    "answer": "Left atrium",
                    "explanation": "Pulmonary veins empty oxygenated blood into the left atrium.",
                },
                {
                    "after_scene": 1,
                    "about_scene": 0,
                    "replay_ms": 2000,
                    "question": "Which thick-walled chamber pumps oxygenated blood out to the body?",
                    "options": ["Left atrium", "Right atrium", "Left ventricle", "Vena cava"],
                    "answer": "Left ventricle",
                    "explanation": "The left ventricle generates systemic blood pressure.",
                },
            ],
        )
        quiz_ids = [str(q["id"]) for q in quiz_rows]

    if mirror_in_lesson_store:
        part_lv = ScenePart(
            part_key="left-ventricle",
            name="Left ventricle",
            scene_idx=0,
            note="The thick-walled left ventricle pumps oxygenated blood into the aorta.",
        )
        part_la = ScenePart(
            part_key="left-atrium",
            name="Left atrium",
            scene_idx=0,
            note="Receives oxygen-rich blood returning from the lungs.",
        )
        store_lesson = Lesson(
            id=lesson_id,
            title="Inside the Heart",
            prompt="How the human heart pumps blood",
            audience="teen",
            style="cutout",
            language="en",
            status="ready",
            visibility=visibility,  # type: ignore[arg-type]
            share_slug=share_slug,
            scenes=[
                Scene(
                    idx=0,
                    title="Chambers and Valves",
                    f13_request="the human heart cross section, labelled",
                    svg_url=f"/v1/lessons/{lesson_id}/assets/scenes/0.svg",
                    dive_into="left-ventricle",
                    scale="12 cm",
                    parts=[part_lv, part_la],
                ),
                Scene(
                    idx=1,
                    title="Muscle Fibers",
                    f13_request="cardiac muscle fibers, labelled",
                    svg_url=f"/v1/lessons/{lesson_id}/assets/scenes/1.svg",
                    scale="50 µm",
                    parts=[],
                ),
            ],
            parts=[part_lv, part_la],
            segments=[
                SegmentManifest(
                    id="seg-0",
                    idx=0,
                    scene=0,
                    start_ms=0,
                    duration_ms=5500,
                    narration="Oxygen-rich blood enters the left atrium and flows into the left ventricle.",
                    svg=f"/v1/lessons/{lesson_id}/assets/scenes/0.svg",
                    status="ready",
                ),
                SegmentManifest(
                    id="seg-1",
                    idx=1,
                    scene=1,
                    start_ms=5500,
                    duration_ms=6000,
                    narration="Cardiac muscle cells contract rhythmically to drive every heartbeat.",
                    svg=f"/v1/lessons/{lesson_id}/assets/scenes/1.svg",
                    status="ready",
                ),
            ],
        )
        LESSON_STORE.create(store_lesson, owner_id=owner_id, job_id=f"job-{lesson_id}")
        LESSON_STORE.put_asset(
            lesson_id,
            "scenes/0.svg",
            (
                b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300">'
                b'<g data-part="left-ventricle"><rect x="120" y="140" width="90" height="80"/></g>'
                b"</svg>"
            ),
            "image/svg+xml",
        )

    return lesson_id, quiz_ids


@dataclass
class _StubIssuedVoiceToken:
    token: str
    expires_at: str


class _StubVoiceTokenGradiumService:
    async def issue_voice_token(self, **kwargs: Any) -> _StubIssuedVoiceToken:
        return _StubIssuedVoiceToken(
            token="gdk_single_use_stub",
            expires_at=(datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat(),
        )


async def test_private_and_unjoined_unlisted_lesson_access_denied() -> None:
    """Private lessons reject all non-owners; unlisted lessons reject unjoined callers across every route."""
    fake = FakeSupabaseClient()
    lesson_id, quiz_ids = await _seed_db_lesson(
        fake,
        owner_id=CREATOR_ID,
        visibility="private",
        mirror_in_lesson_store=True,
    )

    app = create_app()
    app.dependency_overrides[voice_router.get_gradium_service] = _StubVoiceTokenGradiumService

    creator_hdrs = _headers(CREATOR_ID, is_anonymous=False)
    stranger_hdrs = _headers(STRANGER_ID, is_anonymous=True)

    with override_async_service_client(fake):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as ac:
            # 1. While lesson is `private`, non-owner is denied everywhere (`403`)
            for method, path, payload in [
                ("GET", f"/v1/lessons/{lesson_id}", None),
                ("GET", f"/v1/lessons/{lesson_id}/assets/scenes/0.svg", None),
                ("POST", f"/v1/lessons/{lesson_id}/agent", {"text": "Hi", "scene_idx": 0, "t": 1.0}),
                ("POST", f"/v1/lessons/{lesson_id}/ask", {"question": "What is this?", "scene_idx": 0, "t": 1.0}),
                ("POST", "/v1/voice/token", {"lesson_id": lesson_id}),
                ("POST", f"/v1/lessons/{lesson_id}/parts/left-ventricle/explainer", {"question": "Zoom in"}),
                (
                    "POST",
                    f"/v1/lessons/{lesson_id}/explainer",
                    {"area": {"scene_id": 0, "bbox": [120, 140, 90, 80]}},
                ),
                (
                    "POST",
                    f"/v1/quiz/{quiz_ids[0]}/answer",
                    {"quiz_id": quiz_ids[0], "answer": "Left atrium", "ms": 1500},
                ),
                ("GET", f"/v1/lessons/{lesson_id}/leaderboard", None),
                ("POST", f"/v1/lessons/{lesson_id}/share", {"visibility": "unlisted"}),
            ]:
                resp = await ac.request(method, path, json=payload, headers=stranger_hdrs)
                assert resp.status_code == 403, f"Expected 403 on private {method} {path}, got {resp.status_code}"

            # 2. Creator shares the lesson (`unlisted`) -> receives `/play/<slug>`
            share_res = await ac.post(
                f"/v1/lessons/{lesson_id}/share",
                json={"visibility": "unlisted"},
                headers=creator_hdrs,
            )
            assert share_res.status_code == 200
            slug = share_res.json()["slug"]
            assert share_res.json()["url"].endswith(f"/play/{slug}")

            # 3. Unjoined stranger STILL gets `403` on the `unlisted` lesson before joining via `/play/{slug}/join`
            for method, path, payload in [
                ("GET", f"/v1/lessons/{lesson_id}", None),
                ("GET", f"/v1/lessons/{lesson_id}/assets/scenes/0.svg", None),
                ("POST", f"/v1/lessons/{lesson_id}/agent", {"text": "Hi", "scene_idx": 0, "t": 1.0}),
                ("POST", f"/v1/lessons/{lesson_id}/ask", {"question": "What is this?", "scene_idx": 0, "t": 1.0}),
                ("POST", "/v1/voice/token", {"lesson_id": lesson_id}),
                ("POST", f"/v1/lessons/{lesson_id}/parts/left-ventricle/explainer", {"question": "Zoom in"}),
                (
                    "POST",
                    f"/v1/quiz/{quiz_ids[0]}/answer",
                    {"quiz_id": quiz_ids[0], "answer": "Left atrium", "ms": 1500},
                ),
                ("GET", f"/v1/lessons/{lesson_id}/leaderboard", None),
                ("POST", f"/v1/lessons/{lesson_id}/share", {"visibility": "unlisted"}),
            ]:
                resp = await ac.request(method, path, json=payload, headers=stranger_hdrs)
                assert resp.status_code == 403, f"Expected 403 for unjoined caller on {method} {path}, got {resp.status_code}"


async def test_joined_player_can_read_use_voice_and_score_points_without_lesson_write_access(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Joining `/v1/play/{slug}/join` creates `lesson_players`, unlocks read + voice + quiz + ledger, and forbids writes."""
    fake = FakeSupabaseClient()
    lesson_id, quiz_ids = await _seed_db_lesson(
        fake,
        owner_id=CREATOR_ID,
        visibility="private",
        mirror_in_lesson_store=True,
    )

    async def _fake_run_turn(**kwargs: Any) -> tuple[AgentTurnResponse, dict[str, Any]]:
        user = kwargs["user"]
        lsn = kwargs["lesson"]
        return (
            AgentTurnResponse(
                kind="answer",
                text="The left ventricle pumps oxygen-rich blood into the aorta.",
                part_key="left-ventricle",
                session_id=f"adk:{user.id}:{lsn.id}",
            ),
            {"path": "adk", "model_calls": [{"ms": 12}], "tool_calls": [], "agent_ms": 15},
        )

    monkeypatch.setattr(agent_router, "run_lesson_assistant_turn", _fake_run_turn)

    app = create_app()
    app.dependency_overrides[voice_router.get_gradium_service] = _StubVoiceTokenGradiumService

    creator_hdrs = _headers(CREATOR_ID, is_anonymous=False)
    pepe_hdrs = _headers(PEPE_ID, is_anonymous=True)

    with override_async_service_client(fake):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as ac:
            # Creator shares lesson
            share_res = await ac.post(
                f"/v1/lessons/{lesson_id}/share",
                json={"visibility": "unlisted"},
                headers=creator_hdrs,
            )
            assert share_res.status_code == 200
            slug = share_res.json()["slug"]

            # Anonymous visitor joins as "pepe"
            join_res = await ac.post(
                f"/v1/play/{slug}/join",
                json={"display_name": "pepe"},
                headers=pepe_hdrs,
            )
            assert join_res.status_code == 200
            join_data = join_res.json()
            assert join_data["lesson_id"] == lesson_id
            assert join_data["player"]["user_id"] == PEPE_ID
            assert join_data["player"]["display_name"] == "pepe"

            # Verify real `lesson_players` row persisted in Supabase
            player_rows = await players_repo.list_for_lesson(lesson_id)
            assert any(
                r["user_id"] == PEPE_ID and r["display_name"] == "pepe"
                for r in player_rows
            )

            # Joined player can read lesson (from LESSON_STORE AND from Supabase DB) and lesson assets
            read_store = await ac.get(f"/v1/lessons/{lesson_id}", headers=pepe_hdrs)
            assert read_store.status_code == 200
            assert read_store.json()["id"] == lesson_id

            asset_res = await ac.get(
                f"/v1/lessons/{lesson_id}/assets/scenes/0.svg",
                headers=pepe_hdrs,
            )
            assert asset_res.status_code == 200
            assert "left-ventricle" in asset_res.text

            # Also verify DB-backed `GET /v1/lessons/{id}` when `LESSON_STORE` has evicted the lesson
            LESSON_STORE.clear()
            read_db = await ac.get(f"/v1/lessons/{lesson_id}", headers=pepe_hdrs)
            assert read_db.status_code == 200
            assert read_db.json()["title"] == "Inside the Heart"

            # Joined player can obtain a single-use Gradium voice token, call `/agent`, and call `/ask`
            voice_res = await ac.post(
                "/v1/voice/token",
                json={"lesson_id": lesson_id},
                headers=pepe_hdrs,
            )
            assert voice_res.status_code == 200
            assert voice_res.json()["token"] == "gdk_single_use_stub"

            agent_res = await ac.post(
                f"/v1/lessons/{lesson_id}/agent",
                json={"text": "What does the left ventricle do?", "scene_idx": 0, "t": 2.0},
                headers=pepe_hdrs,
            )
            assert agent_res.status_code == 200
            assert "left ventricle" in agent_res.json()["text"].lower()

            ask_res = await ac.post(
                f"/v1/lessons/{lesson_id}/ask",
                json={"question": "continue", "scene_idx": 0, "t": 2.0},
                headers=pepe_hdrs,
            )
            assert ask_res.status_code == 200

            # Joined player answers both checkpoints -> attempts + points_ledger + streak recorded!
            ans1 = await ac.post(
                f"/v1/quiz/{quiz_ids[0]}/answer",
                json={"quiz_id": quiz_ids[0], "answer": "Left atrium", "ms": 1800},
                headers=pepe_hdrs,
            )
            assert ans1.status_code == 200
            assert ans1.json()["correct"] is True
            assert ans1.json()["points_delta"] == 10
            assert ans1.json()["streak"] == 1

            ans2 = await ac.post(
                f"/v1/quiz/{quiz_ids[1]}/answer",
                json={"quiz_id": quiz_ids[1], "answer": "Left ventricle", "ms": 2100},
                headers=pepe_hdrs,
            )
            assert ans2.status_code == 200
            assert ans2.json()["correct"] is True
            assert ans2.json()["points_delta"] == 15  # 10 + 5 streak bonus
            assert ans2.json()["streak"] == 2
            assert ans2.json()["total_points"] == 25

            pepe_attempts = [
                row
                for row in fake.tables.get("attempts", [])
                if row.get("user_id") == PEPE_ID
            ]
            pepe_ledger = [
                row
                for row in fake.tables.get("points_ledger", [])
                if row.get("user_id") == PEPE_ID and row.get("lesson_id") == lesson_id
            ]
            assert len(pepe_attempts) == 2
            assert len(pepe_ledger) == 2
            assert sum(int(r.get("delta", 0)) for r in pepe_ledger) == 25

            me_pts = await ac.get("/v1/me/points", headers=pepe_hdrs)
            assert me_pts.status_code == 200
            assert me_pts.json()["total"] == 25
            assert me_pts.json()["streak"] == 2

            # Leaderboard reflects pepe's rank, points, and streak (`is_me=True` for pepe, `False` for creator)
            lb_pepe = await ac.get(f"/v1/lessons/{lesson_id}/leaderboard", headers=pepe_hdrs)
            assert lb_pepe.status_code == 200
            lb_players = lb_pepe.json()["players"]
            assert len(lb_players) == 1
            assert lb_players[0]["name"] == "pepe"
            assert lb_players[0]["points"] == 25
            assert lb_players[0]["streak"] == 2
            assert lb_players[0]["is_me"] is True

            lb_creator = await ac.get(
                f"/v1/lessons/{lesson_id}/leaderboard",
                headers=creator_hdrs,
            )
            assert lb_creator.status_code == 200
            assert lb_creator.json()["players"][0]["name"] == "pepe"
            assert lb_creator.json()["players"][0]["is_me"] is False

            # Joined player NEVER gets write access to the lesson or share settings
            for method in ("PUT", "PATCH", "DELETE"):
                mut_res = await ac.request(
                    method,
                    f"/v1/lessons/{lesson_id}",
                    json={"title": "Hacked Title"},
                    headers=pepe_hdrs,
                )
                assert mut_res.status_code == 403

            reshare_res = await ac.post(
                f"/v1/lessons/{lesson_id}/share",
                json={"visibility": "public"},
                headers=pepe_hdrs,
            )
            assert reshare_res.status_code == 403


async def test_joined_player_dive_ins_are_private_capped_and_never_mutate_shared_lesson(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Joined players get private dive-ins (cap=2, zero shared Realtime broadcasts, zero DB writes, 404 to others)."""
    fake = FakeSupabaseClient()
    lesson_id, _ = await _seed_db_lesson(
        fake,
        owner_id=CREATOR_ID,
        visibility="unlisted",
        share_slug="heart-shared-slug",
        mirror_in_lesson_store=True,
    )

    hold_jobs = asyncio.Event()
    hold_Jobs_enabled = False

    async def _stub_build_explainer(
        lesson_id: str,
        *,
        source: str = "part",
        question: str | None = None,
        part_key: str | None = None,
        lesson: Lesson | None = None,
        job_id: str | None = None,
        emit_fn: Any = None,
        **kwargs: Any,
    ) -> ExplainerBuildResult:
        if hold_Jobs_enabled:
            await hold_jobs.wait()

        resolved_jid = job_id or "exp-private-1"
        seg = SegmentManifest(
            id=f"seg-private-{resolved_jid}",
            idx=0,
            scene=0,
            start_ms=0,
            duration_ms=4200,
            narration="Private bonus dive into the left ventricle wall.",
            svg=f"/v1/lessons/{lesson_id}/explainers/{resolved_jid}/assets/0.svg",
            status="ready",
        )
        placement = ExplainerPlacement(
            after_segment_id="seg-0",
            at_end=False,
            reason="After scene 0",
        )
        sources = [
            SourceRef(
                id="src-priv-1",
                title="Heart Wall Mechanics",
                url="https://example.org/heart-wall",
                domain="example.org",
            )
        ]
        ready_ev = ExplainerReadyEvent(
            lesson_id=lesson_id,
            job_id=resolved_jid,
            source=source,  # type: ignore[arg-type]
            part_key=part_key or "left-ventricle",
            title="Private Ventricle Dive",
            segments=[seg],
            placement=placement,
            sources=sources,
        )
        if callable(emit_fn):
            await emit_fn(lesson_id, ready_ev)
        return ExplainerBuildResult(
            job_id=resolved_jid,
            lesson_id=lesson_id,
            source=source,  # type: ignore[arg-type]
            part_key=part_key or "left-ventricle",
            title="Private Ventricle Dive",
            summary="Private bonus dive.",
            placement=placement,
            segments=[seg],
            sources=sources,
        )

    monkeypatch.setattr(build_explainer_module, "build_explainer", _stub_build_explainer)

    app = create_app()
    creator_hdrs = _headers(CREATOR_ID, is_anonymous=False)
    pepe_hdrs = _headers(PEPE_ID, is_anonymous=True)
    luna_hdrs = _headers(LUNA_ID, is_anonymous=True)

    with override_async_service_client(fake), capture_emitted_events() as shared_realtime_events:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as ac:
            # Both pepe and luna join the shared lesson
            assert (
                await ac.post(
                    "/v1/play/heart-shared-slug/join",
                    json={"display_name": "pepe"},
                    headers=pepe_hdrs,
                )
            ).status_code == 200
            assert (
                await ac.post(
                    "/v1/play/heart-shared-slug/join",
                    json={"display_name": "luna"},
                    headers=luna_hdrs,
                )
            ).status_code == 200

            shared_realtime_events.clear()

            # 1. Pepe triggers a part dive-in -> 202 Accepted
            create_dive = await ac.post(
                f"/v1/lessons/{lesson_id}/parts/left-ventricle/explainer",
                json={"question": "How thick is the myocardium here?"},
                headers=pepe_hdrs,
            )
            assert create_dive.status_code == 202
            pepe_job_id = create_dive.json()["job_id"]

            # Wait for background job to finish
            for _ in range(30):
                poll = await ac.get(
                    f"/v1/lessons/{lesson_id}/explainers/{pepe_job_id}",
                    headers=pepe_hdrs,
                )
                assert poll.status_code == 200
                if poll.json()["status"] == "ready":
                    break
                await asyncio.sleep(0.02)
            assert poll.json()["status"] == "ready"
            assert poll.json()["title"] == "Private Ventricle Dive"

            # Zero explainer events broadcast on the shared Realtime channel or LESSON_STORE
            assert [
                ev
                for _ch, ev in shared_realtime_events
                if str(ev.get("type", "")).startswith("explainer.")
            ] == []
            store_rec = LESSON_STORE.get(lesson_id)
            assert store_rec is not None
            assert len(store_rec.lesson.segments) == 2  # Creator's lesson untouched!
            assert len(PLAYER_ACCESS_STATE.get_private_events(PEPE_ID, lesson_id)) >= 1

            # Creator's DB segments untouched as well
            assert len(fake.tables.get("segments", [])) == 2

            # 2. Pepe sees their private bonus segment on `GET /v1/lessons/{id}`,
            #    while Luna and the Creator do NOT see it AND get `404` on Pepe's `job_id`!
            pepe_lesson = (await ac.get(f"/v1/lessons/{lesson_id}", headers=pepe_hdrs)).json()
            luna_lesson = (await ac.get(f"/v1/lessons/{lesson_id}", headers=luna_hdrs)).json()
            creator_lesson = (await ac.get(f"/v1/lessons/{lesson_id}", headers=creator_hdrs)).json()

            assert len(pepe_lesson["segments"]) == 3
            assert any("Private bonus dive" in s["narration"] for s in pepe_lesson["segments"])
            assert len(luna_lesson["segments"]) == 2
            assert len(creator_lesson["segments"]) == 2

            luna_poll = await ac.get(
                f"/v1/lessons/{lesson_id}/explainers/{pepe_job_id}",
                headers=luna_hdrs,
            )
            creator_poll = await ac.get(
                f"/v1/lessons/{lesson_id}/explainers/{pepe_job_id}",
                headers=creator_hdrs,
            )
            assert luna_poll.status_code == 404
            assert creator_poll.status_code == 404

            # 3. Per-learner cap (max 2 concurrent dive-in renders) applies to joined players independently
            hold_Jobs_enabled = True
            r1 = await ac.post(
                f"/v1/lessons/{lesson_id}/parts/left-ventricle/explainer",
                json={"question": "First concurrent dive"},
                headers=pepe_hdrs,
            )
            r2 = await ac.post(
                f"/v1/lessons/{lesson_id}/parts/left-atrium/explainer",
                json={"question": "Second concurrent dive"},
                headers=pepe_hdrs,
            )
            r3 = await ac.post(
                f"/v1/lessons/{lesson_id}/parts/left-ventricle/explainer",
                json={"question": "Third concurrent dive over cap"},
                headers=pepe_hdrs,
            )
            assert r1.status_code == 202
            assert r2.status_code == 202
            assert r3.status_code == 429
            assert r3.json()["error"]["code"] == "too_many_explainers"

            # Meanwhile Luna has her own independent cap and is NOT blocked by Pepe's 2 in-flight jobs!
            luna_dive = await ac.post(
                f"/v1/lessons/{lesson_id}/parts/left-ventricle/explainer",
                json={"question": "Luna's own dive"},
                headers=luna_hdrs,
            )
            assert luna_dive.status_code == 202

            hold_jobs.set()


async def test_voice_token_requires_lesson_id_and_fails_closed_for_non_dev_users(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Non-dev `POST /v1/voice/token` requires `lesson_id` and fails closed on unknown IDs or DB errors."""
    fake = FakeSupabaseClient()
    lesson_id, _ = await _seed_db_lesson(
        fake,
        owner_id=CREATOR_ID,
        visibility="unlisted",
        share_slug="heart-voice-guard",
        mirror_in_lesson_store=False,
    )

    app = create_app()
    app.dependency_overrides[voice_router.get_gradium_service] = _StubVoiceTokenGradiumService
    pepe_hdrs = _headers(PEPE_ID, is_anonymous=True)

    with override_async_service_client(fake):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as ac:
            # 1. Missing or blank lesson_id -> 400 lesson_id_required
            no_body = await ac.post("/v1/voice/token", headers=pepe_hdrs)
            assert no_body.status_code == 400
            assert no_body.json()["error"]["code"] == "lesson_id_required"

            blank_lid = await ac.post(
                "/v1/voice/token",
                json={"lesson_id": "   "},
                headers=pepe_hdrs,
            )
            assert blank_lid.status_code == 400
            assert blank_lid.json()["error"]["code"] == "lesson_id_required"

            # 2. Control characters / traversal -> 400 invalid_lesson_id
            ctrl_lid = await ac.post(
                "/v1/voice/token",
                json={"lesson_id": "demo-heart\r\nFORGED=1"},
                headers=pepe_hdrs,
            )
            assert ctrl_lid.status_code == 400
            assert ctrl_lid.json()["error"]["code"] == "invalid_lesson_id"

            # 3. Unknown non-UUID or unknown UUID -> 404 lesson_not_found
            unknown_slug = await ac.post(
                "/v1/voice/token",
                json={"lesson_id": "nonexistent-lesson"},
                headers=pepe_hdrs,
            )
            assert unknown_slug.status_code == 404
            assert unknown_slug.json()["error"]["code"] == "lesson_not_found"

            unknown_uuid = await ac.post(
                "/v1/voice/token",
                json={"lesson_id": "99999999-9999-4999-8999-999999999999"},
                headers=pepe_hdrs,
            )
            assert unknown_uuid.status_code == 404
            assert unknown_uuid.json()["error"]["code"] == "lesson_not_found"

            # 4. Enabled demo lesson succeeds, unless FLAG_DEMO_CACHE=off
            demo_ok = await ac.post(
                "/v1/voice/token",
                json={"lesson_id": "demo-heart"},
                headers=pepe_hdrs,
            )
            assert demo_ok.status_code == 200
            assert demo_ok.json()["token"] == "gdk_single_use_stub"

            monkeypatch.setenv("FLAG_DEMO_CACHE", "off")
            demo_off = await ac.post(
                "/v1/voice/token",
                json={"lesson_id": "demo-heart"},
                headers=pepe_hdrs,
            )
            assert demo_off.status_code == 404
            monkeypatch.delenv("FLAG_DEMO_CACHE", raising=False)

            # 5. Joined player succeeds normally, then fails closed (503) if DB lookup raises
            assert (
                await ac.post(
                    "/v1/play/heart-voice-guard/join",
                    json={"display_name": "pepe"},
                    headers=pepe_hdrs,
                )
            ).status_code == 200

            joined_ok = await ac.post(
                "/v1/voice/token",
                json={"lesson_id": lesson_id},
                headers=pepe_hdrs,
            )
            assert joined_ok.status_code == 200

            async def _broken_get_row(_lid: str, **_kw: Any) -> dict[str, Any] | None:
                raise RuntimeError("simulated supabase connection failure")

            monkeypatch.setattr(lessons_repo, "get_row", _broken_get_row)
            db_fail = await ac.post(
                "/v1/voice/token",
                json={"lesson_id": lesson_id},
                headers=pepe_hdrs,
            )
            assert db_fail.status_code == 503
            assert db_fail.json()["error"]["code"] == "lesson_lookup_failed"


async def test_private_dive_in_fallback_enforces_owner_after_in_memory_map_eviction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Evicting `_private_jobs` falls back to job-state `owner_user_id` without leaking private dive-ins."""
    from app.core.jobs import get_job
    from app.jobs.build_explainer import (
        get_explainer_job_access_meta,
        store_local_explainer_asset,
    )
    from app.services.supabase import jobs as jobs_repo

    fake = FakeSupabaseClient()
    lesson_id, _ = await _seed_db_lesson(
        fake,
        owner_id=CREATOR_ID,
        visibility="unlisted",
        share_slug="heart-eviction-slug",
        mirror_in_lesson_store=True,
    )

    async def _stub_build_explainer(
        lesson_id: str,
        *,
        source: str = "part",
        part_key: str | None = None,
        job_id: str | None = None,
        user_id: str | None = None,
        **kwargs: Any,
    ) -> ExplainerBuildResult:
        resolved_jid = job_id or "exp-evict-1"
        store_local_explainer_asset(
            lesson_id,
            resolved_jid,
            "0.svg",
            b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="30"/></svg>',
            "image/svg+xml",
        )
        seg = SegmentManifest(
            id=f"seg-evict-{resolved_jid}",
            idx=0,
            scene=0,
            start_ms=0,
            duration_ms=3500,
            narration="Private dive-in surviving _private_jobs eviction.",
            svg=f"/v1/lessons/{lesson_id}/explainers/{resolved_jid}/assets/0.svg",
            status="ready",
        )
        return ExplainerBuildResult(
            job_id=resolved_jid,
            lesson_id=lesson_id,
            source=source,  # type: ignore[arg-type]
            part_key=part_key or "left-ventricle",
            title="Eviction-Safe Private Dive",
            summary="Private bonus dive.",
            placement=ExplainerPlacement(after_segment_id="seg-0", at_end=False, reason="After scene 0"),
            segments=[seg],
            owner_user_id=user_id,
            private_overlay=True,
        )

    monkeypatch.setattr(build_explainer_module, "build_explainer", _stub_build_explainer)

    app = create_app()
    creator_hdrs = _headers(CREATOR_ID, is_anonymous=False)
    pepe_hdrs = _headers(PEPE_ID, is_anonymous=True)
    luna_hdrs = _headers(LUNA_ID, is_anonymous=True)

    with override_async_service_client(fake):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as ac:
            assert (
                await ac.post(
                    "/v1/play/heart-eviction-slug/join",
                    json={"display_name": "pepe"},
                    headers=pepe_hdrs,
                )
            ).status_code == 200
            assert (
                await ac.post(
                    "/v1/play/heart-eviction-slug/join",
                    json={"display_name": "luna"},
                    headers=luna_hdrs,
                )
            ).status_code == 200

            dive_res = await ac.post(
                f"/v1/lessons/{lesson_id}/parts/left-ventricle/explainer",
                json={"question": "Why is the wall thicker?"},
                headers=pepe_hdrs,
            )
            assert dive_res.status_code == 202
            pepe_job_id = dive_res.json()["job_id"]

            live_job = get_job(pepe_job_id)
            assert live_job is not None
            await live_job.wait()
            assert live_job.owner_user_id == PEPE_ID
            assert live_job.private_overlay is True
            assert await get_explainer_job_access_meta(lesson_id, pepe_job_id) == (PEPE_ID, True)

            # Asset GET route deliberately works without Bearer auth (`<img>` loads without Authorization header)
            unauth_asset = await ac.get(
                f"/v1/lessons/{lesson_id}/explainers/{pepe_job_id}/assets/0.svg"
            )
            assert unauth_asset.status_code == 200
            assert "<svg" in unauth_asset.text

            # 1. Evict PLAYER_ACCESS_STATE (`>30 min` / `>2048 jobs`) so `explainer.py` hits shared fallback
            PLAYER_ACCESS_STATE.clear()
            assert PLAYER_ACCESS_STATE.get_private_job(lesson_id, pepe_job_id) is None

            pepe_fallback = await ac.get(
                f"/v1/lessons/{lesson_id}/explainers/{pepe_job_id}",
                headers=pepe_hdrs,
            )
            assert pepe_fallback.status_code == 200
            assert pepe_fallback.json()["status"] == "ready"
            assert pepe_fallback.json()["title"] == "Eviction-Safe Private Dive"

            luna_fallback = await ac.get(
                f"/v1/lessons/{lesson_id}/explainers/{pepe_job_id}",
                headers=luna_hdrs,
            )
            creator_fallback = await ac.get(
                f"/v1/lessons/{lesson_id}/explainers/{pepe_job_id}",
                headers=creator_hdrs,
            )
            assert luna_fallback.status_code == 404
            assert creator_fallback.status_code == 404

            # 2. Also verify DB `jobs` row fallback when all in-memory job caches are cold
            db_job_id = "88888888-8888-4888-8888-888888888888"
            await jobs_repo.create(
                lesson_id=lesson_id,
                kind="build_explainer",
                status="running",
                stage="planning",
                pct=20,
                input_data={
                    "source": "part",
                    "part_key": "left-atrium",
                    "owner_user_id": PEPE_ID,
                    "private_overlay": True,
                },
                job_id=db_job_id,
            )
            reset_explainer_state()
            job_runner.clear()

            pepe_db_poll = await ac.get(
                f"/v1/lessons/{lesson_id}/explainers/{db_job_id}",
                headers=pepe_hdrs,
            )
            luna_db_poll = await ac.get(
                f"/v1/lessons/{lesson_id}/explainers/{db_job_id}",
                headers=luna_hdrs,
            )
            creator_db_poll = await ac.get(
                f"/v1/lessons/{lesson_id}/explainers/{db_job_id}",
                headers=creator_hdrs,
            )
            assert pepe_db_poll.status_code == 200
            assert pepe_db_poll.json()["part_key"] == "left-atrium"
            assert luna_db_poll.status_code == 404
            assert creator_db_poll.status_code == 404


async def test_joined_player_lookup_queries_single_lesson_user_row_instead_of_listing_all(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`has_player_joined_lesson` queries the single `(lesson_id, user_id)` row and never calls `list_for_lesson`."""
    fake = FakeSupabaseClient()
    lesson_id, quiz_ids = await _seed_db_lesson(
        fake,
        owner_id=CREATOR_ID,
        visibility="unlisted",
        share_slug="heart-single-row-lookup",
        mirror_in_lesson_store=False,
    )

    app = create_app()
    app.dependency_overrides[voice_router.get_gradium_service] = _StubVoiceTokenGradiumService
    pepe_hdrs = _headers(PEPE_ID, is_anonymous=True)
    luna_hdrs = _headers(LUNA_ID, is_anonymous=True)
    stranger_hdrs = _headers(STRANGER_ID, is_anonymous=True)

    with override_async_service_client(fake):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as ac:
            assert (
                await ac.post(
                    "/v1/play/heart-single-row-lookup/join",
                    json={"display_name": "pepe"},
                    headers=pepe_hdrs,
                )
            ).status_code == 200
            assert (
                await ac.post(
                    "/v1/play/heart-single-row-lookup/join",
                    json={"display_name": "luna"},
                    headers=luna_hdrs,
                )
            ).status_code == 200

            clear_player_access_state()

            get_player_calls: list[tuple[str, str]] = []
            orig_get_player = players_repo.get_player

            async def _spy_get_player(
                lid: str,
                uid: str,
                *,
                include_hidden: bool = True,
                client: Any | None = None,
            ) -> dict[str, Any] | None:
                get_player_calls.append((lid, uid))
                return await orig_get_player(
                    lid,
                    uid,
                    include_hidden=include_hidden,
                    client=client,
                )

            async def _forbid_list_for_lesson(*_args: Any, **_kwargs: Any) -> list[dict[str, Any]]:
                raise AssertionError("list_for_lesson must not be called for single-player membership checks")

            monkeypatch.setattr(players_repo, "get_player", _spy_get_player)
            monkeypatch.setattr(players_repo, "list_for_lesson", _forbid_list_for_lesson)

            assert (await ac.get(f"/v1/lessons/{lesson_id}", headers=pepe_hdrs)).status_code == 200
            assert (
                await ac.post("/v1/voice/token", json={"lesson_id": lesson_id}, headers=pepe_hdrs)
            ).status_code == 200
            assert (
                await ac.post(
                    f"/v1/quiz/{quiz_ids[0]}/answer",
                    json={"quiz_id": quiz_ids[0], "answer": "Left atrium", "ms": 1200},
                    headers=pepe_hdrs,
                )
            ).status_code == 200
            assert (await ac.get(f"/v1/lessons/{lesson_id}", headers=stranger_hdrs)).status_code == 403

            assert (lesson_id, PEPE_ID) in get_player_calls
            assert (lesson_id, STRANGER_ID) in get_player_calls
