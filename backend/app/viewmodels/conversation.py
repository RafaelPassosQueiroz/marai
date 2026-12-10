"""Bounded conversation context and short, versioned database transactions."""

import asyncio
from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import exists, func, or_, select, update
from sqlalchemy.exc import SQLAlchemyError

from ..config import settings
from ..database import database_session
from ..diagnostics import count, stage
from ..models import Conversation, Message, Operation, Session, User, now, uid
from ..repositories import conversation_data, own_conversation, recent_conversation, recent_messages, utc
from ..security import rate_limit
from ..services.dialogue import allowed_history, reply, summarize
from ..services.providers import provider_session
from ..services.safety import (
    REFUSALS, assess_reply, is_blocked, memory_approval, profile_approval, profile_text, speech_approval,
)

HISTORY_LIMIT = 40
RECENT_MEMORY = 20
SUMMARY_BATCH_ROWS = 128
SUMMARY_BATCH_CHARACTERS = 32_000
MAX_SUMMARY_BATCHES_PER_TURN = 4
EMPTY_LEASE = {"pending_request_id": None, "pending_token": None, "pending_until": None}


def _result(db, conv, incremental):
    return recent_conversation(db, conv, HISTORY_LIMIT) if incremental else conversation_data(conv)


def _busy(conv, request_id):
    if (conv.pending_token and conv.pending_until and utc(conv.pending_until) > now()
            and conv.pending_request_id == request_id):
        return HTTPException(409, "A resposta ainda está sendo processada.", headers={"Retry-After": "2"})
    return HTTPException(409, "A conversa foi atualizada. Recarregue antes de continuar.")


def _owned_claim(conv, token):
    return update(Conversation).where(
        Conversation.id == conv.id, Conversation.user_id == conv.user_id, Conversation.version == conv.version,
        Conversation.pending_token == token,
    ).execution_options(synchronize_session=False)


def _store_memory(conv, text, end):
    conv.summary = text
    conv.summary_count = end
    conv.summary_approval = memory_approval(conv.id, end, text) if end or text else None
    return {"summary": text, "summary_count": end, "summary_approval": conv.summary_approval}


async def _approved_memory(conv):
    if not conv.summary and not conv.summary_count:
        return
    if conv.summary_approval == memory_approval(conv.id, conv.summary_count, conv.summary):
        return
    if not conv.summary:
        if conv.summary_count:
            _store_memory(conv, "", 0)
    elif await is_blocked(conv.summary, direction="memory"):
        _store_memory(conv, "", 0)
    else:
        _store_memory(conv, conv.summary, conv.summary_count)


async def _approve_profile(conv, profile, approval):
    if conv.profile_approval == approval:
        return False
    if await is_blocked(profile, direction="persona"):
        return True
    conv.profile_approval = approval
    return False


async def _validate_static_context(conv):
    profile = profile_text(conv.snapshot)
    approval = profile_approval(conv.character_id, profile)
    if conv.profile_approval == approval:
        await _approved_memory(conv)
        return False
    # Old profile and memory approvals are independent. This concurrency is
    # confined to one request and takes place after the read transaction ends.
    persona, memory = await asyncio.gather(
        _approve_profile(conv, profile, approval), _approved_memory(conv), return_exceptions=True,
    )
    for decision in (persona, memory):
        if isinstance(decision, BaseException):
            raise decision
    return persona


def _memory_batch(db, conv, end, recent):
    start = conv.summary_count
    if recent and recent[0].sequence <= start:
        rows = [message for message in recent if start <= message.sequence <= end]
    else:
        rows = db.scalars(select(Message).where(
            Message.conversation_id == conv.id,
            Message.sequence >= start,
            Message.sequence <= end,
        ).order_by(Message.sequence).limit(SUMMARY_BATCH_ROWS + 1)).all()
        for message in rows:
            db.expunge(message)
        db.rollback()

    count_chars, size = 0, 0
    for message in rows[:SUMMARY_BATCH_ROWS]:
        if message.sequence >= end or (size and count_chars + len(message.content) > SUMMARY_BATCH_CHARACTERS):
            break
        count_chars += len(message.content)
        size += 1
    if not size:
        return [], end
    following = rows[size].provider if size < len(rows) else None
    return allowed_history(rows[:size], following), rows[size - 1].sequence + 1


async def _summarized_text(conv, batch):
    if not batch:
        return conv.summary
    summary = await summarize(conv.summary, batch)
    if not summary or await is_blocked(summary, direction="memory"):
        raise HTTPException(503, "Não foi possível atualizar a memória com segurança. Tente novamente.")
    return summary


async def _rebuild_memory(db, conv, token, recent, count_messages):
    if count_messages - conv.summary_count <= HISTORY_LIMIT:
        return
    end = count_messages - RECENT_MEMORY
    for _ in range(MAX_SUMMARY_BATCHES_PER_TURN):
        batch, next_start = _memory_batch(db, conv, end, recent)
        values = _store_memory(conv, await _summarized_text(conv, batch), next_start)
        if db.execute(_owned_claim(conv, token).values(**values)).rowcount != 1:
            raise HTTPException(409, "A conversa mudou. Recarregue para continuar.")
        db.commit()
        if next_start >= end:
            return
    # Legacy conversations with large unsummarized histories resume from the
    # saved cursor. No older messages are omitted from the recovered memory.
    raise HTTPException(409, "Estamos recuperando a memória desta conversa.", headers={"Retry-After": "2"})


async def _refresh_memory(scope, conversation_id, version):
    try:
        async with asyncio.timeout(24):
            with database_session(scope) as db:
                conv = db.scalar(select(Conversation).where(
                    Conversation.id == conversation_id, Conversation.version == version,
                    Conversation.pending_token.is_(None),
                ))
                if conv is None:
                    return
                db.expunge(conv)
                recent = recent_messages(db, conversation_id, HISTORY_LIMIT + 2)
                for message in recent:
                    db.expunge(message)
                db.rollback()
                if not recent or (conv.summary_count and
                        conv.summary_approval != memory_approval(conv.id, conv.summary_count, conv.summary)):
                    return
                old_count = conv.summary_count
                end = recent[-1].sequence + 1 - RECENT_MEMORY
                batch, cursor = _memory_batch(db, conv, end, recent)
                async with provider_session():
                    values = _store_memory(conv, await _summarized_text(conv, batch), cursor)
                db.execute(update(Conversation).where(
                    Conversation.id == conversation_id, Conversation.version == version,
                    Conversation.summary_count == old_count, Conversation.pending_token.is_(None),
                ).values(**values))
                db.commit()
    except (HTTPException, TimeoutError, SQLAlchemyError):
        # The foreground path checks the cursor and can finish work that was
        # interrupted, rejected or raced with a newer version.
        count("summary_background_failure")


def _session_valid(user_id, session_hash):
    return exists(select(1).select_from(Session).join(User, User.id == Session.user_id).where(
        Session.user_id == user_id, Session.token_hash == session_hash,
        Session.expires_at > func.now(), User.email_verified_at.is_not(None),
    ))


async def submit_turn(conversation_id, data, user, db, scope, session_hash, *, incremental=False):
    conv = own_conversation(db, user, conversation_id)
    operation = select(Operation.version).where(
        Operation.conversation_id == conv.id, Operation.request_id == data.request_id,
    )
    if db.scalar(operation) is not None:
        count("turn_duplicate")
        return _result(db, conv, incremental)
    rate_limit(f"turn:{user.id}", 25, 60)
    if conv.version != data.expected_version or (conv.pending_until and utc(conv.pending_until) > now()):
        raise _busy(conv, data.request_id)

    recent = recent_messages(db, conv.id, HISTORY_LIMIT + 2)
    last = recent[-1] if recent else None
    if last and last.provider == "safety" and data.action in ("regenerate", "topic"):
        if incremental:
            return conversation_data(conv, messages=[last]) | {"delta": True}
        return conversation_data(conv)
    message_text = data.text.strip()
    if data.action == "start" and last:
        raise HTTPException(409, "Esta conversa já foi iniciada.")
    if data.action == "message" and not message_text:
        raise HTTPException(422, "Sua mensagem está vazia.")
    if data.action == "regenerate" and (not last or last.role != "assistant"):
        raise HTTPException(409, "Não há uma resposta disponível para substituir.")

    replaces = data.action == "regenerate"
    history_rows = recent[:-1] if replaces else recent
    count_messages = (last.sequence + 1 - int(replaces)) if last else 0
    first_user = data.action == "message" and not any(
        m.role == "user" and m.provider != "blocked" for m in recent
    )
    if first_user and count_messages > len(recent):
        first_user = not db.scalar(select(exists().where(
            Message.conversation_id == conv.id, Message.role == "user", Message.provider != "blocked",
        )))

    token = uid()
    start = now()
    claim = update(Conversation).where(
        Conversation.id == conv.id, Conversation.user_id == conv.user_id,
        Conversation.version == conv.version,
        or_(Conversation.pending_until.is_(None), Conversation.pending_until <= start),
    ).values(
        pending_request_id=data.request_id, pending_token=token,
        pending_until=start + timedelta(seconds=settings.turn_deadline_seconds + 15),
    ).execution_options(synchronize_session=False)
    if db.execute(claim).rowcount != 1:
        db.rollback()
        db.refresh(conv)
        if db.scalar(operation) is not None:
            return _result(db, conv, incremental)
        raise _busy(conv, data.request_id)
    db.expunge(conv)
    for message in recent:
        db.expunge(message)
    db.commit()

    completed = False
    try:
        async with asyncio.timeout(settings.turn_deadline_seconds), provider_session():
            history = "\n".join(f"{m.role}: {m.content}" for m in history_rows[-6:])[-6000:]
            is_message = data.action == "message"
            blocked = False
            new_user = None
            if is_message:
                blocked = await is_blocked(message_text, history)
                new_user = Message(id=uid(), conversation_id=conv.id, role="user", content=message_text,
                                   sequence=count_messages, provider="user", revision=0, created_at=now())
            elif replaces and history_rows and history_rows[-1].role == "user":
                blocked = await is_blocked(history_rows[-1].content, history)
            if not blocked:
                blocked = await _validate_static_context(conv)
            if not blocked:
                await _rebuild_memory(db, conv, token, history_rows, count_messages)
                context = allowed_history([m for m in history_rows if m.sequence >= conv.summary_count])
                if new_user is not None:
                    context.append(new_user)
                answer, provider = await reply(conv, context, data.action, last.content if last else "")
                blocked, speech_blocked = await assess_reply(answer, history)
                blocked = blocked or answer == REFUSALS[conv.language]
            if blocked:
                answer, provider, speech_blocked = REFUSALS[conv.language], "safety", False
                if new_user is not None:
                    new_user.provider = "blocked"
                if conv.summary and conv.summary_approval != memory_approval(conv.id, conv.summary_count, conv.summary):
                    _store_memory(conv, "", 0)

        with stage("turn_commit"):
            if (identity := scope.get('marai_account')):
                from ..services.durable_resources import rpc
                current = await rpc(scope, 'ACCOUNT_STATE', conv.user_id, dict(command='authorize', session=session_hash))
                if current.get('denied') or current.get('epoch') != identity['epoch']:
                    raise HTTPException(401, 'A conta ou sessão mudou. Entre novamente para continuar.')
            timestamp = now()
            reply_message = last if replaces else Message(
                id=uid(), conversation_id=conv.id, role="assistant", sequence=count_messages + int(new_user is not None),
                revision=0, created_at=timestamp,
            )
            reply_message.content = answer
            reply_message.provider = provider
            if replaces:
                reply_message.revision += 1
            reply_message.speech_approval = (None if provider == "safety" else
                                             speech_approval(reply_message.id, reply_message.revision, answer, not speech_blocked))
            values = {
                **EMPTY_LEASE, "version": conv.version + 1, "updated_at": timestamp,
                "summary": conv.summary, "summary_count": conv.summary_count,
                "summary_approval": conv.summary_approval, "profile_approval": conv.profile_approval,
            }
            if first_user and not blocked:
                values["title"] = message_text[:75]
            if db.execute(_owned_claim(conv, token).where(
                _session_valid(conv.user_id, session_hash),
            ).values(**values)).rowcount != 1:
                raise HTTPException(409, "A conversa ou sua sessão mudou. Recarregue para continuar.")
            if new_user is not None:
                db.add(new_user)
            db.add(reply_message)
            db.add(Operation(conversation_id=conv.id, request_id=data.request_id, version=values["version"]))
            db.commit()
            completed = True

        conv.version, conv.updated_at = values["version"], timestamp
        if "title" in values:
            conv.title = values["title"]
        if conv.summary_count + 40 <= reply_message.sequence + 1 <= conv.summary_count + 41 and scope.get("marai_context"):
            scope["marai_context"].waitUntil(_refresh_memory({"env": scope["env"]}, conv.id, conv.version))
        if incremental:
            changed = [reply_message]
            if new_user is not None:
                changed.insert(0, new_user)
            elif replaces and blocked and history_rows and history_rows[-1].role == "user":
                changed.insert(0, history_rows[-1])
            return conversation_data(conv, messages=changed) | {"delta": True}
        stored = db.get(Conversation, conv.id)
        return conversation_data(stored)
    except TimeoutError:
        raise HTTPException(504, "A resposta demorou demais. Tente novamente.") from None
    finally:
        if not completed:
            db.rollback()
            try:
                db.execute(_owned_claim(conv, token).values(**EMPTY_LEASE))
                db.commit()
            except SQLAlchemyError:
                # The lease can still expire after an interrupted connection.
                db.rollback()
                count("turn_lease_cleanup_failure")
