"""Interrupted auth transitions against the real private SQLite actor, locally."""
import asyncio
import hashlib
from datetime import timedelta

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import select, func

from app import database
from app.main import app
from app.models import AiCapacity, AiCredential, Character, Conversation, Message, Session, now
from app.services import durable_resources as durable
from app.services.ai_resources import seal
from conftest import register, character, conversation
from test_durable_authority import authority, journal_node

LOGIN={'email':'a@example.com','password':'test-password-123'}


def invoke(authority,owner,**values):
    return asyncio.run(authority[0]({},'ACCOUNT_STATE',owner,values))


def expire(authority,monkeypatch):
    original=durable.time
    async def advance():
        async with httpx.AsyncClient(trust_env=False) as client:
            response=await client.post(authority[0].base_url,json={'test_command':'advance-clock','milliseconds':31000})
            response.raise_for_status()
    asyncio.run(advance())
    monkeypatch.setattr(durable,'time',lambda:original()+31)


def pending(authority,owner):
    epoch=invoke(authority,owner,command='epoch')['epoch']
    return invoke(authority,owner,command='begin',nonce='interrupted-login',expected_epoch=epoch)


def assert_session(client,raw,status=200):
    client.cookies.clear(); client.cookies.set('marai_session',raw)
    assert client.get('/api/auth/me').status_code==status


def test_password_login_recovers_an_expired_lock_without_a_session_and_preserves_all_data(client,ai,authority,monkeypatch):
    from app.config import settings
    import json
    user=register(client); old=client.cookies.get('marai_session')
    cid=conversation(client,character(client))['id']
    monkeypatch.setattr(settings,'ai_keyring',json.dumps({'v1':'aa'*32}))
    version,encrypted=seal(user['id'],'gemini','fictional-test-key')
    with database.SessionLocal.begin() as db:
        db.add(AiCredential(user_id=user['id'],provider='gemini',version=version,sealed=encrypted,revision='existing-revision'))
        db.add(Message(conversation_id=cid,sequence=0,role='user',content='Saved history',provider='user'))
        db.add(Session(token_hash=hashlib.sha256(b'valid-other-device').hexdigest(),user_id=user['id'],expires_at=now()+timedelta(days=1)))
    pending(authority,user['id']); expire(authority,monkeypatch); client.cookies.clear()
    result=client.post('/api/auth/login',json=LOGIN)
    assert result.status_code==200,result.text
    fresh=client.cookies.get('marai_session')
    assert fresh and fresh!=old
    assert not invoke(authority,user['id'],command='epoch')['pending']
    for raw in (fresh,old,'valid-other-device'): assert_session(client,raw)
    with database.SessionLocal() as db:
        assert db.scalar(select(func.count()).select_from(Character))==1
        assert db.scalar(select(func.count()).select_from(Conversation))==1
        assert db.scalar(select(Message.content))=='Saved history'
        assert db.get(AiCredential,(user['id'],'gemini')).sealed==encrypted
        assert db.scalar(select(func.count()).select_from(Session))==3


def test_wrong_password_cannot_trigger_recovery(client,ai,authority,monkeypatch):
    user=register(client); grant=pending(authority,user['id']); expire(authority,monkeypatch); client.cookies.clear()
    result=client.post('/api/auth/login',json={**LOGIN,'password':'wrong-password'})
    assert result.status_code==401
    state=invoke(authority,user['id'],command='epoch')
    assert state['pending'] and state['epoch']==grant['epoch']


@pytest.mark.parametrize('side',['postgres_ahead','authority_ahead'])
def test_login_reconciles_epoch_drift_in_both_directions(client,ai,authority,side):
    user=register(client); old=client.cookies.get('marai_session')
    if side=='postgres_ahead':
        with database.SessionLocal.begin() as db: db.get(AiCapacity,'account-state/'+user['id']).value={'epoch':80}
    else:
        grant=pending(authority,user['id'])
        live=invoke(authority,user['id'],command='finish',token=grant['token'],epoch=grant['epoch'],profile=user,keys={})
        assert live['ok']
    client.cookies.clear()
    result=client.post('/api/auth/login',json=LOGIN)
    assert result.status_code==200,result.text
    epoch=invoke(authority,user['id'],command='epoch')
    with database.SessionLocal() as db: assert db.get(AiCapacity,'account-state/'+user['id']).value['epoch']==epoch['epoch']
    assert_session(client,old)


@pytest.mark.parametrize('command,after,failures',[
    ('begin',False,1),('begin',True,1),('begin',True,2),
    ('finish',False,1),('finish',True,1),('finish',False,2),
])
def test_lost_transition_replies_are_bounded_idempotent_and_recoverable(client,ai,authority,monkeypatch,command,after,failures):
    user=register(client); old=client.cookies.get('marai_session'); client.cookies.clear()
    original=durable.rpc; remaining=failures; affected=[]
    async def unreliable(scope,binding,owner,payload):
        nonlocal remaining
        if payload['command']==command and remaining:
            remaining-=1; affected.append(payload.copy())
            if after: await original(scope,binding,owner,payload)
            raise HTTPException(503,'Simulated lost transport')
        return await original(scope,binding,owner,payload)
    monkeypatch.setattr(durable,'rpc',unreliable)
    result=client.post('/api/auth/login',json=LOGIN)
    # A begin with both acknowledgements lost is safely aborted before SQL.
    expected=503 if command=='begin' and failures==2 else 200
    assert result.status_code==expected,result.text
    if failures==2: assert affected[0]==affected[1]
    assert not invoke(authority,user['id'],command='epoch')['pending']
    if expected==503:
        result=client.post('/api/auth/login',json=LOGIN)
        assert result.status_code==200,result.text
    fresh=client.cookies.get('marai_session')
    assert_session(client,old); assert_session(client,fresh)
    with database.SessionLocal() as db: assert db.scalar(select(func.count()).select_from(Session))==2


def test_persistent_finish_failure_recovers_on_the_next_verified_login_after_expiry(client,ai,authority,monkeypatch):
    user=register(client); old=client.cookies.get('marai_session'); original=durable.rpc
    async def unavailable(scope,binding,owner,payload):
        if payload['command']=='finish': raise HTTPException(503,'Simulated outage')
        return await original(scope,binding,owner,payload)
    monkeypatch.setattr(durable,'rpc',unavailable); client.cookies.clear()
    assert client.post('/api/auth/login',json=LOGIN).status_code==503
    assert invoke(authority,user['id'],command='epoch')['pending']
    monkeypatch.setattr(durable,'rpc',original); expire(authority,monkeypatch)
    result=client.post('/api/auth/login',json=LOGIN)
    assert result.status_code==200,result.text
    assert_session(client,old)


def test_active_locks_are_not_stolen_and_blocked_accounts_cannot_recover(client,ai,authority):
    user=register(client); grant=pending(authority,user['id']); client.cookies.clear()
    result=client.post('/api/auth/login',json=LOGIN)
    assert result.status_code==503 and 'Retry-After' in result.headers
    assert invoke(authority,user['id'],command='epoch')['epoch']==grant['epoch']
    invoke(authority,user['id'],command='block')
    assert client.post('/api/auth/login',json=LOGIN).status_code==403


@pytest.mark.parametrize('users',[2,5])
def test_simultaneous_logins_keep_each_session_valid(client,ai,authority,users):
    user=register(client); old=client.cookies.get('marai_session')
    async def run():
        async def one():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://testserver') as browser:
                result=await browser.post('/api/auth/login',json=LOGIN)
                return result,browser.cookies.get('marai_session')
        return await asyncio.gather(*(one() for _ in range(users)))
    result=asyncio.run(run())
    for response,raw in result:
        assert response.status_code==200,response.text
        assert raw
        assert_session(client,raw)
    assert len({raw for _,raw in result})==users
    assert_session(client,old)
    assert not invoke(authority,user['id'],command='epoch')['pending']
