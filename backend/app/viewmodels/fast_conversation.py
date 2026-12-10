"""Journal-first conversation: one multimodal decision, asynchronous SQL save."""
import asyncio
from hashlib import sha256
import json

from fastapi import HTTPException

from ..config import settings
from ..diagnostics import clock, elapsed, stage, count
from ..models import uid, now
from ..repositories import own_conversation
from ..security import rate_limit
from ..services.combined_turn import generate
from ..services.conversation_journal import ensure_journal, journal
from ..services.providers import AudioFallback, provider_session
from ..services.safety import combined_speech_approval
from .conversation import _session_valid, submit_turn


async def fast_turn(cid, data, user, db, scope, session_hash, audio=None):
    owner = user.id
    preparing = clock()
    digest = sha256(json.dumps([data.action, data.text], ensure_ascii=False).encode())
    if audio:
        digest.update(audio[0]); digest.update(audio[1].encode())
    token = uid()
    elapsed('audio.fingerprint' if audio else 'context.prepare', preparing)
    db.rollback()
    loading = clock()
    claim = await journal(scope, cid, owner, "claim", request_id=data.request_id,
                          hash=digest.hexdigest(), version=data.expected_version, token=token)
    if claim.get("missing"):
        conv = own_conversation(db, user, cid)
        db.expunge(conv)
        initial = await ensure_journal(scope, db, conv, owner)
        if initial.get("legacy_memory"):
            elapsed('context.load', loading)
            if audio is not None:
                count('audio_transcription_fallback')
                from ..services.voice import transcribe
                data = data.model_copy(update={"text": await transcribe(audio[0], audio[2], audio[1], conv.language)})
            return await submit_turn(cid, data, user, db, scope, session_hash, incremental=True)
        claim = await journal(scope, cid, owner, "claim", request_id=data.request_id,
                              hash=digest.hexdigest(), version=data.expected_version, token=token)
    if claim.get("completed"):
        elapsed('context.load', loading)
        count('interaction_reused')
        return claim["view"]
    state = claim["state"]
    elapsed('context.load', loading)
    messages = state["messages"]
    last = messages[-1] if messages else None
    completed = False
    try:
        rate_limit(f"turn:{owner}", 25, 60)
        if data.action == "start" and last:
            raise HTTPException(409, "Esta conversa já foi iniciada.")
        if data.action == "message" and not data.text.strip() and audio is None:
            raise HTTPException(422, "Sua mensagem está vazia.")
        if data.action == "regenerate" and (not last or last["role"] != "assistant"):
            raise HTTPException(409, "Não há uma resposta disponível para substituir.")
        if last and last["provider"] == "safety" and data.action in ("regenerate", "topic"):
            return (await journal(scope, cid, owner, "head"))["view"]
        async with asyncio.timeout(settings.turn_deadline_seconds), provider_session():
            if audio is not None:
                try:
                    # Bound Base64 and Python/JS copies on the 128 MB Worker.
                    if (audio[3] is None or audio[3] <= 0 or len(audio[0]) > 1_000_000
                            or audio[1] not in ("audio/wav", "audio/mpeg", "audio/ogg", "audio/webm", "audio/mp4")):
                        raise AudioFallback()
                    outcome = await generate(state, data, audio)
                except AudioFallback:
                    count('audio_transcription_fallback')
                    # Never bypass native safety, invalid credentials/requests, or malformed decisions.
                    from ..services.voice import transcribe
                    transcript = await transcribe(audio[0], audio[2], audio[1], state["view"]["language"])
                    data = data.model_copy(update={"text": transcript})
                    outcome = await generate(state, data)
            else:
                outcome = await generate(state, data)
        text, answer, provider, summary, summary_count, speech_safe = outcome
        # Revocation/expiry during an external call must not publish a response.
        if not scope.get('marai_account') and not db.scalar(_session_valid(owner, session_hash).select()):
            raise HTTPException(401, "Entre novamente para continuar.")
        db.rollback()
        stamp = now().isoformat()
        sequence = last["sequence"] + 1 if last else 0
        changed = []
        if (data.action == "regenerate" and provider == "safety" and len(messages) > 1
                and messages[-2]["role"] == "user"):
            changed.append({**messages[-2], "provider": "blocked"})
        if data.action == "message":
            changed.append({"id": uid(), "role": "user", "content": text, "provider": "blocked" if provider == "safety" else "user",
                            "sequence": sequence, "revision": 0, "created_at": stamp, "speech_approval": None})
            sequence += 1
        reply_id = last["id"] if data.action == "regenerate" else uid()
        revision = last["revision"] + 1 if data.action == "regenerate" else 0
        changed.append({"id": reply_id, "role": "assistant", "content": answer, "provider": provider,
                        "sequence": last["sequence"] if data.action == "regenerate" else sequence,
                        "revision": revision, "created_at": last["created_at"] if data.action == "regenerate" else stamp,
                        "speech_approval": combined_speech_approval(reply_id, revision, answer, speech_safe),
                        "native_speech": speech_safe or provider == "safety"})
        operation = {"request_id": data.request_id, "messages": changed, "summary": summary,
                     "summary_count": summary_count, "updated_at": stamp, "previous_title": state["view"]["title"]}
        if data.action == "message" and not state.get("has_user", False) and provider != "safety":
            operation["title"] = text[:75]
        with stage('durable.commit'):
            result = await journal(scope, cid, owner, "complete", token=token,
                                   base_version=state["version"], operation=operation)
        completed = True
        return result["view"]
    except TimeoutError:
        raise HTTPException(504, "A resposta demorou demais. Tente novamente.") from None
    finally:
        db.rollback()
        if not completed:
            await journal(scope, cid, owner, "abort", token=token)
