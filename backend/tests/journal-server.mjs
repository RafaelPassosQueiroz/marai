// Loopback-only bridge used by pytest. No external providers or Cloudflare resources.
import { createServer } from 'node:http';
import { ConversationJournal } from '../conversation-journal.mjs';
import { sqliteStorage } from './sqlite-storage.mjs';
import { AccountState } from '../account-state.mjs';
import { AiCapacity } from '../ai-capacity.mjs';

const actors = new Map();
let clockOffset = 0;
const realNow = Date.now;
Date.now = () => realNow() + clockOffset;
function actor(id, binding = 'CONVERSATIONS') {
  id = binding + '/' + id;
  if (actors.has(id)) return actors.get(id);
  const data = new Map(); let alarm = null, pending = Promise.resolve();
  const storage = {
    async get(k) { return structuredClone(data.get(k)); }, async put(k, v) { data.set(k, structuredClone(v)); },
    async delete(k) { data.delete(k); }, async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; }, async deleteAlarm() { alarm = null; },
    async transaction(fn) {
      const saved = structuredClone(data), before = alarm;
      try { return await fn(storage); } catch (error) {
        data.clear(); for (const [key, value] of saved) data.set(key, value); alarm = before; throw error;
      }
    },
  };
  const ctx = { storage: sqliteStorage(storage).storage, blockConcurrencyWhile(fn) {
    const work = pending.then(fn); pending = work.catch(() => {}); return work;
  } };
  const namespace = name => ({ idFromName: value => value, get: value => ({ fetch: request => actor(value, name).fetch(request) }) });
  const env = { CONVERSATION_WRITES: { async send() {} }, CONVERSATIONS: namespace('CONVERSATIONS'), AI_CAPACITY: namespace('AI_CAPACITY') };
  const journal = binding === 'ACCOUNT_STATE' ? new AccountState(ctx, env)
    : binding === 'AI_CAPACITY' ? new AiCapacity(ctx) : new ConversationJournal(ctx, env);
  actors.set(id, journal); return journal;
}
const server = createServer(async (req, res) => {
  try {
    let body = ''; for await (const part of req) body += part;
    const values = JSON.parse(body);
    if (values.test_command === 'advance-clock') {
      clockOffset += values.milliseconds;
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); return;
    }
    const response = await actor(values.identity || values.conversation_id, values.binding).fetch(new Request('https://journal/', { method: 'POST', body }));
    res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(await response.text());
  } catch { res.writeHead(500); res.end('{}'); }
});
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\n'));
