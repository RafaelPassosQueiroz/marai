import asyncio
import json
from collections import OrderedDict

import httpx
import pytest
import respx

from app.config import settings
from app.services import providers, translation
from app.services.safety import REFUSALS
from app.services.translation import ENDPOINT, LIMIT_MESSAGE, TranslationError
from conftest import register, character, conversation


@pytest.fixture(autouse=True)
def deepl_settings(monkeypatch):
    monkeypatch.setattr(settings, "deepl_api_key", "test-deepl-key")
    monkeypatch.setattr(translation, "_recent_translations", OrderedDict())
    monkeypatch.setattr(translation, "_pending_translations", set())


def success(text="Good morning"):
    return httpx.Response(200, json={"translations": [{"text": text}]})


def test_translation_requires_login(client):
    assert client.post("/api/translate", json={"text": "bom dia", "source": "pt-BR", "target": "en"}).status_code == 401


@respx.mock
def test_translation_is_independent_and_leaves_conversation_unchanged(client, ai, monkeypatch):
    register(client)
    conv = conversation(client, character(client))
    before = client.get(f"/api/conversations/{conv['id']}").json()
    async def no_ai(*args, **kwargs):
        raise AssertionError("Translation must not call an AI")
    monkeypatch.setattr(providers.providers, "complete", no_ai)
    monkeypatch.setattr(providers.providers, "json", no_ai)
    upstream = respx.post(ENDPOINT).mock(return_value=success())
    response = client.post("/api/translate", json={"text": "bom dia", "source": "pt-BR", "target": "en"})
    assert response.status_code == 200
    assert response.json() == {
        "translated_text": "Good morning", "source": "pt-BR", "target": "en", "provider": "DeepL",
    }
    assert upstream.call_count == 1
    request = upstream.calls[0].request
    assert request.url == "https://api-free.deepl.com/v2/translate"
    assert request.headers["Authorization"] == "DeepL-Auth-Key test-deepl-key"
    assert json.loads(request.content) == {"text": ["bom dia"], "source_lang": "PT", "target_lang": "EN-US"}
    assert "test-deepl-key" not in response.text
    assert "test-deepl-key" not in client.get("/api/config").text
    assert client.get(f"/api/conversations/{conv['id']}").json() == before
    assert ai == []


@pytest.mark.parametrize("source,target,source_code,target_code", [
    ("en", "pt-BR", "EN", "PT-BR"),
    ("zh-CN", "pt-BR", "ZH", "PT-BR"),
    ("pt-BR", "zh-CN", "PT", "ZH-HANS"),
    ("hi", "pt-BR", "HI", "PT-BR"),
    ("pt-BR", "hi", "PT", "HI"),
])
@respx.mock
def test_language_variants_are_mapped_and_plain_text_is_preserved(client, source, target, source_code, target_code):
    register(client)
    upstream = respx.post(ENDPOINT).mock(return_value=success("literal &lt;"))
    response = client.post("/api/translate", json={"text": "Texto", "source": source, "target": target})
    assert response.json()["translated_text"] == "literal &lt;"
    body = json.loads(upstream.calls[0].request.content)
    assert (body["source_lang"], body["target_lang"]) == (source_code, target_code)


@respx.mock
def test_exact_500_utf8_bytes_allowed_and_overflow_blocked_before_provider(client):
    register(client)
    upstream = respx.post(ENDPOINT).mock(return_value=success("hello"))
    assert client.post("/api/translate", json={"text": "é" * 250, "source": "pt-BR", "target": "en"}).status_code == 200
    response = client.post("/api/translate", json={"text": "é" * 251, "source": "pt-BR", "target": "en"})
    assert response.status_code == 422
    assert "500 bytes" in response.json()["detail"]
    assert upstream.call_count == 1


@pytest.mark.parametrize("payload", [
    {"text": " ", "source": "pt-BR", "target": "en"},
    {"text": "oi", "source": "en", "target": "en"},
    {"text": "oi", "source": "invalid", "target": "en"},
    {"text": "fuck", "source": "en", "target": "pt-BR"},
])
@respx.mock
def test_invalid_or_forbidden_input_never_leaves_backend(client, payload):
    register(client)
    upstream = respx.post(ENDPOINT).mock(return_value=success())
    assert client.post("/api/translate", json=payload).status_code == 422
    assert not upstream.called


@pytest.mark.parametrize("provider_response,expected,message", [
    (httpx.Response(429), 429, "muitas consultas"),
    (httpx.Response(456), 456, LIMIT_MESSAGE),
    (httpx.Response(503), 503, "indisponível"),
    (httpx.Response(403, json={"message": "invalid test-deepl-key"}), 503, "recusou a credencial"),
    (httpx.Response(400), 422, "Confira os idiomas"),
    (httpx.Response(200, json={"translations": []}), 502, "não retornou uma tradução"),
    (httpx.Response(200, content="unexpected"), 502, "resposta inesperada"),
    (httpx.Response(307, headers={"Location": "https://api.deepl.com/v2/translate"}), 502, "resposta inesperada"),
    (success("fuck"), 422, REFUSALS["pt"]),
])
@respx.mock
def test_provider_errors_have_friendly_messages_without_retry(client, provider_response, expected, message):
    register(client)
    upstream = respx.post(ENDPOINT).mock(return_value=provider_response)
    response = client.post("/api/translate", json={"text": "bom dia", "source": "pt-BR", "target": "en"})
    assert response.status_code == expected
    assert message in response.json()["detail"]
    assert "test-deepl-key" not in response.text
    assert upstream.call_count == 1


@pytest.mark.parametrize("key,message", [("  ", "ainda não foi configurado"), ("chave inválida", "recusou a credencial")])
@respx.mock
def test_missing_or_malformed_credentials_do_not_call_provider(client, monkeypatch, key, message):
    register(client)
    monkeypatch.setattr(settings, "deepl_api_key", key)
    upstream = respx.post(ENDPOINT).mock(return_value=success())
    response = client.post("/api/translate", json={"text": "bom dia", "source": "pt-BR", "target": "en"})
    assert response.status_code == 503
    assert message in response.json()["detail"]
    assert not upstream.called


@pytest.mark.parametrize("error,status", [(httpx.ReadTimeout("timeout"), 504), (httpx.ConnectError("offline"), 503)])
@respx.mock
def test_network_failures_do_not_retry_or_call_other_providers(client, error, status):
    register(client)
    upstream = respx.post(ENDPOINT).mock(side_effect=[error, success()])
    payload = {"text": "bom dia", "source": "pt-BR", "target": "en"}
    assert client.post("/api/translate", json=payload).status_code == status
    assert upstream.call_count == 1
    assert client.post("/api/translate", json=payload).status_code == 200
    assert upstream.call_count == 2


@respx.mock
def test_cache_reuses_trimmed_text_only_for_same_user_until_expiration(client, monkeypatch):
    now = 1_000
    monkeypatch.setattr(translation, "monotonic", lambda: now)
    register(client)
    upstream = respx.post(ENDPOINT).mock(return_value=success())
    payload = {"text": "bom dia", "source": "pt-BR", "target": "en"}
    original = client.post("/api/translate", json=payload)
    assert original.status_code == 200
    repeated = client.post("/api/translate", json={**payload, "text": "  bom dia  "})
    assert repeated.json() == original.json()
    assert upstream.call_count == 1

    now += translation.CACHE_TTL_SECONDS
    assert client.post("/api/translate", json=payload).status_code == 200
    assert upstream.call_count == 2
    register(client, "other@example.com")
    assert client.post("/api/translate", json=payload).status_code == 200
    assert upstream.call_count == 3


@pytest.mark.asyncio
@respx.mock
async def test_concurrent_identical_translation_only_calls_provider_once():
    started, release = asyncio.Event(), asyncio.Event()

    async def delayed_translation(request):
        started.set()
        await release.wait()
        return success()

    upstream = respx.post(ENDPOINT).mock(side_effect=delayed_translation)
    first = asyncio.create_task(translation.translate("bom dia", "pt-BR", "en", user_id="user"))
    try:
        await asyncio.wait_for(started.wait(), timeout=2)
        with pytest.raises(TranslationError) as failure:
            await translation.translate("bom dia", "pt-BR", "en", user_id="user")
        assert failure.value.status == 409
    finally:
        release.set()
        result = await first
    assert result["translated_text"] == "Good morning"
    assert upstream.call_count == 1
