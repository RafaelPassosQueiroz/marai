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
    if command == 'complete' and (authority := scope.get('marai_account')):
        from .durable_resources import rpc
        result = await rpc(scope, 'ACCOUNT_STATE', owner, dict(command='publish',
            session=authority['session'], epoch=authority['epoch'], conversation=cid,
            payload=dict(policy=combined_speech_approval('', 0, '', True), **values)))
        if result.get('denied'):
            if result.get('pending'):
                raise HTTPException(503, 'A conta está sendo atualizada. Tente novamente.', headers={'Retry-After': '2'})
            raise HTTPException(409 if result.get('signed_in') else 401, 'A conta ou sessão mudou. Tente novamente.')
        return result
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
    operations = pending['operations']
    if not operations: return
    from ..models import uid
    with database_session(scope) as db:
        conv = db.scalar(select(Conversation).where(Conversation.id == cid, Conversation.user_id == owner).with_for_update())
        if conv is None:
            db.rollback()
            await journal(scope, cid, owner, 'delete')
            return
        recorded = dict(db.execute(select(Operation.request_id, Operation.version).where(
            Operation.conversation_id == cid, Operation.request_id.in_([op['request_id'] for op in operations]))).all())
        version = conv.version; changed = {}; inserts = []; latest = None
        for op in operations:
            if op['version'] <= conv.version:
                if recorded.get(op['request_id']) != op['version']: raise RuntimeError('Conflicting conversation projection')
                continue
            if op['version'] != version + 1: raise RuntimeError('Non-consecutive conversation projection')
            version = op['version']; latest = op
            for item in op['messages']:
                changed[item['id']] = dict(id=item['id'], conversation_id=cid,
                    **{k:item[k] for k in ('role','content','provider','revision','sequence','speech_approval')},
                    created_at=datetime.fromisoformat(item['created_at']))
            inserts.append(dict(id=uid(), conversation_id=cid, request_id=op['request_id'], version=version))
            if op.get('title') and conv.title == op.get('previous_title'): conv.title = op['title']
        if latest:
            if db.get_bind().dialect.name == 'postgresql':
                from sqlalchemy.dialects.postgresql import insert
            else:
                from sqlalchemy.dialects.sqlite import insert
            stmt = insert(Message).values(list(changed.values()))
            updated = db.execute(stmt.on_conflict_do_update(index_elements=['id'],
                set_={key:getattr(stmt.excluded,key) for key in ('role','content','provider','revision','sequence','speech_approval','created_at')},
                where=Message.conversation_id == cid))
            if updated.rowcount != len(changed): raise RuntimeError('Message ownership mismatch')
            db.execute(insert(Operation).values(inserts))
            conv.version = version
            conv.pending_token = conv.pending_request_id = conv.pending_until = None
            conv.updated_at = datetime.fromisoformat(latest['updated_at'])
            if conv.summary != latest['summary'] or conv.summary_count != latest['summary_count']: conv.summary_approval = None
            conv.summary, conv.summary_count = latest['summary'], latest['summary_count']
            db.commit(); count('projection_commits')
        else: db.rollback()
    # One acknowledgement per atomic SQL batch; crash/redelivery rechecks receipts.
    await journal(scope, cid, owner, 'ack', version=operations[-1]['version'])
