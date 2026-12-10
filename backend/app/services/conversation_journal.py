"""Private journal bridge and at-least-once PostgreSQL projection."""
import json
from datetime import datetime, timedelta

from fastapi import HTTPException
from sqlalchemy import exists, or_, select, update

from ..database import database_session
from ..diagnostics import count, stage
from ..models import Conversation, Message, Operation, now
from ..repositories import conversation_data, recent_messages, utc
from .safety import combined_speech_approval, speech_approval


async def journal(scope, cid, owner, command, **values):
    env = scope.get("env")
    namespace = getattr(env, "CONVERSATIONS", None) if env is not None else None
    if namespace is None:
        raise HTTPException(503, "A sincronização da conversa ainda não foi configurada.")
    from js import Object, Request
    from pyodide.ffi import to_js
    stub = namespace.get(namespace.idFromName(cid))
    count("journal_requests")
    with stage("journal." + command):
        response = await stub.fetch(Request.new("https://journal/", to_js({
            "method": "POST", "headers": {"Content-Type": "application/json"},
            "body": json.dumps({"command": command, "owner": owner,
                                "policy": combined_speech_approval("", 0, "", True), **values}),
        }, dict_converter=Object.fromEntries)))
    result = json.loads(await response.text())
    if not response.ok:
        delay = response.headers.get("Retry-After")
        raise HTTPException(response.status, result.get("detail", "Sincronização indisponível."),
                            headers={"Retry-After": delay} if delay else None)
    return result


def stored_message(m):
    result = {"id": m.id, "role": m.role, "content": m.content, "provider": m.provider,
            "revision": m.revision, "sequence": m.sequence, "created_at": utc(m.created_at).isoformat(),
            "speech_approval": m.speech_approval}
    if m.role == "assistant":
        if m.provider == "safety" or m.speech_approval in (
            speech_approval(m.id, m.revision, m.content, True), combined_speech_approval(m.id, m.revision, m.content, True),
        ):
            result["native_speech"] = True
        elif m.speech_approval in (speech_approval(m.id, m.revision, m.content, False),
                                  combined_speech_approval(m.id, m.revision, m.content, False)):
            result["native_speech"] = False
        result["native_policy"] = combined_speech_approval("", 0, "", True)
    return result


async def ensure_journal(scope, db, conv, owner):
    cid = conv.id
    db.rollback()
    result = await journal(scope, cid, owner, "head")
    if not result.get("missing"):
        return result
    # Import once; old, un-summarized archives use the existing bounded recovery
    # path before switching. Never silently discard old context to fit a prompt.
    conv = db.get(Conversation, cid)
    if conv is None or conv.user_id != owner:
        db.rollback()
        raise HTTPException(404, "Conversa não encontrada.")
    messages = recent_messages(db, conv.id, 42)
    if messages and messages[0].sequence > conv.summary_count:
        db.rollback()
        return {"legacy_memory": True}
    seed = {"view": conversation_data(conv, False), "version": conv.version,
            "summary": conv.summary, "summary_count": conv.summary_count,
            "messages": [stored_message(m) for m in messages],
            "has_user": bool(db.scalar(select(exists().where(Message.conversation_id == cid,
                             Message.role == "user", Message.provider != "blocked"))))}
    # Adopt atomically against the legacy SQL lease. A late request running the
    # previous deployment cannot commit over a newly journaled conversation.
    adoption = "journal-adoption-v1"
    updated = db.execute(update(Conversation).where(
        Conversation.id == cid, Conversation.user_id == owner, Conversation.version == conv.version,
        or_(Conversation.pending_until.is_(None), Conversation.pending_until <= now(),
            Conversation.pending_token == adoption),
    ).values(pending_token=adoption, pending_request_id=adoption,
             pending_until=now() + timedelta(seconds=195)))
    if updated.rowcount != 1:
        db.rollback()
        raise HTTPException(409, "A conversa ainda está sendo atualizada. Aguarde um instante.", headers={"Retry-After": "2"})
    db.commit()
    return await journal(scope, seed["view"]["id"], owner, "seed", seed=seed)


async def persist_conversation(scope, cid, owner):
    pending = await journal(scope, cid, owner, "pending")
    if pending.get("missing"):
        return
    for op in pending["operations"]:
        version = op["version"]
        with database_session(scope) as db:
            conv = db.scalar(select(Conversation).where(
                Conversation.id == cid, Conversation.user_id == owner,
            ).with_for_update())
            if conv is None:
                # Deleted accounts/conversations must never be resurrected.
                db.rollback()
                await journal(scope, cid, owner, "delete")
                return
            if conv.version < version:
                if conv.version != version - 1:
                    raise RuntimeError("Non-consecutive conversation projection")
                for item in op["messages"]:
                    row = db.get(Message, item["id"])
                    if row is not None and row.conversation_id != cid:
                        raise RuntimeError("Message ownership mismatch")
                    if row is None:
                        row = Message(id=item["id"], conversation_id=cid)
                        db.add(row)
                    for key in ("role", "content", "provider", "revision", "sequence", "speech_approval"):
                        setattr(row, key, item[key])
                    row.created_at = datetime.fromisoformat(item["created_at"])
                conv.version = version
                conv.pending_token = conv.pending_request_id = conv.pending_until = None
                conv.updated_at = datetime.fromisoformat(op["updated_at"])
                if conv.summary != op["summary"] or conv.summary_count != op["summary_count"]:
                    conv.summary_approval = None
                conv.summary, conv.summary_count = op["summary"], op["summary_count"]
                # Renames use their own endpoint; never overwrite them with a delayed turn.
                if op.get("title") and conv.title == op.get("previous_title"):
                    conv.title = op["title"]
                db.add(Operation(conversation_id=cid, request_id=op["request_id"], version=version))
                db.commit()
            else:
                if db.scalar(select(Operation.version).where(Operation.conversation_id == cid,
                              Operation.request_id == op["request_id"])) != version:
                    raise RuntimeError("Conflicting conversation projection")
                db.rollback()
        # A lost ACK is safe: the committed operation is checked on redelivery.
        await journal(scope, cid, owner, "ack", version=version)
