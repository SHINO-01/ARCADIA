"""safety: keep-out / slow zones and the audit log

Revision ID: 0007
Revises: 0006
"""
from alembic import op

from app.core.db import Base
import app.models  # noqa: F401

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    for t in ("zones", "audit_log"):
        Base.metadata.tables[t].create(bind=bind, checkfirst=True)


def downgrade() -> None:
    for t in ("audit_log", "zones"):
        op.drop_table(t)
