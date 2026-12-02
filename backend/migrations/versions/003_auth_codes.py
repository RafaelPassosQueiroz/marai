"""Replace pending email links with single-use codes."""

import sqlalchemy as sa
from alembic import op

revision = "003"
down_revision = "002"


def upgrade():
    op.create_table(
        "auth_codes",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("purpose", sa.String(16), nullable=False),
        sa.Column("code_hmac", sa.String(64), nullable=False),
        sa.Column("attempts_remaining", sa.Integer, nullable=False),
        sa.Column("issued_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("attempts_remaining BETWEEN 0 AND 5", name="ck_auth_codes_attempts"),
    )
    op.create_index("ix_auth_codes_user_purpose", "auth_codes", ["user_id", "purpose"])
    op.create_index("ix_auth_codes_issued_at", "auth_codes", ["issued_at"])
    op.create_index(
        "uq_auth_codes_active", "auth_codes", ["user_id", "purpose"], unique=True,
        postgresql_where=sa.text("attempts_remaining > 0"),
        sqlite_where=sa.text("attempts_remaining > 0"),
    )
    op.drop_table("auth_tokens")


def downgrade():
    op.create_table(
        "auth_tokens",
        sa.Column("token_hash", sa.String(64), primary_key=True),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("purpose", sa.String(16), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_auth_tokens_user_purpose", "auth_tokens", ["user_id", "purpose"])
    op.create_index("ix_auth_tokens_expires_at", "auth_tokens", ["expires_at"])
    op.drop_table("auth_codes")
