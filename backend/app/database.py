from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from inspect import signature

from fastapi import HTTPException, Request
from sqlalchemy import create_engine
from sqlalchemy.exc import DBAPIError, SQLAlchemyError
from sqlalchemy.orm import DeclarativeBase, sessionmaker
from sqlalchemy.pool import NullPool
from .config import IS_WORKER, settings
from .diagnostics import count, stage, track_database


class Base(DeclarativeBase):
    pass


if IS_WORKER:
    import asyncio
    from time import monotonic

    from pg8000.dbapi import connect

    _hyperdrive = ContextVar("marai_hyperdrive")
    _bootstrap_until = 0.0
    _connect_timeout = 10

    def connect_hyperdrive():
        binding = _hyperdrive.get()
        with stage("db_connect"):
            return connect(
                host=binding.host,
                port=int(binding.port),
                user=binding.user,
                password=binding.password,
                database=binding.database,
                ssl_context=False,
                timeout=_connect_timeout,
            )

    def create_worker_engine():
        # Sockets stay in the request that opened them. Hyperdrive pools
        # the separate TLS connections to Aiven.
        worker_engine = create_engine(
            "postgresql+pg8000://",
            creator=connect_hyperdrive,
            poolclass=NullPool,
            hide_parameters=True,
        )
        if settings.diagnostics_sample_percent or settings.diagnostics_enabled:
            track_database(worker_engine)
        return worker_engine

    engine = None
else:
    from .database_engine import create_database_engine

    engine = create_database_engine(settings.database_url)
    if settings.diagnostics_sample_percent or settings.diagnostics_enabled:
        track_database(engine)
SessionLocal = sessionmaker(bind=engine, expire_on_commit=False)


if IS_WORKER:
    @contextmanager
    def database_session(scope):
        global engine
        token = _hyperdrive.set(scope["env"].HYPERDRIVE)
        try:
            request_engine = engine
            initializing = request_engine is None
            if initializing:
                # Publish the dialect only after its first successful checkout.
                request_engine = create_worker_engine()
            with SessionLocal(bind=request_engine) as db:
                if initializing:
                    try:
                        db.connection()
                    except SQLAlchemyError:
                        raise HTTPException(
                            503, "Banco de dados indisponível."
                        ) from None
                    if engine is None:
                        engine = request_engine
                yield db
        except DBAPIError as exc:
            # A warm disconnect can occur during a query, COMMIT or cleanup.
            # Its commit outcome may be unknown. Never replay ORM operations here.
            if exc.connection_invalidated or isinstance(exc.orig.__cause__, OSError):
                count("db_unavailable")
                raise HTTPException(503, "Banco de dados indisponível.") from None
            raise
        finally:
            _hyperdrive.reset(token)

    async def get_db(request: Request):
        global _bootstrap_until
        owner = None
        if engine is None:
            deadline = _bootstrap_until
            if monotonic() < deadline:
                # Workers cannot await another request's socket or Promise.
                # Only during cold start, observe readiness on our own timer.
                delay = 0.01
                while engine is None and _bootstrap_until == deadline and monotonic() < deadline:
                    await asyncio.sleep(delay)
                    delay = min(delay * 2, 0.1)
                if engine is None:
                    raise HTTPException(503, "Banco de dados indisponível.")
            else:
                owner = _bootstrap_until = monotonic() + _connect_timeout

        with ExitStack() as stack:
            try:
                db = stack.enter_context(database_session(request.scope))
            finally:
                # A terminated initializer can be replaced after its deadline.
                if owner is not None and owner == _bootstrap_until:
                    _bootstrap_until = 0.0
            yield db
else:
    @contextmanager
    def database_session(scope=None):
        with SessionLocal() as db:
            yield db

    def get_db():
        with database_session() as db:
            yield db


def inline_on_workers(function):
    if not IS_WORKER:
        return function

    # FastAPI resolves this signature for validation and dependency injection.
    # Workers provides sockets without requiring a native thread pool.
    async def call(*args, **kwargs):
        return function(*args, **kwargs)

    call.__name__ = function.__name__
    call.__doc__ = function.__doc__
    call.__signature__ = signature(function)
    return call
