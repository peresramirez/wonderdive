"""Wonderdive FastAPI application under `/v1` with router autodiscovery."""
from __future__ import annotations

import importlib
import logging
import pkgutil
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from fastapi import APIRouter, Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.core.config import Settings, get_settings, install_secret_log_filter
from app.core.errors import REQUEST_ID_HEADER, register_error_handlers
from app.core.interaction_log import CLIENT_REQUEST_ID_HEADER, InteractionLogMiddleware
from app.core.jobs import job_runner
from app.core.logging import configure_logging
from app.services.gemini import sandbox as gemini_sandbox

logger = logging.getLogger("app.main")


def _already_under_v1(router: APIRouter) -> bool:
    prefix = router.prefix or ""
    if prefix == "/v1" or prefix.startswith("/v1/"):
        return True
    if not prefix and router.routes:
        paths = [getattr(r, "path", "") for r in router.routes]
        return all(p == "/v1" or p.startswith("/v1/") for p in paths)
    return False


def discover_routers(app: FastAPI, package_name: str = "app.routers") -> list[str]:
    """Import every non-private module in `package_name` and mount its `router` under `/v1`."""
    pkg = importlib.import_module(package_name)
    pkg_path = getattr(pkg, "__path__", None)
    if pkg_path is None:
        return []

    mounted: list[str] = []
    module_names = sorted(
        info.name for info in pkgutil.iter_modules(pkg_path) if not info.name.startswith("_")
    )
    for mod_name in module_names:
        full_name = f"{package_name}.{mod_name}"
        module = importlib.import_module(full_name)
        router = getattr(module, "router", None)
        if isinstance(router, APIRouter):
            if _already_under_v1(router):
                app.include_router(router)
            else:
                app.include_router(router, prefix="/v1")
            mounted.append(full_name)
    return mounted


def create_app(
    *,
    routers_package: str = "app.routers",
    settings_override: Settings | None = None,
) -> FastAPI:
    """Create and configure the Wonderdive FastAPI app."""
    configure_logging()
    cfg = settings_override or get_settings()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        install_secret_log_filter()
        active_cfg = settings_override or get_settings()
        prewarm_started = gemini_sandbox.start_prewarm_if_enabled(
            remote_sandbox_enabled=active_cfg.FLAG_REMOTE_SANDBOX,
            gemini_configured=active_cfg.configured()["gemini"],
        )
        try:
            yield
        finally:
            if prewarm_started:
                await gemini_sandbox.stop_prewarm()
            await job_runner.shutdown()

    application = FastAPI(
        title="Wonderdive API",
        version=cfg.APP_VERSION,
        docs_url="/docs",
        openapi_url="/openapi.json",
        lifespan=lifespan,
    )

    if settings_override is not None:
        application.dependency_overrides[get_settings] = lambda: settings_override

    application.add_middleware(
        CORSMiddleware,
        allow_origins=cfg.WEB_ORIGINS,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=[CLIENT_REQUEST_ID_HEADER, REQUEST_ID_HEADER],
    )
    application.add_middleware(InteractionLogMiddleware)

    register_error_handlers(application)

    health_router = APIRouter(prefix="/v1", tags=["health"])

    @health_router.get("/health")
    async def health(current_settings: Settings = Depends(get_settings)) -> dict[str, Any]:
        configured = current_settings.configured()
        payload: dict[str, Any] = {
            "ok": True,
            "version": current_settings.APP_VERSION,
            "flags": current_settings.flags(),
            "configured": configured,
        }
        if configured["gemini"] or gemini_sandbox.is_prewarm_active_or_ready():
            payload["sandbox"] = gemini_sandbox.get_sandbox_health(
                remote_sandbox_enabled=current_settings.FLAG_REMOTE_SANDBOX,
            )
        return payload

    application.include_router(health_router)
    application.state.mounted_routers = discover_routers(application, routers_package)
    return application


app = create_app()
