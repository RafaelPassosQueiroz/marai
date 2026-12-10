import hashlib
import secrets
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from time import monotonic
from fastapi import Depends, HTTPException, Request, Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session as DBSession
from .config import IS_WORKER, settings
from .database import get_db, inline_on_workers
from .diagnostics import stage, timed
from .models import Session, User

from .passwords import hasher
from . import passwords

# A public PHC value with a random salt and digest. Unknown accounts still
# incur a full Argon2id verification with the existing password parameters.
DUMMY_HASH = (
    "$argon2id$v=19$m=65536,t=3,p=4$QxTK1BD4FD7hwBlYVLYiKw$"
    "78pDLqj3+wHxVC6B4sA4kefO/651lHj0saUvLM7EWmY"
)
COOKIE = "marai_session"
buckets = defaultdict(deque)
next_bucket_sweep = 0.0


def verify_password(encoded_hash: str, password: str) -> bool:
    return passwords.verify_password(encoded_hash, password, serial=IS_WORKER)


def client_ip(request: Request) -> str:
    if IS_WORKER:
        return request.headers.get("cf-connecting-ip") or "unknown"
    return request.client.host if request.client else "unknown"


def rate_limit(key: str, limit=30, seconds=60):
    global next_bucket_sweep
    clock = monotonic()
    if len(buckets) > 10000 and clock >= next_bucket_sweep:
        next_bucket_sweep = clock + 60
        for old_key in list(buckets):
            if not buckets[old_key] or clock - buckets[old_key][-1] > 3600:
                del buckets[old_key]
    queue = buckets[key]
    while queue and clock - queue[0] > seconds:
        queue.popleft()
    if len(queue) >= limit:
        raise HTTPException(
            429,
            "Muitas tentativas. Aguarde um pouco.",
            headers={"Retry-After": str(seconds)},
        )
    queue.append(clock)


def session_digest(request: Request) -> str:
    raw = request.cookies.get(COOKIE, "")
    if not raw:
        raise HTTPException(401, "Entre na sua conta para continuar.")
    return hashlib.sha256(raw.encode()).hexdigest()


@timed('auth')
async def session_user(request: Request, db: DBSession = Depends(get_db)):
    from .services.durable_resources import authenticate, enabled
    if enabled(request.scope):
        return await authenticate(request, db)
    token_hash = session_digest(request)
    # NOW() keeps session and verification reads out of the Hyperdrive cache.
    with stage("authentication"):
        row = db.execute(
            select(Session, User, func.now())
            .join(User, User.id == Session.user_id)
            .where(Session.token_hash == token_hash)
        ).one_or_none()
    if row is None:
        raise HTTPException(401, "Entre na sua conta para continuar.")
    session, user, current_time = row
    expiry = session.expires_at
    if expiry.tzinfo is None:
        expiry = expiry.replace(tzinfo=timezone.utc)
    if current_time.tzinfo is None:
        current_time = current_time.replace(tzinfo=timezone.utc)
    if expiry <= current_time:
        db.delete(session)
        db.commit()
        raise HTTPException(401, "Sua sessão expirou. Entre novamente.")
    request.state.session_token_hash = token_hash
    return user


@inline_on_workers
def current_user(user: User = Depends(session_user)):
    if not user.email_verified:
        raise HTTPException(403, "Confirme seu e-mail para acessar o Marai.")
    return user


def establish_session(db: DBSession, user: User, response: Response):
    from .services.durable_resources import new_token
    raw = new_token(user.id)
    expires = datetime.now(timezone.utc) + timedelta(days=settings.session_days)
    db.add(
        Session(
            token_hash=hashlib.sha256(raw.encode()).hexdigest(),
            user_id=user.id,
            expires_at=expires,
        )
    )
    db.commit()
    response.set_cookie(
        COOKIE,
        raw,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        max_age=settings.session_days * 86400,
        path="/",
    )
    return raw
