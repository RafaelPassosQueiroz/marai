"""Private credentials and short, independently committed capacity reservations."""
import base64
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from hashlib import sha256
import json
import secrets
from time import monotonic, time
from sqlalchemy.orm.attributes import flag_modified
from uuid import uuid4

from fastapi import Depends, HTTPException, Request
from sqlalchemy import func, select, text, update
from sqlalchemy.exc import DBAPIError, SQLAlchemyError
from ..diagnostics import count, stage
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from ..config import IS_WORKER, settings
from ..database import database_session, get_db
from ..models import AiCapacity, AiCredential, User
from ..security import current_user

_context = ContextVar("ai_resources", default=None)


def cryptor(version):
    import cryptography.exceptions  # Run the SDK entropy hook before Rust imports.
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    try:
        key = bytes.fromhex(json.loads(settings.ai_keyring)[version])
        if len(key) != 32:
            raise ValueError
        return AESGCM(key)
    except (TypeError, ValueError, KeyError):
        raise HTTPException(503, "A conexão pessoal está indisponível.") from None


def seal(owner, provider, value):
    version = settings.ai_key_version
    nonce = secrets.token_bytes(12)
    payload = cryptor(version).encrypt(nonce, value.encode(), f"{version}/{owner}/{provider}".encode())
    return version, base64.b64encode(nonce + payload).decode()


def unseal(owner, provider, version, sealed):
    data = base64.b64decode(sealed, validate=True)
    return cryptor(version).decrypt(data[:12], data[12:], f"{version}/{owner}/{provider}".encode()).decode()


async def ai_user(request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if not IS_WORKER and not settings.durable_ai_state and not settings.ai_keyring and not settings.openrouter_api_key and settings.ai_quota_limits == "{}":
        yield user
        return
    with stage('credentials'):
        if hasattr(request.state, 'authority_keys'):
            keys = request.state.authority_keys
        else:
            rows = db.scalars(select(AiCredential).where(AiCredential.user_id == user.id, AiCredential.disabled.is_(False), func.now().is_not(None))) if settings.ai_keyring else ()
            keys = {row.provider: (row.revision, row.version, row.sealed) for row in rows}
    token = _context.set((request.scope, user.id, keys))
    try:
        yield user
    finally:
        request.scope.pop('marai_decrypted_keys', None)
        _context.reset(token)


def personal(provider):
    ctx = _context.get()
    if not ctx or provider not in ctx[2]:
        return None
    revision, version, data = ctx[2][provider]
    cache = ctx[0].setdefault('marai_decrypted_keys', {})
    identity = (provider, revision)
    if identity not in cache:
        with stage('credentials.decrypt'): cache[identity] = unseal(ctx[1], provider, version, data)
    return cache[identity]


@asynccontextmanager
async def capacity(provider, model, key, individual, tokens=0, chars=0):
    from .durable_resources import enabled, rpc
    ctx = _context.get()
    if not ctx or not enabled(ctx[0]):
        with reserve(provider, model, key, individual, tokens=tokens, chars=chars) as usage:
            yield usage
        return
    if IS_WORKER and not individual and provider != 'openrouter' and model not in settings.ai_shared_models.get(provider, []):
        raise Exhausted(60)
    scope, owner, keys = ctx
    identity = scope.get('marai_account')
    if not identity: raise Exhausted(2)
    config = json.loads(settings.ai_quota_limits)
    bucket, fingerprint, limits = quota_identity(provider, model, key, config)
    lease = uuid4().hex
    payload = dict(lease=lease, fingerprint=fingerprint, limits=limits, owner=owner,
                   tokens=tokens, chars=chars, margin=1 if individual else 1-settings.ai_shared_margin)
    command = dict(command='reserve', **{k:v for k,v in identity.items() if k!='owner'},
        provider=provider, individual=individual, revision=keys[provider][0] if individual else None, bucket=bucket, payload=payload)
    with stage('quota.reserve'):
        result = await rpc(scope, 'ACCOUNT_STATE', owner, command)
        if result.get('needs_seed'):
            # One-time cutover; keep SQL outside every RPC/model call.
            with database_session(scope) as db:
                previous = db.scalar(select(AiCapacity.value).where(AiCapacity.bucket == bucket, func.now().is_not(None))) or {}
            await rpc(scope, 'AI_CAPACITY', bucket, dict(command='seed', state=previous))
            result = await rpc(scope, 'ACCOUNT_STATE', owner, command)
    if result.get('needs_seed'): raise Exhausted(2)
    if result.get('denied'):
        if result.get('status') in (403, 451): raise HTTPException(403, 'O serviço recusou esta solicitação.')
        if result.get('status') == 400: raise HTTPException(503, 'A configuração da IA precisa ser verificada.')
        raise Exhausted(result.get('delay', 2))
    started = monotonic(); usage = {}; failure = delay = 0
    try:
        yield usage
    except Exception as exc:
        response = getattr(exc, 'response', None)
        failure = getattr(exc, 'status', None) or getattr(exc, 'status_code', None) or getattr(response, 'status_code', 503)
        from .providers import retry_after
        delay = getattr(exc, 'delay', 0) or (retry_after(response.headers.get('Retry-After')) if response is not None else 0)
        raise
    finally:
        try:
            await rpc(scope, 'AI_CAPACITY', bucket, dict(command='settle', lease=lease, owner=owner,
                tokens=usage.get('tokens'), status=failure, delay=delay,
                known_group=fingerprint in config.get('groups', {}), latency=int((monotonic()-started)*1000)))
            if failure == 401 and individual:
                await rpc(scope, 'ACCOUNT_STATE', owner, dict(command='disable', **{k:v for k,v in identity.items() if k!='owner'},
                    provider=provider, revision=keys[provider][0]))
        except Exception:
            # Conservative estimate remains charged; never replay generation
            # because accounting failed. The concurrency lease expires.
            count('ai_capacity_settlement_failed')


async def ranked_shared(routes, models):
    from .durable_resources import enabled, rpc
    import asyncio
    ctx = _context.get()
    if not ctx or not enabled(ctx[0]) or len(routes) < 2: return rank_shared(routes, models)
    config = json.loads(settings.ai_quota_limits)
    identities = [quota_identity(p, models[p], key, config) for p,key,_ in routes]
    with stage('quota.rank'):
        states = await asyncio.gather(*(rpc(ctx[0], 'AI_CAPACITY', bucket, dict(command='peek', fingerprint=fp)) for bucket,fp,_ in identities))
    now = time()
    def score(i):
        _, _, limits = identities[i]; state = states[i]
        wait = max([0, *[r['until']-now for r in state['keys']]])
        pressure = state['active']/max(1,limits.get('concurrent',16))
        for row in state['usage']:
            seconds = 60 if row['name'] in ('rpm','tpm') else 86400
            if row['start']+seconds > now and limits.get(row['name']):
                pressure=max(pressure,row['amount']/max(1,limits[row['name']]*(1-settings.ai_shared_margin)))
        return wait, pressure, i
    return [routes[i] for i in sorted(range(len(routes)),key=score)]


def candidates(provider):
    own = personal(provider)
    if own:
        yield own, True
    shared = getattr(settings, provider + "_api_key", "")
    if shared and shared != own:
        yield shared, False


class Exhausted(Exception):
    def __init__(self, delay):
        self.delay = max(1, int(delay))


def quota_identity(provider, model, key, config):
    fingerprint = sha256(key.encode()).hexdigest()
    group = config.get("groups", {}).get(fingerprint, "unmapped")
    identity = f"{provider}/{group}/{model}"
    return sha256(identity.encode()).hexdigest(), fingerprint, config.get("limits", {}).get(identity, {})


def rank_shared(routes, models):
    """Rank only operator-authorized routes. Recheck the selected bucket under a lock."""
    ctx = _context.get()
    if ctx is None or len(routes) < 2:
        return routes
    config = json.loads(settings.ai_quota_limits)
    identities = [quota_identity(provider, models[provider], key, config) for provider, key, _ in routes]
    with database_session(ctx[0]) as db:
        states = dict(db.execute(select(AiCapacity.bucket, AiCapacity.value).where(
            AiCapacity.bucket.in_([bucket for bucket, _, _ in identities]), func.now().is_not(None))).all())
    now = int(time())

    def score(index):
        bucket, fingerprint, limits = identities[index]
        state = states.get(bucket, {})
        record = state.get("keys", {}).get(fingerprint, {})
        wait = max(0, max(state.get("retry_at", 0), record.get("retry_at", 0)) - now)
        leases = [v for v in state.get("leases", {}).values() if v[0] > now]
        active = len(leases)
        active_key = sum(len(v) > 2 and v[2] == fingerprint for v in leases)
        pressure = active / max(1, limits.get("concurrent", 16))
        for name, seconds in (("rpm", 60), ("rpd", 86400), ("tpm", 60), ("tpd", 86400)):
            start, used = state.get(name, (now, 0))
            if limits.get(name) and start + seconds > now:
                pressure = max(pressure, used / max(1, limits[name] * (1 - settings.ai_shared_margin)))
        # Preserve configured quality preference at equal load, then use observed latency.
        return (wait, pressure, index if routes[index][0] != routes[0][0] else 0,
                active_key, record.get("calls", 0), record.get("latency_ms", 0), index)

    return [routes[i] for i in sorted(range(len(routes)), key=score)]


def has_context():
    return _context.get() is not None


def capacity_row(db, bucket):
    try:
        if db.get_bind().dialect.name == "postgresql":
            db.execute(text("SET LOCAL lock_timeout = '2s'"))
        db.execute(insert(AiCapacity).values(bucket=bucket, value={}).on_conflict_do_nothing(index_elements=["bucket"]))
        return db.scalar(select(AiCapacity).where(AiCapacity.bucket == bucket).with_for_update())
    except DBAPIError as exc:
        original = exc.orig
        pgcode = getattr(original, "sqlstate", None)
        if not pgcode and original.args and isinstance(original.args[0], dict):
            pgcode = original.args[0].get("C")
        if pgcode == "55P03":
            raise Exhausted(2) from None
        raise


@contextmanager
def reserve(provider, model, key, individual, tokens=0, chars=0):
    ctx = _context.get()
    if ctx is None:
        if IS_WORKER:
            raise Exhausted(2)
        yield {}
        return
    if IS_WORKER and not individual and provider != "openrouter":
        if model not in settings.ai_shared_models.get(provider, []):
            raise Exhausted(60)
    config = json.loads(settings.ai_quota_limits)
    bucket, fingerprint, limits = quota_identity(provider, model, key, config)
    # Unknown organizations share the conservative local budget. A remote 429 for
    # an unidentified key is not evidence that every other user's project is exhausted.
    known_group = fingerprint in config.get("groups", {})
    withheld = ctx[0].setdefault("marai_quota_wait", {})
    if withheld.get(bucket, 0) > time():
        raise Exhausted(withheld[bucket] - time())
    lease = uuid4().hex
    now = int(time())
    amounts = {"rpm": (60, 1), "rpd": (86400, 1), "tpm": (60, tokens),
               "tpd": (86400, tokens), "characters": (86400, chars)}
    margin = 1 if individual else 1 - settings.ai_shared_margin
    with stage('quota.reserve'), database_session(ctx[0]) as db:
        row = capacity_row(db, bucket)
        data = dict(row.value)
        if individual:
            revision = ctx[2][provider][0]
            if db.scalar(select(AiCredential.revision).where(AiCredential.user_id == ctx[1],
                    AiCredential.provider == provider, AiCredential.revision == revision, AiCredential.disabled.is_(False), func.now().is_not(None))) is None:
                raise Exhausted(1)
        unavailable = max(data.get("retry_at", 0), data.get("keys", {}).get(fingerprint, {}).get("retry_at", 0))
        if unavailable > now:
            if not known_group and data.get("keys", {}).get(fingerprint, {}).get("last_status") == 429:
                withheld[bucket] = unavailable
            raise Exhausted(unavailable - now)
        leases = {k: v for k, v in data.get("leases", {}).items() if v[0] > now}
        group_probe = data.get("retry_at", 0) and leases
        key_probe = data.get("keys", {}).get(fingerprint, {}).get("retry_at", 0) and any(
            len(v) > 2 and v[2] == fingerprint for v in leases.values())
        if group_probe or key_probe:
            raise Exhausted(2)
        if len(leases) >= limits.get("concurrent", 16) or sum(v[1] == ctx[1] for v in leases.values()) >= limits.get("per_user_concurrent", 2):
            raise Exhausted(2)
        for name, (window, amount) in amounts.items():
            start, used = data.get(name, [now, 0])
            if now >= start + window:
                start, used = now, 0
            if name in limits and used + amount > int(limits[name] * margin):
                raise Exhausted(start + window - now)
            data[name] = [start, used + amount]
        leases[lease] = [now + 180, ctx[1], fingerprint]
        data["leases"] = leases
        row.value = data
        db.commit()
    started = monotonic()
    failure = 0
    delay = 0
    usage = {}
    try:
        yield usage
    except Exception as exc:
        response = getattr(exc, "response", None)
        failure = getattr(exc, "status", None) or getattr(exc, "status_code", None) or getattr(response, "status_code", 503)
        from .providers import retry_after
        delay = getattr(exc, "delay", 0) or (retry_after(response.headers.get("Retry-After")) if response is not None else 0)
        raise
    finally:
        try:
            with stage('quota.settle'), database_session(ctx[0]) as db:
                row = capacity_row(db, bucket)
                data = dict(row.value)
                data.get("leases", {}).pop(lease, None)
                for name in ("tpm", "tpd"):
                    if "tokens" in usage and data[name][0] <= now:
                        data[name][1] = max(0, data[name][1] + usage["tokens"] - tokens)
                records = data.setdefault("keys", {})
                # Expire historical identifiers so replacing a key cannot grow a row indefinitely.
                records = {k: v for k, v in records.items() if max(v.get("last", 0) + 86400, v.get("retry_at", 0)) > now}
                record = records.get(fingerprint, {})
                previous = record.get("latency_ms", 0)
                elapsed = int((monotonic() - started) * 1000)
                record.update(last=now, calls=record.get("calls", 0)+1, failures=record.get("failures", 0)+bool(failure),
                              tokens=record.get("tokens", 0)+usage.get("tokens", 0), characters=record.get("characters", 0)+chars,
                              latency_ms=int(previous*.8 + elapsed*.2) if previous else elapsed,
                              last_status=failure or 200, personal=individual)
                if failure == 401 and individual:
                    db.execute(update(AiCredential).where(
                        AiCredential.user_id == ctx[1], AiCredential.provider == provider,
                        AiCredential.revision == ctx[2][provider][0],
                    ).values(disabled=True))
                if failure == 429:
                    target = data if known_group else record
                    until = int(time()) + (delay or settings.gemini_cooldown_seconds)
                    target["retry_at"] = max(target.get("retry_at", 0), until)
                    withheld[bucket] = target["retry_at"]
                elif failure in (401, 402, 404) or failure >= 500:
                    record["retry_at"] = max(record.get("retry_at", 0), int(time()) + (delay or (300 if failure < 500 else 10)))
                elif not failure:
                    if data.get("retry_at", 0) <= now:
                        data.pop("retry_at", None)
                    if record.get("retry_at", 0) <= now:
                        record.pop("retry_at", None)
                records[fingerprint] = record
                row.value = {**data, "keys": records, "completed": data.get("completed", 0) + 1}
                flag_modified(row, "value")
                db.commit()

        except (SQLAlchemyError, HTTPException, Exhausted):
            # The pre-call estimate stays charged and the lease expires. Replaying a completed
            # generation or synthesis because settlement failed would consume quota twice.
            count("ai_capacity_settlement_failed")

@contextmanager
def exclusive_operation(identity):
    ctx = _context.get()
    if ctx is None:
        yield
        return
    bucket = "operation/" + sha256(f"{ctx[1]}/{identity}".encode()).hexdigest()
    token = uuid4().hex
    with database_session(ctx[0]) as db:
        row = capacity_row(db, bucket)
        if row.value.get("until", 0) > time():
            raise HTTPException(409, "Esta operação já está sendo preparada.", headers={"Retry-After": "2"})
        row.value = {"token": token, "until": int(time()) + 180}
        db.commit()
    try:
        yield
    finally:
        try:
            with database_session(ctx[0]) as db:
                row = capacity_row(db, bucket)
                if row.value.get("token") == token:
                    db.delete(row)
                    db.commit()
        except (SQLAlchemyError, HTTPException, Exhausted):
            count("ai_operation_release_failed")
