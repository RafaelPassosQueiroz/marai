// Authentication authority. Session/credential updates are serialized with
// final publication, so logout cannot acknowledge before a prior publish ends.
export class AccountState {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    for (const sql of [
      'CREATE TABLE IF NOT EXISTS account(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER,profile TEXT,keys TEXT,blocked INTEGER DEFAULT 0,mutation TEXT,started INTEGER)',
      'CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,expires INTEGER,revoked INTEGER DEFAULT 0)',
      'CREATE TABLE IF NOT EXISTS disabled_credentials(provider TEXT PRIMARY KEY,revision TEXT)',
      'CREATE TABLE IF NOT EXISTS mutation_receipt(id INTEGER PRIMARY KEY CHECK(id=1),token TEXT,epoch INTEGER,expected INTEGER,command TEXT,completed INTEGER)',
    ]) ctx.storage.sql.exec(sql);
  }
  rows(sql, ...args) { return this.ctx.storage.sql.exec(sql, ...args).toArray(); }
  sql(sql, ...args) { return this.ctx.storage.sql.exec(sql, ...args); }
  async fetch(request) {
    const b = await request.json();
    return this.ctx.blockConcurrencyWhile(async () => {
      const a = this.rows('SELECT * FROM account')[0];
      const session = this.rows('SELECT * FROM sessions WHERE hash=?', b.session ?? '')[0];
      const signedIn = () => a && !a.blocked && session && !session.revoked && session.expires > Date.now();
      const valid = () => signedIn() && !a.mutation;
      const stale = () => Response.json({ denied: true, blocked: Boolean(a?.blocked), signed_in: Boolean(a && !a.blocked && session && !session.revoked && session.expires > Date.now()),
        pending: Boolean(a?.mutation), epoch: a?.epoch ?? 0, recover_after: a?.started ? a.started + 30000 : 0 });
      if (b.command === 'epoch') return Response.json({ epoch: a?.epoch ?? 0, pending: Boolean(a?.mutation), blocked: Boolean(a?.blocked),
        recover_after: a?.started ? a.started + 30000 : 0 });
      if (b.command === 'begin' || b.command === 'recover') {
        const receipt = this.rows('SELECT * FROM mutation_receipt')[0];
        if (a?.blocked) return stale();
        if (receipt?.token === b.nonce && receipt.command === b.command && receipt.epoch === a?.epoch) {
          if (receipt.completed || a.mutation !== b.nonce) return stale();
          if (b.require_session && (!signedIn() || b.auth_epoch !== receipt.expected)) return stale();
          return Response.json({ token: receipt.token, expected: receipt.expected, epoch: receipt.epoch, recovery: b.command === 'recover' });
        }
        // Reject delayed duplicate requests even after a newer mutation replaced
        // the compact receipt. New callers always supply the observed epoch.
        if (b.expected_epoch !== undefined && b.expected_epoch !== (a?.epoch ?? 0)) return stale();
        if (b.command === 'recover' && !a?.mutation) return Response.json({ settled: true, epoch: a?.epoch ?? 0 });
        if (a?.blocked || b.require_session && (!valid() || b.auth_epoch !== a.epoch)) return stale();
        if (a?.mutation && (b.command !== 'recover' || a.started + 30000 > Date.now() && b.previous_token !== a.mutation)) return stale();
        const epoch = Math.max(a?.epoch ?? 0, b.command === 'recover' ? b.floor ?? 0 : 0) + (b.command === 'recover' ? 2 : 1);
        this.ctx.storage.transactionSync(() => {
          this.sql(`INSERT INTO account(id,epoch,mutation,started) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch,mutation=excluded.mutation,started=excluded.started`, epoch, b.nonce, Date.now());
          this.sql('INSERT OR REPLACE INTO mutation_receipt VALUES(1,?,?,?,?,0)', b.nonce, epoch, a?.epoch ?? 0, b.command);
          if (b.revoke_all) this.sql('UPDATE sessions SET revoked=1');
        });
        return Response.json({ token: b.nonce, expected: a?.epoch ?? 0, epoch, recovery: b.command === 'recover' });
      }
      if (b.command === 'finish') {
        if (a?.blocked) return stale();
        const receipt = this.rows('SELECT * FROM mutation_receipt')[0];
        if (!a?.mutation && receipt?.completed && receipt.token === b.token && receipt.epoch === a.epoch && b.epoch === a.epoch)
          return Response.json({ ok: true }); // never reapply an old snapshot
        if (!a || a.mutation !== b.token || a.epoch !== b.epoch) return stale();
        for (const row of this.rows('SELECT * FROM disabled_credentials'))
          if (b.keys[row.provider]?.[0] === row.revision) delete b.keys[row.provider];
        this.ctx.storage.transactionSync(() => {
          this.sql('UPDATE account SET profile=?,keys=?,mutation=NULL,started=NULL WHERE id=1', JSON.stringify(b.profile), JSON.stringify(b.keys));
          this.sql('INSERT OR REPLACE INTO mutation_receipt VALUES(1,?,?,?,?,1)', b.token, b.epoch, receipt?.expected ?? b.epoch - 1, receipt?.command ?? 'legacy');
          if (b.seed_session) this.sql('INSERT INTO sessions VALUES(?,?,0) ON CONFLICT(hash) DO NOTHING', b.seed_session.hash, b.seed_session.expires);
        });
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
