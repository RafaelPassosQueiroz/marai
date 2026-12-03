import asyncio
import base64
from datetime import timedelta
import json

import httpx
import pytest
import respx

from app import database
from app.config import settings
from app.main import app
from app.models import Conversation, Message, Session, now
from app.services import dialogue, safety, speechify
from app.viewmodels import conversation as turns
from app.views import voice
from conftest import character, conversation, register


def turn_body(request_id, version=0, **values):
    return {"request_id": request_id, "expected_version": version,
            "text": "I enjoy music.", "action": "message", **values}


@pytest.mark.parametrize("size", [10, 100, 1000])
def test_history_is_paged_and_turn_delta_matches_persisted_tail(client, ai, size):
    register(client)
    conv = conversation(client, character(client))
    conv_id = conv["id"]
    with database.SessionLocal.begin() as db:
        record = db.get(Conversation, conv_id)
        if size > 40:
            record.summary = "Previous topics include music."
            record.summary_count = size - 20
            record.summary_approval = safety.memory_approval(conv_id, size - 20, record.summary)
        db.add_all([
            Message(conversation_id=conv_id, sequence=i, role="assistant" if i % 2 else "user",
                    content=f"Music conversation line {i}", provider="test")
            for i in range(size)
        ])
    path = f"/api/conversations/{conv_id}"
    response = client.get(path, params={"limit": 40}).json()
    assert len(response["messages"]) == min(size, 40)
    sequences = [message["sequence"] for message in response["messages"]]
    before = response["history_before"]
    while before is not None:
        page = client.get(path + "/messages", params={"before": before}).json()
        sequences = [message["sequence"] for message in page["messages"]] + sequences
        before = page["history_before"]
    assert sequences == list(range(size))

    delta = client.post(path + "/turn?incremental=true", json=turn_body("delta-turn-001")).json()
    assert delta["delta"] is True
    assert [row["sequence"] for row in delta["messages"]] == [size, size + 1]
    assert len(ai[-1]["messages"]) <= 41
    assert client.get(path).json()["messages"][-2:] == delta["messages"]


def test_pagination_masks_legacy_blocked_user_at_page_boundary(client, ai):
    register(client)
    conv_id = conversation(client, character(client))["id"]
    with database.SessionLocal.begin() as db:
        db.add(Message(conversation_id=conv_id, sequence=0, role="user", content="private", provider="user"))
        db.add(Message(conversation_id=conv_id, sequence=1, role="assistant", content="refusal", provider="safety"))
    page = client.get(f"/api/conversations/{conv_id}/messages?before=1").json()
    assert page["messages"][0]["content"] == "[Mensagem bloqueada]"
    assert page["messages"][0]["blocked"] is True


def test_profile_approval_is_bound_to_the_snapshot_and_rules(client, ai, monkeypatch):
    register(client)
    conv_id = conversation(client, character(client))["id"]
    calls = []

    async def moderate(text, context="", direction="input"):
        calls.append(direction)
        return False

    monkeypatch.setattr(turns, "is_blocked", moderate)
    path = f"/api/conversations/{conv_id}/turn?incremental=true"
    one = client.post(path, json=turn_body("initial-safe-turn"))
    assert one.status_code == 200
    assert calls == ["input"]

    with database.SessionLocal.begin() as db:
        record = db.get(Conversation, conv_id)
        record.snapshot = {**record.snapshot, "persona": {**record.snapshot["persona"], "biography": "New content"}}
    assert client.post(path, json=turn_body("modified-persona", 1)).status_code == 200
    assert calls.count("persona") == 1
    assert client.post(path, json=turn_body("verified-persona", 2)).status_code == 200
    assert calls.count("persona") == 1
    monkeypatch.setattr(safety, "POLICY_VERSION", "new-policy")
    assert client.post(path, json=turn_body("new-policy-test", 3)).status_code == 200
    assert calls.count("persona") == 2


def test_playback_reuses_only_the_standalone_decision_for_the_exact_revision(client, ai, monkeypatch):
    register(client)
    conv_id = conversation(client, character(client))["id"]
    turn = f"/api/conversations/{conv_id}/turn?incremental=true"

    async def text_only(*args):
        return False, True

    async def safe_voice(*args):
        return {"audio": "YQ==", "mime": "audio/mpeg", "timings": []}

    monkeypatch.setattr(turns, "assess_reply", text_only)
    monkeypatch.setattr(voice, "synthesize", safe_voice)
    result = client.post(turn, json=turn_body("standalone-denial")).json()
    message = result["messages"][-1]
    path = f"/api/conversations/{conv_id}/messages/{message['id']}/speech"
    assert not message["blocked"]
    assert client.post(path).status_code == 422

    async def approve(*args):
        return False, False

    async def checked_again(*args, **kwargs):
        pytest.fail("A valid standalone approval must not request another moderation")

    monkeypatch.setattr(turns, "assess_reply", approve)
    monkeypatch.setattr(voice, "is_blocked", checked_again)
    result = client.post(turn, json=turn_body("revise-response", 1, action="regenerate")).json()
    assert result["messages"][-1]["revision"] == 1
    assert client.post(path + "?revision=1").status_code == 200
    assert client.post(path + "?revision=0").status_code == 409

    async def refuse(*args, **kwargs):
        return True

    monkeypatch.setattr(voice, "is_blocked", refuse)
    with database.SessionLocal.begin() as db:
        db.get(Message, message["id"]).content = "Different text"
    assert client.post(path).status_code == 422


@pytest.mark.asyncio
async def test_persisted_claim_prevents_duplicate_external_work_and_recovers_cancellation(client, ai, monkeypatch):
    register(client)
    conv_id = conversation(client, character(client))["id"]
    started, release = asyncio.Event(), asyncio.Event()
    generated = 0

    async def held_reply(*args):
        nonlocal generated
        generated += 1
        started.set()
        await release.wait()
        return "Hello friend.", "test"

    monkeypatch.setattr(turns, "reply", held_reply)
    path = f"/api/conversations/{conv_id}/turn?incremental=true"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver",
                                 cookies=client.cookies) as http:
        request = turn_body("persistent-lease")
        first = asyncio.create_task(http.post(path, json=request))
        try:
            await asyncio.wait_for(started.wait(), 5)
            duplicate = await http.post(path, json=request)
            assert duplicate.status_code == 409 and duplicate.headers["Retry-After"] == "2"
            conflict = await http.post(path, json=turn_body("other-operation"))
            assert conflict.status_code == 409 and "Retry-After" not in conflict.headers
            assert generated == 1
        finally:
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first

        release.set()
        assert (await http.post(path, json=request)).status_code == 200
        assert (await http.post(path, json=request)).status_code == 200
        assert generated == 2


def test_finalize_requires_a_live_session(client, ai, monkeypatch):
    register(client)
    conv_id = conversation(client, character(client))["id"]

    async def revoke_during_generation(*args):
        with database.SessionLocal.begin() as db:
            for session in db.query(Session).all():
                session.expires_at = now() - timedelta(seconds=1)
        return "Hello friend.", "test"

    monkeypatch.setattr(turns, "reply", revoke_during_generation)
    response = client.post(f"/api/conversations/{conv_id}/turn", json=turn_body("revoked-session"))
    assert response.status_code == 409
    with database.SessionLocal() as db:
        record = db.get(Conversation, conv_id)
        assert record.version == 0 and record.pending_token is None and not record.messages


@pytest.mark.asyncio
async def test_background_memory_never_overwrites_a_newer_version(client, ai, monkeypatch):
    register(client)
    conv_id = conversation(client, character(client))["id"]
    with database.SessionLocal.begin() as db:
        db.add_all([
            Message(conversation_id=conv_id, sequence=i, role="assistant" if i % 2 else "user",
                    content=f"Music note {i}", provider="blocked" if i == 0 else "test")
            for i in range(40)
        ])
    started, release = asyncio.Event(), asyncio.Event()

    async def summarize(previous, messages):
        assert [message.sequence for message in messages] == list(range(1, 20))
        started.set()
        await release.wait()
        return "First summary"

    monkeypatch.setattr(turns, "summarize", summarize)
    task = asyncio.create_task(turns._refresh_memory({}, conv_id, 0))
    try:
        await asyncio.wait_for(started.wait(), 5)
        with database.SessionLocal.begin() as db:
            record = db.get(Conversation, conv_id)
            record.version = 1
            record.summary = "Newer summary"
            record.summary_count = 21
    finally:
        release.set()
        await task
    with database.SessionLocal() as db:
        restored = db.get(Conversation, conv_id)
        assert restored.summary == "Newer summary" and restored.summary_count == 21


@pytest.mark.parametrize("language,label", list(dialogue.LANGUAGES.items()))
@pytest.mark.parametrize("level", ["A1", "A2", "B1", "B2", "C1", "C2"])
def test_voice_and_dialogue_keep_language_and_level(language, label, level):
    convo = Conversation(language=language, level=level, summary="Remember music",
                         snapshot={"name": "Liam", "persona": {"biography": "A musician"}})
    prompt = dialogue.system_prompt(convo)
    assert f"Speak ONLY {label}" in prompt and f"CEFR {level}" in prompt
    assert "Remember music" in prompt and "A musician" in prompt
    male = speechify.synthesis_request("Music & hobbies", language, "male", level)
    female = speechify.synthesis_request("Music & hobbies", language, "female", level)
    assert male["voice_id"] != female["voice_id"]
    assert male["model"] == female["model"] == "simba-3.5"
    assert male["language"].startswith(language) and "&amp;" in male["input"]
    rate = {"A1": "-18%", "A2": "-10%"}.get(level, "+0%")
    assert f'rate="{rate}"' in male["input"]


class DelayedSpeech(httpx.AsyncByteStream):
    def __init__(self, release, terminal):
        self.release = release
        self.terminal = terminal
        self.closed = False

    async def __aiter__(self):
        packet = b'event: speech.chunk\r\ndata: {"audio":"YWJj","speech_marks":[{"start_time":0,"end_time":200,"value":"Hi"}]}\r\n\r\n'
        yield memoryview(packet)[:19]
        yield memoryview(packet)[19:]
        await self.release.wait()
        yield self.terminal

    async def aclose(self):
        self.closed = True


@pytest.mark.asyncio
@pytest.mark.parametrize("success", [True, False])
@respx.mock
async def test_speechify_yields_audio_before_upstream_finishes(success, monkeypatch):
    monkeypatch.setattr(settings, "speechify_api_key", "test")
    release = asyncio.Event()
    event = "speech.done" if success else "speech.error"
    terminal = f'event: {event}\ndata: {{"type":"{event}"}}\n\n'.encode()
    upstream = DelayedSpeech(release, terminal)
    respx.post(speechify.ENDPOINT + "/stream/with-timestamps").mock(
        return_value=httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=upstream),
    )
    chunks = speechify.speechify_chunks("Hi", "en", "male", "A1")
    try:
        first = await anext(chunks)
        assert first == {"type": "chunk", "audio": base64.b64encode(b"abc").decode(),
                         "timings": [{"start": 0.0, "end": 0.2, "text": "Hi"}]}
        assert not release.is_set() and not upstream.closed
        release.set()
        if success:
            assert await anext(chunks) == {"type": "done"}
            with pytest.raises(StopAsyncIteration):
                await anext(chunks)
        else:
            with pytest.raises(ValueError):
                await anext(chunks)
    finally:
        await chunks.aclose()
    assert upstream.closed


def test_sampled_metrics_never_log_conversation_data(client, ai, monkeypatch, capsys):
    from app import diagnostics

    register(client)
    conv_id = conversation(client, character(client))["id"]
    monkeypatch.setattr(settings, "diagnostics_sample_percent", 5)
    monkeypatch.setattr(diagnostics, "randrange", lambda _: 0)
    key = "private sample of conversation"
    response = client.post(f"/api/conversations/{conv_id}/turn?incremental=true",
                           json=turn_body("test-diagnostics", text=key))
    assert response.status_code == 200
    logs = capsys.readouterr().out
    metric = json.loads(logs.strip().splitlines()[-1])
    assert key not in logs and conv_id not in logs
    assert metric["status"] == 200 and metric["wall_ms"] >= 0 and metric["counts"]["response_bytes"] > 0

