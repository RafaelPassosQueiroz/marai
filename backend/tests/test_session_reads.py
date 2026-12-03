import asyncio
from datetime import timedelta
from hashlib import sha256

import httpx
import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker

from app import database
from app.main import app
from app.models import Character, Conversation, Session, User, now
from app.security import COOKIE
from conftest import character, conversation, register


PATHS = ("/api/auth/me", "/api/conversations", "/api/characters")


def test_home_reads_use_one_live_query_and_preserve_payloads(client, ai):
    account = register(client)
    friend = character(client)
    chat = conversation(client, friend)
    headers = {key: value for key, value in chat.items() if key not in ("awaiting_user", "messages")}
    engine = database.SessionLocal.kw["bind"]
    queries = []

    def capture(_conn, _cursor, sql, *_):
        queries.append(sql.lower())

    event.listen(engine, "before_cursor_execute", capture)
    try:
        for path, expected in zip(PATHS, (account, [headers], [friend]), strict=True):
            queries.clear()
            response = client.get(path)
            assert response.status_code == 200
            assert response.json() == expected
            assert response.headers["cache-control"] == "no-store"
            assert len(queries) == 1
            query = queries[0]
            assert "sessions.token_hash" in query and "current_timestamp" in query
            assert all(field not in query for field in (
                "password_hash", "google_sub", "messages.", "summary", "pending_token",
            ))
        client.cookies.clear()
        queries.clear()
        assert all(client.get(path).status_code == 401 for path in PATHS)
        assert not queries
    finally:
        event.remove(engine, "before_cursor_execute", capture)


@pytest.mark.parametrize("path", PATHS)
def test_expired_session_is_rejected_and_only_its_row_is_purged(client, path):
    account = register(client)
    token = client.cookies[COOKIE]
    digest = sha256(token.encode()).hexdigest()
    with database.SessionLocal.begin() as db:
        db.get(Session, digest).expires_at = now() - timedelta(seconds=1)
        db.add(Session(token_hash="a" * 64, user_id=account["id"], expires_at=now() + timedelta(days=1)))
    response = client.get(path)
    assert response.status_code == 401 and "expirou" in response.json()["detail"]
    with database.SessionLocal() as db:
        assert db.scalars(select(Session.token_hash)).all() == ["a" * 64]


def test_reads_recheck_verification_and_revocation_on_every_request(client, ai):
    account = register(client)
    conversation(client, character(client))
    with database.SessionLocal.begin() as db:
        db.get(User, account["id"]).email_verified_at = None
    assert client.get(PATHS[0]).json() == {**account, "email_verified": False}
    for path in PATHS[1:]:
        assert client.get(path).status_code == 403
    old_cookie = {"Cookie": f"{COOKIE}={client.cookies[COOKIE]}"}
    assert client.post("/api/auth/logout").status_code == 200
    assert all(client.get(path, headers=old_cookie).status_code == 401 for path in PATHS)


@pytest.mark.asyncio
async def test_ten_concurrent_sessions_do_not_share_rows(tmp_path, monkeypatch):
    # A file database provides independent connections to each request.
    engine = create_engine(f"sqlite:///{tmp_path / 'sessions.db'}")
    factory = sessionmaker(engine)
    try:
        database.Base.metadata.create_all(engine)
        with factory.begin() as db:
            for i in range(10):
                key = str(i)
                db.add(User(id=key, name=key, email=f"{key}@example.test", email_verified_at=now()))
                db.add(Session(token_hash=sha256(key.encode()).hexdigest(), user_id=key,
                               expires_at=now() + timedelta(hours=1)))
                snapshot = {"name": key, "appearance": {}, "voice": "male", "persona": {}}
                db.add(Character(id=key, user_id=key, **snapshot))
                db.add(Conversation(id=key, user_id=key, character_id=key, snapshot=snapshot,
                                    language="en", level="B1", scene="park"))

        def get_db():
            with factory() as db:
                yield db

        monkeypatch.setitem(app.dependency_overrides, database.get_db, get_db)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            async def load(key):
                headers = {"Cookie": f"{COOKIE}={key}"}
                account = await client.get(PATHS[0], headers=headers)
                assert account.status_code == 200 and account.json()["id"] == key
                for response in await asyncio.gather(*(client.get(path, headers=headers) for path in PATHS[1:])):
                    assert response.status_code == 200
                    assert [item["id"] for item in response.json()] == [key]

            await asyncio.gather(*(load(str(i)) for i in range(10)))
        assert engine.pool.checkedout() == 0
    finally:
        engine.dispose()
