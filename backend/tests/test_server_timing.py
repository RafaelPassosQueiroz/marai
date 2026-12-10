import asyncio
import io
import json
import wave

import httpx
import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import SecretStr

from app.config import settings
from app import database, diagnostics
from app.services.providers import providers
from conftest import register, character, conversation
from test_async_conversation import journal_node
from test_combined_turn import decision

TOKEN='local-diagnostic-test-token-only-'+'a'*32
HEADERS={'Authorization':'Marai-Diagnostics '+TOKEN}


@pytest.fixture
def diagnostic(monkeypatch):
    monkeypatch.setattr(settings,'diagnostics_enabled',True)
    monkeypatch.setattr(settings,'diagnostics_token',SecretStr(TOKEN))
    monkeypatch.setattr(settings,'diagnostics_sample_percent',0)


@pytest.mark.parametrize('enabled,secret,header,expected',[
    (False,TOKEN,HEADERS,False),(True,'',HEADERS,False),(True,TOKEN,{},False),
    (True,TOKEN,{'Authorization':'Marai-Diagnostics wrong'},False),
    (True,TOKEN,{'Authorization':'Bearer '+TOKEN},False),
    (True,TOKEN,HEADERS,True),
])
def test_complete_timings_require_explicit_enablement_and_authorization(client,monkeypatch,enabled,secret,header,expected,capsys):
    monkeypatch.setattr(settings,'diagnostics_enabled',enabled)
    monkeypatch.setattr(settings,'diagnostics_token',SecretStr(secret))
    monkeypatch.setattr(settings,'diagnostics_sample_percent',0)
    response=client.get('/api/config',headers=header)
    assert response.status_code==200
    assert ('server-timing' in response.headers)==expected
    assert ('x-marai-diagnostic-id' in response.headers)==expected
    assert TOKEN not in str(response.headers)
    assert not capsys.readouterr().out


def test_header_is_bounded_and_drops_private_or_injected_labels(diagnostic,capsys):
    test=FastAPI(); test.add_middleware(diagnostics.DiagnosticsMiddleware)
    @test.get('/api/probe')
    async def probe():
        with diagnostics.stage('auth'): await asyncio.sleep(.005)
        with diagnostics.stage('secret-private-conversation-content'): pass
        for _ in range(40):
            try:
                with diagnostics.ai_attempt('gemini','turn',True): raise httpx.ReadTimeout('sensitive error body')
            except httpx.ReadTimeout: pass
        return {'ok':True}
    with TestClient(test) as browser:
        response=browser.get('/api/probe',headers={**HEADERS,'X-Marai-Recovery':'focus'})
    value=response.headers['server-timing']
    assert 'backend.total;dur=' in value and 'auth;dur=' in value and 'timeout' in value
    assert 'GET cause: focus' in value
    assert len(value)<=6144
    for secret in (TOKEN,'sensitive','secret-private-conversation-content'): assert secret not in value
    assert not capsys.readouterr().out


def test_sql_hooks_and_provider_attempts_preserve_requests_and_fallback(client,diagnostic,monkeypatch):
    diagnostics.track_database(database.SessionLocal.kw['bind'])
    diagnostics.track_database(database.SessionLocal.kw['bind'])  # no duplicate listeners
    register(client)
    monkeypatch.setattr(settings,'gemini_api_key','fake-gemini-private')
    monkeypatch.setattr(settings,'groq_api_key','fake-groq-private')
    monkeypatch.setattr(settings,'generation_provider','gemini')
    monkeypatch.setattr(settings,'ai_keyring','')
    monkeypatch.setattr(settings,'ai_quota_limits','{}')
    providers.unavailable_until.clear(); providers.probing.clear()
    test=FastAPI();test.add_middleware(diagnostics.DiagnosticsMiddleware)
    @test.get('/api/__timing-test')
    async def probe():
        from sqlalchemy import text
        with database.SessionLocal() as db: db.execute(text('SELECT 1'))
        value,_=await providers.complete('private system',[{'role':'user','content':'private message'}],purpose='generation')
        return {'ok':bool(value)}
    try:
        with respx.mock(assert_all_called=True) as upstream:
            upstream.post(f'https://generativelanguage.googleapis.com/v1beta/models/{settings.gemini_model}:generateContent').respond(503,json={'private':'provider response'})
            upstream.post('https://api.groq.com/openai/v1/chat/completions').respond(200,json={
                'choices':[{'finish_reason':'stop','message':{'content':'Hello'}}]})
            with TestClient(test) as browser: response=browser.get('/api/__timing-test',headers=HEADERS)
            assert len(upstream.calls)==2
        assert response.status_code==200,response.text
        header=response.headers['server-timing']
        for name in ('sql;dur=','PostgreSQL query count: 1','ai.1.gemini.generation','initial http_503','ai.2.groq.generation','fallback ok'):
            assert name in header
        for private in ('fake-gemini-private','fake-groq-private','private system','private message','provider response','SELECT'):
            assert private not in header
    finally:
        providers.unavailable_until.clear(); providers.probing.clear()


def test_audio_turn_exposes_preparation_context_commit_and_optional_transcription(client,ai,journal_node,diagnostic,monkeypatch):
    from app.services import combined_turn, voice
    from app.services.providers import AudioFallback
    register(client); cid=conversation(client,character(client))['id']
    async def direct(*args):
        with diagnostics.ai_attempt('gemini','turn'): await asyncio.sleep(.005)
        return decision(transcript='I enjoy music.'),'gemini'
    monkeypatch.setattr(combined_turn.providers,'audio_json',direct)
    sample=io.BytesIO()
    with wave.open(sample,'wb') as wav:
        wav.setnchannels(1);wav.setsampwidth(2);wav.setframerate(16000);wav.writeframes(b'\0\0'*16000)
    def send(version): return client.post(f'/api/conversations/{cid}/audio-turn',headers=HEADERS,
        data={'request_id':f'audio-timing-{version:03}','expected_version':str(version)},
        files={'audio':('private-recording-name.wav',sample.getvalue(),'audio/wav')})
    first=send(0)
    assert first.status_code==200,first.text
    for metric in ('auth;dur=','audio.read;dur=','audio.validate;dur=','audio.encode;dur=',
                   'audio.fingerprint;dur=','context.load;dur=','context.prepare;dur=','durable.commit;dur=','ai.1.gemini.turn'):
        assert metric in first.headers['server-timing'],metric
    assert 'transcription;dur=' not in first.headers['server-timing']
    async def unavailable(*args): raise AudioFallback()
    async def transcript(*args):
        with diagnostics.stage('transcription'): await asyncio.sleep(.005)
        return 'I like music.'
    async def text(*args,**kwargs): return decision(),'groq'
    monkeypatch.setattr(combined_turn.providers,'audio_json',unavailable)
    monkeypatch.setattr(voice,'transcribe',transcript)
    monkeypatch.setattr(combined_turn.providers,'json',text)
    second=send(1)
    assert second.status_code==200,second.text
    assert 'transcription;dur=' in second.headers['server-timing']
    assert 'audio.fallback;' in second.headers['server-timing']
    assert 'private-recording-name' not in str(second.headers)


def test_diagnostics_does_not_buffer_streams(diagnostic):
    from fastapi.responses import StreamingResponse
    test=FastAPI();test.add_middleware(diagnostics.DiagnosticsMiddleware)
    @test.get('/api/stream')
    async def stream():
        async def body():
            yield b'first'
            with diagnostics.stage('transcription'): await asyncio.sleep(.005)
            yield b'second'
        return StreamingResponse(body())
    with TestClient(test) as browser: result=browser.get('/api/stream',headers=HEADERS)
    assert result.content==b'firstsecond'
    assert 'backend.total' in result.headers['server-timing']
    assert 'transcription;' not in result.headers['server-timing']  # occurs after headers


@pytest.mark.parametrize('status', [200, 401, 429, 503])
def test_alternative_transcription_reports_actual_http_status(diagnostic, monkeypatch, status):
    from contextlib import asynccontextmanager
    from fastapi import HTTPException
    from app.services import ai_resources, voice
    monkeypatch.setattr(ai_resources, 'candidates', lambda _provider: [('private-fake-key', False)])
    @asynccontextmanager
    async def capacity(*_args, **_kwargs):
        yield
    monkeypatch.setattr(ai_resources, 'capacity', capacity)
    test = FastAPI(); test.add_middleware(diagnostics.DiagnosticsMiddleware)
    @test.get('/api/probe')
    async def probe():
        try:
            await voice.transcribe(b'private audio', 'private.wav', 'audio/wav', 'en')
        except HTTPException as exc:
            return {'status': exc.status_code}
        return {'ok': True}
    with respx.mock(assert_all_called=True) as upstream:
        upstream.post('https://api.groq.com/openai/v1/audio/transcriptions').respond(
            status, json={'text': 'private transcript', 'duration': 1})
        with TestClient(test) as browser: response = browser.get('/api/probe', headers=HEADERS)
        assert len(upstream.calls) == 1
    header = response.headers['server-timing']
    assert 'ai.1.groq.transcription' in header
    assert ('initial ok' if status == 200 else f'initial http_{status}') in header
    assert 'transcription;dur=' in header
    for private in ('private-fake-key', 'private audio', 'private.wav', 'private transcript'):
        assert private not in header
