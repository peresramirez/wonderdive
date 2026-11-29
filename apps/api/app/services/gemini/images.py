"""Server-side Gemini Image Generation & Editing client (`v1beta` Interactions API).

Ported from `labs/gemini-node/images.mjs`.
"""
from __future__ import annotations

import base64
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from google import genai

from .client import (
    DEFAULT_MEDIA_TIMEOUT_S,
    DEFAULT_RETRY_DELAY_S,
    GeminiError,
    _DictAccessMixin,
    call_with_retry,
    get_client,
    strip_control_chars,
)
from .config import IMAGE_MODELS, MODELS, get_store

MAX_IMAGE_PROMPT_CHARS = 2000


@dataclass(frozen=True)
class ImageResult(_DictAccessMixin):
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
        return f"ImageResult(model={self.model!r}, mime_type={self.mime_type!r}, bytes={size}, ms={self.ms})"


def _normalize_image_b64(image: bytes | bytearray | str | None) -> str:
    if isinstance(image, (bytes, bytearray)):
        if not image:
            raise GeminiError("invalid_request", "edit() requires non-empty image bytes.", status=400)
        return base64.b64encode(bytes(image)).decode("ascii")
    if isinstance(image, str) and image.strip():
        return image.strip()
    raise GeminiError("invalid_request", "edit() requires image bytes or a non-empty base64 string.", status=400)


def _extract_image_result(interaction: Any, resolved_model: str, timings: dict[str, Any], *, action: str) -> ImageResult:
    img = getattr(interaction, "output_image", None)
    data_b64 = getattr(img, "data", None) if img is not None else None
    uri = getattr(img, "uri", None) if img is not None else None
    if not data_b64 and not uri:
        raise GeminiError(
            "empty_media",
            f'Gemini image model "{resolved_model}" returned no {action} output_image.',
            status=502,
            ms=timings["total_ms"],
            timings=timings,
        )
    raw_bytes = base64.b64decode(data_b64) if data_b64 else None
    mime_type = getattr(img, "mime_type", None) or "image/jpeg"
    return ImageResult(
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


async def generate(
    prompt: str,
    *,
    model: str | None = None,
    aspect_ratio: str | None = None,
    image_size: str | None = None,
    mime_type: str | None = None,
    timeout_s: float = DEFAULT_MEDIA_TIMEOUT_S,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> ImageResult:
    """Generate an image using Gemini's `v1beta` Interactions API."""
    if not isinstance(prompt, str) or not prompt.strip():
        raise GeminiError("invalid_request", "images.generate() requires a non-empty prompt string.", status=400)

    clean_prompt = strip_control_chars(prompt.strip(), max_chars=MAX_IMAGE_PROMPT_CHARS)
    resolved_model = model or MODELS["image"]

    response_format: dict[str, Any] = {"type": "image"}
    if aspect_ratio:
        response_format["aspect_ratio"] = aspect_ratio
    if image_size:
        response_format["image_size"] = image_size
    if mime_type:
        response_format["mime_type"] = mime_type

    sdk_client = client or get_client(api_version="v1beta", timeout_ms=max(int(timeout_s * 1000), 1000))
    interaction, timings = await call_with_retry(
        "images.generate",
        lambda: sdk_client.aio.interactions.create(
            api_version="v1beta",
            model=resolved_model,
            input=clean_prompt,
            response_format=response_format,
            store=get_store(),
            timeout=timeout_s,
        ),
        timeout_s=timeout_s,
        max_retries=1,
        retry_delay_s=retry_delay_s,
    )
    return _extract_image_result(interaction, resolved_model, timings, action="generated")


async def edit(
    prompt: str | Mapping[str, Any],
    image: bytes | bytearray | str | None = None,
    *,
    image_mime_type: str = "image/png",
    model: str | None = None,
    aspect_ratio: str | None = None,
    timeout_s: float = DEFAULT_MEDIA_TIMEOUT_S,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> ImageResult:
    """Edit or transform an existing image (bytes or base64) using a Gemini image model (`v1beta`)."""
    if isinstance(prompt, Mapping):
        params = prompt
        raw_prompt = params.get("prompt")
        image = params.get("image", image)
        image_mime_type = params.get("image_mime_type") or params.get("imageMimeType") or image_mime_type
        model = params.get("model") or model
        aspect_ratio = params.get("aspect_ratio") or params.get("aspectRatio") or aspect_ratio
    else:
        raw_prompt = prompt

    if not isinstance(raw_prompt, str) or not raw_prompt.strip():
        raise GeminiError("invalid_request", "images.edit() requires a non-empty prompt string.", status=400)

    clean_prompt = strip_control_chars(raw_prompt.strip(), max_chars=MAX_IMAGE_PROMPT_CHARS)
    b64 = _normalize_image_b64(image)
    resolved_model = model or MODELS["image"]

    response_format: dict[str, Any] = {"type": "image"}
    if aspect_ratio:
        response_format["aspect_ratio"] = aspect_ratio

    sdk_client = client or get_client(api_version="v1beta", timeout_ms=max(int(timeout_s * 1000), 1000))
    interaction, timings = await call_with_retry(
        "images.edit",
        lambda: sdk_client.aio.interactions.create(
            api_version="v1beta",
            model=resolved_model,
            input=[
                {"type": "image", "data": b64, "mime_type": image_mime_type},
                {"type": "text", "text": clean_prompt},
            ],
            response_format=response_format,
            store=get_store(),
            timeout=timeout_s,
        ),
        timeout_s=timeout_s,
        max_retries=1,
        retry_delay_s=retry_delay_s,
    )
    return _extract_image_result(interaction, resolved_model, timings, action="edited")


generate_image = generate
edit_image = edit

__all__ = ["IMAGE_MODELS", "ImageResult", "generate", "edit", "generate_image", "edit_image"]
