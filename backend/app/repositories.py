from datetime import timezone
from hashlib import sha256
from fastapi import HTTPException
from sqlalchemy import select
from .config import settings
from .models import Character, Conversation, Message
from .schemas import appearance_for_voice
from .services.safety import POLICY_VERSION, REFUSALS

# The revision includes the worker's configured voice provider and fallback.
# Increment the format version when synthesis settings or the voice catalog change.
VOICE_VERSION = sha256(
    f"speech-1:{settings.tts_provider}:{settings.gemini_tts_model}:{bool(settings.gemini_api_key)}:{POLICY_VERSION}:"
    f"{settings.moderation_provider}:{settings.gemini_moderation_model or settings.gemini_model}:"
    f"{settings.groq_moderation_model or settings.groq_model}".encode()
).hexdigest()[:16]


def own_character(db, user, character_id):
    char = db.scalar(
        select(Character).where(
            Character.id == character_id, Character.user_id == user.id
        )
    )
    if not char:
        raise HTTPException(404, "Personagem não encontrado.")
    return char


def own_conversation(db, user, conversation_id):
    conv = db.scalar(
        select(Conversation).where(
            Conversation.id == conversation_id, Conversation.user_id == user.id
        )
    )
    if not conv:
        raise HTTPException(404, "Conversa não encontrada.")
    return conv


def character_data(char):
    return {
        "id": char.id,
        "name": char.name,
        "appearance": appearance_for_voice(char.appearance, char.voice),
        "persona": char.persona,
        "voice": char.voice,
    }


def utc(value):
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def message_data(message, language, following_provider=None):
    hidden_user = message.role == "user" and following_provider == "safety"
    if message.provider == "safety":
        content = REFUSALS[language]
    elif message.provider == "blocked" or hidden_user:
        content = "[Mensagem bloqueada]"
    else:
        content = message.content
    return {
        "id": message.id,
        "role": message.role,
        "content": content,
        "blocked": message.provider in ("blocked", "safety") or hidden_user,
        "revision": message.revision,
        "created_at": utc(message.created_at),
        "sequence": message.sequence,
    }


def serialize_messages(messages, language, following_provider=None):
    return [message_data(m, language,
                         messages[i + 1].provider if i + 1 < len(messages) else following_provider)
            for i, m in enumerate(messages)]


def recent_messages(db, conversation_id, limit, before=None):
    query = select(Message).where(Message.conversation_id == conversation_id)
    if before is not None:
        query = query.where(Message.sequence < before)
    return list(reversed(db.scalars(query.order_by(Message.sequence.desc()).limit(limit)).all()))


def message_page(db, conv, limit, before=None):
    messages = recent_messages(db, conv.id, limit + 1, before)
    has_more = len(messages) > limit
    if has_more:
        messages = messages[1:]
    following = None
    if before is not None and messages and messages[-1].role == "user":
        following = db.scalar(select(Message.provider).where(
            Message.conversation_id == conv.id, Message.sequence == messages[-1].sequence + 1,
        ))
    return {
        "messages": serialize_messages(messages, conv.language, following),
        "history_before": messages[0].sequence if has_more else None,
    }


def conversation_data(conv, include_messages=True, *, messages=None):

    data = {
        "id": conv.id,
        "title": conv.title,
        "character_id": conv.character_id,
        "snapshot": {
            **conv.snapshot,
            "appearance": appearance_for_voice(
                conv.snapshot["appearance"], conv.snapshot["voice"]
            ),
        },
        "language": conv.language,
        "level": conv.level,
        "scene": conv.scene,
        "created_at": utc(conv.created_at).isoformat(),
        "updated_at": utc(conv.updated_at).isoformat(),
        "version": conv.version,
        "voice_version": VOICE_VERSION,
    }
    if settings.async_conversations:
        # Legacy archives may need summary recovery before journal adoption;
        # that compatibility phase must still use only browser synthesis.
        data["native_voice_only"] = True
    if include_messages:
        if messages is None:
            messages = conv.messages
        data["awaiting_user"] = bool(messages and messages[-1].provider == "safety")
        data["messages"] = serialize_messages(messages, conv.language)
    return data


def recent_conversation(db, conv, limit):
    page = message_page(db, conv, limit)
    last = page["messages"][-1] if page["messages"] else None
    return {**conversation_data(conv, False), **page,
            "awaiting_user": bool(last and last["role"] == "assistant" and last["blocked"])}
