"""Signed upload URL contract (`POST /v1/uploads/sign`)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from .common import ContractModel

UploadKind = Literal["image", "pdf", "audio"]

AllowedUploadMime = Literal[
    "image/png",
    "image/jpeg",
    "image/webp",
    "application/pdf",
    "audio/mpeg",
    "audio/mp3",
    "audio/wav",
    "audio/x-wav",
    "audio/webm",
    "audio/ogg",
]

MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_PDF_BYTES = 20 * 1024 * 1024  # 20 MB
MAX_AUDIO_BYTES = 25 * 1024 * 1024  # 25 MB

MIME_TO_KIND: dict[str, UploadKind] = {
    "image/png": "image",
    "image/jpeg": "image",
    "image/webp": "image",
    "application/pdf": "pdf",
    "audio/mpeg": "audio",
    "audio/mp3": "audio",
    "audio/wav": "audio",
    "audio/x-wav": "audio",
    "audio/webm": "audio",
    "audio/ogg": "audio",
}

KIND_MAX_BYTES: dict[UploadKind, int] = {
    "image": MAX_IMAGE_BYTES,
    "pdf": MAX_PDF_BYTES,
    "audio": MAX_AUDIO_BYTES,
}


class UploadSignRequest(ContractModel):
    """Request a signed Supabase Storage upload URL so files bypass Vercel's 4.5 MB cap."""

    filename: str = Field(min_length=1, max_length=255)
    mime: AllowedUploadMime
    bytes: int = Field(gt=0, le=MAX_AUDIO_BYTES)

    @property
    def kind(self) -> UploadKind:
        return MIME_TO_KIND[self.mime]

    @model_validator(mode="after")
    def _check_per_kind_size(self) -> UploadSignRequest:
        limit = KIND_MAX_BYTES[self.kind]
        if self.bytes > limit:
            raise ValueError(f"{self.kind} uploads must be at most {limit} bytes")
        return self


class UploadSignResponse(ContractModel):
    """Signed upload URL and destination path returned by `POST /v1/uploads/sign`."""

    upload_id: str = Field(min_length=1, max_length=128)
    signed_url: str = Field(min_length=1, max_length=2048)
    path: str = Field(min_length=1, max_length=512)
    expires_in: int | None = Field(default=None, gt=0)
