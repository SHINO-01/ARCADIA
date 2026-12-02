"""Login, session and user management."""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import COOKIE, REVOKED, ROLES, SESSION_TTL_S, hash_password, sign_session, verify_password
from app.core.config import settings
from app.core.db import get_session
from app.models import User

router = APIRouter(prefix="/auth", tags=["auth"])


class LoginBody(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)


class UserIn(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[A-Za-z0-9._-]+$")
    password: str = Field(min_length=8, max_length=256)
    role: Literal["viewer", "operator", "admin"] = "operator"


def _user_out(u: User) -> dict:
    return {"id": u.id, "username": u.username, "role": u.role, "created_at": u.created_at.isoformat() if u.created_at else None}


@router.get("/session")
async def session(request: Request):
    """Who is logged in (if anyone) and whether the deployment requires a login."""
    user = getattr(request.state, "user", None)
    return {"auth_required": settings.auth_required, "user": {"id": user["sub"], "username": user["name"], "role": user["role"]} if user else None,
            "roles": list(ROLES)}


@router.post("/login")
async def login(body: LoginBody, response: Response, request: Request, s: AsyncSession = Depends(get_session)):
    u = (await s.execute(select(User).where(User.username == body.username))).scalar_one_or_none()
    if u is None or not verify_password(body.password, u.password_hash):
        raise HTTPException(401, "wrong username or password")
    token = sign_session({"id": u.id, "username": u.username, "role": u.role})
    request.state.user = {"sub": u.id, "name": u.username, "role": u.role}   # so the audit row names who logged in
    secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    response.set_cookie(COOKIE, token, max_age=SESSION_TTL_S, httponly=True, samesite="lax", secure=secure, path="/")
    return {"user": _user_out(u)}


@router.post("/logout")
async def logout(response: Response):
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


@router.get("/users")
async def list_users(s: AsyncSession = Depends(get_session)):
    rows = (await s.execute(select(User).order_by(User.created_at))).scalars().all()
    return [_user_out(u) for u in rows]


@router.post("/users", status_code=201)
async def create_user(body: UserIn, s: AsyncSession = Depends(get_session)):
    if (await s.execute(select(User).where(User.username == body.username))).scalar_one_or_none():
        raise HTTPException(409, "username taken")
    u = User(username=body.username, password_hash=hash_password(body.password), role=body.role)
    s.add(u)
    await s.commit()
    await s.refresh(u)
    return _user_out(u)


@router.delete("/users/{user_id}")
async def delete_user(user_id: str, request: Request, s: AsyncSession = Depends(get_session)):
    me = getattr(request.state, "user", None)
    if me and me.get("sub") == user_id:
        raise HTTPException(409, "you cannot delete your own account")
    u = await s.get(User, user_id)
    if u is None:
        raise HTTPException(404, "user not found")
    await s.delete(u)
    await s.commit()
    REVOKED.add(user_id)
    return {"ok": True}
