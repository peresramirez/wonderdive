"""Signed direct-to-Storage upload URLs (`POST /v1/uploads/sign`).

Bypasses Vercel's 4.5 MB request-body limit (`docs/flags.md` §1) by issuing short-lived signed
upload URLs into the private `uploads/<user>/<upload_id>/<filename>` path after validating MIME
and per-kind size limits (`image <= 10 MB`, `pdf <= 20 MB`, `audio <= 25 MB`).
"""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.core.config import Settings, get_settings
from app.core.security import AuthUser, current_user, rate_limit
from app.models.uploads import UploadSignRequest, UploadSignResponse
from app.services.supabase.storage import sign_upload

router = APIRouter(prefix="/uploads", tags=["uploads"])


@router.post(
    "/sign",
    response_model=UploadSignResponse,
    dependencies=[Depends(rate_limit("uploads_sign", per_minute=30))],
)
async def create_signed_upload(
    body: UploadSignRequest,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> UploadSignResponse:
    """Issue a signed Supabase Storage upload URL and record the upload row."""
    return await sign_upload(
        user_id=user.id,
        filename=body.filename,
        mime=body.mime,
        bytes_size=body.bytes,
        is_dev_user=user.is_dev,
        settings=settings,
    )
