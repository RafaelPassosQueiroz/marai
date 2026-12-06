"""Private provider credentials, one-use grants and quota counters."""
from alembic import op
import sqlalchemy as sa

revision = "005"
down_revision = "004"
branch_labels = depends_on = None


def upgrade():
    op.create_table("ai_credentials",
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("provider", sa.String(16), primary_key=True),
        sa.Column("disabled", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("sealed", sa.Text(), nullable=False), sa.Column("version", sa.String(32), nullable=False),
        sa.Column("revision", sa.String(36), nullable=False))
    op.create_table("ai_grants",
        sa.Column("session_hash", sa.String(64), sa.ForeignKey("sessions.token_hash", ondelete="CASCADE"), primary_key=True),
        sa.Column("state_hash", sa.String(64), nullable=False), sa.Column("verifier", sa.Text(), nullable=False),
        sa.Column("version", sa.String(32), nullable=False), sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False))
    op.create_table("ai_capacity", sa.Column("bucket", sa.String(128), primary_key=True),
                    sa.Column("value", sa.JSON(), nullable=False))


def downgrade():
    for table in ("ai_capacity", "ai_grants", "ai_credentials"):
        op.drop_table(table)
