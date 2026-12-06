"""Authenticated personal AI configuration. Provider secrets are write-only."""
import asyncio
import base64
from datetime import timedelta
from hashlib import sha256
import secrets
import json
from time import time
from typing import Literal
from urllib.parse import urlencode, urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, SecretStr
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session as DB

from ..config import IS_WORKER, settings
from ..database import get_db
from ..models import AiCapacity, AiCredential, AiGrant, Session, User, now, uid
from ..security import current_user, rate_limit, session_digest
from ..services.ai_resources import cryptor, quota_identity, seal, unseal

router = APIRouter(prefix="/api/my-ai")
Provider = Literal["gemini", "groq", "speechify", "openrouter"]


class SecretInput(BaseModel):
    key: SecretStr


def live(db, owner, digest):
    session = db.scalar(select(Session).join(User).where(Session.token_hash == digest, Session.user_id == owner,
        Session.expires_at > func.now(), User.email_verified_at.is_not(None)).with_for_update())
    if session is None:
        raise HTTPException(401, "Entre novamente para continuar.")


def save(db, owner, digest, provider, key):
    live(db, owner, digest)
    version, encrypted = seal(owner, provider, key)
    values = dict(version=version, sealed=encrypted, revision=uid(), disabled=False)
    db.execute(insert(AiCredential).values(user_id=owner, provider=provider, **values)
               .on_conflict_do_update(index_elements=["user_id", "provider"], set_=values))
    db.commit()


@router.get("")
async def status(user: User = Depends(current_user), db: DB = Depends(get_db)):
    rows = list(db.scalars(select(AiCredential).where(
        AiCredential.user_id == user.id, func.now().is_not(None)))) if settings.ai_keyring else []
    disabled = {r.provider for r in rows if r.disabled}
    own = {r.provider: unseal(user.id, r.provider, r.version, r.sealed) for r in rows if not r.disabled}
    enabled = {"gemini": settings.personal_gemini_enabled, "speechify": settings.personal_speechify_enabled}
    config = json.loads(settings.ai_quota_limits)
    services = {
        "chat": [("gemini", settings.gemini_model), ("groq", settings.groq_model), ("openrouter", "openrouter/free")],
        "transcription": [("groq", settings.groq_stt_model)], "voice": [("speechify", "simba-3.5")],
    }
    entries = []
    for service, choices in services.items():
        for individual in (True, False):
            for provider, model in choices:
                if individual and not enabled.get(provider, True):
                    continue
                if not individual and IS_WORKER and provider != "openrouter" and model not in settings.ai_shared_models.get(provider, []):
                    continue
                key = own.get(provider) if individual else getattr(settings, provider + "_api_key")
                if key:
                    entries.append((service, provider if individual else "shared", *quota_identity(provider, model, key, config)))
    buckets = {entry[2] for entry in entries}
    states = dict(db.execute(select(AiCapacity.bucket, AiCapacity.value).where(
        AiCapacity.bucket.in_(buckets), func.now().is_not(None))).all()) if buckets else {}
    selected = {}
    instant = int(time())
    for service, label, bucket, fingerprint, limits in entries:
        data = states.get(bucket, {})
        cooldown = max(data.get("retry_at", 0), data.get("keys", {}).get(fingerprint, {}).get("retry_at", 0))
        margin = 1 - settings.ai_shared_margin if label == "shared" else 1
        full = any(data.get(name, [0, 0])[0] + window > instant and data[name][1] >= int(limit * margin)
                   for name, window in (("rpm",60),("tpm",60),("rpd",86400),("tpd",86400),("characters",86400))
                   if (limit := limits.get(name)) is not None and name in data)
        if cooldown <= instant and not full:
            selected.setdefault(service, label)
    return {"speechify": enabled["speechify"], "enabled": bool(settings.ai_keyring), "gemini": enabled["gemini"],
            "oauth": bool(settings.ai_public_origin and settings.ai_keyring), "connected": [r.provider for r in rows],
            "disabled": sorted(disabled), "selected": selected,
            "shared_chat": any(e[:2] == ("chat","shared") for e in entries),
            "shared_voice": any(e[:2] == ("voice","shared") for e in entries),
            "shared_transcription": any(e[:2] == ("transcription","shared") for e in entries)}


async def validate(provider, key):
    urls = {"groq": "https://api.groq.com/openai/v1/models", "speechify": "https://api.speechify.ai/v1/voices",
            "gemini": f"https://generativelanguage.googleapis.com/v1beta/models/{settings.gemini_model}",
            "openrouter": "https://openrouter.ai/api/v1/key"}
    headers = {"x-goog-api-key": key} if provider == "gemini" else {"Authorization": "Bearer " + key}
    async def fetch(client, url, **options):
        response = await client.get(url, headers=headers, **options)
        if response.status_code == 200:
            return response.json()
        details = {401: "A chave é inválida ou foi revogada.", 403: "A conta não tem permissão.",
                   402: "O plano não oferece este recurso ou o saldo acabou.", 404: "Modelo indisponível.",
                   429: "A cota foi atingida. Verifique novamente após a renovação."}
        if provider == "gemini" and response.status_code == 400:
            reasons = response.json().get("error", {}).get("details", [])
            if any(d.get("reason") == "API_KEY_INVALID" for d in reasons):
                raise HTTPException(422, details[401])
        raise HTTPException(422 if response.status_code in details else 503,
                            details.get(response.status_code, "Serviço temporariamente indisponível."))

    try:
        async with asyncio.timeout(12), httpx.AsyncClient(timeout=8, follow_redirects=False) as client:
            if provider == "gemini":
                for model in dict.fromkeys(filter(None, (settings.gemini_model, settings.gemini_moderation_model,
                                                         settings.gemini_summary_model))):
                    payload = await fetch(client, f"https://generativelanguage.googleapis.com/v1beta/models/{model}")
                    if "generateContent" not in payload.get("supportedGenerationMethods", []):
                        raise HTTPException(422, "O modelo de conversa está indisponível.")
            elif provider == "speechify":
                from ..services.speechify import VOICES
                missing = {voice for _, male, female in VOICES.values() for voice in (male, female)}
                options = {"model": "simba-3.5", "type": "shared", "limit": 200}
                for _ in range(10):
                    page = await fetch(client, urls[provider], params=options)
                    voices = page if isinstance(page, list) else page["voices"]
                    missing.difference_update(v["id"] for v in voices)
                    if not missing:
                        return
                    if isinstance(page, list) or not page.get("has_more"):
                        raise HTTPException(422, "Algumas vozes dos personagens estão indisponíveis para esta conta.")
                    cursor = page.get("next_cursor")
                    if not cursor or cursor == options.get("cursor"):
                        break
                    options["cursor"] = cursor
                raise HTTPException(503, "Não foi possível verificar todas as vozes agora.")
            else:
                payload = await fetch(client, urls[provider])
                if provider == "groq":
                    models = {m["id"] for m in payload["data"] if m.get("active", True)}
                    required = {settings.groq_model, settings.groq_stt_model, settings.groq_moderation_model or settings.groq_model,
                                settings.groq_summary_model or settings.groq_model}
                    if not required <= models:
                        raise HTTPException(422, "O modelo de conversa ou transcrição está indisponível.")
                elif not isinstance(payload.get("data"), dict):
                    raise HTTPException(503, "Não foi possível verificar esta conexão agora.")
    except (httpx.HTTPError, TimeoutError, ValueError, TypeError, KeyError, AttributeError):
        raise HTTPException(503, "Não foi possível verificar a conexão agora.") from None


@router.put("/{provider}")
async def connect(provider: Literal["groq","gemini","speechify"], data: SecretInput, request: Request,
                  user: User = Depends(current_user), db: DB = Depends(get_db)):
    owner, digest = user.id, session_digest(request)
    db.rollback()
    cryptor(settings.ai_key_version)
    if provider == "speechify" and not settings.personal_speechify_enabled:
        raise HTTPException(403, "A conexão pessoal de voz está indisponível.")
    if provider == "gemini" and not settings.personal_gemini_enabled:
        raise HTTPException(403, "O Gemini pessoal está indisponível.")
    rate_limit("ai-connect:" + owner, 8)
    key = data.key.get_secret_value().strip()
    if not (8 <= len(key) <= 1024 and key.isascii() and key.isprintable() and " " not in key):
        raise HTTPException(422, "Confira a chave.")
    await validate(provider, key)
    save(db, owner, digest, provider, key)
    return {"ok": True}


@router.post("/{provider}/check")
async def check(provider: Provider, request: Request, user: User = Depends(current_user), db: DB = Depends(get_db)):
    if provider == "speechify" and not settings.personal_speechify_enabled:
        raise HTTPException(403, "A conexão pessoal de voz está indisponível.")
    if provider == "gemini" and not settings.personal_gemini_enabled:
        raise HTTPException(403, "O Gemini pessoal está indisponível.")
    row = db.scalar(select(AiCredential).where(AiCredential.user_id == user.id, AiCredential.provider == provider, func.now().is_not(None)))
    if not row:
        raise HTTPException(404, "Conecte sua conta primeiro.")
    rate_limit("ai-check:" + user.id, 12)
    owner, revision = user.id, row.revision
    key = unseal(owner, provider, row.version, row.sealed)
    db.rollback()
    await validate(provider, key)
    live(db, owner, session_digest(request))
    matched = db.execute(update(AiCredential).where(AiCredential.user_id == owner, AiCredential.provider == provider,
        AiCredential.revision == revision).values(disabled=False))
    if not matched.rowcount:
        raise HTTPException(409, "A conexão mudou durante a verificação.")
    db.commit()
    return {"ok": True}


@router.delete("/{provider}")
async def disconnect(provider: Provider, request: Request, user: User = Depends(current_user), db: DB = Depends(get_db)):
    live(db, user.id, session_digest(request))
    db.execute(delete(AiCredential).where(AiCredential.user_id == user.id, AiCredential.provider == provider))
    if provider == "openrouter":
        db.execute(delete(AiGrant).where(AiGrant.session_hash.in_(select(Session.token_hash).where(Session.user_id == user.id))))
    db.commit()
    return {"ok": True}


@router.post("/openrouter/start")
async def start(request: Request, user: User = Depends(current_user), db: DB = Depends(get_db)):
    origin = urlsplit(settings.ai_public_origin)
    if origin.scheme != "https" or not origin.hostname or origin.username or origin.password or origin.path not in ("","/") or origin.query or origin.fragment:
        raise HTTPException(503, "A conexão automática está indisponível.")
    digest = session_digest(request)
    live(db, user.id, digest)
    state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(48)
    version, ciphertext = seal(digest, "pkce", verifier)
    values = dict(state_hash=sha256(state.encode()).hexdigest(), verifier=ciphertext,
                  version=version, expires_at=now()+timedelta(minutes=10))
    db.execute(insert(AiGrant).values(session_hash=digest, **values).on_conflict_do_update(index_elements=["session_hash"], set_=values))
    db.commit()
    query = urlencode({"callback_url": settings.ai_public_origin.rstrip("/")+"/api/my-ai/openrouter/callback",
                       "code_challenge_method": "S256", "key_label": "Marai", "state": state,
                       "code_challenge": base64.urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")})
    return {"url": "https://openrouter.ai/auth?" + query}


@router.get("/openrouter/callback")
async def callback(request: Request, state: str = "", code: str = "", user: User = Depends(current_user), db: DB = Depends(get_db)):
    owner, digest = user.id, session_digest(request)
    redirect = lambda result: RedirectResponse("/?my_ai="+result, status_code=303, headers={"Referrer-Policy":"no-referrer","Cache-Control":"no-store"})
    if not code or len(code)>2048 or not state or len(state)>128:
        return redirect("cancelled")
    claim = secrets.token_hex(32)
    grant = db.execute(update(AiGrant).where(AiGrant.session_hash == digest, AiGrant.expires_at > func.now(),
        AiGrant.state_hash == sha256(state.encode()).hexdigest()).values(state_hash=claim).returning(AiGrant.version, AiGrant.verifier)).first()
    if not grant:
        return redirect("expired")
    verifier = unseal(digest, "pkce", *grant)
    db.commit()
    try:
        async with httpx.AsyncClient(timeout=10, follow_redirects=False) as client:
            response = await client.post("https://openrouter.ai/api/v1/auth/keys", json={
                "code":code,"code_verifier":verifier,"code_challenge_method":"S256"})
        response.raise_for_status()
        key = response.json()["key"]
        if not isinstance(key,str) or not key:
            return redirect("failed")
        try:
            await validate("openrouter", key)
        except HTTPException:
            return redirect("failed")
        live(db, owner, digest)
        if not db.execute(delete(AiGrant).where(AiGrant.session_hash == digest, AiGrant.state_hash == claim)).rowcount:
            return redirect("expired")
        save(db, owner, digest, "openrouter", key)
    except (KeyError, TypeError, ValueError, httpx.HTTPError):
        return redirect("failed")
    return redirect("connected")
