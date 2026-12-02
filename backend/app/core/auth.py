"""Identity: users with roles, pbkdf2 passwords, HMAC-signed session cookies (standard library only).

Roles: viewer (read only), operator (every farm and fleet action), admin (also manages users).
With ARCADIA_AUTH_REQUIRED=false (the default for a private demo) nothing is enforced, but a
logged-in user is still recognised so the audit log names them.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time

from app.core.config import settings

ROLES = ("viewer", "operator", "admin")
REVOKED: set[str] = set()      # user ids deleted while their cookies are still valid (single API process)
COOKIE = "arcadia_session"
SESSION_TTL_S = 12 * 3600
PBKDF2_ROUNDS = 240_000


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ROUNDS)
    return f"pbkdf2${PBKDF2_ROUNDS}${base64.b64encode(salt).decode()}${base64.b64encode(dk).decode()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, rounds, salt, dk = stored.split("$")
        got = hashlib.pbkdf2_hmac("sha256", password.encode(), base64.b64decode(salt), int(rounds))
        return hmac.compare_digest(got, base64.b64decode(dk))
    except (ValueError, TypeError):
        return False


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def sign_session(user: dict, ttl_s: int = SESSION_TTL_S) -> str:
    body = _b64(json.dumps({"sub": user["id"], "name": user["username"], "role": user["role"], "exp": int(time.time()) + ttl_s},
                           separators=(",", ":")).encode())
    sig = _b64(hmac.new(settings.secret_key.encode(), body.encode(), hashlib.sha256).digest())
    return f"{body}.{sig}"


def verify_session(token: str | None) -> dict | None:
    if not token or "." not in token:
        return None
    body, sig = token.rsplit(".", 1)
    want = _b64(hmac.new(settings.secret_key.encode(), body.encode(), hashlib.sha256).digest())
    if not hmac.compare_digest(want, sig):
        return None
    try:
        data = json.loads(_unb64(body))
    except (ValueError, json.JSONDecodeError):
        return None
    if data.get("exp", 0) < time.time() or data.get("sub") in REVOKED:
        return None
    return data


def role_allows(role: str | None, method: str, path: str) -> bool:
    """What a role may do. Reads are open to every logged-in user; writes need operator; user
    management needs admin."""
    if path.startswith("/api/auth/users"):
        return role == "admin"
    if method in ("GET", "HEAD", "OPTIONS"):
        return role in ROLES
    return role in ("operator", "admin")
