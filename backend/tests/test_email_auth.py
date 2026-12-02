from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, func, inspect, select, text
from sqlalchemy.exc import IntegrityError

from app import database
from app.config import settings
from app.models import AuthCode, AuthRateLimit, Session, User, now
from app.security import COOKIE, hasher
from app.services import auth_codes
from app.services.account_email import EmailDeliveryError
from app.views import auth

OLD_PASSWORD = "test-password-123"
NEW_PASSWORD = "uma-nova-senha-987"


def sign_up(client, email="test@example.com"):
    return client.post(
        "/api/auth/register", json={"name": "Amigo", "email": email, "password": OLD_PASSWORD}
    )


def sign_in(client, email="test@example.com", password=OLD_PASSWORD):
    return client.post("/api/auth/login", json={"email": email, "password": password})


def verify(client, code):
    return client.post("/api/auth/verify-email", json={"code": code})


def forgot(client, email="test@example.com"):
    return client.post("/api/auth/forgot-password", json={"email": email})


def reset(client, code, confirmation=NEW_PASSWORD, email="test@example.com"):
    return client.post(
        "/api/auth/reset-password",
        json={"email": email, "code": code, "password": NEW_PASSWORD, "password_confirmation": confirmation},
    )


def test_pending_registration_and_email_uniqueness(client, outbox):
    response = sign_up(client, " \tTEST@Example.COM \n")
    assert response.status_code == 200, response.text
    assert response.json()["email"] == "test@example.com"
    assert response.json()["email_verified"] is False
    assert response.json()["verification_email_sent"] is True
    assert client.get("/api/auth/me").json()["email_verified"] is False
    for path in ("/api/characters", "/api/conversations"):
        assert client.get(path).status_code == 403

    duplicate = sign_up(client, "test@EXAMPLE.COM")
    assert duplicate.status_code == 409 and "Já existe" in duplicate.json()["detail"]
    assert len(outbox) == 1
    with database.SessionLocal() as db:
        db.add(User(name="Duplicado", email="\t\u00a0 TEST@EXAMPLE.COM \u2003\r"))
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()
        persisted = db.scalar(select(AuthCode))
        code = outbox[0][2]
        assert persisted.code_hmac == auth_codes.code_hmac(
            bytes.fromhex(settings.auth_code_secret), persisted.user_id, persisted.purpose, persisted.id, code,
        )
        assert persisted.code_hmac != auth_codes.digest(code)
        assert persisted.attempts_remaining == 5
        assert persisted.expires_at - persisted.issued_at == timedelta(minutes=10)

    assert verify(client, outbox[0][2]).json()["email_verified"] is True
    assert client.get("/api/characters").status_code == 200
    assert verify(client, outbox[0][2]).status_code == 400
    assert client.post("/api/auth/resend-verification").json() == {"sent": False}


def test_validation_messages_do_not_echo_credentials(client):
    invalid = sign_up(client, "inválido")
    assert invalid.json() == {"detail": "Informe um e-mail válido."}
    assert OLD_PASSWORD not in invalid.text
    invalid = sign_in(client, password="secret")
    assert invalid.status_code == 422
    assert invalid.json() == {"detail": "A senha deve ter entre 10 e 128 caracteres."}
    assert "secret" not in invalid.text
    invalid = reset(client, "１２３４５６")
    assert invalid.status_code == 422
    assert invalid.json() == {"detail": "Informe um código de seis dígitos."}
    assert NEW_PASSWORD not in invalid.text


def test_resend_enforces_60_seconds_never_reuses_recent_digits_and_invalidates_old_codes(client, outbox, monkeypatch):
    instant = now()
    monkeypatch.setattr(auth_codes, "now", lambda: instant)
    numbers = iter([1234, 1234, 2, 1234, 2, 3])
    monkeypatch.setattr(auth_codes.secrets, "randbelow", lambda maximum: next(numbers))
    assert sign_up(client).status_code == 200
    assert outbox[0][2] == "001234"
    endpoint = "/api/auth/resend-verification"
    instant += timedelta(seconds=59)
    limited = client.post(endpoint)
    assert limited.status_code == 429 and limited.headers["Retry-After"] == "60"
    instant += timedelta(seconds=1)
    assert client.post(endpoint).json() == {"sent": True}
    instant += timedelta(minutes=2)
    assert client.post(endpoint).json() == {"sent": True}
    instant += timedelta(minutes=2)
    rate_limited = client.post(endpoint)
    assert rate_limited.status_code == 429
    assert rate_limited.headers["Retry-After"] == "3600"
    assert [item[2] for item in outbox] == ["001234", "000002", "000003"]
    assert verify(client, outbox[0][2]).status_code == 400
    assert verify(client, outbox[1][2]).status_code == 400
    assert verify(client, outbox[2][2]).status_code == 200
    assert verify(client, outbox[-1][2]).status_code == 400


def test_verification_requires_the_matching_session_and_respects_expiry(client, outbox, monkeypatch):
    instant = now()
    monkeypatch.setattr(auth_codes, "now", lambda: instant)
    numbers = iter([4141, 4242])
    monkeypatch.setattr(auth_codes.secrets, "randbelow", lambda maximum: next(numbers))
    assert sign_up(client).status_code == 200
    original = outbox[-1][2]
    client.post("/api/auth/logout")
    assert verify(client, original).status_code == 401
    assert sign_up(client, "other@example.com").status_code == 200
    assert verify(client, original).status_code == 400
    assert client.get("/api/auth/me").json()["email_verified"] is False
    assert sign_in(client, "  TEST@EXAMPLE.COM  ").status_code == 200
    instant += timedelta(minutes=10)
    assert verify(client, original).status_code == 400


def test_legacy_user_can_request_verification_without_losing_the_account(client, outbox):
    with database.SessionLocal() as db:
        legacy = User(name="Conta antiga", email="  Legacy@Example.COM ", password_hash=hasher.hash(OLD_PASSWORD))
        db.add(legacy)
        db.commit()
        user_id = legacy.id
    assert sign_in(client, "legacy@example.com").json()["id"] == user_id
    assert client.get("/api/characters").status_code == 403
    assert client.post("/api/auth/resend-verification").json() == {"sent": True}
    assert outbox[-1][0] == "legacy@example.com"
    assert verify(client, outbox[-1][2]).json()["id"] == user_id
    assert client.get("/api/characters").status_code == 200


def test_unavailable_verification_email_leaves_restricted_session_and_clear_error(client, monkeypatch):
    async def fail(*args):
        raise EmailDeliveryError()

    monkeypatch.setattr(auth, "send_account_email", fail)
    registered = sign_up(client)
    assert registered.status_code == 200 and registered.json()["verification_email_sent"] is False
    assert client.get("/api/characters").status_code == 403
    monkeypatch.setattr(settings, "brevo_api_key", "")
    resend = client.post("/api/auth/resend-verification")
    assert resend.status_code == 503
    assert resend.json() == {"detail": auth.EMAIL_UNAVAILABLE}


def test_forgot_password_acceptance_is_generic_and_rate_limited(client, outbox):
    assert sign_up(client).status_code == 200
    unknown = forgot(client, "does-not-exist@example.com")
    known = forgot(client, " TEST@EXAMPLE.COM ")
    throttled_account = forgot(client)
    assert known.status_code == unknown.status_code == throttled_account.status_code == 202
    assert known.content == unknown.content == throttled_account.content == b'{"ok":true}'
    assert [m[1] for m in outbox] == [auth_codes.VERIFY_EMAIL, auth_codes.RESET_PASSWORD]
    for _ in range(5):
        assert forgot(client, "does-not-exist@example.com").status_code == 202
    assert forgot(client).status_code == 429


def test_daily_email_limit_is_shared_by_registration_resend_and_recovery(client, outbox, monkeypatch):
    instant = now()
    monkeypatch.setattr(auth_codes, "now", lambda: instant)
    assert sign_up(client).json()["verification_email_sent"] is True
    with database.SessionLocal() as db:
        for _ in range(119):
            assert auth_codes.reserve_limit(db, "account-email:day", "all", 120, 86_400)
        db.commit()

    instant += timedelta(minutes=2)
    assert forgot(client).status_code == 202
    assert sign_up(client, "another@example.com").json()["verification_email_sent"] is False
    response = client.post("/api/auth/resend-verification")
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "86400"
    assert len(outbox) == 1

    instant += timedelta(days=1)
    assert client.post("/api/auth/resend-verification").json() == {"sent": True}
    assert len(outbox) == 2


def test_daily_email_limit_applies_across_bucket_boundaries(client, outbox):
    timestamp = now()
    with database.SessionLocal() as db:
        user = User(name="Conta antiga", email="test@example.com", password_hash=hasher.hash(OLD_PASSWORD))
        db.add(user)
        db.flush()
        db.add_all([
            AuthCode(
                id=str(uuid4()), user_id=user.id, purpose=auth_codes.RESET_PASSWORD,
                code_hmac="0" * 64, attempts_remaining=0,
                issued_at=timestamp - timedelta(hours=1), expires_at=timestamp - timedelta(minutes=50),
            )
            for _ in range(120)
        ])
        db.commit()
    assert forgot(client).status_code == 202
    assert not outbox


@pytest.mark.parametrize("purpose", [auth_codes.VERIFY_EMAIL, auth_codes.RESET_PASSWORD])
def test_five_wrong_guesses_disable_code(client, outbox, purpose):
    assert sign_up(client).status_code == 200
    if purpose == auth_codes.RESET_PASSWORD:
        assert forgot(client).status_code == 202
    code = outbox[-1][2]
    wrong = "000000" if code != "000000" else "999999"
    submit = verify if purpose == auth_codes.VERIFY_EMAIL else reset
    for remaining in range(4, -1, -1):
        reply = submit(client, wrong)
        assert reply.status_code == 400 and reply.json()["detail"] == auth_codes.INVALID_CODE
        with database.SessionLocal() as db:
            saved = db.scalar(select(AuthCode).where(AuthCode.purpose == purpose))
            assert saved.attempts_remaining == remaining
    assert submit(client, code).status_code == 400


def test_recovery_resend_invalidates_the_previous_code(client, outbox, monkeypatch):
    instant = now()
    monkeypatch.setattr(auth_codes, "now", lambda: instant)
    assert sign_up(client).status_code == 200
    assert forgot(client).status_code == 202
    previous = outbox[-1][2]
    instant += timedelta(seconds=59)
    assert forgot(client, " Test@Example.COM ").status_code == 202
    assert len(outbox) == 2
    instant += timedelta(seconds=1)
    assert forgot(client).status_code == 202
    assert len(outbox) == 3
    assert outbox[-1][2] != previous
    assert reset(client, previous).status_code == 400
    assert reset(client, outbox[-1][2]).status_code == 200


def test_resend_avoids_reusing_digits_from_delayed_email(client, outbox, monkeypatch):
    instant = now()
    monkeypatch.setattr(auth_codes, "now", lambda: instant)
    numbers = iter([1234, 1234, 5678])
    monkeypatch.setattr(auth_codes.secrets, "randbelow", lambda maximum: next(numbers))
    assert sign_up(client).status_code == 200
    instant += timedelta(minutes=11)
    assert client.post("/api/auth/resend-verification").json() == {"sent": True}
    assert [m[2] for m in outbox] == ["001234", "005678"]


def test_reset_does_not_accept_code_replaced_during_password_work(client, outbox, monkeypatch):
    instant = now()
    monkeypatch.setattr(auth_codes, "now", lambda: instant)
    user_id = sign_up(client).json()["id"]
    assert forgot(client).status_code == 202
    previous = outbox[-1][2]
    instant += timedelta(seconds=60)

    async def replace_while_hashing(request, operation, password):
        with database.SessionLocal() as db:
            auth_codes.lock_user(db, user_id)
            auth_codes.issue_code(db, user_id, auth_codes.RESET_PASSWORD, auth_codes.auth_code_secret())
        return operation(password)

    monkeypatch.setattr(auth, "password_work", replace_while_hashing)
    assert reset(client, previous).status_code == 400
    assert client.get("/api/auth/me").status_code == 200
    with database.SessionLocal() as db:
        assert hasher.verify(db.get(User, user_id).password_hash, OLD_PASSWORD)


def test_missing_hmac_secret_fails_closed(client, outbox, monkeypatch):
    monkeypatch.setattr(settings, "auth_code_secret", "too-short")
    assert sign_up(client).json()["verification_email_sent"] is False
    assert client.post("/api/auth/resend-verification").status_code == 503
    assert verify(client, "123456").status_code == 503
    assert forgot(client).status_code == 202
    assert not outbox


def test_reset_attempt_limits_also_apply_to_unknown_addresses(client):
    first = reset(client, "000000", email=" FIRST@Example.COM ")
    other = reset(client, "000000", email="second@example.com")
    assert first.status_code == other.status_code == 400
    assert first.content == other.content
    with database.SessionLocal() as db:
        key = auth_codes.digest("reset-password:target:first@example.com")
        assert db.get(AuthRateLimit, key).count == 1
    for _ in range(8):
        assert reset(client, "000000", email="same-ip@example.com").status_code == 400
    assert reset(client, "000000", email="third@example.com").status_code == 429


def test_reset_checks_purpose_expiry_confirmation_and_revokes_sessions(client, outbox):
    response = sign_up(client)
    account_id = response.json()["id"]
    first_session = client.cookies.get(COOKIE)
    assert sign_in(client).status_code == 200
    second_session = client.cookies.get(COOKIE)
    assert first_session != second_session
    assert reset(client, outbox[-1][2]).status_code == 400
    assert forgot(client).status_code == 202
    code = outbox[-1][2]
    assert reset(client, code, "outra-senha-123").status_code == 422
    assert reset(client, code, email="unknown@example.com").status_code == 400
    with database.SessionLocal() as db:
        stored = db.scalar(select(AuthCode).where(AuthCode.purpose == auth_codes.RESET_PASSWORD))
        assert stored.user_id == account_id and stored.attempts_remaining == 5

    assert reset(client, code, email=" TEST@example.COM ").status_code == 200
    assert client.cookies.get(COOKIE) is None
    for old_session in (first_session, second_session):
        assert client.get("/api/auth/me", headers={"Cookie": f"{COOKIE}={old_session}"}).status_code == 401
    assert reset(client, code).status_code == 400
    assert sign_in(client).status_code == 401
    assert sign_in(client, password=NEW_PASSWORD).json()["email_verified"] is True
    with database.SessionLocal() as db:
        assert db.scalar(select(func.count()).select_from(AuthCode).where(AuthCode.attempts_remaining > 0)) == 0
        assert db.scalar(select(func.count()).select_from(Session)) == 1
        assert hasher.verify(db.get(User, account_id).password_hash, NEW_PASSWORD)


def test_expired_reset_code_and_login_racing_with_password_change(client, outbox, monkeypatch):
    account_id = sign_up(client).json()["id"]
    assert forgot(client).status_code == 202
    code = outbox[-1][2]
    with database.SessionLocal() as db:
        saved = db.scalar(select(AuthCode).where(AuthCode.purpose == auth_codes.RESET_PASSWORD))
        saved.expires_at = now() - timedelta(minutes=1)
        db.commit()
    assert reset(client, code).status_code == 400

    async def changed_while_verifying(request, operation, *args):
        with database.SessionLocal() as db:
            db.get(User, account_id).password_hash = hasher.hash(NEW_PASSWORD)
            db.commit()
        return True

    monkeypatch.setattr(auth, "password_work", changed_while_verifying)
    assert sign_in(client).status_code == 401


@pytest.fixture
def google(monkeypatch):
    info = {"email": " FRIEND@GMAIL.COM ", "email_verified": True, "sub": "first-id", "name": "Amigo"}

    async def access_token(request):
        return {"userinfo": info}

    monkeypatch.setattr(auth, "google_enabled", True)
    monkeypatch.setattr(auth, "oauth", SimpleNamespace(google=SimpleNamespace(authorize_access_token=access_token)))
    return info


def google_callback(client):
    return client.get("/api/auth/google/callback", follow_redirects=False)


def test_google_deduplicates_without_linking_and_reuses_subject(client, google):
    assert google_callback(client).status_code == 307
    user = client.get("/api/auth/me").json()
    assert user["email_verified"] is True and user["email"] == "friend@gmail.com"
    assert sign_up(client, "FRIEND@GMAIL.COM").status_code == 409
    assert client.post("/api/auth/logout").status_code == 200
    google["email"] = "changed@gmail.com"
    assert google_callback(client).status_code == 307
    assert client.get("/api/auth/me").json() == user

    assert sign_up(client, "plain@example.com").status_code == 200
    user = client.get("/api/auth/me").json()
    google.update({"sub": "new-id", "email": " PLAIN@EXAMPLE.COM ", "hd": "example.com"})
    assert google_callback(client).headers["location"].endswith("?auth_error=existing")
    with database.SessionLocal() as db:
        assert db.get(User, user["id"]).google_sub is None
        assert db.scalar(select(func.count()).select_from(User)) == 2


def test_non_authoritative_google_email_requires_own_confirmation(client, google, outbox):
    google["email"] = "google-account@example.com"
    assert google_callback(client).status_code == 307
    assert client.get("/api/auth/me").json()["email_verified"] is False
    assert client.get("/api/conversations").status_code == 403
    assert len(outbox) == 1
    assert forgot(client, google["email"]).status_code == 202
    assert len(outbox) == 1
    assert verify(client, outbox[0][2]).json()["email_verified"] is True


def test_google_claim_must_be_verified_and_workspace_can_confirm_a_legacy_account(client, google):
    google.update({"email": "student@example.com", "hd": "example.com", "email_verified": False})
    assert google_callback(client).headers["location"].endswith("?auth_error=google")
    with database.SessionLocal() as db:
        legacy = User(name="Conta Workspace", email=google["email"], google_sub=google["sub"])
        db.add(legacy)
        db.commit()
        user_id = legacy.id
    google["email_verified"] = True
    assert google_callback(client).status_code == 307
    assert client.get("/api/auth/me").json()["id"] == user_id
    assert client.get("/api/auth/me").json()["email_verified"] is True


def test_migration_preserves_existing_users_sessions_and_characters(tmp_path, monkeypatch):
    url = f"sqlite:///{(tmp_path / 'migration.db').as_posix()}"
    monkeypatch.setattr(settings, "database_url", url)
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    command.upgrade(config, "001")
    engine = create_engine(url)
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO users (id, name, email, created_at) VALUES ('u', 'Antigo', 'Old@Example.com', CURRENT_TIMESTAMP)"))
        connection.execute(text("INSERT INTO sessions VALUES ('session', 'u', CURRENT_TIMESTAMP)"))
        connection.execute(text("INSERT INTO characters VALUES ('friend', 'u', 'Friend', '{}', '{}', 'female', CURRENT_TIMESTAMP)"))
    command.upgrade(config, "002")
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO auth_tokens VALUES ('retired', 'u', 'verify_email', CURRENT_TIMESTAMP)"))
        connection.execute(text("INSERT INTO auth_rate_limits (key,count,expires_at) VALUES ('budget',4,CURRENT_TIMESTAMP)"))
    command.upgrade(config, "head")
    with engine.connect() as connection:
        assert connection.execute(text("SELECT id, email_verified_at FROM users")).one() == ("u", None)
        assert connection.scalar(text("SELECT user_id FROM sessions")) == "u"
        assert connection.scalar(text("SELECT user_id FROM characters")) == "u"
        assert connection.scalar(text("SELECT count FROM auth_rate_limits WHERE key = 'budget'")) == 4
        assert "auth_tokens" not in inspect(connection).get_table_names()
        assert connection.scalar(text("SELECT count(*) FROM auth_codes")) == 0
        with pytest.raises(IntegrityError):
            connection.execute(text("INSERT INTO users (id, name, email, created_at) VALUES ('dup', 'Duplicado', ' old@example.COM ', CURRENT_TIMESTAMP)"))
    command.downgrade(config, "001")
    with engine.connect() as connection:
        assert connection.scalar(text("SELECT email FROM users")) == "Old@Example.com"
    engine.dispose()


def test_migration_stops_instead_of_merging_legacy_accounts(tmp_path, monkeypatch):
    url = f"sqlite:///{(tmp_path / 'migration-conflict.db').as_posix()}"
    monkeypatch.setattr(settings, "database_url", url)
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    command.upgrade(config, "001")
    engine = create_engine(url)
    with engine.begin() as connection:
        connection.execute(
            text("INSERT INTO users (id, name, email, created_at) VALUES (:id, :id, :email, CURRENT_TIMESTAMP)"),
            [{"id": "first", "email": "Old@Example.com"}, {"id": "second", "email": " old@example.com "}],
        )
    with pytest.raises(IntegrityError):
        command.upgrade(config, "head")
    with engine.connect() as connection:
        assert connection.scalar(text("SELECT version_num FROM alembic_version")) == "001"
        assert connection.scalars(text("SELECT id FROM users ORDER BY id")).all() == ["first", "second"]
    engine.dispose()
