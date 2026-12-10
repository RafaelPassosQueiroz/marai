import json
from contextlib import aclosing

import httpx
from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import StreamingResponse
from sqlalchemy import select, update
from sqlalchemy.orm import Session as DBSession

from ..config import IS_WORKER, settings
from ..database import get_db
from ..diagnostics import count, milestone, stage
from ..services.ai_resources import ai_user, exclusive_operation, personal
from ..models import Conversation, Message, User
from ..security import rate_limit
from ..services.safety import REFUSALS, combined_speech_approval, is_blocked, speech_approval
from ..services.speechify import speechify_chunks
from ..services.voice import VOICE_UNAVAILABLE, audio_duration, synthesize, transcribe

router = APIRouter()
AUDIO_EXTENSIONS = {
    "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3",
    "audio/wav": "wav", "audio/x-wav": "wav",
}
STREAM_MIME = "application/x-ndjson"
active_synthesis = set()


@router.post("/api/conversations/{conversation_id}/transcribe")
async def transcription(
    conversation_id: str,
    audio: UploadFile = File(...),
    user: User = Depends(ai_user),
    db: DBSession = Depends(get_db),
):
    language = db.scalar(select(Conversation.language).where(
        Conversation.id == conversation_id, Conversation.user_id == user.id,
    ))
    if language is None:
        raise HTTPException(404, "Conversa não encontrada.")
    rate_limit(f"audio:{user.id}", 20, 60)
    db.rollback()

    mime = (audio.content_type or "").split(";")[0]
    if mime not in AUDIO_EXTENSIONS:
        raise HTTPException(415, "Formato de áudio não suportado.")
    try:
        size = audio.size
        if size is None:
            audio.file.seek(0, 2)
            size = audio.file.tell()
            await audio.seek(0)
        if size > settings.max_audio_bytes:
            raise HTTPException(413, "Áudio muito grande. Grave uma mensagem mais curta.")
        if size < 500:
            raise HTTPException(422, "O áudio está vazio ou muito curto. Grave novamente.")
        count("uploaded_audio_bytes", size)
        with stage("audio_metadata"):
            duration = audio_duration(audio.file, mime)
        if duration and duration > settings.max_audio_seconds + 2:
            raise HTTPException(413, "O áudio deve ter até dois minutos.")
        await audio.seek(0)
        with exclusive_operation("transcribe/" + conversation_id):
            result = await transcribe(audio.file, f"recording.{AUDIO_EXTENSIONS[mime]}", mime, language)
        return {"text": result}
    finally:
        await audio.close()


def _line(event):
    return (json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


class SpeechResponse(StreamingResponse):
    async def stream_response(self, send):
        try:
            await super().stream_response(send)
        finally:
            await self.body_iterator.aclose()


async def _speech_events(key, text, language, gender, level):
    if key in active_synthesis:
        yield _line({"type": "error", "detail": "O áudio desta resposta já está sendo preparado."})
        return
    active_synthesis.add(key)
    audio_started = False
    try:
        with exclusive_operation("speech/" + "/".join(map(str, key[1:]))):
            try:
                async with aclosing(speechify_chunks(text, language, gender, level)) as chunks:
                    async for event in chunks:
                        if event.get("audio") and not audio_started:
                            audio_started = True
                            milestone("first_speech_fragment")
                        yield _line(event)
            except httpx.HTTPStatusError as error:
                if audio_started or error.response.status_code not in (404, 405, 406, 415):
                    raise
                # Contract/endpoint incompatibility before audio is different from
                # an interrupted synthesis. Reuse the existing batch API only here.
                count("speechify_batch_fallback")
                audio = await synthesize(text, language, gender, level)
                milestone("first_speech_fragment")
                yield _line({"type": "chunk", "audio": audio["audio"], "timings": audio["timings"]})
                yield _line({"type": "done"})
    except (HTTPException, httpx.HTTPError, TimeoutError, KeyError, TypeError, AttributeError, ValueError):
        count("speech_stream_failure")
        yield _line({"type": "error", "detail": VOICE_UNAVAILABLE})
    finally:
        active_synthesis.discard(key)

@router.post("/api/conversations/{conversation_id}/messages/{message_id}/speech")
async def speech(
    conversation_id: str,
    message_id: str,
    request: Request,
    user: User = Depends(ai_user),
    db: DBSession = Depends(get_db),
    revision: int | None = Query(None, ge=0),
    browser: bool = False,
):
    owner = user.id
    row = db.execute(select(
        Message.content, Message.provider, Message.revision, Message.speech_approval,
        Conversation.language, Conversation.snapshot["voice"].as_string(), Conversation.level,
    ).join(Conversation, Conversation.id == Message.conversation_id).where(
        Message.id == message_id, Message.conversation_id == conversation_id,
        Message.role == "assistant", Conversation.user_id == owner,
    )).one_or_none()
    if row is None:
        raise HTTPException(404, "Resposta não encontrada.")
    content, provider, stored_revision, approval, language, gender, level = row
    if revision is not None and revision != stored_revision:
        raise HTTPException(409, "A resposta mudou. Recarregue a conversa para ouvi-la.")
    rate_limit(f"voice:{owner}", 30, 60)
    db.rollback()

    if provider == "safety":
        content = REFUSALS[language]
    elif approval in (speech_approval(message_id, stored_revision, content, False),
                      combined_speech_approval(message_id, stored_revision, content, False)):
        raise HTTPException(422, REFUSALS[language])
    else:
        allowed = speech_approval(message_id, stored_revision, content, True)
        if approval not in (allowed, combined_speech_approval(message_id, stored_revision, content, True)):
            blocked = await is_blocked(content, direction="output")
            proof = speech_approval(message_id, stored_revision, content, False) if blocked else allowed
            saved = db.execute(update(Message).where(
                Message.id == message_id, Message.conversation_id == conversation_id,
                Message.revision == stored_revision, Message.content == content,
            ).values(speech_approval=proof))
            db.commit()
            if saved.rowcount != 1:
                raise HTTPException(409, "A resposta mudou. Recarregue a conversa para ouvi-la.")
            if blocked:
                raise HTTPException(422, REFUSALS[language])
    if browser:
        # Authorize native playback through the same ownership, revision and
        # standalone safety checks. No external synthesis or capacity is used.
        return {"text": content, "language": language, "level": level, "revision": stored_revision}
    key = (owner, message_id, stored_revision)
    if key in active_synthesis:
        raise HTTPException(409, "O áudio desta resposta já está sendo preparado.", headers={"Retry-After": "2"})
    speechify = personal("speechify") or settings.tts_provider == "speechify" or (
        IS_WORKER and (settings.tts_provider != "gemini" or not settings.gemini_api_key)
    )
    if speechify and STREAM_MIME in request.headers.get("accept", ""):
        return SpeechResponse(_speech_events(key, content, language, gender, level), media_type=STREAM_MIME)
    active_synthesis.add(key)
    try:
        with exclusive_operation("speech/" + message_id + "/" + str(stored_revision)):
            return await synthesize(content, language, gender, level)
    finally:
        active_synthesis.discard(key)
