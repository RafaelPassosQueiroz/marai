from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from sqlalchemy.orm import Session as DBSession
from ..database import get_db, inline_on_workers
from ..services.ai_resources import ai_user
from ..models import User, Conversation
from ..schemas import ConversationInput, TurnInput, RenameInput
from ..security import current_user
from ..session_reads import read_conversations
from ..repositories import (
    own_character,
    own_conversation,
    character_data,
    conversation_data,
    message_page,
    recent_conversation,
)
from ..viewmodels.conversation import HISTORY_LIMIT, submit_turn
from ..config import settings
from ..diagnostics import stage
from ..services.conversation_journal import ensure_journal, journal
from ..viewmodels.fast_conversation import fast_turn

router = APIRouter()


@router.get("/api/conversations")
async def conversations(items=Depends(read_conversations)) -> list[dict]:
    return items


@router.post("/api/conversations")
@inline_on_workers
def create_conversation(
    data: ConversationInput,
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
):
    char = own_character(db, user, data.character_id)
    conv = Conversation(
        user_id=user.id,
        character_id=char.id,
        snapshot=character_data(char),
        profile_approval=char.profile_approval,
        language=data.language,
        level=data.level,
        scene=data.scene,
        title=f"Conversa com {char.name}",
    )
    db.add(conv)
    db.commit()
    result = conversation_data(conv, messages=[])
    if settings.async_conversations:
        result.update(async_conversation=True, owner_id=user.id, persisted_version=0)
    return result


@router.get("/api/conversations/{conversation_id}")
async def get_conversation(
    conversation_id: str,
    request: Request,
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
    limit: int | None = Query(None, ge=1, le=HISTORY_LIMIT),
):
    if settings.async_conversations and request.scope.get('marai_account'):
        owner = user.id
        db.rollback()
        cached = await journal(request.scope, conversation_id, owner, 'head')
        if not cached.get('missing'):
            return cached['view']
    conv = own_conversation(db, user, conversation_id)
    if settings.async_conversations:
        owner = user.id
        db.expunge(conv)
        result = await ensure_journal(request.scope, db, conv, owner)
        if not result.get("legacy_memory"):
            return result["view"]
        conv = db.get(Conversation, conversation_id)
    return recent_conversation(db, conv, limit) if limit is not None else conversation_data(conv)


@router.get("/api/conversations/{conversation_id}/messages")
async def history(
    conversation_id: str,
    request: Request,
    before: int = Query(ge=1),
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
):
    conv = own_conversation(db, user, conversation_id)
    if settings.async_conversations:
        owner, language = user.id, conv.language
        db.expunge(conv)
        db.rollback()
        # Snapshot the journal BEFORE reading SQL. Otherwise an ACK between
        # the SQL read and journal read can make a just-persisted page disappear.
        result = await journal(request.scope, conversation_id, owner, "history", before=before)
        page = message_page(db, conv, HISTORY_LIMIT, before)
        from types import SimpleNamespace
        from ..repositories import serialize_messages
        pending = [SimpleNamespace(**m) for m in result.get("messages", [])]
        for m in pending:
            from datetime import datetime
            m.created_at = datetime.fromisoformat(m.created_at)
        merged = {m["id"]: m for m in page["messages"]}
        merged.update({m["id"]: m for m in serialize_messages(pending, language)})
        rows = sorted(merged.values(), key=lambda m: m["sequence"])[-HISTORY_LIMIT:]
        return {"messages": rows, "history_before": rows[0]["sequence"] if rows and rows[0]["sequence"] > 0 else None}
    return message_page(db, conv, HISTORY_LIMIT, before)


@router.patch("/api/conversations/{conversation_id}")
async def rename(
    conversation_id: str,
    request: Request,
    data: RenameInput,
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
    limit: int | None = Query(None, ge=1, le=HISTORY_LIMIT),
):
    conv = own_conversation(db, user, conversation_id)
    result = None
    if settings.async_conversations:
        owner = user.id
        db.rollback()
        result = await journal(request.scope, conversation_id, owner, "rename", title=data.title.strip() or "Conversa")
        conv = db.get(Conversation, conversation_id)
    conv.title = data.title.strip() or "Conversa"
    db.commit()
    if result and result.get("view"):
        return result["view"]
    return recent_conversation(db, conv, limit) if limit is not None else conversation_data(conv)


@router.delete("/api/conversations/{conversation_id}")
async def remove(
    conversation_id: str,
    request: Request,
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
):
    conv = own_conversation(db, user, conversation_id)
    if settings.async_conversations:
        owner = user.id
        db.rollback()
        await journal(request.scope, conversation_id, owner, "delete")
        conv = db.get(Conversation, conversation_id)
    db.delete(conv)
    db.commit()
    return {"ok": True}


@router.post("/api/conversations/{conversation_id}/turn")
async def turn(
    conversation_id: str,
    data: TurnInput,
    request: Request,
    user: User = Depends(ai_user),
    db: DBSession = Depends(get_db),
    incremental: bool = False,
):
    if settings.async_conversations:
        return await fast_turn(conversation_id, data, user, db, request.scope, request.state.session_token_hash)
    return await submit_turn(conversation_id, data, user, db, request.scope,
                             request.state.session_token_hash, incremental=incremental)


@router.post("/api/conversations/{conversation_id}/audio-turn")
async def audio_turn(
    conversation_id: str, request: Request, audio: UploadFile = File(...),
    request_id: str = Form(..., pattern=r"^[a-zA-Z0-9-]{8,36}$"), expected_version: int = Form(..., ge=0),
    user: User = Depends(ai_user), db: DBSession = Depends(get_db),
):
    from ..services.voice import audio_duration
    from .voice import AUDIO_EXTENSIONS
    data = TurnInput(request_id=request_id, expected_version=expected_version)
    if not settings.async_conversations:
        raise HTTPException(409, "Atualize a conversa antes de enviar o áudio.")
    mime = (audio.content_type or "").split(";")[0]
    try:
        if mime not in AUDIO_EXTENSIONS:
            raise HTTPException(415, "Formato de áudio não suportado.")
        with stage('audio.read'):
            content = await audio.read(settings.max_audio_bytes + 1)
        if len(content) > settings.max_audio_bytes:
            raise HTTPException(413, "Áudio muito grande. Grave uma mensagem mais curta.")
        if len(content) < 500:
            raise HTTPException(422, "O áudio está vazio ou muito curto. Grave novamente.")
        with stage('audio.validate'):
            duration = audio_duration(content, mime)
            if duration is None and mime == "audio/webm":
                from ..services.audio_input import webm_duration
                duration = webm_duration(content)
        if duration is not None and duration > settings.max_audio_seconds + 2:
            raise HTTPException(413, "O áudio deve ter até dois minutos.")
        return await fast_turn(conversation_id, data, user, db, request.scope,
                               request.state.session_token_hash,
                               (content, "audio/wav" if mime == "audio/x-wav" else mime,
                                "recording." + AUDIO_EXTENSIONS[mime], duration))
    finally:
        await audio.close()
