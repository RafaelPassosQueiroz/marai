"""Provider calls are simulated. The optional PostgreSQL fixture uses only a fresh loopback database."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from threading import Barrier

from cryptography.exceptions import InvalidTag
from fastapi import HTTPException
import httpx
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker

from app import database
from app.config import settings
from app.models import AiCapacity, AiCredential
from app.services import ai_resources as resources
from app.services.providers import Providers, ProviderError
from app.views import ai_settings
from conftest import register


@pytest.fixture(autouse=True)
def keys(monkeypatch):
    monkeypatch.setattr(settings, "ai_keyring", json.dumps({"v1": os.urandom(32).hex()}))


@contextmanager
def actor(owner, credentials=None):
    mark = resources._context.set(({}, owner, credentials or {}))
    try:
        yield
    finally:
        resources._context.reset(mark)


def test_sealing_and_owner_binding():
    secret = "simulated-value"
    version, sealed = resources.seal("first", "groq", secret)
    assert resources.seal("first", "groq", secret)[1] != sealed
    assert resources.unseal("first", "groq", version, sealed) == secret
    for owner, provider in [("second", "groq"), ("first", "gemini")]:
        with pytest.raises(InvalidTag):
            resources.unseal(owner, provider, version, sealed)


def test_management_isolation_and_replace(client, monkeypatch):
    async def verified(provider, key):
        assert provider == "groq"
    monkeypatch.setattr(ai_settings, "validate", verified)
    register(client)
    cookies = dict(client.cookies)
    for value in ("sample-one", "sample-two"):
        assert client.put("/api/my-ai/groq", json={"key": value}).is_success
        assert value not in client.get("/api/my-ai").text
        with database.SessionLocal() as db:
            row = db.scalars(select(AiCredential)).one()
            assert resources.unseal(row.user_id, row.provider, row.version, row.sealed) == value
    client.cookies.clear()
    register(client, "second@example.com")
    assert client.get("/api/my-ai").json()["connected"] == []
    assert client.post("/api/my-ai/groq/check").status_code == 404
    assert client.delete("/api/my-ai/groq").is_success
    client.cookies.clear()
    client.cookies.update(cookies)
    assert client.get("/api/my-ai").json()["connected"] == ["groq"]
    assert client.delete("/api/my-ai/groq").is_success
    assert client.get("/api/my-ai").json()["connected"] == []


@pytest.mark.parametrize("provider", ["gemini", "groq", "speechify", "openrouter"])
def test_personal_credentials_connect_validate_and_become_usable(client, monkeypatch, provider):
    calls = []

    async def verified(name, key):
        calls.append(name)

    monkeypatch.setattr(ai_settings, "validate", verified)
    register(client)
    response = client.put("/api/my-ai/" + provider, json={"key": "simulated-personal-key"})
    assert response.status_code == 200
    assert provider in client.get("/api/my-ai").json()["connected"]
    assert client.post("/api/my-ai/" + provider + "/check").status_code == 200
    assert calls == [provider, provider]
    with database.SessionLocal() as db:
        row = db.scalars(select(AiCredential)).one()
        assert row.sealed != "simulated-personal-key"
        credentials = {provider: (row.revision, row.version, row.sealed)}
        with actor(row.user_id, credentials):
            assert resources.personal(provider) == "simulated-personal-key"


def test_rejected_replacement_keeps_previous_personal_credential(client, monkeypatch):
    async def verified(name, key):
        if key == "simulated-invalid-key":
            raise HTTPException(422, "A chave é inválida ou foi revogada.")

    monkeypatch.setattr(ai_settings, "validate", verified)
    register(client)
    assert client.put("/api/my-ai/gemini", json={"key": "simulated-original-key"}).status_code == 200
    assert client.put("/api/my-ai/gemini", json={"key": "simulated-invalid-key"}).status_code == 422
    with database.SessionLocal() as db:
        row = db.scalars(select(AiCredential)).one()
        assert resources.unseal(row.user_id, row.provider, row.version, row.sealed) == "simulated-original-key"


def test_automatic_openrouter_authorization_is_removed(client):
    assert client.post("/api/my-ai/openrouter/start").status_code in (404, 405)
    assert client.get("/api/my-ai/openrouter/callback", follow_redirects=False).status_code == 404
    assert "/api/my-ai/openrouter/start" not in client.get("/openapi.json").json()["paths"]


@pytest.mark.parametrize("status,phrase", [(401,"revogada"),(403,"permissão"),(429,"cota"),(503,"indisponível")])
def test_provider_validation_errors(monkeypatch, status, phrase):
    async def get(self, url, **kwargs):
        return httpx.Response(status)
    monkeypatch.setattr(httpx.AsyncClient,"get",get)
    with pytest.raises(HTTPException) as failure:
        asyncio.run(ai_settings.validate("groq","simulated"))
    assert phrase in failure.value.detail


def test_routing_priority_and_revocation(monkeypatch, client):
    register(client)
    owner = None
    creds = {}
    with database.SessionLocal() as db:
        from app.models import User
        owner = db.scalar(select(User.id))
        for provider in ["groq","gemini","openrouter"]:
            version, sealed = resources.seal(owner, provider, "dummy-" + provider)
            creds[provider] = ("r", version, sealed)
            db.add(AiCredential(user_id=owner,provider=provider,version=version,sealed=sealed,revision="r"))
        db.commit()
    calls = []
    async def call(self, client, name, model, purpose, system, messages, json_mode, temperature, key, usage):
        calls.append(name)
        if name != "openrouter":
            raise ProviderError(401)
        assert model == "openrouter/free"
        return "ok"
    monkeypatch.setattr(Providers, "_call", call)
    with actor(owner,creds):
        assert asyncio.run(Providers().complete("test",[],purpose="generation")) == ("ok","openrouter")
    assert calls == ["gemini","groq","openrouter"]
    assert set(client.get("/api/my-ai").json()["disabled"]) == {"groq","gemini"}


@pytest.mark.parametrize("users", [1,5,10,50,100,150])
def test_atomic_capacity_burst(users, tmp_path, monkeypatch):
    url = os.getenv("MARAI_TEST_QUOTA_DB")
    if url:
        destination = make_url(url)
        assert destination.host == "127.0.0.1" and destination.database == "marai_quota_test"
        engine = create_engine(url, pool_size=12, max_overflow=0, pool_timeout=30)
    else:
        engine = create_engine("sqlite:///" + str(tmp_path / "quota.db"), connect_args={"timeout":30})
    AiCapacity.__table__.create(engine, checkfirst=True)
    factory = sessionmaker(engine)
    monkeypatch.setattr(database, "SessionLocal", factory)
    model = "simulated-" + str(users)
    limits = {"rpm":10,"concurrent":8,"per_user_concurrent":1}
    monkeypatch.setattr(settings, "ai_quota_limits", json.dumps({"limits":{"fake/unmapped/"+model:limits}}))
    gate = Barrier(users)
    def request(i):
        gate.wait(timeout=30)
        with actor(str(i)):
            try:
                with resources.reserve("fake", model, "dummy-" + str(i % 2), False, tokens=50) as usage:
                    usage["tokens"] = 4
                return True
            except resources.Exhausted:
                return False
    try:
        with ThreadPoolExecutor(max_workers=users) as threads:
            successes = sum(threads.map(request,range(users)))
        assert successes == min(8, users)
        bucket = sha256(f"fake/unmapped/{model}".encode()).hexdigest()
        with factory() as db:
            data = db.get(AiCapacity,bucket).value
            assert data["completed"] == successes and not data["leases"]
            assert data["tpm"][1] == 4 * successes
    finally:
        engine.dispose()


def test_group_capacity_priority_renewal_and_breaker(client, monkeypatch):
    instant = [1000]
    monkeypatch.setattr(resources, "time", lambda: instant[0])
    first, sibling, alternate = [(name, "simulated-" + key, False) for name, key in
                                 [("fake", "a"), ("fake", "b"), ("fake", "c")]]
    keys = {sha256(route[1].encode()).hexdigest(): group for route, group in
            ((first, "one"), (sibling, "one"), (alternate, "two"))}
    limits = {"rpm": 5, "concurrent": 3, "per_user_concurrent": 1}
    monkeypatch.setattr(settings, "ai_quota_limits", json.dumps({
        "groups": keys, "limits": {"fake/one/model": limits, "fake/two/model": limits}
    }))
    routes = [first, sibling, alternate]
    with actor("a"):
        with resources.reserve("fake","model",first[1],False):
            with pytest.raises(resources.Exhausted):
                with resources.reserve("fake","model",sibling[1],False):
                    pytest.fail("parallel user reservation")
            assert resources.rank_shared(routes, {"fake":"model"})[0] == alternate
        with pytest.raises(ProviderError):
            with resources.reserve("fake","model",first[1],False):
                raise ProviderError(429,120)
        with pytest.raises(resources.Exhausted) as closed:
            with resources.reserve("fake","model",sibling[1],False):
                pytest.fail("same organization must respect Retry-After")
        assert closed.value.delay == 120
        with resources.reserve("fake","model",alternate[1],False):
            pass
        instant[0] += 121
        with resources.reserve("fake","model",sibling[1],False):
            with actor("b"), pytest.raises(resources.Exhausted):
                with resources.reserve("fake","model",first[1],False):
                    pytest.fail("only one recovery probe per group")
        with resources.reserve("fake","model",first[1],False):
            pass


def test_rejected_request_stops_provider_switch(monkeypatch):
    monkeypatch.setattr(settings, "gemini_api_key", "simulated-a")
    monkeypatch.setattr(settings, "groq_api_key", "simulated-b")
    requests = []
    def respond(request):
        requests.append(1)
        return httpx.Response(200,json={"promptFeedback":{"blockReason":"SAFETY"}})
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            await Providers()._complete(client, "test", [], False, 0, "generation")
    with pytest.raises(HTTPException) as denied:
        asyncio.run(run())
    assert denied.value.status_code == 422
    assert requests == [1]


def test_openrouter_price_and_data_constraints():
    def respond(request):
        body = json.loads(request.content)
        assert body["model"] == "openrouter/free"
        assert body["provider"] == {"max_price":{"prompt":0,"completion":0},"data_collection":"deny"}
        assert "models" not in body and "plugins" not in body
        return httpx.Response(200,json={"choices":[{"message":{"content":"test"}}]})
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            return await Providers()._call(client,"openrouter","openrouter/free","generation","test",[],False,0,"simulated",{})
    assert asyncio.run(run()) == "test"


@pytest.mark.parametrize("model", ["openai/gpt-oss-120b", "openai/gpt-oss-20b"])
@pytest.mark.parametrize("purpose", ["generation", "moderation", "summary"])
def test_groq_gpt_oss_uses_supported_reasoning_parameters(model, purpose):
    json_mode = purpose == "moderation"
    answer = {"blocked": False} if json_mode else "Simulated approved answer"

    def respond(request):
        body = json.loads(request.content)
        # Simulate the documented GPT-OSS contract, not a permissive provider.
        if "reasoning_format" in body:
            return httpx.Response(400, json={"error": {"type": "invalid_request_error"}})
        assert body["model"] == model
        assert body["reasoning_effort"] == "low"
        assert body["include_reasoning"] is False
        assert body["messages"][0] == {"role": "system", "content": "simulated-system"}
        assert body["messages"][1]["content"] == "simulated-message"
        if json_mode:
            assert body["response_format"] == {"type": "json_object"}
        return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {
            "content": json.dumps(answer) if json_mode else answer,
        }}], "usage": {"prompt_tokens": 8, "completion_tokens": 5}})

    async def run():
        usage = {}
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            result = await Providers()._call(client, "groq", model, purpose, "simulated-system",
                [{"role": "user", "content": "simulated-message"}], json_mode, 0, "simulated-key", usage)
        assert usage["tokens"] == 13
        return result

    assert asyncio.run(run()) == answer


@pytest.mark.parametrize("status,expected", [(400, 503), (403, 403), (451, 403)])
def test_rejected_http_requests_do_not_bypass_provider_restrictions(monkeypatch, status, expected):
    monkeypatch.setattr(settings, "gemini_api_key", "simulated-a")
    monkeypatch.setattr(settings, "groq_api_key", "simulated-b")
    monkeypatch.setattr(settings, "generation_provider", "gemini")
    requests = []

    def respond(request):
        requests.append(request.url.host)
        return httpx.Response(status, json={"error": {"message": "private-provider-detail"}})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            await Providers()._complete(client, "test", [], False, 0, "generation")

    with pytest.raises(HTTPException) as error:
        asyncio.run(run())
    assert error.value.status_code == expected
    assert "private-provider-detail" not in str(error.value.detail)
    if status == 400:
        assert "configuração" in error.value.detail
    assert requests == ["generativelanguage.googleapis.com"]


def test_speechify_catalogue_pagination(monkeypatch):
    from app.services.speechify import VOICES
    ids = [v for _, m, f in VOICES.values() for v in (m, f)]
    async def get(self, url, *, params, headers):
        assert params["model"] == "simba-3.5"
        if "cursor" not in params:
            return httpx.Response(200,json={"has_more":True,"next_cursor":"next","voices":[]})
        return httpx.Response(200,json={"has_more":False,"voices":[{"id":v} for v in ids]})
    monkeypatch.setattr(httpx.AsyncClient,"get",get)
    asyncio.run(ai_settings.validate("speechify","simulated"))

def test_unknown_org_exhaustion_isolated_from_unrelated_users(client):
    with actor("first"):
        with pytest.raises(ProviderError):
            with resources.reserve("fake","mock","sample-1",False):
                raise ProviderError(429, 300)
        with pytest.raises(resources.Exhausted):
            with resources.reserve("fake","mock","sample-2",False):
                pytest.fail("no in-request key rotation across unknown quotas")
    with actor("other"):
        with resources.reserve("fake","mock","sample-2",False):
            pass
    with actor("first"):
        with pytest.raises(resources.Exhausted):
            with resources.reserve("fake","mock","sample-1",False):
                pytest.fail("original cooldown persists")

def test_operation_guard_is_cross_request_and_user_scoped(client, monkeypatch):
    instant = [1000]
    monkeypatch.setattr(resources, "time", lambda: instant[0])
    with actor("owner"), resources.exclusive_operation("speech/message/1"):
        with actor("owner"), pytest.raises(HTTPException) as duplicate:
            with resources.exclusive_operation("speech/message/1"):
                pytest.fail("duplicate")
        assert duplicate.value.status_code == 409
        with actor("other"), resources.exclusive_operation("speech/message/1"):
            pass
        instant[0] += 181
        with actor("owner"), resources.exclusive_operation("speech/message/1"):
            pass
    with actor("owner"), resources.exclusive_operation("speech/message/1"):
        pass
