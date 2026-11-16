import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Pending checkpoint candidates for the main session. Kept apart from the
 * Bernard-mem knowledge database: this is session state, not memory. */
export class CheckpointStore {
  readonly db:DatabaseSync;
  constructor(filename:string){
    mkdirSync(dirname(filename),{recursive:true,mode:0o700});
    this.db=new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS checkpoints(session TEXT PRIMARY KEY,data TEXT);
      CREATE TABLE IF NOT EXISTS metrics(id INTEGER PRIMARY KEY,data TEXT);`);
  }
  checkpoint(session:string,value?:unknown){
    if(value!==undefined)this.db.prepare('INSERT INTO checkpoints VALUES(?,?) ON CONFLICT(session) DO UPDATE SET data=excluded.data').run(session,JSON.stringify(value));
    const row=this.db.prepare('SELECT data FROM checkpoints WHERE session=?').get(session);
    return row?JSON.parse(String(row.data)):undefined;
  }
  metric(value:unknown){this.db.prepare('INSERT INTO metrics(data) VALUES(?)').run(JSON.stringify(value));}
  close(){this.db.close();}
}
