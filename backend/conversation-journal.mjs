// Private, SQLite-backed coordinator. Queue bodies contain identifiers only.
export class ConversationJournal {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  async load(tx) {
    const manifest = await tx.get('head');
    if (!manifest) return null;
    return JSON.parse((await Promise.all(manifest.parts.map(key => tx.get(key)))).join(''));
  }

  async save(tx, state) {
    const encoded = JSON.stringify(state);
    const previous = await tx.get('head');
    const parts = [];
    for (let offset = 0; offset < encoded.length; offset += 16000) {
      const key = 'part:' + parts.length;
      parts.push(key); await tx.put(key, encoded.slice(offset, offset + 16000));
    }
    for (const key of previous?.parts ?? []) if (!parts.includes(key)) await tx.delete(key);
    await tx.put('head', { parts });
  }

  async fetch(request) {
    const body = await request.json();
    try {
      const result = await this.ctx.blockConcurrencyWhile(() => this.execute(body));
      return Response.json(result);
    } catch (error) {
      if (error.status) return Response.json({ detail: error.message }, { status: error.status,
        headers: error.retry ? { 'Retry-After': String(error.retry) } : {} });
      throw error;
    }
  }

  fail(status, message, retry = 0) { throw Object.assign(new Error(message), { status, retry }); }

  async execute(b) {
    const storage = this.ctx.storage;
    return storage.transaction(async tx => {
      let s = await this.load(tx);
      if (!s) {
        if (b.command !== 'seed') return { missing: true };
        s = { ...b.seed, owner: b.owner, persisted: b.seed.version, pending: [], lease: null, deleted: false };
        await this.save(tx, s);
      }
      if (s.owner !== b.owner) this.fail(404, 'Conversa não encontrada.');
      if (s.deleted && b.command === 'delete') return { ok: true };
      if (s.deleted) this.fail(404, 'Conversa não encontrada.');
      const receipt = async () => ({ ...s.view, version: s.version,
        messages: s.messages.map(({ provider, speech_approval, native_policy, ...m }, index) => ({ ...m,
          content: provider === 'blocked' || m.role === 'user' && s.messages[index + 1]?.provider === 'safety' ? '[Mensagem bloqueada]' : m.content,
          blocked: ['blocked', 'safety'].includes(provider) || m.role === 'user' && s.messages[index + 1]?.provider === 'safety',
          native_speech: m.role === 'assistant' && native_policy === b.policy ? m.native_speech : undefined })),
        history_before: s.messages[0]?.sequence > 0 ? s.messages[0].sequence : null,
        awaiting_user: s.messages.at(-1)?.provider === 'safety',
        async_conversation: true, persisted_version: s.persisted, owner_id: s.owner });
      if (b.command === 'seed' || b.command === 'head') return { state: s, view: await receipt() };
      if (b.command === 'claim') {
        const intent = await tx.get('intent:' + b.request_id);
        if (intent && intent !== b.hash) this.fail(409, 'Este envio já foi utilizado com outro conteúdo.');
        const op = await tx.get('op:' + b.request_id);
        if (op) {
          if (op.hash !== b.hash) this.fail(409, 'Este envio já foi utilizado com outro conteúdo.');
          return { completed: true, view: await receipt() };
        }
        if (s.lease && s.lease.until > Date.now()) this.fail(409, 'A resposta ainda está sendo processada.', 2);
        if (s.version !== b.version) this.fail(409, 'A conversa foi atualizada. Recarregue antes de continuar.');
        if (s.pending.length >= 100) this.fail(503, 'O histórico está aguardando sincronização. Tente novamente mais tarde.', 60);
        s.lease = { id: b.request_id, token: b.token, hash: b.hash, until: Date.now() + 195000 };
        if (!intent) await tx.put('intent:' + b.request_id, b.hash);
        await this.save(tx, s);
        return { state: s };
      }
      if (b.command === 'abort') {
        if (s.lease?.token === b.token) { s.lease = null; await this.save(tx, s); }
        return { ok: true };
      }
      if (b.command === 'complete') {
        if (s.lease?.token !== b.token || s.version !== b.base_version || s.lease.until <= Date.now())
          this.fail(409, 'A conversa mudou. Recarregue para continuar.');
        const op = { ...b.operation, hash: s.lease.hash, version: s.version + 1 };
        for (const m of op.messages) if (m.role === 'assistant') m.native_policy = b.policy;
        const byId = new Map(s.messages.map(m => [m.id, m]));
        for (const m of op.messages) byId.set(m.id, m);
        if (op.messages.some(m => m.role === 'user' && m.provider !== 'blocked')) s.has_user = true;
        s.messages = [...byId.values()].sort((a, z) => a.sequence - z.sequence).slice(-40);
        s.summary = op.summary; s.summary_count = op.summary_count;
        s.version = op.version; s.view.updated_at = op.updated_at;
        if (op.title) s.view.title = op.title;
        s.pending.push({ id: s.lease.id, version: op.version });
        await tx.put('op:' + s.lease.id, op);
        await tx.delete('intent:' + s.lease.id);
        s.lease = null;
        await this.save(tx, s);
        // Alarm is committed with the journal. waitUntil is not our durability guarantee.
        const alarm = await tx.getAlarm();
        if (!alarm || alarm > Date.now() + 1000) await tx.setAlarm(Date.now() + 1000);
        const view = await receipt();
        const changed = new Set(op.messages.map(m => m.id));
        return { view: { ...view, delta: true, messages: view.messages.filter(m => changed.has(m.id)) } };
      }
      if (b.command === 'pending') {
        const operations = [];
        for (const entry of s.pending.slice(0, 10)) operations.push({ request_id: entry.id, ...await tx.get('op:' + entry.id) });
        return { operations };
      }
      if (b.command === 'history') {
        const rows = new Map();
        for (const p of s.pending) {
          const op = await tx.get('op:' + p.id);
          for (const m of op.messages) if (m.sequence < b.before) rows.set(m.id, m);
        }
        return { messages: [...rows.values()].sort((a, z) => a.sequence - z.sequence) };
      }
      if (b.command === 'ack') {
        // Receipts survive acknowledgement so old retries cannot call the model twice.
        for (const p of s.pending.filter(p => p.version <= b.version)) {
          const op = await tx.get('op:' + p.id);
          await tx.put('op:' + p.id, { hash: op.hash, version: op.version });
        }
        s.pending = s.pending.filter(p => p.version > b.version);
        s.persisted = Math.max(s.persisted, Math.min(b.version, s.version));
        await this.save(tx, s);
        if (!s.pending.length) await tx.deleteAlarm();
        else await tx.setAlarm(Date.now() + 5000);
        return { ok: true };
      }
      if (b.command === 'rename') {
        s.view.title = b.title; await this.save(tx, s); return { view: await receipt() };
      }
      if (b.command === 'delete') {
        s.deleted = true; s.lease = null; s.messages = []; s.summary = '';
        for (const p of s.pending) await tx.delete('op:' + p.id);
        s.pending = []; await this.save(tx, s); await tx.deleteAlarm(); return { ok: true };
      }
      this.fail(400, 'Operação inválida.');
    });
  }

  async alarm() {
    const s = await this.load(this.ctx.storage);
    if (!s?.pending.length || s.deleted) return;
    // Always re-arm before I/O: quota exhaustion or expired Queue deliveries cannot lose the journal.
    await this.ctx.storage.setAlarm(Date.now() + 15 * 60 * 1000);
    await this.env.CONVERSATION_WRITES.send({ conversation_id: s.view.id, owner: s.owner });
  }
}

export default { fetch() { return new Response('Not found', { status: 404 }); } };
