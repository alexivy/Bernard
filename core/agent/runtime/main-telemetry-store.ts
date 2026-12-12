import {DatabaseSync} from 'node:sqlite';
import {chmodSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {TELEMETRY_SCHEMA_VERSION,TELEMETRY_FILE,TABLES,CALL_COLUMNS,TURN_COLUMNS,GAP_COLUMNS,LIMITS,ddl,sanitizeRow,type GAP_REASONS} from './main-telemetry-schema.ts';

export type TurnBatch={turn:Record<string,unknown>;calls:Record<string,unknown>[]};
type Gap=typeof GAP_REASONS[number];
const placeholders=(n:number)=>Array(n).fill('?').join(',');

/** Single-writer sqlite store (broker process only). Never throws to callers: every failure becomes a dropped count. */
export class TelemetryStore{
 private db?:DatabaseSync;
 private failures=0;
 private retryAt=0;
 private inserts=0;
 private pendingGaps=new Map<Gap,number>();
 readonly directory:string;
 private options:{now?:()=>number;open?:(file:string)=>DatabaseSync;turns?:number;calls?:number;days?:number;pruneEvery?:number};
 constructor(directory:string,options:{now?:()=>number;open?:(file:string)=>DatabaseSync;turns?:number;calls?:number;days?:number;pruneEvery?:number}={}){this.directory=directory;this.options=options;}
 private now(){return (this.options.now||Date.now)();}
 get file(){return join(this.directory,TELEMETRY_FILE);}
 get degraded(){return this.failures>0;}
 get pendingDropped(){let total=0;for(const n of this.pendingGaps.values())total+=n;return total;}
 /** Remember rows that could not be written so the next successful write leaves a gap record. */
 drop(count:number,reason:Gap){if(count>0)this.pendingGaps.set(reason,(this.pendingGaps.get(reason)||0)+count);}
 private open(){
  if(this.db)return this.db;
  if(this.now()<this.retryAt)return;
  try{
   mkdirSync(this.directory,{recursive:true,mode:0o700});try{chmodSync(this.directory,0o700);}catch{}
   const db=this.options.open?this.options.open(this.file):new DatabaseSync(this.file);
   db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
   db.exec('CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL)');
   const row=db.prepare('SELECT version FROM schema_version LIMIT 1').get() as {version:number}|undefined;
   if(row&&row.version!==TELEMETRY_SCHEMA_VERSION)throw Error('schema_incompatible');
   for(const name of Object.keys(TABLES) as (keyof typeof TABLES)[])db.exec(ddl(name));
   db.exec('CREATE INDEX IF NOT EXISTS main_turn_metrics_created ON main_turn_metrics(created_ms)');
   if(!row)db.prepare('INSERT INTO schema_version(version) VALUES(?)').run(TELEMETRY_SCHEMA_VERSION);
   try{chmodSync(this.file,0o600);}catch{}
   this.db=db;return db;
  }catch{
   this.failures++;this.retryAt=this.now()+Math.min(60000,1000*2**Math.min(this.failures,6));
   return;
  }
 }
 /** Write a batch in one transaction. Returns the number of rows persisted; failure drops them. */
 write(batch:TurnBatch[]):number{
  if(!batch.length)return 0;
  const db=this.open();
  if(!db){this.drop(batch.length,'write_failed');return 0;}
  let written=0;
  try{
   db.exec('BEGIN IMMEDIATE');
   try{
    const turnSql=`INSERT OR REPLACE INTO main_turn_metrics(${TURN_COLUMNS.map(c=>c.name)}) VALUES(${placeholders(TURN_COLUMNS.length)})`;
    const callSql=`INSERT OR REPLACE INTO main_call_metrics(${CALL_COLUMNS.map(c=>c.name)}) VALUES(${placeholders(CALL_COLUMNS.length)})`;
    const turn=db.prepare(turnSql),call=db.prepare(callSql);
    let invalid=0,carried=this.pendingDropped;
    for(const item of batch){
     const row=sanitizeRow(TURN_COLUMNS,{...item.turn,gap_before:carried});
     if(!row){invalid++;continue;}
     carried=0;
     turn.run(...(row as any[]));written++;
     for(const entry of item.calls){const values=sanitizeRow(CALL_COLUMNS,entry);if(values)call.run(...(values as any[]));}
    }
    if(invalid)this.drop(invalid,'invalid_row');
    if(written&&this.pendingGaps.size){
     const gap=db.prepare(`INSERT INTO telemetry_gaps(${GAP_COLUMNS.map(c=>c.name)}) VALUES(?,?,?)`);
     for(const [reason,count] of this.pendingGaps){const values=sanitizeRow(GAP_COLUMNS,{at_ms:this.now(),dropped_count:count,reason});if(values)gap.run(...(values as any[]));}
     this.pendingGaps.clear();
    }
    db.exec('COMMIT');
   }catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
   this.failures=0;this.inserts+=written;
   if(this.inserts>=(this.options.pruneEvery??LIMITS.pruneEvery)){this.inserts=0;this.prune();}
   return written;
  }catch{
   this.failures++;this.retryAt=this.now()+Math.min(60000,1000*2**Math.min(this.failures,6));
   try{this.db?.close();}catch{}this.db=undefined;
   this.drop(batch.length-written,'write_failed');
   return 0;
  }
 }
 /** Age and row-count retention. Failures are swallowed so writes keep working. */
 prune(){
  const db=this.db;if(!db)return;
  try{
   const days=this.options.days??LIMITS.retentionDays,maxTurns=this.options.turns??LIMITS.turns,maxCalls=this.options.calls??LIMITS.calls;
   db.exec('BEGIN IMMEDIATE');
   try{
    db.prepare('DELETE FROM main_turn_metrics WHERE created_ms<?').run(this.now()-days*86400000);
    db.prepare('DELETE FROM main_turn_metrics WHERE rowid IN (SELECT rowid FROM main_turn_metrics ORDER BY created_ms DESC,rowid DESC LIMIT -1 OFFSET ?)').run(maxTurns);
    db.exec('DELETE FROM main_call_metrics WHERE turn_id NOT IN (SELECT turn_id FROM main_turn_metrics)');
    db.prepare('DELETE FROM main_call_metrics WHERE rowid IN (SELECT rowid FROM main_call_metrics ORDER BY rowid DESC LIMIT -1 OFFSET ?)').run(maxCalls);
    db.prepare('DELETE FROM telemetry_gaps WHERE at_ms<?').run(this.now()-days*86400000);
    db.exec('COMMIT');
   }catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
  }catch{}
 }
 close(){try{this.db?.close();}catch{}this.db=undefined;}
}
