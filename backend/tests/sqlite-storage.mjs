import { DatabaseSync } from 'node:sqlite';

export function sqliteStorage(kv) {
  const database = new DatabaseSync(':memory:');
  const metrics = { statements: 0, writes: 0, readRows: 0 };
  const storage = { ...kv, sql: { exec(query, ...args) {
    const before = database.prepare('SELECT total_changes() AS n').get().n;
    const records = database.prepare(query).all(...args);
    metrics.statements++; metrics.readRows += records.length;
    metrics.writes += database.prepare('SELECT total_changes() AS n').get().n - before;
    return { toArray: () => records, [Symbol.iterator]: () => records[Symbol.iterator]() };
  } }, transactionSync(fn) {
    database.exec('BEGIN');
    try { const result = fn(); database.exec('COMMIT'); return result; }
    catch (error) { database.exec('ROLLBACK'); throw error; }
  } };
  return { storage, database, metrics };
}
