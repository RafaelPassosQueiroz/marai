"""Remove the obsolete Google identity while preserving local accounts."""
from alembic import op
import sqlalchemy as sa

revision = "006"
down_revision = "005"
branch_labels = depends_on = None

EMAIL_WHITESPACE = (
    " \t\n\r\v\f\x1c\x1d\x1e\x1f\x85\xa0\u1680\u2000\u2001\u2002\u2003"
    "\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)


def sqlite_users():
    # SQLite reflection skips expression indexes. Include email uniqueness
    # explicitly when rebuilding the table to remove the UNIQUE Google column.
    table = sa.Table("users", sa.MetaData(), autoload_with=op.get_bind())
    if not any(index.name == "uq_users_email_normalized" for index in table.indexes):
        sa.Index("uq_users_email_normalized", sa.func.lower(sa.func.trim(
            table.c.email, sa.literal_column(f"'{EMAIL_WHITESPACE}'"))), unique=True)
    return table


def upgrade():
    if op.get_bind().dialect.name == "sqlite":
        with op.batch_alter_table("users", copy_from=sqlite_users()) as batch:
            batch.drop_column("google_sub")
    else:
        op.drop_column("users", "google_sub")


def downgrade():
    # Removed external identities cannot be recovered by a schema rollback.
    if op.get_bind().dialect.name == "sqlite":
        with op.batch_alter_table("users", copy_from=sqlite_users()) as batch:
            batch.add_column(sa.Column("google_sub", sa.String(255)))
            batch.create_unique_constraint("uq_users_google_sub", ["google_sub"])
    else:
        op.add_column("users", sa.Column("google_sub", sa.String(255)))
        op.create_unique_constraint("uq_users_google_sub", "users", ["google_sub"])
