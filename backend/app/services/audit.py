"""Audit log: who did what, when. Every state-changing request to the API is recorded by the
middleware below (method, path, actor, outcome, a short copy of the body), so operator actions
(dispatch, routes, e-stop, recoveries, zones, chaos, world changes) are traceable without each
endpoint having to remember to log."""
from __future__ import annotations

import json
import logging
import time

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request

from app.core.db import session_scope
from app.models import AuditLog
from app.services import fleet

log = logging.getLogger("arcadia.audit")

SKIP_PREFIXES = ("/api/audit", "/api/auth/session", "/ws")
MAX_DETAIL = 600


def actor_of(request: Request) -> str:
    user = getattr(request.state, "user", None)
    if user:
        return str(user.get("name") or user.get("sub") or "user")
    return request.headers.get("x-arcadia-user", "operator")


async def record(actor: str, action: str, target: str | None = None, detail: dict | None = None, ok: bool = True) -> None:
    async with session_scope() as s:
        s.add(AuditLog(actor=actor, action=action, target=target, detail=detail or {}, ok=ok))
    await fleet.publish_dashboard({"t": "audit", "ts": time.time(), "actor": actor, "action": action, "target": target,
                                   "detail": detail or {}, "ok": ok})


class AuditMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        if request.method in ("GET", "HEAD", "OPTIONS") or not request.url.path.startswith("/api") or request.url.path.startswith(SKIP_PREFIXES):
            return await call_next(request)
        body = b""
        try:
            body = await request.body()
        except Exception:  # noqa: BLE001
            pass
        response = await call_next(request)
        try:
            detail: dict = {"status": response.status_code}
            if body:
                try:
                    parsed = json.loads(body)
                    detail["body"] = parsed if len(body) <= MAX_DETAIL else json.loads(body[:MAX_DETAIL].rsplit(b",", 1)[0] + b"}") if False else str(body[:MAX_DETAIL], "utf-8", "replace")
                except json.JSONDecodeError:
                    detail["body"] = str(body[:MAX_DETAIL], "utf-8", "replace")
            if request.url.query:
                detail["query"] = request.url.query[:200]
            await record(actor_of(request), f"{request.method} {request.url.path}", None, detail, ok=response.status_code < 400)
        except Exception:  # noqa: BLE001 - auditing must never break a request
            log.exception("audit write failed")
        return response
