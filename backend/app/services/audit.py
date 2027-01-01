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

from app.core.config import settings
from app.core.db import session_scope
from app.models import AuditLog
from app.services import fleet

log = logging.getLogger("arcadia.audit")

SKIP_PREFIXES = ("/api/audit", "/api/auth/session", "/ws")
NO_BODY = ("/api/auth/login", "/api/auth/password")      # nothing in these bodies belongs in a log
SECRET_WORDS = ("password", "passwd", "secret", "token", "api_key", "apikey", "authorization", "credential")
MAX_DETAIL = 600


def redact(value):
    """A copy of a JSON value with the values of secret-looking keys masked, at any depth, and without NUL
    characters (PostgreSQL cannot store them)."""
    if isinstance(value, dict):
        clean = {str(k).replace("\0", ""): v for k, v in value.items()}      # first, so "pass\0word" is masked too
        return {k: "[redacted]" if any(w in k.lower() for w in SECRET_WORDS) else redact(v) for k, v in clean.items()}
    if isinstance(value, list):
        return [redact(v) for v in value]
    return value.replace("\0", "") if isinstance(value, str) else value


def body_detail(path: str, body: bytes):
    """What the log keeps of a request body: redacted JSON (shortened when long), or only the size of
    anything else (uploads, malformed JSON) since that cannot be redacted reliably."""
    if not body:
        return None
    if path.startswith(NO_BODY):
        return "[not recorded]"
    try:
        parsed = redact(json.loads(body))
        text = json.dumps(parsed, separators=(",", ":"))
    except (ValueError, RecursionError):      # not JSON, not text at all, or nested too deep
        return f"[{len(body)} bytes, not JSON]"
    return parsed if len(text) <= MAX_DETAIL else text[:MAX_DETAIL] + "..."


def actor_of(request: Request) -> str:
    user = getattr(request.state, "user", None)
    if user:
        return str(user.get("name") or user.get("sub") or "user")
    if settings.auth_required:      # nobody is signed in: do not let a header claim otherwise
        return "anonymous"
    return request.headers.get("x-arcadia-user", "operator")[:80]


async def record(actor: str, action: str, target: str | None = None, detail: dict | None = None, ok: bool = True) -> None:
    action = action.replace("\0", "")[:160]
    try:
        async with session_scope() as s:
            s.add(AuditLog(actor=actor, action=action, target=target, detail=detail or {}, ok=ok))
    except Exception:  # noqa: BLE001 - PostgreSQL refuses some JSON Python accepts (NaN, half a surrogate pair): the action still gets its row
        log.warning("audit detail not recordable for %s", action)
        async with session_scope() as s:
            s.add(AuditLog(actor=actor, action=action, target=target, detail={"status": (detail or {}).get("status"), "body": "[not recordable]"}, ok=ok))
    # only a nudge to reload the log: the detail stays behind the API's own access check
    await fleet.publish_dashboard({"t": "audit", "ts": time.time(), "actor": actor, "action": action, "target": target, "ok": ok})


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
            kept = body_detail(request.url.path, body)
            if kept is not None:
                detail["body"] = kept
            if request.url.query:
                detail["query"] = request.url.query[:200]
            await record(actor_of(request), f"{request.method} {request.url.path}", None, detail, ok=response.status_code < 400)
        except Exception:  # noqa: BLE001 - auditing must never break a request
            log.exception("audit write failed")
        return response
