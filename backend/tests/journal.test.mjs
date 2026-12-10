import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConversationJournal } from '../conversation-journal.mjs';

export function fixture() {
  const data = new Map();
  let alarm = null;
  let chain = Promise.resolve();
  const storage = {
    async get(k) { return structuredClone(data.get(k)); },
    async put(k, v) { assert.ok(Buffer.byteLength(JSON.stringify(v)) < 128 * 1024); data.set(k, structuredClone(v)); },
    async delete(k) { data.delete(k); },
    async getAlarm() { return alarm; }, async setAlarm(v) { alarm = v; }, async deleteAlarm() { alarm = null; },
    async transaction(fn) {
      const snapshot = structuredClone(data), oldAlarm = alarm;
      try { return await fn(storage); }
      catch (error) { data.clear(); for (const [k, v] of snapshot) data.set(k, v); alarm = oldAlarm; throw error; }
    },
  };
  const ctx = { storage, blockConcurrencyWhile(fn) { const next = chain.then(fn); chain = next.catch(() => {}); return next; } };
  const sent = [];
  const env = { CONVERSATION_WRITES: { async send(body) { sent.push(body); } } };
  const actor = new ConversationJournal(ctx, env);
  const call = async (command, values = {}) => {
    const response = await actor.fetch(new Request('https://journal/', { method: 'POST',
      body: JSON.stringify({ command, owner: 'owner', ...values }) }));
    return { status: response.status, retry: response.headers.get('Retry-After'), body: await response.json() };
  };
  const seed = async (messages = []) => call('seed', { seed: { view: { id: 'conversation', title: 'Title' },
    version: 0, messages, summary: '', summary_count: 0 } });
  const turn = async (version, id = 'request-' + version) => {
    const claim = await call('claim', { version, request_id: id, token: id, hash: id });
    assert.equal(claim.status, 200);
    return call('complete', { token: id, base_version: version, operation: {
      request_id: id, summary: 'Memory', summary_count: 0, updated_at: new Date().toISOString(),
      messages: [{ id: 'user-' + version, role: 'user', provider: 'user', content: 'Hello', sequence: version * 2, revision: 0 },
        { id: 'reply-' + version, role: 'assistant', provider: 'test', content: 'Reply', native_speech: true, sequence: version * 2 + 1, revision: 0 }],
    } });
  };
  return { actor, ctx, env, data, call, seed, turn, sent, alarm: () => alarm };
}

test('pending context is immediately authoritative, survives restart and includes previous unsaved turns', async () => {
  const f = fixture(); await f.seed();
  await f.turn(0); await f.turn(1);
  const restarted = new ConversationJournal(f.ctx, f.env);
  const result = await restarted.execute({ command: 'head', owner: 'owner' });
  assert.equal(result.view.version, 2); assert.equal(result.view.persisted_version, 0);
  assert.deepEqual(result.view.messages.map(m => m.sequence), [0, 1, 2, 3]);
  assert.ok(f.alarm());
});

for (const concurrency of [1, 5, 10, 50, 100, 150]) test(`one external generation lease among ${concurrency} simultaneous requests`, async () => {
  const f = fixture(); await f.seed();
  const results = await Promise.all(Array.from({ length: concurrency }, (_, i) => f.call('claim', {
    version: 0, request_id: 'id-' + i, hash: 'hash-' + i, token: 'token-' + i,
  })));
  assert.equal(results.filter(r => r.status === 200).length, 1);
  assert.equal(results.filter(r => r.status === 409).length, concurrency - 1);
});

test('idempotency before/after SQL acknowledgement; changed payload cannot reuse an id', async () => {
  const f = fixture(); await f.seed(); await f.turn(0);
  for (let i = 0; i < 2; i++) {
    const r = await f.call('claim', { request_id: 'request-0', hash: 'request-0', version: 0 });
    assert.equal(r.body.completed, true); assert.equal(r.body.view.version, 1);
    assert.equal((await f.call('claim', { request_id: 'request-0', hash: 'different' })).status, 409);
    await f.call('ack', { version: 1 });
  }
  assert.equal(f.alarm(), null);
});

test('bounded context, ordered pending archive and recovery after Queue quota/expiry', async () => {
  const f = fixture(); await f.seed();
  for (let i = 0; i < 25; i++) await f.turn(i);
  const head = (await f.call('head')).body.view;
  assert.equal(head.messages.length, 40); assert.equal(head.history_before, 10);
  const page = (await f.call('history', { before: 10 })).body.messages;
  assert.deepEqual(page.map(m => m.sequence), Array.from({ length: 10 }, (_, i) => i));
  f.env.CONVERSATION_WRITES.send = async () => { throw new Error('free quota exceeded'); };
  await assert.rejects(() => f.actor.alarm());
  assert.ok(f.alarm() > Date.now());
  assert.equal((await f.call('pending')).body.operations.length, 10);
  f.env.CONVERSATION_WRITES.send = async body => f.sent.push(body);
  await f.actor.alarm(); assert.deepEqual(f.sent, [{ conversation_id: 'conversation', owner: 'owner' }]);
});

test('owner isolation, stale claims, deleted conversations and safe lease cancellation', async () => {
  const f = fixture(); await f.seed();
  assert.equal((await f.call('head', { owner: 'another-user' })).status, 404);
  assert.equal((await f.call('claim', { version: 1 })).status, 409);
  await f.call('claim', { version: 0, request_id: 'one', hash: 'one', token: 'one' });
  await f.call('abort', { token: 'someone-else' });
  assert.equal((await f.call('claim', { version: 0 })).status, 409);
  await f.call('abort', { token: 'one' });
  await f.turn(0);
  await f.call('delete');
  assert.equal((await f.call('head')).status, 404);
  assert.equal((await f.call('seed', { seed: {} })).status, 404);
  assert.equal((await f.call('complete', { token: 'one', base_version: 0 })).status, 404);
  assert.equal((await f.call('delete')).status, 200);
});

test('large multilingual bounded context is split below the storage value limit', async () => {
  const f = fixture();
  await f.seed(Array.from({ length: 40 }, (_, i) => ({ id: String(i), sequence: i, role: 'assistant',
    content: '\u65e5'.repeat(4000), provider: 'test' })));
  const state = (await f.call('head')).body.state;
  assert.equal(state.messages.length, 40);
  assert.ok(f.data.size > 10);
});

test('expired leases recover safely and cannot change the original request payload', async () => {
  const f = fixture(); await f.seed();
  const original = Date.now; let time = original(); Date.now = () => time;
  try {
    await f.call('claim', { request_id: 'one', hash: 'original', version: 0, token: 'old' });
    time += 200000;
    assert.equal((await f.call('claim', { request_id: 'one', hash: 'changed', version: 0, token: 'new' })).status, 409);
    assert.equal((await f.call('claim', { request_id: 'one', hash: 'original', version: 0, token: 'new' })).status, 200);
    assert.equal((await f.call('complete', { token: 'old', base_version: 0 })).status, 409);
  } finally { Date.now = original; }
});

test('native speech decisions are invalidated when policy changes', async () => {
  const f = fixture(); await f.seed(); await f.turn(0);
  assert.equal((await f.call('head')).body.view.messages.at(-1).native_speech, true);
  assert.equal((await f.call('head', { policy: 'new-policy' })).body.view.messages.at(-1).native_speech, undefined);
});
