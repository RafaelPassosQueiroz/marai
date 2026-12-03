"""Add moderation approvals and a recoverable conversation turn lease."""

from alembic import op
import sqlalchemy as sa

revision = "004"
down_revision = "003"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("characters", sa.Column("profile_approval", sa.String(64)))
    op.add_column("conversations", sa.Column("profile_approval", sa.String(64)))
    op.add_column("conversations", sa.Column("summary_approval", sa.String(64)))
    op.add_column("conversations", sa.Column("pending_request_id", sa.String(36)))
    op.add_column("conversations", sa.Column("pending_token", sa.String(36)))
    op.add_column("conversations", sa.Column("pending_until", sa.DateTime(timezone=True)))
    op.add_column("messages", sa.Column("speech_approval", sa.String(64)))


def downgrade():
    op.drop_column("messages", "speech_approval")
    for column in ("pending_until", "pending_token", "pending_request_id", "summary_approval", "profile_approval"):
        op.drop_column("conversations", column)
    op.drop_column("characters", "profile_approval")
