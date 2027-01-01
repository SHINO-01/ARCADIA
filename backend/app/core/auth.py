"""Identity: users with roles, pbkdf2 passwords, HMAC-signed session cookies (standard library only).

Roles: viewer (read only), operator (every farm and fleet action), admin (also manages users).
The cookie only names the user and the session: `resolve` checks both against the database, so signing
out, deleting an account and changing a password or role all take effect at once and survive a restart.
With ARCADIA_AUTH_REQUIRED=false (the default for a private demo) nothing is enforced, but a
logged-in user is still recognised so the audit log names them.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import time
from collections import deque

from app.core.config import settings

ROLES = ("viewer", "operator", "admin")
COOKIE = "arcadia_session"
SESSION_TTL_S = 12 * 3600
PBKDF2_ROUNDS = 240_000
DEMO_USER, DEMO_PASSWORD = "Admin", "@dm1n"      # the published demo sign-in (README)
MIN_SECRET_LEN = 32
log = logging.getLogger("arcadia.auth")


def _signing_key() -> bytes:
    """ARCADIA_SECRET_KEY, or a random key for this process when it is unset, short or a published
    default: anyone could forge an admin cookie with a key that is in the repository."""
    key = settings.secret_key.strip()
    if len(key) >= MIN_SECRET_LEN and "change-me" not in key:
        return key.encode()
    if settings.auth_required:
        log.warning("ARCADIA_SECRET_KEY is unset, a published default or under %d characters: using a random key, "
                    "so everyone is signed out when the API restarts. Set a random value in .env (setup.sh does).", MIN_SECRET_LEN)
    return secrets.token_hex(32).encode()


_KEY = _signing_key()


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
    body = _b64(json.dumps({"sub": user["id"], "name": user["username"], "role": user["role"], "ver": user.get("session_version", 0),
                            "jti": secrets.token_hex(12), "exp": int(time.time()) + ttl_s},
                           separators=(",", ":")).encode())
    sig = _b64(hmac.new(_KEY, body.encode(), hashlib.sha256).digest())
    return f"{body}.{sig}"


def verify_session(token: str | None) -> dict | None:
    """Signature and expiry only; `resolve` also checks the account and session still exist."""
    if not token or "." not in token:
        return None
    body, sig = token.rsplit(".", 1)
    want = _b64(hmac.new(_KEY, body.encode(), hashlib.sha256).digest())
    if not hmac.compare_digest(want, sig):
        return None
    try:
        data = json.loads(_unb64(body))
    except (ValueError, json.JSONDecodeError):
        return None
    if data.get("exp", 0) < time.time() or not data.get("jti"):
        return None
    return data


# ------------------------------------------------------------------ sessions checked against the database
_CACHE_S = 5.0
_cache: dict[str, tuple[float, dict | None]] = {}      # session id -> (checked at, user or None)


def forget_sessions() -> None:
    """Drop cached session checks (after a sign-out or any account change). The API is one process."""
    _cache.clear()


async def resolve(token: str | None) -> dict | None:
    """The signed-in user, or None. Name and role come from the database, not from the cookie."""
    data = verify_session(token)
    if data is None:
        return None
    now = time.monotonic()
    hit = _cache.get(data["jti"])
    if hit and now - hit[0] < _CACHE_S:
        return hit[1]
    from app.core.db import session_scope
    from app.models import RevokedSession, User
    async with session_scope() as s:
        u = await s.get(User, data["sub"])
        ok = u is not None and u.session_version == data.get("ver") and await s.get(RevokedSession, data["jti"]) is None
        user = {**data, "name": u.username, "role": u.role} if ok else None
    if len(_cache) > 2000:
        _cache.clear()
    _cache[data["jti"]] = (now, user)
    return user


# ------------------------------------------------------------------ sign-in throttle
class Throttle:
    """Wrong passwords per key in a sliding window (in memory: the API is one process). An attempt counts
    before its password is checked, so parallel guesses cannot slip past the limit; a right one is given back."""

    def __init__(self, limit: int, window_s: float) -> None:
        self.limit, self.window_s = limit, window_s
        self._tries: dict[str, deque[float]] = {}

    def take(self, key: str, now: float | None = None) -> int:
        """Count an attempt and return 0, or the seconds to wait when none are left (then nothing is counted)."""
        now = time.monotonic() if now is None else now
        if len(self._tries) > 5000:      # bounded: forget keys whose window has passed
            for k in [k for k, q in self._tries.items() if not q or now - q[-1] >= self.window_s]:
                del self._tries[k]
        q = self._tries.setdefault(key, deque())
        while q and now - q[0] >= self.window_s:
            q.popleft()
        if len(q) >= self.limit:
            return max(1, int(self.window_s - (now - q[0])) + 1)
        q.append(now)
        return 0

    def give_back(self, key: str) -> None:
        q = self._tries.get(key)
        if q:
            q.pop()
        if not q:
            self._tries.pop(key, None)

    def clear(self, key: str) -> None:
        self._tries.pop(key, None)


# Sign-ins are limited per address only. A limit per account would add little (one address can guess no
# faster than this anyway) and would let a stranger keep the owner out by guessing wrong on purpose.
login_by_address = Throttle(20, 60.0)
password_by_user = Throttle(10, 60.0)     # the current password, when changing it


def role_allows(role: str | None, method: str, path: str) -> bool:
    """What a role may do. Reads are open to every logged-in user; writes need operator; user
    management needs admin."""
    if path in ("/api/auth/logout", "/api/auth/password"):      # your own session and password
        return role in ROLES
    if path.startswith("/api/auth/users"):
        return role == "admin"
    if method in ("GET", "HEAD", "OPTIONS"):
        return role in ROLES
    return role in ("operator", "admin")
