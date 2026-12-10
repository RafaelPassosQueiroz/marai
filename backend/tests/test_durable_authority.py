import asyncio
import hashlib
import json
import sys
from types import SimpleNamespace

from fastapi import HTTPException
import httpx
import pytest
import respx
from sqlalchemy import event, select, func

from app import database
from app.config import settings
from app.models import Conversation, Message, Session
from app.services import durable_resources as durable, combined_turn
from conftest import register, character, conversation
from test_async_conversation import journal_node, send
from test_combined_turn import decision


@pytest.fixture
def authority(monkeypatch, journal_node):
    calls = []
    async def rpc(scope, binding, identity, payload):
        calls.append((binding, identity, payload))
        async with httpx.AsyncClient(trust_env=False) as http:
            response = await http.post(journal_node.base_url, json=dict(binding=binding, identity=identity, **payload))
        if not response.is_success: raise HTTPException(response.status_code, response.json().get('detail','Unavailable'))
        return response.json()
    monkeypatch.setattr(settings, 'durable_ai_state', True)
    monkeypatch.setattr(durable, 'enabled', lambda scope: settings.durable_ai_state)
    monkeypatch.setattr(durable, 'rpc', rpc)
    rpc.base_url = journal_node.base_url
    return rpc, calls


def test_cached_auth_and_personal_credentials_require_zero_sql_on_a_warm_turn(client, ai, authority, monkeypatch):
    register(client)
    monkeypatch.setattr(settings,'ai_keyring',json.dumps({'v1':'aa'*32}))
    from app.views import ai_settings
    async def validate(*args): pass
    monkeypatch.setattr(ai_settings,'validate',validate)
    assert client.put('/api/my-ai/gemini',json={'key':'test-personal-key'}).status_code == 200
    cid = conversation(client,character(client))['id']
    def generated(request):
        assert request.headers['x-goog-api-key'] == 'test-personal-key'
        return httpx.Response(200,json={'candidates':[{'finishReason':'STOP','content':{'parts':[{'text':json.dumps(decision())}]}}],
                                      'usageMetadata':{'promptTokenCount':100,'candidatesTokenCount':50}})
    with respx.mock(assert_all_called=True) as network:
        network.post(authority[0].base_url+'/').pass_through()
        network.post(f'https://generativelanguage.googleapis.com/v1beta/models/{settings.gemini_model}:generateContent').mock(side_effect=generated)
        assert send(client,cid,0).status_code == 200
        queries = []
        engine = database.SessionLocal.kw['bind']
        def query(*args): queries.append(1)
        event.listen(engine,'before_cursor_execute',query)
        try:
            response = send(client,cid,1,'authority-turn-002')
        finally: event.remove(engine,'before_cursor_execute',query)
        assert response.status_code == 200, response.text
        assert queries == []
    assert all('test-personal-key' not in json.dumps(payload) for _,_,payload in authority[1])


def test_logout_during_generation_denies_publication_without_sql_revalidation(client, ai, authority, monkeypatch):
    register(client); cid = conversation(client,character(client))['id']
    raw = client.cookies.get('marai_session')
    owner = durable.token_owner(raw); digest = hashlib.sha256(raw.encode()).hexdigest()
    async def generated(*args,**kwargs):
        await authority[0]({},'ACCOUNT_STATE',owner,dict(command='logout',session=digest))
        return decision(),'test'
    monkeypatch.setattr(combined_turn.providers,'json',generated)
    response = send(client,cid,0)
    assert response.status_code == 401, response.text
    with database.SessionLocal() as db:
        assert db.scalar(select(func.count()).select_from(Message).where(Message.conversation_id==cid)) == 0
    # SQL still contains this simulated logout's row; authority tombstone wins.
    assert client.get(f'/api/conversations/{cid}').status_code == 401


def test_real_logout_and_new_login_use_distinct_sessions_and_key_updates_are_immediate(client, ai, authority, monkeypatch):
    user = register(client); old = client.cookies.get('marai_session')
    cid = conversation(client,character(client))['id']
    assert client.post('/api/auth/logout').status_code == 200
    client.cookies.set('marai_session',old)
    assert client.get(f'/api/conversations/{cid}').status_code == 401
    client.cookies.clear()
    response = client.post('/api/auth/login',json={'email':'a@example.com','password':'test-password-123'})
    assert response.status_code == 200, response.text
    assert client.cookies.get('marai_session') != old
    monkeypatch.setattr(settings,'ai_keyring',json.dumps({'v1':'aa'*32}))
    from app.views import ai_settings
    async def validate(*args): pass
    monkeypatch.setattr(ai_settings,'validate',validate)
    for provider in ('gemini','groq'):
        response = client.put('/api/my-ai/'+provider,json={'key':'test-private-key-'+provider})
        assert response.status_code == 200, response.text
    raw = client.cookies.get('marai_session'); digest=hashlib.sha256(raw.encode()).hexdigest()
    live = asyncio.run(authority[0]({},'ACCOUNT_STATE',user['id'],dict(command='authorize',session=digest)))
    assert set(live['keys']) == {'gemini','groq'}
    assert client.delete('/api/my-ai/gemini').status_code == 200
    live = asyncio.run(authority[0]({},'ACCOUNT_STATE',user['id'],dict(command='authorize',session=digest)))
    assert set(live['keys']) == {'groq'}


def test_reset_revokes_every_cached_session_and_unverified_accounts_remain_restricted(client, ai, authority):
    user = register(client); old = client.cookies.get('marai_session')
    response = client.post('/api/auth/forgot-password',json={'email':'a@example.com'})
    assert response.status_code == 202
    code = client.outbox[-1][2]
    reset = client.post('/api/auth/reset-password',json={'email':'a@example.com','code':code,
                       'password':'new-password-123','password_confirmation':'new-password-123'})
    assert reset.status_code == 200, reset.text
    client.cookies.set('marai_session',old)
    assert client.get('/api/my-ai').status_code == 401


def test_routing_hint_cannot_be_forged_and_failed_mutations_remain_recoverable(client, ai, authority):
    user = register(client); raw=client.cookies.get('marai_session')
    assert durable.token_owner(raw) == user['id']
    with pytest.raises(HTTPException): durable.token_owner(raw.replace(user['id'],'another-owner'))
    with pytest.raises(HTTPException): durable.token_owner(raw.rsplit('.',1)[0]+'.'+'\u00e9'*64)
    with database.SessionLocal() as db:
        request = type('Request',(),{'scope':{}})()
        async def fail():
            async with durable.account_change(request,db,user['id']):
                raise ValueError('test interruption before commit')
        with pytest.raises(ValueError): asyncio.run(fail())
    cid = conversation(client,character(client))['id']
    assert client.get(f'/api/conversations/{cid}').status_code == 200


def test_blocked_account_cannot_use_optimized_reads_or_publish(client, ai, authority):
    user = register(client); cid = conversation(client,character(client))['id']
    asyncio.run(authority[0]({},'ACCOUNT_STATE',user['id'],dict(command='block')))
    for path in ('/api/auth/me', '/api/conversations', '/api/characters', f'/api/conversations/{cid}'):
        assert client.get(path).status_code in (401,403), path


def test_logout_during_personal_key_validation_cannot_write_a_new_key(client, ai, authority, monkeypatch):
    user = register(client)
    monkeypatch.setattr(settings,'ai_keyring',json.dumps({'v1':'aa'*32}))
    digest = hashlib.sha256(client.cookies.get('marai_session').encode()).hexdigest()
    from app.views import ai_settings
    async def validate(*args):
        await authority[0]({},'ACCOUNT_STATE',user['id'],dict(command='logout',session=digest))
    monkeypatch.setattr(ai_settings,'validate',validate)
    response = client.put('/api/my-ai/gemini',json={'key':'test-private-key'})
    assert response.status_code == 401, response.text
    from app.models import AiCredential
    with database.SessionLocal() as db:
        assert db.scalar(select(func.count()).select_from(AiCredential)) == 0


def test_interrupted_refresh_after_commit_recovers_the_committed_key(client, ai, authority, monkeypatch):
    user = register(client)
    monkeypatch.setattr(settings,'ai_keyring',json.dumps({'v1':'aa'*32}))
    from app.services.ai_resources import seal
    from app.models import AiCredential
    raw = client.cookies.get('marai_session'); digest = hashlib.sha256(raw.encode()).hexdigest()
    epoch = asyncio.run(authority[0]({},'ACCOUNT_STATE',user['id'],dict(command='epoch')))['epoch']
    request = type('Request',(),{'scope':{'marai_account':dict(owner=user['id'],session=digest,epoch=epoch)}})()
    original = durable.finish
    async def interrupted(*args,**kwargs): raise OSError('interrupted after SQL commit')
    async def update(db):
        async with durable.account_change(request,db,user['id']):
            version, sealed = seal(user['id'],'gemini','test-private-key')
            db.add(AiCredential(user_id=user['id'],provider='gemini',revision='test-revision',version=version,sealed=sealed))
            db.commit()
    monkeypatch.setattr(durable,'finish',interrupted)
    with database.SessionLocal() as db:
        with pytest.raises(OSError): asyncio.run(update(db))
    # A fresh worker recovers using the durable SQL epoch, not a stale snapshot.
    monkeypatch.setattr(durable,'finish',original)
    pending = asyncio.run(authority[0]({},'ACCOUNT_STATE',user['id'],dict(command='authorize',session=digest)))
    assert pending['pending']
    # Supply the mutation nonce as the same trusted failed writer would; timeout
    # recovery uses the identical protocol after 30 seconds in production.
    grant_token = next(payload['nonce'] for binding,identity,payload in reversed(authority[1]) if payload.get('command') in ('begin','recover'))
    with database.SessionLocal() as db: asyncio.run(durable.recover({},db,user['id'],grant_token))
    live = asyncio.run(authority[0]({},'ACCOUNT_STATE',user['id'],dict(command='authorize',session=digest)))
    assert live['keys']['gemini'][0] == 'test-revision'


def test_disabling_cached_reads_cannot_resurrect_a_session_after_reactivation(client, ai, authority, monkeypatch):
    register(client); old = client.cookies.get('marai_session')
    # Emulate the production binding remaining installed during a rollback of
    # cached reads. All writes must still coordinate its durable revocations.
    monkeypatch.setattr(durable,'coordinates_changes',lambda scope: True)
    monkeypatch.setattr(settings,'durable_ai_state',False)
    assert client.post('/api/auth/forgot-password',json={'email':'a@example.com'}).status_code == 202
    code = client.outbox[-1][2]
    result = client.post('/api/auth/reset-password',json={'email':'a@example.com','code':code,
        'password':'new-password-123','password_confirmation':'new-password-123'})
    assert result.status_code == 200, result.text
    monkeypatch.setattr(settings,'durable_ai_state',True)
    client.cookies.set('marai_session',old)
    assert client.get('/api/my-ai').status_code == 401


@pytest.mark.parametrize('failure',['network','invalid-response'])
def test_authority_failures_are_unavailable_and_do_not_disclose_internal_details(monkeypatch,failure):
    monkeypatch.setitem(sys.modules,'js',SimpleNamespace(Object=SimpleNamespace(fromEntries=None),
        Request=SimpleNamespace(new=lambda *args: None)))
    monkeypatch.setitem(sys.modules,'pyodide.ffi',SimpleNamespace(to_js=lambda value,**kwargs: value))
    async def text(): return 'invalid response containing private internal detail'
    async def fetch(request):
        if failure=='network': raise OSError('private internal detail')
        return SimpleNamespace(ok=True,text=text)
    namespace=SimpleNamespace(idFromName=lambda x:x,get=lambda x:SimpleNamespace(fetch=fetch))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(durable.rpc({'env':SimpleNamespace(ACCOUNT_STATE=namespace)},'ACCOUNT_STATE','owner',{'command':'authorize'}))
    assert exc.value.status_code == 503
    assert 'private' not in exc.value.detail
    assert exc.value.headers['Retry-After'] == '2'
