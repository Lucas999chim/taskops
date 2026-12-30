"""bind service accounts to RBAC roles

Revision ID: 0010_service_account_role_id
Revises: 0009_users_admin_drop_mappings
Create Date: 2026-12-30 16:00:00.000000+00:00

Existing API clients used one global ``Service Account`` system role. This
migration adds ``service_accounts.role_id`` and moves existing rows without
downtime:

* a pristine ``Service Account`` system role is removed after every account is
  pointed at the ``Runner`` system role;
* a customized ``Service Account`` role is converted into a normal custom role
  (``is_system = False``) and every account keeps its live permissions;
* a fresh database only gets the four human system roles from
  ``bootstrap_rbac()``.
"""

from __future__ import annotations

import json
from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0010_service_account_role_id'
down_revision: str | None = '0009_users_admin_drop_mappings'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Sorted defaults copied from app.services.access at the time of this revision
# so the migration does not depend on application code that may evolve later.
RUNNER_DEFAULT_PERMISSIONS = ['task.download_artifacts', 'task.trigger', 'task.view']
SERVICE_ACCOUNT_DEFAULT_PERMISSIONS = ['task.trigger', 'task.view']

rbac_roles = sa.table(
    'rbac_roles',
    sa.column('id', sa.Integer),
    sa.column('name', sa.String),
    sa.column('permissions', sa.JSON),
    sa.column('is_system', sa.Boolean),
)
service_accounts = sa.table(
    'service_accounts',
    sa.column('id', sa.Integer),
    sa.column('role_id', sa.Integer),
)


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    return {column['name'] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _permission_set(raw: object) -> set[str]:
    if raw is None:
        return set()
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return set()
    if isinstance(raw, (list, tuple, set, frozenset)):
        return {str(item) for item in raw}
    return set()


def _role_rows(bind) -> dict[str, dict]:
    rows = bind.execute(
        sa.select(
            rbac_roles.c.id,
            rbac_roles.c.name,
            rbac_roles.c.permissions,
            rbac_roles.c.is_system,
        )
    ).mappings()
    return {row['name']: dict(row) for row in rows}


def _ensure_runner(bind, roles: dict[str, dict]) -> int:
    runner = roles.get('Runner')
    if runner is not None:
        if not bool(runner['is_system']):
            bind.execute(
                sa.update(rbac_roles)
                .where(rbac_roles.c.id == runner['id'])
                .values(is_system=True)
            )
        return int(runner['id'])
    result = bind.execute(
        sa.insert(rbac_roles)
        .values(
            name='Runner',
            permissions=list(RUNNER_DEFAULT_PERMISSIONS),
            is_system=True,
        )
        .returning(rbac_roles.c.id)
    )
    return int(result.scalar_one())


def _move_acl_references(bind, tables: set[str], source_role_id: int, target_role_id: int) -> None:
    """Keep human ACLs that pointed at the removed role working as Runner."""
    for table, owner_column in (
        ('task_acls', 'dag_id'),
        ('folder_acls', 'folder_id'),
    ):
        if table not in tables:
            continue
        # A subject that already holds the same effect through the target role
        # would violate the unique constraint; the duplicate source row is safe
        # to drop because the target row grants the exact same access.
        bind.execute(
            sa.text(
                f'DELETE FROM {table} AS a WHERE a.role_id = :source '
                f'AND EXISTS (SELECT 1 FROM {table} AS b '
                f'WHERE b.{owner_column} = a.{owner_column} '
                f'AND b.subject_type = a.subject_type '
                f'AND b.subject_id = a.subject_id '
                f'AND b.effect = a.effect AND b.role_id = :target)'
            ),
            {'source': source_role_id, 'target': target_role_id},
        )
        bind.execute(
            sa.text(f'UPDATE {table} SET role_id = :target WHERE role_id = :source'),
            {'source': source_role_id, 'target': target_role_id},
        )


def upgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == 'sqlite'
    tables = _tables()
    if 'service_accounts' not in tables:
        return

    if 'role_id' not in _columns('service_accounts'):
        if is_sqlite:
            with op.batch_alter_table('service_accounts', recreate='always') as batch:
                batch.add_column(sa.Column('role_id', sa.Integer(), nullable=True))
        else:
            op.add_column(
                'service_accounts',
                sa.Column('role_id', sa.Integer(), nullable=True),
            )

    roles = _role_rows(bind) if 'rbac_roles' in tables else {}
    service = roles.get('Service Account')
    customized = (
        service is not None
        and _permission_set(service['permissions']) != set(SERVICE_ACCOUNT_DEFAULT_PERMISSIONS)
    )

    if customized:
        # Keep the administrator's custom permissions: the legacy system role
        # becomes an ordinary custom role and existing clients bind to it.
        target_role_id = int(service['id'])
        bind.execute(
            sa.update(rbac_roles)
            .where(rbac_roles.c.id == target_role_id)
            .values(is_system=False)
        )
    else:
        target_role_id = _ensure_runner(bind, roles)
        if service is not None:
            _move_acl_references(bind, tables, int(service['id']), target_role_id)

    bind.execute(
        sa.update(service_accounts)
        .where(service_accounts.c.role_id.is_(None))
        .values(role_id=target_role_id)
    )

    if not customized and service is not None and int(service['id']) != target_role_id:
        # All accounts and human ACLs now point at Runner; the pristine global
        # Service Account role can be removed safely.
        bind.execute(sa.delete(rbac_roles).where(rbac_roles.c.id == int(service['id'])))

    inspector = sa.inspect(bind)
    has_role_fk = any(
        list(foreign_key.get('constrained_columns') or []) == ['role_id']
        for foreign_key in inspector.get_foreign_keys('service_accounts')
    )
    has_role_index = any(
        index.get('name') == 'ix_service_accounts_role_id'
        or list(index.get('column_names') or []) == ['role_id']
        for index in inspector.get_indexes('service_accounts')
    )

    if is_sqlite:
        with op.batch_alter_table('service_accounts', recreate='always') as batch:
            batch.alter_column(
                'role_id',
                existing_type=sa.Integer(),
                nullable=False,
            )
            if not has_role_fk:
                batch.create_foreign_key(
                    'fk_service_accounts_role_id',
                    'rbac_roles',
                    ['role_id'],
                    ['id'],
                    ondelete='RESTRICT',
                )
            if not has_role_index:
                batch.create_index('ix_service_accounts_role_id', ['role_id'])
    else:
        op.alter_column(
            'service_accounts',
            'role_id',
            existing_type=sa.Integer(),
            nullable=False,
        )
        if not has_role_fk:
            op.create_foreign_key(
                'fk_service_accounts_role_id',
                'service_accounts',
                'rbac_roles',
                ['role_id'],
                ['id'],
                ondelete='RESTRICT',
            )
        if not has_role_index:
            op.create_index(
                'ix_service_accounts_role_id',
                'service_accounts',
                ['role_id'],
                unique=False,
            )


def downgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == 'sqlite'
    tables = _tables()
    if 'service_accounts' not in tables:
        return

    if 'role_id' in _columns('service_accounts'):
        if is_sqlite:
            with op.batch_alter_table('service_accounts', recreate='always') as batch:
                batch.drop_column('role_id')
        else:
            inspector = sa.inspect(bind)
            index_names = {
                index['name'] for index in inspector.get_indexes('service_accounts')
            }
            if 'ix_service_accounts_role_id' in index_names:
                op.drop_index(
                    'ix_service_accounts_role_id', table_name='service_accounts'
                )
            for foreign_key in inspector.get_foreign_keys('service_accounts'):
                if (
                    list(foreign_key.get('constrained_columns') or []) == ['role_id']
                    and foreign_key.get('name')
                ):
                    op.drop_constraint(
                        foreign_key['name'],
                        'service_accounts',
                        type_='foreignkey',
                    )
            op.drop_column('service_accounts', 'role_id')

    # Restore the legacy global system role so an older application version
    # still authorizes existing API clients after a downgrade. A customized
    # role that was converted by upgrade keeps its permissions and is promoted
    # back to the system role.
    if 'rbac_roles' in tables:
        roles = _role_rows(bind)
        existing = roles.get('Service Account')
        if existing is None:
            bind.execute(
                sa.insert(rbac_roles).values(
                    name='Service Account',
                    permissions=list(SERVICE_ACCOUNT_DEFAULT_PERMISSIONS),
                    is_system=True,
                )
            )
        elif not bool(existing['is_system']):
            bind.execute(
                sa.update(rbac_roles)
                .where(rbac_roles.c.id == existing['id'])
                .values(is_system=True)
            )
