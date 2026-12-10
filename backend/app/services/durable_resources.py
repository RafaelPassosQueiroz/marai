"""Private authority RPCs; no plaintext credentials leave this request."""
from collections import OrderedDict
import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import hashlib
import hmac
import json
import secrets
from types import SimpleNamespace
from time import time

from fastapi import HTTPException
from sqlalchemy import func, select

from ..config import settings
from ..diagnostics import count, stage
from ..models import AiCapacity, AiCredential, Session, User, uid

_owners = OrderedDict()  # Routing hints only. Never a session-validity cache.


def enabled(scope):
    return bool(settings.durable_ai_state and scope.get('env') is not None)


def coordinates_changes(scope):
    # Once the binding exists, keep its revocations current even with cached
    # reads disabled. Re-enabling the fast path must never revive old sessions.
    env = scope.get('env')
    return enabled(scope) or env is not None and getattr(env, 'ACCOUNT_STATE', None) is not None


async def rpc(scope, binding, identity, payload):
    from js import Object, Request
    from pyodide.ffi import to_js
    env = scope.get('env')
    namespace = getattr(env, binding, None) if env is not None else None
    if namespace is None:
        raise HTTPException(503, 'A estrutura segura de conversação ainda não foi configurada.')
    stub = namespace.get(namespace.idFromName(identity))
    count('authority_requests' if binding == 'ACCOUNT_STATE' else 'quota_requests')
    try:
        with stage('authority.' + payload['command'] if binding == 'ACCOUNT_STATE' else 'quota.' + payload['command']):
            response = await stub.fetch(Request.new('https://private/', to_js({
                'method': 'POST', 'body': json.dumps(payload),
            }, dict_converter=Object.fromEntries)))
            result = json.loads(await response.text())
        if not isinstance(result, dict): raise ValueError('Invalid authority response')
        if not response.ok:
            raise HTTPException(response.status, result.get('detail', 'Serviço temporariamente indisponível.'))
    except HTTPException:
        raise
    except Exception as exc:
        count('authority_unavailable')
        error = HTTPException(503, 'Serviço temporariamente indisponível. Tente novamente.', headers={'Retry-After': '2'})
        error.retryable = not bool(getattr(exc, 'overloaded', False))
        raise error from None
    return result


async def transition(scope, owner, payload):
    """Only idempotent authority commands; never replay SQL or password work."""
    for attempt in range(2):
        try:
            return await rpc(scope, 'ACCOUNT_STATE', owner, payload)
        except HTTPException as exc:
            if attempt or exc.status_code not in (500, 502, 503, 504) or not getattr(exc, 'retryable', True):
                raise
            await asyncio.sleep(.1)


def unavailable(state=None):
    remaining = ((state or {}).get('recover_after', 0) - time()*1000) / 1000
    return HTTPException(503, 'A conta está sendo atualizada. Tente novamente.',
                         headers={'Retry-After': str(max(1, min(30, int(remaining) + 1)))})


def account_marker(db, owner):
    from .ai_resources import capacity_row, Exhausted
    try:
        return capacity_row(db, 'account-state/' + owner)
    except Exhausted as exc:
        db.rollback()
        raise HTTPException(503, 'A conta está sendo atualizada. Tente novamente.',
                            headers={'Retry-After': str(exc.delay)}) from None


def new_token(owner):
    if not settings.durable_ai_state:
        return secrets.token_urlsafe(48)
    if len(settings.auth_code_secret) < 32:
        raise HTTPException(503, 'A autenticação segura ainda não foi configurada.')
    value = f'm2.{owner}.{secrets.token_urlsafe(48)}'
    signature = hmac.new(settings.auth_code_secret.encode(), ('session-routing-v1\0' + value).encode(), hashlib.sha256).hexdigest()
    return value + '.' + signature


def token_owner(raw):
    if not raw.startswith('m2.'):
        return None
    fields = raw.split('.')
    if len(fields) != 4 or not settings.auth_code_secret:
        raise HTTPException(401, 'Entre novamente para continuar.')
    value, signature = raw.rsplit('.', 1)
    if len(signature) != 64 or not signature.isascii() or any(c not in '0123456789abcdef' for c in signature):
        raise HTTPException(401, 'Entre novamente para continuar.')
    expected = hmac.new(settings.auth_code_secret.encode(), ('session-routing-v1\0' + value).encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, expected):
        raise HTTPException(401, 'Entre novamente para continuar.')
    return fields[1]


def snapshot(db, owner):
    user = db.get(User, owner)
    if user is None:
        raise HTTPException(401, 'Entre novamente para continuar.')
    profile = dict(id=user.id, name=user.name, email=user.email, email_verified=user.email_verified,
                   email_verified_at=user.email_verified_at.isoformat() if user.email_verified_at else None)
    rows = db.scalars(select(AiCredential).where(AiCredential.user_id == owner, AiCredential.disabled.is_(False))) if settings.ai_keyring else ()
    keys = {r.provider: [r.revision, r.version, r.sealed] for r in rows}
    return profile, keys


async def prime(request, db, owner, raw):
    if not enabled(request.scope):
        return
    digest = hashlib.sha256(raw.encode()).hexdigest()
    epoch = await rpc(request.scope, 'ACCOUNT_STATE', owner, {'command': 'epoch'})
    row = db.scalar(select(Session).where(Session.user_id == owner, Session.token_hash == digest,
                                         Session.expires_at > func.now()))
    if row is None:
        db.rollback(); raise HTTPException(401, 'Entre novamente para continuar.')
    expiry = row.expires_at.replace(tzinfo=timezone.utc) if row.expires_at.tzinfo is None else row.expires_at
    profile, keys = snapshot(db, owner)
    db.rollback()
    result = await rpc(request.scope, 'ACCOUNT_STATE', owner, dict(command='prime', epoch=epoch['epoch'],
        session=digest, expires=int(expiry.timestamp()*1000), profile=profile, keys=keys))
    if result.get('denied'):
        raise HTTPException(401, 'Entre novamente para continuar.')


async def authenticate(request, db):
    from ..security import COOKIE, session_digest
    digest = session_digest(request); raw = request.cookies.get(COOKIE, '')
    owner = token_owner(raw) or _owners.get(digest)
    if not owner:
        owner = db.scalar(select(Session.user_id).where(Session.token_hash == digest, Session.expires_at > func.now()))
        db.rollback()
        if not owner:
            raise HTTPException(401, 'Entre novamente para continuar.')
        _owners[digest] = owner
        if len(_owners) > 4096: _owners.popitem(last=False)
    db.rollback()
    result = await rpc(request.scope, 'ACCOUNT_STATE', owner, dict(command='authorize', session=digest))
    if result.get('pending') and result.get('recover_after', 0) <= time()*1000:
        await recover(request.scope, db, owner, expected_epoch=result['epoch'])
        result = await rpc(request.scope, 'ACCOUNT_STATE', owner, dict(command='authorize', session=digest))
    if result.get('pending'):
        raise HTTPException(503, 'A segurança da sua conta está sendo atualizada. Tente novamente.', headers={'Retry-After': '2'})
    if result.get('denied'):
        await prime(request, db, owner, raw)
        result = await rpc(request.scope, 'ACCOUNT_STATE', owner, dict(command='authorize', session=digest))
    if result.get('denied'):
        raise HTTPException(401, 'Entre novamente para continuar.')
    request.state.session_token_hash = digest
    request.scope['marai_account'] = dict(owner=owner, session=digest, epoch=result['epoch'])
    request.state.authority_keys = result['keys']
    return SimpleNamespace(**result['profile'])


async def finish(scope, db, owner, grant, seed_hash=None):
    profile, keys = snapshot(db, owner)
    seed = None
    if seed_hash:
        row = db.get(Session, seed_hash)
        if row:
            expiry = row.expires_at.replace(tzinfo=timezone.utc) if row.expires_at.tzinfo is None else row.expires_at
            seed = dict(hash=seed_hash, expires=int(expiry.timestamp()*1000))
    db.rollback()
    result = await transition(scope, owner, dict(command='finish', token=grant['token'],
        epoch=grant['epoch'], profile=profile, keys=keys, seed_session=seed))
    if result.get('denied'):
        raise unavailable(result)


async def recover(scope, db, owner, previous=None, expected_epoch=None, seed_hash=None):
    db.rollback()
    state = await transition(scope, owner, dict(command='epoch'))
    if state.get('blocked'):
        raise HTTPException(403, 'A conta não está disponível.')
    if not state['pending'] or expected_epoch is not None and state['epoch'] != expected_epoch:
        return False
    marker = account_marker(db, owner)
    floor = marker.value.get('epoch', 0)
    db.rollback()
    grant = await transition(scope, owner, dict(command='recover', nonce=uid(), previous_token=previous,
                                               floor=floor, expected_epoch=state['epoch']))
    if grant.get('settled'):
        return False
    if grant.get('denied'):
        if grant.get('epoch') != state['epoch'] or not grant.get('pending'):
            return False
        raise unavailable(grant)
    row = account_marker(db, owner)
    if row.value.get('epoch', 0) >= grant['epoch']:
        db.rollback(); raise HTTPException(409, 'A conta foi atualizada. Tente novamente.')
    row.value = {'epoch': grant['epoch']}; db.commit()
    await finish(scope, db, owner, grant, seed_hash)
    count('account_recovered')
    return True


async def begin_change(request, db, owner, revoke_all):
    identity = request.scope.get('marai_account')
    proof = dict(require_session=True, session=identity['session'], auth_epoch=identity['epoch']) if identity and identity['owner'] == owner else {}
    state = None
    for attempt in range(6):
        db.rollback()
        state = await transition(request.scope, owner, dict(command='epoch'))
        if state.get('blocked'): raise HTTPException(403, 'A conta não está disponível.')
        if state['pending']:
            if state.get('recover_after', 0) <= time()*1000:
                await recover(request.scope, db, owner, expected_epoch=state['epoch'])
            elif attempt < 5:
                await asyncio.sleep(min(.8, .1 * 2**attempt))
            continue
        if proof and proof['auth_epoch'] != state['epoch']:
            raise HTTPException(409, 'A conta foi atualizada. Tente novamente.')
        nonce = uid()
        try:
            grant = await transition(request.scope, owner, dict(command='begin', nonce=nonce,
                expected_epoch=state['epoch'], revoke_all=revoke_all, **proof))
        except Exception:
            # begin may have committed even when its reply never arrived.
            try: await recover(request.scope, db, owner, nonce, state['epoch'] + 1)
            except Exception: pass
            raise
        if grant.get('denied'):
            if grant.get('blocked'): raise HTTPException(403, 'A conta não está disponível.')
            if proof and not grant.get('signed_in'): raise HTTPException(401, 'Entre novamente para continuar.')
            if attempt < 5: await asyncio.sleep(min(.8, .1 * 2**attempt))
            continue
        try:
            row = account_marker(db, owner)
            if row.value.get('epoch', 0) == grant['expected']:
                row.value = {'epoch': grant['epoch']}
                return grant
            # Reconcile both directions of epoch drift before allowing a write.
            db.rollback()
            await recover(request.scope, db, owner, grant['token'], grant['epoch'])
        except BaseException:
            db.rollback()
            try: await recover(request.scope, db, owner, grant['token'], grant['epoch'])
            except Exception: pass
            raise
    raise unavailable(state)


@asynccontextmanager
async def account_change(request, db, owner, revoke_all=False):
    if not coordinates_changes(request.scope):
        yield None; return
    grant = await begin_change(request, db, owner, revoke_all)
    try:
        yield grant
    except BaseException:
        db.rollback()
        try: await recover(request.scope, db, owner, grant['token'], grant['epoch'])
        except Exception: pass  # persistent barrier remains fail closed
        raise
    else:
        try:
            await finish(request.scope, db, owner, grant, grant.get('seed_hash'))
        except Exception:
            db.rollback()
            try: restored = await recover(request.scope, db, owner, grant['token'], grant['epoch'], grant.get('seed_hash'))
            except Exception: restored = False
            if not restored: raise


async def revoke(request, db, raw):
    if not coordinates_changes(request.scope) or not raw:
        return
    digest = hashlib.sha256(raw.encode()).hexdigest()
    owner = token_owner(raw) or _owners.get(digest)
    if not owner: owner = db.scalar(select(Session.user_id).where(Session.token_hash == digest))
    db.rollback()
    if owner: await rpc(request.scope, 'ACCOUNT_STATE', owner, dict(command='logout', session=digest))
