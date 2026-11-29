"""Server-side Gemini Video Generation client (`v1beta` Interactions API, behind `FLAG_OMNI_CLIPS`).

Ported from `labs/gemini-node/video.mjs`.
"""
from __future__ import annotations

import base64
from dataclasses import dataclass, field
from typing import Any

from google import genai

from .client import (
    DEFAULT_RETRY_DELAY_S,
    GeminiError,
    _DictAccessMixin,
    call_with_retry,
    get_client,
    strip_control_chars,
)
from .config import MODELS, VIDEO_MODELS, get_store, is_omni_clips_enabled

DEFAULT_VIDEO_TIMEOUT_S = 180.0
MAX_VIDEO_PROMPT_CHARS = 2000


@dataclass(frozen=True)
class VideoResult(_DictAccessMixin):
    id: str | None
    model: str
    mime_type: str
    data_b64: str | None
    buffer: bytes | None
    uri: str | None
    ms: int
    timings: dict[str, Any] = field(default_factory=dict)
    usage: Any = None

    @property
    def data(self) -> bytes | None:
        return self.buffer

    @property
    def mimeType(self) -> str:  # noqa: N802 - JS parity alias
        return self.mime_type

    @property
    def dataB64(self) -> str | None:  # noqa: N802 - JS parity alias
        return self.data_b64

    def __repr__(self) -> str:
        size = len(self.buffer) if self.buffer else 0
        return f"VideoResult(model={self.model!r}, mime_type={self.mime_type!r}, bytes={size}, ms={self.ms})"


async def generate(
    prompt: str,
    *,
    model: str | None = None,
    aspect_ratio: str | None = None,
    duration: str | None = None,
    resolution: str | None = None,
    reference_image: bytes | bytearray | str | None = None,
    reference_image_mime_type: str = "image/png",
    timeout_s: float = DEFAULT_VIDEO_TIMEOUT_S,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> VideoResult:
    """Generate an MP4 video clip using Gemini Omni Flash (`v1beta`), gated behind `FLAG_OMNI_CLIPS`."""
    if not is_omni_clips_enabled():
        raise GeminiError(
            "feature_disabled",
            "Video generation is disabled by default (set FLAG_OMNI_CLIPS=true to enable).",
            status=403,
        )

    if not isinstance(prompt, str) or not prompt.strip():
        raise GeminiError("invalid_request", "video.generate() requires a non-empty prompt string.", status=400)

    clean_prompt = strip_control_chars(prompt.strip(), max_chars=MAX_VIDEO_PROMPT_CHARS)
    resolved_model = model or MODELS["video"]

    response_format: dict[str, Any] = {"type": "video"}
    if aspect_ratio:
        response_format["aspect_ratio"] = aspect_ratio
    if duration:
        response_format["duration"] = duration
    if resolution:
        response_format["resolution"] = resolution

    interaction_input: Any
    if reference_image is not None:
        if isinstance(reference_image, (bytes, bytearray)):
            ref_b64 = base64.b64encode(bytes(reference_image)).decode("ascii")
        else:
            ref_b64 = str(reference_image).strip()
        if not ref_b64:
            raise GeminiError("invalid_request", "reference_image must not be empty when provided.", status=400)
        interaction_input = [
            {"type": "image", "data": ref_b64, "mime_type": reference_image_mime_type},
            {"type": "text", "text": clean_prompt},
        ]
    else:
        interaction_input = clean_prompt

    sdk_client = client or get_client(api_version="v1beta", timeout_ms=max(int(timeout_s * 1000), 1000))
    interaction, timings = await call_with_retry(
        "video.generate",
        lambda: sdk_client.aio.interactions.create(
            api_version="v1beta",
            model=resolved_model,
            input=interaction_input,
            response_format=response_format,
            store=get_store(),
            timeout=timeout_s,
        ),
        timeout_s=timeout_s,
        max_retries=1,
        retry_delay_s=retry_delay_s,
    )

    vid = getattr(interaction, "output_video", None)
    data_b64 = getattr(vid, "data", None) if vid is not None else None
    uri = getattr(vid, "uri", None) if vid is not None else None
    if not data_b64 and not uri:
        raise GeminiError(
            "empty_media",
            f'Gemini video model "{resolved_model}" returned no output_video.',
            status=502,
            ms=timings["total_ms"],
            timings=timings,
        )
    raw_bytes = base64.b64decode(data_b64) if data_b64 else None
    mime_type = getattr(vid, "mime_type", None) or "video/mp4"
    return VideoResult(
        id=getattr(interaction, "id", None),
        model=resolved_model,
        mime_type=mime_type,
        data_b64=data_b64,
        buffer=raw_bytes,
        uri=uri,
        ms=timings["total_ms"],
        timings=timings,
        usage=getattr(interaction, "usage", None),
    )


generate_video = generate

__all__ = ["VIDEO_MODELS", "VideoResult", "generate", "generate_video"]
