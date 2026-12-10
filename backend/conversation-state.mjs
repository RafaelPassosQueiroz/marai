// Granular SQLite journal. No model calls, keys or public routes live here.
export class ConversationJournal {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.cached = null;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      for (const sql of [
        'CREATE TABLE IF NOT EXISTS metadata(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT,view TEXT,title TEXT,version INTEGER,persisted INTEGER,deleted INTEGER,has_user INTEGER,updated TEXT,dispatch_until INTEGER DEFAULT 0,legacy INTEGER DEFAULT 0)',
        'CREATE TABLE IF NOT EXISTS memory(id INTEGER PRIMARY KEY CHECK(id=1),text TEXT,cursor INTEGER)',
        'CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,sequence INTEGER UNIQUE,body TEXT)',
        'CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,hash TEXT,version INTEGER,body TEXT)',
        'CREATE INDEX IF NOT EXISTS pending_operations ON operations(version) WHERE body IS NOT NULL',
        'CREATE TABLE IF NOT EXISTS reservation(id INTEGER PRIMARY KEY CHECK(id=1),request TEXT,token TEXT,until INTEGER)',
        'CREATE TABLE IF NOT EXISTS migration_cleanup(id INTEGER PRIMARY KEY CHECK(id=1),parts TEXT)',
      ]) ctx.storage.sql.exec(sql);
      if (!this.rows('SELECT id FROM metadata').length) {
        const manifest = await ctx.storage.get('head');
        if (manifest) {
          const state = JSON.parse((await Promise.all(manifest.parts.map(k => ctx.storage.get(k)))).join(''));
          const operations = [];
          for (const p of state.pending) operations.push([p.id, await ctx.storage.get('op:' + p.id)]);
          ctx.storage.transactionSync(() => {
            this.seed(state, state.owner);
            if (state.deleted) this.sql('UPDATE metadata SET deleted=1');
            this.sql('UPDATE metadata SET persisted=?,legacy=1', state.persisted);
            this.sql('INSERT OR REPLACE INTO migration_cleanup VALUES(1,?)', JSON.stringify(manifest.parts));
            for (const [id, op] of operations) this.sql('INSERT OR REPLACE INTO operations VALUES(?,?,?,?)', id, op.hash, op.version, JSON.stringify(op));
            if (state.lease) {
              this.sql('INSERT OR REPLACE INTO reservation VALUES(1,?,?,?)', state.lease.id, state.lease.token, state.lease.until);
              this.sql('INSERT OR IGNORE INTO operations VALUES(?,?,NULL,NULL)', state.lease.id, state.lease.hash);
            }
          });
        }
      }
      const cleanup = this.rows('SELECT parts FROM migration_cleanup')[0];
      if (cleanup) {
        // Remove superseded private bodies only after the SQL copy committed.
        // Retain compact receipts, and fence an accidental rollback to KV code.
        await ctx.storage.transaction(async tx => {
          for (const key of JSON.parse(cleanup.parts)) await tx.delete(key);
          for (const op of this.rows('SELECT id,hash,version FROM operations WHERE version IS NOT NULL'))
            await tx.put('op:' + op.id, { hash: op.hash, version: op.version });
          await tx.put('sql-journal-active', JSON.stringify({ owner: null, deleted: true }));
          await tx.put('head', { parts: ['sql-journal-active'] });
        });
        this.sql('DELETE FROM migration_cleanup');
      }
      this.legacy = Boolean(this.rows('SELECT legacy FROM metadata')[0]?.legacy || await ctx.storage.get('legacy-receipts'));
    });
  }
  sql(query, ...args) { return this.ctx.storage.sql.exec(query, ...args.map(value => value ?? null)); }
  rows(query, ...args) { return this.sql(query, ...args).toArray(); }
  fail(status, message, retry = 0) { throw Object.assign(new Error(message), { status, retry }); }
  seed(s, owner) {
    const view = { ...s.view }; delete view.title; delete view.version; delete view.updated_at;
    this.sql('INSERT INTO metadata(id,owner,view,title,version,persisted,deleted,has_user,updated) VALUES(1,?,?,?,?,?,0,?,?)',
      owner, JSON.stringify(view), s.view.title, s.version, s.version, Number(Boolean(s.has_user)), s.view.updated_at ?? '');
    this.sql('INSERT INTO memory VALUES(1,?,?)', s.summary, s.summary_count);
    for (const m of s.messages) this.putMessage(m);
  }
  putMessage(m) { this.sql('INSERT INTO messages VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET sequence=excluded.sequence,body=excluded.body', m.id, m.sequence, JSON.stringify(m)); }
  state() {
    if (!this.cached) {
      const meta = this.rows('SELECT * FROM metadata')[0];
      if (!meta) return null;
      const memory = this.rows('SELECT * FROM memory')[0];
      this.cached = { ...meta, view: { ...JSON.parse(meta.view), title: meta.title, updated_at: meta.updated, version: meta.version },
        summary: memory.text, summary_count: memory.cursor,
        messages: this.rows('SELECT body FROM messages ORDER BY sequence DESC LIMIT 40').reverse().map(r => JSON.parse(r.body)) };
    }
    return this.cached;
  }
  view(s, policy, changed) {
    return { ...s.view, version: s.version, messages: s.messages
      .map((m, i) => ({ ...m, hidden: m.role === 'user' && s.messages[i + 1]?.provider === 'safety' }))
      .filter(m => !changed || changed.has(m.id)).map(({ provider, speech_approval, native_policy, hidden, ...m }) => ({ ...m,
        content: provider === 'blocked' || hidden ? '[Mensagem bloqueada]' : m.content,
        blocked: ['blocked', 'safety'].includes(provider) || hidden,
        native_speech: m.role === 'assistant' && native_policy === policy ? m.native_speech : undefined })),
      history_before: s.messages[0]?.sequence > 0 ? s.messages[0].sequence : null,
      awaiting_user: s.messages.at(-1)?.provider === 'safety', async_conversation: true,
      persisted_version: s.persisted, owner_id: s.owner, ...(changed ? { delta: true } : {}) };
  }
  async fetch(request) {
    try {
      const b = await request.json(); await this.ready;
      return Response.json(await this.ctx.blockConcurrencyWhile(() => this.execute(b)));
    } catch (e) {
      if (!e.status) throw e;
      return Response.json({ detail: e.message }, { status: e.status, headers: e.retry ? { 'Retry-After': String(e.retry) } : {} });
    }
  }
  async execute(b) {
    await this.ready;
    // Arm before committing: a process dying after SQL COMMIT must still have
    // a durable recovery wake-up, even if it never returns its HTTP response.
    if (b.command === 'complete' && !await this.ctx.storage.getAlarm())
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    if (this.legacy && b.command === 'claim' && !this.rows('SELECT id FROM operations WHERE id=?', b.request_id).length) {
      const old = await this.ctx.storage.get('op:' + b.request_id);
      const intent = old?.hash || await this.ctx.storage.get('intent:' + b.request_id);
      if (intent) this.sql('INSERT OR IGNORE INTO operations VALUES(?,?,?,?)', b.request_id, intent, old?.version ?? null, null);
    }
    let dirty = false;
    try {
      const result = this.ctx.storage.transactionSync(() => {
        let s = this.state();
        if (!s) {
          if (b.command !== 'seed') return { missing: true };
          this.seed(b.seed, b.owner); this.cached = null; s = this.state(); dirty = true;
        }
        if (s.owner !== b.owner) this.fail(404, 'Conversa não encontrada.');
        if (s.deleted && b.command === 'delete') return { ok: true };
        if (s.deleted) this.fail(404, 'Conversa não encontrada.');
        const receipt = () => this.view(this.state(), b.policy);
        if (b.command === 'head' || b.command === 'seed') return { state: this.state(), view: receipt() };
        if (b.command === 'claim') {
          const op = this.rows('SELECT hash,version FROM operations WHERE id=?', b.request_id)[0];
          if (op && op.hash !== b.hash) this.fail(409, 'Este envio já foi utilizado com outro conteúdo.');
          if (op?.version != null) return { completed: true, view: receipt() };
          const lease = this.rows('SELECT * FROM reservation')[0];
          if (lease && lease.until > Date.now()) this.fail(409, 'A resposta ainda está sendo processada.', 2);
          if (s.version !== b.version) this.fail(409, 'A conversa foi atualizada. Recarregue antes de continuar.');
          if (this.rows('SELECT count(*) AS n FROM operations WHERE body IS NOT NULL')[0].n >= 100)
            this.fail(503, 'O histórico está aguardando sincronização. Tente novamente mais tarde.', 60);
          this.sql('INSERT OR IGNORE INTO operations VALUES(?,?,NULL,NULL)', b.request_id, b.hash);
          this.sql('INSERT OR REPLACE INTO reservation VALUES(1,?,?,?)', b.request_id, b.token, Date.now() + 195000);
          return { state: s };
        }
        if (b.command === 'abort') { this.sql('DELETE FROM reservation WHERE token=?', b.token); return { ok: true }; }
        if (b.command === 'complete') {
          const lease = this.rows('SELECT * FROM reservation')[0];
          if (lease?.token !== b.token || s.version !== b.base_version || lease.until <= Date.now()) this.fail(409, 'A conversa mudou. Recarregue para continuar.');
          const original = this.rows('SELECT hash FROM operations WHERE id=?', lease.request)[0];
          const op = { ...b.operation, hash: original.hash, version: s.version + 1 };
          for (const m of op.messages) { if (m.role === 'assistant') m.native_policy = b.policy; this.putMessage(m); }
          if (s.summary !== op.summary || s.summary_count !== op.summary_count) this.sql('UPDATE memory SET text=?,cursor=?', op.summary, op.summary_count);
          this.sql('UPDATE operations SET version=?,body=? WHERE id=?', op.version, JSON.stringify(op), lease.request);
          this.sql('UPDATE metadata SET version=?,updated=?,title=?,has_user=?', op.version, op.updated_at, op.title || s.title,
            Number(s.has_user || op.messages.some(m => m.role === 'user' && m.provider !== 'blocked')));
          this.sql('DELETE FROM reservation');
          this.sql('DELETE FROM messages WHERE sequence < (SELECT min(sequence) FROM (SELECT sequence FROM messages ORDER BY sequence DESC LIMIT 40))');
          const byId = new Map(s.messages.map(m => [m.id, m]));
          for (const m of op.messages) byId.set(m.id, m);
          this.cached = { ...s, version: op.version, title: op.title || s.title,
            view: { ...s.view, version: op.version, title: op.title || s.title, updated_at: op.updated_at },
            summary: op.summary, summary_count: op.summary_count,
            has_user: Number(s.has_user || op.messages.some(m => m.role === 'user' && m.provider !== 'blocked')),
            messages: [...byId.values()].sort((a,z) => a.sequence-z.sequence).slice(-40) };
          dirty = true;
          return { view: this.view(this.state(), b.policy, new Set(op.messages.map(m => m.id))) };
        }
        if (b.command === 'pending') return { operations: this.rows('SELECT id,body FROM operations WHERE body IS NOT NULL ORDER BY version LIMIT 10').map(r => ({ request_id: r.id, ...JSON.parse(r.body) })) };
        if (b.command === 'history') {
          const rows = new Map();
          for (const r of this.rows('SELECT body FROM operations WHERE body IS NOT NULL ORDER BY version'))
            for (const m of JSON.parse(r.body).messages) if (m.sequence < b.before) rows.set(m.id, m);
          return { messages: [...rows.values()].sort((a, z) => a.sequence - z.sequence) };
        }
        if (b.command === 'ack') {
          this.sql('UPDATE operations SET body=NULL WHERE version<=? AND body IS NOT NULL', b.version);
          this.sql('UPDATE metadata SET persisted=max(persisted,min(?,version)),dispatch_until=0', b.version);
          dirty = true; this.cached = { ...s, persisted: Math.max(s.persisted, Math.min(b.version,s.version)), dispatch_until: 0 }; return { ok: true };
        }
        if (b.command === 'rename') { this.sql('UPDATE metadata SET title=?', b.title); dirty = true; this.cached = { ...s, title: b.title, view: { ...s.view, title: b.title } }; return { view: receipt() }; }
        if (b.command === 'delete') {
          this.sql('UPDATE metadata SET deleted=1,dispatch_until=0'); this.sql('DELETE FROM messages');
          this.sql("UPDATE memory SET text='',cursor=0"); this.sql('UPDATE operations SET body=NULL WHERE body IS NOT NULL');
          this.sql('DELETE FROM reservation'); dirty = true; this.cached = null; return { ok: true };
        }
        this.fail(400, 'Operação inválida.');
      });
      if (dirty && ['ack', 'delete'].includes(b.command)) {
        const pending = this.rows('SELECT version FROM operations WHERE body IS NOT NULL LIMIT 1').length;
        if (pending) {
          const current = await this.ctx.storage.getAlarm();
          if (!current || current > Date.now() + 1000) await this.ctx.storage.setAlarm(Date.now() + 1000);
        } else await this.ctx.storage.deleteAlarm();
      }
      return result;
    } catch (e) { this.cached = null; throw e; }
  }
  async alarm() {
    await this.ready;
    await this.ctx.blockConcurrencyWhile(async () => {
      const s = this.state();
      if (!s || s.deleted || !this.rows('SELECT version FROM operations WHERE body IS NOT NULL LIMIT 1').length) return;
      const now = Date.now();
      if (s.dispatch_until > now) { await this.ctx.storage.setAlarm(s.dispatch_until); return; }
      await this.ctx.storage.setAlarm(now + 15 * 60000);
      try {
        await this.env.CONVERSATION_WRITES.send({ conversation_id: s.view.id, owner: s.owner });
        this.sql('UPDATE metadata SET dispatch_until=?', now + 15 * 60000); this.cached = null;
      } catch { /* The durable alarm retries after quota/network recovery. */ }
    });
  }
}
