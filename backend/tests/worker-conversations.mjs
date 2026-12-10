// Full local Python Workers + SQLite DO + Queues + disposable PostgreSQL.
// No production endpoints, credentials, deployments or real model traffic.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = resolve('.'), tmp = tmpdir();
const authOnly = process.env.MARAI_AUTH_ONLY === '1';
const timingEnabled = process.env.MARAI_SERVER_TIMING === '1';
const timingToken = 'local-server-timing-test-token-' + 'a'.repeat(32);
let lastTiming = '', audioTiming;
const scratch = mkdtempSync(join(tmp, 'marai-journal-runtime-'));
const project = join(scratch, 'backend');
const python = join(root, '.venv', 'Scripts', 'python.exe');
const cli = process.env.MARAI_WRANGLER_CLI || join(tmp, 'marai-worker-review-tools', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const require = createRequire(join(tmp, 'marai-worker-review-db', 'package.json'));
const { default: EmbeddedPostgres } = await import(pathToFileURL(require.resolve('embedded-postgres')));
const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
const port = socket.address().port; await new Promise(done => socket.close(done));
const basePg = `postgres://local_test:local_test@127.0.0.1:${port}`;
const pgUrl = basePg + '/marai_journal_test';
const database = new EmbeddedPostgres({ databaseDir: join(scratch, 'postgres'), user: 'local_test',
  password: 'local_test', port, persistent: false, onLog() {} });
const session = 'isolated-test-session-only';
const calls = [];
const upstream = createServer(async (req, res) => {
  const parts = []; for await (const chunk of req) parts.push(chunk);
  const bytes = Buffer.concat(parts);
  const body = JSON.parse(bytes);
  const system = body.systemInstruction?.parts?.[0]?.text || '';
  let text, kind;
  if (system.includes('"input_safe"')) {
    kind = 'combined';
    text = JSON.stringify({ input_safe: true, profile_safe: true, memory_safe: true, reply_safe: true, speech_safe: true, has_speech: true,
      transcript: body.contents.at(-1).parts.some(p => p.inlineData) ? 'I enjoy music.' : '',
      reply: 'Music is wonderful. What do you like?', memory: 'We talked about music.' });
  } else if (system.includes('classifier for MARAI')) { kind = 'moderation'; text = '{"blocked":false,"speech_blocked":false}'; }
  else if (system.includes('Summarize conversation facts')) { kind = 'summary'; text = 'We talked about music.'; }
  else { kind = 'generation'; text = 'Music is wonderful. What do you like?'; }
  calls.push({ kind, bytes: bytes.length });
  await new Promise(done => setTimeout(done, 80));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 20 } }));
});
let worker, exited, started = false, log = '';
const metrics = new Map(); let lastMetric;
try {
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port;
  mkdirSync(project);
  for (const path of ['app', 'worker.py', 'prepare-worker.mjs', 'package.json', 'wrangler.jsonc',
    'password_worker.py', 'wrangler-password.jsonc', 'wrangler-conversations.jsonc', 'conversation-journal.mjs', 'conversation-state.mjs', 'account-state.mjs', 'ai-capacity.mjs'])
    cpSync(process.env.MARAI_REFERENCE_BACKEND && ['app','worker.py','conversation-journal.mjs'].includes(path)
      ? join(process.env.MARAI_REFERENCE_BACKEND,path) : join(root, 'backend', path), join(project, path), { recursive: true });
  if (process.env.MARAI_REFERENCE_BACKEND) {
    const privateEntry=join(project,'conversation-journal.mjs');
    writeFileSync(privateEntry,readFileSync(privateEntry,'utf8') + '\nexport { AccountState } from "./account-state.mjs";\nexport { AiCapacity } from "./ai-capacity.mjs";\n');
  }
  if (!process.env.MARAI_REFERENCE_BACKEND) {
    // Fault injection exists only in this disposable private-worker copy.
    const authorityPath=join(project,'account-state.mjs');
    writeFileSync(authorityPath,readFileSync(authorityPath,'utf8').replace('const b = await request.json();', `const b = await request.json();
      if (b.command === '__test_expire') {
        this.sql('UPDATE account SET started=?', Date.now()-31000); return Response.json({ok:true});
      }
      if (b.command === '__test_fail_finish') { this.testFinishFailures=2; return Response.json({ok:true}); }
      if (b.command === 'finish' && this.testFinishFailures>0) {
        this.testFinishFailures--; return Response.json({detail:'Simulated local fault'}, {status:503});
      }`));
  }
  cpSync(join(root, 'backend', 'python_modules'), join(project, 'python_modules'), { recursive: true });
  cpSync(join(root, 'frontend', 'dist-cloudflare'), join(scratch, 'frontend', 'dist-cloudflare'), { recursive: true });
  for (const file of ['app/services/providers.py', 'app/services/voice.py']) {
    const path = join(project, file);
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll('https://generativelanguage.googleapis.com', upstreamUrl)
      .replaceAll('https://api.groq.com', upstreamUrl).replaceAll(/http:\/\/127\.0\.0\.1:\d+/g,upstreamUrl));
  }
  // Test-only baseline endpoint exists solely in the disposable copy.
  const entry = join(project, 'worker.py');
  writeFileSync(entry, readFileSync(entry, 'utf8') + `
from fastapi import Depends, Request as ApiRequest
from app.database import get_db
from app.schemas import TurnInput
from app.services.ai_resources import ai_user
from app.viewmodels.conversation import submit_turn
import app.diagnostics as diagnostics
diagnostics.randrange = lambda _: 0
@app.post('/api/__test/legacy/{cid}')
async def legacy(cid: str, data: TurnInput, request: ApiRequest, user=Depends(ai_user), db=Depends(get_db)):
    return await submit_turn(cid, data, user, db, request.scope, request.state.session_token_hash, incremental=True)
@app.post('/api/__test/auth-barrier')
async def auth_barrier(request: ApiRequest):
    from app.services.durable_resources import rpc
    values = await request.json()
    return await rpc(request.scope, 'ACCOUNT_STATE', 'tester', values)
`);
  await database.initialise(); await database.start(); started = true;
  execFileSync(python, ['-c', `import psycopg, sys
with psycopg.connect(sys.argv[1], autocommit=True) as conn:
    conn.execute("CREATE DATABASE marai_journal_test TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'")`, basePg + '/postgres'], { stdio: 'inherit' });
  const env = { ...process.env, DATABASE_URL: pgUrl.replace('postgres:', 'postgresql+psycopg:'), PYTHONDONTWRITEBYTECODE: '1' };
  execFileSync(python, ['-c', `
import hashlib, sys
from app.database import Base, engine, SessionLocal
from app.models import User, Session, Character, Conversation, Message, now
from app.schemas import CharacterInput
from app.passwords import hasher
from datetime import timedelta
Base.metadata.create_all(engine)
with SessionLocal.begin() as db:
    db.add(User(id='tester',name='Local Test',email='local@example.com',email_verified_at=now(),password_hash=hasher.hash('local-test-password')))
    db.flush()
    db.add(Session(token_hash=hashlib.sha256(sys.argv[1].encode()).hexdigest(),user_id='tester',expires_at=now()+timedelta(hours=1)))
    char=CharacterInput(name='Sam').model_dump()
    db.add(Character(id='friend',user_id='tester',**char))
    db.flush()
    for mode in ('old','new'):
        for size in (10,100,1000):
            cid=mode+str(size)
            db.add(Conversation(id=cid,user_id='tester',character_id='friend',snapshot=char,language='en',level='B1',scene='park',
                title='Test conversation',summary='We talked about music.' if size>40 else '',summary_count=max(0,size-20)))
            db.flush()
            for n in range(size):
                db.add(Message(conversation_id=cid,sequence=n,role='user' if n%2==0 else 'assistant',content='I like music.',provider='test'))
    for i in range(10):
        owner='load-user-'+str(i)
        db.add(User(id=owner,name='Load Test',email=owner+'@example.test',email_verified_at=now()))
        db.flush()
        db.add(Session(token_hash=hashlib.sha256(owner.encode()).hexdigest(),user_id=owner,expires_at=now()+timedelta(hours=1)))
        db.add(Character(id='friend-'+owner,user_id=owner,**char))
        db.flush()
        for n in (1,5,10):
            db.add(Conversation(id='load-'+str(n)+'-'+str(i),user_id=owner,character_id='friend-'+owner,snapshot=char,
                language='en',level='B1',scene='park',title='Load conversation'))
`, session], { cwd: project, env, stdio: 'inherit' });
  console.log('Disposable database and copied Python Worker ready: ' + scratch);
  worker = spawn(process.execPath, [cli, 'dev', '--local', '--config', 'wrangler.jsonc',
    '--config', 'wrangler-password.jsonc', '--config', 'wrangler-conversations.jsonc',
    '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0',
    '--var', 'GEMINI_API_KEY:local-only-key', '--var', 'SHARED_GEMINI_ENABLED:true',
    '--var', 'DURABLE_AI_STATE:' + (process.env.MARAI_DURABLE_AI_STATE === '1' ? 'true' : 'false'),
    '--var', 'AUTH_CODE_SECRET:' + 'ab'.repeat(32),
    '--var', 'DIAGNOSTICS_SAMPLE_PERCENT:5',
    '--var', 'DIAGNOSTICS_ENABLED:' + timingEnabled,
    '--var', 'DIAGNOSTICS_TOKEN:' + timingToken,
    '--var', 'AI_SHARED_MODELS:{"gemini":["gemini-3.5-flash-lite"]}'], {
    cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, CI: '1',
      WRANGLER_SEND_METRICS: 'false', CHOKIDAR_USEPOLLING: 'true',
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: pgUrl },
  });
  exited = once(worker, 'exit');
  const base = await Promise.race([new Promise((done, reject) => {
    const receive = chunk => {
      log += chunk;
      for (const line of log.split('\n')) {
        const start=line.indexOf('{"event":"marai_performance"');
        if (start>=0) try { const m=JSON.parse(line.slice(start)); if(m.interaction) metrics.set(m.interaction,m); } catch {}
      }
      const ready = /Ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(log);
      if (ready) done(ready[1]);
      if (log.includes('runtime failed to start')) reject(new Error('Runtime startup failed'));
    };
    worker.stdout.on('data', receive); worker.stderr.on('data', receive); worker.on('error', reject);
  }), exited.then(([code]) => { throw new Error('Local Worker exited ' + code); })]);
  async function call(path, json, form, cookie = session, detail = false) {
    const correlation=randomUUID();
    const response = await fetch(base + path, { method: json || form ? 'POST' : 'GET',
      headers: { Cookie: 'marai_session=' + cookie, Origin: base, 'X-Marai-Interaction':correlation,
        ...(timingEnabled ? {Authorization:'Marai-Diagnostics '+timingToken} : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: form || (json ? JSON.stringify(json) : undefined), signal: AbortSignal.timeout(45000) });
    const body = await response.json();
    if (timingEnabled) {
      lastTiming=response.headers.get('Server-Timing') || '';
      assert.ok(lastTiming.includes('backend.total;dur='));
      assert.ok(lastTiming.includes('worker.ingress;dur='));
      assert.ok(lastTiming.length<=6144 && !lastTiming.includes(timingToken));
    }
    for (let i=0;i<20&&!metrics.has(correlation.replaceAll('-',''));i++) await new Promise(done=>setTimeout(done,10));
    lastMetric=metrics.get(correlation.replaceAll('-',''));
    assert.equal(response.status, 200, path + ': ' + JSON.stringify(body));
    return detail ? { body, metric:lastMetric } : body;
  }
  assert.equal((await call('/api/config')).max_audio_seconds, 120);
  if (timingEnabled) assert.equal((await fetch(base+'/api/config')).headers.has('Server-Timing'),false);
  const results = [];
  for (const size of (authOnly ? [] : [10, 100, 1000])) {
    for (const mode of ['old', 'new']) {
      const cid = mode + size;
      const path = mode === 'old' ? '/api/__test/legacy/' + cid : '/api/conversations/' + cid + '/turn';
      let version = 0;
      const samples = [], counts = [], bytes = [], stages = [], sql = [];
      for (let n = 0; n < 4; n++) {
        const first = calls.length, before = performance.now();
        const result = await call(path, { action: 'message', text: 'I enjoy music.', expected_version: version,
          request_id: `${mode}-${size}-turn-000${n}` });
        const elapsed = performance.now() - before; version = result.version;
        if (mode === 'new') assert.equal(result.async_conversation, true);
        if (n) { samples.push(elapsed); counts.push(calls.length - first); bytes.push(calls.slice(first).reduce((a, c) => a + c.bytes, 0));
          stages.push(lastMetric?.stages_ms); sql.push(lastMetric?.counts.sql??0); }
      }
      samples.sort((a, b) => a - b);
      results.push({ history: size, flow: mode, median_ms: Math.round(samples[Math.floor(samples.length / 2)]),
        max_ms: Math.round(samples.at(-1)), model_calls: counts, request_bytes: bytes, sql, stages });
      if (mode === 'new') {
        let head;
        for (let attempt = 0; attempt < 25; attempt++) {
          head = await call('/api/conversations/' + cid + '?limit=40');
          if (head.persisted_version === version) break;
          await new Promise(done => setTimeout(done, 400));
        }
        assert.equal(head.persisted_version, version, 'Queue did not confirm PostgreSQL persistence');
        const before = calls.length;
        const duplicate = await call(path, { action: 'message', text: 'I enjoy music.', expected_version: 0,
          request_id: `${mode}-${size}-turn-0000` });
        assert.equal(duplicate.version, version); assert.equal(calls.length, before);
      }
    }
  }
  if (!authOnly) {
  const wav = Buffer.alloc(32044);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(32000, 40);
  for (let i = 0; i < 16000; i++) wav.writeInt16LE(Math.round(1000 * Math.sin(i / 10)), 44 + i * 2);
  const form = new FormData(); form.set('audio', new Blob([wav], { type: 'audio/wav' }), 'test.wav');
  form.set('request_id', 'audio-native-test-0001'); form.set('expected_version', '4');
  const beforeAudio = calls.length;
  const audioReply = await call('/api/conversations/new1000/audio-turn', undefined, form);
  assert.equal(calls.length - beforeAudio, 1); assert.equal(calls.at(-1).kind, 'combined');
  assert.equal(audioReply.messages.at(-2).content, 'I enjoy music.');
  assert.equal(audioReply.messages.at(-1).native_speech, true);
  if (timingEnabled) {
    for(const name of ['auth','credentials','quota.reserve','audio.read','audio.validate','audio.encode','context.load',
      'context.prepare','ai.1.gemini.turn','authority.authorize','authority.publish','durable.commit'])
      assert.ok(lastTiming.includes(name+';dur='),name);
    audioTiming=lastTiming;
  }
  }
  const concurrent = [];
  if (process.env.MARAI_DURABLE_AI_STATE === '1' && !authOnly) for (const n of [1,5,10]) {
    for (let i=0;i<n;i++) await call(`/api/conversations/load-${n}-${i}`,undefined,undefined,'load-user-'+i);
    const first = calls.length, begin = performance.now();
    const turns = await Promise.all(Array.from({length:n}, async (_,i) => {
      const start=performance.now();
      const r=await call(`/api/conversations/load-${n}-${i}/turn`,{ action:'message',text:'I enjoy music.',
        expected_version:0,request_id:`load-turn-${n}-${i}-001` },undefined,'load-user-'+i,true);
      assert.equal(r.body.version,1); assert.equal(r.metric?.counts.sql??0,0);
      return Math.round(performance.now()-start);
    }));
    assert.equal(calls.length-first,n);
    concurrent.push({ users:n, successful:n, duplicate_generations:0,sql_per_turn:0,elapsed_ms:Math.round(performance.now()-begin),turn_ms:turns });
  }
  let authentication;
  if (process.env.MARAI_DURABLE_AI_STATE === '1' && !process.env.MARAI_REFERENCE_BACKEND) {
    const login=async()=>{
      const response=await fetch(base+'/api/auth/login',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},
        body:JSON.stringify({email:'local@example.com',password:'local-test-password'}),signal:AbortSignal.timeout(45000)});
      const body=await response.json(); assert.equal(response.status,200,JSON.stringify(body));
      const token=/marai_session=([^;]+)/.exec(response.headers.get('Set-Cookie'))?.[1];
      assert.ok(token); return token;
    };
    const original=await login();
    let state=await call('/api/__test/auth-barrier',{command:'epoch'});
    await call('/api/__test/auth-barrier',{command:'begin',nonce:'interrupted-login',expected_epoch:state.epoch});
    await call('/api/__test/auth-barrier',{command:'__test_expire'});
    const recovered=await login();
    const simultaneous=await Promise.all([login(),login()]);
    assert.notEqual(simultaneous[0],simultaneous[1]);
    await call('/api/__test/auth-barrier',{command:'__test_fail_finish'});
    const afterFault=await login();
    // Also test the real pg8000 row lock and conditional epoch reconciliation.
    execFileSync(python,['-c',`from app.database import SessionLocal
from app.models import AiCapacity
with SessionLocal.begin() as db:
    row=db.get(AiCapacity,'account-state/tester')
    row.value={'epoch':row.value['epoch']+20}
`],{cwd:project,env,stdio:'inherit'});
    const reconciled=await login();
    for(const token of [session,original,recovered,...simultaneous,afterFault,reconciled])
      assert.equal((await call('/api/auth/me',undefined,undefined,token)).id,'tester');
    state=await call('/api/__test/auth-barrier',{command:'epoch'});
    assert.equal(state.pending,false);
    authentication={password_kdf:'local Python Durable Object / Argon2id',expired_login_recovered:true,
      simultaneous_logins:2,finish_fault_recovered:true,postgres_epoch_drift_recovered:true,valid_sessions_preserved:7};
  }
  console.log(JSON.stringify({ runtime: 'local workerd/Pyodide', mode: authOnly?'authentication only':'full', mock_model_latency_ms: 80,
    production_cpu_measured: false, queue_postgresql_confirmed: !authOnly, direct_audio_calls: authOnly?0:1, results, concurrent,authentication,
    server_timing:timingEnabled?{authorized_only:true,audio:audioTiming}:undefined }, null, 2));
} catch (error) {
  console.error(log.slice(-10000)); throw error;
} finally {
  if (worker) { worker.kill(); await exited; }
  await new Promise(done => upstream.close(done));
  if (started) await database.stop();
}
