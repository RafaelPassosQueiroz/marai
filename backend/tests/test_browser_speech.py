"""Native playback uses the existing authorization and standalone safety checks."""
import pytest
from sqlalchemy import select

from app import database
from app.models import Conversation, Message
from app.services.safety import speech_approval
from app.views import voice
from conftest import character, conversation, register


@pytest.fixture
def browser_reply(client, ai, monkeypatch):
    register(client)
    conv = conversation(client, character(client))
    response = client.post(f"/api/conversations/{conv['id']}/turn?incremental=true", json={
        "action": "start", "expected_version": 0, "request_id": "browser-speech-test",
    })
    assert response.status_code == 200, response.text
    message = response.json()["messages"][-1]

    async def forbidden(*args, **kwargs):
        pytest.fail("Native playback must not invoke external synthesis")

    monkeypatch.setattr(voice, "synthesize", forbidden)
    monkeypatch.setattr(voice, "speechify_chunks", forbidden)
    return conv, message, f"/api/conversations/{conv['id']}/messages/{message['id']}/speech?browser=true&revision=0"


def test_native_authorization_reuses_approval_without_synthesis(client, browser_reply, monkeypatch):
    conv, message, path = browser_reply

    async def forbidden(*args, **kwargs):
        pytest.fail("A current standalone approval must not be moderated again")

    monkeypatch.setattr(voice, "is_blocked", forbidden)
    assert client.post(path).json() == {
        "text": message["content"], "language": conv["language"], "level": conv["level"], "revision": 0,
    }
    assert client.post(path).status_code == 200


def test_native_authorization_is_user_and_revision_scoped(client, browser_reply):
    _, _, path = browser_reply
    assert client.post(path.replace("revision=0", "revision=1")).status_code == 409
    client.cookies.clear()
    register(client, "another@example.com")
    assert client.post(path).status_code == 404


@pytest.mark.parametrize("blocked", [False, True])
def test_legacy_speech_is_checked_and_its_decision_persisted(client, browser_reply, monkeypatch, blocked):
    _, message, path = browser_reply
    with database.SessionLocal.begin() as db:
        row = db.get(Message, message["id"])
        row.speech_approval = None
    checks = []

    async def moderate(text, direction):
        checks.append((text, direction))
        return blocked

    monkeypatch.setattr(voice, "is_blocked", moderate)
    for _ in range(2):
        assert client.post(path).status_code == (422 if blocked else 200)
    assert checks == [(message["content"], "output")]
    with database.SessionLocal() as db:
        assert db.get(Message, message["id"]).speech_approval == speech_approval(message["id"], 0, message["content"], not blocked)


def test_an_explicit_speech_denial_cannot_be_bypassed_with_native_mode(client, browser_reply):
    _, message, path = browser_reply
    with database.SessionLocal.begin() as db:
        row = db.get(Message, message["id"])
        row.speech_approval = speech_approval(row.id, row.revision, row.content, False)
    assert client.post(path).status_code == 422


@pytest.mark.parametrize("language", ["en", "es", "fr", "de", "it", "pt", "ja"])
def test_native_playback_uses_the_server_language_and_level(client, browser_reply, language):
    conv, _, path = browser_reply
    with database.SessionLocal.begin() as db:
        stored = db.scalar(select(Conversation).where(Conversation.id == conv["id"]))
        stored.language, stored.level = language, "A1"
    response = client.post(path)
    assert response.status_code == 200
    assert response.json()["language"] == language
    assert response.json()["level"] == "A1"
