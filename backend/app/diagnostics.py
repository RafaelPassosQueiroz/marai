"""Request-scoped performance counts. Never collect request content or exception text."""

from contextlib import contextmanager
from contextvars import ContextVar
import json
from random import randrange
from time import perf_counter
from uuid import UUID, uuid4

from sqlalchemy import event

from .config import settings

_metrics = ContextVar("request_metrics", default=None)


def count(name, amount=1):
    sample = _metrics.get()
    if sample is not None:
        counters = sample["counts"]
        counters[name] = counters.get(name, 0) + amount


def milestone(name):
    sample = _metrics.get()
    if sample is not None:
        sample["stages_ms"][name] = round((perf_counter() - sample["started"]) * 1000, 2)


@contextmanager
def stage(name):
    sample = _metrics.get()
    if sample is None:
        yield
        return
    started = perf_counter()
    try:
        yield
    finally:
        times = sample["stages_ms"]
        times[name] = round(times.get(name, 0) + (perf_counter() - started) * 1000, 2)


def track_database(engine):
    @event.listens_for(engine, "before_cursor_execute")
    def before_execute(_conn, _cursor, _sql, _parameters, context, _many):
        if _metrics.get() is not None:
            count("sql")
            context.marai_query_start = perf_counter()

    @event.listens_for(engine, "after_cursor_execute")
    def after_execute(_conn, _cursor, _sql, _parameters, context, _many):
        sample = _metrics.get()
        if sample is not None:
            times = sample["stages_ms"]
            times["sql"] = round(times.get("sql", 0) + (perf_counter() - context.marai_query_start) * 1000, 2)

    @event.listens_for(engine, "checkout")
    def checkout(*_):
        count("db_checkouts")


class DiagnosticsMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (scope["type"] != "http" or not scope["path"].startswith("/api/")
                or not settings.diagnostics_sample_percent
                or randrange(100) >= settings.diagnostics_sample_percent):
            await self.app(scope, receive, send)
            return

        started = perf_counter()
        headers = dict(scope["headers"])
        sample = {"event": "marai_performance", "request": uuid4().hex, "counts": {}, "stages_ms": {},
                  "status": 500, "started": started}
        interaction = headers.get(b"x-marai-interaction", b"")
        if len(interaction) == 36:
            try:
                sample["interaction"] = UUID(interaction.decode("ascii")).hex
            except ValueError:
                pass
        ray = headers.get(b"cf-ray", b"").split(b"-", 1)[0]
        if len(ray) == 16 and all(c in b"0123456789abcdef" for c in ray):
            sample["ray"] = ray.decode("ascii")
        token = _metrics.set(sample)

        async def measure(message):
            if message["type"] == "http.response.start":
                sample["status"] = message["status"]
            elif message["type"] == "http.response.body":
                data = message.get("body", b"")
                if data and "first_body_ms" not in sample:
                    sample["first_body_ms"] = round((perf_counter() - started) * 1000, 2)
                count("response_bytes", len(data))
            await send(message)

        try:
            await self.app(scope, receive, measure)
        finally:
            _metrics.reset(token)
            del sample["started"]
            sample["wall_ms"] = round((perf_counter() - started) * 1000, 2)
            sample["route"] = getattr(scope.get("route"), "path", "unmatched")
            print(json.dumps(sample, separators=(",", ":")))
