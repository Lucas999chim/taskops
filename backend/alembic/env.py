"""Alembic environment for the TaskOps PostgreSQL schema.

The migration target is ``app.models.Base.metadata``. Two run modes exist:

* the CLI reads ``DATABASE_URL`` through ``app.config.get_settings()``;
* ``app.database.init_db()`` passes an open connection in
  ``config.attributes["connection"]`` so ``upgrade`` and ``stamp`` run inside the
  startup transaction and roll back with it.
"""

from __future__ import annotations

from logging.config import fileConfig

from alembic import context
from sqlalchemy import create_engine, pool

from app.config import get_settings
from app.models import Base

config = context.config

if config.config_file_name is not None and config.attributes.get("connection") is None:
    # The API and the worker configure logging before ``init_db`` runs. Only the
    # CLI owns logging configuration; a migration inside startup must leave the
    # process loggers, levels and handlers exactly as they were.
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def _configure(connection) -> None:
    context.configure(
        connection=connection,
        target_metadata=target_metadata,
        # Detect a column type changed in a model but not in a migration.
        compare_type=True,
        # PostgreSQL has no equality operator for ``json``, so a server-default
        # comparison on ``runs.inputs`` fails. Types, columns, indexes and
        # constraints still drive ``alembic check``.
        compare_server_default=False,
    )


def run_migrations_offline() -> None:
    """Render SQL without a database connection (``alembic upgrade --sql``)."""
    context.configure(
        url=get_settings().sqlalchemy_url(),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        compare_type=True,
        compare_server_default=False,
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    """Run migrations on the connection supplied by ``init_db`` or a new one."""
    connection = config.attributes.get("connection")
    if connection is not None:
        # The caller owns the transaction. Do not begin or commit another one:
        # PostgreSQL DDL is transactional and the whole startup must be atomic.
        _configure(connection)
        context.run_migrations()
        return

    connectable = create_engine(get_settings().sqlalchemy_url(), poolclass=pool.NullPool)
    with connectable.connect() as connection:
        _configure(connection)
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
