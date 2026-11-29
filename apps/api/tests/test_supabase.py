"""Unit, wire-protocol, and optional live integration tests for `app.services.supabase` & `/v1/uploads/sign`.

Offline tests run with `SUPABASE_URL` unset (using both real `supabase.AsyncClient` over
`httpx.MockTransport` and an in-memory table/storage double). Live integration tests run
automatically when `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are exported (e.g. `supabase start`).
"""
from __future__ import annotations

import json
import logging
import os
import time
import uuid
from dataclasses import dataclass
from typing import Any

import httpx
import jwt
import pytest
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError as PostgrestAPIError

from app.core.config import (
    FLAG_NAMES,
    SecretRedactingFilter,
    get_settings,
    install_secret_log_filter,
    redact_secrets,
)
from app.main import create_app
from app.models.events import (
    ExplainerFailedEvent,
    ExplainerPlacement,
    ExplainerReadyEvent,
    JobFailedEvent,
    JobProgressEvent,
    LeaderboardUpdatedEvent,
    LessonReadyEvent,
    SceneReadyEvent,
    SegmentBuildingEvent,
    SegmentReadyEvent,
    StoryReadyEvent,
)
from app.models.lessons import Lesson, SegmentManifest
from app.models.uploads import (
    MAX_AUDIO_BYTES,
    MAX_IMAGE_BYTES,
    MAX_PDF_BYTES,
    UploadSignResponse,
)
from app.services.supabase import (
    ASSETS_BUCKET,
    UPLOADS_BUCKET,
    SupabaseError,
    SupabaseNotConfiguredError,
    capture_emitted_events,
    create_async_service_client,
    create_service_client,
    download_asset,
    download_upload,
    emit,
    ensure_profile,
    get_async_service_client,
    get_service_client,
    jobs,
    lesson_channel_topic,
    lessons,
    override_async_service_client,
    players,
    points,
    reset_supabase_clients,
    sanitize_filename,
    segments,
    sign_asset_url,
    sign_asset_urls,
    sign_upload,
    sources,
    translate_supabase_error,
    upload_asset,
    uploads,
)

LIVE_SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip()
LIVE_SUPABASE_SERVICE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
HAS_LIVE_SUPABASE = bool(LIVE_SUPABASE_URL and LIVE_SUPABASE_SERVICE_KEY)

# Placeholder key for offline tests (never a real secret or service_role JWT).
FAKE_SERVICE_KEY = "unit-test-placeholder-supabase-key"
FAKE_SUPABASE_URL = "https://wonderdive-test.supabase.co"

_ENV_KEYS_TO_CLEAR = (
    "SUPABASE_PROJECT_REF",
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_DB_PASSWORD",
    "SUPABASE_JWT_SECRET",
    *FLAG_NAMES,
)


@pytest.fixture(autouse=True)
def _clean_supabase_test_state(monkeypatch: pytest.MonkeyPatch) -> Any:
    for key in _ENV_KEYS_TO_CLEAR:
        monkeypatch.delenv(key, raising=False)
    reset_supabase_clients()
    yield
    reset_supabase_clients()


# ── In-memory Supabase fake for multi-table repository & route tests ─────────────────────────────────────────


@dataclass
class _FakeResult:
    data: Any


class _FakeQueryBuilder:
    def __init__(self, store: "FakeSupabaseClient", table_name: str) -> None:
        self._store = store
        self._table = table_name
        self._op = "select"
        self._payload: Any = None
        self._on_conflict: str | None = None
        self._filters: list[Any] = []
        self._order_col: str | None = None
        self._order_desc = False
        self._limit: int | None = None

    def select(self, *_cols: str) -> "_FakeQueryBuilder":
        self._op = "select"
        return self

    def insert(self, payload: Any) -> "_FakeQueryBuilder":
        self._op = "insert"
        self._payload = payload
        return self

    def upsert(self, payload: Any, *, on_conflict: str | None = None) -> "_FakeQueryBuilder":
        self._op = "upsert"
        self._payload = payload
        self._on_conflict = on_conflict
        return self

    def update(self, payload: dict[str, Any]) -> "_FakeQueryBuilder":
        self._op = "update"
        self._payload = dict(payload)
        return self

    def delete(self) -> "_FakeQueryBuilder":
        self._op = "delete"
        return self

    def eq(self, col: str, val: Any) -> "_FakeQueryBuilder":
        self._filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col: str, vals: list[Any]) -> "_FakeQueryBuilder":
        allowed = set(vals)
        self._filters.append(lambda r: r.get(col) in allowed)
        return self

    def is_(self, col: str, val: str) -> "_FakeQueryBuilder":
        if val == "null":
            self._filters.append(lambda r: r.get(col) is None)
        return self

    def order(self, col: str, *, desc: bool = False) -> "_FakeQueryBuilder":
        self._order_col = col
        self._order_desc = desc
        return self

    def limit(self, count: int) -> "_FakeQueryBuilder":
        self._limit = count
        return self

    async def execute(self) -> _FakeResult:
        rows = self._store.tables.setdefault(self._table, [])

        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted: list[dict[str, Any]] = []
            for raw in items:
                row = self._store.prepare_row(self._table, dict(raw))
                rows.append(row)
                inserted.append(dict(row))
            return _FakeResult(inserted)

        if self._op == "upsert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            conflict_cols = [
                c.strip() for c in (self._on_conflict or "id").split(",") if c.strip()
            ]
            out: list[dict[str, Any]] = []
            for raw in items:
                incoming = dict(raw)
                match = next(
                    (
                        existing
                        for existing in rows
                        if all(existing.get(c) == incoming.get(c) for c in conflict_cols)
                    ),
                    None,
                )
                if match is not None:
                    match.update(incoming)
                    self._store.sync_triggers(self._table, match)
                    out.append(dict(match))
                else:
                    row = self._store.prepare_row(self._table, incoming)
                    rows.append(row)
                    out.append(dict(row))
            return _FakeResult(out)

        if self._table == "leaderboard":
            source_rows = self._store.compute_leaderboard_view()
        else:
            source_rows = list(rows)

        matched = [r for r in source_rows if all(pred(r) for pred in self._filters)]

        if self._op == "update":
            updated: list[dict[str, Any]] = []
            for r in matched:
                r.update(self._payload)
                self._store.sync_triggers(self._table, r)
                updated.append(dict(r))
            return _FakeResult(updated)

        if self._op == "delete":
            kept = [r for r in rows if r not in matched]
            self._store.tables[self._table] = kept
            return _FakeResult([dict(r) for r in matched])

        if self._order_col is not None:
            col = self._order_col
            matched.sort(key=lambda r: (r.get(col) is None, r.get(col)), reverse=self._order_desc)
        if self._limit is not None:
            matched = matched[: self._limit]
        return _FakeResult([dict(r) for r in matched])


class _FakeStorageBucket:
    def __init__(self, store: "FakeSupabaseClient", bucket_id: str) -> None:
        self._store = store
        self._bucket = bucket_id

    async def create_signed_upload_url(self, path: str) -> dict[str, str]:
        self._store.signed_upload_calls.append((self._bucket, path))
        url = f"{FAKE_SUPABASE_URL}/storage/v1/object/upload/sign/{self._bucket}/{path}?token=upl-tok"
        return {
            "signed_url": url,
            "signedUrl": url,
            "token": "upl-tok",
            "path": path,
        }

    async def create_signed_url(self, path: str, expires_in: int) -> dict[str, str]:
        self._store.signed_read_calls.append((self._bucket, [path], expires_in))
        url = f"{FAKE_SUPABASE_URL}/storage/v1/object/sign/{self._bucket}/{path}?token=read-{expires_in}"
        return {"signedURL": url, "signedUrl": url}

    async def create_signed_urls(
        self, paths: list[str], expires_in: int
    ) -> list[dict[str, str | None]]:
        self._store.signed_read_calls.append((self._bucket, list(paths), expires_in))
        return [
            {
                "error": None,
                "path": p,
                "signedURL": f"{FAKE_SUPABASE_URL}/storage/v1/object/sign/{self._bucket}/{p}?token=batch-{expires_in}",
                "signedUrl": f"{FAKE_SUPABASE_URL}/storage/v1/object/sign/{self._bucket}/{p}?token=batch-{expires_in}",
            }
            for p in paths
        ]

    async def upload(
        self, path: str, data: bytes, file_options: dict[str, str] | None = None
    ) -> dict[str, str]:
        self._store.objects[(self._bucket, path)] = (bytes(data), dict(file_options or {}))
        return {"Key": f"{self._bucket}/{path}"}

    async def download(self, path: str) -> bytes:
        entry = self._store.objects.get((self._bucket, path))
        if entry is None:
            raise SupabaseError("storage_not_found", f"Object {path} not found.", status=404)
        return entry[0]


class _FakeStorageRoot:
    def __init__(self, store: "FakeSupabaseClient") -> None:
        self._store = store

    def from_(self, bucket_id: str) -> _FakeStorageBucket:
        return _FakeStorageBucket(self._store, bucket_id)


class _FakeAuthAdmin:
    def __init__(self, store: "FakeSupabaseClient") -> None:
        self._store = store

    async def create_user(self, attrs: dict[str, Any]) -> dict[str, Any]:
        uid = str(attrs["id"])
        meta = attrs.get("user_metadata") or {}
        profiles = self._store.tables.setdefault("profiles", [])
        if not any(p.get("id") == uid for p in profiles):
            profiles.append(
                {
                    "id": uid,
                    "display_name": meta.get("display_name"),
                    "audience": meta.get("audience", "teen"),
                }
            )
        return {"id": uid}


class _FakeAuth:
    def __init__(self, store: "FakeSupabaseClient") -> None:
        self.admin = _FakeAuthAdmin(store)


class FakeSupabaseClient:
    """Deterministic in-memory stand-in mirroring `supabase/migrations/*.sql` triggers & views."""

    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {}
        self.objects: dict[tuple[str, str], tuple[bytes, dict[str, str]]] = {}
        self.signed_upload_calls: list[tuple[str, str]] = []
        self.signed_read_calls: list[tuple[str, list[str], int]] = []
        self._seq = 0
        self.storage = _FakeStorageRoot(self)
        self.auth = _FakeAuth(self)

    def table(self, name: str) -> _FakeQueryBuilder:
        return _FakeQueryBuilder(self, name)

    def prepare_row(self, table: str, row: dict[str, Any]) -> dict[str, Any]:
        self._seq += 1
        if table != "lesson_players" and "id" not in row:
            row["id"] = str(uuid.uuid4())
        if "created_at" not in row and table != "lesson_players":
            row["created_at"] = f"2026-11-28T18:00:{self._seq:02d}Z"
        if table == "lesson_players" and "joined_at" not in row:
            row["joined_at"] = f"2026-11-28T18:00:{self._seq:02d}Z"
        self.sync_triggers(table, row)
        return row

    def sync_triggers(self, table: str, row: dict[str, Any]) -> None:
        # Mirror `trg_segments_sync_lesson_id` from `20261128000100_schema.sql`
        if table == "segments":
            scene = next(
                (s for s in self.tables.get("scenes", []) if s.get("id") == row.get("scene_id")),
                None,
            )
            if scene is not None:
                row["lesson_id"] = scene["lesson_id"]

    def compute_leaderboard_view(self) -> list[dict[str, Any]]:
        """Mirror `public.leaderboard` view (`20261128000200_rls_and_views.sql`)."""
        ledger = self.tables.get("points_ledger", [])
        lp_rows = self.tables.get("lesson_players", [])
        quizzes_rows = self.tables.get("quizzes", [])
        attempts_rows = self.tables.get("attempts", [])

        lesson_ids = {r["lesson_id"] for r in lp_rows} | {r["lesson_id"] for r in ledger}
        out: list[dict[str, Any]] = []

        for lid in lesson_ids:
            hidden_users = {
                r["user_id"]
                for r in lp_rows
                if r.get("lesson_id") == lid and bool(r.get("hidden"))
            }
            participants: dict[str, dict[str, Any]] = {}
            for r in lp_rows:
                if r.get("lesson_id") == lid and not r.get("hidden"):
                    participants[r["user_id"]] = {
                        "display_name": r["display_name"],
                        "joined_at": r.get("joined_at", ""),
                    }
            for r in ledger:
                uid = r["user_id"]
                if r.get("lesson_id") == lid and uid not in participants and uid not in hidden_users:
                    participants[uid] = {
                        "display_name": "Player",
                        "joined_at": r.get("created_at", ""),
                    }

            lesson_quiz_ids = {q["id"] for q in quizzes_rows if q.get("lesson_id") == lid}

            scored: list[dict[str, Any]] = []
            for uid, pinfo in participants.items():
                u_ledger = [
                    r for r in ledger if r.get("lesson_id") == lid and r.get("user_id") == uid
                ]
                pts = sum(int(r.get("delta", 0)) for r in u_ledger)
                last_scored = max((r.get("created_at", "") for r in u_ledger), default=None)
                tie_at = (last_scored or pinfo["joined_at"]) if pts > 0 else pinfo["joined_at"]

                u_attempts = sorted(
                    [
                        a
                        for a in attempts_rows
                        if a.get("user_id") == uid and a.get("quiz_id") in lesson_quiz_ids
                    ],
                    key=lambda a: a.get("created_at", ""),
                    reverse=True,
                )
                streak = 0
                for att in u_attempts:
                    if att.get("correct"):
                        streak += 1
                    else:
                        break

                scored.append(
                    {
                        "lesson_id": lid,
                        "user_id": uid,
                        "display_name": pinfo["display_name"],
                        "total_points": pts,
                        "points": pts,
                        "streak": streak,
                        "joined_at": pinfo["joined_at"],
                        "tie_at": tie_at,
                    }
                )

            scored.sort(key=lambda s: (-s["total_points"], s["tie_at"], s["joined_at"], s["user_id"]))
            for idx, item in enumerate(scored, start=1):
                item["rank"] = idx
                out.append(item)

        return out


# ── 1. Service-role client & secret non-leakage ──────────────────────────────────────────────────────────────


async def test_client_requires_credentials_lazily_and_caches_per_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(SupabaseNotConfiguredError) as exc_info:
        get_service_client()
    assert exc_info.value.status == 503
    assert exc_info.value.code == "supabase_not_configured"

    with pytest.raises(SupabaseNotConfiguredError):
        await get_async_service_client()

    monkeypatch.setenv("SUPABASE_URL", "ftp://invalid.example.com")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", FAKE_SERVICE_KEY)
    with pytest.raises(SupabaseError) as bad_url:
        get_service_client()
    assert bad_url.value.code == "supabase_invalid_url"

    monkeypatch.setenv("SUPABASE_URL", FAKE_SUPABASE_URL)
    sync_1 = get_service_client()
    sync_2 = get_service_client()
    assert sync_1 is sync_2

    async_1 = await get_async_service_client()
    async_2 = await get_async_service_client()
    assert async_1 is async_2

    reset_supabase_clients()
    assert get_service_client() is not sync_1


def test_supabase_errors_never_leak_service_role_key(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    secret_key = "sb-secret-service-role-9999-do-not-leak"
    monkeypatch.setenv("SUPABASE_URL", FAKE_SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", secret_key)
    install_secret_log_filter()

    pg_err = PostgrestAPIError(
        {
            "message": f"Auth failed with key {secret_key}",
            "code": "23505",
            "hint": None,
            "details": None,
        }
    )
    translated = translate_supabase_error(pg_err)
    assert translated.status == 409
    assert translated.code == "conflict"
    assert secret_key not in translated.message
    assert secret_key not in repr(translated)
    assert "[REDACTED]" in translated.message

    assert any(isinstance(f, SecretRedactingFilter) for f in logging.getLogger().filters)
    redacted_failure = redact_secrets(f"Failure {secret_key}")
    assert secret_key not in redacted_failure
    assert redacted_failure == "Failure [REDACTED]"
    assert all(secret_key not in rec.getMessage() for rec in caplog.records)


# ── 2. POST /v1/uploads/sign router, MIME allow-list, size caps, auth & flags ────────────────────────────────


def test_uploads_sign_autodiscovered_and_enforces_limits_and_flags(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake = FakeSupabaseClient()
    app = create_app()
    assert "app.routers.uploads" in app.state.mounted_routers

    with override_async_service_client(fake), TestClient(app) as client:
        schema = client.get("/openapi.json").json()
        assert "/v1/uploads/sign" in schema["paths"]

        # Valid image (<= 10 MB), PDF (<= 20 MB), and audio (<= 25 MB)
        valid_cases = [
            ("diagram.png", "image/png", MAX_IMAGE_BYTES),
            ("photo.webp", "image/webp", 2 * 1024 * 1024),
            ("lecture-notes.pdf", "application/pdf", MAX_PDF_BYTES),
            ("voice-memo.mp3", "audio/mpeg", MAX_AUDIO_BYTES),
            ("question.ogg", "audio/ogg", 512_000),
        ]
        for filename, mime, size in valid_cases:
            res = client.post(
                "/v1/uploads/sign",
                json={"filename": filename, "mime": mime, "bytes": size},
            )
            assert res.status_code == 200, res.text
            model = UploadSignResponse.model_validate(res.json())
            assert model.path.startswith("uploads/00000000-0000-0000-0000-000000000000/")
            assert model.upload_id in model.path
            assert "/storage/v1/object/upload/sign/uploads/" in model.signed_url
            assert model.expires_in == 7200

        assert len(fake.tables["uploads"]) == len(valid_cases)

        # Path traversal attempt in filename is sanitized cleanly inside uploads/<user>/<upload_id>/
        trav = client.post(
            "/v1/uploads/sign",
            json={"filename": "../../etc/passwd..png", "mime": "image/png", "bytes": 1024},
        )
        assert trav.status_code == 200
        trav_body = trav.json()
        assert ".." not in trav_body["path"].split("/")
        assert trav_body["path"].endswith("/passwd__png.png") or trav_body["path"].endswith("/passwd_.png") or trav_body["path"].endswith(".png")
        assert trav_body["path"].count("/") == 3  # uploads/<user>/<upload_id>/<file>

        # Per-kind size limit violations -> 422 validation_error
        oversize_cases = [
            ("big.png", "image/png", MAX_IMAGE_BYTES + 1),
            ("big.pdf", "application/pdf", MAX_PDF_BYTES + 1),
            ("big.wav", "audio/wav", MAX_AUDIO_BYTES + 1),
            ("empty.png", "image/png", 0),
        ]
        for filename, mime, size in oversize_cases:
            bad = client.post(
                "/v1/uploads/sign",
                json={"filename": filename, "mime": mime, "bytes": size},
            )
            assert bad.status_code == 422
            assert bad.json()["error"]["code"] == "validation_error"

        # Disallowed MIME types (e.g. SVG upload, HTML, executable) -> 422 validation_error
        for bad_mime in ("image/svg+xml", "text/html", "application/x-sh", "video/mp4"):
            bad = client.post(
                "/v1/uploads/sign",
                json={"filename": "payload.svg", "mime": bad_mime, "bytes": 1024},
            )
            assert bad.status_code == 422
            assert bad.json()["error"]["code"] == "validation_error"

        # Feature flag `FLAG_UPLOAD_AUDIO=off` blocks audio while keeping images/PDF enabled
        monkeypatch.setenv("FLAG_UPLOAD_AUDIO", "off")
        blocked_audio = client.post(
            "/v1/uploads/sign",
            json={"filename": "note.wav", "mime": "audio/wav", "bytes": 4096},
        )
        assert blocked_audio.status_code == 403
        assert blocked_audio.json()["error"]["code"] == "audio_uploads_disabled"

        still_ok_pdf = client.post(
            "/v1/uploads/sign",
            json={"filename": "slides.pdf", "mime": "application/pdf", "bytes": 4096},
        )
        assert still_ok_pdf.status_code == 200

        # Feature flag `FLAG_UPLOADS=off` blocks all uploads
        monkeypatch.setenv("FLAG_UPLOADS", "off")
        blocked_all = client.post(
            "/v1/uploads/sign",
            json={"filename": "slides.pdf", "mime": "application/pdf", "bytes": 4096},
        )
        assert blocked_all.status_code == 403
        assert blocked_all.json()["error"]["code"] == "uploads_disabled"


def test_uploads_sign_scopes_path_to_authenticated_supabase_jwt_user(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    jwt_secret = "jwt-signing-secret-for-upload-tests-32b"
    monkeypatch.setenv("SUPABASE_JWT_SECRET", jwt_secret)

    user_id = "11111111-1111-4111-8111-111111111101"
    fake = FakeSupabaseClient()
    fake.tables["profiles"] = [{"id": user_id, "display_name": "Ada", "audience": "teen"}]

    token = jwt.encode(
        {
            "sub": user_id,
            "aud": "authenticated",
            "role": "authenticated",
            "exp": int(time.time()) + 300,
        },
        jwt_secret,
        algorithm="HS256",
    )

    app = create_app()
    with override_async_service_client(fake), TestClient(app) as client:
        unauth = client.post(
            "/v1/uploads/sign",
            json={"filename": "notes.pdf", "mime": "application/pdf", "bytes": 2048},
        )
        assert unauth.status_code == 401

        authed = client.post(
            "/v1/uploads/sign",
            headers={"Authorization": f"Bearer {token}"},
            json={"filename": "heart notes (final).pdf", "mime": "application/pdf", "bytes": 2048},
        )
        assert authed.status_code == 200
        body = authed.json()
        assert body["path"].startswith(f"uploads/{user_id}/")
        assert body["path"].endswith("/heart_notes_final.pdf")
        assert fake.tables["uploads"][0]["owner_id"] == user_id


async def test_direct_sign_upload_service_validation_and_filename_sanitization() -> None:
    fake = FakeSupabaseClient()

    assert sanitize_filename("..\\..\\evil\x00name?.png", mime="image/png") == "evilname.png"
    assert sanitize_filename("...", mime="application/pdf") == "upload.pdf"
    assert sanitize_filename("recording", mime="audio/mpeg") == "recording.mp3"

    with pytest.raises(SupabaseError) as bad_mime:
        await sign_upload(
            user_id="user-1",
            filename="bad.exe",
            mime="application/octet-stream",
            bytes_size=100,
            client=fake,
        )
    assert bad_mime.value.status == 415
    assert bad_mime.value.code == "unsupported_media_type"

    with pytest.raises(SupabaseError) as too_big:
        await sign_upload(
            user_id="user-1",
            filename="huge.jpg",
            mime="image/jpeg",
            bytes_size=MAX_IMAGE_BYTES + 1,
            client=fake,
        )
    assert too_big.value.status == 413
    assert too_big.value.code == "payload_too_large"


# ── 3. Real `supabase.AsyncClient` wire-protocol test over `httpx.MockTransport` ─────────────────────────────


async def test_wire_protocol_with_real_supabase_async_client_and_mock_transport() -> None:
    seen_requests: list[tuple[str, str, dict[str, Any] | None]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        assert req.headers.get("apikey") == FAKE_SERVICE_KEY
        assert req.headers.get("authorization") == f"Bearer {FAKE_SERVICE_KEY}"
        path = req.url.path
        body: dict[str, Any] | None = None
        if req.content:
            try:
                body = json.loads(req.content.decode("utf-8"))
            except ValueError:
                body = None
        seen_requests.append((req.method, path, body))

        # Storage signed upload URL
        if req.method == "POST" and path.startswith("/storage/v1/object/upload/sign/uploads/"):
            rel = path[len("/storage/v1") :]
            return httpx.Response(200, json={"url": f"{rel}?token=upload-wire-tok"})

        # Storage single signed read URL
        if req.method == "POST" and path.startswith("/storage/v1/object/sign/assets/"):
            rel = path[len("/storage/v1") :]
            return httpx.Response(200, json={"signedURL": f"{rel}?token=single-read-tok"})

        # Storage batch signed read URLs
        if req.method == "POST" and path == "/storage/v1/object/sign/assets":
            assert body is not None
            return httpx.Response(
                200,
                json=[
                    {
                        "error": None,
                        "path": p,
                        "signedURL": f"/object/sign/assets/{p}?token=batch-read-tok",
                    }
                    for p in body["paths"]
                ],
            )

        # Storage upload & download
        if req.method == "POST" and path.startswith("/storage/v1/object/assets/"):
            return httpx.Response(200, json={"Key": path[len("/storage/v1/object/") :]})
        if req.method == "GET" and path.startswith("/storage/v1/object/uploads/"):
            return httpx.Response(200, content=b"%PDF-1.7 sample")

        # PostgREST profiles & uploads
        if path == "/rest/v1/profiles":
            return httpx.Response(200, json=[{"id": "user-wire-1", "audience": "teen"}])
        if path == "/rest/v1/uploads":
            return httpx.Response(201, json=[body if isinstance(body, dict) else {}])

        return httpx.Response(404, json={"message": f"Unhandled {req.method} {path}"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as mock_http:
        real_client = await create_async_service_client(
            supabase_url=FAKE_SUPABASE_URL,
            service_role_key=FAKE_SERVICE_KEY,
            httpx_client=mock_http,
        )
        # Ensure synchronous client factory also accepts custom httpx.Client cleanly
        with httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, json=[]))) as sync_http:
            sync_client = create_service_client(
                supabase_url=FAKE_SUPABASE_URL,
                service_role_key=FAKE_SERVICE_KEY,
                httpx_client=sync_http,
            )
            assert sync_client is not None

        # 1) Signed upload URL over real storage3 + postgrest
        up = await sign_upload(
            user_id="user-wire-1",
            filename="heart.pdf",
            mime="application/pdf",
            bytes_size=4096,
            client=real_client,
            settings=get_settings(),
        )
        assert up.path.startswith("uploads/user-wire-1/")
        assert "token=upload-wire-tok" in up.signed_url

        # 2) Single signed read URL + passthrough URLs
        single = await sign_asset_url(
            "lessons/11111111-1111-4111-8111-111111111111/scenes/0.svg",
            expires_in=900,
            client=real_client,
        )
        assert single is not None and "token=single-read-tok" in single
        assert await sign_asset_url("/fixtures/heart/b1-body.svg", client=real_client) == "/fixtures/heart/b1-body.svg"
        assert await sign_asset_url("https://cdn.example.com/a.svg", client=real_client) == "https://cdn.example.com/a.svg"
        assert await sign_asset_url(None, client=real_client) is None

        # 3) Batch signed read URLs (deduplicates & skips fixtures)
        batch = await sign_asset_urls(
            [
                "lessons/l1/scenes/0.svg",
                "assets/lessons/l1/scenes/0.svg",
                "lessons/l1/audio/seg-0.wav",
                "/fixtures/heart/seg-0.mp3",
            ],
            expires_in=1800,
            client=real_client,
        )
        assert "token=batch-read-tok" in batch["lessons/l1/scenes/0.svg"]
        assert batch["assets/lessons/l1/scenes/0.svg"] == batch["lessons/l1/scenes/0.svg"]
        assert "token=batch-read-tok" in batch["lessons/l1/audio/seg-0.wav"]
        assert batch["/fixtures/heart/seg-0.mp3"] == "/fixtures/heart/seg-0.mp3"

        # 4) Asset upload + private upload download
        stored_key = await upload_asset(
            "lessons/l1/scenes/0.svg",
            "<svg viewBox='0 0 10 10'></svg>",
            content_type="image/svg+xml",
            client=real_client,
        )
        assert stored_key == "lessons/l1/scenes/0.svg"
        raw_pdf = await download_upload(up.path, client=real_client)
        assert raw_pdf == b"%PDF-1.7 sample"

        # 5) Path traversal rejected before hitting network
        with pytest.raises(SupabaseError) as bad_path:
            await sign_asset_url("lessons/../../secret.txt", client=real_client)
        assert bad_path.value.code == "invalid_storage_path"
        assert bad_path.value.status == 400


# ── 4. Realtime `emit(lesson_id, event)` validation, offline capture, and HTTP broadcast ─────────────────────


async def test_realtime_emit_validates_all_event_shapes_and_broadcasts_over_http(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    lesson_id = "11111111-1111-4111-8111-111111111111"
    assert lesson_channel_topic(lesson_id) == f"lesson:{lesson_id}"
    assert lesson_channel_topic(f"lesson:{lesson_id}") == f"lesson:{lesson_id}"

    with pytest.raises(SupabaseError) as bad_topic:
        lesson_channel_topic("bad/topic with spaces")
    assert bad_topic.value.code == "invalid_lesson_id"

    # Offline mode (`SUPABASE_URL` unset): validates schema strictly and records in capture context
    with capture_emitted_events() as captured:
        payload = await emit(
            lesson_id,
            {"type": "job.progress", "job_id": "job-1", "stage": "plan", "pct": 25, "message": "Planning"},
        )
    assert payload["type"] == "job.progress"
    assert "at_ms" not in payload
    assert captured == [(f"lesson:{lesson_id}", payload)]

    # Invalid event shapes ALWAYS fail even when `SUPABASE_URL` is unset
    with pytest.raises(SupabaseError) as bad_ev:
        await emit(lesson_id, {"type": "job.progress", "stage": "plan", "pct": 150, "message": "Bad pct"})
    assert bad_ev.value.code == "invalid_realtime_event"

    with pytest.raises(SupabaseError):
        await emit(lesson_id, {"type": "unknown.event"})

    with pytest.raises(SupabaseNotConfiguredError):
        await emit(
            lesson_id,
            JobProgressEvent(stage="plan", pct=10, message="Strict check"),
            require_configured=True,
        )

    # Configured mode: broadcasts every RealtimeEvent variant to `/realtime/v1/api/broadcast`
    monkeypatch.setenv("SUPABASE_URL", FAKE_SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", FAKE_SERVICE_KEY)

    manifest = SegmentManifest(
        id="seg-0",
        idx=0,
        scene=0,
        start_ms=0,
        duration_ms=5400,
        status="ready",
        narration="Rivers of blood race constantly through your body.",
        svg="https://wonderdive-test.supabase.co/storage/v1/object/sign/assets/lessons/1/0.svg?token=t",
        audio="https://wonderdive-test.supabase.co/storage/v1/object/sign/assets/lessons/1/0.wav?token=t",
    )
    all_events = [
        JobProgressEvent(job_id="job-1", stage="research", pct=15, message="Searching sources"),
        StoryReadyEvent(title="Journey Into a Heartbeat", segments=12, scenes=6),
        SegmentBuildingEvent(idx=0, scene=0),
        SegmentReadyEvent(idx=0, manifest=manifest),
        SceneReadyEvent(idx=0),
        LessonReadyEvent(lesson_id=lesson_id, duration_ms=69_500, segments_count=12),
        ExplainerReadyEvent(
            lesson_id=lesson_id,
            job_id="job-exp-1",
            source="question",
            title="Inside a Red Blood Cell",
            segments=[manifest],
            placement=ExplainerPlacement(
                after_segment_id=None,
                at_end=True,
                reason="Queued at end as bonus round.",
            ),
            sources=[{"title": "NIH", "url": "https://www.nhlbi.nih.gov/health/heart"}],
        ),
        ExplainerFailedEvent(
            lesson_id=lesson_id,
            job_id="job-exp-2",
            message="F13 timed out; here are trusted links.",
            sources=[{"title": "NIH", "url": "https://www.nhlbi.nih.gov/health/heart"}],
        ),
        LeaderboardUpdatedEvent(
            lesson_id=lesson_id,
            players=[{"rank": 1, "name": "Maya", "points": 25, "streak": 2, "is_me": False}],
        ),
        JobFailedEvent(job_id="job-1", code="f13_timeout", message="Timed out"),
    ]

    delivered: list[dict[str, Any]] = []

    def broadcast_handler(req: httpx.Request) -> httpx.Response:
        assert str(req.url) == f"{FAKE_SUPABASE_URL}/realtime/v1/api/broadcast"
        assert req.headers["apikey"] == FAKE_SERVICE_KEY
        assert req.headers["authorization"] == f"Bearer {FAKE_SERVICE_KEY}"
        body = json.loads(req.content.decode("utf-8"))
        assert len(body["messages"]) == 1
        delivered.append(body["messages"][0])
        return httpx.Response(202, json={"status": "ok"})

    transport = httpx.MockTransport(broadcast_handler)
    for ev in all_events:
        await emit(lesson_id, ev, transport=transport)

    assert len(delivered) == len(all_events)
    assert [m["event"] for m in delivered] == [ev.type for ev in all_events]
    assert all(m["topic"] == f"lesson:{lesson_id}" for m in delivered)
    # Verify `after_segment_id: None` is preserved for TypeScript `ExplainerPlacement`
    exp_msg = next(m for m in delivered if m["event"] == "explainer.ready")
    assert "after_segment_id" in exp_msg["payload"]["placement"]
    assert exp_msg["payload"]["placement"]["after_segment_id"] is None

    # Verify upstream broadcast failure maps to redacted `realtime_emit_failed`
    fail_transport = httpx.MockTransport(
        lambda r: httpx.Response(500, json={"error": f"Crash with {FAKE_SERVICE_KEY}"})
    )
    with pytest.raises(SupabaseError) as emit_err:
        await emit(
            lesson_id,
            JobProgressEvent(stage="plan", pct=10, message="Test"),
            transport=fail_transport,
        )
    assert emit_err.value.code == "realtime_emit_failed"
    assert FAKE_SERVICE_KEY not in emit_err.value.message


# ── 5. End-to-end repository suite: lessons, segments, jobs, sources, players, points ────────────────────────


async def test_repositories_end_to_end_lifecycle_and_idor_protection() -> None:
    fake = FakeSupabaseClient()
    owner_id = "11111111-1111-4111-8111-111111111101"
    other_user = "99999999-9999-4999-8999-999999999999"

    with override_async_service_client(fake):
        # Sign one upload for owner and one for other_user
        owner_up = await sign_upload(
            user_id=owner_id,
            filename="heart.png",
            mime="image/png",
            bytes_size=20_000,
        )
        other_up = await sign_upload(
            user_id=other_user,
            filename="secret.pdf",
            mime="application/pdf",
            bytes_size=30_000,
        )

        # IDOR check: owner cannot attach `other_user`'s upload to owner's lesson
        with pytest.raises(SupabaseError) as idor_err:
            await lessons.create(
                owner_id,
                {"prompt": "Heart anatomy", "upload_ids": [other_up.upload_id]},
            )
        assert idor_err.value.status == 403
        assert idor_err.value.code == "forbidden"

        # Valid lesson creation with owner's own upload
        lesson_row = await lessons.create(
            owner_id,
            {
                "topic": "Explain how the human heart pumps blood",
                "upload_ids": [owner_up.upload_id],
                "audience": "teen",
                "style": "cutout",
            },
        )
        lesson_id = lesson_row["id"]
        attached = await uploads.list_for_lesson(lesson_id)
        assert len(attached) == 1 and attached[0]["id"] == owner_up.upload_id
        await uploads.save_analysis(owner_up.upload_id, {"concepts": ["atrium", "ventricle"]})

        # Jobs repository: create -> progress -> complete -> fail
        job_row = await jobs.create(
            lesson_id=lesson_id,
            kind="build_lesson",
            input_data={"audience": "teen"},
        )
        job_id = job_row["id"]
        prog = await jobs.update_progress(job_id, stage="research", pct=20, message="Tavily search")
        assert prog["status"] == "running" and prog["pct"] == 20
        done_job = await jobs.complete(
            job_id,
            output={"scenes": 2, "segments": 2},
            timings={"total_ms": 12_400},
        )
        assert done_job["status"] == "ready" and done_job["pct"] == 100

        exp_job = await jobs.create(lesson_id=lesson_id, kind="build_explainer")
        failed_job = await jobs.fail(exp_job["id"], code="f13_timeout", message="Timed out")
        assert failed_job["status"] == "failed"
        assert failed_job["error"]["code"] == "f13_timeout"

        # Sources repository: add Tavily citations and filter by `part_key`
        await sources.add_many(
            lesson_id,
            [
                {
                    "title": "How Blood Flows Through the Heart",
                    "url": "https://www.nhlbi.nih.gov/health/heart/blood-flow",
                    "snippet": "Oxygen-poor blood enters the right atrium.",
                    "used_for": "lesson",
                },
                {
                    "title": "Myocardium Anatomy",
                    "url": "https://my.clevelandclinic.org/health/body/23074-myocardium",
                    "snippet": "Thick middle muscular layer.",
                    "used_for": "part",
                    "part_key": "myocardium",
                },
            ],
        )
        all_sources = await sources.list_for_lesson(lesson_id)
        assert len(all_sources) == 2
        assert all_sources[0].domain == "nhlbi.nih.gov"
        part_sources = await sources.list_for_lesson(lesson_id, part_key="myocardium")
        assert len(part_sources) == 1 and part_sources[0].domain == "my.clevelandclinic.org"

        # Scenes, parts, explainers, segments (including `seed.sql` `"part:heart"` camera hold)
        sc0 = await lessons.upsert_scene(
            lesson_id,
            idx=0,
            title="Circulatory Highway",
            f13_request="the human circulatory system, labelled",
            svg_path=f"lessons/{lesson_id}/scenes/0.svg",
            narration="Rivers of blood race through your body.",
            audio_path=f"lessons/{lesson_id}/audio/scene-0.wav",
            dive_part="heart",
            scale="1.7 m",
        )
        sc1 = await lessons.upsert_scene(
            lesson_id,
            idx=1,
            title="Heart Chambers",
            f13_request="the human heart, labelled",
            svg_path=f"lessons/{lesson_id}/scenes/1.svg",
            narration="Four chambers beat in rhythm.",
            dive_part=None,
            scale="12 cm",
        )

        sc0_parts = await lessons.upsert_parts(
            sc0["id"],
            [
                {
                    "part_key": "heart",
                    "name": "Heart",
                    "note": "Muscular pump.",
                    "note_audio_path": f"lessons/{lesson_id}/parts/0-heart.wav",
                }
            ],
        )
        await lessons.upsert_explainer(sc0_parts[0]["id"], job_id=exp_job["id"], status="ready")

        seg0 = await segments.upsert(
            scene_id=sc0["id"],
            idx=0,
            start_ms=0,
            duration_ms=5400,
            narration="Rivers of blood race through your body.",
            audio_path=f"lessons/{lesson_id}/audio/seg-0.wav",
            animation_path=f"lessons/{lesson_id}/anim/seg-0.js",
            camera={"hold": "part:heart", "dive_at_end": True},
            highlights=[{"part": "heart", "at": 1800}],
            captions=[{"w": "Rivers", "t": 0}],
            status="ready",
        )
        seg1 = await segments.upsert(
            scene_id=sc1["id"],
            idx=1,
            start_ms=5400,
            duration_ms=6100,
            narration="Four chambers beat in rhythm.",
            audio_path=f"lessons/{lesson_id}/audio/seg-1.wav",
            status="queued",
        )
        await segments.update(seg1["id"], status="ready", duration_ms=6200)

        # Quizzes (must strip secret `answer` in assembled Lesson checkpoints!)
        created_quizzes = await lessons.create_quizzes(
            lesson_id,
            [
                {
                    "after_scene": 1,
                    "about_scene": 0,
                    "replay_ms": 1200,
                    "question": "What organ pumps blood through the circulatory highway?",
                    "options": ["Heart", "Liver", "Stomach", "Kidney"],
                    "answer": "Heart",
                    "explanation": "The heart is the central muscular pump.",
                }
            ],
        )
        quiz_id = created_quizzes[0]["id"]
        server_quiz = await lessons.get_quiz(quiz_id)
        assert server_quiz is not None and server_quiz["answer"] == "Heart"

        await lessons.update(
            lesson_id,
            title="Journey Into a Heartbeat",
            status="ready",
            outro="Every beat starts with tiny molecular sparks.",
        )

        # Assemble full client-safe `Lesson` (`GET /v1/lessons/{id}`)
        assembled = await lessons.get_lesson(lesson_id)
        assert isinstance(assembled, Lesson)
        assert assembled.title == "Journey Into a Heartbeat"
        assert len(assembled.scenes) == 2
        assert len(assembled.segments) == 2
        assert len(assembled.parts) == 1
        assert assembled.parts[0].has_explainer is True
        # Verify batch signing signed all Storage paths in a single batch call!
        assert len(fake.signed_read_calls) == 1
        assert assembled.scenes[0].svg_url and "token=batch-" in assembled.scenes[0].svg_url
        assert assembled.segments[0].camera.hold == "part"
        assert assembled.segments[0].camera.push_to == "part:heart"
        assert len(assembled.checkpoints) == 1
        cp_dump = assembled.checkpoints[0].model_dump()
        assert "answer" not in cp_dump
        assert assembled.checkpoints[0].replay is not None
        assert assembled.checkpoints[0].replay.t == 1.2
        assert seg0["id"] == assembled.segments[0].id

        # Sharing & slug lookup
        assert await lessons.get_by_slug("custom-heart") is None
        shared = await lessons.set_share(lesson_id, visibility="unlisted", share_slug="custom-heart")
        assert shared["share_slug"] == "custom-heart"
        found_by_slug = await lessons.get_by_slug("custom-heart")
        assert found_by_slug is not None and found_by_slug["id"] == lesson_id

        # Players, attempts, points ledger & leaderboard (`creator sees all; visitors top 10 + me`)
        visitor_ids = [f"00000000-0000-4000-8000-{i:012d}" for i in range(1, 13)]
        for i, vid in enumerate(visitor_ids, start=1):
            p_info = await players.join(lesson_id, vid, f"Player {i}")
            assert p_info.display_name == f"Player {i}"
            is_right = i <= 11
            await lessons.record_attempt(
                quiz_id=quiz_id,
                user_id=vid,
                answer="Heart" if is_right else "Liver",
                correct=is_right,
                response_ms=2500,
            )
            if is_right:
                await points.award(
                    user_id=vid,
                    lesson_id=lesson_id,
                    quiz_id=quiz_id,
                    delta=100 - i,
                    reason="quiz_correct",
                )

        # Player 1 summary (`GET /v1/me/points`)
        p1_summary = await points.get_summary(visitor_ids[0])
        assert p1_summary.total == 99
        assert p1_summary.streak == 1
        assert len(p1_summary.recent) == 1

        # Visitor #12 (0 points, rank 12) sees top 10 + `me` at rank 12
        visitor_lb = await players.get_leaderboard(
            lesson_id,
            viewer_user_id=visitor_ids[11],
            is_creator=False,
        )
        assert len(visitor_lb.players) == 10
        assert visitor_lb.me is not None
        assert visitor_lb.me.rank == 12
        assert visitor_lb.me.is_me is True

        # Creator sees all 12 players; hiding a player removes them from leaderboard
        creator_lb = await players.get_leaderboard(
            lesson_id,
            viewer_user_id=owner_id,
            is_creator=True,
        )
        assert len(creator_lb.players) == 12

        await players.set_hidden(lesson_id, visitor_ids[0], hidden=True)
        moderated_lb = await players.get_leaderboard(lesson_id, is_creator=True)
        assert len(moderated_lb.players) == 11
        assert all(p.user_id != visitor_ids[0] for p in moderated_lb.players)


# ── 6. Optional live integration smoke test (`supabase start` or exported `SUPABASE_URL`) ────────────────────


@pytest.mark.skipif(
    not HAS_LIVE_SUPABASE,
    reason="SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY not exported in environment",
)
async def test_live_supabase_roundtrip(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SUPABASE_URL", LIVE_SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", LIVE_SUPABASE_SERVICE_KEY)
    reset_supabase_clients()

    client = await get_async_service_client()
    temp_user_id = str(uuid.uuid4())
    created_lesson_id: str | None = None
    upload_obj_path: str | None = None
    asset_obj_path: str | None = None

    try:
        await ensure_profile(temp_user_id, display_name="LiveTestBot", client=client)

        signed_up = await sign_upload(
            user_id=temp_user_id,
            filename="live-check.png",
            mime="image/png",
            bytes_size=64,
            client=client,
        )
        assert signed_up.path.startswith(f"uploads/{temp_user_id}/")
        upload_obj_path = signed_up.path[len(f"{UPLOADS_BUCKET}/") :]

        lesson_row = await lessons.create(
            temp_user_id,
            {"prompt": "Live Supabase integration test", "upload_ids": [signed_up.upload_id]},
            title="Live Test Lesson",
            client=client,
        )
        created_lesson_id = str(lesson_row["id"])

        asset_obj_path = await upload_asset(
            f"lessons/{created_lesson_id}/scenes/0.svg",
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>',
            content_type="image/svg+xml",
            client=client,
        )
        read_url = await sign_asset_url(asset_obj_path, expires_in=120, client=client)
        assert read_url is not None and read_url.startswith("http")
        raw_svg = await download_asset(asset_obj_path, client=client)
        assert raw_svg.startswith(b"<svg")

        await emit(
            created_lesson_id,
            JobProgressEvent(stage="live_test", pct=50, message="Testing Realtime broadcast"),
        )
    finally:
        if asset_obj_path:
            try:
                await client.storage.from_(ASSETS_BUCKET).remove([asset_obj_path])
            except Exception:
                pass
        if upload_obj_path:
            try:
                await client.storage.from_(UPLOADS_BUCKET).remove([upload_obj_path])
            except Exception:
                pass
        if created_lesson_id:
            try:
                await client.table("lessons").delete().eq("id", created_lesson_id).execute()
            except Exception:
                pass
        try:
            await client.auth.admin.delete_user(temp_user_id)
        except Exception:
            pass
