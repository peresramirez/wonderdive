"""Async client for F13's Espresso API (OpenAI-compatible Chat Completions): text in, one SVG picture out.

Server-only: the key comes from ESPRESSO_API_KEY and never leaves this process (not in errors, logs or repr).
Usage:
    async with F13Client() as f13:
        pic = await f13.draw("the human heart, labelled")
        print(pic.kind, pic.labels, pic.ms)
See README.md in this folder for every argument in plain words.
"""
from __future__ import annotations

import asyncio
import base64
import html
import os
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Literal

import httpx

DEFAULT_BASE_URL = "https://ls-espresso-openai-yezmxbhcwq-ew.a.run.app/v1"
DEFAULT_MODEL = "espresso"
MAX_REQUEST_CHARS = 8000
TIMEOUT_S = 300.0
MIN_SPACING_S = 0.55  # F13 allows 2 requests per second per account: start requests at least 550 ms apart

# F13's 55 label languages (F13 Espresso API guide, "Limits"). Only drawings use them.
LANGUAGES = frozenset(
    (
        "en fr de es it pt-PT pt-BR nl ca eu gl cy ga mt sv da nb fi is pl cs sk hu sl hr ro et lv lt bg sr "
        "sr-Latn bs mk sq el tr uk ru be zh-Hans zh-Hant ja ko id ms fil vi th hi bn ar fa ur he"
    ).split()
)

Kind = Literal["diagram", "map", "drawing", "chart"]


@dataclass(frozen=True)
class Part:
    """One separately drawn piece of a drawing: <g id="component-N"> plus the name in its first <!--comment-->."""

    id: int
    name: str


@dataclass(frozen=True)
class DrawResult:
    request: str
    svg: str
    kind: Kind
    parts: list[Part] = field(default_factory=list)
    labels: list[str] = field(default_factory=list)
    photo_png: bytes | None = None
    bytes: int = 0
    ms: int = 0

    def __repr__(self) -> str:  # keep logs short: no SVG body, no photo bytes
        return (
            f"DrawResult(request={self.request!r}, kind={self.kind!r}, parts={len(self.parts)}, "
            f"labels={len(self.labels)}, bytes={self.bytes}, photo={'yes' if self.photo_png else 'no'}, ms={self.ms})"
        )


class F13Error(Exception):
    """Something went wrong talking to F13. `code` is stable and safe to show; the key is never included."""

    def __init__(self, code: str, message: str, *, status: int | None = None, ms: int | None = None,
                 retry_after: float | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.ms = ms
        self.retry_after = retry_after

    def __repr__(self) -> str:
        return f"F13Error(code={self.code!r}, status={self.status}, ms={self.ms}, message={self.message!r})"


# ── Rate limit: process-wide, independent of the event loop ─────────────────────────────────────────────────
_slot_lock = threading.Lock()
_next_slot = 0.0


async def _wait_for_slot() -> None:
    global _next_slot
    with _slot_lock:
        now = time.monotonic()
        at = max(now, _next_slot)
        _next_slot = at + MIN_SPACING_S
    if at > now:
        await asyncio.sleep(at - now)


# ── Reading what F13 sends back ─────────────────────────────────────────────────────────────────────────────
_COMPONENT = re.compile(r'<g\b[^>]*\bid="component-(\d+)"[^>]*>')
_COMMENT = re.compile(r"<!--([\s\S]*?)-->")
_LABEL_GROUP = re.compile(r'<g\b[^>]*\bdata-label="[^"]*"[^>]*>([\s\S]*?)</g>')
_TEXT = re.compile(r"<text\b([^>]*)>([^<]*)</text>")
_BACKGROUND = re.compile(
    r'<rect\b[^>]*\bdata-role="background"[^>]*/>|<rect\b[^>]*\bdata-role="background"[^>]*>[\s\S]*?</rect>'
)


def _parts(svg: str) -> list[Part]:
    starts = list(_COMPONENT.finditer(svg))
    parts: list[Part] = []
    for i, m in enumerate(starts):
        end = starts[i + 1].start() if i + 1 < len(starts) else len(svg)
        c = _COMMENT.search(svg, m.end(), end)
        parts.append(Part(id=int(m.group(1)), name=html.unescape(c.group(1).strip()) if c else ""))
    return parts


def _labels(svg: str) -> list[str]:
    """Diagram labels (one per labelled part, multi-line labels joined); for labelled drawings, their <text> lines."""
    groups = []
    for m in _LABEL_GROUP.finditer(svg):
        lines = [html.unescape(t.strip()) for attrs, t in _TEXT.findall(m.group(1)) if 'data-role="label"' in attrs and t.strip()]
        if lines:
            groups.append(" ".join(lines))
    if groups:
        return groups
    marked = [html.unescape(t.strip()) for attrs, t in _TEXT.findall(svg) if 'data-role="label"' in attrs and t.strip()]
    if marked:
        return marked
    return [html.unescape(t.strip()) for attrs, t in _TEXT.findall(svg) if t.strip() and 'data-role="legend"' not in attrs]


def analyse(svg: str) -> tuple[Kind, list[Part], list[str]]:
    """Same rules as the playground: diagram if labels are marked, map if clip paths, drawing if parts, else chart."""
    parts = _parts(svg)
    if 'data-role="label"' in svg:
        kind: Kind = "diagram"
    elif "gp-clip" in svg:
        kind = "map"
    elif parts:
        kind = "drawing"
    else:
        kind = "chart"
    return kind, parts, _labels(svg)


def strip_background(svg: str) -> str:
    """Remove F13's white backdrop (<rect data-role="background">) so the picture sits on your own background."""
    return _BACKGROUND.sub("", svg)


# ── The client ──────────────────────────────────────────────────────────────────────────────────────────────
_STATUS_CODES = {
    400: "invalid_request",
    401: "invalid_api_key",
    404: "model_not_found",
    413: "request_too_large",
    415: "unsupported_media_type",
    422: "unsupported_request",
    429: "rate_limit_exceeded",
    502: "generation_failed",
    504: "timeout",
}


class F13Client:
    def __init__(self, *, api_key: str | None = None, base_url: str | None = None, model: str | None = None,
                 timeout_s: float = TIMEOUT_S, transport: httpx.AsyncBaseTransport | None = None):
        key = api_key or os.environ.get("ESPRESSO_API_KEY")
        if not key:
            raise F13Error("missing_api_key", "ESPRESSO_API_KEY is not set (put it in .env; never in code).")
        self._key = key
        self.base_url = (base_url or os.environ.get("ESPRESSO_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.model = model or os.environ.get("ESPRESSO_MODEL") or DEFAULT_MODEL
        self._http = httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_s, connect=15.0),
            transport=transport,
            headers={"Content-Type": "application/json"},
        )

    def __repr__(self) -> str:
        return f"F13Client(base_url={self.base_url!r}, model={self.model!r})"

    async def __aenter__(self) -> "F13Client":
        return self

    async def __aexit__(self, *exc) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    @staticmethod
    def _validate(request: str, labels: bool, language: str, photo: bool) -> str:
        if not isinstance(request, str) or not request.strip():
            raise F13Error("invalid_request", '"request" must be a non-empty string.', status=400)
        text = request.strip()
        if len(text) > MAX_REQUEST_CHARS:
            raise F13Error("invalid_request", f'"request" is longer than {MAX_REQUEST_CHARS} characters.', status=400)
        for name, value in (("labels", labels), ("photo", photo)):
            if not isinstance(value, bool):
                raise F13Error("invalid_request", f'"{name}" must be True or False.', status=400)
        if language not in LANGUAGES:
            raise F13Error("invalid_request", f'"language" must be one of F13\'s 55 codes, not {language!r}.', status=400)
        return text

    async def draw(self, request: str, *, labels: bool = False, language: str = "en", photo: bool = False) -> DrawResult:
        """Ask F13 for one picture. Raises F13Error on any problem (never retries by itself)."""
        text = self._validate(request, labels, language, photo)
        body: dict = {"model": self.model, "messages": [{"role": "user", "content": text}]}
        if labels:
            body["labels"] = True
        if language != "en":
            body["language"] = language
        if photo:
            body["photo"] = True

        await _wait_for_slot()
        t0 = time.perf_counter()
        try:
            res = await self._http.post(
                f"{self.base_url}/chat/completions",
                json=body,
                headers={"Authorization": f"Bearer {self._key}"},
            )
        except httpx.TimeoutException:
            raise F13Error("timeout", "F13 took longer than the timeout.", status=504, ms=_ms(t0)) from None
        except httpx.HTTPError:
            raise F13Error("network_error", "Could not reach F13.", status=502, ms=_ms(t0)) from None
        ms = _ms(t0)

        try:
            data = res.json()
        except ValueError:
            data = {}
        if res.status_code >= 400:
            err = data.get("error") if isinstance(data, dict) else None
            code = str((err or {}).get("code") or _STATUS_CODES.get(res.status_code, "f13_error"))[:60]
            message = str((err or {}).get("message") or f"F13 answered {res.status_code}.")[:300]
            retry = None
            if res.status_code == 429:
                try:
                    retry = float(res.headers.get("retry-after", "1"))
                except ValueError:
                    retry = 1.0
            raise F13Error(code, message.replace(self._key, "***"), status=res.status_code, ms=ms, retry_after=retry)

        svg = (((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "") if isinstance(data, dict) else ""
        if not re.match(r"^\s*<svg[\s>]", svg):
            raise F13Error("not_svg", "F13 did not return an SVG.", status=502, ms=ms)
        photo_png = None
        b64 = (((data.get("generated_image") or {}).get("image") or {}).get("b64_json")) if isinstance(data, dict) else None
        if b64:
            photo_png = base64.b64decode(b64)
        kind, parts, found_labels = analyse(svg)
        return DrawResult(request=text, svg=svg, kind=kind, parts=parts, labels=found_labels, photo_png=photo_png,
                          bytes=len(svg.encode("utf-8")), ms=ms)


def _ms(t0: float) -> int:
    return round((time.perf_counter() - t0) * 1000)
