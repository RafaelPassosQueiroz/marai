// Isolated SQLite / legacy-KV comparison. Native Node timings are not Worker CPU.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { ConversationJournal } from '../conversation-state.mjs';
import { sqliteStorage } from './sqlite-storage.mjs';

const oldSource = execFileSync('git', ['show', 'HEAD:backend/conversation-journal.mjs'], { encoding: 'utf8' });
assert.ok(oldSource.includes('async save(tx, state)'), 'Run against the pre-optimization HEAD');
const { ConversationJournal: Legacy } = await import('data:text/javascript;base64,' + Buffer.from(oldSource).toString('base64'));
for (const [name, Type] of [['before', Legacy], ['after', ConversationJournal]]) {
  const values = new Map(); let alarm = null; let bytes = 0, kvWrites = 0;
  const kv = {
    async get(k) { return structuredClone(values.get(k)); },
    async put(k,v) { kvWrites++; bytes += Buffer.byteLength(JSON.stringify(v)); values.set(k, structuredClone(v)); },
    async delete(k) { values.delete(k); }, async getAlarm() { return alarm; },
    async setAlarm(v) { alarm=v; }, async deleteAlarm() { alarm=null; },
    async transaction(fn) { return fn(kv); },
  };
  const { storage, metrics } = sqliteStorage(kv);
  const exec = storage.sql.exec;
  storage.sql.exec = (sql,...args) => {
    if (/^(INSERT|UPDATE)/.test(sql)) bytes += args.reduce((n,v) => n + Buffer.byteLength(String(v ?? '')),0);
    return exec(sql,...args);
  };
  const actor = new Type({ storage, blockConcurrencyWhile: fn => fn() }, {});
  const call = (command, more={}) => actor.execute({ command, owner:'owner', ...more });
  await call('seed',{ seed:{ view:{ id:'conversation',title:'Title' }, version:0, summary:'', summary_count:0,
    messages:Array.from({length:40},(_,i)=>({ id:String(i),sequence:i,role:i%2?'assistant':'user',content:'x'.repeat(2000) })) } });
  bytes=0;kvWrites=0;Object.assign(metrics,{ statements:0,writes:0,readRows:0 });
  const start=performance.now();
  for(let i=0;i<30;i++) {
    await call('claim',{ request_id:'r'+i,token:'r'+i,hash:'h'+i,version:i });
    await call('complete',{ token:'r'+i,base_version:i,operation:{ request_id:'r'+i,summary:'',summary_count:0,
      messages:[{id:'u'+i,sequence:40+i*2,role:'user',content:'x'.repeat(2000)},
        {id:'a'+i,sequence:41+i*2,role:'assistant',content:'x'.repeat(2000)}] } });
  }
  console.log(JSON.stringify({ name, turns:30, elapsed_node_ms:Math.round(performance.now()-start),
    submitted_storage_value_bytes:bytes, kv_writes:kvWrites, sql_statement_calls:metrics.statements, sql_changed_rows:metrics.writes }));
}
