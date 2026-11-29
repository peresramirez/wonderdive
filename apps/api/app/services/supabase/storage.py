"""Supabase Storage helpers: signed upload URLs (`uploads/<user>/...`) and signed read URLs (`assets`).

Enforces Wonderdive's upload security rules (`docs/api.md`, `docs/flags.md`):
- Browser uploads bypass Vercel's 4.5 MB body cap via short-lived signed upload URLs in `uploads/<user>/<upload_id>/<filename>`.
- Strict MIME allow-list and per-kind byte limits: image <= 10 MB, PDF <= 20 MB, audio <= 25 MB.
- Private `assets` bucket served through signed read URLs (single or batched).
"""
from __future__ import annotations

import logging
import re
import uuid
from collections.abc import Sequence
from typing import Any

from app.core.config import Settings, get_settings
from app.models.uploads import (
    KIND_MAX_BYTES,
    MIME_TO_KIND,
    UploadKind,
    UploadSignResponse,
)
from app.services.supabase.client import (
    SupabaseError,
    get_async_service_client,
    translate_supabase_error,
)

logger = logging.getLogger("app.services.supabase.storage")

UPLOADS_BUCKET = "uploads"
ASSETS_BUCKET = "assets"

DEFAULT_UPLOAD_EXPIRES_IN = 7200  # Supabase Storage signed upload token lifetime (2h)
DEFAULT_ASSET_EXPIRES_IN = 3600  # Signed read URLs for lesson SVGs, audio, animation JS (1h)

_MIME_DEFAULT_EXT: dict[str, str] = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "application/pdf": "pdf",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/webm": "webm",
    "audio/ogg": "ogg",
}

_SAFE_SEGMENT_RE = re.compile(r"[^A-Za-z0-9._-]+")
_SAFE_USER_RE = re.compile(r"[^A-Za-z0-9_-]+")


def sanitize_filename(filename: str, *, mime: str | None = None) -> str:
    """Sanitize an untrusted client filename into a safe single path segment."""
    raw = (filename or "").strip()
    # Strip any Unix or Windows directory prefixes.
    basename = raw.replace("\\", "/").rsplit("/", 1)[-1]
    # Remove control characters and replace unsafe characters.
    cleaned = "".join(ch for ch in basename if ord(ch) >= 32)
    cleaned = _SAFE_SEGMENT_RE.sub("_", cleaned).strip("._-")

    default_ext = _MIME_DEFAULT_EXT.get(mime or "", "bin")
    if not cleaned:
        return f"upload.{default_ext}"

    if "." in cleaned:
        stem, ext = cleaned.rsplit(".", 1)
        stem = stem.strip("._-") or "upload"
        ext = ext.lower()[:12] or default_ext
        bounded_stem = stem[: max(1, 120 - len(ext) - 1)]
        return f"{bounded_stem}.{ext}"

    return f"{cleaned[:110]}.{default_ext}"


def sanitize_user_segment(user_id: str) -> str:
    """Validate and normalize `user_id` for storage paths (`uploads/<user>/...`)."""
    cleaned = _SAFE_USER_RE.sub("_", (user_id or "").strip()).strip("_-")
    if not cleaned:
        raise SupabaseError("invalid_user_id", "A valid user_id is required.", status=400)
    return cleaned[:128]


def validate_upload_spec(
    *,
    filename: str,
    mime: str,
    bytes_size: int,
) -> tuple[UploadKind, str]:
    """Enforce MIME allow-list and per-kind byte limits (`image<=10MB`, `pdf<=20MB`, `audio<=25MB`)."""
    normalized_mime = (mime or "").strip().lower()
    kind = MIME_TO_KIND.get(normalized_mime)
    if kind is None:
        allowed = ", ".join(sorted(MIME_TO_KIND.keys()))
        raise SupabaseError(
            "unsupported_media_type",
            f"Unsupported upload MIME type {mime!r}. Allowed types: {allowed}.",
            status=415,
        )

    if not isinstance(bytes_size, int) or isinstance(bytes_size, bool) or bytes_size <= 0:
        raise SupabaseError(
            "invalid_upload_size",
            "Upload size in bytes must be a positive integer.",
            status=400,
        )

    max_bytes = KIND_MAX_BYTES[kind]
    if bytes_size > max_bytes:
        max_mb = max_bytes // (1024 * 1024)
        raise SupabaseError(
            "payload_too_large",
            f"{kind} uploads must be at most {max_mb} MB ({max_bytes} bytes).",
            status=413,
        )

    safe_name = sanitize_filename(filename, mime=normalized_mime)
    return kind, safe_name


def build_upload_paths(
    user_id: str,
    upload_id: str,
    filename: str,
    *,
    mime: str | None = None,
) -> tuple[str, str]:
    """Return `(bucket_object_path, full_storage_path)` under `uploads/<user>/<upload_id>/<filename>`."""
    safe_user = sanitize_user_segment(user_id)
    safe_upload_id = _SAFE_USER_RE.sub("_", (upload_id or "").strip()).strip("_-")
    if not safe_upload_id:
        raise SupabaseError("invalid_upload_id", "A valid upload_id is required.", status=400)
    safe_name = sanitize_filename(filename, mime=mime)
    object_path = f"{safe_user}/{safe_upload_id}/{safe_name}"
    full_path = f"{UPLOADS_BUCKET}/{object_path}"
    return object_path, full_path


def normalize_bucket_object_path(path: str, bucket: str) -> str:
    """Strip an optional leading `<bucket>/` prefix and reject path traversal."""
    cleaned = (path or "").strip().lstrip("/")
    if not cleaned:
        raise SupabaseError("invalid_storage_path", "Storage path must not be empty.", status=400)

    prefix = f"{bucket}/"
    if cleaned.startswith(prefix):
        cleaned = cleaned[len(prefix) :]

    parts = [seg for seg in cleaned.replace("\\", "/").split("/") if seg]
    if not parts or any(seg in (".", "..") for seg in parts):
        raise SupabaseError(
            "invalid_storage_path",
            "Storage path contains invalid path segments.",
            status=400,
        )
    return "/".join(parts)


def is_passthrough_url(path_or_url: str) -> bool:
    """Return True if `path_or_url` is already an HTTP(S) URL or a static `/fixtures/` path."""
    val = (path_or_url or "").strip()
    return (
        val.startswith("https://")
        or val.startswith("http://")
        or val.startswith("/fixtures/")
    )


def _extract_signed_url(raw: Any) -> str | None:
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    if isinstance(raw, dict):
        for key in ("signed_url", "signedUrl", "signedURL", "url"):
            val = raw.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return None


async def _insert_upload_row(
    client: Any,
    *,
    upload_id: str,
    user_id: str,
    is_dev_user: bool,
    lesson_id: str | None,
    kind: UploadKind,
    filename: str,
    mime: str,
    bytes_size: int,
    storage_path: str,
) -> dict[str, Any]:
    """Persist metadata in `public.uploads`, handling dev-user fallback when profile row is absent."""
    owner_id: str | None = user_id
    if owner_id:
        try:
            prof_res = (
                await client.table("profiles")
                .select("id")
                .eq("id", owner_id)
                .limit(1)
                .execute()
            )
            has_profile = bool(getattr(prof_res, "data", None))
            if not has_profile:
                if is_dev_user:
                    # Dev fallback identity (`00000000-...`) may not exist in auth.users.
                    owner_id = None
                else:
                    # Attempt to provision auth user / profile via service_role admin API if supported.
                    try:
                        await client.auth.admin.create_user(
                            {
                                "id": owner_id,
                                "email": f"user-{owner_id}@wonderdive.internal",
                                "email_confirm": True,
                                "user_metadata": {"audience": "teen"},
                            }
                        )
                    except Exception:
                        owner_id = None
        except Exception:
            if is_dev_user:
                owner_id = None

    row_payload: dict[str, Any] = {
        "id": upload_id,
        "owner_id": owner_id,
        "lesson_id": lesson_id,
        "kind": kind,
        "filename": filename,
        "mime_type": mime,
        "bytes": bytes_size,
        "storage_path": storage_path,
    }
    res = await client.table("uploads").insert(row_payload).execute()
    rows = getattr(res, "data", None) or []
    return dict(rows[0]) if rows else row_payload


async def sign_upload(
    *,
    user_id: str,
    filename: str,
    mime: str,
    bytes_size: int,
    is_dev_user: bool = False,
    lesson_id: str | None = None,
    expires_in: int = DEFAULT_UPLOAD_EXPIRES_IN,
    client: Any | None = None,
    settings: Settings | None = None,
) -> UploadSignResponse:
    """Create a signed upload URL in `uploads/<user>/<upload_id>/<filename>` and record `public.uploads`."""
    cfg = settings or get_settings()
    if not cfg.FLAG_UPLOADS:
        raise SupabaseError("uploads_disabled", "File uploads are currently disabled.", status=403)

    kind, safe_filename = validate_upload_spec(
        filename=filename,
        mime=mime,
        bytes_size=bytes_size,
    )
    if kind == "audio" and not cfg.FLAG_UPLOAD_AUDIO:
        raise SupabaseError(
            "audio_uploads_disabled",
            "Audio uploads are currently disabled.",
            status=403,
        )

    upload_id = str(uuid.uuid4())
    object_path, full_path = build_upload_paths(
        user_id=user_id,
        upload_id=upload_id,
        filename=safe_filename,
        mime=mime,
    )

    supa = client or await get_async_service_client(settings=cfg)
    try:
        signed_data = await supa.storage.from_(UPLOADS_BUCKET).create_signed_upload_url(object_path)
    except Exception as exc:
        raise translate_supabase_error(exc, default_code="upload_sign_failed") from None

    signed_url = _extract_signed_url(signed_data)
    if not signed_url:
        raise SupabaseError(
            "upload_sign_failed",
            "Supabase Storage did not return a signed upload URL.",
            status=502,
        )

    try:
        await _insert_upload_row(
            supa,
            upload_id=upload_id,
            user_id=user_id,
            is_dev_user=is_dev_user,
            lesson_id=lesson_id,
            kind=kind,
            filename=safe_filename,
            mime=mime.strip().lower(),
            bytes_size=bytes_size,
            storage_path=full_path,
        )
    except Exception as exc:
        raise translate_supabase_error(exc, default_code="upload_record_failed") from None

    return UploadSignResponse(
        upload_id=upload_id,
        signed_url=signed_url,
        path=full_path,
        expires_in=expires_in,
    )


async def sign_asset_url(
    path: str | None,
    *,
    expires_in: int = DEFAULT_ASSET_EXPIRES_IN,
    bucket: str = ASSETS_BUCKET,
    client: Any | None = None,
    settings: Settings | None = None,
) -> str | None:
    """Return a short-lived signed read URL for a private Storage asset (or pass through fixture/HTTP URLs)."""
    if path is None:
        return None
    cleaned = path.strip()
    if not cleaned:
        return None
    if is_passthrough_url(cleaned):
        return cleaned
    if expires_in <= 0:
        raise SupabaseError("invalid_expires_in", "expires_in must be positive.", status=400)

    object_path = normalize_bucket_object_path(cleaned, bucket)
    supa = client or await get_async_service_client(settings=settings)
    try:
        signed = await supa.storage.from_(bucket).create_signed_url(object_path, expires_in)
    except Exception as exc:
        raise translate_supabase_error(exc, default_code="asset_sign_failed") from None

    url = _extract_signed_url(signed)
    if not url:
        raise SupabaseError(
            "asset_sign_failed",
            f"Supabase Storage did not return a signed read URL for {object_path!r}.",
            status=502,
        )
    return url


async def sign_asset_urls(
    paths: Sequence[str],
    *,
    expires_in: int = DEFAULT_ASSET_EXPIRES_IN,
    bucket: str = ASSETS_BUCKET,
    client: Any | None = None,
    settings: Settings | None = None,
) -> dict[str, str]:
    """Batch-sign multiple asset paths in a single Storage RPC; maps input `path -> signed_url`."""
    if expires_in <= 0:
        raise SupabaseError("invalid_expires_in", "expires_in must be positive.", status=400)

    result: dict[str, str] = {}
    to_sign_map: dict[str, list[str]] = {}

    for raw in paths:
        if not raw or not raw.strip():
            continue
        cleaned = raw.strip()
        if is_passthrough_url(cleaned):
            result[raw] = cleaned
            result[cleaned] = cleaned
            continue
        obj_path = normalize_bucket_object_path(cleaned, bucket)
        to_sign_map.setdefault(obj_path, []).append(raw)

    if not to_sign_map:
        return result

    object_paths = list(to_sign_map.keys())
    supa = client or await get_async_service_client(settings=settings)
    try:
        batch = await supa.storage.from_(bucket).create_signed_urls(object_paths, expires_in)
    except Exception as exc:
        raise translate_supabase_error(exc, default_code="asset_sign_failed") from None

    for item in batch or []:
        if not isinstance(item, dict):
            continue
        item_path = item.get("path")
        signed_url = _extract_signed_url(item)
        if isinstance(item_path, str) and signed_url:
            result[item_path] = signed_url
            for original_key in to_sign_map.get(item_path, ()):
                result[original_key] = signed_url

    return result


async def upload_asset(
    path: str,
    data: bytes | str,
    *,
    content_type: str,
    upsert: bool = True,
    bucket: str = ASSETS_BUCKET,
    client: Any | None = None,
    settings: Settings | None = None,
) -> str:
    """Upload generated lesson SVG, WAV, animation JS, or MP4 bytes to `assets` and return object path."""
    object_path = normalize_bucket_object_path(path, bucket)
    payload = data.encode("utf-8") if isinstance(data, str) else bytes(data)
    supa = client or await get_async_service_client(settings=settings)
    file_options = {
        "content-type": content_type,
        "upsert": "true" if upsert else "false",
    }
    try:
        await supa.storage.from_(bucket).upload(object_path, payload, file_options=file_options)
    except Exception as exc:
        raise translate_supabase_error(exc, default_code="asset_upload_failed") from None
    return object_path


async def download_storage_bytes(
    path: str,
    *,
    bucket: str = UPLOADS_BUCKET,
    client: Any | None = None,
    settings: Settings | None = None,
) -> bytes:
    """Download raw object bytes from `uploads` or `assets` via the service role."""
    object_path = normalize_bucket_object_path(path, bucket)
    supa = client or await get_async_service_client(settings=settings)
    try:
        return await supa.storage.from_(bucket).download(object_path)
    except Exception as exc:
        raise translate_supabase_error(exc, default_code="storage_download_failed") from None


async def download_upload(
    path: str,
    *,
    client: Any | None = None,
    settings: Settings | None = None,
) -> bytes:
    """Download learner-uploaded file bytes from the private `uploads` bucket."""
    return await download_storage_bytes(path, bucket=UPLOADS_BUCKET, client=client, settings=settings)


async def download_asset(
    path: str,
    *,
    client: Any | None = None,
    settings: Settings | None = None,
) -> bytes:
    """Download generated lesson asset bytes from the private `assets` bucket."""
    return await download_storage_bytes(path, bucket=ASSETS_BUCKET, client=client, settings=settings)
