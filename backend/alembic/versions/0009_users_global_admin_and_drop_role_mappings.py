"""add user_identities.is_global_admin and drop role_mappings

Revision ID: 0009_users_admin_drop_mappings
Revises: 0008_dag_enabled_switch
Create Date: 2026-12-26 17:30:00.000000+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0009_users_admin_drop_mappings'
down_revision: str | None = '0008_dag_enabled_switch'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    return {column['name'] for column in sa.inspect(op.get_bind()).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == 'sqlite'
    tables = _tables()

    if 'user_identities' in tables:
        columns = _columns('user_identities')
        if 'is_global_admin' not in columns:
            if is_sqlite:
                with op.batch_alter_table('user_identities', recreate='always') as batch:
                    batch.add_column(
                        sa.Column(
                            'is_global_admin',
                            sa.Boolean(),
                            nullable=False,
                            server_default=sa.text('false'),
                        )
                    )
            else:
                op.add_column(
                    'user_identities',
                    sa.Column(
                        'is_global_admin',
                        sa.Boolean(),
                        nullable=False,
                        server_default=sa.text('false'),
                    ),
                )

        # Backfill local_users and local_admins so existing accounts stay
        # consistent with user_identities as the single source of truth.
        if 'local_users' in tables:
            bind.execute(
                sa.text(
                    'INSERT INTO user_identities '
                    '(username, auth_source, is_active, is_global_admin) '
                    "SELECT username, 'local', TRUE, is_global_admin FROM local_users "
                    'ON CONFLICT (username) DO NOTHING'
                )
            )
            bind.execute(
                sa.text(
                    'UPDATE user_identities SET is_global_admin = TRUE '
                    'WHERE username IN ('
                    'SELECT username FROM local_users WHERE is_global_admin = TRUE'
                    ')'
                )
            )
        if 'local_admins' in tables:
            bind.execute(
                sa.text(
                    'INSERT INTO user_identities '
                    '(username, auth_source, is_active, is_global_admin) '
                    "SELECT username, 'local', TRUE, TRUE FROM local_admins "
                    'ON CONFLICT (username) DO NOTHING'
                )
            )
            bind.execute(
                sa.text(
                    'UPDATE user_identities SET is_global_admin = TRUE '
                    'WHERE username IN (SELECT username FROM local_admins)'
                )
            )

    if 'role_mappings' in tables:
        op.drop_table('role_mappings')


def downgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == 'sqlite'
    tables = _tables()

    if 'role_mappings' not in tables:
        op.create_table(
            'role_mappings',
            sa.Column('id', sa.Integer(), nullable=False),
            sa.Column('ldap_group', sa.String(length=512), nullable=False),
            sa.Column(
                'role',
                sa.Enum(
                    'viewer',
                    'operator',
                    'developer',
                    'admin',
                    name='rolename',
                    native_enum=False,
                    length=32,
                ),
                nullable=False,
            ),
            sa.Column(
                'created_at',
                sa.DateTime(),
                server_default=sa.text('now()'),
                nullable=False,
            ),
            sa.Column(
                'updated_at',
                sa.DateTime(),
                server_default=sa.text('now()'),
                nullable=False,
            ),
            sa.PrimaryKeyConstraint('id'),
            sa.UniqueConstraint('ldap_group'),
        )

    if 'user_identities' in tables and 'is_global_admin' in _columns('user_identities'):
        if is_sqlite:
            with op.batch_alter_table('user_identities', recreate='always') as batch:
                batch.drop_column('is_global_admin')
        else:
            op.drop_column('user_identities', 'is_global_admin')
