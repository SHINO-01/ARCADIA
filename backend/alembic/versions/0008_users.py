"""identity: users with roles

Revision ID: 0008
Revises: 0007
"""
from alembic import op

from app.core.db import Base
import app.models  # noqa: F401

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    Base.metadata.tables["users"].create(bind=op.get_bind(), checkfirst=True)


def downgrade() -> None:
    op.drop_table("users")
