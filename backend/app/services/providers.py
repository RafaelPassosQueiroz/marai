"""Request-scoped provider connections and per-model failover."""

import asyncio
from contextlib import asynccontextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
from math import ceil
from time import monotonic

import httpx
from fastapi import HTTPException

from ..config import settings
from .ai_resources import has_context, personal, ranked_shared, capacity as reserve, Exhausted
from hashlib import sha256
from ..diagnostics import count, stage, ai_attempt


_CLIENT = ContextVar("llm_client", default=None)
_AUDIO = ContextVar("llm_audio", default=None)
_OUTPUT_TOKENS = {
    "general": (1800, 2200),
    "moderation": (256, 768),
    "generation": (768, 1280),
    "summary": (1800, 2200),
    "turn": (3000, 3200),
}


@asynccontextmanager
async def provider_session():
    # Reuse connections only across calls belonging to this request. The
    # Worker transport and its response streams belong to the request's I/O context.
    async with httpx.AsyncClient(follow_redirects=False) as client:
        token = _CLIENT.set(client)
        try:
            yield
        finally:
            _CLIENT.reset(token)


def retry_after(value):
    if not value:
        return 0
    try:
        return max(0, int(value))
    except ValueError:
        try:
            return max(0, int((parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds()))
        except (TypeError, ValueError, OverflowError):
            return 0


class ProviderError(Exception):
    def __init__(self, status, delay=0):
        self.status = status
        self.delay = delay


class AudioFallback(HTTPException):
    def __init__(self):
        super().__init__(503, "Não há uma rota de áudio direto disponível.")


class Providers:
    def __init__(self):
        self.unavailable_until = {}
        self.probing = set()

    def _models(self, purpose):
        suffix = f"_{purpose}_model"
        return {
            name: getattr(settings, name + suffix, "") or getattr(settings, name + "_model")
            for name in ("gemini", "groq")
        }

    def moderation_configuration(self):
        return [settings.moderation_provider, self._models("moderation"), _OUTPUT_TOKENS["moderation"],
                bool(settings.gemini_api_key), bool(settings.groq_api_key), bool(settings.openrouter_api_key),
                [name for name in ("gemini", "groq", "openrouter") if personal(name)]]

    async def _call(self, client, name, model, purpose, system, messages, json_mode, temperature, credential, usage_record):
        timeout = settings.llm_attempt_seconds
        options = {"timeout": httpx.Timeout(timeout, connect=min(timeout, 8))}
        if name == "gemini":
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            headers = {"x-goog-api-key": credential}
            generation = {"temperature": temperature, "maxOutputTokens": _OUTPUT_TOKENS[purpose][0]}
            if json_mode:
                generation["responseMimeType"] = "application/json"
            if purpose in ("moderation", "turn") and model == "gemini-3.5-flash-lite":
                generation["thinkingConfig"] = {"thinkingLevel": "MINIMAL"}
            body = {
                "systemInstruction": {"parts": [{"text": system}]},
                "contents": [
                    {"role": "model" if m["role"] == "assistant" else "user", "parts": [{"text": m["content"]}]}
                    for m in messages
                ],
                "generationConfig": generation,
            }
            if (audio := _AUDIO.get()) is not None:
                body["contents"][-1]["parts"].append({"inlineData": {k: audio[k] for k in ("mimeType", "data")}})
        else:
            url = "https://api.groq.com/openai/v1/chat/completions"
            headers = {"Authorization": f"Bearer {credential}"}
            body = {
                "model": model,
                "messages": [{"role": "system", "content": system}, *messages],
                "temperature": temperature,
                "max_completion_tokens": _OUTPUT_TOKENS[purpose][1],
            }
            if name == "openrouter":
                url = "https://openrouter.ai/api/v1/chat/completions"
                body["provider"] = {"max_price": {"prompt": 0, "completion": 0}, "data_collection": "deny"}
            if name == "groq" and model in ("openai/gpt-oss-120b", "openai/gpt-oss-20b"):
                body.update(reasoning_effort="low", include_reasoning=False)
            if json_mode:
                body["response_format"] = {"type": "json_object"}

        metric = f"{purpose}.{name}"
        count(f"calls.{metric}")
        with stage(metric):
            async with asyncio.timeout(timeout):
                response = await client.post(url, headers=headers, json=body, **options)
        count("external_request_bytes", int(response.request.headers.get("content-length", 0)))
        count("external_response_bytes", len(response.content))
        if response.status_code != 200:
            raise ProviderError(response.status_code, retry_after(response.headers.get("Retry-After")))
        try:
            payload = response.json()
            embedded_error = payload.get("error")
            if isinstance(embedded_error, dict) and embedded_error.get("code") in (400, 403, 451):
                raise HTTPException(422, "Esta solicitação foi recusada.")
            if name == "gemini":
                if payload.get("promptFeedback", {}).get("blockReason"):
                    raise HTTPException(422, "Esta solicitação foi bloqueada.")
                candidate = payload["candidates"][0]
                if candidate.get("finishReason", "STOP") not in ("STOP", "MAX_TOKENS"):
                    # New provider refusal reasons must not trigger failover.
                    raise HTTPException(422, "Esta solicitação foi bloqueada.")
                if candidate.get("finishReason", "STOP") != "STOP":
                    raise ValueError("Incomplete response")
                result = "".join(p.get("text", "") for p in candidate["content"]["parts"] if not p.get("thought")).strip()
                usage = payload.get("usageMetadata") or {}
                if isinstance(usage.get('cachedContentTokenCount'), int):
                    count('tokens.' + metric + '.cached', usage['cachedContentTokenCount'])
                tokens = (usage.get("promptTokenCount"), usage.get("candidatesTokenCount"), usage.get("thoughtsTokenCount"))
            else:
                candidate = payload["choices"][0]
                if candidate.get("finish_reason") == "content_filter":
                    raise HTTPException(422, "Esta solicitação foi bloqueada.")
                if candidate.get("finish_reason", "stop") != "stop":
                    raise ValueError("Incomplete response")
                result = candidate["message"]["content"].strip()
                usage = payload.get("usage") or {}
                tokens = (usage.get("prompt_tokens"), usage.get("completion_tokens"),
                          (usage.get("completion_tokens_details") or {}).get("reasoning_tokens"))
            for kind, number in zip(("input", "output", "reasoning"), tokens):
                if isinstance(number, int):
                    count(f"tokens.{metric}.{kind}", number)
            if all(isinstance(v, int) for v in tokens[:2]):
                usage_record["tokens"] = sum(tokens[:2]) + (tokens[2] or 0 if name == "gemini" else 0)
            if not result:
                raise ValueError("Empty response")
            if json_mode:
                result = json.loads(result.removeprefix("```json").removesuffix("```").strip())
                if not isinstance(result, dict):
                    raise ValueError("Expected JSON object")
            return result
        except (KeyError, IndexError, TypeError, ValueError, AttributeError):
            raise ProviderError(502) from None

    async def _complete(self, client, system, messages, json_mode, temperature, purpose):
        preferred = getattr(settings, f"{purpose}_provider", settings.generation_provider)
        other = "groq" if preferred == "gemini" else "gemini"
        models = self._models("generation" if purpose == "turn" else purpose)
        quota_delays = []
        attempted = 0
        considered = 0
        models["openrouter"] = "openrouter/free"
        audio_only = _AUDIO.get() is not None
        if audio_only and models["gemini"] not in settings.multimodal_audio_models:
            raise AudioFallback()
        personal_names = ("gemini",) if audio_only else ("gemini", "groq", "openrouter")
        routes = [(name, credential, True) for name in personal_names
                  if (credential := personal(name))]
        own_keys = {key for _, key, _ in routes}
        shared_names = ("gemini",) if audio_only else (preferred, other, "openrouter")
        shared = [(name, key, False) for name in shared_names
                  if (key := getattr(settings, name + "_api_key")) and key not in own_keys]
        async def choices():
            for route in routes:
                yield route
            if audio_only and (personal("groq") or personal("openrouter")):
                # Keep personal text-provider priority. Transcribe once rather
                # than spending shared Gemini capacity ahead of a personal key.
                return
            for route in await ranked_shared(shared, models):
                yield route
        estimate = sum(len(m["content"].encode()) + 8 for m in messages) + len(system.encode()) + max(_OUTPUT_TOKENS[purpose])
        if (audio := _AUDIO.get()) is not None:
            estimate += ceil(audio["seconds"] * 32)
        async for name, credential, individual in choices():
            if _AUDIO.get() is not None and (name != "gemini" or models[name] not in settings.multimodal_audio_models):
                continue
            considered += 1
            key = (name, models[name], sha256(credential.encode()).digest())
            until, previous_status = self.unavailable_until.get(key, (0, 0))
            remaining = until - monotonic()
            if remaining > 0 or key in self.probing:
                count(f"circuit_open.{name}")
                if remaining > 0 and previous_status == 429:
                    quota_delays.append(ceil(remaining))
                continue
            if until:
                self.probing.add(key)
            try:
                async with reserve(name, models[name], credential, individual, tokens=estimate) as usage_record:
                    with ai_attempt(name, purpose, fallback=attempted > 0 or considered > 1):
                        attempted += 1
                        result = await self._call(client, name, models[name], purpose, system, messages, json_mode, temperature, credential, usage_record)
                self.unavailable_until.pop(key, None)
                count(f"selected.{purpose}.{name}")
                return result, name
            except Exhausted as busy:
                quota_delays.append(busy.delay)
            except (ProviderError, httpx.HTTPError, TimeoutError) as failure:
                status = failure.status if isinstance(failure, ProviderError) else 503
                delay = failure.delay if isinstance(failure, ProviderError) else 0
                count(f"failures.{purpose}.{name}.{status}")
                if _AUDIO.get() is not None and (isinstance(failure, (httpx.HTTPError, TimeoutError)) or status == 502):
                    # Delivery may already have reached the model. Do not send
                    # the same audio through STT + generation after an unknown outcome.
                    raise HTTPException(503, "O envio foi interrompido. Sua gravação pode ser enviada novamente.") from None
                if status == 400:
                    # A malformed provider request is not a content moderation
                    # decision. Fail closed without retrying it through another API.
                    raise HTTPException(503, "Não foi possível processar a solicitação com a configuração atual da IA.") from None
                if status in (403, 451):
                    raise HTTPException(403, "O serviço recusou esta solicitação.") from None
                if individual and isinstance(failure, (TimeoutError, httpx.ReadTimeout, httpx.ReadError)):
                    raise HTTPException(503, "A resposta foi interrompida. Tente novamente.") from None
                if status == 429:
                    delay = delay or settings.gemini_cooldown_seconds
                    if delay:
                        quota_delays.append(delay)
                elif status in (400, 401, 403, 404):
                    delay = settings.gemini_cooldown_seconds
                elif status == 408 or status >= 500:
                    delay = delay or min(30, settings.gemini_cooldown_seconds)
                if delay and not has_context():
                    self.unavailable_until[key] = (monotonic() + delay, status)
            finally:
                self.probing.discard(key)
            if name == preferred:
                count(f"fallback.{purpose}")
        if _AUDIO.get() is not None:
            raise AudioFallback()
        if quota_delays:
            raise HTTPException(503, "Os provedores de IA estão no limite de uso. Aguarde e tente novamente.",
                                headers={"Retry-After": str(min(quota_delays))})
        raise HTTPException(503, "A IA está indisponível. Verifique as credenciais e a conexão e tente novamente.")

    async def complete(self, system, messages, json_mode=False, temperature=0.85, *, purpose="general"):
        client = _CLIENT.get()
        if client is not None:
            return await self._complete(client, system, messages, json_mode, temperature, purpose)
        async with provider_session():
            return await self._complete(_CLIENT.get(), system, messages, json_mode, temperature, purpose)

    async def json(self, system, messages, *, temperature=0.85, purpose="general"):
        return await self.complete(system + "\nReturn ONLY a valid JSON object.", messages, True, temperature, purpose=purpose)

    async def audio_json(self, system, messages, audio):
        token = _AUDIO.set(audio)
        try:
            return await self.json(system, messages, purpose="turn")
        finally:
            _AUDIO.reset(token)


providers = Providers()
