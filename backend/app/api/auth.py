"""Login, session, password and user management."""
from __future__ import annotations

import asyncio
import ipaddress
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import (COOKIE, DEMO_PASSWORD, DEMO_USER, ROLES, SESSION_TTL_S, Throttle, forget_sessions, hash_password,
                           login_by_address, password_by_user, sign_session, verify_password, verify_session)
from app.core.config import settings
from app.core.db import get_session
from app.models import RevokedSession, User

router = APIRouter(prefix="/auth", tags=["auth"])
Role = Literal["viewer", "operator", "admin"]
_NO_USER_HASH = hash_password("no such user")      # checked when the name is unknown, so both cases take as long
_demo_hash: tuple[str, bool] | None = None         # (stored hash, whether it is still the published password)


class LoginBody(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)


class UserIn(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[A-Za-z0-9._-]+$")
    password: str = Field(min_length=8, max_length=256)
    role: Role = "operator"


class UserPatch(BaseModel):
    role: Role | None = None
    password: str | None = Field(default=None, min_length=8, max_length=256)


class PasswordBody(BaseModel):
    current: str = Field(min_length=1, max_length=256)
    new: str = Field(min_length=8, max_length=256)


def _user_out(u: User) -> dict:
    return {"id": u.id, "username": u.username, "role": u.role, "created_at": u.created_at.isoformat() if u.created_at else None}


async def _demo_login(s: AsyncSession) -> bool:
    """Whether the published demo sign-in (Admin / @dm1n) still works: the login page only shows it then."""
    global _demo_hash
    stored = (await s.execute(select(User.password_hash).where(User.username == DEMO_USER))).scalar_one_or_none()
    if stored is None:
        return False
    if _demo_hash is None or _demo_hash[0] != stored:
        _demo_hash = (stored, await asyncio.to_thread(verify_password, DEMO_PASSWORD, stored))
    return _demo_hash[1]


def _start_session(u: User, request: Request, response: Response) -> None:
    token = sign_session({"id": u.id, "username": u.username, "role": u.role, "session_version": u.session_version})
    request.state.user = {"sub": u.id, "name": u.username, "role": u.role}   # so the audit row names who signed in
    secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    response.set_cookie(COOKIE, token, max_age=SESSION_TTL_S, httponly=True, samesite="lax", secure=secure, path="/")


def _address(request: Request) -> str:
    """The client address the sign-in limit counts by. An IPv6 client can pick any address in its /64, so that counts as one."""
    host = request.client.host if request.client else "?"
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return host
    return f"{int(ip) >> 64:x}/64" if ip.version == 6 and not ip.ipv4_mapped else host


def _take(throttle: Throttle, key: str) -> None:
    """Count an attempt or answer 429. Call it before the first await, or parallel requests all pass."""
    wait = throttle.take(key)
    if wait:
        raise HTTPException(429, f"too many failed sign-ins; try again in {wait} s", headers={"Retry-After": str(wait)})


@router.get("/session")
async def session(request: Request, s: AsyncSession = Depends(get_session)):
    """Who is logged in (if anyone) and whether the deployment requires a login."""
    user = getattr(request.state, "user", None)
    return {"auth_required": settings.auth_required, "user": {"id": user["sub"], "username": user["name"], "role": user["role"]} if user else None,
            "roles": list(ROLES), "demo_login": settings.auth_required and await _demo_login(s)}


@router.get("/check", status_code=204, include_in_schema=False)
async def check(request: Request):
    """For the reverse proxy (Caddy forward_auth): 204 when the caller may use the dashboard, else 401."""
    if settings.auth_required and getattr(request.state, "user", None) is None:
        raise HTTPException(401, "login required")


@router.post("/login")
async def login(body: LoginBody, response: Response, request: Request, s: AsyncSession = Depends(get_session)):
    address = _address(request)
    _take(login_by_address, address)
    u = (await s.execute(select(User).where(User.username == body.username))).scalar_one_or_none()
    # hashed in a thread: it takes tens of milliseconds and this event loop also carries the robots' commands
    ok = await asyncio.to_thread(verify_password, body.password, u.password_hash if u else _NO_USER_HASH)
    if u is None or not ok:
        raise HTTPException(401, "wrong username or password")
    login_by_address.give_back(address)      # only this attempt: an own account must not reset the limit for guessing others
    _start_session(u, request, response)
    return {"user": _user_out(u)}


@router.post("/logout")
async def logout(request: Request, response: Response, s: AsyncSession = Depends(get_session)):
    """End this session (other devices of the same account stay signed in)."""
    data = verify_session(request.cookies.get(COOKIE))
    if data:
        now = datetime.now(timezone.utc)
        await s.execute(delete(RevokedSession).where(RevokedSession.expires_at < now))
        await s.merge(RevokedSession(jti=data["jti"], expires_at=datetime.fromtimestamp(data["exp"], timezone.utc)))
        await s.commit()
        forget_sessions()
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


@router.post("/password")
async def change_password(body: PasswordBody, request: Request, response: Response, s: AsyncSession = Depends(get_session)):
    """Change your own password. Every other session of the account ends; this one continues."""
    me = getattr(request.state, "user", None)
    if me is None:
        raise HTTPException(401, "login required")
    _take(password_by_user, me["sub"])
    u = await s.get(User, me["sub"])
    if u is None:
        raise HTTPException(401, "login required")
    if not await asyncio.to_thread(verify_password, body.current, u.password_hash):
        raise HTTPException(403, "the current password is wrong")
    password_by_user.clear(u.id)
    u.password_hash = await asyncio.to_thread(hash_password, body.new)
    u.session_version += 1
    await s.commit()
    forget_sessions()
    _start_session(u, request, response)
    return {"ok": True}


@router.get("/users")
async def list_users(s: AsyncSession = Depends(get_session)):
    rows = (await s.execute(select(User).order_by(User.created_at))).scalars().all()
    return [_user_out(u) for u in rows]


@router.post("/users", status_code=201)
async def create_user(body: UserIn, s: AsyncSession = Depends(get_session)):
    if (await s.execute(select(User).where(User.username == body.username))).scalar_one_or_none():
        raise HTTPException(409, "username taken")
    u = User(username=body.username, password_hash=await asyncio.to_thread(hash_password, body.password), role=body.role)
    s.add(u)
    await s.commit()
    await s.refresh(u)
    return _user_out(u)


async def _keep_an_admin(s: AsyncSession, leaving: User) -> None:
    if leaving.role != "admin":
        return
    # lock the admin rows so two concurrent requests cannot each remove "the other" admin
    admins = (await s.execute(select(User.id).where(User.role == "admin").with_for_update())).scalars().all()
    if len(admins) <= 1:
        raise HTTPException(409, "this is the only admin account")


@router.patch("/users/{user_id}")
async def update_user(user_id: str, body: UserPatch, request: Request, s: AsyncSession = Depends(get_session)):
    """Change another account's role or reset its password; it has to sign in again."""
    me = getattr(request.state, "user", None)
    if me and me.get("sub") == user_id:
        raise HTTPException(409, "use 'change password' for your own account; another admin must change your role")
    u = await s.get(User, user_id)
    if u is None:
        raise HTTPException(404, "user not found")
    new_role = body.role is not None and body.role != u.role
    if new_role:
        await _keep_an_admin(s, u)
        u.role = body.role
    if body.password:
        u.password_hash = await asyncio.to_thread(hash_password, body.password)
    if new_role or body.password:
        u.session_version += 1
    await s.commit()
    forget_sessions()
    return _user_out(u)


@router.delete("/users/{user_id}")
async def delete_user(user_id: str, request: Request, s: AsyncSession = Depends(get_session)):
    me = getattr(request.state, "user", None)
    if me and me.get("sub") == user_id:
        raise HTTPException(409, "you cannot delete your own account")
    u = await s.get(User, user_id)
    if u is None:
        raise HTTPException(404, "user not found")
    await _keep_an_admin(s, u)
    await s.delete(u)
    await s.commit()
    forget_sessions()
    return {"ok": True}
