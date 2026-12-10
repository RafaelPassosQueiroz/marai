import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiCapacity } from '../ai-capacity.mjs';
import { AccountState } from '../account-state.mjs';
import { sqliteStorage } from './sqlite-storage.mjs';

function fixture(Type, env = {}) {
  let chain = Promise.resolve();
  const { storage, metrics } = sqliteStorage({});
  const ctx = { storage, blockConcurrencyWhile(fn) { const p = chain.then(fn); chain = p.catch(() => {}); return p; } };
  const actor = new Type(ctx, env);
  if (Type === AiCapacity) actor.execute({ command: 'seed', state: {} });
  const call = async values => {
    const response = await actor.fetch(new Request('https://private/', { method: 'POST', body: JSON.stringify(values) }));
    return response.json();
  };
  return { actor, call, storage, metrics };
}
const profile = { id: 'owner', name: 'Test', email_verified: true };
async function prime(f, session = 'session') {
  return f.call({ command: 'prime', epoch: 0, profile, keys: { gemini: ['revision', 'v1', 'ciphertext'] }, session, expires: Date.now() + 100000 });
}
const reservation = (id, extra = {}) => ({ command: 'reserve', lease: 'lease-' + id, owner: 'owner-' + id,
  fingerprint: 'fp', tokens: 100, chars: 0, limits: { concurrent: 150, rpm: 10, tpm: 1000 }, margin: .8, ...extra });

for (const n of [1, 5, 10, 50, 100, 150]) test(`atomic quota reservations at concurrency ${n}`, async () => {
  const f = fixture(AiCapacity);
  const result = await Promise.all(Array.from({ length: n }, (_, i) => f.call(reservation(i))));
  assert.equal(result.filter(r => r.ok).length, Math.min(n, 8));
  const state = await f.call({ command: 'peek', fingerprint: 'fp' });
  assert.equal(state.active, Math.min(n, 8));
  assert.equal(state.usage.find(r => r.name === 'rpm').amount, Math.min(n, 8));
});

test('settlement is idempotent, attributed to its owner and cannot refund a new time window', async () => {
  const f = fixture(AiCapacity), original = Date.now; let t = original(); Date.now = () => t;
  try {
    await f.call(reservation('a'));
    const settle = { command: 'settle', lease: 'lease-a', owner: 'owner-a', tokens: 10, status: 0, latency: 5 };
    await f.call({ ...settle, owner: 'other' });
    assert.equal((await f.call({ command: 'peek', fingerprint: 'fp' })).active, 1);
    t += 61000; await f.call(reservation('b'));
    await f.call(settle); await f.call(settle);
    const state = await f.call({ command: 'peek', fingerprint: 'fp' });
    assert.equal(state.usage.find(r => r.name === 'tpm').amount, 100);
    assert.equal(state.keys[0].calls, 1);
    t += 86401000;
    assert.equal((await f.call(reservation('c'))).ok, true);
  } finally { Date.now = original; }
});

test('known quota groups share 429, unknown keys do not poison other projects, and stale successes cannot reopen a circuit', async () => {
  for (const known_group of [false, true]) {
    const f = fixture(AiCapacity);
    await f.call(reservation('a')); await f.call(reservation('b'));
    await f.call({ command: 'settle', owner: 'owner-a', lease: 'lease-a', status: 429, delay: 60, known_group, latency: 1 });
    await f.call({ command: 'settle', owner: 'owner-b', lease: 'lease-b', status: 0, tokens: 100, latency: 1 });
    assert.equal((await f.call(reservation('c'))).status, 429);
    assert.equal(Boolean((await f.call(reservation('d', { fingerprint: 'another-key' }))).denied), known_group);
  }
});

test('per-user concurrency is fair and abandoned leases expire without refunding quota', async () => {
  const f = fixture(AiCapacity), original = Date.now; let t = original(); Date.now = () => t;
  try {
    await f.call(reservation('a', { owner: 'one' })); await f.call(reservation('b', { owner: 'one' }));
    assert.equal((await f.call(reservation('c', { owner: 'one' }))).denied, true);
    assert.equal((await f.call(reservation('c', { owner: 'another' }))).ok, true);
    t += 181000;
    assert.equal((await f.call(reservation('d', { owner: 'one' }))).ok, true);
  } finally { Date.now = original; }
});

test('logout, account block and session expiry immediately deny existing sessions; priming cannot resurrect a revoked hash', async () => {
  const f = fixture(AccountState); await prime(f);
  assert.equal((await f.call({ command: 'authorize', session: 'session' })).profile.id, 'owner');
  await f.call({ command: 'logout', session: 'session' });
  assert.equal((await prime(f)).denied, true);
  assert.equal((await f.call({ command: 'authorize', session: 'session' })).denied, true);
  await prime(f, 'other-session'); await f.call({ command: 'block' });
  assert.equal((await f.call({ command: 'authorize', session: 'other-session' })).denied, true);
  const expired = fixture(AccountState);
  await expired.call({ command: 'prime', epoch: 0, profile, keys: {}, session: 'expired', expires: Date.now()-1 });
  assert.equal((await expired.call({ command: 'authorize', session: 'expired' })).denied, true);
});

test('mutation barriers deny stale credentials, finish is fenced, and reset revokes all known sessions', async () => {
  const f = fixture(AccountState); await prime(f); await prime(f, 'second');
  const grant = await f.call({ command: 'begin', nonce: 'mutation', revoke_all: true });
  assert.equal((await f.call({ command: 'authorize', session: 'session' })).pending, true);
  assert.equal((await f.call({ command: 'finish', epoch: grant.epoch, token: 'old', profile, keys: {} })).denied, true);
  await f.call({ command: 'finish', token: grant.token, epoch: grant.epoch, profile, keys: {} });
  for (const session of ['session','second']) assert.equal((await f.call({ command: 'authorize', session })).denied, true);
});

test('publication is serialized with logout, without holding a database connection or model request in the authority', async () => {
  let release, entered;
  const called = new Promise(resolve => { entered = resolve; });
  const f = fixture(AccountState, { CONVERSATIONS: { idFromName: x => x, get: () => ({ async fetch() {
    entered(); await new Promise(resolve => { release = resolve; }); return Response.json({ view: { version: 1 } });
  } }) } });
  await prime(f);
  const publishing = f.call({ command: 'publish', session: 'session', epoch: 0, conversation: 'conv', payload: {} });
  await called;
  let loggedOut = false;
  const logout = f.call({ command: 'logout', session: 'session' }).then(() => { loggedOut = true; });
  await new Promise(resolve => setTimeout(resolve, 5)); assert.equal(loggedOut, false);
  release(); assert.equal((await publishing).view.version, 1); await logout;
  assert.equal((await f.call({ command: 'publish', session: 'session', epoch: 0 })).denied, true);
});

test('invalid key tombstones survive unrelated account refresh and recovery rejects stale mutation owners', async () => {
  const f = fixture(AccountState); await prime(f);
  await f.call({ command: 'disable', session: 'session', epoch: 0, provider: 'gemini', revision: 'revision' });
  const grant = await f.call({ command: 'begin', nonce: 'old' });
  const recovery = await f.call({ command: 'recover', nonce: 'new', previous_token: 'old' });
  const finish = { command: 'finish', profile, keys: { gemini: ['revision','v1','ciphertext'] } };
  assert.equal((await f.call({ ...finish, epoch: grant.epoch, token: 'old' })).denied, true);
  await f.call({ ...finish, epoch: recovery.epoch, token: 'new' });
  assert.equal((await f.call({ command: 'authorize', session: 'session' })).keys.gemini, undefined);
});

test('quota cutover preserves old windows, cooldowns and active leases exactly once', async () => {
  const {storage}=sqliteStorage({});
  const actor=new AiCapacity({storage}), now=Math.floor(Date.now()/1000);
  assert.equal(actor.execute(reservation('first')).needs_seed,true);
  const old={rpm:[now,8],tpm:[now,800],retry_at:now+30,leases:{old:[now+100,'old-owner','fp']}};
  actor.execute({command:'seed',state:old});
  actor.execute({command:'seed',state:{}});
  assert.equal(actor.execute(reservation('first')).status,429);
  const state=actor.execute({command:'peek',fingerprint:'fp'});
  assert.equal(state.usage.find(r=>r.name==='rpm').amount,8);
  assert.equal(state.active,1);
});

test('begin and finish can be retried after lost replies without advancing epochs or reapplying snapshots', async () => {
  const f=fixture(AccountState); await prime(f);
  const begin={command:'begin',nonce:'login',expected_epoch:0,require_session:true,session:'session',auth_epoch:0};
  const first=await f.call(begin), duplicate=await f.call(begin);
  assert.deepEqual(duplicate,first);
  const finish={command:'finish',token:first.token,epoch:first.epoch,profile,keys:{},
    seed_session:{hash:'new-session',expires:Date.now()+100000}};
  assert.equal((await f.call(finish)).ok,true);
  assert.equal((await f.call({...finish,profile:{...profile,name:'stale'},seed_session:{hash:'unexpected',expires:Date.now()+100000}})).ok,true);
  const live=await f.call({command:'authorize',session:'new-session'});
  assert.equal(live.profile.name,profile.name);
  assert.equal((await f.call({command:'authorize',session:'unexpected'})).denied,true);
  assert.equal((await f.call(begin)).denied,true);
  const second=await f.call({command:'begin',nonce:'other',expected_epoch:1});
  assert.equal(second.epoch,2);
  assert.equal((await f.call(finish)).denied,true);
  assert.equal((await f.call(begin)).denied,true);
});

test('only one observer can recover an expired mutation and late writers stay fenced', async () => {
  const f=fixture(AccountState); await prime(f);
  const original=Date.now; let now=original(); Date.now=()=>now;
  try {
    const abandoned=await f.call({command:'begin',nonce:'abandoned',expected_epoch:0});
    assert.equal((await f.call({command:'recover',nonce:'early',expected_epoch:1,floor:50})).denied,true);
    now+=31000;
    const result=await Promise.all(['a','b','c'].map(nonce=>f.call({command:'recover',nonce,expected_epoch:1,floor:50})));
    const granted=result.filter(r=>r.token);
    assert.equal(granted.length,1); assert.equal(granted[0].epoch,52);
    const replay=await f.call({command:'recover',nonce:granted[0].token,expected_epoch:1,floor:50});
    assert.deepEqual(replay,granted[0]);
    assert.equal((await f.call({command:'finish',token:abandoned.token,epoch:abandoned.epoch,profile,keys:{}})).denied,true);
    await f.call({command:'finish',token:replay.token,epoch:replay.epoch,profile,keys:{}});
    assert.equal((await f.call({command:'authorize',session:'session'})).profile.id,'owner');
    const before=await f.call({command:'epoch'});
    assert.equal((await f.call({command:'recover',nonce:'unneeded',expected_epoch:52})).settled,true);
    assert.deepEqual(await f.call({command:'epoch'}),before);
  } finally { Date.now=original; }
});

test('expired legacy barriers recover without mutation receipts, while blocked accounts remain blocked', async () => {
  const f=fixture(AccountState); await prime(f);
  f.storage.sql.exec("UPDATE account SET epoch=8,mutation='legacy',started=?",Date.now()-31000);
  const grant=await f.call({command:'recover',nonce:'new',expected_epoch:8,floor:10});
  assert.equal(grant.epoch,12);
  await f.call({command:'block'});
  assert.equal((await f.call({command:'finish',token:grant.token,epoch:12,profile,keys:{}})).blocked,true);
  assert.equal((await f.call({command:'recover',nonce:'blocked',previous_token:'new',expected_epoch:12,floor:12})).blocked,true);
});
