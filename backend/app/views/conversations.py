from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy import select
from sqlalchemy.orm import Session as DBSession
from ..database import get_db, inline_on_workers
from ..models import User, Conversation
from ..schemas import ConversationInput, TurnInput, RenameInput
from ..security import current_user
from ..repositories import (
    own_character,
    own_conversation,
    character_data,
    conversation_data,
    message_page,
    recent_conversation,
)
from ..viewmodels.conversation import HISTORY_LIMIT, submit_turn

router = APIRouter()


@router.get("/api/conversations")
@inline_on_workers
def conversations(user: User = Depends(current_user), db: DBSession = Depends(get_db)):
    return [
        conversation_data(c, False)
        for c in db.scalars(
            select(Conversation)
            .where(Conversation.user_id == user.id)
            .order_by(Conversation.updated_at.desc())
        )
    ]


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
    return conversation_data(conv, messages=[])


@router.get("/api/conversations/{conversation_id}")
@inline_on_workers
def get_conversation(
    conversation_id: str,
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
    limit: int | None = Query(None, ge=1, le=HISTORY_LIMIT),
):
    conv = own_conversation(db, user, conversation_id)
    return recent_conversation(db, conv, limit) if limit is not None else conversation_data(conv)


@router.get("/api/conversations/{conversation_id}/messages")
@inline_on_workers
def history(
    conversation_id: str,
    before: int = Query(ge=1),
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
):
    return message_page(db, own_conversation(db, user, conversation_id), HISTORY_LIMIT, before)


@router.patch("/api/conversations/{conversation_id}")
@inline_on_workers
def rename(
    conversation_id: str,
    data: RenameInput,
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
    limit: int | None = Query(None, ge=1, le=HISTORY_LIMIT),
):
    conv = own_conversation(db, user, conversation_id)
    conv.title = data.title.strip() or "Conversa"
    db.commit()
    return recent_conversation(db, conv, limit) if limit is not None else conversation_data(conv)


@router.delete("/api/conversations/{conversation_id}")
@inline_on_workers
def remove(
    conversation_id: str,
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
):
    conv = own_conversation(db, user, conversation_id)
    db.delete(conv)
    db.commit()
    return {"ok": True}


@router.post("/api/conversations/{conversation_id}/turn")
async def turn(
    conversation_id: str,
    data: TurnInput,
    request: Request,
    user: User = Depends(current_user),
    db: DBSession = Depends(get_db),
    incremental: bool = False,
):
    return await submit_turn(conversation_id, data, user, db, request.scope,
                             request.state.session_token_hash, incremental=incremental)
