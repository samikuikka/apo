# pyright: reportAny=false, reportImplicitStringConcatenation=false, reportMissingParameterType=false, reportUnknownArgumentType=false, reportUnknownMemberType=false, reportUnknownParameterType=false, reportUnknownVariableType=false, reportUnusedCallResult=false, reportUnusedFunction=false

import logging
import os
import re
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import cast

from sqlalchemy import Integer, bindparam, event, inspect, text
from sqlalchemy.engine import Connection
from sqlalchemy.orm.interfaces import ORMOption
from sqlalchemy.pool import NullPool
from sqlmodel import JSON, SQLModel, create_engine, Session

# DATA_DIR lives in the artifact-stores leaf so registry can resolve the
# default artifact root without importing this module (engine creation).
from .services.artifact_stores.paths import DATA_DIR  # noqa: E402

logger = logging.getLogger(__name__)

if not os.path.exists(DATA_DIR):
    os.makedirs(DATA_DIR)

SQLITE_FILE_NAME = "apo.db"
DEFAULT_SQLITE_URL = f"sqlite:///{os.path.join(DATA_DIR, SQLITE_FILE_NAME)}"

DATABASE_URL = os.environ.get("DATABASE_URL", DEFAULT_SQLITE_URL)


def is_sqlite() -> bool:
    return "sqlite" in DATABASE_URL


def _get_engine_kwargs() -> dict[str, object]:
    kwargs: dict[str, object] = {"echo": False}
    if is_sqlite():
        kwargs["connect_args"] = {"check_same_thread": False}
        # Sync sessions are used from async routes. A bounded QueuePool can
        # deadlock the event loop when a request burst fills the pool: the next
        # checkout blocks the loop, so completed responses cannot close their
        # sessions and return connections. SQLite connections are cheap; avoid
        # that shared capacity ceiling and let each request close its own.
        kwargs["poolclass"] = NullPool
    if "postgresql" in DATABASE_URL or "postgres" in DATABASE_URL:
        kwargs["pool_size"] = 10
        kwargs["max_overflow"] = 20
    return kwargs


engine = create_engine(DATABASE_URL, **_get_engine_kwargs())


# Production-hardening PRAGMAs applied to every new SQLite connection.
# WAL mode lets concurrent readers coexist with the single writer (the
# request thread plus the batch-runner and scheduler background threads),
# so reads never block writes and vice-versa. busy_timeout makes writers
# QUEUE for the single write lock instead of raising SQLITE_BUSY at the
# first bump: it must cover several multi-second projection batches
# draining back to back, because WAL readers never wait and only writers
# pay it. foreign_keys enforces declared FK constraints.
# synchronous=NORMAL is safe under WAL and dramatically faster than the
# default FULL fsync-per-commit.
SQLITE_BUSY_TIMEOUT_MS = 30_000
SQLITE_CACHE_SIZE_KIB = 65_536


def sqlite_cache_size_kib() -> int:
    """Per-connection page-cache budget in KiB (``APO_SQLITE_CACHE_KIB``).

    The default (64 MiB, negative = KiB) keeps big scans and sorts from
    re-reading evicted pages; the 2 MiB SQLite default thrashes on the
    hot list queries. The budget is PER CONNECTION and this engine uses
    NullPool (one connection per session), so concurrent heavy queries
    multiply it: ~15 of them at the default already spend 960 MiB and a
    1 GiB container must also hold the working set. Operators raising
    concurrency or shrinking the container scale this with the env var;
    an invalid value fails instead of passing silently.
    """
    raw = os.environ.get("APO_SQLITE_CACHE_KIB")
    if raw is None:
        return SQLITE_CACHE_SIZE_KIB
    try:
        value = int(raw.strip())
    except ValueError:
        raise ValueError(
            f"APO_SQLITE_CACHE_KIB must be a positive base-10 integer (got {raw!r})"
        ) from None
    if value <= 0:
        raise ValueError(f"APO_SQLITE_CACHE_KIB must be a positive integer (got {value})")
    return value


def attach_sqlite_pragmas(target_engine: object) -> None:
    """Register the per-connection PRAGMA hook on a SQLite engine.

    Shared with test fixtures so a temp-file test engine behaves exactly
    like the production one (WAL + busy timeout + FK enforcement): an
    e2e server thread and a queue-worker thread sharing one StaticPool
    connection corrupt each other's savepoint stack, so multi-threaded
    tests must use one connection per Session, which then needs these
    PRAGMAs to serialize instead of erroring.
    """
    @event.listens_for(target_engine, "connect")
    def _set_sqlite_pragmas(dbapi_conn, _connection_record):
        cursor = dbapi_conn.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute(f"PRAGMA busy_timeout={SQLITE_BUSY_TIMEOUT_MS}")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.execute("PRAGMA synchronous=NORMAL")
        # Read the env fresh so operators (and tests) can change it without
        # restart, next to the max_page_count handling below.
        cursor.execute(f"PRAGMA cache_size=-{sqlite_cache_size_kib()}")
        # max_page_count is a PER-CONNECTION limit (the database file does not
        # remember it) and this engine uses NullPool, so it must be set
        # on every new connection or the hard cap is decorative. Read the
        # env fresh so operators (and tests) can change it without restart.
        try:
            page_cap = int(os.environ.get("APO_MAX_DB_PAGES", "0"))
        except ValueError:
            page_cap = 0
        if page_cap > 0:
            cursor.execute(f"PRAGMA max_page_count={page_cap}")
        cursor.close()


if is_sqlite():
    # VACUUM rebuilds the database through temp storage; by default that is
    # /tmp (the container's writable layer), not the data volume. Point
    # SQLite's temp dir at DATA_DIR so a reclaim needs free space where the
    # operator actually sized it. setdefault — an explicit operator choice
    # wins.
    os.environ.setdefault("SQLITE_TMPDIR", DATA_DIR)
    attach_sqlite_pragmas(engine)


def begin_immediate(session: Session) -> None:
    """Take SQLite's write lock NOW, before this transaction reads anything.

    A DEFERRED transaction (what SAVEPOINT and pysqlite's implicit BEGIN
    open) that reads and then writes needs a WAL snapshot upgrade when
    another writer committed in between. SQLite refuses that upgrade
    INSTANTLY with SQLITE_BUSY_SNAPSHOT and never consults busy_timeout —
    waiting cannot help, the snapshot is stale. Concurrent OTLP ingest and
    projection batches hit exactly that shape (per-span savepoints do
    run/call lookups before their writes) and lost accepted spans to it.

    BEGIN IMMEDIATE acquires the write lock at transaction start: reads
    inside the transaction are protected, competing writers queue on
    busy_timeout, and lock exhaustion surfaces at the BEGIN — before any
    work, where retrying the whole transaction is cheap.

    Call as the FIRST statement of a write transaction. No-op on other
    databases. On SQLite the call is also a no-op when the connection is
    already inside a transaction: that covers both a mid-transaction caller
    (demo seeding replays batches inside one — such a caller keeps the
    snapshot hazard) and a legitimate nesting, where an outer function
    already took the lock and a shared inner entry point calls again
    (finalize_attempt_with_deliverables wraps finalize_attempt_result).
    The two cannot be told apart from the DBAPI, so this logs at debug —
    a warning would fire on every nested runner result submission.
    """
    if session.get_bind().dialect.name != "sqlite":
        return
    connection = session.connection()
    if connection.connection.in_transaction:
        logger.debug(
            "begin_immediate skipped: session already holds an open SQLite "
            "transaction (mid-transaction caller keeps the snapshot hazard; "
            "nested caller is already protected)"
        )
        return
    connection.exec_driver_sql("BEGIN IMMEDIATE")


def _is_sqlite_conn(conn) -> bool:
    """The connection's own dialect — a test engine may differ from the module URL."""
    return conn.dialect.name == "sqlite"


def _timestamp_type(conn) -> str:
    """The column type ``create_all`` emits for a ``UTCDateTime`` field."""
    return "DATETIME" if _is_sqlite_conn(conn) else "TIMESTAMPTZ"


def _sql_false(conn) -> str:
    """A boolean ``DEFAULT`` literal: Postgres rejects ``BOOLEAN DEFAULT 0``."""
    return "0" if _is_sqlite_conn(conn) else "FALSE"


def _get_column_names(conn, table_name: str) -> set[str]:
    if _is_sqlite_conn(conn):
        columns = conn.exec_driver_sql(f"PRAGMA table_info('{table_name}')").fetchall()
        return {col[1] for col in columns}
    # The inspector reads the connection's default schema (its search_path),
    # so a deployment outside ``public`` sees its own tables. A fresh
    # inspector per call: its reflection cache must not outlive DDL.
    inspector = inspect(conn)
    if not inspector.has_table(table_name):
        return set()
    return {col["name"] for col in inspector.get_columns(table_name)}


def _get_table_names(conn) -> set[str]:
    if _is_sqlite_conn(conn):
        tables = conn.exec_driver_sql(
            "SELECT name FROM sqlite_master WHERE type='table'"
        ).fetchall()
        return {t[0] for t in tables}
    return set(inspect(conn).get_table_names())


def _postgres_non_integer_columns(
    conn, table_name: str, column_names: tuple[str, ...]
) -> set[str]:
    """Which of ``column_names`` a Postgres table types as something other
    than an integer. Always empty on SQLite, whose declared types don't bind."""
    if _is_sqlite_conn(conn):
        return set()
    return {
        col["name"]
        for col in inspect(conn).get_columns(table_name)
        if col["name"] in column_names and not isinstance(col["type"], Integer)
    }


def _add_column_if_missing(
    conn, table_name: str, column_name: str, column_type: str
) -> bool:
    column_names = _get_column_names(conn, table_name)
    if not column_names:
        return False
    if column_name not in column_names:
        conn.exec_driver_sql(
            f"ALTER TABLE {table_name} ADD COLUMN {column_name} {column_type};"
        )
        return True
    return False


def _drop_column_if_exists(conn, table_name: str, column_name: str) -> bool:
    """Drop a column if it exists. No-op when the table or column is absent.

    Modern SQLite (3.35+) supports ``ALTER TABLE DROP COLUMN``; Postgres
    has supported it forever. We guard on the column actually existing so
    re-running the migration is a safe no-op on already-cleaned schemas.
    """
    column_names = _get_column_names(conn, table_name)
    if not column_names:
        return False
    if column_name not in column_names:
        return False
    conn.exec_driver_sql(
        f"ALTER TABLE {table_name} DROP COLUMN {column_name};"
    )
    return True


def _create_index_if_not_exists(conn, index_name: str, table_name: str, columns: str) -> None:
    conn.exec_driver_sql(
        f"CREATE INDEX IF NOT EXISTS {index_name} ON {table_name}({columns});"
    )


def _create_index_if_columns_exist(
    conn, index_name: str, table_name: str, columns: tuple[str, ...]
) -> bool:
    """Create an index unless its table or one of its columns is missing.

    A schema_migrations stamp can run ahead of the live schema (the drift
    ``_reconcile_model_columns_on`` repairs), and that repair only runs after
    the ladder. An index that exists purely for speed must not be what stops
    such a database from booting, so a missing column skips the index with a
    warning instead of raising "no such column".
    """
    missing = sorted(set(columns) - _get_column_names(conn, table_name))
    if missing:
        logger.warning(
            "skipped index %s: %s has no column(s) %s",
            index_name,
            table_name,
            ", ".join(missing),
        )
        return False
    _create_index_if_not_exists(conn, index_name, table_name, ", ".join(columns))
    return True


def _create_unique_index_if_not_exists(
    conn, index_name: str, table_name: str, columns: str
) -> None:
    """Create a UNIQUE index if it does not already exist.

    Works for nullable columns: SQL (both SQLite and PostgreSQL) treats each NULL as
    distinct, so multiple rows with NULL are allowed in a UNIQUE index.
    """
    conn.exec_driver_sql(
        f"CREATE UNIQUE INDEX IF NOT EXISTS {index_name} ON {table_name}({columns});"
    )


def _create_partial_unique_index_if_not_exists(
    conn, index_name: str, table_name: str, columns: str, where_clause: str
) -> None:
    """Create a partial UNIQUE index if it does not already exist.

    ``where_clause`` is raw SQL valid in both SQLite and PostgreSQL
    (e.g. ``accepted_at IS NULL AND revoked_at IS NULL``) limiting the
    uniqueness constraint to matching rows.
    """
    conn.exec_driver_sql(
        f"CREATE UNIQUE INDEX IF NOT EXISTS {index_name} "
        f"ON {table_name}({columns}) WHERE {where_clause};"
    )


def _enforce_single_task_trace(conn: Connection) -> None:
    """Keep only the canonical reverse link, then enforce one trace per task run."""
    conn.exec_driver_sql("""
        UPDATE runs
        SET task_run_id = NULL
        WHERE task_run_id IS NOT NULL
          AND id != COALESCE(
              (
                  SELECT trace_run_id
                  FROM agent_task_runs
                  WHERE agent_task_runs.id = runs.task_run_id
              ),
              ''
          );
    """)
    _create_unique_index_if_not_exists(
        conn, "ux_runs_task_run_id", "runs", "task_run_id"
    )


def _reconcile_model_columns() -> None:
    """Run the boot-time column reconcile on the configured engine."""
    with engine.begin() as conn:
        _reconcile_model_columns_on(conn)


def _reconcile_model_columns_on(conn: Connection) -> None:
    """Repair model columns missing from live tables, at every boot.

    A schema_migrations stamp can run ahead of the DDL that earned it
    (observed on a stale dev database stamped through v50 whose tables never
    gained the v48/v50 columns, most plausibly WAL or file-copy drift).
    create_all only creates missing tables and never adds columns to
    existing ones, and the ladder trusts the stamps and skips stamped
    versions, so the first full-row ORM load on such a database dies with
    "no such column". This pass walks the model metadata against the live
    schema and adds whatever is missing, closing the gap at every boot.

    Two deliberate limits: repaired columns are added nullable, so old rows
    carry no value beyond the server default (fresh databases keep getting
    the ladder's own NOT NULL constraints), and indexes on repaired columns
    are not recreated, which costs performance only.
    """
    import logging

    logger = logging.getLogger(__name__)
    for table in SQLModel.metadata.sorted_tables:
        existing = _get_column_names(conn, table.name)
        if not existing:
            continue
        for column in table.columns:
            if column.name in existing or column.primary_key:
                continue
            type_ddl = column.type.compile(conn.dialect)
            # Carry a text server default (e.g. text("0")) into the repair so
            # pre-existing rows read the default instead of NULL. Other
            # default shapes (python-side, sequences) cannot run in an ALTER.
            default_text = getattr(
                getattr(column.server_default, "arg", None), "text", None
            )
            default_clause = (
                f" DEFAULT {default_text}" if isinstance(default_text, str) else ""
            )
            if_not_exists = "" if _is_sqlite_conn(conn) else " IF NOT EXISTS"
            conn.exec_driver_sql(
                f'ALTER TABLE "{table.name}" ADD COLUMN{if_not_exists} '
                f'"{column.name}" {type_ddl}{default_clause}'
            )
            logger.warning(
                "repaired missing column %s.%s; schema_migrations stamp "
                "was ahead of the live schema",
                table.name,
                column.name,
            )


def _migrate_task_catalog_columns():
    """Add Task Catalog columns to project_task_sources if absent.

    Guarded per column rather than try/except around the ALTER: on Postgres a
    failed statement aborts the transaction, so every later ADD would be
    silently lost. This runs on every boot, so a present column issues no
    ALTER at all (on Postgres even ``ADD COLUMN IF NOT EXISTS`` takes an
    ACCESS EXCLUSIVE lock). A missing one is added with ``IF NOT EXISTS`` on
    Postgres, so two processes booting at once cannot collide on it.
    """
    with engine.begin() as conn:
        existing = _get_column_names(conn, "project_task_sources")
        if not existing:
            return
        for col, coltype in [
            ("catalog_digest", "TEXT"),
            ("task_count", "INTEGER"),
            ("published_at", _timestamp_type(conn)),
            ("published_by_user_id", "TEXT"),
        ]:
            if col in existing:
                continue
            if_not_exists = "" if _is_sqlite_conn(conn) else " IF NOT EXISTS"
            conn.exec_driver_sql(
                f"ALTER TABLE project_task_sources ADD COLUMN{if_not_exists} {col} {coltype}"
            )


def init_db():
    """
    Initialize database by creating all tables.

    IMPORTANT: We must import all model classes before calling create_all()
    so that SQLModel knows about them and can create the corresponding tables.
    """
    from .models import db as models_db
    from .models import pricing as models_pricing

    assert models_db is not None
    assert models_pricing is not None

    # Dispose first so create_all's checkfirst reflection cannot run through
    # a recycled connection pinning a stale schema snapshot (see
    # reset_apo_file_db for the full failure mode). Harmless at startup,
    # where the pool is cold anyway.
    engine.dispose()
    _free_legacy_attempt_index_names()
    SQLModel.metadata.create_all(engine)
    _run_migrations()
    # Stamps can drift ahead of the live schema; repair what the ladder skipped.
    _reconcile_model_columns()
    _migrate_task_catalog_columns()
    # the bundled JSON is the sole source of truth for
    # __global__ pricing.
    from .services.pricing.loader import load_default_prices

    with Session(engine) as session:
        _ = load_default_prices(session)

    # Prime the disposable-domain blocklist the same way: a malformed
    # bundled file or allowlist env value must fail startup, not surface
    # later as a surprise 500 during admission.
    from .services.email_admission import get_disposable_domain_matcher

    get_disposable_domain_matcher()


def reset_apo_file_db() -> None:
    """Drop every table on the configured engine and re-run ``init_db``.

    Test modules that import ``apo.db.engine`` directly and call ``init_db``
    share one (file-backed) database. ``init_db`` is idempotent — it creates
    tables if missing but never clears rows — so data accumulates across test
    files/runs and causes UNIQUE/FK violations (e.g. a stale ``batch-run-1``).
    Dropping all tables first gives each test a clean schema. Safe to call
    repeatedly; intended for the test suite, not production request paths.

    The reset also checkpoints the WAL to the main file first. The engine
    uses WAL journalling and NullPool, so a reset is a rapid sequence of
    short-lived connections doing drop-all/create-all DDL; folding the -wal
    into the main file before and after that sequence keeps every fresh
    connection's schema view anchored to one file state instead of
    reconciling a mid-reset WAL.
    """
    if is_sqlite():
        with engine.connect() as conn:
            _ = conn.exec_driver_sql("PRAGMA wal_checkpoint(TRUNCATE)")
    engine.dispose()
    SQLModel.metadata.drop_all(engine)
    init_db()
    if is_sqlite():
        with engine.connect() as conn:
            _ = conn.exec_driver_sql("PRAGMA wal_checkpoint(TRUNCATE)")
    engine.dispose()


def _migrate_to_baseline():
    """Version 1 baseline migration.

    The historical "lightweight migrations" ladder: idempotent
    ``ADD COLUMN``/``CREATE INDEX`` plus a few raw ``CREATE TABLE``/backfill
    steps for legacy tables that predate the SQLModel models. Runs on every
    fresh database to bring the schema from ``create_all``'s output up to
    the full current shape.

    Idempotent, so re-running on an already-migrated database is a no-op —
    this is what makes it safe as a baseline that existing pre-framework
    databases run exactly once before being stamped at version 1.
    Works across SQLite and PostgreSQL.
    """
    timestamp_type = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    auto_increment_pk = (
        "INTEGER PRIMARY KEY AUTOINCREMENT"
        if is_sqlite()
        else "SERIAL PRIMARY KEY"
    )
    boolean_true = "1" if is_sqlite() else "TRUE"

    with engine.begin() as conn:
        _add_column_if_missing(conn, "logged_calls", "version", "VARCHAR")
        _add_column_if_missing(conn, "logged_calls", "latency_ms", "FLOAT")
        _add_column_if_missing(conn, "logged_calls", "cost", "INTEGER")  # micro-USD int

        # Inline-comment selection anchors (nullable; whole-object comments
        # leave them NULL).
        _add_column_if_missing(conn, "comments", "selection_field", "VARCHAR")
        _add_column_if_missing(conn, "comments", "selection_path", "JSON")
        _add_column_if_missing(conn, "comments", "selection_range_start", "JSON")
        _add_column_if_missing(conn, "comments", "selection_range_end", "JSON")
        _add_column_if_missing(conn, "comments", "selected_text", "TEXT")

        run_column_names = _get_column_names(conn, "runs")
        _add_column_if_missing(conn, "runs", "session_id", "VARCHAR")
        _add_column_if_missing(conn, "runs", "environment", "VARCHAR DEFAULT 'default'")
        _add_column_if_missing(conn, "runs", "external_id", "VARCHAR")
        _add_column_if_missing(conn, "runs", "tags", "JSON")
        _add_column_if_missing(conn, "runs", "metadata", "JSON")

        if "primary_model" not in run_column_names:
            conn.exec_driver_sql("ALTER TABLE runs ADD COLUMN primary_model VARCHAR;")
            conn.exec_driver_sql("""
                UPDATE runs
                SET primary_model = (
                    SELECT model FROM logged_calls
                    WHERE logged_calls.run_id = runs.id
                    ORDER BY created_at ASC
                    LIMIT 1
                )
                WHERE primary_model IS NULL;
            """)
            _create_index_if_not_exists(conn, "idx_runs_primary_model", "runs", "primary_model")

        # SQLite keeps its historical INTEGER flag; Postgres needs the BOOLEAN
        # the model binds (``boolean = integer`` has no operator there).
        flag_column = (
            "INTEGER NOT NULL DEFAULT 0"
            if _is_sqlite_conn(conn)
            else "BOOLEAN NOT NULL DEFAULT FALSE"
        )
        if "bookmarked" not in run_column_names:
            conn.exec_driver_sql(f"ALTER TABLE runs ADD COLUMN bookmarked {flag_column};")
            _create_index_if_not_exists(conn, "ix_runs_bookmarked", "runs", "bookmarked")

        if "is_public" not in run_column_names:
            conn.exec_driver_sql(f"ALTER TABLE runs ADD COLUMN is_public {flag_column};")
            _create_index_if_not_exists(conn, "ix_runs_is_public", "runs", "is_public")

        _add_column_if_missing(conn, "runs", "task_run_id", "VARCHAR")
        _create_index_if_not_exists(conn, "ix_runs_task_run_id", "runs", "task_run_id")
        _enforce_single_task_trace(conn)
        _add_column_if_missing(conn, "runs", "input", "JSON")
        _add_column_if_missing(conn, "runs", "output", "JSON")

        _add_column_if_missing(conn, "logged_calls", "parent_call_id", "VARCHAR")
        _add_column_if_missing(
            conn, "logged_calls", "observation_type", "VARCHAR DEFAULT 'GENERATION'"
        )
        _add_column_if_missing(
            conn, "logged_calls", "level", "VARCHAR DEFAULT 'DEFAULT'"
        )
        _add_column_if_missing(conn, "logged_calls", "status_message", "VARCHAR")
        _add_column_if_missing(
            conn,
            "logged_calls",
            "completion_start_time",
            timestamp_type,
        )
        _add_column_if_missing(conn, "logged_calls", "end_time", timestamp_type)
        _add_column_if_missing(conn, "logged_calls", "prompt_tokens", "INTEGER")
        _add_column_if_missing(conn, "logged_calls", "completion_tokens", "INTEGER")
        _add_column_if_missing(conn, "logged_calls", "session_id", "VARCHAR")
        _add_column_if_missing(
            conn, "logged_calls", "environment", "VARCHAR DEFAULT 'default'"
        )
        _add_column_if_missing(conn, "logged_calls", "tags", "JSON")

        _add_column_if_missing(conn, "logged_calls", "total_tokens", "INTEGER")
        _add_column_if_missing(conn, "logged_calls", "prompt_id", "TEXT")
        _add_column_if_missing(conn, "logged_calls", "prompt_version", "INTEGER")
        _add_column_if_missing(conn, "logged_calls", "provided_cost", "REAL")
        _add_column_if_missing(conn, "logged_calls", "time_to_first_token_ms", "REAL")
        _add_column_if_missing(conn, "logged_calls", "provided_model_name", "TEXT")
        _add_column_if_missing(conn, "logged_calls", "internal_model_id", "TEXT")
        _add_column_if_missing(conn, "logged_calls", "tool_name", "TEXT")
        _add_column_if_missing(conn, "logged_calls", "tool_parameters", "TEXT")
        _add_column_if_missing(conn, "logged_calls", "tool_result", "TEXT")
        _add_column_if_missing(conn, "logged_calls", "corrected_output", "TEXT")

        _create_index_if_not_exists(conn, "idx_runs_session_id", "runs", "session_id")
        _create_index_if_not_exists(conn, "idx_runs_external_id", "runs", "external_id")
        _create_index_if_not_exists(conn, "idx_runs_environment", "runs", "environment")
        _create_index_if_not_exists(
            conn, "idx_calls_parent_call_id", "logged_calls", "parent_call_id"
        )
        _create_index_if_not_exists(
            conn, "idx_calls_observation_type", "logged_calls", "observation_type"
        )
        _create_index_if_not_exists(conn, "idx_calls_session_id", "logged_calls", "session_id")
        _create_index_if_not_exists(conn, "idx_calls_prompt_id", "logged_calls", "prompt_id")
        _create_index_if_not_exists(
            conn, "idx_calls_internal_model_id", "logged_calls", "internal_model_id"
        )
        _create_index_if_not_exists(conn, "idx_calls_tool_name", "logged_calls", "tool_name")

        _create_index_if_not_exists(
            conn, "idx_sessions_environment", "sessions", "environment"
        )
        _create_index_if_not_exists(conn, "idx_sessions_user_id", "sessions", "user_id")
        _create_index_if_not_exists(conn, "idx_sessions_created_at", "sessions", "created_at")

        table_names = _get_table_names(conn)

        if "agent_task_batch_runs" not in table_names:
            conn.exec_driver_sql(f"""
                CREATE TABLE agent_task_batch_runs (
                    id VARCHAR PRIMARY KEY,
                    project VARCHAR NOT NULL,
                    selection_type VARCHAR NOT NULL,
                    selection_query JSON,
                    task_root VARCHAR,
                    grep VARCHAR,
                    environment VARCHAR DEFAULT 'default',
                    run_metadata JSON,
                    status VARCHAR NOT NULL DEFAULT 'queued',
                    total_tasks INTEGER DEFAULT 0,
                    passed_tasks INTEGER DEFAULT 0,
                    failed_tasks INTEGER DEFAULT 0,
                    errored_tasks INTEGER DEFAULT 0,
                    created_at {timestamp_type} DEFAULT CURRENT_TIMESTAMP,
                    started_at {timestamp_type},
                    completed_at {timestamp_type}
                );
            """)
            _create_index_if_not_exists(
                conn,
                "idx_agent_task_batch_runs_project",
                "agent_task_batch_runs",
                "project",
            )
            _create_index_if_not_exists(
                conn,
                "idx_agent_task_batch_runs_status",
                "agent_task_batch_runs",
                "status",
            )
            _create_index_if_not_exists(
                conn,
                "idx_agent_task_batch_runs_selection_type",
                "agent_task_batch_runs",
                "selection_type",
            )

        if "agent_task_runs" not in table_names:
            conn.exec_driver_sql(f"""
                CREATE TABLE agent_task_runs (
                    id VARCHAR PRIMARY KEY,
                    batch_run_id VARCHAR NOT NULL REFERENCES agent_task_batch_runs(id),
                    task_id VARCHAR NOT NULL,
                    task_path VARCHAR NOT NULL,
                    adapter_name VARCHAR,
                    status VARCHAR NOT NULL DEFAULT 'pending',
                    pass_result BOOLEAN,
                    started_at {timestamp_type},
                    completed_at {timestamp_type},
                    trace_run_id VARCHAR,
                    error_message VARCHAR,
                    checks_json JSON,
                    transcript_json JSON,
                    deliverables_json JSON
                );
            """)
            _create_index_if_not_exists(
                conn,
                "idx_agent_task_runs_batch_run_id",
                "agent_task_runs",
                "batch_run_id",
            )
            _create_index_if_not_exists(
                conn, "idx_agent_task_runs_task_id", "agent_task_runs", "task_id"
            )
            _create_index_if_not_exists(
                conn, "idx_agent_task_runs_status", "agent_task_runs", "status"
            )

        if "model_definitions" not in table_names:
            conn.exec_driver_sql(f"""
                CREATE TABLE model_definitions (
                    id {auto_increment_pk},
                    project VARCHAR DEFAULT '__global__',
                    model_name VARCHAR NOT NULL,
                    match_pattern VARCHAR NOT NULL,
                    provider VARCHAR NOT NULL,
                    input_price REAL DEFAULT 0.0,
                    output_price REAL DEFAULT 0.0,
                    cached_input_price REAL,
                    created_at {timestamp_type} DEFAULT CURRENT_TIMESTAMP,
                    updated_at {timestamp_type} DEFAULT CURRENT_TIMESTAMP
                );
            """)
            _create_index_if_not_exists(
                conn, "idx_model_definitions_project", "model_definitions", "project"
            )
            _create_index_if_not_exists(
                conn,
                "idx_model_definitions_model_name",
                "model_definitions",
                "model_name",
            )
            _create_index_if_not_exists(
                conn,
                "idx_model_definitions_match_pattern",
                "model_definitions",
                "match_pattern",
            )
            _create_index_if_not_exists(
                conn, "idx_model_definitions_provider", "model_definitions", "provider"
            )

        _add_column_if_missing(conn, "agent_task_runs", "total_cost", "REAL")
        _add_column_if_missing(conn, "agent_task_runs", "total_tokens", "INTEGER")

        _add_column_if_missing(
            conn,
            "agent_task_runs",
            "trace_persistence_status",
            "VARCHAR DEFAULT 'pending'",
        )
        _add_column_if_missing(conn, "agent_task_runs", "trace_error_message", "VARCHAR")
        _add_column_if_missing(
            conn,
            "agent_task_batch_runs",
            "trace_persistence_status",
            "VARCHAR DEFAULT 'pending'",
        )
        _add_column_if_missing(
            conn, "agent_task_batch_runs", "trace_error_message", "VARCHAR"
        )
        _create_index_if_not_exists(
            conn,
            "idx_agent_task_runs_trace_persistence_status",
            "agent_task_runs",
            "trace_persistence_status",
        )
        _create_index_if_not_exists(
            conn,
            "idx_agent_task_batch_runs_trace_persistence_status",
            "agent_task_batch_runs",
            "trace_persistence_status",
        )

        tables = _get_table_names(conn)

        if "comments" not in tables:
            conn.exec_driver_sql(f"""
                CREATE TABLE IF NOT EXISTS comments (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    object_id TEXT NOT NULL,
                    object_type TEXT NOT NULL,
                    content TEXT NOT NULL,
                    author_id TEXT,
                    author_name TEXT,
                    parent_comment_id TEXT,
                    mentioned_user_ids TEXT,
                    created_at {timestamp_type} DEFAULT CURRENT_TIMESTAMP,
                    updated_at {timestamp_type} DEFAULT CURRENT_TIMESTAMP
                );
            """)
            _create_index_if_not_exists(
                conn, "ix_comments_object", "comments", "object_id, object_type"
            )

        if "comment_reactions" not in tables:
            conn.exec_driver_sql(f"""
                CREATE TABLE IF NOT EXISTS comment_reactions (
                    id {auto_increment_pk},
                    comment_id TEXT NOT NULL REFERENCES comments(id),
                    emoji TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    created_at {timestamp_type} DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE(comment_id, emoji, user_id)
                );
            """)

        _add_column_if_missing(
            conn,
            "users",
            "is_active",
            f"BOOLEAN DEFAULT {boolean_true}",
        )
        _create_index_if_not_exists(conn, "ix_users_is_active", "users", "is_active")

        _add_column_if_missing(
            conn,
            "users",
            "email_verified_at",
            timestamp_type,
        )

        _add_column_if_missing(
            conn,
            "users",
            "token_invalid_before",
            timestamp_type,
        )

        _add_column_if_missing(conn, "api_keys", "scope", "VARCHAR DEFAULT 'full'")

        # Two-key model columns (public_key + hashed_secret_key + display_secret_key)
        _add_column_if_missing(conn, "api_keys", "public_key", "VARCHAR")
        _add_column_if_missing(conn, "api_keys", "hashed_secret_key", "VARCHAR")
        _add_column_if_missing(conn, "api_keys", "display_secret_key", "VARCHAR DEFAULT ''")
        _create_unique_index_if_not_exists(
            conn, "ix_api_keys_public_key", "api_keys", "public_key"
        )
        _create_unique_index_if_not_exists(
            conn, "ix_api_keys_hashed_secret_key", "api_keys", "hashed_secret_key"
        )

        # Task source provenance on execution tables. All
        # columns nullable so legacy rows keep rendering unchanged.
        _add_column_if_missing(conn, "agent_task_batch_runs", "task_source_type", "VARCHAR")
        _add_column_if_missing(conn, "agent_task_batch_runs", "task_source_ref", "VARCHAR")
        _add_column_if_missing(conn, "agent_task_batch_runs", "task_source_commit_sha", "VARCHAR")
        _add_column_if_missing(conn, "agent_task_batch_runs", "task_source_subpath", "VARCHAR")

        _add_column_if_missing(conn, "agent_task_runs", "task_inventory_id", "VARCHAR")
        _add_column_if_missing(conn, "agent_task_runs", "task_source_commit_sha", "VARCHAR")
        _create_index_if_not_exists(
            conn,
            "idx_agent_task_runs_task_inventory_id",
            "agent_task_runs",
            "task_inventory_id",
        )

        _add_column_if_missing(conn, "agent_task_schedules", "task_source_type", "VARCHAR")
        _add_column_if_missing(conn, "agent_task_schedules", "task_source_ref", "VARCHAR")
        _add_column_if_missing(conn, "agent_task_schedules", "task_source_subpath", "VARCHAR")

        # Adaptive (SM-2) scheduling bounds. Defaults match the
        # model so legacy daily/weekly/monthly schedules are unaffected.
        _add_column_if_missing(
            conn, "agent_task_schedules", "min_interval_days", "REAL DEFAULT 1.0"
        )
        _add_column_if_missing(
            conn, "agent_task_schedules", "max_interval_days", "REAL DEFAULT 30.0"
        )
        _create_index_if_not_exists(
            conn,
            "idx_adaptive_task_states_schedule",
            "adaptive_task_states",
            "schedule_id",
        )
        _create_index_if_not_exists(
            conn,
            "idx_adaptive_task_states_next_run",
            "adaptive_task_states",
            "next_run_at",
        )

        _backfill_owner_memberships(conn)


def _backfill_owner_memberships(conn: Connection) -> None:
    """Give every non-demo project's creator an owner membership.

    The ``project_memberships`` table itself is created by
    ``SQLModel.metadata.create_all`` once ``ProjectMembershipDB`` is
    registered; this handles the legacy-data backfill and the unique index.

    Ids: SQLite keeps its historical 32-hex ``randomblob``; Postgres derives
    the model's 16-hex shape from ``md5``. ON CONFLICT lets a second process
    booting at the same time skip rows the first wrote.
    """
    if "project_memberships" not in _get_table_names(conn):
        return
    sqlite = _is_sqlite_conn(conn)
    new_id = (
        "lower(hex(randomblob(16)))"
        if sqlite
        else "substr(md5(random()::text || p.id), 1, 16)"
    )
    on_conflict = "" if sqlite else " ON CONFLICT DO NOTHING"
    conn.exec_driver_sql(
        f"""
        INSERT INTO project_memberships
            (id, project_id, user_id, role, created_at, updated_at)
        SELECT
            {new_id},
            p.id,
            p.created_by,
            'owner',
            p.created_at,
            p.updated_at
        FROM projects p
        WHERE p.id != 'demo'
          AND p.created_by IS NOT NULL
          AND NOT EXISTS (
              SELECT 1
              FROM project_memberships pm
              WHERE pm.project_id = p.id
                AND pm.user_id = p.created_by
          ){on_conflict};
        """
    )
    if sqlite:
        # On Postgres ``create_all`` already made the model's
        # ``uq_project_membership`` constraint.
        _create_unique_index_if_not_exists(
            conn,
            "uq_project_membership",
            "project_memberships",
            "project_id, user_id",
        )


# ---------------------------------------------------------------------------
# Versioned migration framework
# ---------------------------------------------------------------------------
#
# Schema evolution is tracked by a tiny ``schema_migrations`` table holding
# the versions applied. Each migration is a numbered, idempotent function
def _migrate_to_v52() -> None:
    """Version 52 (issue #307: serving provider + route columns on logged calls.

    The serving host of a model was previously read only to pick a
    token-normalization family and then dropped, so runs on different hosts
    looked identical under one model id. New DBs get the columns from
    ``create_all``; existing DBs add them here and backfill from the
    canonical span attributes (``gen_ai.provider.name`` / ``gen_ai.system`` /
    ``apo.llm.route``), which survive losslessly in ``otlp_spans``. The
    version stamp is written only after a full pass; re-entry re-processes
    idempotently (same values rewritten). Spans without provider attributes
    skip the write — their calls keep NULL, which surfaces render as
    "unknown", never a guess.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "logged_calls", "provider", "VARCHAR")
        _add_column_if_missing(conn, "logged_calls", "route", "VARCHAR")

    import logging

    from sqlmodel import Session as SQLModelSession
    from sqlmodel import col
    from sqlmodel import select as sqlmodel_select
    from sqlmodel import update as sqlmodel_update

    from .models.db import LoggedCallDB, OtlpSpanDB
    from .services.otel_normalization import extract_provider, extract_route

    logger = logging.getLogger(__name__)
    updated = 0
    with SQLModelSession(engine) as session:
        # Keyset pagination over the canonical span store keeps memory flat
        # on installs with millions of spans.
        last_id = 0
        while True:
            spans = session.exec(
                sqlmodel_select(OtlpSpanDB)
                .where(col(OtlpSpanDB.id) > last_id)
                .order_by(col(OtlpSpanDB.id))
                .limit(500)
            ).all()
            if not spans:
                break
            last_id = spans[-1].id or 0
            for span in spans:
                attrs = span.attributes or {}
                provider = extract_provider(attrs)
                route = extract_route(attrs)
                if provider is None and route is None:
                    continue
                session.exec(
                    sqlmodel_update(LoggedCallDB)
                    .where(
                        col(LoggedCallDB.id) == span.span_id,
                        col(LoggedCallDB.project) == span.project_id,
                    )
                    .values(provider=provider, route=route)
                )
                updated += 1
            session.commit()
    if updated:
        logger.info("Schema v48 backfill: %d calls got a serving provider", updated)


def _migrate_to_v53() -> None:
    """Version 53 (issue #307: (model, provider/route) rollups on runs + task runs.

    Adds ``model_providers_json`` — the set of (model, provider/route) pairs
    with call counts that the runs list, ``runs show``, and compare read.
    New DBs get the columns from ``create_all``. Historical rows are
    backfilled with the same ``model_providers_summary`` the projector and
    trace backend maintain going forward. Runs whose summary is legitimately
    null (no generation with a model) are re-examined as cheap no-ops until
    the pass completes and the version stamp lands — the same resumability
    trade-off as v47. Task runs reuse their linked trace's freshly written
    summary instead of recomputing it.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "runs", "model_providers_json", "JSON")
        _add_column_if_missing(conn, "agent_task_runs", "model_providers_json", "JSON")

    import logging

    from datetime import datetime, timezone
    from typing import cast

    from sqlalchemy import select as sa_select
    from sqlmodel import Session as SQLModelSession
    from sqlmodel import col
    from sqlmodel import select as sqlmodel_select
    from sqlmodel import update as sqlmodel_update

    from .db_helpers import as_column
    from .models.db import AgentTaskRunDB, LoggedCallDB, RunDB
    from .services.trace_backend import model_providers_summary

    logger = logging.getLogger(__name__)

    with SQLModelSession(engine) as session:
        run_refs = session.exec(
            sqlmodel_select(RunDB.id, RunDB.project).where(
                col(RunDB.model_providers_json).is_(None)
            )
        ).all()

    processed_runs = 0
    with SQLModelSession(engine) as session:
        for run_id, project in run_refs:
            # Column-limited reads + transient shells, never full ORM rows:
            # the model class knows columns from later migrations that this
            # point in the ladder hasn't added yet, and a full-row SELECT
            # would crash on the missing column. It also skips the fat I/O
            # payloads a full row would drag in per call.
            # sqlalchemy select: sqlmodel's overloads cap at four entities,
            # and its exec() type only knows sqlmodel statements.
            call_stmt = sa_select(
                as_column(cast(object, LoggedCallDB.id)),
                as_column(cast(object, LoggedCallDB.model)),
                as_column(cast(object, LoggedCallDB.provider)),
                as_column(cast(object, LoggedCallDB.route)),
                as_column(cast(object, LoggedCallDB.observation_type)),
                as_column(cast(object, LoggedCallDB.total_tokens)),
                as_column(cast(object, LoggedCallDB.cost)),
                as_column(cast(object, LoggedCallDB.provided_cost)),
            ).where(
                col(LoggedCallDB.run_id) == run_id,
                col(LoggedCallDB.project) == project,
            )
            # sqlalchemy Select, past sqlmodel exec()'s declared statement type.
            call_rows = session.exec(call_stmt).all()  # pyright: ignore[reportCallIssue, reportArgumentType]
            calls = [
                LoggedCallDB(
                    id=call_id,
                    run_id=run_id,
                    project=project,
                    task_id="",
                    created_at=datetime.now(timezone.utc),
                    model=model or "",
                    input={},
                    messages=[],
                    output={},
                    provider=provider,
                    route=route,
                    observation_type=obs_type,
                    total_tokens=total_tokens,
                    cost=cost,
                    provided_cost=provided_cost,
                )
                for call_id, model, provider, route, obs_type, total_tokens, cost, provided_cost in call_rows
            ]
            session.exec(
                sqlmodel_update(RunDB)
                .where(col(RunDB.id) == run_id, col(RunDB.project) == project)
                .values(model_providers_json=model_providers_summary(calls))
            )
            processed_runs += 1
            if processed_runs % 100 == 0:
                session.commit()
                logger.info(
                    "Schema v49 backfill: %d/%d traces", processed_runs, len(run_refs)
                )
        session.commit()

    with engine.connect() as conn:
        task_refs = conn.exec_driver_sql(
            "SELECT r.id, r.trace_run_id, b.project FROM agent_task_runs r "
            "JOIN agent_task_batch_runs b ON b.id = r.batch_run_id "
            "WHERE r.trace_run_id IS NOT NULL "
            "AND r.model_providers_json IS NULL"
        ).fetchall()

    processed_task_runs = 0
    with SQLModelSession(engine) as session:
        for task_run_id, trace_run_id, project in task_refs:
            summary = session.exec(
                sqlmodel_select(RunDB.model_providers_json).where(
                    RunDB.id == trace_run_id, RunDB.project == project
                )
            ).first()
            session.exec(
                sqlmodel_update(AgentTaskRunDB)
                .where(col(AgentTaskRunDB.id) == task_run_id)
                .values(model_providers_json=summary)
            )
            processed_task_runs += 1
            if processed_task_runs % 100 == 0:
                session.commit()
        session.commit()
    logger.info(
        "Schema v49 backfill complete: %d traces, %d task runs",
        processed_runs,
        processed_task_runs,
    )


def _migrate_to_v54() -> None:
    """Version 54 (issue #307: optional provider qualifier on price eras.

    Adds ``models.provider_pattern`` — when set, the era matches only calls
    whose observed serving provider full-matches it, so the same model on two
    hosts can bill at each host's rate. NULL (the default for every existing
    row) keeps today's model-pattern-only matching; the change is opt-in per
    pricing row.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "models", "provider_pattern", "VARCHAR")
        _create_index_if_not_exists(
            conn, "ix_models_provider_pattern", "models", "provider_pattern"
        )


def _migrate_to_v55() -> None:
    """Version 55 (issue #307): serving-host dimension on saved task views.

    Adds ``task_view.provider`` so an evidence view can scope by the observed
    serving host (provider or route), like model/effort/date. Existing rows
    stay NULL — every saved view keeps its current cohort unchanged.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "task_view", "provider", "VARCHAR")


def _migrate_to_v26() -> None:
    """Version 26: backfill legacy deliverables columns.

    Every run whose ``deliverables_json`` column is non-NULL and has no
    deliverable rows gets its blob converted through the canonical
    placement path (inline under the threshold, gzip+store above). Runs
    with rows are skipped, so the pass is idempotent and never races
    newer data. The column itself is left intact — the drop is phase 4b,
    after every database has backfilled.

    The backfill drives an ``async`` placement helper with ``asyncio.run``, so
    this migration — and therefore ``init_db`` — must not be called from a
    thread that is already running an event loop. Async callers hand it to a
    worker with ``asyncio.to_thread``; see ``apo.api.lifespan``.
    """
    import logging

    from sqlmodel import Session as _Session

    from apo.services.agent_task_deliverables import (
        backfill_deliverable_rows_from_column,
    )

    logger = logging.getLogger(__name__)
    with _Session(engine) as session:
        created = backfill_deliverable_rows_from_column(session)
    if created:
        logger.info("deliverables backfill created %d rows", created)


def _migrate_to_v28() -> None:
    """Version 28: drop the legacy evidence columns.

    ``deliverables_json`` was backfilled into ``agent_task_deliverables``
    rows by v26 and stopped being written in phase 2; ``checks_json`` was
    nulled by the check-report migration and replaced by
    ``agent_task_check_reports``. Both are safe to drop on every upgrade
    path because migrations apply in order.
    """
    with engine.begin() as conn:
        _drop_column_if_exists(conn, "agent_task_runs", "deliverables_json")
        _drop_column_if_exists(conn, "agent_task_runs", "checks_json")


def _migrate_to_v29() -> None:
    """Version 29 (issue #149): generation execution provenance on Task Runs.

    Existing rows remain NULL because absence of canonical generation evidence
    is unknown, not an honest zero-error measurement.
    """
    with engine.begin() as conn:
        _migrate_generation_execution_schema(conn)


def _migrate_to_v30() -> None:
    """Version 30: normalize drifted Task Run and trace-persistence statuses.

    The dev-workspace seeder wrote the *batch-level* status ``completed`` onto
    Task Run rows (``status`` and ``trace_persistence_status``); the canonical
    run lifecycle is pending/running/passed/failed/error and trace persistence
    is pending/persisted/failed. Drifted rows always carry ``pass_result``, so
    the run status maps by the recorded verdict.
    """
    with engine.begin() as conn:
        _normalize_run_and_trace_statuses(conn)


def _migrate_to_v31() -> None:
    """Version 31 (issue #159): judgment records for re-judged Task Runs.

    Existing DBs gain the ``agent_task_judgments`` table. Nothing is
    backfilled: the original verdict keeps living on the run row + check
    report and is synthesized as the trigger=``original`` judgment on read.
    New DBs already have the table (``create_all`` runs before migrations),
    so the DDL is a guarded no-op there.
    """
    with engine.begin() as conn:
        _migrate_judgment_schema(conn)


def _migrate_judgment_schema(conn: Connection) -> None:
    if "agent_task_judgments" in _get_table_names(conn):
        return
    id_type = "TEXT" if is_sqlite() else "VARCHAR"
    timestamp_type = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    conn.exec_driver_sql(
        f"""
        CREATE TABLE agent_task_judgments (
            id {id_type} PRIMARY KEY,
            task_run_id {id_type} NOT NULL
                REFERENCES agent_task_runs(id) ON DELETE CASCADE,
            project {id_type} NOT NULL,
            trigger VARCHAR NOT NULL DEFAULT 'rejudge',
            label {id_type},
            judge_model {id_type},
            judge_base_url {id_type},
            task_definition_revision_id {id_type}
                REFERENCES task_definition_revisions(id),
            samples INTEGER NOT NULL DEFAULT 1,
            pass_result BOOLEAN,
            total_checks INTEGER NOT NULL DEFAULT 0,
            passed_checks INTEGER NOT NULL DEFAULT 0,
            failed_checks INTEGER NOT NULL DEFAULT 0,
            checks_json JSON,
            stability_json JSON,
            created_at {timestamp_type} NOT NULL
        )
        """
    )
    _create_index_if_not_exists(
        conn, "ix_agent_task_judgments_task_run_id", "agent_task_judgments", "task_run_id"
    )
    _create_index_if_not_exists(
        conn, "ix_agent_task_judgments_project", "agent_task_judgments", "project"
    )


def _migrate_to_v32() -> None:
    """Version 32: manual test result corrections.

    Existing DBs gain the append-only
    ``agent_task_test_result_corrections`` table plus the
    ``agent_task_runs.corrected_tests`` scalar. Nothing is backfilled:
    zero corrections means the effective projection equals today's
    recorded projection. New DBs already have both (``create_all`` runs
    before migrations), so the DDL is a guarded no-op there.
    """
    with engine.begin() as conn:
        _migrate_test_result_correction_schema(conn)


def _migrate_to_v33() -> None:
    """Version 33: per-project evidence-retention override.

    ``projects.evidence_retention_days`` (nullable INTEGER). NULL inherits
    the ``APO_EVIDENCE_RETENTION_DAYS`` default; 0 keeps the project's
    evidence forever. No backfill — NULL is the inherit semantic itself.
    New DBs already have the column (``create_all`` runs before
    migrations), so the ALTER is a guarded no-op there.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "projects", "evidence_retention_days", "INTEGER")


def _migrate_to_v34() -> None:
    """Version 34: drop ``otlp_spans.raw_span`` (storage single-homing).

    raw_span duplicated the typed decomposition inside the same row and had
    no reader anywhere (the run-export ``include=spans`` dump implicitly
    carried it — bundle version 2 drops that key). The guarded DROP is
    re-run safe: a crash between this migration's commit and the version
    stamp makes the restart skip the already-dropped column instead of
    failing startup. ``ALTER TABLE DROP COLUMN`` rewrites the table on
    SQLite (3.35+, shipped in the image) — deliberately no NULL pass
    before it and no VACUUM inside it; the freelist-gated maintenance
    vacuum reclaims the file space later. Forward-only: an older image
    against a v34 database fails on trace reads — back up the data volume
    before upgrading.
    """
    with engine.begin() as conn:
        _drop_column_if_exists(conn, "otlp_spans", "raw_span")


def _migrate_to_v35() -> None:
    """Version 35: run-level I/O previews (storage single-homing Stage 2a).

    ``runs.input_preview`` / ``output_preview`` (200-char truncations frozen
    at projection time) plus ``preview_call_row_id`` (soft reference to the
    source call). Written only in dual/slim projection modes. The list API
    consumes only these bounded values; a NULL preview renders empty until
    the resumable projection backfill repairs it.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "runs", "input_preview", "TEXT")
        _add_column_if_missing(conn, "runs", "output_preview", "TEXT")
        _add_column_if_missing(conn, "runs", "preview_call_row_id", "INTEGER")


def _add_service_name_column(conn: Connection) -> None:
    """Conn-taking seam so the v36 column add is unit-testable."""
    _add_column_if_missing(conn, "otlp_spans", "service_name", "TEXT")


def _backfill_service_name(conn: Connection) -> None:
    """Populate service_name from the stored resource attributes.

    Idempotent: only fills NULL rows. Dialect-specific JSON extraction —
    the receiver stores ``{"attributes": {...}, ...}``.
    """
    columns = _get_column_names(conn, "otlp_spans")
    if "service_name" not in columns:
        return
    if is_sqlite():
        conn.exec_driver_sql(
            "UPDATE otlp_spans SET service_name = json_extract("
            "resource, '$.attributes.\"service.name\"') "
            "WHERE service_name IS NULL AND resource IS NOT NULL"
        )
    else:
        conn.exec_driver_sql(
            "UPDATE otlp_spans SET service_name = "
            "resource->'attributes'->>'service.name' "
            "WHERE service_name IS NULL AND resource IS NOT NULL"
        )


def _add_search_indexes(conn: Connection) -> None:
    """Search/facet indexes: spans by service/operation, runs by window."""
    _create_index_if_not_exists(
        conn, "ix_otlp_spans_service", "otlp_spans", "project_id, service_name"
    )
    _create_index_if_not_exists(
        conn, "ix_otlp_spans_operation", "otlp_spans", "project_id, span_name"
    )
    _create_index_if_not_exists(
        conn, "ix_runs_project_created", "runs", "project, created_at"
    )


def _migrate_to_v36() -> None:
    """Version 36: trace-search substrate.

    ``otlp_spans.service_name`` (materialized from resource attributes at
    ingest; backfilled here for stored rows — legacy adapter rows without
    a derivable service stay NULL and are documented as not
    service-filterable), plus the service/operation span indexes and the
    runs project+created_at window index. Additive-only, guarded,
    re-run safe.
    """
    with engine.begin() as conn:
        _add_service_name_column(conn)
        _backfill_service_name(conn)
        _add_search_indexes(conn)


def _add_ingest_guardrail_columns(conn: Connection) -> None:
    """Conn-taking seam: ApiKeyDB quota/pause columns."""
    _add_column_if_missing(conn, "api_keys", "daily_span_quota", "INTEGER")
    _add_column_if_missing(
        conn, "api_keys", "ingest_paused", f"BOOLEAN NOT NULL DEFAULT {_sql_false(conn)}"
    )


def _add_ingest_audit_columns(conn: Connection) -> None:
    """Conn-taking seam: inbox audit linkage columns."""
    _add_column_if_missing(conn, "otlp_ingest_batches", "api_key_id", "TEXT")
    _add_column_if_missing(conn, "otlp_ingest_batches", "payload_bytes", "INTEGER NOT NULL DEFAULT 0")
    _create_index_if_not_exists(conn, "ix_batches_api_key", "otlp_ingest_batches", "api_key_id")


def _create_usage_table(conn: Connection) -> None:
    """Conn-taking seam: per-key daily usage rollup."""
    if "api_key_daily_usage" in _get_table_names(conn):
        return
    timestamp_type = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    conn.exec_driver_sql(
        f"""
        CREATE TABLE api_key_daily_usage (
            api_key_id VARCHAR(20) NOT NULL REFERENCES api_keys(id),
            day VARCHAR(10) NOT NULL,
            span_count INTEGER NOT NULL DEFAULT 0,
            byte_count INTEGER NOT NULL DEFAULT 0,
            request_count INTEGER NOT NULL DEFAULT 0,
            updated_at {timestamp_type} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (api_key_id, day)
        )
        """
    )


def _migrate_to_v37() -> None:
    """Version 37: ingest guardrails.

    api_keys.daily_span_quota / ingest_paused, the api_key_daily_usage
    rollup table, and inbox audit columns (api_key_id, payload_bytes).
    Additive-only, no backfill — per-key usage starts counting at deploy
    and history rows keep payload_bytes=0.
    """
    with engine.begin() as conn:
        _add_ingest_guardrail_columns(conn)
        _add_ingest_audit_columns(conn)
        _create_usage_table(conn)


def _add_run_service_column(conn: Connection) -> None:
    """Conn-taking seam: runs.service_name for the traces list column."""
    _add_column_if_missing(conn, "runs", "service_name", "TEXT")


def _backfill_run_service(conn: Connection) -> None:
    """One-time backfill from the trace's spans (first service wins).

    Idempotent: only fills NULL rows; the projector maintains it going
    forward, so re-runs never overwrite newer values.
    """
    if "service_name" not in _get_column_names(conn, "runs"):
        return
    if is_sqlite():
        conn.exec_driver_sql(
            "UPDATE runs SET service_name = ("
            "  SELECT sp.service_name FROM otlp_spans sp"
            "  WHERE sp.project_id = runs.project AND sp.trace_id = runs.id"
            "    AND sp.service_name IS NOT NULL AND sp.service_name != ''"
            "  LIMIT 1) "
            "WHERE service_name IS NULL"
        )
    else:
        conn.exec_driver_sql(
            "UPDATE runs r SET service_name = ("
            "  SELECT sp.service_name FROM otlp_spans sp"
            "  WHERE sp.project_id = r.project AND sp.trace_id = r.id"
            "    AND sp.service_name IS NOT NULL AND sp.service_name != ''"
            "  LIMIT 1) "
            "WHERE r.service_name IS NULL"
        )


def _migrate_to_v38() -> None:
    """Version 38: runs.service_name for the traces-list Service column.

    Additive column + one-time backfill from the spans' materialized
    service (v36); the projector keeps it current afterwards.
    """
    with engine.begin() as conn:
        _add_run_service_column(conn)
        _backfill_run_service(conn)


def _migrate_to_v39() -> None:
    """Version 39: covering facet indexes + a prunable span-time window."""
    with engine.begin() as conn:
        _migrate_span_facet_indexes(conn)


def _migrate_to_v40() -> None:
    """Version 40: per-slot preview sources (one-sided roots, issue #203).

    ``runs.preview_call_row_id`` tracked ONE source for both preview slots,
    so a root with a payload on only one side published the empty side too.
    It is replaced by ``input_preview_call_row_id`` /
    ``output_preview_call_row_id``. No pointer backfill: the paired column's
    pointers are dropped, and a preview string without a per-slot pointer
    marks its run for the admin projection backfill, which re-projects and
    heals the slots (a payload-carrying pointer-less slot is protected
    against downgrades until then — see ``_slot_should_replace``). Dropping
    the paired column rewrites the runs table on SQLite (3.35+, shipped in
    the image); the stored preview strings are untouched. Forward-only like
    v34: an older image against a v40 database fails on run writes — back
    up the data volume before upgrading.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "runs", "input_preview_call_row_id", "INTEGER")
        _add_column_if_missing(conn, "runs", "output_preview_call_row_id", "INTEGER")
        _drop_column_if_exists(conn, "runs", "preview_call_row_id")


def _migrate_to_v41() -> None:
    """Version 41: drop the annotation-queues table.

    The annotation-queue API (human-scoring queues over traces and
    observations) never gained a UI or any consumer; the router was removed
    with it. Any scores the queues wrote keep living in ``run_metrics`` —
    only the queue bookkeeping rows are dropped. Idempotent via
    ``DROP TABLE IF EXISTS``.
    """
    with engine.begin() as conn:
        conn.exec_driver_sql("DROP TABLE IF EXISTS annotation_queues")


def _migrate_to_v42() -> None:
    """Version 42: index ``agent_task_runs.started_at``.

    The task-run list orders by ``started_at`` descending and the ``since``
    window filters on it — without the index every list request sorts the
    whole table. New DBs get the index from ``create_all``; existing DBs
    build it here. One full-table scan on first boot after upgrading;
    idempotent via ``IF NOT EXISTS``.
    """
    with engine.begin() as conn:
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_agent_task_runs_started_at "
            "ON agent_task_runs (started_at)"
        )


def _migrate_to_v43() -> None:
    """Version 43: the one-row maintenance_state table.

    Persists the daily maintenance loop's last completed pass (started /
    finished / duration / summary counters) so operators can see the loop
    is alive via ``GET /v1/admin/retention``. New DBs get the table from
    ``create_all``; existing DBs create it here, idempotently.
    """
    with engine.begin() as conn:
        conn.exec_driver_sql(
            "CREATE TABLE IF NOT EXISTS maintenance_state ("
            " id INTEGER PRIMARY KEY,"
            " last_started_at TIMESTAMP,"
            " last_finished_at TIMESTAMP,"
            " duration_ms INTEGER,"
            " summary JSON)"
        )


def _load_only_columns(*columns: object) -> ORMOption:
    """``load_only`` over model attributes, for migration-time ORM loads.

    The model classes declare every column, including ones later migrations
    add, but a database climbing the ladder does not have those yet — a
    full-row load crashes with "no such column" (issue #307).
    """
    from sqlalchemy.orm import QueryableAttribute, load_only

    return load_only(*cast("tuple[QueryableAttribute[object], ...]", columns))


def _migrate_to_v44() -> None:
    """Version 44: the ``agent_task_result_evidence`` staging table.

    Issue #251: attempt-scoped result-evidence parts uploaded out of band
    and referenced by the small ``/result`` finalization. New DBs get the
    table from ``create_all``; existing DBs create it here, idempotently.
    Rows are transient (deleted at finalization) — no data backfill.
    """
    # Postgres has no DATETIME type; TIMESTAMP matches what ``create_all``
    # emits for the model's naive ``datetime`` fields.
    ts = "DATETIME" if is_sqlite() else "TIMESTAMP"
    with engine.begin() as conn:
        conn.exec_driver_sql(
            "CREATE TABLE IF NOT EXISTS agent_task_result_evidence ("
            " id VARCHAR PRIMARY KEY,"
            " project VARCHAR NOT NULL,"
            " task_run_id VARCHAR NOT NULL,"
            " attempt_id VARCHAR NOT NULL,"
            " slot VARCHAR NOT NULL,"
            " deliverable_name VARCHAR,"
            " slot_key VARCHAR NOT NULL DEFAULT '',"
            " status VARCHAR NOT NULL,"
            " storage_backend VARCHAR,"
            " storage_key VARCHAR,"
            " content_encoding VARCHAR NOT NULL DEFAULT 'identity',"
            " size_bytes INTEGER NOT NULL,"
            " sha256 VARCHAR NOT NULL,"
            " stored_size_bytes INTEGER,"
            f" created_at {ts} NOT NULL,"
            f" ready_at {ts})"
        )
        _create_index_if_not_exists(
            conn, "ix_result_evidence_attempt", "agent_task_result_evidence", "attempt_id"
        )
        _create_index_if_not_exists(
            conn, "ix_result_evidence_run", "agent_task_result_evidence", "task_run_id"
        )
        _create_index_if_not_exists(
            conn, "ix_agent_task_result_evidence_project",
            "agent_task_result_evidence", "project",
        )
        _create_unique_index_if_not_exists(
            conn, "uq_result_evidence_slot", "agent_task_result_evidence",
            "attempt_id, slot, slot_key",
        )


def _migrate_span_facet_indexes(conn: Connection) -> None:
    """Covering facet indexes + a prunable span-time window.

    ``span_field_facets`` counts per distinct trace, so its service and
    operation groupings gain a trailing ``trace_id`` column — the
    ``COUNT(DISTINCT trace_id)`` scan then stays inside the index instead
    of fetching every span row. ``(project_id, start_time)`` lets the
    facets' default 7-day window prune instead of reading the whole
    project. Existing installs recreate the two facet indexes under the
    same names (``create_all`` skips index names it already has, so only
    this migration reshapes them); fresh installs already have the new
    shape, making every step a no-op.
    """
    conn.exec_driver_sql("DROP INDEX IF EXISTS ix_otlp_spans_service")
    conn.exec_driver_sql("DROP INDEX IF EXISTS ix_otlp_spans_operation")
    _create_index_if_not_exists(
        conn,
        "ix_otlp_spans_service",
        "otlp_spans",
        "project_id, service_name, trace_id",
    )
    _create_index_if_not_exists(
        conn,
        "ix_otlp_spans_operation",
        "otlp_spans",
        "project_id, span_name, trace_id",
    )
    _create_index_if_not_exists(
        conn, "ix_otlp_spans_start", "otlp_spans", "project_id, start_time"
    )


def _migrate_test_result_correction_schema(conn: Connection) -> None:
    if "agent_task_test_result_corrections" not in _get_table_names(conn):
        id_type = "TEXT" if is_sqlite() else "VARCHAR"
        timestamp_type = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
        conn.exec_driver_sql(
            f"""
            CREATE TABLE agent_task_test_result_corrections (
                id {id_type} PRIMARY KEY,
                task_run_id {id_type} NOT NULL
                    REFERENCES agent_task_runs(id) ON DELETE CASCADE,
                project {id_type} NOT NULL,
                test_id {id_type} NOT NULL,
                action VARCHAR NOT NULL,
                reason {id_type},
                corrected_by_user_id {id_type},
                corrected_via VARCHAR NOT NULL DEFAULT 'session',
                api_key_id {id_type},
                created_at {timestamp_type} NOT NULL
            )
            """
        )
        _create_index_if_not_exists(
            conn,
            "ix_agent_task_test_result_corrections_task_run_id",
            "agent_task_test_result_corrections",
            "task_run_id",
        )
        _create_index_if_not_exists(
            conn,
            "ix_agent_task_test_result_corrections_project",
            "agent_task_test_result_corrections",
            "project",
        )
        _create_index_if_not_exists(
            conn,
            "ix_agent_task_test_result_corrections_lookup",
            "agent_task_test_result_corrections",
            "task_run_id, test_id, created_at, id",
        )
    _add_column_if_missing(
        conn, "agent_task_runs", "corrected_tests", "INTEGER NOT NULL DEFAULT 0"
    )


def _normalize_run_and_trace_statuses(conn: Connection) -> None:
    """Idempotently rewrite non-canonical run/trace statuses to canonical values.

    Rows already holding canonical values match no WHERE clause, so a re-run
    is a no-op.
    """
    conn.exec_driver_sql(
        """
        UPDATE agent_task_runs
        SET status = CASE WHEN pass_result THEN 'passed' ELSE 'failed' END
        WHERE status NOT IN ('pending', 'running', 'passed', 'failed', 'error')
        """
    )
    conn.exec_driver_sql(
        """
        UPDATE agent_task_runs
        SET trace_persistence_status = 'persisted'
        WHERE trace_persistence_status NOT IN ('pending', 'persisted', 'failed')
        """
    )
    conn.exec_driver_sql(
        """
        UPDATE agent_task_batch_runs
        SET trace_persistence_status = 'persisted'
        WHERE trace_persistence_status NOT IN ('pending', 'persisted', 'failed')
        """
    )


def _migrate_generation_execution_schema(conn: Connection) -> None:
    """Add the nullable issue #149 summary to an existing Task Run table."""
    _add_column_if_missing(
        conn, "agent_task_runs", "generation_execution_json", "JSON"
    )


# registered in ``_SCHEMA_MIGRATIONS``; ``_run_migrations`` applies every
# migration newer than the database's current version, then stamps the
# resulting version.
#
# The entire historical ladder lives as the single version-1 baseline
# (``_migrate_to_baseline``) rather than being re-derived into N tiny steps
# — those steps are already deployed and idempotent, so atomising them buys
# risk without value. The seam this introduces is for *future* schema
# changes: add a ``_migrate_to_vN`` function, register it, bump
# ``LATEST_SCHEMA_VERSION``, and it runs exactly once on every database that
# hasn't seen it — instead of appending to a monolithic ladder that re-runs
# on every boot.
#
# Safety of the transition: a pre-framework database has no
# ``schema_migrations`` table, so its version reads as 0. The baseline
# migration runs once (a no-op against already-migrated schemas) and the
# database is stamped at version 1. Subsequent boots skip it entirely.

def _migrate_to_v2() -> None:
    """Version 2: drop legacy criteria columns from the database.

    The criteria/criterion-evaluator system has been fully replaced by
    ``checks.ts`` with ``t.judge``/``t.check`` (persisted as
    ``checks_json``). The ``criteria_json`` column on ``agent_task_runs``
    and the ``has_criterion_evaluator`` column on
    ``project_task_inventory`` are no longer written by any code path.

    This migration drops both columns. Idempotent: each drop is guarded by
    ``_drop_column_if_exists`` so re-running on an already-cleaned
    database is a no-op. Safe on Postgres and on SQLite >=3.35 (which
    every Python shipped in the last few years vendors).
    """
    with engine.begin() as conn:
        _drop_column_if_exists(conn, "agent_task_runs", "criteria_json")
        _drop_column_if_exists(
            conn, "project_task_inventory", "has_criterion_evaluator"
        )


def _migrate_to_v3() -> None:
    """Version 3: enforce one canonical trace link per agent task run."""
    with engine.begin() as conn:
        _enforce_single_task_trace(conn)



def _migrate_to_v45() -> None:
    """Version 45: encrypted Slack webhook URL column on ``automations``.

    The incoming-webhook URL embeds its secret token in the path, so it
    is stored encrypted like the GitHub PAT. New DBs get the column from
    ``create_all``; existing DBs add it here, idempotently.
    """
    with engine.begin() as conn:
        _add_column_if_missing(
            conn, "automations", "slack_webhook_url_encrypted", "VARCHAR"
        )

def _migrate_generation_usage_schema(conn: Connection) -> None:
    """Add the nullable issue #309 usage summary to an existing Task Run table."""
    _add_column_if_missing(conn, "agent_task_runs", "generation_usage_json", "JSON")


def _migrate_to_v46() -> None:
    """Version 46 (issue #309): generation usage summary on Task Runs.

    Existing rows stay NULL: their model time and reasoning were never
    rolled up, which is unknown rather than zero.
    """
    with engine.begin() as conn:
        _migrate_generation_usage_schema(conn)


def _migrate_to_v47() -> None:
    """Version 47 (issue #309): reasoning + per-call timing rollups on task runs.

    Adds ``total_reasoning_tokens`` / ``max_call_reasoning_tokens`` /
    ``max_call_reasoning_call_id`` / ``max_call_latency_ms`` /
    ``max_call_latency_call_id`` / ``total_model_time_ms`` so a run can show
    that a model's reasoning changed shape without opening traces call by
    call. New DBs get the columns from ``create_all``.

    Historical runs are backfilled from their logged calls (the same
    ``compute_generation_rollups`` the trace backend runs at finalize),
    restricted to terminal runs so a live run's rollups are never written by
    a migration racing the runner. The backfill writes ONLY the new columns —
    stored historical ``total_cost`` / ``total_tokens`` are never rewritten by
    a schema migration (a run whose trace rows were purged by retention must
    keep its recorded totals). It is resumable across crashes: the version
    stamp is written only after a full pass, and re-entry selects runs whose
    value rollups are still all-null, so a kill mid-backfill costs only the
    unprocessed remainder. Runs that legitimately have no generation facts
    stay all-null and are re-examined (cheaply, as no-ops) until the pass
    completes. Backfill runs chunked (a commit every 100 runs) so a large
    install doesn't hold one open transaction for the whole table, and logs
    progress because this runs at boot.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "agent_task_runs", "total_reasoning_tokens", "INTEGER")
        _add_column_if_missing(conn, "agent_task_runs", "max_call_reasoning_tokens", "INTEGER")
        _add_column_if_missing(conn, "agent_task_runs", "max_call_reasoning_call_id", "VARCHAR")
        _add_column_if_missing(conn, "agent_task_runs", "max_call_latency_ms", "FLOAT")
        _add_column_if_missing(conn, "agent_task_runs", "max_call_latency_call_id", "VARCHAR")
        _add_column_if_missing(conn, "agent_task_runs", "total_model_time_ms", "FLOAT")

    import logging

    from sqlmodel import select as sqlmodel_select

    from .models.db import AgentTaskRunDB, LoggedCallDB, OtlpSpanDB
    from .services.trace_backend import (
        generation_execution_facts,
        apply_generation_rollups,
        compute_generation_rollups,
    )

    logger = logging.getLogger(__name__)
    # Fetch (id, project) pairs only — full rows would hold every task run
    # (and its check transcript payload) in memory at once. The all-null
    # value gate is what makes a crash mid-backfill resumable.
    with engine.connect() as conn:
        run_refs = conn.exec_driver_sql(
            "SELECT r.id, b.project FROM agent_task_runs r "
            "JOIN agent_task_batch_runs b ON b.id = r.batch_run_id "
            "WHERE r.trace_run_id IS NOT NULL "
            "AND r.status NOT IN ('pending', 'running') "
            "AND r.total_reasoning_tokens IS NULL "
            "AND r.max_call_latency_ms IS NULL "
            "AND r.total_model_time_ms IS NULL"
        ).fetchall()
    processed = 0
    with Session(engine) as session:
        for run_id, project in run_refs:
            task_run = session.get(
                AgentTaskRunDB,
                run_id,
                options=[_load_only_columns(AgentTaskRunDB.id, AgentTaskRunDB.trace_run_id)],
            )
            if task_run is None or not task_run.trace_run_id:
                continue
            # Only the fields the rollups read, so later columns on these
            # tables cannot crash a climbing database (issue #307).
            calls = session.exec(
                sqlmodel_select(LoggedCallDB)
                .options(
                    _load_only_columns(
                        LoggedCallDB.id,
                        LoggedCallDB.observation_type,
                        LoggedCallDB.latency_ms,
                        LoggedCallDB.raw_usage,
                    )
                )
                .where(
                    LoggedCallDB.run_id == task_run.trace_run_id,
                    LoggedCallDB.project == project,
                )
            ).all()
            spans = session.exec(
                sqlmodel_select(OtlpSpanDB)
                .options(
                    _load_only_columns(
                        OtlpSpanDB.span_id,
                        OtlpSpanDB.attributes,
                        OtlpSpanDB.status_code,
                    )
                )
                .where(
                    OtlpSpanDB.trace_id == task_run.trace_run_id,
                    OtlpSpanDB.project_id == project,
                )
            ).all()
            _, errored_span_ids = generation_execution_facts(calls, spans)
            apply_generation_rollups(
                task_run, compute_generation_rollups(calls, errored_span_ids)
            )
            # Expunge after the write so the identity map never accumulates
            # full rows (transcript payloads included) across the whole table.
            session.flush()
            session.expunge(task_run)
            processed += 1
            if processed % 100 == 0:
                session.commit()
                logger.info(
                    "Schema v47 backfill: recomputed %d/%d task runs",
                    processed,
                    len(run_refs),
                )
        session.commit()
    logger.info("Schema v47 backfill complete: %d task runs recomputed", processed)


def _migrate_to_v48() -> None:
    """Version 48 (issue #323): errored-check bucket on runs and judgments.

    Adds ``errored_checks`` to ``agent_task_runs`` and
    ``agent_task_judgments`` so checks that failed for lack of a verdict
    (judge unreachable, HTTP error, empty reply — assertion
    ``outcome: "error"`` since the judge-error recording landed) count
    apart from genuine fails instead of reading as a FAIL wave. New DBs get
    the columns from ``create_all``.

    Historical rows are backfilled by recomputing the check-level outcome
    from the stored evidence (assertion roll-up, with the check-level
    ``outcome`` field as fallback) and moving those checks out of
    ``failed_checks``. Rows with ``failed_checks = 0`` are skipped — an
    errored check was always counted as failed before, so they cannot hide
    any. Resumable across crashes like v47: the version stamp is written
    only after the full pass, and re-processing an already-fixed row is a
    no-op. Commits every 100 rows.
    """
    import logging

    from sqlmodel import Session, col, select as sqlmodel_select

    from .models.db import (
        AgentTaskCheckReportDB,
        AgentTaskJudgmentDB,
        AgentTaskRunDB,
    )
    from .services.check_report_storage import derive_check_outcome, normalize_check_report

    logger = logging.getLogger(__name__)

    with engine.begin() as conn:
        _add_column_if_missing(
            conn, "agent_task_runs", "errored_checks", "INTEGER NOT NULL DEFAULT 0"
        )
        _add_column_if_missing(
            conn, "agent_task_judgments", "errored_checks", "INTEGER NOT NULL DEFAULT 0"
        )

    def _errored_count(checks: list[dict[str, object]] | None) -> int:
        if not checks:
            return 0
        return sum(1 for c in normalize_check_report(checks) if derive_check_outcome(c) == "error")

    processed = 0
    with Session(engine) as session:
        run_ids = session.exec(
            sqlmodel_select(AgentTaskRunDB.id).where(col(AgentTaskRunDB.failed_checks) > 0)
        ).all()
        for run_id in run_ids:
            report = session.get(
                AgentTaskCheckReportDB,
                run_id,
                options=[
                    _load_only_columns(
                        AgentTaskCheckReportDB.run_id, AgentTaskCheckReportDB.value_json
                    )
                ],
            )
            errored = _errored_count(report.value_json if report else None)
            if errored:
                run = session.get(
                    AgentTaskRunDB,
                    run_id,
                    options=[
                        _load_only_columns(
                            AgentTaskRunDB.id,
                            AgentTaskRunDB.total_checks,
                            AgentTaskRunDB.passed_checks,
                            AgentTaskRunDB.failed_checks,
                            AgentTaskRunDB.errored_checks,
                        )
                    ],
                )
                if run is not None:
                    run.errored_checks = errored
                    run.failed_checks = max(
                        run.total_checks - run.passed_checks - errored, 0
                    )
                    session.add(run)
            # Flush before expunging, or the staged scalar writes detach with
            # the row and never reach the commit.
            session.flush()
            session.expunge_all()
            processed += 1
            if processed % 100 == 0:
                session.commit()
                logger.info(
                    "Schema v48 backfill: recomputed %d/%d task runs", processed, len(run_ids)
                )
        session.commit()
        logger.info("Schema v48 backfill complete: %d task runs examined", processed)

        judgment_ids = session.exec(
            sqlmodel_select(AgentTaskJudgmentDB.id).where(col(AgentTaskJudgmentDB.failed_checks) > 0)
        ).all()
        for judgment_id in judgment_ids:
            judgment = session.get(
                AgentTaskJudgmentDB,
                judgment_id,
                options=[
                    _load_only_columns(
                        AgentTaskJudgmentDB.id,
                        AgentTaskJudgmentDB.checks_json,
                        AgentTaskJudgmentDB.total_checks,
                        AgentTaskJudgmentDB.passed_checks,
                        AgentTaskJudgmentDB.failed_checks,
                        AgentTaskJudgmentDB.errored_checks,
                    )
                ],
            )
            if judgment is None:
                continue
            errored = _errored_count(judgment.checks_json)
            if errored:
                judgment.errored_checks = errored
                judgment.failed_checks = max(
                    judgment.total_checks - judgment.passed_checks - errored, 0
                )
                session.add(judgment)
            session.flush()
            session.expunge_all()
        session.commit()
    logger.info("Schema v48: %d judgments examined", len(judgment_ids))


# Batch roll-up from its runs in column-limited SQL — the same arithmetic as
# ``stage_batch_rollup`` without full-row ORM loads, which a database still
# climbing the migration ladder cannot serve (issue #307).
_BATCH_REROLL_SQL = """
UPDATE agent_task_batch_runs SET
  total_tasks = (
    SELECT COUNT(*) FROM agent_task_runs r
    WHERE r.batch_run_id = agent_task_batch_runs.id),
  passed_tasks = (
    SELECT COUNT(*) FROM agent_task_runs r
    WHERE r.batch_run_id = agent_task_batch_runs.id
      AND r.status = 'passed'),
  failed_tasks = (
    SELECT COUNT(*) FROM agent_task_runs r
    WHERE r.batch_run_id = agent_task_batch_runs.id
      AND r.status = 'failed'),
  errored_tasks = (
    SELECT COUNT(*) FROM agent_task_runs r
    WHERE r.batch_run_id = agent_task_batch_runs.id
      AND r.status = 'error'),
  total_checks = (
    SELECT COALESCE(SUM(r.total_checks), 0) FROM agent_task_runs r
    WHERE r.batch_run_id = agent_task_batch_runs.id),
  passed_checks = (
    SELECT COALESCE(SUM(r.passed_checks), 0) FROM agent_task_runs r
    WHERE r.batch_run_id = agent_task_batch_runs.id)
WHERE id = :batch_id
"""


def _migrate_to_v49() -> None:
    """Version 49 (issue #323): the run-level no-verdict rule on old rows.

    v48 moved judge-errored checks into ``errored_checks`` but left those
    runs' verdict alone, so a run whose only non-passing checks were judge
    errors still reads ``failed``. This applies the rule finalization now
    applies: terminal ``failed`` runs with ``failed_checks = 0`` and
    ``errored_checks > 0`` (and not generation-dominated, #149 — those keep
    their own rule) become status ``error``, ``pass_result`` None, with the
    rule's message ahead of any stored one. Rejudge judgments get
    ``pass_result`` None under the same counts. Affected batches are
    re-rolled. Idempotent: an updated run is no longer ``failed``.
    """
    import json
    import logging
    from typing import cast

    from .services.check_report_storage import (
        compose_no_verdict_error_message,
        generation_errors_dominate,
        judge_no_verdict_message,
    )

    logger = logging.getLogger(__name__)

    def parsed_generations(raw: object) -> dict[str, object] | None:
        # SQLite hands back the JSON column as text; postgres as a dict.
        if isinstance(raw, dict):
            return cast("dict[str, object]", raw)
        if isinstance(raw, (str, bytes)):
            try:
                loaded = json.loads(raw)
            except (TypeError, ValueError):
                return None
            return loaded if isinstance(loaded, dict) else None
        return None

    # Column-limited SQL only, never ORM rows: the model classes declare
    # every column, including ones LATER migrations add, but a database
    # upgrading through this rung does not have those yet — a full-row
    # SELECT would crash with "no such column" the moment the schema grows
    # past v49 (the upgrade-crash class behind issue #307). Same arithmetic
    # as ``stage_batch_rollup`` for the re-roll, so no service import drags
    # full-row ORM loads into the ladder either.
    #
    # ``text()`` with bound parameters, never ``exec_driver_sql``: the driver
    # SQL path hands ``:name`` placeholders to the DBAPI verbatim, which
    # psycopg2 rejects. Booleans are bound too — Postgres has no
    # ``boolean = integer`` operator.
    with engine.begin() as conn:
        run_rows = conn.execute(
            text(
                "SELECT id, total_checks, errored_checks, error_message,"
                " generation_execution_json, batch_run_id FROM agent_task_runs"
                " WHERE status = 'failed' AND failed_checks = 0 AND errored_checks > 0"
            )
        ).fetchall()
        examined = len(run_rows)
        updated = 0
        batch_ids: set[str] = set()
        for run_id, total, errored, message, generations_raw, batch_id in run_rows:
            if generation_errors_dominate(parsed_generations(generations_raw)):
                continue
            rule = judge_no_verdict_message(
                total_checks=total, failed_checks=0, errored_checks=errored
            )
            if rule is None:
                continue
            conn.execute(
                text(
                    "UPDATE agent_task_runs SET status = 'error', pass_result = NULL,"
                    " error_message = :message WHERE id = :run_id"
                ),
                {
                    "message": compose_no_verdict_error_message(rule, message),
                    "run_id": run_id,
                },
            )
            batch_ids.add(batch_id)
            updated += 1
        for batch_id in batch_ids:
            conn.execute(text(_BATCH_REROLL_SQL), {"batch_id": batch_id})
        cleared_judgments = (
            conn.execute(
                text(
                    "UPDATE agent_task_judgments SET pass_result = NULL"
                    " WHERE pass_result = :false AND failed_checks = 0"
                    " AND errored_checks > 0"
                ),
                {"false": False},
            ).rowcount
            or 0
        )
    logger.info(
        "Schema v49: %d candidate runs examined, %d moved to no verdict, "
        "%d judgments cleared",
        examined,
        updated,
        cleared_judgments,
    )


def _migrate_to_v50() -> None:
    """Version 50 (issue #323): the structured ``no_verdict_reason``.

    Adds ``agent_task_runs.no_verdict_reason`` — why an ``error`` run has no
    verdict (``judge`` / ``generations`` / ``executor``), the discriminator
    every consumer reads instead of ``error_message`` text — and backfills it.
    The message is read here once to adopt old rows; nothing reads it for
    decisions afterwards.

    - Runs with corrections get their scalars recounted from the effective
      report (:func:`effective_verdict_counts`). v48 counted a check a human
      corrected as still errored, so a human ``set_fail`` on a judge-errored
      check read ``failed_checks = 0``, and v49 then moved that FAILED run to
      no verdict. Such a run is repaired: status ``failed``, ``pass_result``
      False, the rule's message dropped, no reason.
    - ``error`` runs get ``generations`` when #149 applied (dominated, under
      #149's own message — finalize puts an executor error first); ``judge``
      when the rule holds and the message is a no-verdict message, rewritten
      in the current wording; otherwise ``executor`` — every other writer of
      ``error`` is an execution failure (#13, a lease failure, a retired
      execution).
    - ``failed`` runs the rule applies to (and not generation-dominated) move
      to no verdict as finalization would — v49's rule, re-applied after the
      recount.

    Column-limited SQL only, like v49: a database climbing the ladder lacks
    columns later migrations add (issue #307). Resumable: ids are selected up
    front, rows processed and committed in chunks of 100, the version stamp
    written only after the full pass; re-processing a row is a no-op. Safe on
    a database v49 already migrated — that is the case it exists for.
    """
    import json
    import logging
    from typing import cast

    from sqlalchemy import bindparam, text

    from .services.check_report_storage import (
        compose_no_verdict_error_message,
        generation_errors_dominate,
        judge_no_verdict_message,
    )
    from .services.test_result_corrections import effective_verdict_counts

    logger = logging.getLogger(__name__)
    chunk = 100
    rule_prefix = "No verdict: "

    def parsed(raw: object) -> object:
        # SQLite hands back JSON columns as text; postgres as decoded values.
        if isinstance(raw, (str, bytes)):
            try:
                return cast("object", json.loads(raw))
            except (TypeError, ValueError):
                return None
        return raw

    def effective_counts(
        report: object, actions: dict[str, str]
    ) -> tuple[int, int, int, int] | None:
        if not isinstance(report, list):
            return None
        effective: list[dict[str, object]] = []
        for raw_check in cast("list[object]", report):
            if not isinstance(raw_check, dict):
                continue
            check = cast("dict[str, object]", raw_check)
            test_id = check.get("id")
            action = actions.get(test_id) if isinstance(test_id, str) else None
            if action is None:
                effective.append(check)
            else:
                effective.append({**check, "pass": action == "set_pass", "correction": True})
        return effective_verdict_counts(effective)

    def active_actions(rows: list[tuple[str, str]]) -> dict[str, str]:
        """Latest non-clear action per test, as ``_active_by_test`` decides.

        ``rows`` arrive newest-first in ``load_corrections``' SQL order
        (``created_at DESC, id DESC``), so the first row per test decides.
        """
        active: dict[str, str] = {}
        decided: set[str] = set()
        for test_id, action in rows:
            if test_id in decided:
                continue
            decided.add(test_id)
            if action != "clear":
                active[test_id] = action
        return active

    run_select = text(
        "SELECT id, status, pass_result, total_checks, passed_checks, failed_checks,"
        " errored_checks, corrected_tests, error_message, no_verdict_reason,"
        " generation_execution_json, batch_run_id FROM agent_task_runs"
        " WHERE id IN :ids"
    ).bindparams(bindparam("ids", expanding=True))
    report_select = text(
        "SELECT run_id, value_json FROM agent_task_check_reports WHERE run_id IN :ids"
    ).bindparams(bindparam("ids", expanding=True))
    correction_select = text(
        "SELECT task_run_id, test_id, action"
        " FROM agent_task_test_result_corrections WHERE task_run_id IN :ids"
        " ORDER BY created_at DESC, id DESC"
    ).bindparams(bindparam("ids", expanding=True))
    run_update = text(
        "UPDATE agent_task_runs SET status = :status, pass_result = :pass_result,"
        " total_checks = :total, passed_checks = :passed, failed_checks = :failed,"
        " errored_checks = :errored, error_message = :message,"
        " no_verdict_reason = :reason WHERE id = :run_id"
    )

    with engine.begin() as conn:
        _add_column_if_missing(conn, "agent_task_runs", "no_verdict_reason", "VARCHAR")
        run_ids: list[str] = [
            row[0]
            for row in conn.execute(
                text(
                    "SELECT id FROM agent_task_runs WHERE status = 'error'"
                    " OR corrected_tests > 0"
                    " OR (status = 'failed' AND failed_checks = 0 AND errored_checks > 0)"
                    " ORDER BY id"
                )
            ).fetchall()
        ]

    changed_verdicts = 0
    repaired = 0
    batch_ids: set[str] = set()
    for offset in range(0, len(run_ids), chunk):
        ids = run_ids[offset : offset + chunk]
        with engine.begin() as conn:
            rows = conn.execute(run_select, {"ids": ids}).fetchall()
            corrected_ids: list[str] = [row[0] for row in rows if row[7] > 0]
            reports: dict[str, object] = {}
            corrections: dict[str, list[tuple[str, str]]] = {}
            if corrected_ids:
                for run_id, value_json in conn.execute(
                    report_select, {"ids": corrected_ids}
                ).fetchall():
                    reports[run_id] = parsed(value_json)
                for run_id, test_id, action in conn.execute(
                    correction_select, {"ids": corrected_ids}
                ).fetchall():
                    corrections.setdefault(run_id, []).append((test_id, action))
            for (
                run_id,
                status,
                pass_result,
                total,
                passed,
                failed,
                errored,
                corrected,
                message,
                reason,
                generations_raw,
                batch_id,
            ) in rows:
                before = (status, pass_result, total, passed, failed, errored, message, reason)
                if corrected > 0:
                    counts = effective_counts(
                        reports.get(run_id), active_actions(corrections.get(run_id, []))
                    )
                    if counts is not None:
                        total, passed, failed, errored = counts
                rule = judge_no_verdict_message(
                    total_checks=total, failed_checks=failed, errored_checks=errored
                )
                generations = parsed(generations_raw)
                dominated = generation_errors_dominate(
                    cast("dict[str, object]", generations)
                    if isinstance(generations, dict)
                    else None
                )
                stored_message: str = message or ""
                head, _, caller = stored_message.partition("\n")
                if status == "error":
                    # Both conditions, not the message alone: an executor
                    # error whose text mimics #149's must not read as one.
                    if dominated and " generations ended in error." in head:
                        reason = "generations"
                    elif stored_message.startswith(rule_prefix) and rule is not None:
                        reason = "judge"
                        message = compose_no_verdict_error_message(rule, caller or None)
                    elif stored_message.startswith(rule_prefix) and corrected > 0:
                        # v49 moved a human FAIL to no verdict: restore it.
                        status = "passed" if total > 0 and passed == total else "failed"
                        pass_result = status == "passed"
                        # The caller's part survives, as it does a correction.
                        message = caller or None
                        reason = None
                        repaired += 1
                    elif reason is None:
                        reason = "executor"
                elif status == "failed" and rule is not None and not dominated:
                    status = "error"
                    pass_result = None
                    reason = "judge"
                    message = compose_no_verdict_error_message(rule, message)
                if (status, pass_result, total, passed, failed, errored, message, reason) == before:
                    continue
                if status != before[0]:
                    changed_verdicts += 1
                    batch_ids.add(batch_id)
                conn.execute(
                    run_update,
                    {
                        "status": status,
                        "pass_result": pass_result,
                        "total": total,
                        "passed": passed,
                        "failed": failed,
                        "errored": errored,
                        "message": message,
                        "reason": reason,
                        "run_id": run_id,
                    },
                )
    ordered_batches = sorted(batch_ids)
    for offset in range(0, len(ordered_batches), chunk):
        with engine.begin() as conn:
            for batch_id in ordered_batches[offset : offset + chunk]:
                conn.execute(text(_BATCH_REROLL_SQL), {"batch_id": batch_id})
    logger.info(
        "Schema v50: %d candidate runs examined, %d verdicts changed (%d human "
        "FAILs restored), %d batches re-rolled",
        len(run_ids),
        changed_verdicts,
        repaired,
        len(ordered_batches),
    )


def _migrate_to_v51() -> None:
    """Version 51: windowed automation triggers ("monitors").

    Automations gain a ``trigger_kind`` — ``event`` (the only behavior
    before this; default keeps every existing row unchanged) or ``window``,
    where an evaluator computes an aggregate over batch runs in a time
    window and fires on a threshold crossing. Window automations carry
    ``window_metric`` / ``window_operator`` / ``window_threshold`` /
    ``evaluation_window`` plus the last evaluation state
    (``was_breached`` rising-edge gate, ``last_evaluated_at`` /
    ``last_evaluated_value``). All new columns are nullable or defaulted,
    so no backfill is needed.

    The boolean default and the timestamp type are per dialect: Postgres
    rejects ``BOOLEAN DEFAULT 0`` and has no ``DATETIME``. The rung as first
    released failed there, so no Postgres database is stamped past it.
    """
    with engine.begin() as conn:
        naive_ts = "DATETIME" if _is_sqlite_conn(conn) else "TIMESTAMP"
        _add_column_if_missing(
            conn, "automations", "trigger_kind", "VARCHAR NOT NULL DEFAULT 'event'"
        )
        _add_column_if_missing(conn, "automations", "window_metric", "VARCHAR")
        _add_column_if_missing(conn, "automations", "window_operator", "VARCHAR")
        _add_column_if_missing(conn, "automations", "window_threshold", "FLOAT")
        _add_column_if_missing(conn, "automations", "evaluation_window", "VARCHAR")
        _add_column_if_missing(
            conn, "automations", "was_breached", f"BOOLEAN NOT NULL DEFAULT {_sql_false(conn)}"
        )
        _add_column_if_missing(conn, "automations", "last_evaluated_at", naive_ts)
        _add_column_if_missing(conn, "automations", "last_evaluated_value", "FLOAT")


def _migrate_to_v4() -> None:
    """Version 4: check-level rollup columns on agent_task_batch_runs.

    Adds ``total_checks`` / ``passed_checks`` — the dashboard pass-rate bar
    uses these for a "how well did it do" metric that's comparable across
    batch sizes (unlike task-level ``passed_tasks``, which is all-or-nothing
    per task and shows a misleading 0% for a near-miss).

    Backfills historical batches from each task run's ``checks_json`` so the
    new metric is accurate everywhere, not just for runs created after this
    migration. Idempotent: re-running recomputes from source data.
    """
    import json

    from sqlalchemy import text

    with engine.begin() as conn:
        added_total = _add_column_if_missing(
            conn, "agent_task_batch_runs", "total_checks", "INTEGER DEFAULT 0"
        )
        added_passed = _add_column_if_missing(
            conn, "agent_task_batch_runs", "passed_checks", "INTEGER DEFAULT 0"
        )
        # Only backfill when at least one column is freshly added — otherwise
        # this is a no-op re-run on an already-correct database, and rewriting
        # live rows would race with the runner's own updates.
        if not (added_total or added_passed):
            return

        batches = conn.exec_driver_sql(
            "SELECT id FROM agent_task_batch_runs"
        ).fetchall()
        for (batch_id,) in batches:
            # ``text()``: driver SQL hands ``:bid`` to psycopg2 verbatim.
            rows = conn.execute(
                text("SELECT checks_json FROM agent_task_runs WHERE batch_run_id = :bid"),
                {"bid": batch_id},
            ).fetchall()
            total = 0
            passed = 0
            for (raw,) in rows:
                try:
                    checks = json.loads(raw) if isinstance(raw, str) else raw
                except (ValueError, TypeError):
                    checks = None
                if not isinstance(checks, list):
                    continue
                total += len(checks)
                passed += sum(
                    1 for c in checks if isinstance(c, dict) and c.get("pass") is True
                )
            conn.execute(
                text(
                    "UPDATE agent_task_batch_runs "
                    "SET total_checks = :total, passed_checks = :passed "
                    "WHERE id = :bid"
                ),
                {"total": total, "passed": passed, "bid": batch_id},
            )


def _migrate_to_v5() -> None:
    """Version 5: retain the verified Task Run claim on queued OTLP batches."""
    with engine.begin() as conn:
        _add_column_if_missing(
            conn, "otlp_ingest_batches", "verified_task_run_id", "VARCHAR"
        )
        _create_index_if_not_exists(
            conn,
            "ix_otlp_ingest_batches_verified_task_run_id",
            "otlp_ingest_batches",
            "verified_task_run_id",
        )


def _migrate_to_v6() -> None:
    """Version 6: add a lease timestamp for durable queue recovery."""
    with engine.begin() as conn:
        _add_column_if_missing(
            conn, "otlp_ingest_batches", "processing_started_at", _timestamp_type(conn)
        )


def _migrate_to_v7() -> None:
    """Version 7: persist Project-owned OTLP content retention policy."""
    with engine.begin() as conn:
        _add_column_if_missing(
            conn,
            "projects",
            "trace_content_policy",
            "VARCHAR NOT NULL DEFAULT 'redacted'",
        )
        _add_column_if_missing(
            conn,
            "otlp_ingest_batches",
            "content_policy",
            "VARCHAR NOT NULL DEFAULT 'redacted'",
        )


def _migrate_to_v8() -> None:
    """Version 8: make Trace Projection storage identity Project-scoped."""
    with engine.begin() as conn:
        _add_column_if_missing(
            conn,
            "otlp_spans",
            "content_policy",
            "VARCHAR NOT NULL DEFAULT 'redacted'",
        )
        if is_sqlite():
            _migrate_projection_identity_sqlite(conn)
        else:
            _migrate_projection_identity_postgres(conn)


def _migrate_projection_identity_sqlite(conn: Connection) -> None:
    """Rebuild projection tables because SQLite cannot replace a primary key."""
    tables = _get_table_names(conn)
    if not {"runs", "logged_calls"}.issubset(tables):
        return

    runs_pk = _sqlite_primary_key_columns(conn, "runs")
    calls_pk = _sqlite_primary_key_columns(conn, "logged_calls")
    if runs_pk == ["row_id"] and calls_pk == ["row_id"]:
        return

    from .models import db as models_db

    assert models_db is not None

    target_tables = (
        SQLModel.metadata.tables["runs"],
        SQLModel.metadata.tables["logged_calls"],
        SQLModel.metadata.tables["run_metrics"],
        SQLModel.metadata.tables["call_metrics"],
    )
    existing_targets = [table for table in target_tables if table.name in tables]

    # Rename children first. Renaming the parents then updates any legacy child
    # foreign keys to reference the renamed parent tables.
    for table in reversed(existing_targets):
        conn.exec_driver_sql(
            f'ALTER TABLE "{table.name}" RENAME TO "{table.name}_pre_v8"'
        )

    for table in existing_targets:
        _drop_sqlite_named_indexes(conn, f"{table.name}_pre_v8")

    for table in target_tables:
        table.create(bind=conn, checkfirst=True)

    for table in existing_targets:
        legacy_name = f"{table.name}_pre_v8"
        old_columns = _get_column_names(conn, legacy_name)
        copy_columns = [
            column.name
            for column in table.columns
            if column.name in old_columns and column.name != "row_id"
        ]
        quoted_columns = ", ".join(f'"{name}"' for name in copy_columns)
        conn.exec_driver_sql(
            f'INSERT INTO "{table.name}" ({quoted_columns}) '
            f'SELECT {quoted_columns} FROM "{legacy_name}"'
        )

    for table in reversed(existing_targets):
        conn.exec_driver_sql(f'DROP TABLE "{table.name}_pre_v8"')


def _migrate_projection_identity_postgres(conn: Connection) -> None:
    """Replace global public-ID primary keys with internal surrogate keys."""
    foreign_keys = conn.exec_driver_sql(
        "SELECT child.relname, constraint_row.conname "
        "FROM pg_constraint AS constraint_row "
        "JOIN pg_class AS child ON child.oid = constraint_row.conrelid "
        "WHERE constraint_row.contype = 'f' "
        "AND constraint_row.confrelid IN "
        "(to_regclass('runs'), to_regclass('logged_calls'))"
    ).fetchall()
    for table_ref, constraint_ref in foreign_keys:
        table_name = str(table_ref).replace('"', '""')
        constraint_name = str(constraint_ref).replace('"', '""')
        conn.exec_driver_sql(
            f'ALTER TABLE "{table_name}" DROP CONSTRAINT "{constraint_name}"'
        )

    for table_name in ("runs", "logged_calls"):
        if table_name not in _get_table_names(conn):
            continue
        if "row_id" not in _get_column_names(conn, table_name):
            conn.exec_driver_sql(
                f'ALTER TABLE "{table_name}" ADD COLUMN row_id BIGSERIAL'
            )

        primary_key = conn.execute(
            text(
                "SELECT conname, pg_get_constraintdef(oid) "
                "FROM pg_constraint "
                "WHERE conrelid = to_regclass(:table_name) AND contype = 'p'"
            ),
            {"table_name": table_name},
        ).first()
        if primary_key is not None and "row_id" not in primary_key[1]:
            constraint_name = str(primary_key[0]).replace('"', '""')
            conn.exec_driver_sql(
                f'ALTER TABLE "{table_name}" DROP CONSTRAINT "{constraint_name}"'
            )
        conn.exec_driver_sql(
            f'ALTER TABLE "{table_name}" ALTER COLUMN row_id SET NOT NULL'
        )
        current_pk = conn.execute(
            text(
                "SELECT pg_get_constraintdef(oid) FROM pg_constraint "
                "WHERE conrelid = to_regclass(:table_name) AND contype = 'p'"
            ),
            {"table_name": table_name},
        ).scalar_one_or_none()
        if current_pk is None:
            conn.exec_driver_sql(
                f'ALTER TABLE "{table_name}" ADD PRIMARY KEY (row_id)'
            )

    _create_unique_index_if_not_exists(
        conn, "uq_runs_project_trace", "runs", "project, id"
    )
    _create_unique_index_if_not_exists(
        conn, "uq_logged_calls_project_span", "logged_calls", "project, id"
    )


def _sqlite_primary_key_columns(conn: Connection, table_name: str) -> list[str]:
    rows = conn.exec_driver_sql(f"PRAGMA table_info('{table_name}')").fetchall()
    return [str(row[1]) for row in sorted(rows, key=lambda row: row[5]) if row[5]]


def _drop_sqlite_named_indexes(conn: Connection, table_name: str) -> None:
    for row in conn.exec_driver_sql(f"PRAGMA index_list('{table_name}')").fetchall():
        index_name = str(row[1])
        if not index_name.startswith("sqlite_autoindex_"):
            escaped = index_name.replace('"', '""')
            conn.exec_driver_sql(f'DROP INDEX "{escaped}"')


def _migrate_to_v9() -> None:
    """Version 9: add Project scope to metric tables.

    RunMetricDB/CallMetricDB previously referenced runs/logged_calls by the public
    OTel ID only. Post-v8 that ID is no longer globally unique, so every metric
    query needs Project scope. Adding a denormalized ``project`` column lets metric
    rows resolve without a join, mirroring the projection-table identity (ADR-0002).
    """
    with engine.begin() as conn:
        if "run_metrics" in _get_table_names(conn) and "project" not in _get_column_names(
            conn, "run_metrics"
        ):
            _add_metric_project_column(conn, "run_metrics", "run_id")
        if "call_metrics" in _get_table_names(conn) and "project" not in _get_column_names(
            conn, "call_metrics"
        ):
            _add_metric_project_column(conn, "call_metrics", "call_id")


def _migrate_to_v10() -> None:
    """Version 10: cost system redesign.

    Thin wrapper that opens the module engine transaction; the real work is in
    ``_migrate_cost_schema(conn)`` so the migration is directly testable
    against a hand-rolled old-schema engine.
    """
    with engine.begin() as conn:
        _migrate_cost_schema(conn)


def _migrate_to_v11() -> None:
    """Version 11: Task Run Deliverables table.

    Thin wrapper that opens the module engine transaction; the real work is in
    ``_migrate_deliverable_schema(conn)`` so the migration is directly testable
    against a hand-rolled old-schema engine.
    """
    with engine.begin() as conn:
        _migrate_deliverable_schema(conn)


def _migrate_to_v12() -> None:
    """Version 12: Task Revisions table.

    Thin wrapper that opens the module engine transaction; the real work is in
    ``_migrate_task_revision_schema(conn)`` so the migration is directly
    testable against a hand-rolled old-schema engine.
    """
    with engine.begin() as conn:
        _migrate_task_revision_schema(conn)


def _migrate_to_v13() -> None:
    """Version 13: Execution Control Plane tables.

    Pools, Executors, enrollment tokens, Execution Attempts, plus
    execution_target_json/cancelled_tasks/sequence_index/default_executor_pool_id.
    Thin wrapper; the real work is in ``_migrate_execution_schema(conn)``.
    """
    with engine.begin() as conn:
        _migrate_execution_schema(conn)


def _migrate_to_v14() -> None:
    """Version 14: schedule Pool target + queue policy.

    Adds ``executor_pool_id`` / ``queue_ttl_seconds`` / ``disabled_reason`` to
    ``agent_task_schedules``. No backfill body here — Bundled Pool/default
    backfill is an operator/feature-flag step; historical schedules keep a null
    Pool and are disabled with ``executor_pool_required`` when first evaluated.
    """
    with engine.begin() as conn:
        _migrate_schedule_pool_schema(conn)


def _migrate_to_v15() -> None:
    """Version 15: Task Run Configuration columns.

    Thin wrapper that opens the module engine transaction; the real work is in
    ``_migrate_run_configuration_schema(conn)`` so the migration is directly
    testable against a hand-rolled old-schema engine.
    """
    with engine.begin() as conn:
        _migrate_run_configuration_schema(conn)


def _migrate_source_owned_executor_schema(conn: Connection) -> None:
    """The v16 source-owned executor migration, runnable against any connection.

    Adds columns for member-owned executor identity, system-managed pools,
    source-owned assignment routing, and per-attempt revisions.
    """
    # executors.enrolled_by_user_id
    _add_column_if_missing(conn, "executors", "enrolled_by_user_id", "VARCHAR")
    _create_index_if_not_exists(conn, "ix_executors_enrolled_by_user_id", "executors", "enrolled_by_user_id")

    # executor_pools.system_managed
    _add_column_if_missing(
        conn, "executor_pools", "system_managed", f"BOOLEAN DEFAULT {_sql_false(conn)}"
    )
    _create_index_if_not_exists(conn, "ix_executor_pools_system_managed", "executor_pools", "system_managed")

    # agent_task_batch_runs.requested_by_user_id
    _add_column_if_missing(conn, "agent_task_batch_runs", "requested_by_user_id", "VARCHAR")
    _create_index_if_not_exists(conn, "ix_agent_task_batch_runs_requested_by", "agent_task_batch_runs", "requested_by_user_id")

    # task_execution_attempts.task_revision_id is already non-nullable in v15.
    # SQLite can't ALTER COLUMN to make it nullable, but SQLModel.create_all
    # creates fresh tables with the new nullable definition. For existing
    # databases, the model accepts None and SQLite doesn't enforce NOT NULL
    # at the ORM level for columns added via migration. This is a known
    # SQLite migration seam documented in the spec.

    # task_execution_attempts.assignment_kind
    _add_column_if_missing(conn, "task_execution_attempts", "assignment_kind", "VARCHAR DEFAULT 'bundled'")
    _create_index_if_not_exists(conn, "ix_task_attempt_assignment_kind", "task_execution_attempts", "assignment_kind")

    # task_execution_attempts.target_user_id
    _add_column_if_missing(conn, "task_execution_attempts", "target_user_id", "VARCHAR")
    _create_index_if_not_exists(conn, "ix_task_attempt_target_user_id", "task_execution_attempts", "target_user_id")

    # Backfill assignment_kind from target_kind for existing rows
    conn.exec_driver_sql(
        "UPDATE task_execution_attempts SET assignment_kind = 'caller' WHERE target_kind = 'caller' AND assignment_kind = 'bundled'"
    )

    # Source-owned claim index
    _create_index_if_not_exists(
        conn,
        "ix_task_attempt_source_owned_claim",
        "task_execution_attempts",
        "status, assignment_kind, executor_pool_id, target_user_id, queued_at",
    )


def _migrate_to_v16() -> None:
    """Version 16: Source-Owned Connected Executor.

    Adds executor ownership, system-managed pools, assignment routing,
    and per-attempt revision columns.
    """
    with engine.begin() as conn:
        _migrate_source_owned_executor_schema(conn)


def _migrate_executor_heartbeat_observations(conn: Connection) -> None:
    """The v17 source-owned heartbeat observations migration.

    Persists the latest protocol-v2 catalog digest and reported available
    slots. Existing Executors backfill to NULL. Idempotent.
    """
    _add_column_if_missing(conn, "executors", "reported_catalog_digest", "VARCHAR")
    _create_index_if_not_exists(
        conn, "ix_executors_reported_catalog_digest", "executors", "reported_catalog_digest"
    )
    _add_column_if_missing(conn, "executors", "reported_available_slots", "INTEGER")


def _migrate_to_v17() -> None:
    """Version 17: persist source-owned heartbeat observations."""
    with engine.begin() as conn:
        _migrate_executor_heartbeat_observations(conn)


def _migrate_schedule_source_owned_schema(conn: Connection) -> None:
    """The v18 source-owned scheduled delivery migration.

    Adds schedule execution kind/owner/active-batch columns, backfills every
    existing row to ``bundled`` (no inferred owner), and creates the durable
    Schedule Occurrence table. Idempotent on SQLite.
    """
    _add_column_if_missing(
        conn, "agent_task_schedules", "execution_kind", "VARCHAR NOT NULL DEFAULT 'bundled'"
    )
    _create_index_if_not_exists(
        conn, "ix_agent_task_schedules_execution_kind", "agent_task_schedules", "execution_kind"
    )
    _add_column_if_missing(conn, "agent_task_schedules", "execution_owner_user_id", "VARCHAR")
    _create_index_if_not_exists(
        conn,
        "ix_agent_task_schedules_execution_owner_user_id",
        "agent_task_schedules",
        "execution_owner_user_id",
    )
    _add_column_if_missing(conn, "agent_task_schedules", "active_batch_run_id", "VARCHAR")
    _create_index_if_not_exists(
        conn,
        "ix_agent_task_schedules_active_batch_run_id",
        "agent_task_schedules",
        "active_batch_run_id",
    )

    ts = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    conn.exec_driver_sql(
        f"""
        CREATE TABLE IF NOT EXISTS agent_task_schedule_occurrences (
            id VARCHAR PRIMARY KEY,
            project VARCHAR NOT NULL,
            schedule_id VARCHAR NOT NULL,
            schedule_name VARCHAR NOT NULL,
            kind VARCHAR NOT NULL,
            scheduled_for {ts} NOT NULL,
            status VARCHAR NOT NULL,
            batch_run_id VARCHAR UNIQUE,
            missed_reason VARCHAR,
            created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            resolved_at {ts}
        )
        """
    )
    _create_index_if_not_exists(
        conn, "ix_schedule_occurrences_project", "agent_task_schedule_occurrences", "project"
    )
    _create_index_if_not_exists(
        conn, "ix_schedule_occurrences_schedule_id", "agent_task_schedule_occurrences", "schedule_id"
    )
    _create_index_if_not_exists(
        conn, "ix_schedule_occurrences_kind", "agent_task_schedule_occurrences", "kind"
    )
    _create_index_if_not_exists(
        conn, "ix_schedule_occurrences_scheduled_for", "agent_task_schedule_occurrences", "scheduled_for"
    )
    _create_index_if_not_exists(
        conn, "ix_schedule_occurrences_status", "agent_task_schedule_occurrences", "status"
    )
    _create_index_if_not_exists(
        conn, "ix_schedule_occurrences_batch_run_id", "agent_task_schedule_occurrences", "batch_run_id"
    )
    _create_unique_index_if_not_exists(
        conn,
        "uq_schedule_occurrence_time",
        "agent_task_schedule_occurrences",
        "schedule_id, kind, scheduled_for",
    )
    _create_index_if_not_exists(
        conn,
        "ix_schedule_occurrence_status",
        "agent_task_schedule_occurrences",
        "schedule_id, status",
    )


def _migrate_to_v18() -> None:
    """Version 18: source-owned scheduled delivery."""
    with engine.begin() as conn:
        _migrate_schedule_source_owned_schema(conn)


def _make_attempt_task_revision_nullable(conn: Connection) -> None:
    """Make task_execution_attempts.task_revision_id nullable.

    The v13 migration created it NOT NULL; a later change made the SQLModel field
    nullable (source-owned Attempts have no Revision until /start) but never
    changed the existing database constraint. This migration closes that gap.

    PostgreSQL: ``ALTER COLUMN ... DROP NOT NULL``.
    SQLite: ``ALTER COLUMN`` is unavailable, so rebuild the table from its own
    DDL without the constraint and copy every row without transformation.
    Idempotent on both.

    A database an earlier v19 left half-rebuilt has its rows in the renamed
    legacy table and an empty nullable table in its place; those rows are
    restored first, or this rung would see the nullable column and stamp past
    them.
    """
    _restore_orphaned_attempts_sqlite(conn)
    if "task_execution_attempts" not in _get_table_names(conn):
        return

    # Absent or already nullable? No-op.
    column = next(
        (
            c
            for c in inspect(conn).get_columns("task_execution_attempts")
            if c["name"] == "task_revision_id"
        ),
        None,
    )
    if column is None or column["nullable"]:
        return

    if _is_sqlite_conn(conn):
        _rebuild_attempts_table_sqlite(conn)
    else:
        # PostgreSQL: simple ALTER COLUMN
        conn.exec_driver_sql(
            "ALTER TABLE task_execution_attempts ALTER COLUMN task_revision_id DROP NOT NULL"
        )


def _rebuild_attempts_table_sqlite(conn: Connection) -> None:
    """Drop the revision's NOT NULL on SQLite, which has no ``ALTER COLUMN``.

    The table is rebuilt from its own DDL minus that constraint, not from the
    model: columns and defaults a later rung added stay as they are, and the
    indexes the ladder created (``uq_task_execution_attempt_run``, the claim
    indexes) are recreated from their saved SQL. Rows are copied unchanged.

    The rebuild runs in one transaction (``_sqlite_rebuild_transaction``),
    with the foreign-key and rename semantics that keep other tables'
    references to this table intact.
    """
    ddl = conn.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='task_execution_attempts'"
    ).scalar_one()
    nullable_ddl, replaced = re.subn(
        r'(?<![\w"])("?task_revision_id"?\s+\w+(?:\(\d+\))?)\s+NOT\s+NULL',
        r"\1",
        ddl,
        count=1,
    )
    if not replaced:
        raise RuntimeError("v19: task_revision_id NOT NULL not found in the attempts DDL")
    index_ddl = _sqlite_index_ddl(conn, "task_execution_attempts")

    with _sqlite_rebuild_transaction(conn, "v19"):
        conn.exec_driver_sql(
            f"ALTER TABLE task_execution_attempts RENAME TO {_ATTEMPTS_LEGACY_TABLE}"
        )
        conn.exec_driver_sql(nullable_ddl)
        # Same DDL, same column order.
        conn.exec_driver_sql(
            f"INSERT INTO task_execution_attempts SELECT * FROM {_ATTEMPTS_LEGACY_TABLE}"
        )
        # Takes the legacy table's indexes with it, freeing their names.
        conn.exec_driver_sql(f"DROP TABLE {_ATTEMPTS_LEGACY_TABLE}")
        for statement in index_ddl:
            conn.exec_driver_sql(statement)


_ATTEMPTS_LEGACY_TABLE = "_task_execution_attempts_v18_legacy"


def _sqlite_index_ddl(conn: Connection, table_name: str) -> list[str]:
    """The saved SQL of a table's explicit indexes and triggers, which a DROP
    TABLE takes with it."""
    return [
        row[0]
        for row in conn.exec_driver_sql(
            "SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger')"
            f" AND tbl_name='{table_name}' AND sql IS NOT NULL"
        )
    ]


@contextmanager
def _sqlite_rebuild_transaction(conn: Connection, rung: str) -> Iterator[None]:
    """One explicit transaction for a SQLite table rebuild.

    pysqlite opens a transaction only before DML, so without ``BEGIN`` each
    RENAME and CREATE TABLE commits on its own. A failure or kill at the copy
    then leaves the rows in a renamed table, and the next boot stamps past it.
    Here the whole rebuild commits or rolls back as one.

    Other tables' foreign keys must keep naming the rebuilt table. With
    enforcement on, a RENAME rewrites them to the renamed table, which is
    then dropped, and every later insert there fails with ``no such table``.
    ``legacy_alter_table`` with enforcement off leaves those references
    alone. The ``foreign_keys`` pragma is a no-op inside a transaction, so it
    is switched off before ``BEGIN`` (pysqlite has not opened one: the rung has
    only read so far) and back on after ``COMMIT``.
    """
    dbapi_connection = conn.connection.dbapi_connection
    if getattr(dbapi_connection, "in_transaction", False):
        raise RuntimeError(
            f"{rung} must rebuild with foreign keys off, but a transaction is already open"
        )
    enforced = bool(conn.exec_driver_sql("PRAGMA foreign_keys").scalar())
    conn.exec_driver_sql("PRAGMA foreign_keys=OFF")
    conn.exec_driver_sql("PRAGMA legacy_alter_table=ON")
    try:
        conn.exec_driver_sql("BEGIN")
        try:
            yield
        except BaseException:
            # SQLite rolls some failures back itself; a second ROLLBACK would
            # raise and hide the original error.
            if getattr(dbapi_connection, "in_transaction", False):
                conn.exec_driver_sql("ROLLBACK")
            raise
        conn.exec_driver_sql("COMMIT")
    finally:
        conn.exec_driver_sql("PRAGMA legacy_alter_table=OFF")
        if enforced:
            conn.exec_driver_sql("PRAGMA foreign_keys=ON")


def _ensure_attempt_ladder_indexes(conn: Connection) -> None:
    """The indexes v13 and v16 put on ``task_execution_attempts``."""
    table = "task_execution_attempts"
    for column in (
        "project",
        "batch_run_id",
        "task_run_id",
        "task_revision_id",
        "target_kind",
        "executor_pool_id",
        "executor_id",
        "status",
        "lease_expires_at",
        "queue_expires_at",
    ):
        _create_index_if_not_exists(conn, f"ix_task_execution_attempts_{column}", table, column)
    _create_unique_index_if_not_exists(conn, "uq_task_execution_attempt_run", table, "task_run_id")
    _create_index_if_not_exists(conn, "ix_task_attempt_claim", table, "status, executor_pool_id, queued_at")
    _create_index_if_not_exists(conn, "ix_task_attempt_lease", table, "status, lease_expires_at")
    _create_index_if_not_exists(conn, "ix_task_attempt_assignment_kind", table, "assignment_kind")
    _create_index_if_not_exists(conn, "ix_task_attempt_target_user_id", table, "target_user_id")
    _create_index_if_not_exists(
        conn,
        "ix_task_attempt_source_owned_claim",
        table,
        "status, assignment_kind, executor_pool_id, target_user_id, queued_at",
    )


# Optional references an Attempt restored from the legacy table may name
# after the row they named was deleted while it sat there.
_ATTEMPT_OPTIONAL_REFERENCES = (
    ("task_revision_id", "task_revisions"),
    ("target_user_id", "users"),
    ("executor_pool_id", "executor_pools"),
    ("executor_id", "executors"),
)


def _restore_orphaned_attempts_sqlite(conn: Connection) -> None:
    """Undo a v19 rebuild that died after its RENAME had committed.

    Before the rebuild ran in one transaction, a failed copy (on v13–v18 era
    databases: ``NOT NULL constraint failed: task_execution_attempts.
    assignment_kind``) left every Attempt in ``_task_execution_attempts_v18_legacy``
    beside an empty nullable ``task_execution_attempts``, and the RENAME had
    pointed ``agent_task_result_evidence.attempt_id`` at the legacy table.
    The next boot found the column nullable and stamped on to the latest
    version with no Attempts.

    The legacy rows are copied back by column name, every table whose
    foreign keys name the legacy table is rebuilt to name
    ``task_execution_attempts`` again, the legacy table is dropped, and the
    indexes the failed rebuild dropped are recreated. A no-op when nothing
    references the legacy table, and on Postgres, where that v19 failed at
    its ``PRAGMA`` before renaming anything.

    The app ran on without the legacy rows, and the copy runs with foreign
    keys off, so only rows that still fit are restored: an id already present
    keeps its current row; a Task Run that has been given a new Attempt keeps
    it (one Attempt per run); a row whose Task Run, Batch or project was
    deleted (retention found no Attempts to delete with them) is left out.
    A deleted revision, user, pool or executor is nulled on the restored row,
    and staging evidence of an Attempt left out is dropped. The repair ends
    with a foreign-key check of the attempts table and rolls back if anything
    still dangles.
    """
    if not _is_sqlite_conn(conn):
        return
    legacy = _ATTEMPTS_LEGACY_TABLE
    tables = _get_table_names(conn)
    referencing = [
        (row[0], row[1])
        for row in conn.exec_driver_sql(
            "SELECT name, sql FROM sqlite_master WHERE type='table'"
            f" AND name != '{legacy}' AND sql LIKE '%{legacy}%'"
        )
    ]
    if legacy not in tables and not referencing:
        return
    if "task_execution_attempts" not in tables:
        raise RuntimeError(
            f"{legacy} holds the Attempts but task_execution_attempts is missing"
        )

    current = [
        row[1]
        for row in conn.exec_driver_sql("PRAGMA table_info('task_execution_attempts')")
    ]
    referencing_indexes = {name: _sqlite_index_ddl(conn, name) for name, _ in referencing}
    counts = {"restored": 0, "kept": 0, "superseded": 0, "parentless": 0, "nulled": 0}
    dropped_evidence = 0
    with _sqlite_rebuild_transaction(conn, "attempt restore"):
        if legacy in tables:
            saved = {
                row[1] for row in conn.exec_driver_sql(f"PRAGMA table_info('{legacy}')")
            }
            present = "id IN (SELECT id FROM task_execution_attempts)"
            superseded = "task_run_id IN (SELECT task_run_id FROM task_execution_attempts)"
            parented = (
                "task_run_id IN (SELECT id FROM agent_task_runs)"
                " AND batch_run_id IN (SELECT id FROM agent_task_batch_runs)"
                " AND project IN (SELECT id FROM projects)"
            )
            for key, where in (
                ("kept", present),
                ("superseded", f"NOT {present} AND {superseded}"),
                ("parentless", f"NOT {present} AND NOT {superseded} AND NOT ({parented})"),
            ):
                counts[key] = conn.exec_driver_sql(
                    f"SELECT count(*) FROM {legacy} WHERE {where}"
                ).scalar_one()
            columns = ", ".join(f'"{column}"' for column in current if column in saved)
            counts["restored"] = conn.exec_driver_sql(
                f"INSERT INTO task_execution_attempts ({columns})"
                f" SELECT {columns} FROM {legacy}"
                f" WHERE NOT {present} AND NOT {superseded} AND {parented}"
            ).rowcount
            for column, parent in _ATTEMPT_OPTIONAL_REFERENCES:
                counts["nulled"] += conn.exec_driver_sql(
                    f'UPDATE task_execution_attempts SET "{column}" = NULL'
                    f' WHERE "{column}" IS NOT NULL'
                    f' AND "{column}" NOT IN (SELECT id FROM "{parent}")'
                    f" AND id IN (SELECT id FROM {legacy})"
                ).rowcount
        for name, ddl in referencing:
            # Rebuilt from its own DDL with the reference renamed back, so the
            # column order is unchanged and SELECT * copies straight across.
            scratch = f"_{name}_attempt_restore"
            conn.exec_driver_sql(f'ALTER TABLE "{name}" RENAME TO "{scratch}"')
            conn.exec_driver_sql(ddl.replace(legacy, "task_execution_attempts"))
            conn.exec_driver_sql(f'INSERT INTO "{name}" SELECT * FROM "{scratch}"')
            conn.exec_driver_sql(f'DROP TABLE "{scratch}"')
            for statement in referencing_indexes[name]:
                conn.exec_driver_sql(statement)
            # Rows naming an Attempt that was left out above.
            for row in conn.exec_driver_sql(f"PRAGMA foreign_key_check('{name}')").fetchall():
                if row[2] == "task_execution_attempts":
                    dropped_evidence += conn.exec_driver_sql(
                        f'DELETE FROM "{name}" WHERE rowid = {int(row[1])}'
                    ).rowcount
        if legacy in tables:
            conn.exec_driver_sql(f"DROP TABLE {legacy}")
        _ensure_attempt_ladder_indexes(conn)
        dangling = conn.exec_driver_sql(
            "PRAGMA foreign_key_check('task_execution_attempts')"
        ).fetchall()
        if dangling:
            raise RuntimeError(
                f"attempt restore left {len(dangling)} dangling foreign keys on"
                f" task_execution_attempts: {sorted({str(row[2]) for row in dangling})}"
            )

    import logging

    logging.getLogger(__name__).warning(
        "Restored %d Attempts from %s (%d kept the row already present, %d left out"
        " because their Task Run has a newer Attempt, %d left out because their Task"
        " Run, Batch or project is gone; %d dangling references nulled), repointed %d"
        " foreign-key tables and dropped %d of their rows naming a left-out Attempt",
        counts["restored"],
        legacy,
        counts["kept"],
        counts["superseded"],
        counts["parentless"],
        counts["nulled"],
        len(referencing),
        dropped_evidence,
    )


def _free_legacy_attempt_index_names() -> None:
    """Let ``create_all`` recreate the attempts table a killed v19 left missing.

    A v19 killed between its RENAME and its CREATE TABLE left the Attempts in
    the legacy table with every attempt index still on it under its own name,
    so ``create_all`` failed on "index … already exists" before the ladder
    could repair anything. The repair drops the legacy table and recreates the
    indexes on ``task_execution_attempts``, so the legacy copies can go first.
    """
    if not is_sqlite():
        return
    with engine.begin() as conn:
        tables = _get_table_names(conn)
        if _ATTEMPTS_LEGACY_TABLE not in tables or "task_execution_attempts" in tables:
            return
        for (name,) in conn.exec_driver_sql(
            "SELECT name FROM sqlite_master WHERE type='index'"
            f" AND tbl_name='{_ATTEMPTS_LEGACY_TABLE}' AND sql IS NOT NULL"
        ).fetchall():
            conn.exec_driver_sql(f'DROP INDEX "{name}"')


def _migrate_to_v56() -> None:
    """Version 56: repair databases an earlier v19 left half-rebuilt, and add
    the ``automations.trigger_kind`` index v51 left out (the model indexes
    it, so fresh installs have it; climbed databases did not).

    Originally numbered 52; renumbered because the serving-provider line
    took 52–55 first. Both flavours of a v52-stamped database converge
    here: the repair re-processes idempotently."""
    with engine.begin() as conn:
        _restore_orphaned_attempts_sqlite(conn)
        _create_index_if_not_exists(
            conn, "ix_automations_trigger_kind", "automations", "trigger_kind"
        )


def _migrate_to_v19() -> None:
    """Version 19: make Attempt task_revision_id nullable (issues #83/#84)."""
    with engine.begin() as conn:
        _make_attempt_task_revision_nullable(conn)


def _migrate_task_definition_revisions(conn: Connection) -> None:
    """Task Definition Revisions table + nullable FK pointers."""
    ts = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    conn.exec_driver_sql(
        f"""
        CREATE TABLE IF NOT EXISTS task_definition_revisions (
            id VARCHAR PRIMARY KEY,
            project VARCHAR NOT NULL,
            task_id VARCHAR NOT NULL,
            schema_version INTEGER NOT NULL DEFAULT 1,
            content_sha256 VARCHAR NOT NULL,
            source_files_json JSON,
            source_size_bytes INTEGER NOT NULL,
            created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    _create_index_if_not_exists(conn, "ix_task_def_rev_project", "task_definition_revisions", "project")
    _create_index_if_not_exists(conn, "ix_task_def_rev_task_id", "task_definition_revisions", "task_id")
    _create_index_if_not_exists(conn, "ix_task_def_rev_digest", "task_definition_revisions", "content_sha256")
    _create_unique_index_if_not_exists(
        conn, "uq_task_definition_revision_identity",
        "task_definition_revisions", "project, task_id, content_sha256",
    )

    # Nullable FK pointers on existing tables
    _add_column_if_missing(conn, "agent_task_runs", "task_definition_revision_id", "VARCHAR")
    _create_index_if_not_exists(conn, "ix_agent_task_runs_task_def_rev", "agent_task_runs", "task_definition_revision_id")
    _add_column_if_missing(conn, "project_task_inventory", "task_definition_revision_id", "VARCHAR")
    _create_index_if_not_exists(conn, "ix_project_task_inv_task_def_rev", "project_task_inventory", "task_definition_revision_id")
    _add_column_if_missing(conn, "project_task_sources", "catalog_schema_version", "INTEGER NOT NULL DEFAULT 1")


def _migrate_to_v21() -> None:
    """Version 21: store immutable task definition revisions."""
    with engine.begin() as conn:
        _migrate_task_definition_revisions(conn)


def _migrate_to_v20() -> None:
    """Version 20: move check evidence off the hot run row."""
    with engine.begin() as conn:
        _migrate_check_report_schema(conn)


def _migrate_to_v22() -> None:
    """Version 22: drop the dead ``has_user_simulator`` inventory column.

    The user-simulator feature was never built (``turn()`` replaced it), so the
    flag was always ``False``. Drops the column from ``project_task_inventory``;
    guarded so re-running on an already-clean schema is a no-op.
    """
    with engine.begin() as conn:
        _drop_column_if_exists(conn, "project_task_inventory", "has_user_simulator")


def _migrate_to_v23() -> None:
    """Version 23 (issue #94): add ``unpriced_call_count`` to task runs.

    Existing rows backfill to 0 (the honest value for a run whose calls were all
    priced). The column lets the CLI/dashboard mark a total as partial instead
    of silently under-reporting spend when a model has no pricing pattern.
    """
    with engine.begin() as conn:
        _add_column_if_missing(
            conn, "agent_task_runs", "unpriced_call_count", "INTEGER NOT NULL DEFAULT 0"
        )


def _migrate_to_v24() -> None:
    """Version 24: ``task_view_comparison`` snapshot table + ``task_view`` saved views.

    Stores immutable selection-scoped comparisons and per-user saved evidence
    views. New tables are created by ``SQLModel.metadata.create_all`` on fresh
    DBs, so this only brings existing DBs up. Idempotent.
    """
    ts = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    with engine.begin() as conn:
        conn.exec_driver_sql(
            f"""
            CREATE TABLE IF NOT EXISTS task_view_comparison (
                id VARCHAR PRIMARY KEY,
                project_id VARCHAR NOT NULL REFERENCES projects(id),
                view_a_config JSON NOT NULL,
                view_b_config JSON NOT NULL,
                task_ids JSON NOT NULL,
                resolved JSON NOT NULL,
                coverage JSON NOT NULL,
                created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
                created_by VARCHAR REFERENCES users(id)
            )
            """
        )
        _create_index_if_not_exists(conn, "ix_task_view_comparison_project_id", "task_view_comparison", "project_id")
        conn.exec_driver_sql(
            f"""
            CREATE TABLE IF NOT EXISTS task_view (
                id VARCHAR PRIMARY KEY,
                project_id VARCHAR NOT NULL REFERENCES projects(id),
                user_id VARCHAR NOT NULL REFERENCES users(id),
                label VARCHAR NOT NULL,
                model VARCHAR,
                effort VARCHAR,
                since VARCHAR,
                created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """
        )
        _create_index_if_not_exists(conn, "ix_task_view_project_user", "task_view", "project_id, user_id")


def _migrate_archived_model_schema(conn: Connection) -> None:
    """The v25 archived-model migration, runnable against any connection.

    Creates ``archived_model`` — one row per model a project has retired from
    its filter dropdowns. Presence is the state, so there is no flag column to
    backfill and nothing to migrate from. Idempotent.
    """
    ts = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    conn.exec_driver_sql(
        f"""
        CREATE TABLE IF NOT EXISTS archived_model (
            id VARCHAR PRIMARY KEY,
            project_id VARCHAR NOT NULL REFERENCES projects(id),
            model VARCHAR NOT NULL,
            archived_by_user_id VARCHAR REFERENCES users(id),
            created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT uq_archived_model_project_model UNIQUE (project_id, model)
        )
        """
    )
    _create_index_if_not_exists(
        conn, "ix_archived_model_project_id", "archived_model", "project_id"
    )


def _migrate_to_v27() -> None:
    """Version 27: ``archived_model`` — user-retired models in the filter palette.

    New tables are created by ``SQLModel.metadata.create_all`` on fresh DBs, so
    this only brings existing DBs up. Idempotent.
    """
    with engine.begin() as conn:
        _migrate_archived_model_schema(conn)


def _migrate_check_report_schema(conn: Connection) -> None:
    """The v20 check-report migration, runnable against any connection.

    Adds the scalar verdict columns (``total_checks`` / ``passed_checks`` /
    ``failed_checks``) to ``agent_task_runs`` and the
    ``agent_task_check_reports`` table, then backfills both from legacy
    ``checks_json`` in the SAME transaction: counts onto the run row, the
    evidence into a 1:1 report row, and the legacy column nulled — so the hot
    list/stats path is safe immediately and the data lives in exactly one
    place.

    New DBs already have the columns + table (``SQLModel.metadata.create_all``
    runs before migrations), so the DDL is a guarded no-op there and the
    backfill loop processes zero rows. Idempotent via the
    ``_add_column_if_missing`` / table-existence guards.
    """
    import json
    from datetime import datetime, timezone

    _add_column_if_missing(
        conn, "agent_task_runs", "total_checks", "INTEGER NOT NULL DEFAULT 0"
    )
    _add_column_if_missing(
        conn, "agent_task_runs", "passed_checks", "INTEGER NOT NULL DEFAULT 0"
    )
    _add_column_if_missing(
        conn, "agent_task_runs", "failed_checks", "INTEGER NOT NULL DEFAULT 0"
    )

    if "agent_task_check_reports" not in _get_table_names(conn):
        id_type = "TEXT" if is_sqlite() else "VARCHAR"
        timestamp_type = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
        conn.exec_driver_sql(
            f"""
            CREATE TABLE agent_task_check_reports (
                run_id {id_type} PRIMARY KEY
                    REFERENCES agent_task_runs(id) ON DELETE CASCADE,
                value_json JSON,
                created_at {timestamp_type} NOT NULL
            )
            """
        )

    # Backfill: read legacy checks_json, compute counts, copy evidence into the
    # report row, then null the legacy column — all atomically within the
    # caller's transaction. ``raw`` is already in hand per row, so nulling
    # checks_json during the loop cannot affect the remaining rows.
    # Post-v28 fresh databases never create the legacy column — skip the
    # backfill loop entirely when it is absent.
    if "checks_json" in _get_column_names(conn, "agent_task_runs"):
        rows = conn.exec_driver_sql(
            "SELECT id, checks_json FROM agent_task_runs "
            "WHERE checks_json IS NOT NULL"
        ).fetchall()
    else:
        rows = []
    now = datetime.now(timezone.utc)
    for run_id, raw in rows:
        try:
            checks = json.loads(raw) if isinstance(raw, str) else raw
        except (ValueError, TypeError):
            checks = None
        if not isinstance(checks, list):
            continue
        total = len(checks)
        passed = sum(
            1 for c in checks if isinstance(c, dict) and c.get("pass") is True
        )
        # Insert evidence via the JSON bind type so the value round-trips on
        # read, then null the legacy column.
        conn.execute(
            text(
                "INSERT INTO agent_task_check_reports "
                "(run_id, value_json, created_at) VALUES (:id, :v, :now)"
            ).bindparams(bindparam("v", type_=JSON)),
            {"id": run_id, "v": checks, "now": now},
        )
        conn.execute(
            text(
                "UPDATE agent_task_runs "
                "SET total_checks = :t, passed_checks = :p, "
                "failed_checks = :f, checks_json = NULL WHERE id = :id"
            ),
            {"t": total, "p": passed, "f": total - passed, "id": run_id},
        )


def _migrate_schedule_pool_schema(conn: Connection) -> None:
    """The v14 schedule-pool migration, runnable against any connection."""
    _add_column_if_missing(conn, "agent_task_schedules", "executor_pool_id", "VARCHAR")
    _add_column_if_missing(conn, "agent_task_schedules", "queue_ttl_seconds", "INTEGER NOT NULL DEFAULT 86400")
    _add_column_if_missing(conn, "agent_task_schedules", "disabled_reason", "VARCHAR")
    _create_index_if_not_exists(conn, "ix_agent_task_schedules_executor_pool_id", "agent_task_schedules", "executor_pool_id")


def _migrate_run_configuration_schema(conn: Connection) -> None:
    """The v15 Run Configuration migration, runnable against any connection.

    Adds the nullable ``configured_model`` / ``configured_effort`` columns to
    ``agent_task_runs`` and the composite
    ``(configured_model, configured_effort, batch_run_id)`` index used by the
    model/effort filtering and comparison dimensions.

    No backfill (legacy rows stay NULL = "unknown"), no Batch Run columns,
    and no JSON metadata column — these are typed, indexed product dimensions.
    Idempotent via the ``_add_column_if_missing`` /
    ``_create_index_if_not_exists`` guards.
    """
    if "agent_task_runs" not in _get_table_names(conn):
        return  # nothing to migrate (baseline create handles it)

    _add_column_if_missing(conn, "agent_task_runs", "configured_model", "VARCHAR")
    _add_column_if_missing(conn, "agent_task_runs", "configured_effort", "VARCHAR")
    _create_index_if_not_exists(
        conn,
        "ix_agent_task_runs_configuration",
        "agent_task_runs",
        "configured_model, configured_effort, batch_run_id",
    )


def _migrate_execution_schema(conn: Connection) -> None:
    """The v13 execution control-plane migration, runnable against any connection.

    Creates the four new tables with indexes/constraints and adds the column
    extensions to existing tables. No backfill, no external I/O, idempotent.
    Historical Runs receive no synthetic Attempts.
    """
    ts = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"

    # ── executor_pools ────────────────────────────────────────────────────
    conn.exec_driver_sql(
        f"""
        CREATE TABLE IF NOT EXISTS executor_pools (
            id VARCHAR PRIMARY KEY,
            project VARCHAR NOT NULL,
            name VARCHAR NOT NULL,
            slug VARCHAR NOT NULL,
            kind VARCHAR NOT NULL,
            enabled BOOLEAN NOT NULL DEFAULT TRUE,
            archived_at {ts},
            queue_ttl_seconds INTEGER NOT NULL DEFAULT 86400,
            required_driver_kind VARCHAR NOT NULL DEFAULT 'subprocess',
            created_by_user_id VARCHAR,
            created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    _add_column_if_missing(conn, "executor_pools", "id", "VARCHAR PRIMARY KEY")
    for col, decl in (
        ("project", "VARCHAR NOT NULL DEFAULT ''"),
        ("name", "VARCHAR NOT NULL DEFAULT ''"),
        ("slug", "VARCHAR NOT NULL DEFAULT ''"),
        ("kind", "VARCHAR NOT NULL DEFAULT 'bundled'"),
        ("enabled", "BOOLEAN NOT NULL DEFAULT TRUE"),
        ("archived_at", ts),
        ("queue_ttl_seconds", "INTEGER NOT NULL DEFAULT 86400"),
        ("required_driver_kind", "VARCHAR NOT NULL DEFAULT 'subprocess'"),
        ("created_by_user_id", "VARCHAR"),
        ("created_at", f"{ts} NOT NULL DEFAULT CURRENT_TIMESTAMP"),
        ("updated_at", f"{ts} NOT NULL DEFAULT CURRENT_TIMESTAMP"),
    ):
        _add_column_if_missing(conn, "executor_pools", col, decl)
    _create_index_if_not_exists(conn, "ix_executor_pools_project", "executor_pools", "project")
    _create_index_if_not_exists(conn, "ix_executor_pools_kind", "executor_pools", "kind")
    _create_index_if_not_exists(conn, "ix_executor_pools_enabled", "executor_pools", "enabled")
    _create_unique_index_if_not_exists(
        conn, "uq_executor_pool_project_slug", "executor_pools", "project, slug"
    )

    # ── executors ─────────────────────────────────────────────────────────
    conn.exec_driver_sql(
        f"""
        CREATE TABLE IF NOT EXISTS executors (
            id VARCHAR PRIMARY KEY,
            scope_kind VARCHAR NOT NULL,
            project VARCHAR,
            executor_pool_id VARCHAR,
            name VARCHAR NOT NULL,
            enabled BOOLEAN NOT NULL DEFAULT TRUE,
            credential_prefix VARCHAR NOT NULL,
            credential_hash VARCHAR NOT NULL,
            protocol_version INTEGER NOT NULL,
            executor_version VARCHAR NOT NULL,
            driver_kinds_json JSON,
            capabilities_json JSON,
            max_concurrency INTEGER NOT NULL DEFAULT 1,
            last_seen_at {ts},
            enrolled_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            revoked_at {ts},
            created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    _create_index_if_not_exists(conn, "ix_executors_project", "executors", "project")
    _create_index_if_not_exists(conn, "ix_executors_executor_pool_id", "executors", "executor_pool_id")
    _create_index_if_not_exists(conn, "ix_executors_enabled", "executors", "enabled")
    _create_index_if_not_exists(conn, "ix_executors_credential_hash", "executors", "credential_hash")
    _create_unique_index_if_not_exists(conn, "uq_executors_credential_hash", "executors", "credential_hash")

    # ── executor_enrollment_tokens ───────────────────────────────────────
    conn.exec_driver_sql(
        f"""
        CREATE TABLE IF NOT EXISTS executor_enrollment_tokens (
            id VARCHAR PRIMARY KEY,
            project VARCHAR,
            executor_pool_id VARCHAR,
            scope_kind VARCHAR NOT NULL,
            token_prefix VARCHAR NOT NULL,
            token_hash VARCHAR NOT NULL,
            expires_at {ts} NOT NULL,
            used_at {ts},
            revoked_at {ts},
            created_by_user_id VARCHAR,
            created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    _create_index_if_not_exists(conn, "ix_executor_enrollment_tokens_project", "executor_enrollment_tokens", "project")
    _create_index_if_not_exists(conn, "ix_executor_enrollment_tokens_executor_pool_id", "executor_enrollment_tokens", "executor_pool_id")
    _create_index_if_not_exists(conn, "ix_executor_enrollment_tokens_token_hash", "executor_enrollment_tokens", "token_hash")
    _create_unique_index_if_not_exists(conn, "uq_executor_enrollment_tokens_token_hash", "executor_enrollment_tokens", "token_hash")

    # ── task_execution_attempts ──────────────────────────────────────────
    conn.exec_driver_sql(
        f"""
        CREATE TABLE IF NOT EXISTS task_execution_attempts (
            id VARCHAR PRIMARY KEY,
            project VARCHAR NOT NULL,
            batch_run_id VARCHAR NOT NULL,
            task_run_id VARCHAR NOT NULL,
            task_revision_id VARCHAR NOT NULL,
            sequence_index INTEGER NOT NULL DEFAULT 0,
            target_kind VARCHAR NOT NULL,
            executor_pool_id VARCHAR,
            executor_id VARCHAR,
            status VARCHAR NOT NULL DEFAULT 'queued',
            phase VARCHAR,
            lease_generation INTEGER NOT NULL DEFAULT 0,
            lease_expires_at {ts},
            queue_expires_at {ts} NOT NULL,
            queued_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            claimed_at {ts},
            started_at {ts},
            heartbeat_at {ts},
            completed_at {ts},
            cancel_requested_at {ts},
            driver_kind VARCHAR,
            executor_snapshot_json JSON,
            completion_id VARCHAR,
            completion_sha256 VARCHAR,
            exit_code INTEGER,
            failure_kind VARCHAR,
            error_message VARCHAR,
            stdout_tail TEXT,
            stderr_tail TEXT,
            created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_project", "task_execution_attempts", "project")
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_batch_run_id", "task_execution_attempts", "batch_run_id")
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_task_run_id", "task_execution_attempts", "task_run_id")
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_task_revision_id", "task_execution_attempts", "task_revision_id")
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_target_kind", "task_execution_attempts", "target_kind")
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_executor_pool_id", "task_execution_attempts", "executor_pool_id")
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_executor_id", "task_execution_attempts", "executor_id")
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_status", "task_execution_attempts", "status")
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_lease_expires_at", "task_execution_attempts", "lease_expires_at")
    _create_index_if_not_exists(conn, "ix_task_execution_attempts_queue_expires_at", "task_execution_attempts", "queue_expires_at")
    _create_unique_index_if_not_exists(conn, "uq_task_execution_attempt_run", "task_execution_attempts", "task_run_id")
    _create_index_if_not_exists(conn, "ix_task_attempt_claim", "task_execution_attempts", "status, executor_pool_id, queued_at")
    _create_index_if_not_exists(conn, "ix_task_attempt_lease", "task_execution_attempts", "status, lease_expires_at")

    # ── column additions to existing tables ──────────────────────────────
    _add_column_if_missing(conn, "agent_task_batch_runs", "execution_target_json", "JSON")
    _add_column_if_missing(conn, "agent_task_batch_runs", "cancelled_tasks", "INTEGER NOT NULL DEFAULT 0")
    _add_column_if_missing(conn, "agent_task_runs", "sequence_index", "INTEGER NOT NULL DEFAULT 0")
    _add_column_if_missing(conn, "projects", "default_executor_pool_id", "VARCHAR")


def _migrate_task_revision_schema(conn: Connection) -> None:
    """The v12 Task Revisions migration, runnable against any connection.

    Creates ``task_revisions`` with its indexes and the unique
    ``batch_run_id`` constraint (one Revision per Batch). Performs no body
    backfill and no external I/O. Uses ``CREATE TABLE IF NOT EXISTS`` for
    upgrade safety, then adds any missing columns idempotently so a partially
    migrated database is brought up to the full shape.

    Historical Batches simply have no Revision row; nothing is rewritten.
    """
    timestamp_type = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    conn.exec_driver_sql(
        f"""
        CREATE TABLE IF NOT EXISTS task_revisions (
            id VARCHAR PRIMARY KEY,
            project VARCHAR NOT NULL,
            batch_run_id VARCHAR NOT NULL,
            materialization VARCHAR NOT NULL,
            source_type VARCHAR NOT NULL,
            source_ref VARCHAR,
            commit_sha VARCHAR,
            dirty BOOLEAN NOT NULL DEFAULT FALSE,
            content_sha256 VARCHAR NOT NULL,
            file_count INTEGER NOT NULL,
            uncompressed_size_bytes INTEGER NOT NULL,
            manifest_summary_json JSON NOT NULL,
            bundle_storage_backend VARCHAR,
            bundle_storage_key VARCHAR,
            bundle_sha256 VARCHAR,
            bundle_size_bytes INTEGER,
            created_at {timestamp_type} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )

    # Idempotently bring a partially-created table up to the full shape.
    _add_column_if_missing(conn, "task_revisions", "id", "VARCHAR PRIMARY KEY")
    _add_column_if_missing(conn, "task_revisions", "project", "VARCHAR NOT NULL DEFAULT ''")
    _add_column_if_missing(conn, "task_revisions", "batch_run_id", "VARCHAR NOT NULL DEFAULT ''")
    _add_column_if_missing(conn, "task_revisions", "materialization", "VARCHAR NOT NULL DEFAULT 'attested'")
    _add_column_if_missing(conn, "task_revisions", "source_type", "VARCHAR NOT NULL DEFAULT ''")
    _add_column_if_missing(conn, "task_revisions", "source_ref", "VARCHAR")
    _add_column_if_missing(conn, "task_revisions", "commit_sha", "VARCHAR")
    _add_column_if_missing(conn, "task_revisions", "dirty", "BOOLEAN NOT NULL DEFAULT FALSE")
    _add_column_if_missing(conn, "task_revisions", "content_sha256", "VARCHAR NOT NULL DEFAULT ''")
    _add_column_if_missing(conn, "task_revisions", "file_count", "INTEGER NOT NULL DEFAULT 0")
    _add_column_if_missing(conn, "task_revisions", "uncompressed_size_bytes", "INTEGER NOT NULL DEFAULT 0")
    _add_column_if_missing(conn, "task_revisions", "manifest_summary_json", "JSON")
    _add_column_if_missing(conn, "task_revisions", "bundle_storage_backend", "VARCHAR")
    _add_column_if_missing(conn, "task_revisions", "bundle_storage_key", "VARCHAR")
    _add_column_if_missing(conn, "task_revisions", "bundle_sha256", "VARCHAR")
    _add_column_if_missing(conn, "task_revisions", "bundle_size_bytes", "INTEGER")
    _add_column_if_missing(conn, "task_revisions", "created_at", f"{timestamp_type} NOT NULL DEFAULT CURRENT_TIMESTAMP")

    _create_index_if_not_exists(conn, "ix_task_revisions_project", "task_revisions", "project")
    _create_index_if_not_exists(conn, "ix_task_revisions_content_sha256", "task_revisions", "content_sha256")
    _create_unique_index_if_not_exists(conn, "uq_task_revisions_batch_run_id", "task_revisions", "batch_run_id")


def _migrate_deliverable_schema(conn: Connection) -> None:
    """The v11 deliverables migration, runnable against any connection.

    Creates ``agent_task_deliverables`` with its indexes and the
    ``(project, task_run_id, name)`` unique constraint. Performs no body
    backfill and no external I/O. Uses ``CREATE TABLE IF NOT EXISTS`` for
    upgrade safety, then adds any missing columns idempotently so a partially
    migrated database is brought up to the full shape.

    Legacy ``transcript_json`` / ``deliverables_json`` columns on
    ``agent_task_runs`` are intentionally left untouched.
    """
    if is_sqlite():
        conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS agent_task_deliverables (
                id VARCHAR PRIMARY KEY,
                project VARCHAR NOT NULL,
                task_run_id VARCHAR NOT NULL,
                name VARCHAR NOT NULL,
                kind VARCHAR NOT NULL,
                status VARCHAR NOT NULL,
                storage_backend VARCHAR,
                storage_key VARCHAR,
                inline_value_json JSON,
                display_filename VARCHAR,
                media_type VARCHAR NOT NULL,
                content_encoding VARCHAR NOT NULL DEFAULT 'identity',
                size_bytes INTEGER NOT NULL,
                stored_size_bytes INTEGER,
                sha256 VARCHAR NOT NULL,
                error_message VARCHAR,
                created_at DATETIME NOT NULL,
                ready_at DATETIME
            )
            """
        )
    else:
        conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS agent_task_deliverables (
                id VARCHAR PRIMARY KEY,
                project VARCHAR NOT NULL,
                task_run_id VARCHAR NOT NULL,
                name VARCHAR NOT NULL,
                kind VARCHAR NOT NULL,
                status VARCHAR NOT NULL,
                storage_backend VARCHAR,
                storage_key VARCHAR,
                inline_value_json JSON,
                display_filename VARCHAR,
                media_type VARCHAR NOT NULL,
                content_encoding VARCHAR NOT NULL DEFAULT 'identity',
                size_bytes INTEGER NOT NULL,
                stored_size_bytes INTEGER,
                sha256 VARCHAR NOT NULL,
                error_message VARCHAR,
                created_at TIMESTAMPTZ NOT NULL,
                ready_at TIMESTAMPTZ
            )
            """
        )

    # Idempotently bring a partially-created table up to the full shape.
    # In production ``create_all`` creates the full table first and this is a
    # no-op; these ``ADD COLUMN`` guards cover the edge case of a partially
    # migrated table and keep the migration safe to re-run.
    _add_column_if_missing(conn, "agent_task_deliverables", "project", "VARCHAR NOT NULL DEFAULT ''")
    _add_column_if_missing(conn, "agent_task_deliverables", "task_run_id", "VARCHAR NOT NULL DEFAULT ''")
    _add_column_if_missing(conn, "agent_task_deliverables", "name", "VARCHAR NOT NULL DEFAULT ''")
    _add_column_if_missing(conn, "agent_task_deliverables", "kind", "VARCHAR NOT NULL DEFAULT 'json'")
    _add_column_if_missing(conn, "agent_task_deliverables", "status", "VARCHAR NOT NULL DEFAULT 'pending'")
    _add_column_if_missing(conn, "agent_task_deliverables", "storage_backend", "VARCHAR")
    _add_column_if_missing(conn, "agent_task_deliverables", "storage_key", "VARCHAR")
    _add_column_if_missing(conn, "agent_task_deliverables", "inline_value_json", "JSON")
    _add_column_if_missing(conn, "agent_task_deliverables", "display_filename", "VARCHAR")
    _add_column_if_missing(conn, "agent_task_deliverables", "media_type", "VARCHAR NOT NULL DEFAULT 'application/octet-stream'")
    _add_column_if_missing(conn, "agent_task_deliverables", "content_encoding", "VARCHAR NOT NULL DEFAULT 'identity'")
    _add_column_if_missing(conn, "agent_task_deliverables", "size_bytes", "INTEGER NOT NULL DEFAULT 0")
    _add_column_if_missing(conn, "agent_task_deliverables", "stored_size_bytes", "INTEGER")
    _add_column_if_missing(conn, "agent_task_deliverables", "sha256", "VARCHAR NOT NULL DEFAULT ''")
    _add_column_if_missing(conn, "agent_task_deliverables", "error_message", "VARCHAR")
    # The model's naive ``datetime``: TIMESTAMP on Postgres, which has no DATETIME.
    naive_ts = "DATETIME" if _is_sqlite_conn(conn) else "TIMESTAMP"
    _add_column_if_missing(conn, "agent_task_deliverables", "created_at", f"{naive_ts} NOT NULL DEFAULT CURRENT_TIMESTAMP")
    _add_column_if_missing(conn, "agent_task_deliverables", "ready_at", naive_ts)

    _create_index_if_not_exists(
        conn, "ix_agent_task_deliverables_project", "agent_task_deliverables", "project"
    )
    _create_index_if_not_exists(
        conn, "ix_agent_task_deliverables_task_run_id", "agent_task_deliverables", "task_run_id"
    )
    _create_unique_index_if_not_exists(
        conn,
        "uq_agent_task_deliverable_name",
        "agent_task_deliverables",
        "project, task_run_id, name",
    )


def _migrate_cost_schema(conn: Connection) -> None:
    """The v10 cost migration, runnable against any connection.

    1. The new 3-table pricing shape (models, pricing_tiers, prices) is created
       by ``SQLModel.metadata.create_all`` (these tables are new, so create_all
       is enough; no ALTER needed here).
    2. Add the new ``logged_calls`` cost columns (cost_breakdown, raw_usage,
       matched_tier_id, matched_tier_name, cost_provenance).
    3. Transform existing ``cost`` and ``provided_cost``: float-USD ->
       INTEGER micro-USD via ``ROUND(v * 1000000)`` (idempotent guard: only when
       the value is < 1e6, i.e. still in USD scale).
    4. Drop ``calculated_cost`` (replaced by the provenance flag).
    5. Drop the old ``model_definitions`` table (the JSON loader seeds fresh).

    ``internal_model_id`` already exists as TEXT; historical client-supplied
    free-form strings don't map to the new models.id, so existing values are
    nulled (new calls get the real id at compute time).
    """
    if "logged_calls" not in _get_table_names(conn):
        return  # nothing to migrate (baseline create handles it)

    cols = _get_column_names(conn, "logged_calls")

    # New cost-storage columns.
    # JSON on Postgres, as ``create_all`` emits: psycopg2 decodes only json
    # columns, so a TEXT column would hand v47's rollups a string.
    json_type = "TEXT" if _is_sqlite_conn(conn) else "JSON"
    _add_column_if_missing(conn, "logged_calls", "cost_breakdown", json_type)
    _add_column_if_missing(conn, "logged_calls", "raw_usage", json_type)
    _add_column_if_missing(conn, "logged_calls", "matched_tier_id", "INTEGER")
    _add_column_if_missing(conn, "logged_calls", "matched_tier_name", "TEXT")
    _add_column_if_missing(conn, "logged_calls", "cost_provenance", "TEXT")

    # float-USD -> micro-USD int via ROUND(v * 1000000). Idempotency is
    # guaranteed by the schema-version stamp (v10 runs once per DB), NOT by
    # value inspection: a USD value and a micro-USD value are not reliably
    # distinguishable by magnitude, so there is no safe re-run guard here.
    # SQLite ROUND() returns a float; the value is a whole number, so int() in
    # the model layer reads it back cleanly.
    #
    # On Postgres a database from before the integer model still has the
    # legacy column types (``double precision`` costs, ``varchar`` model id).
    # SQLite's loose typing hides that; Postgres then rejects
    # ``internal_model_id = 5``. There the rewrite is a type change, so the
    # values are converted exactly once.
    #
    # A Postgres INTEGER holds micro-USD below $2147.483647; a larger cost
    # would abort the rung (``integer out of range``) on every boot, so it is
    # nulled and counted instead. SQLite's integers are 64-bit.
    legacy_types = _postgres_non_integer_columns(
        conn, "logged_calls", ("cost", "provided_cost", "internal_model_id")
    )
    postgres = not _is_sqlite_conn(conn)
    for column in ("cost", "provided_cost"):
        micro_usd = f"ROUND({column} * 1000000)"
        if postgres:
            oversized = conn.exec_driver_sql(
                f"SELECT count(*) FROM logged_calls WHERE abs({column}) >= 2147.483647"
            ).scalar()
            if oversized:
                import logging

                logging.getLogger(__name__).warning(
                    "v10: nulled %d logged_calls.%s values too large for micro-USD INTEGER",
                    oversized,
                    column,
                )
            micro_usd = f"CASE WHEN abs({column}) < 2147.483647 THEN {micro_usd} END"
        if column in legacy_types:
            conn.exec_driver_sql(
                f"ALTER TABLE logged_calls ALTER COLUMN {column} TYPE INTEGER "
                f"USING ({micro_usd})::integer"
            )
        else:
            conn.exec_driver_sql(
                f"UPDATE logged_calls SET {column} = {micro_usd} "
                f"WHERE {column} IS NOT NULL"
            )

    # Null legacy internal_model_id values (free-form strings, not FKs).
    if "internal_model_id" in legacy_types:
        conn.exec_driver_sql(
            "ALTER TABLE logged_calls ALTER COLUMN internal_model_id TYPE INTEGER USING NULL"
        )
    else:
        conn.exec_driver_sql(
            "UPDATE logged_calls SET internal_model_id = NULL WHERE internal_model_id IS NOT NULL"
        )

    # Drop calculated_cost (replaced by cost_provenance).
    if "calculated_cost" in cols:
        _drop_column_if_exists(conn, "logged_calls", "calculated_cost")

    # Drop the old flat model_definitions table (JSON loader seeds fresh).
    if "model_definitions" in _get_table_names(conn):
        conn.exec_driver_sql("DROP TABLE IF EXISTS model_definitions")


def _add_metric_project_column(conn: Connection, table_name: str, id_column: str) -> None:
    """Add and backfill ``project`` on a metric table from its projection row.

    ``project`` is a new column, so an ``ALTER TABLE ADD COLUMN`` + ``UPDATE``
    backfill works on both engines. The reference projection table owns the same
    OTel id under the column name ``id`` (it is not a foreign key).

    Pre-v9 data had no uniqueness constraint, so duplicate ``(id, metric_name,
    metric_type)`` rows may exist (and cross-project trace-id collisions resolve
    ambiguously to ``default``). We collapse duplicates to the latest row per
    scope before creating the unique index, keeping the most recent value.
    """
    reference_table = "runs" if table_name == "run_metrics" else "logged_calls"
    if is_sqlite():
        conn.exec_driver_sql(
            f'ALTER TABLE "{table_name}" ADD COLUMN project VARCHAR NOT NULL DEFAULT \'default\''
        )
    else:
        conn.exec_driver_sql(
            f'ALTER TABLE "{table_name}" ADD COLUMN project VARCHAR NOT NULL DEFAULT \'default\''
        )
    conn.exec_driver_sql(
        f"""
        UPDATE "{table_name}"
        SET project = COALESCE(
            (SELECT ref.project
             FROM "{reference_table}" AS ref
             WHERE ref."id" = "{table_name}"."{id_column}"),
            'default'
        )
        """
    )
    conn.exec_driver_sql(
        f"""
        DELETE FROM "{table_name}"
        WHERE id NOT IN (
            SELECT MAX(id)
            FROM "{table_name}"
            GROUP BY project, "{id_column}", metric_name, metric_type
        )
        """
    )
    index_name = (
        "uq_run_metrics_scope" if table_name == "run_metrics" else "uq_call_metrics_scope"
    )
    _create_unique_index_if_not_exists(
        conn,
        index_name,
        table_name,
        f"project, {id_column}, metric_name, metric_type",
    )


def _migrate_to_v25() -> None:
    """Version 25: ``hosted_access_invitations`` admission table.

    Installation-level admission invitations. Fresh DBs already have the
    table via ``SQLModel.metadata.create_all``; this brings existing
    SQLite and PostgreSQL databases up, including the partial unique
    index that keeps one active row per normalized email.
    """
    ts = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    with engine.begin() as conn:
        conn.exec_driver_sql(
            f"""
            CREATE TABLE IF NOT EXISTS hosted_access_invitations (
                id VARCHAR PRIMARY KEY,
                email VARCHAR NOT NULL,
                token_hash VARCHAR NOT NULL UNIQUE,
                invited_by_user_id VARCHAR NOT NULL REFERENCES users(id),
                delivery_method VARCHAR NOT NULL DEFAULT 'email',
                expires_at {ts} NOT NULL,
                accepted_at {ts},
                accepted_by_user_id VARCHAR REFERENCES users(id),
                accepted_project_id VARCHAR,
                revoked_at {ts},
                created_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at {ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """
        )
        _create_index_if_not_exists(
            conn, "ix_hosted_access_invitations_email", "hosted_access_invitations", "email"
        )
        _create_index_if_not_exists(
            conn,
            "ix_hosted_access_invitations_token_hash",
            "hosted_access_invitations",
            "token_hash",
        )
        _create_partial_unique_index_if_not_exists(
            conn,
            "uq_hosted_access_invitations_active_email",
            "hosted_access_invitations",
            "email",
            "accepted_at IS NULL AND revoked_at IS NULL",
        )


def _migrate_to_v57() -> None:
    """Version 57: served-model column on logged calls.

    ``logged_calls.model`` holds the model the caller requested
    (``gen_ai.request.model`` — often a gateway alias). The model the
    provider reports as having served the call (``gen_ai.response.model`` /
    ``ai.response.model``) was read nowhere, so a gateway fallback that
    served a different model than requested was invisible: the call was
    priced as the alias and no surface could flag the drift. New DBs get the
    column from ``create_all``; existing DBs add it here and backfill from
    the canonical span attributes, which survive losslessly in
    ``otlp_spans``. Spans without a response model skip the write — their
    calls keep NULL, which reads as "provider did not report".
    """
    import logging

    from sqlalchemy import select as sa_select
    from sqlmodel import Session as SQLModelSession
    from sqlmodel import col
    from sqlmodel import update as sqlmodel_update

    from .db_helpers import as_column
    from .models.db import LoggedCallDB, OtlpSpanDB
    from .services.otel_normalization import extract_served_model

    logger = logging.getLogger(__name__)

    with engine.begin() as conn:
        _add_column_if_missing(conn, "logged_calls", "served_model", "VARCHAR")

    updated = 0
    with SQLModelSession(engine) as session:
        last_id = 0
        while True:
            # Column-limited reads, never full ORM rows: the model class
            # knows columns from later migrations that this point in the
            # ladder hasn't added yet, and a full-row SELECT would crash on
            # the missing column.
            span_stmt = sa_select(
                as_column(cast(object, OtlpSpanDB.id)),
                as_column(cast(object, OtlpSpanDB.span_id)),
                as_column(cast(object, OtlpSpanDB.project_id)),
                as_column(cast(object, OtlpSpanDB.attributes)),
            ).where(col(OtlpSpanDB.id) > last_id).order_by(col(OtlpSpanDB.id)).limit(500)
            # sqlalchemy Select, past sqlmodel exec()'s declared statement type.
            span_rows = session.exec(span_stmt).all()
            if not span_rows:
                break
            last_id = span_rows[-1][0] or 0
            for _row_id, span_id, project_id, attributes in span_rows:
                served = extract_served_model(attributes or {})
                if served is None:
                    continue
                session.exec(
                    sqlmodel_update(LoggedCallDB)
                    .where(
                        col(LoggedCallDB.id) == span_id,
                        col(LoggedCallDB.project) == project_id,
                    )
                    .values(served_model=served)
                )
                updated += 1
            session.commit()
    if updated:
        logger.info("Schema v57 backfill: %d calls got a served model", updated)


def _migrate_to_v58() -> None:
    """Version 58: Task Notes.

    Existing DBs gain the ``agent_task_notes`` table. Nothing is
    backfilled. New DBs already have it from ``create_all``, so the DDL is a
    guarded no-op there.
    """
    with engine.begin() as conn:
        _migrate_task_notes_schema(conn)


def _migrate_task_notes_schema(conn: Connection) -> None:
    if "agent_task_notes" in _get_table_names(conn):
        return
    id_type = "TEXT" if is_sqlite() else "VARCHAR"
    timestamp_type = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    conn.exec_driver_sql(
        f"""
        CREATE TABLE agent_task_notes (
            id {id_type} PRIMARY KEY,
            project {id_type} NOT NULL,
            scope VARCHAR NOT NULL,
            folder {id_type},
            task_id {id_type},
            test_id {id_type},
            body TEXT NOT NULL,
            task_definition_revision_id {id_type},
            created_by_user_id {id_type},
            created_via VARCHAR NOT NULL DEFAULT 'session',
            api_key_id {id_type},
            created_at {timestamp_type} NOT NULL,
            updated_by_user_id {id_type},
            updated_via VARCHAR NOT NULL DEFAULT 'session',
            updated_api_key_id {id_type},
            updated_at {timestamp_type} NOT NULL,
            archived_at {timestamp_type}
        )
        """
    )
    _create_index_if_not_exists(
        conn, "ix_agent_task_notes_project", "agent_task_notes", "project"
    )
    _create_index_if_not_exists(
        conn, "ix_agent_task_notes_task", "agent_task_notes", "project, task_id"
    )
    _create_index_if_not_exists(
        conn, "ix_agent_task_notes_folder", "agent_task_notes", "project, folder"
    )


def _migrate_to_v59() -> None:
    """Version 59: recompute published catalog digests under the canonical form.

    ``compute_catalog_digest`` serialized non-ASCII as ``\\uXXXX`` escapes
    while the TypeScript twin hashed raw UTF-8, and sorted task ids by code
    point while the CLI used locale collation — so a catalog with non-ASCII
    text or mixed-case ids got a different digest on each side and every
    ``apo connect`` reported a spurious ``catalog_mismatch``. The canonical
    form is now raw UTF-8 + code-point order on both sides; ASCII-only
    digests are unchanged. This pass recomputes each published source's
    stored ``catalog_digest`` from its inventory rows so the server-side
    column matches what an updated CLI computes without waiting for the next
    publish. Demo sources keep their file-hash digest and are left alone.
    Re-entry is idempotent: recomputing a recomputed digest is a no-op.
    """
    import logging

    from sqlalchemy import select as sa_select
    from sqlmodel import Session as SQLModelSession
    from sqlmodel import (
        col,
        select as sqlmodel_select,
        update as sqlmodel_update,
    )

    from .db_helpers import as_column
    from .models.db import ProjectTaskInventoryDB, ProjectTaskSourceDB
    from .services.task_catalog import compute_catalog_digest

    logger = logging.getLogger(__name__)
    with engine.begin() as conn:
        # A database from before the task-catalog feature has no digest
        # column at all (init_db's post-ladder ensure step adds it empty) —
        # nothing to recompute there.
        if "catalog_digest" not in _get_column_names(conn, "project_task_sources"):
            return
    updated = 0
    with SQLModelSession(engine) as session:
        # Column-tuple selects, never full entities: this runs at version 58,
        # where the ORM classes may already declare later columns.
        source_ids = session.exec(
            sqlmodel_select(ProjectTaskSourceDB.id).where(
                col(ProjectTaskSourceDB.source_type) == "published",
                col(ProjectTaskSourceDB.catalog_digest).is_not(None),
            )
        ).all()
        for source_id in source_ids:
            # session.exec is entity-typed; a column-tuple select rides the
            # underlying execute (same as run_deletion / admin).
            rows = session.execute(  # pyright: ignore[reportDeprecated]
                sa_select(
                    as_column(ProjectTaskInventoryDB.task_id),
                    as_column(ProjectTaskInventoryDB.display_name),
                    as_column(ProjectTaskInventoryDB.task_path),
                    as_column(ProjectTaskInventoryDB.folder_path),
                    as_column(ProjectTaskInventoryDB.adapter_name),
                    as_column(ProjectTaskInventoryDB.has_checks),
                    as_column(ProjectTaskInventoryDB.tags_json),
                ).where(col(ProjectTaskInventoryDB.task_source_id) == source_id)
            ).all()
            if not rows:
                continue
            metadata = [
                {
                    "task_id": task_id,
                    "display_name": display_name,
                    "task_path": task_path,
                    "folder_path": folder_path,
                    "adapter_name": adapter_name,
                    "has_checks": has_checks,
                    "tags": sorted(tags_json or []),
                }
                for (
                    task_id,
                    display_name,
                    task_path,
                    folder_path,
                    adapter_name,
                    has_checks,
                    tags_json,
                ) in rows
            ]
            digest = compute_catalog_digest(metadata)
            session.exec(
                sqlmodel_update(ProjectTaskSourceDB)
                .where(col(ProjectTaskSourceDB.id) == source_id)
                .values(catalog_digest=digest)
            )
            updated += 1
        session.commit()
    if updated:
        logger.info("Schema v59: recomputed the catalog digest for %d source(s)", updated)


def _migrate_to_v60() -> None:
    """Version 60: per-task provenance on inventory rows (issue #444).

    ``first_published_at`` / ``first_published_by_user_id`` record a task's
    first appearance and survive the replace-in-place publish by being carried
    forward by ``task_id``. The git fields are best-effort client-sent
    authorship (the CLI sends the adding commit of the ``*.eval.ts``);
    ``description`` is extracted from the published definition. New DBs get
    the columns from ``create_all``.

    Backfill: the replace-in-place design destroyed anything earlier than a
    row's last publish, so pre-v60 rows get ``first_published_at = discovered_at``
    — the earliest evidence that survives, honestly meaning "first seen by
    this migration". The backfill is a single column-to-column UPDATE, never
    a full-row ORM load (the model class knows columns later migrations may
    not have added).
    """
    with engine.begin() as conn:
        ts = _timestamp_type(conn)
        _add_column_if_missing(conn, "project_task_inventory", "first_published_at", ts)
        _add_column_if_missing(conn, "project_task_inventory", "first_published_by_user_id", "VARCHAR")
        _add_column_if_missing(conn, "project_task_inventory", "git_author_name", "VARCHAR")
        _add_column_if_missing(conn, "project_task_inventory", "git_author_email", "VARCHAR")
        _add_column_if_missing(conn, "project_task_inventory", "git_first_commit_at", ts)
        _add_column_if_missing(conn, "project_task_inventory", "git_first_commit_sha", "VARCHAR")
        _add_column_if_missing(conn, "project_task_inventory", "description", "TEXT")
        conn.execute(
            text(
                "UPDATE project_task_inventory SET first_published_at = discovered_at "
                "WHERE first_published_at IS NULL"
            )
        )


def _migrate_to_v61() -> None:
    """Version 61: task lifecycle events — the removal tombstones.

    ``task_lifecycle_event`` records the server's observation that a task
    left the catalog (display name, folder, date, best-effort commit, run
    count) so removed tasks stay findable next to the runs that outlive
    them. Pure additive table — no backfill, no data movement: pre-v61
    removals left no observation behind, and inventing dates for them
    would be false precision. New DBs get the table from ``create_all``.
    """
    with engine.begin() as conn:
        conn.execute(
            text(
                """
                CREATE TABLE IF NOT EXISTS task_lifecycle_event (
                    id VARCHAR PRIMARY KEY,
                    project VARCHAR NOT NULL REFERENCES projects(id),
                    task_id VARCHAR NOT NULL,
                    event VARCHAR NOT NULL DEFAULT 'removed',
                    display_name VARCHAR NOT NULL,
                    folder_path VARCHAR NOT NULL DEFAULT '',
                    task_path VARCHAR NOT NULL DEFAULT '',
                    source_commit_sha VARCHAR,
                    detected_at TIMESTAMP NOT NULL,
                    run_count INTEGER NOT NULL DEFAULT 0
                )
                """
            )
        )
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_task_lifecycle_event "
                "ON task_lifecycle_event(project, task_id, event)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_task_lifecycle_event_project "
                "ON task_lifecycle_event(project, task_id)"
            )
        )


def _migrate_to_v62() -> None:
    """Version 62: drop the client-sent git provenance columns.

    ``git_author_name``/``git_author_email``/``git_first_commit_at``/
    ``git_first_commit_sha`` recorded the git commit that added the eval
    file, as the publishing CLI saw it. In practice that identity is the
    throwaway repo's configured user (a dev account, an agent, a fixture),
    never a meaningful author — every task in a real deployment showed the
    same synthetic name, so the catalog displayed noise. The server-side
    ``first_published_at``/``first_published_by_user_id`` stay: they are
    authoritative and answer "when did this task first appear, who brought
    it". New DBs never create the columns (the model dropped them); this
    migration removes them from existing ones. SQLite DROP COLUMN requires
    3.35+; older installs that cannot drop keep the dead columns harmlessly.
    """
    columns = ("git_author_name", "git_author_email", "git_first_commit_at", "git_first_commit_sha")
    with engine.begin() as conn:
        existing = _get_column_names(conn, "project_task_inventory")
        for column in columns:
            if column in existing:
                conn.exec_driver_sql(
                    f"ALTER TABLE project_task_inventory DROP COLUMN {column}"
                )


def _create_user_usage_table(conn: Connection) -> None:
    """Conn-taking seam: per-account daily usage rollup."""
    if "user_daily_usage" in _get_table_names(conn):
        return
    timestamp_type = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    conn.exec_driver_sql(
        f"""
        CREATE TABLE user_daily_usage (
            user_id VARCHAR(36) NOT NULL REFERENCES users(id),
            day VARCHAR(10) NOT NULL,
            span_count INTEGER NOT NULL DEFAULT 0,
            byte_count INTEGER NOT NULL DEFAULT 0,
            request_count INTEGER NOT NULL DEFAULT 0,
            updated_at {timestamp_type} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, day)
        )
        """
    )


def _migrate_to_v63() -> None:
    """Version 63: per-account ingest usage rollup.

    ``user_daily_usage`` sums accepted spans per user across every key
    they minted, one row per (user, UTC day), so the account-level quota
    (APO_USER_DAILY_SPAN_QUOTA) can bound what one admitted user's whole
    key fleet ingests; per-key caps alone multiply by key count. Additive
    and no backfill: aggregate accounting starts counting at deploy, so
    the first UTC day after enabling it can under-count accepted spans.
    The per-key rows remain the exact per-key record.
    """
    with engine.begin() as conn:
        _create_user_usage_table(conn)


def _create_project_usage_table(conn: Connection) -> None:
    """Conn-taking seam: per-project daily storage usage rollup."""
    if "project_daily_usage" in _get_table_names(conn):
        return
    timestamp_type = "DATETIME" if is_sqlite() else "TIMESTAMPTZ"
    conn.exec_driver_sql(
        f"""
        CREATE TABLE project_daily_usage (
            project_id VARCHAR(36) NOT NULL REFERENCES projects(id),
            day VARCHAR(10) NOT NULL,
            byte_count INTEGER NOT NULL DEFAULT 0,
            request_count INTEGER NOT NULL DEFAULT 0,
            updated_at {timestamp_type} NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (project_id, day)
        )
        """
    )


def _migrate_to_v64() -> None:
    """Version 64: per-project daily storage usage rollup.

    ``project_daily_usage`` counts accepted Deliverable and
    result-evidence upload obligations (declared bytes at intent time)
    per project per UTC day, so APO_PROJECT_DAILY_STORAGE_QUOTA can
    bound the daily storage FLOW into a project; existing caps are per
    item/run/attempt and never bound the sum across runs. Additive, no
    backfill: the first UTC day after enabling it can under-count
    obligations accepted before deploy.
    """
    with engine.begin() as conn:
        _create_project_usage_table(conn)


def _migrate_to_v65() -> None:
    """Version 65: per-user quota policy columns on ``users``.

    ``daily_span_quota`` overrides APO_USER_DAILY_SPAN_QUOTA for one
    account (NULL inherits the env value, 0 lifts the cap entirely, so a
    trusted account stays unlimited under an installation-wide cap);
    ``max_projects`` and ``max_api_keys`` cap how many projects and keys
    one account may hold (NULL = unlimited, 0 = creation frozen), counted
    over live rows so revoking a key or leaving a project frees a slot.
    Pure ADD COLUMN, no backfill: NULL is the "no per-user policy"
    default, so pre-existing accounts keep exactly the behavior they had.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "users", "daily_span_quota", "INTEGER")
        _add_column_if_missing(conn, "users", "max_projects", "INTEGER")
        _add_column_if_missing(conn, "users", "max_api_keys", "INTEGER")


def _migrate_to_v66() -> None:
    """Version 66: ``logged_calls.harness``.

    True when the emitter marked the span ``apo.harness`` (a simulated
    user, a turn-done check): the call belongs to the evaluation harness,
    not the system under test, and model drift leaves it out. No backfill:
    spans recorded before the attribute existed carry no marker to read.
    """
    with engine.begin() as conn:
        _add_column_if_missing(
            conn, "logged_calls", "harness", f"BOOLEAN NOT NULL DEFAULT {_sql_false(conn)}"
        )


def _migrate_to_v67() -> None:
    """Version 67: observed serving identity columns on logged_calls.

    Serving identity (api provider, serving host, route, tiers, request and
    response model), per-field evidence, request accounting, rate scopes, and
    pricing-quality markers for provider-qualified pricing. All columns are
    nullable with no backfill: existing rows keep null identity (unknown),
    and the preserve-cost metadata backfill
    (``python -m apo.services.serving_backfill``) derives them from retained
    canonical spans without touching stored costs.
    """
    columns = (
        ("instrumentation_provider", "VARCHAR"),
        ("api_provider", "VARCHAR"),
        ("serving_host", "VARCHAR"),
        ("requested_service_tier", "VARCHAR"),
        ("service_tier", "VARCHAR"),
        ("request_model", "VARCHAR"),
        ("response_model", "VARCHAR"),
        ("observed_model", "VARCHAR"),
        ("serving_evidence", "JSON"),
        ("request_accounting", "VARCHAR"),
        ("output_token_scope", "VARCHAR"),
        ("first_content_scope", "VARCHAR"),
        ("pricing_quality", "VARCHAR"),
        ("matched_serving", "JSON"),
    )
    with engine.begin() as conn:
        for name, col_type in columns:
            _add_column_if_missing(conn, "logged_calls", name, col_type)


def _migrate_to_v68() -> None:
    """Version 68: serving-selector columns on the pricing models table.

    Era identity becomes (project, match_pattern, selector tuple, start_date)
    where the selector tuple is (match_api_provider, match_serving_host,
    match_route, match_service_tier); null selectors are wildcards and
    resolution prefers the strict-superset-most selector, with ambiguity
    beating guesswork. Existing ``provider_pattern`` qualifiers migrate into
    the api-provider selector so per-host rates keep working unchanged; the
    descriptive ``provider``/``provider_pattern`` columns stay untouched.
    """
    columns = (
        ("match_api_provider", "VARCHAR"),
        ("match_serving_host", "VARCHAR"),
        ("match_route", "VARCHAR"),
        ("match_service_tier", "VARCHAR"),
    )
    with engine.begin() as conn:
        for name, col_type in columns:
            _add_column_if_missing(conn, "models", name, col_type)
        conn.exec_driver_sql(
            "UPDATE models SET match_api_provider = provider_pattern "
            "WHERE provider_pattern IS NOT NULL AND match_api_provider IS NULL"
        )


def _migrate_to_v69() -> None:
    """Version 69: saved serving filter on task views.

    ``task_view.serving_filter_json`` stores the ServingFilter wire shape
    so a saved evidence-view tab can carry the full same-request observed
    serving predicate (provider/host/route/tier/model dimensions, unknown
    operator, contains/only mode). Nullable with no backfill: views saved
    before the feature keep null and behave as before.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "task_view", "serving_filter_json", "JSON")


def _migrate_to_v70() -> None:
    """Version 70: self-serve hosted-access invitations.

    ``hosted_access_invitations.origin`` tells an administrator's
    invitation (``admin``, the value every existing row takes) from one a
    visitor requested for their own address (``self_serve``), and
    ``invited_by_user_id`` becomes nullable because a self-serve row has
    no inviter. ``users.requires_email_verification`` marks the accounts
    that must verify before signing in; existing users keep false, so a
    NULL ``email_verified_at`` on an older account still logs in. The
    partial index serves the outstanding-invitation count the public
    request endpoint runs on every call. No backfill.
    """
    _add_self_serve_invitation_schema()


def _add_self_serve_invitation_schema() -> None:
    # The SQLite rebuild opens its own transaction and refuses to start
    # inside one, so it runs before any other statement of this rung.
    with engine.begin() as conn:
        _make_invitation_inviter_nullable(conn)
    with engine.begin() as conn:
        if "hosted_access_invitations" not in _get_table_names(conn):
            return
        _add_column_if_missing(
            conn, "hosted_access_invitations", "origin", "VARCHAR NOT NULL DEFAULT 'admin'"
        )
        _add_column_if_missing(
            conn,
            "users",
            "requires_email_verification",
            f"BOOLEAN NOT NULL DEFAULT {_sql_false(conn)}",
        )
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_hosted_access_invitations_self_serve_outstanding "
            "ON hosted_access_invitations(expires_at) "
            "WHERE origin = 'self_serve' AND accepted_at IS NULL AND revoked_at IS NULL"
        )


def _make_invitation_inviter_nullable(conn: Connection) -> None:
    """Drop the inviter's NOT NULL. Idempotent on SQLite and PostgreSQL.

    SQLite has no ``ALTER COLUMN``, so the table is rebuilt from its own
    DDL minus that constraint (not from the model, which may have grown
    columns this database does not have yet), its rows copied unchanged
    and its indexes recreated from their saved SQL, all in one transaction.
    """
    table = "hosted_access_invitations"
    if table not in _get_table_names(conn):
        return
    column = next(
        (c for c in inspect(conn).get_columns(table) if c["name"] == "invited_by_user_id"),
        None,
    )
    if column is None or column["nullable"]:
        return
    if not _is_sqlite_conn(conn):
        conn.exec_driver_sql(
            f"ALTER TABLE {table} ALTER COLUMN invited_by_user_id DROP NOT NULL"
        )
        return

    ddl = conn.exec_driver_sql(
        f"SELECT sql FROM sqlite_master WHERE type='table' AND name='{table}'"
    ).scalar_one()
    nullable_ddl, replaced = re.subn(
        r'(?<![\w"])("?invited_by_user_id"?\s+\w+(?:\(\d+\))?)\s+NOT\s+NULL',
        r"\1",
        ddl,
        count=1,
    )
    if not replaced:
        raise RuntimeError(
            "invited_by_user_id NOT NULL not found in the hosted_access_invitations DDL"
        )
    index_ddl = _sqlite_index_ddl(conn, table)
    legacy = "_hosted_access_invitations_inviter_not_null"

    with _sqlite_rebuild_transaction(conn, "self-serve invitations"):
        conn.exec_driver_sql(f"ALTER TABLE {table} RENAME TO {legacy}")
        conn.exec_driver_sql(nullable_ddl)
        # Same DDL, same column order.
        conn.exec_driver_sql(f"INSERT INTO {table} SELECT * FROM {legacy}")
        # Takes the legacy table's indexes with it, freeing their names.
        conn.exec_driver_sql(f"DROP TABLE {legacy}")
        for statement in index_ddl:
            conn.exec_driver_sql(statement)


# Version 71's indexes as (name, table, columns). Each is also declared on its
# model so ``create_all`` builds it on a fresh database. The names must match
# those declarations exactly: under a different name a fresh database would
# carry the same index twice.
_V71_INDEXES: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    (
        "ix_logged_calls_run_project_route_provider",
        "logged_calls",
        ("run_id", "project", "route", "provider"),
    ),
    (
        "ix_logged_calls_project_level_run_id",
        "logged_calls",
        ("project", "level", "run_id"),
    ),
    (
        "ix_logged_calls_project_model_run_id",
        "logged_calls",
        ("project", "model", "run_id"),
    ),
    ("ix_batch_runs_project_created", "agent_task_batch_runs", ("project", "created_at")),
    ("ix_runs_project_duration", "runs", ("project", "duration_ms")),
    ("ix_runs_project_call_count", "runs", ("project", "call_count")),
    (
        "ix_otlp_ingest_batches_status_received",
        "otlp_ingest_batches",
        ("status", "received_at"),
    ),
)


def _migrate_to_v71() -> None:
    """Version 71: indexes for the hot list and facet queries, and the
    planner's first statistics.

    The Runs list, its provider facet, and the traces list read most of
    ``logged_calls`` on every load because no index supported them:

    - ``logged_calls(run_id, project, route, provider)`` answers the facet
      join and the per-run call lookup from the index alone. On a database
      that predates them, ``route`` and ``provider`` sit after the payload
      columns, so reading them from the table walks every overflow page of
      an old payload-carrying row.
    - ``logged_calls(project, level, run_id)`` and
      ``logged_calls(project, model, run_id)`` serve the project-scoped
      status and model filter subqueries as index-only lookups. The leading
      ``project`` is deliberate: a single-column ``level`` or ``model``
      index loses the project scoping, and the planner then walks the
      installation's biggest project through it (measured: a 24-call
      project's model filter cost 105k VM steps through a ``(model)``
      index against 200 steps with no index at all). Trailing ``run_id``
      keeps the subqueries from touching the table, fat overflow rows
      included.
    - ``agent_task_batch_runs(project, created_at)`` was declared on the
      model but never reached an existing database: ``create_all`` skips a
      table that already exists, indexes included.
    - ``runs(project, duration_ms)`` and ``runs(project, call_count)`` serve
      the traces list's other two sort orders.
    - ``otlp_ingest_batches(status, received_at)`` hands the ingest worker
      its oldest queued batch without sorting every queued payload.

    ANALYZE then gives SQLite's planner its first statistics (apo never ran
    it before this version, so ``sqlite_stat1`` did not exist). SQLite only:
    PostgreSQL's autovacuum daemon keeps its own statistics current. The
    daily maintenance pass keeps them fresh from here on. The statistics
    matter beyond this rung: without them the planner serves the per-run
    call lookup from the project index (measured 600k VM steps on a
    60k-call project); with them it picks the run-id path.

    Each ``logged_calls`` index build reads the whole table, so the first
    boot after upgrading can take minutes on a multi-GB database. Every
    step is idempotent, so an interrupted run resumes on the next boot.
    """
    logger.info(
        "Schema v71: building %d indexes, then ANALYZE (one-time; "
        "minutes on a multi-GB database)",
        len(_V71_INDEXES),
    )
    with engine.begin() as conn:
        for index_name, table_name, columns in _V71_INDEXES:
            started = time.perf_counter()
            if _create_index_if_columns_exist(conn, index_name, table_name, columns):
                logger.info(
                    "Schema v71: index %s ready in %.1f s",
                    index_name,
                    time.perf_counter() - started,
                )
        if _is_sqlite_conn(conn):
            started = time.perf_counter()
            conn.exec_driver_sql("ANALYZE")
            logger.info(
                "Schema v71: ANALYZE finished in %.1f s", time.perf_counter() - started
            )


def _migrate_to_v72() -> None:
    """Version 72: persisted per-run serving summary on agent_task_runs.

    List and detail routes used to recompute each run's ServingSummary from
    every logged_calls row on every request (5.8k rows and up to 1.7 s on
    the production database). The rollup is now written at the same sites as
    ``model_providers_json`` (finalize aggregation and the projector's
    task-run recompute); this migration backfills it for existing traced
    runs. Runs without a trace keep null (there is nothing to summarize,
    and readers fall back to the compute path on null anyway).

    Runs whose summary is legitimately null do not exist (a traced run with
    zero calls stores the ``no_data`` summary), so the null filter doubles
    as the resumability marker: an interrupted pass re-examines only the
    unprocessed runs as cheap no-ops, the same trade-off as v53.
    """
    with engine.begin() as conn:
        _add_column_if_missing(conn, "agent_task_runs", "serving_summary_json", "JSON")

    import logging

    from sqlmodel import Session as SQLModelSession
    from sqlmodel import col, update as sqlmodel_update

    from .models.db import AgentTaskRunDB
    from .services.serving import load_call_rows, summarize_calls

    logger = logging.getLogger(__name__)

    # Only the three columns the backfill keys on: a full-row ORM load would
    # crash on columns later migrations add and drag the fat payloads in.
    with engine.connect() as conn:
        task_refs = conn.exec_driver_sql(
            "SELECT r.id, r.trace_run_id, b.project FROM agent_task_runs r "
            "JOIN agent_task_batch_runs b ON b.id = r.batch_run_id "
            "WHERE r.trace_run_id IS NOT NULL "
            "AND r.serving_summary_json IS NULL"
        ).fetchall()

    batch_size = 300
    processed = 0
    with SQLModelSession(engine) as session:
        for offset in range(0, len(task_refs), batch_size):
            chunk = task_refs[offset : offset + batch_size]
            refs_by_project: dict[str, list[tuple[str, str]]] = {}
            for task_run_id, trace_run_id, project in chunk:
                refs_by_project.setdefault(project, []).append(
                    (task_run_id, trace_run_id)
                )
            for project, refs in refs_by_project.items():
                # One serving-column query per distinct project in the
                # chunk; the loader selects plain tuples, never ORM rows.
                grouped = load_call_rows(
                    session, project=project, run_ids=[t for _, t in refs]
                )
                for task_run_id, trace_run_id in refs:
                    session.exec(
                        sqlmodel_update(AgentTaskRunDB)
                        .where(col(AgentTaskRunDB.id) == task_run_id)
                        .values(
                            serving_summary_json=summarize_calls(
                                grouped.get(trace_run_id, [])
                            ).model_dump(mode="json")
                        )
                    )
            session.commit()
            processed += len(chunk)
            logger.info(
                "Schema v72 backfill: %d/%d traced task runs", processed, len(task_refs)
            )
    logger.info(
        "Schema v72: stored serving summaries on %d traced task runs", processed
    )


def _migrate_to_v73() -> None:
    with engine.begin() as conn:
        ts = _timestamp_type(conn)
        conn.exec_driver_sql(
            f"""
            CREATE TABLE IF NOT EXISTS failure_grouping_settings (
                project VARCHAR NOT NULL PRIMARY KEY,
                enabled BOOLEAN NOT NULL DEFAULT FALSE,
                enabled_at {ts},
                base_url VARCHAR NOT NULL DEFAULT 'https://openrouter.ai/api/v1',
                api_key VARCHAR,
                summary_model VARCHAR NOT NULL DEFAULT 'deepseek/deepseek-v4.1-flash',
                embedding_model VARCHAR NOT NULL DEFAULT 'openai/text-embedding-3-small',
                updated_by_user_id VARCHAR,
                updated_at {ts} DEFAULT CURRENT_TIMESTAMP
            )
            """
        )
        _add_column_if_missing(
            conn, "failure_grouping_settings", "enabled_at", ts
        )
        conn.exec_driver_sql(
            f"""
            CREATE TABLE IF NOT EXISTS failure_grouping_state (
                project VARCHAR NOT NULL PRIMARY KEY,
                status VARCHAR NOT NULL DEFAULT 'idle',
                error TEXT,
                refreshed_at {ts},
                groups_json JSON NOT NULL DEFAULT '{{}}',
                summaries_json JSON NOT NULL DEFAULT '{{}}'
            )
            """
        )


def _migrate_to_v74() -> None:
    """Failure groups: a per-project run window and resolved groups."""
    with engine.begin() as conn:
        _add_column_if_missing(
            conn, "failure_grouping_settings", "window_days", "INTEGER DEFAULT 30"
        )
        _add_column_if_missing(
            conn, "failure_grouping_state", "resolutions_json", "JSON NOT NULL DEFAULT '[]'"
        )


LATEST_SCHEMA_VERSION = 74

_SCHEMA_MIGRATIONS: dict[int, Callable[[], None]] = {
    1: _migrate_to_baseline,
    2: _migrate_to_v2,
    3: _migrate_to_v3,
    4: _migrate_to_v4,
    5: _migrate_to_v5,
    6: _migrate_to_v6,
    7: _migrate_to_v7,
    8: _migrate_to_v8,
    9: _migrate_to_v9,
    10: _migrate_to_v10,
    11: _migrate_to_v11,
    12: _migrate_to_v12,
    13: _migrate_to_v13,
    14: _migrate_to_v14,
    15: _migrate_to_v15,
    16: _migrate_to_v16,
    17: _migrate_to_v17,
    18: _migrate_to_v18,
    19: _migrate_to_v19,
    20: _migrate_to_v20,
    21: _migrate_to_v21,
    22: _migrate_to_v22,
    23: _migrate_to_v23,
    24: _migrate_to_v24,
    25: _migrate_to_v25,
    26: _migrate_to_v26,
    27: _migrate_to_v27,
    28: _migrate_to_v28,
    29: _migrate_to_v29,
    30: _migrate_to_v30,
    31: _migrate_to_v31,
    32: _migrate_to_v32,
    33: _migrate_to_v33,
    34: _migrate_to_v34,
    35: _migrate_to_v35,
    36: _migrate_to_v36,
    37: _migrate_to_v37,
    38: _migrate_to_v38,
    39: _migrate_to_v39,
    40: _migrate_to_v40,
    41: _migrate_to_v41,
    42: _migrate_to_v42,
    43: _migrate_to_v43,
    44: _migrate_to_v44,
    45: _migrate_to_v45,
    46: _migrate_to_v46,
    47: _migrate_to_v47,
    48: _migrate_to_v48,
    49: _migrate_to_v49,
    50: _migrate_to_v50,
    51: _migrate_to_v51,
    52: _migrate_to_v52,
    53: _migrate_to_v53,
    54: _migrate_to_v54,
    55: _migrate_to_v55,
    56: _migrate_to_v56,
    57: _migrate_to_v57,
    58: _migrate_to_v58,
    59: _migrate_to_v59,
    60: _migrate_to_v60,
    61: _migrate_to_v61,
    62: _migrate_to_v62,
    63: _migrate_to_v63,
    64: _migrate_to_v64,
    65: _migrate_to_v65,
    66: _migrate_to_v66,
    67: _migrate_to_v67,
    68: _migrate_to_v68,
    69: _migrate_to_v69,
    70: _migrate_to_v70,
    71: _migrate_to_v71,
    72: _migrate_to_v72,
    73: _migrate_to_v73,
    74: _migrate_to_v74,
}


def _ensure_schema_migrations_table(conn) -> None:
    conn.exec_driver_sql(
        "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER NOT NULL)"
    )


def _get_schema_version(conn) -> int:
    row = conn.exec_driver_sql(
        "SELECT MAX(version) FROM schema_migrations"
    ).scalar()
    return int(row) if row is not None else 0


def _record_schema_version(conn, version: int) -> None:
    conn.exec_driver_sql(
        f"INSERT INTO schema_migrations (version) VALUES ({int(version)})"
    )


def _run_migrations() -> None:
    """Apply every registered migration newer than the DB's current version."""
    with engine.begin() as conn:
        _ensure_schema_migrations_table(conn)
        version = _get_schema_version(conn)

    while version < LATEST_SCHEMA_VERSION:
        next_version = version + 1
        migration_fn = _SCHEMA_MIGRATIONS.get(next_version)
        if migration_fn is None:
            # Gap in the migration chain — stop rather than skip silently.
            break
        # Each migration is self-contained (opens its own transaction) so a
        # failure in migration N leaves the DB stamped at N-1, not half-applied.
        migration_fn()
        with engine.begin() as conn:
            _record_schema_version(conn, next_version)
        version = next_version


async def get_session():
    with Session(engine) as session:
        yield session
