"""Database-backed limits and single-use account codes."""

import hashlib
import hmac
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import case, delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as postgres_insert

from ..config import settings
from ..models import AuthCode, AuthRateLimit, User, normalized_email_column, now

VERIFY_EMAIL = "verify_email"
RESET_PASSWORD = "reset_password"
CODE_VALIDITY_MINUTES = 10
CODE_ATTEMPTS = 5
EMAIL_DAY_LIMIT = 120
EMAIL_DAY_SECONDS = 86_400
INVALID_CODE = "Código inválido ou expirado. Se necessário, solicite um novo."


@dataclass(frozen=True)
class CodeDelivery:
    id: str
    code: str = field(repr=False)
    expires_at: datetime


def auth_code_secret() -> bytes:
    try:
        key = bytes.fromhex(settings.auth_code_secret)
    except ValueError:
        key = b""
    if len(key) < 32:
        raise HTTPException(503, "A confirmação por código está temporariamente indisponível.")
    return key


def code_hmac(key: bytes, user_id: str, purpose: str, code_id: str, code: str) -> str:
    message = f"marai:auth-code:v1:{user_id}:{purpose}:{code_id}:{code}".encode()
    return hmac.digest(key, message, "sha256").hex()


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def user_by_email(db, email: str):
    return db.scalar(
        select(User, func.now()).where(normalized_email_column(User.email) == email)
    )


def lock_user(db, user_id: str):
    return db.scalar(
        select(User)
        .where(User.id == user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )


def reserve_limit(db, scope: str, identifier: str, limit: int, seconds: int) -> bool:
    timestamp = now()
    expires = timestamp + timedelta(seconds=seconds)
    if db.get_bind().dialect.name == "sqlite":
        from sqlalchemy.dialects.sqlite import insert
    else:
        insert = postgres_insert
    stmt = insert(AuthRateLimit).values(
        key=digest(f"{scope}:{identifier}"), count=1, expires_at=expires
    )
    expired = AuthRateLimit.expires_at <= timestamp
    stmt = stmt.on_conflict_do_update(
        index_elements=[AuthRateLimit.key],
        set_={
            "count": case((expired, 1), else_=AuthRateLimit.count + 1),
            "expires_at": case((expired, expires), else_=AuthRateLimit.expires_at),
        },
        where=or_(expired, AuthRateLimit.count < limit),
    ).returning(AuthRateLimit.key)
    return db.scalar(stmt) is not None


def limit_auth_request(db, scope: str, ip: str, limit: int, seconds: int, *, target=None):
    allowed = reserve_limit(db, scope, ip, limit, seconds)
    if allowed and target is not None:
        allowed = reserve_limit(db, f"{scope}:target", target, limit, seconds)
    expired_keys = (
        select(AuthRateLimit.key)
        .where(AuthRateLimit.expires_at <= now())
        .limit(100)
        .with_for_update(skip_locked=True)
    )
    db.execute(delete(AuthRateLimit).where(AuthRateLimit.key.in_(expired_keys)))
    db.commit()
    if not allowed:
        raise HTTPException(
            429, "Muitas tentativas. Aguarde um pouco.", headers={"Retry-After": str(seconds)}
        )


def invalidate_codes(db, user_id: str, purpose: str | None = None):
    query = update(AuthCode).where(AuthCode.user_id == user_id, AuthCode.attempts_remaining > 0)
    if purpose is not None:
        query = query.where(AuthCode.purpose == purpose)
    db.execute(query.values(attempts_remaining=0))


def email_limit_reached(db, seconds: int):
    db.rollback()
    raise HTTPException(
        429, "Aguarde antes de solicitar outro código.", headers={"Retry-After": str(seconds)}
    )


def issue_code(db, user_id: str, purpose: str, key: bytes) -> CodeDelivery:
    # Callers hold the user row lock. Reserving the global counters serializes
    # issuance across Workers, including the count for the rolling 24-hour cap.
    limits = (
        (f"{purpose}:minute", user_id, 1, 60),
        (f"{purpose}:hour", user_id, 3, 3_600),
        ("account-email:hour", "all", 20, 3_600),
        ("account-email:day", "all", EMAIL_DAY_LIMIT, EMAIL_DAY_SECONDS),
    )
    for scope, identifier, limit, seconds in limits:
        if not reserve_limit(db, scope, identifier, limit, seconds):
            email_limit_reached(db, seconds)
    timestamp = now()
    cutoff = timestamp - timedelta(seconds=EMAIL_DAY_SECONDS)
    sent_today = db.scalar(
        select(func.count(), func.now()).select_from(AuthCode).where(AuthCode.issued_at > cutoff)
    )
    if sent_today >= EMAIL_DAY_LIMIT:
        email_limit_reached(db, EMAIL_DAY_SECONDS)
    db.execute(delete(AuthCode).where(AuthCode.issued_at <= cutoff))
    recent = list(db.scalars(select(AuthCode).where(AuthCode.user_id == user_id)))
    # Avoid reusing digits from an earlier message that could have been delayed.
    while True:
        code = f"{secrets.randbelow(1_000_000):06d}"
        if not any(
            hmac.compare_digest(
                previous.code_hmac, code_hmac(key, user_id, previous.purpose, previous.id, code)
            )
            for previous in recent
        ):
            break
    delivery = CodeDelivery(str(uuid4()), code, timestamp + timedelta(minutes=CODE_VALIDITY_MINUTES))
    invalidate_codes(db, user_id, purpose)
    db.add(
        AuthCode(
            id=delivery.id, user_id=user_id, purpose=purpose,
            code_hmac=code_hmac(key, user_id, purpose, delivery.id, code),
            attempts_remaining=CODE_ATTEMPTS, issued_at=timestamp, expires_at=delivery.expires_at,
        )
    )
    db.commit()
    return delivery


def locked_code(db, purpose: str, *, user_id: str | None = None, email: str | None = None):
    query = select(AuthCode).where(
        AuthCode.purpose == purpose, AuthCode.attempts_remaining > 0, AuthCode.expires_at > now(),
    )
    if user_id is None:
        query = query.join(User, User.id == AuthCode.user_id).where(
            normalized_email_column(User.email) == email, User.password_hash.is_not(None),
        )
    else:
        query = query.where(AuthCode.user_id == user_id)
    challenge = db.scalar(
        query.with_for_update(of=AuthCode).execution_options(populate_existing=True)
    )
    if challenge is None:
        return None
    expiry = challenge.expires_at
    if expiry.tzinfo is None:
        expiry = expiry.replace(tzinfo=timezone.utc)
    return challenge if expiry > now() else None


def check_code(db, challenge: AuthCode | None, code: str, key: bytes) -> AuthCode:
    # Recovery has the same response and query shape for unknown addresses
    # and rejected guesses. The row lock serializes decrements for a live code.
    code_id = challenge.id if challenge else ""
    computed = code_hmac(
        key,
        challenge.user_id if challenge else "",
        challenge.purpose if challenge else "",
        code_id,
        code,
    )
    expected = challenge.code_hmac if challenge else "0" * 64
    if hmac.compare_digest(computed, expected) and challenge is not None:
        return challenge
    db.execute(
        update(AuthCode)
        .where(AuthCode.id == code_id, AuthCode.attempts_remaining > 0)
        .values(attempts_remaining=AuthCode.attempts_remaining - 1)
        .execution_options(synchronize_session=False)
    )
    db.commit()
    raise HTTPException(400, INVALID_CODE)
