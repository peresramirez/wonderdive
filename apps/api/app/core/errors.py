"""Consistent JSON error envelope and request-id tracking (`docs/api.md`).

Every error response has the shape:
    {"error": {"code": "...", "message": "..."}, "request_id": "..."}
"""
from __future__ import annotations

import logging
import re
import uuid
from collections.abc import Mapping
from contextvars import ContextVar

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.core.config import redact_secrets
from app.services.f13 import F13Error

logger = logging.getLogger("app.errors")

REQUEST_ID_HEADER = "X-Request-ID"
_SAFE_REQUEST_ID = re.compile(r"^[A-Za-z0-9._\-]{1,64}$")
request_id_ctx: ContextVar[str] = ContextVar("request_id", default="")

_HTTP_STATUS_CODES: dict[int, str] = {
    400: "bad_request",
    401: "unauthorized",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    409: "conflict",
    413: "payload_too_large",
    415: "unsupported_media_type",
    422: "validation_error",
    429: "rate_limited",
    500: "internal_error",
    502: "bad_gateway",
    503: "service_unavailable",
    504: "gateway_timeout",
}


def resolve_request_id(raw_header: str | None) -> str:
    """Reuse a caller-supplied X-Request-ID only when it matches safe ASCII bounds."""
    if raw_header:
        candidate = raw_header.strip()
        if _SAFE_REQUEST_ID.match(candidate):
            return candidate
    return uuid.uuid4().hex


def get_request_id(request: Request | None = None) -> str:
    """Return the active request_id from request.state, contextvar, or a fresh UUID."""
    if request is not None:
        rid = getattr(request.state, "request_id", None)
        if isinstance(rid, str) and rid:
            return rid
    ctx_rid = request_id_ctx.get()
    if ctx_rid:
        return ctx_rid
    fresh = uuid.uuid4().hex
    if request is not None:
        request.state.request_id = fresh
    return fresh


class ApiError(Exception):
    """Domain/API error converted into the standard JSON error shape."""

    def __init__(
        self,
        code: str,
        message: str,
        status: int = 400,
        *,
        status_code: int | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        effective_status = status_code if status_code is not None else status
        safe_message = redact_secrets(message)
        super().__init__(safe_message)
        self.code = code
        self.message = safe_message
        self.status = effective_status
        self.headers = dict(headers) if headers else {}

    def __repr__(self) -> str:
        return f"ApiError(code={self.code!r}, status={self.status}, message={self.message!r})"


def error_response(
    request: Request,
    *,
    code: str,
    message: str,
    status: int,
    headers: Mapping[str, str] | None = None,
) -> JSONResponse:
    rid = get_request_id(request)
    out_headers = dict(headers) if headers else {}
    out_headers[REQUEST_ID_HEADER] = rid
    return JSONResponse(
        status_code=status,
        headers=out_headers,
        content={
            "error": {
                "code": code,
                "message": redact_secrets(message),
            },
            "request_id": rid,
        },
    )


def register_error_handlers(app: FastAPI) -> None:
    """Register exception handlers producing the `docs/api.md` error shape."""

    @app.exception_handler(ApiError)
    async def _handle_api_error(request: Request, exc: ApiError) -> JSONResponse:
        return error_response(
            request,
            code=exc.code,
            message=exc.message,
            status=exc.status,
            headers=exc.headers,
        )

    @app.exception_handler(F13Error)
    async def _handle_f13_error(request: Request, exc: F13Error) -> JSONResponse:
        code = exc.code if exc.code.startswith("f13_") else f"f13_{exc.code}"
        headers: dict[str, str] = {}
        if exc.retry_after is not None:
            headers["Retry-After"] = str(max(1, round(exc.retry_after)))
        return error_response(
            request,
            code=code,
            message=exc.message,
            status=exc.status or 502,
            headers=headers,
        )

    @app.exception_handler(StarletteHTTPException)
    async def _handle_http_exception(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        code = _HTTP_STATUS_CODES.get(exc.status_code, "http_error")
        if isinstance(exc.detail, dict):
            code = str(exc.detail.get("code") or code)
            message = str(exc.detail.get("message") or exc.detail)
        elif isinstance(exc.detail, str) and exc.detail:
            message = exc.detail
        else:
            message = "Request failed."
        return error_response(
            request,
            code=code,
            message=message,
            status=exc.status_code,
            headers=exc.headers,
        )

    @app.exception_handler(RequestValidationError)
    async def _handle_validation_error(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        parts: list[str] = []
        for err in exc.errors()[:5]:
            loc = ".".join(str(x) for x in err.get("loc", ()) if x != "body")
            msg = str(err.get("msg", "Invalid value"))
            parts.append(f"{loc}: {msg}" if loc else msg)
        summary = "; ".join(parts) if parts else "Invalid request payload."
        return error_response(
            request,
            code="validation_error",
            message=summary,
            status=422,
        )

    @app.exception_handler(Exception)
    async def _handle_unexpected_error(request: Request, exc: Exception) -> JSONResponse:
        rid = get_request_id(request)
        logger.error(
            "Unhandled error [%s]: %s (%s)",
            rid,
            type(exc).__name__,
            redact_secrets(str(exc)),
        )
        return error_response(
            request,
            code="internal_error",
            message="Internal server error.",
            status=500,
        )
