import sys
from pathlib import Path
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import database
from app.config import settings
from app.database import Base, get_db
from app.main import app
from app.security import buckets
from app.views import auth


@pytest.fixture
def outbox(monkeypatch):
    messages = []

    async def send(sender, recipient, purpose, delivery):
        messages.append((recipient, purpose, delivery.code))

    monkeypatch.setattr(settings, "auth_code_secret", "ab" * 32)
    monkeypatch.setattr(settings, "brevo_api_key", "test-only-key")
    monkeypatch.setattr(settings, "brevo_from_email", "auth@example.com")
    monkeypatch.setattr(settings, "brevo_from_name", "Marai")
    monkeypatch.setattr(auth, "send_account_email", send)
    return messages


@pytest.fixture
def client(monkeypatch, outbox):
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(engine, expire_on_commit=False)

    def db():
        with factory() as session:
            yield session

    monkeypatch.setitem(app.dependency_overrides, get_db, db)
    monkeypatch.setattr(database, "SessionLocal", factory)
    buckets.clear()
    with TestClient(app) as client:
        client.outbox = outbox
        yield client
    engine.dispose()


@pytest.fixture
def ai(monkeypatch):
    from app.viewmodels import conversation as conversation_vm
    from app.views import characters

    calls = []

    async def safe(text, context="", direction="input"):
        return "BLOCK_THIS" in text

    async def assess(text, history):
        from app.services.safety import locally_blocked

        blocked = "BLOCK_THIS" in text or locally_blocked(text)
        return blocked, blocked

    async def reply(conv, messages, action, previous=""):
        calls.append(
            {
                "action": action,
                "previous": previous,
                "messages": [m.content for m in messages],
            }
        )
        return f"Generated answer {len(calls)}. What do you think?", "test"

    monkeypatch.setattr(conversation_vm, "is_blocked", safe)
    monkeypatch.setattr(conversation_vm, "assess_reply", assess)
    monkeypatch.setattr(characters, "is_blocked", safe)
    monkeypatch.setattr(conversation_vm, "reply", reply)
    return calls


def register(client, email="a@example.com"):
    response = client.post(
        "/api/auth/register",
        json={"name": "Teste", "email": email, "password": "test-password-123"},
    )
    assert response.status_code == 200, response.text
    verified = client.post("/api/auth/verify-email", json={"code": client.outbox[-1][2]})
    assert verified.status_code == 200, verified.text
    return verified.json()


def character(client):
    response = client.post("/api/characters", json={"name": "Liam"})
    assert response.status_code == 200, response.text
    return response.json()


def conversation(client, char):
    response = client.post(
        "/api/conversations",
        json={
            "character_id": char["id"],
            "language": "en",
            "level": "B1",
            "scene": "park",
        },
    )
    assert response.status_code == 200, response.text
    return response.json()
