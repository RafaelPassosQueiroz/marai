// Authentication authority. Session/credential updates are serialized with
// final publication, so logout cannot acknowledge before a prior publish ends.
export class AccountState {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    for (const sql of [
      'CREATE TABLE IF NOT EXISTS account(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER,profile TEXT,keys TEXT,blocked INTEGER DEFAULT 0,mutation TEXT,started INTEGER)',
      'CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,expires INTEGER,revoked INTEGER DEFAULT 0)',
      'CREATE TABLE IF NOT EXISTS disabled_credentials(provider TEXT PRIMARY KEY,revision TEXT)',
    ]) ctx.storage.sql.exec(sql);
  }
  rows(sql, ...args) { return this.ctx.storage.sql.exec(sql, ...args).toArray(); }
  sql(sql, ...args) { return this.ctx.storage.sql.exec(sql, ...args); }
  async fetch(request) {
    const b = await request.json();
    return this.ctx.blockConcurrencyWhile(async () => {
      const a = this.rows('SELECT * FROM account')[0];
      const session = this.rows('SELECT * FROM sessions WHERE hash=?', b.session ?? '')[0];
      const valid = () => a && !a.blocked && !a.mutation && session && !session.revoked && session.expires > Date.now();
      const stale = () => Response.json({ denied: true, blocked: Boolean(a?.blocked), signed_in: Boolean(a && !a.blocked && session && !session.revoked && session.expires > Date.now()),
        pending: Boolean(a?.mutation), epoch: a?.epoch ?? 0, recover_after: a?.started ? a.started + 30000 : 0 });
      if (b.command === 'epoch') return Response.json({ epoch: a?.epoch ?? 0, pending: Boolean(a?.mutation) });
      if (b.command === 'begin' || b.command === 'recover') {
        if (a?.blocked || b.require_session && (!valid() || b.auth_epoch !== a.epoch)) return stale();
        if (a?.mutation && (b.command !== 'recover' || a.started + 30000 > Date.now() && b.previous_token !== a.mutation)) return stale();
        const epoch = Math.max(a?.epoch ?? 0, b.command === 'recover' ? b.floor ?? 0 : 0) + (b.command === 'recover' ? 2 : 1);
        this.sql(`INSERT INTO account(id,epoch,mutation,started) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch,mutation=excluded.mutation,started=excluded.started`, epoch, b.nonce, Date.now());
        if (b.revoke_all) this.sql('UPDATE sessions SET revoked=1');
        return Response.json({ token: b.nonce, expected: a?.epoch ?? 0, epoch, recovery: b.command === 'recover' });
      }
      if (b.command === 'finish') {
        if (!a || a.mutation !== b.token || a.epoch !== b.epoch) return stale();
        for (const row of this.rows('SELECT * FROM disabled_credentials'))
          if (b.keys[row.provider]?.[0] === row.revision) delete b.keys[row.provider];
        this.sql('UPDATE account SET profile=?,keys=?,mutation=NULL,started=NULL WHERE id=1', JSON.stringify(b.profile), JSON.stringify(b.keys));
        if (b.seed_session) this.sql('INSERT INTO sessions VALUES(?,?,0) ON CONFLICT(hash) DO NOTHING', b.seed_session.hash, b.seed_session.expires);
        return Response.json({ ok: true });
      }
      if (b.command === 'prime') {
        if (a?.mutation || (a?.epoch ?? 0) !== b.epoch || session?.revoked || a?.blocked) return stale();
        this.sql('INSERT INTO account(id,epoch,profile,keys) VALUES(1,?,?,?) ON CONFLICT(id) DO NOTHING', b.epoch, JSON.stringify(b.profile), JSON.stringify(b.keys));
        this.sql('INSERT INTO sessions VALUES(?,?,0) ON CONFLICT(hash) DO NOTHING', b.session, b.expires);
        return Response.json({ ok: true });
      }
      if (b.command === 'logout') {
        this.sql('INSERT INTO sessions VALUES(?,0,1) ON CONFLICT(hash) DO UPDATE SET revoked=1', b.session);
        return Response.json({ ok: true });
      }
      if (b.command === 'block') { this.sql('UPDATE account SET blocked=1'); return Response.json({ ok: true }); }
      if (!valid()) return stale();
      const profile = JSON.parse(a.profile), keys = JSON.parse(a.keys);
      if (b.command === 'authorize') return Response.json({ profile, keys, epoch: a.epoch });
      if (b.epoch !== a.epoch || !profile.email_verified) return stale();
      if (b.command === 'publish') {
        const response = await this.env.CONVERSATIONS.get(this.env.CONVERSATIONS.idFromName(b.conversation)).fetch(new Request('https://journal/', {
          method: 'POST', body: JSON.stringify({ ...b.payload, owner: profile.id, command: 'complete' }),
        }));
        return response;
      }
      if (b.command === 'reserve') {
        if (b.individual && (!keys[b.provider] || keys[b.provider][0] !== b.revision)) return stale();
        return this.env.AI_CAPACITY.get(this.env.AI_CAPACITY.idFromName(b.bucket)).fetch(new Request('https://quota/', {
          method: 'POST', body: JSON.stringify({ ...b.payload, owner: profile.id, command: 'reserve' }),
        }));
      }
      if (b.command === 'disable') {
        if (keys[b.provider]?.[0] === b.revision) {
          this.sql('INSERT INTO disabled_credentials VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET revision=excluded.revision', b.provider, b.revision);
          delete keys[b.provider]; this.sql('UPDATE account SET keys=?', JSON.stringify(keys));
        }
        return Response.json({ ok: true });
      }
      return stale();
    });
  }
}
