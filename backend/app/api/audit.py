"""Audit log: operator actions, newest first."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import get_session
from app.models import AuditLog

router = APIRouter(prefix="/audit", tags=["audit"])


@router.get("")
async def list_audit(limit: int = Query(100, le=1000), actor: str | None = None, s: AsyncSession = Depends(get_session)):
    q = select(AuditLog).order_by(AuditLog.ts.desc()).limit(limit)
    if actor:
        q = q.where(AuditLog.actor == actor)
    rows = (await s.execute(q)).scalars().all()
    return [{"id": r.id, "ts": r.ts.isoformat(), "actor": r.actor, "action": r.action, "target": r.target, "detail": r.detail, "ok": r.ok}
            for r in rows]
