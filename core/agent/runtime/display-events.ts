import type {DatabaseSync} from 'node:sqlite';

export type DisplayCategory='activity'|'human_text';
export type DisplayVisibility='current_user';
export type BranchActivityAction='queued'|'running'|'progress'|'artifact'|'waiting_input'|'completed'|'failed'|'cancelled';
export type BranchDisplayEvent={category:DisplayCategory;visibility:DisplayVisibility;event_id:string;order:number;revision:number;branch_id:string;display_text:string;action?:BranchActivityAction;created_at:string};

const EVENT_ID_LIMIT=640,DISPLAY_LIMIT=1200;
const installed=new WeakSet<DatabaseSync>();
export function sanitizeDisplayText(value:unknown,limit=DISPLAY_LIMIT):string{
 if(typeof value!=='string')throw Error('display_text_invalid');
 const text=Array.from(value.replace(/[\p{Cc}\p{Bidi_Control}]/gu,' ').replace(/\s+/gu,' ').trim()).slice(0,limit).join('');
 if(!text)throw Error('display_text_invalid');
 return text;
}
export function installDisplayEvents(db:DatabaseSync){
 if(installed.has(db))return;
 db.exec(`CREATE TABLE IF NOT EXISTS branch_display_events(
  order_id INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,task_id TEXT NOT NULL,revision INTEGER NOT NULL,
  category TEXT NOT NULL CHECK(category='activity'),visibility TEXT NOT NULL CHECK(visibility='current_user'),
  display_text TEXT NOT NULL,action TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS branch_display_events_latest ON branch_display_events(task_id,revision,order_id DESC);`);
 installed.add(db);
}
function project(row:any):BranchDisplayEvent{
 return {category:'activity',visibility:'current_user',event_id:String(row.event_id),order:Number(row.order_id),revision:Number(row.revision),
  branch_id:String(row.task_id),display_text:String(row.display_text),action:String(row.action) as BranchActivityAction,created_at:String(row.created_at)};
}
export function recordBranchActivity(db:DatabaseSync,input:{eventId:string;taskId:string;revision:number;displayText:string;action:BranchActivityAction;createdAt?:string}):BranchDisplayEvent{
 installDisplayEvents(db);
 if(typeof input.eventId!=='string'||!input.eventId||input.eventId.length>EVENT_ID_LIMIT||typeof input.taskId!=='string'||!input.taskId||
  !Number.isSafeInteger(input.revision)||input.revision<1)throw Error('branch_display_event_invalid');
 const display=sanitizeDisplayText(input.displayText),created=input.createdAt??new Date().toISOString();
 if(!Number.isFinite(Date.parse(created)))throw Error('branch_display_event_invalid');
 let row=db.prepare('SELECT * FROM branch_display_events WHERE event_id=?').get(input.eventId);
 if(!row){
  db.prepare(`INSERT INTO branch_display_events(event_id,task_id,revision,category,visibility,display_text,action,created_at)
   VALUES(?,?,?,'activity','current_user',?,?,?)`).run(input.eventId,input.taskId,input.revision,display,input.action,created);
  row=db.prepare('SELECT * FROM branch_display_events WHERE event_id=?').get(input.eventId);
 }
 if(!row||row.task_id!==input.taskId||Number(row.revision)!==input.revision||row.category!=='activity'||row.visibility!=='current_user'||
  row.display_text!==display||row.action!==input.action||row.created_at!==created)throw Error('branch_display_event_conflict');
 return project(row);
}
export function latestBranchActivity(db:DatabaseSync,taskId:string,revision:number):BranchDisplayEvent|undefined{
 installDisplayEvents(db);
 const row=db.prepare('SELECT * FROM branch_display_events WHERE task_id=? AND revision=? ORDER BY order_id DESC LIMIT 1').get(taskId,revision);
 return row?project(row):undefined;
}
