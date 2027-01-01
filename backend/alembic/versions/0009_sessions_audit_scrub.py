"""server-checked sessions; remove passwords that earlier versions wrote to the audit log

Revision ID: 0009
Revises: 0008
"""
from alembic import op

from app.core.db import Base
import app.models  # noqa: F401

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 0001/0008 create tables from the current metadata, so on a fresh database the column already exists
    op.execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0")
    Base.metadata.tables["revoked_sessions"].create(bind=op.get_bind(), checkfirst=True)
    # Request bodies of sign-ins and account changes held passwords in clear text. Multipart and
    # oversized bodies were stored as raw text, so any of those that mention a password go too.
    op.execute("UPDATE audit_log SET detail = detail - 'body' WHERE action LIKE '%/api/auth/%' OR detail->>'body' ILIKE '%password%'")


def downgrade() -> None:
    op.drop_table("revoked_sessions")
    op.drop_column("users", "session_version")
