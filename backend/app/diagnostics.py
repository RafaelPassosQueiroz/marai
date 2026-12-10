"""Request-scoped performance counts. Never collect request content or exception text."""

from contextlib import contextmanager
from contextvars import ContextVar
import json
import hmac
from functools import wraps
from math import isfinite
from random import randrange
from time import perf_counter
from uuid import UUID, uuid4

from sqlalchemy import event

from .config import settings

_metrics = ContextVar("request_metrics", default=None)
RECOVERY_REASONS = {'open', 'outbox', 'other-tab', 'deferred', 'poll', 'focus', 'online', 'rebase', 'conflict'}
_SAFE_STAGES = {'auth', 'authentication', 'credentials', 'credentials.decrypt', 'audio.read', 'audio.validate',
    'audio.fingerprint', 'audio.encode', 'audio_metadata', 'transcription', 'groq_transcribe',
    'context.load', 'context.prepare', 'context.validate', 'durable.commit', 'turn_commit',
    'quota.reserve', 'quota.settle', 'quota.rank', 'db_connect', 'sql', 'request.receive', 'worker.ingress', 'speechify_headers'}
_SAFE_STAGES.update('authority.' + command for command in ('authorize','prime','epoch','begin','finish','recover','logout','publish','reserve','disable'))
_SAFE_STAGES.update('journal.' + command for command in ('claim','head','seed','complete','abort','pending','history','ack','rename','delete'))
_SAFE_STAGES.update('quota.' + command for command in ('seed','peek'))
_SAFE_STAGES.update(purpose + '.' + provider for purpose in ('turn','generation','moderation','summary','general') for provider in ('gemini','groq','openrouter'))


def authorized(headers):
    if not settings.diagnostics_enabled: return False
    secret = settings.diagnostics_token.get_secret_value()
    authorization = headers.get(b'authorization', b'')
    prefix = b'Marai-Diagnostics '
    provided = authorization[len(prefix):] if authorization.startswith(prefix) else b''
    return (settings.diagnostics_enabled and 32 <= len(secret) <= 256 and len(provided) <= 256
            and hmac.compare_digest(provided, secret.encode('utf-8')))


def clock():
    return perf_counter() if _metrics.get() is not None else None


def elapsed(name, started):
    sample = _metrics.get()
    if sample is not None and started is not None and name in _SAFE_STAGES:
        times = sample['stages_ms']
        times[name] = round(times.get(name, 0) + (perf_counter() - started)*1000, 2)


def timed(name):
    def decorate(function):
        @wraps(function)
        async def measured(*args, **kwargs):
            with stage(name):
                return await function(*args, **kwargs)
        return measured
    return decorate


@contextmanager
def ai_attempt(provider, purpose, fallback=False):
    sample = _metrics.get()
    if sample is None or not sample.get('detailed'):
        yield
        return
    attempts = sample['attempts']
    if len(attempts) >= 32:
        sample['attempts_omitted'] = True
        yield
        return
    if provider not in ('gemini','groq','openrouter') or purpose not in ('turn','generation','moderation','summary','general','transcription'):
        yield
        return
    entry = dict(provider=provider, purpose=purpose, fallback=bool(fallback), result='ok', ms=0)
    attempts.append(entry); started = perf_counter()
    try:
        yield
    except BaseException as exc:
        status = getattr(exc, 'status', None) or getattr(exc, 'status_code', None)
        if status is None: status = getattr(getattr(exc, 'response', None), 'status_code', None)
        entry['result'] = ('http_' + str(status) if isinstance(status, int) and 100 <= status <= 599
                           else 'timeout' if isinstance(exc, TimeoutError) or type(exc).__name__ in ('ReadTimeout','ConnectTimeout','WriteTimeout','PoolTimeout') else 'error')
        raise
    finally:
        entry['ms'] = round((perf_counter()-started)*1000, 2)


def server_timing(sample):
    # Fixed labels only: no SQL, model bodies, filenames, owner IDs or keys.
    fields = []; size = 0; omitted = bool(sample.get('attempts_omitted'))
    def add(name, duration, description):
        nonlocal size, omitted
        if not isinstance(duration, (float,int)) or not isfinite(duration): return
        field = f'{name};dur={max(0,duration):.2f};desc="{description}"'
        if size + len(field) + 2 <= 6080:
            fields.append(field); size += len(field) + 2
        else: omitted = True
    add('backend.total', (perf_counter()-sample['started'])*1000, 'Backend to response headers - wall time')
    if sample.get('recovery'): add('recovery',0,'GET cause: '+sample['recovery'])
    for name, duration in sample['stages_ms'].items():
        if name in _SAFE_STAGES: add(name,duration,name+' - inclusive wall time')
    add('sql.queries',0,'PostgreSQL query count: '+str(int(sample['counts'].get('sql',0))))
    if sample['counts'].get('audio_transcription_fallback'):
        add('audio.fallback',0,'Alternative transcription used')
    if sample['counts'].get('interaction_reused'): add('receipt.reused',0,'Existing interaction receipt reused')
    add('do.requests',0,'API to DO RPC count: '+str(int(sum(sample['counts'].get(k,0) for k in ('journal_requests','authority_requests','quota_requests')))))
    for i, attempt in enumerate(sample['attempts'],1):
        add(f'ai.{i}.{attempt["provider"]}.{attempt["purpose"]}',attempt['ms'],
            f'attempt {i} {"fallback" if attempt["fallback"] else "initial"} {attempt["result"]}')
    if omitted: fields.append('diagnostic.truncated;dur=0;desc="Further metrics omitted"')
    return ', '.join(fields).encode('ascii')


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
    if sample is None or name not in _SAFE_STAGES:
        yield
        return
    started = perf_counter()
    try:
        yield
    finally:
        times = sample["stages_ms"]
        times[name] = round(times.get(name, 0) + (perf_counter() - started) * 1000, 2)


def track_database(engine):
    if getattr(engine, '_marai_diagnostics_tracked', False): return
    engine._marai_diagnostics_tracked = True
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

    @event.listens_for(engine, 'handle_error')
    def failed_query(error):
        context = error.execution_context
        if context is not None and hasattr(context, 'marai_query_start'):
            elapsed('sql', context.marai_query_start)
            count('sql_errors')


class DiagnosticsMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or not scope['path'].startswith('/api/'):
            await self.app(scope, receive, send)
            return
        headers = dict(scope["headers"])
        detailed = authorized(headers)
        logged = bool(settings.diagnostics_sample_percent and randrange(100) < settings.diagnostics_sample_percent)
        if not detailed and not logged:
            await self.app(scope, receive, send)
            return
        started = scope.get('marai_request_started', perf_counter())
        sample = {"event": "marai_performance", "request": uuid4().hex, "counts": {}, "stages_ms": {},
                  "status": 500, "started": started, 'detailed': detailed, 'attempts': []}
        if 'marai_ingress_ms' in scope: sample['stages_ms']['worker.ingress'] = scope['marai_ingress_ms']
        recovery = headers.get(b'x-marai-recovery', b'').decode('ascii',errors='ignore')
        if recovery in RECOVERY_REASONS: sample['recovery'] = recovery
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
                if detailed:
                    message = {**message, 'headers': [*message.get('headers', []),
                        (b'server-timing', server_timing(sample)),
                        (b'x-marai-diagnostic-id', sample['request'].encode('ascii'))]}
            elif message["type"] == "http.response.body":
                data = message.get("body", b"")
                if data and "first_body_ms" not in sample:
                    sample["first_body_ms"] = round((perf_counter() - started) * 1000, 2)
                count("response_bytes", len(data))
            await send(message)

        async def measured_receive():
            with stage('request.receive'):
                return await receive()

        try:
            await self.app(scope, measured_receive, measure)
        finally:
            _metrics.reset(token)
            del sample["started"]
            del sample['detailed']
            sample["wall_ms"] = round((perf_counter() - started) * 1000, 2)
            sample["route"] = getattr(scope.get("route"), "path", "unmatched")
            if logged: print(json.dumps(sample, separators=(",", ":")))
