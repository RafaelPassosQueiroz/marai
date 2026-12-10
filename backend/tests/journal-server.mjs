// Loopback-only bridge used by pytest. No external providers or Cloudflare resources.
import { createServer } from 'node:http';
import { ConversationJournal } from '../conversation-journal.mjs';

const actors = new Map();
function actor(id) {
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
  const journal = new ConversationJournal({ storage, blockConcurrencyWhile(fn) {
    const work = pending.then(fn); pending = work.catch(() => {}); return work;
  } }, { CONVERSATION_WRITES: { async send() {} } });
  actors.set(id, journal); return journal;
}
const server = createServer(async (req, res) => {
  try {
    let body = ''; for await (const part of req) body += part;
    const values = JSON.parse(body);
    const response = await actor(values.conversation_id).fetch(new Request('https://journal/', { method: 'POST', body }));
    res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(await response.text());
  } catch { res.writeHead(500); res.end('{}'); }
});
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\n'));
