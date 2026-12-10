// One private SQLite object per provider/quota-group/model. Only fingerprints,
// never API keys or conversation text, enter this object.
export class AiCapacity {
  constructor(ctx) {
    this.ctx = ctx;
    for (const sql of [
      'CREATE TABLE IF NOT EXISTS initialized(id INTEGER PRIMARY KEY CHECK(id=1))',
      'CREATE TABLE IF NOT EXISTS usage(name TEXT PRIMARY KEY,start INTEGER,amount INTEGER)',
      'CREATE TABLE IF NOT EXISTS leases(id TEXT PRIMARY KEY,owner TEXT,fingerprint TEXT,until INTEGER,tokens INTEGER,chars INTEGER,windows TEXT)',
      'CREATE INDEX IF NOT EXISTS active_leases ON leases(until)',
      'CREATE INDEX IF NOT EXISTS owner_leases ON leases(owner)',
      'CREATE TABLE IF NOT EXISTS circuits(fingerprint TEXT PRIMARY KEY,until INTEGER,status INTEGER,calls INTEGER DEFAULT 0,failures INTEGER DEFAULT 0,tokens INTEGER DEFAULT 0,chars INTEGER DEFAULT 0,latency REAL DEFAULT 0)',
    ]) ctx.storage.sql.exec(sql);
  }
  rows(sql, ...args) { return this.ctx.storage.sql.exec(sql, ...args).toArray(); }
  run(sql, ...args) { return this.ctx.storage.sql.exec(sql, ...args); }
  execute(b) {
    const now = Math.floor(Date.now() / 1000);
    return this.ctx.storage.transactionSync(() => {
      const fp = b.fingerprint;
      const initialized = Boolean(this.rows('SELECT id FROM initialized').length);
      if (b.command === 'seed') {
        if (initialized) return { ok: true };
        const previous = b.state || {};
        for (const name of ['rpm','rpd','tpm','tpd','characters']) {
          const value = previous[name];
          if (Array.isArray(value) && value.length === 2)
            this.run('INSERT OR REPLACE INTO usage VALUES(?,?,?)',name,...value);
        }
        for (const [fingerprint,r] of Object.entries(previous.keys || {}))
          this.run('INSERT OR REPLACE INTO circuits VALUES(?,?,?,?,?,?,?,?)',fingerprint,r.retry_at || 0,
            r.last_status || (r.retry_at > now ? 429 : 200),r.calls || 0,r.failures || 0,r.tokens || 0,r.characters || 0,r.latency_ms || 0);
        if (previous.retry_at > now) this.run("INSERT OR REPLACE INTO circuits(fingerprint,until,status) VALUES('*',?,429)",previous.retry_at);
        for (const [id,lease] of Object.entries(previous.leases || {})) if (lease[0] > now)
          this.run('INSERT OR IGNORE INTO leases VALUES(?,?,?,?,0,0,?)',id,lease[1],lease[2] || '',lease[0],JSON.stringify({}));
        this.run('INSERT INTO initialized VALUES(1)');
        return { ok: true };
      }
      if (b.command === 'peek') return { usage: this.rows('SELECT * FROM usage'),
        keys: this.rows("SELECT * FROM circuits WHERE fingerprint IN (?, '*')", fp),
        active: this.rows('SELECT count(*) AS n FROM leases WHERE until>?', now)[0].n, initialized };
      if (b.command === 'reserve') {
        if (!initialized) return { needs_seed: true };
        this.run('DELETE FROM leases WHERE until<=?', now);
        const blocked = this.rows("SELECT * FROM circuits WHERE fingerprint IN (?, '*') AND until>? ORDER BY until DESC", fp, now)[0];
        if (blocked) return { denied: true, delay: blocked.until - now, status: blocked.status };
        const limits = b.limits;
        const total = this.rows('SELECT count(*) AS n FROM leases')[0].n;
        const user = this.rows('SELECT count(*) AS n FROM leases WHERE owner=?', b.owner)[0].n;
        if (total >= (limits.concurrent ?? 16) || user >= (limits.per_user_concurrent ?? 2)) return { denied: true, delay: 2 };
        const amounts = { rpm: [60, 1], rpd: [86400, 1], tpm: [60, b.tokens], tpd: [86400, b.tokens], characters: [86400, b.chars] };
        const windows = {};
        for (const [name, [seconds, amount]] of Object.entries(amounts)) {
          const row = this.rows('SELECT * FROM usage WHERE name=?', name)[0];
          const start = row && row.start + seconds > now ? row.start : now;
          const used = row && row.start === start ? row.amount : 0;
          if (limits[name] != null && used + amount > Math.floor(limits[name] * b.margin))
            return { denied: true, delay: start + seconds - now };
          windows[name] = [start, used + amount];
        }
        for (const [name, [start, amount]] of Object.entries(windows)) this.run('INSERT INTO usage VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET start=excluded.start,amount=excluded.amount', name, start, amount);
        this.run('INSERT INTO leases VALUES(?,?,?,?,?,?,?)', b.lease, b.owner, fp, now + 180, b.tokens, b.chars, JSON.stringify(windows));
        return { ok: true };
      }
      if (b.command === 'settle') {
        const lease = this.rows('SELECT * FROM leases WHERE id=? AND owner=?', b.lease, b.owner)[0];
        if (!lease) return { ok: true }; // duplicate or abandoned completion
        this.run('DELETE FROM leases WHERE id=?', b.lease);
        if (Number.isSafeInteger(b.tokens) && b.tokens >= 0) {
          const windows = JSON.parse(lease.windows);
          for (const name of ['tpm', 'tpd']) this.run('UPDATE usage SET amount=max(0,amount+?) WHERE name=? AND start=?', b.tokens - lease.tokens, name, windows[name][0]);
        }
        const status = b.status || 200;
        const delay = status === 429 ? b.delay || 300 : [400, 401, 402, 403, 404, 451].includes(status) ? 300 : status >= 500 ? b.delay || 10 : 0;
        const until = delay ? now + delay : 0;
        this.run(`INSERT INTO circuits VALUES(?,?,?,1,?,?,?,?) ON CONFLICT(fingerprint) DO UPDATE SET
          until=CASE WHEN until>? AND until>excluded.until THEN until ELSE excluded.until END,
          status=CASE WHEN until>? AND until>excluded.until THEN status ELSE excluded.status END,
          calls=calls+1,failures=failures+excluded.failures,
          tokens=tokens+excluded.tokens,chars=chars+excluded.chars,latency=latency*.8+excluded.latency*.2`,
          lease.fingerprint, until, status, Number(status !== 200), b.tokens ?? lease.tokens, lease.chars, b.latency, now, now);
        if (status === 429 && b.known_group) this.run("INSERT INTO circuits(fingerprint,until,status) VALUES('*',?,429) ON CONFLICT(fingerprint) DO UPDATE SET until=max(until,excluded.until),status=429", until);
        return { ok: true };
      }
      return { denied: true, delay: 2 };
    });
  }
  async fetch(request) { return Response.json(this.execute(await request.json())); }
}
