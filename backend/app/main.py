"""ARCADIA Orchestrator - FastAPI application entry point."""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy.exc import SQLAlchemyError

from app.api import chaos, farms, fleet, incidents, missions, telemetry, world
from app.bridge.manager import bridge
from app.core.config import settings
from app.services import fleet as fleet_svc
from app.services.world_engine import world as world_engine
from app.core.logging import configure_logging

configure_logging()
log = logging.getLogger("arcadia")


class JsonLog(logging.Formatter):
    """One JSON object per line (ARCADIA_LOG_JSON=true) for log shippers; plain text otherwise."""
    def format(self, record: logging.LogRecord) -> str:
        import json as _json
        d = {"ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S"), "level": record.levelname, "logger": record.name, "msg": record.getMessage()}
        if record.exc_info:
            d["exc"] = self.formatException(record.exc_info)
        return _json.dumps(d, separators=(",", ":"))


if settings.log_json:
    for h in logging.getLogger().handlers or [logging.StreamHandler()]:
        h.setFormatter(JsonLog())
        if h not in logging.getLogger().handlers:
            logging.getLogger().addHandler(h)
    for name in ("uvicorn", "uvicorn.access", "uvicorn.error"):
        for h in logging.getLogger(name).handlers:
            h.setFormatter(JsonLog())


async def _bootstrap_admin() -> None:
    """The first admin account from ARCADIA_ADMIN_USER / ARCADIA_ADMIN_PASSWORD (once, if no users exist)."""
    from sqlalchemy import select

    from app.core.auth import hash_password
    from app.core.db import session_scope
    from app.models import User
    try:
        async with session_scope() as s:
            if (await s.execute(select(User.id).limit(1))).first():
                return
            if not settings.admin_password:
                if settings.auth_required:
                    log.error("auth is required but no users exist and ARCADIA_ADMIN_PASSWORD is unset: nobody can log in")
                return
            s.add(User(username=settings.admin_user, password_hash=hash_password(settings.admin_password), role="admin"))
            log.info("created the first admin user '%s'", settings.admin_user)
    except Exception:  # noqa: BLE001
        log.exception("admin bootstrap failed")


@asynccontextmanager
async def lifespan(app: FastAPI):
    log.info("Starting %s (bridge_mode=%s)", settings.app_name, settings.bridge_mode)
    await _bootstrap_admin()
    await bridge.start()
    world_engine.start()
    try:
        await world_engine.load(await fleet_svc.get_active_farm_id())
    except Exception:  # noqa: BLE001 - never block startup on the world model
        log.exception("world model failed to load")
    try:
        yield
    finally:
        await world_engine.stop()
        await bridge.stop()


app = FastAPI(title=settings.app_name, version="0.1.0", lifespan=lifespan,
              docs_url="/api/docs", openapi_url="/api/openapi.json")
app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins.split(","), allow_methods=["*"], allow_headers=["*"])

from app.api import audit as audit_api, auth as auth_api, ops as ops_api, zones as zones_api  # noqa: E402
from app.services.audit import AuditMiddleware  # noqa: E402
from app.core.auth import COOKIE, resolve, role_allows  # noqa: E402
from starlette.middleware.base import BaseHTTPMiddleware  # noqa: E402
from starlette.responses import JSONResponse  # noqa: E402

OPEN_PATHS = ("/api/auth/login", "/api/auth/session", "/api/health", "/api/ready", "/api/metrics", "/api/docs", "/api/openapi.json", "/api/auth/check")


class AuthMiddleware(BaseHTTPMiddleware):
    """Reads the session cookie into request.state.user; enforces login and roles when required."""
    async def dispatch(self, request, call_next):
        path = request.url.path
        try:
            request.state.user = await resolve(request.cookies.get(COOKIE))
        except (SQLAlchemyError, OSError):      # cannot check the session: refuse rather than trust the cookie
            log.exception("session check failed")
            request.state.user = None
            if settings.auth_required and path.startswith("/api") and path not in OPEN_PATHS:
                return JSONResponse({"detail": "sign-in cannot be checked: the database is unavailable"}, status_code=503)
        if settings.auth_required and path.startswith("/api") and path not in OPEN_PATHS:
            user = request.state.user
            if user is None:
                return JSONResponse({"detail": "login required"}, status_code=401)
            if not role_allows(user.get("role"), request.method, path):
                return JSONResponse({"detail": f"your role ({user.get('role')}) may not do this"}, status_code=403)
        return await call_next(request)


app.add_middleware(AuditMiddleware)   # added first = inner: runs after AuthMiddleware has set request.state.user
app.add_middleware(AuthMiddleware)    # added last = outermost
for r in (farms.router, world.router, fleet.router, missions.router, incidents.router, chaos.router, telemetry.router, zones_api.router, audit_api.router, auth_api.router, ops_api.router):
    app.include_router(r, prefix="/api")


# Live telemetry socket lives at the root (Caddy routes /ws/* here), not under the /api prefix.
app.add_api_websocket_route("/ws/telemetry", telemetry.ws_telemetry)


@app.get("/api/health")
async def health():
    return {"ok": True, "bridge": bridge.mode}
