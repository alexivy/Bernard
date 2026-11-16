import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore} from '../src/store.ts';
const start={op:'start' as const,title:'synthetic',instruction:'synthetic task'};
function fixture(){const root=mkdtempSync(join(tmpdir(),'branch-dirs-'));return {root,store:new TaskStore(join(root,'.bernard/tasks.sqlite'),root,join(root,'branch'))};}
const day=()=>{const d=new Date();return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;};
test('default directories use local admission date and the final UUID group without creating unstarted workspaces',t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,9,29,12)});const f=fixture();try{
  const [a,b]=f.store.dispatch([start,start]);
  for(const job of [a,b]){assert.equal(job.cwd,join(f.root,'branch',day(),job.id.slice(-12)));assert(!existsSync(job.cwd));}
  assert.notEqual(a.cwd,b.cwd);
 }finally{f.store.close();}
});
test('short directories reuse the final task UUID group and distinguish identical prefixes without another random ID',t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,9,29,12)});const f=fixture();
 const ids=['11111111-1111-4111-8111-000000000001','11111111-1111-4111-8111-000000000002','11111111-1111-4111-9111-000000000003'];let calls=0;
 t.mock.method(crypto,'randomUUID',()=>{assert(calls<ids.length);return ids[calls++] as ReturnType<typeof crypto.randomUUID>;});syncBuiltinESMExports();
 try{
  const jobs=f.store.dispatch([start,start,start]);assert.deepEqual(jobs.map(job=>job.id),ids);assert.equal(calls,3);
  assert.deepEqual(jobs.map(job=>job.cwd),['000000000001','000000000002','000000000003'].map(short=>join(f.root,'branch',day(),short)));
  assert(jobs.every(job=>!existsSync(job.cwd)));
 }finally{t.mock.restoreAll();syncBuiltinESMExports();f.store.close();}
});
test('new day changes only new directories; legacy resume and explicit shared project remain fixed',t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,9,29,12)});const f=fixture();try{
  const [old]=f.store.dispatch([start]),legacy=join(f.root,'old-workdir');mkdirSync(legacy);writeFileSync(join(legacy,'keep'),'old data');
  f.store.db.prepare('UPDATE tasks SET cwd=? WHERE id=?').run(legacy,old.id);f.store.setSession(old.id,join(legacy,'old-session.jsonl'));
  const firstDay=day();t.mock.timers.tick(86400000);assert.notEqual(day(),firstDay);
  const [continued]=f.store.dispatch([{op:'resume',task_id:old.id}]);assert.equal(continued.cwd,legacy);assert.equal(continued.session_file,join(legacy,'old-session.jsonl'));assert.equal(readFileSync(join(legacy,'keep'),'utf8'),'old data');
  const [fresh]=f.store.dispatch([start]);assert.equal(fresh.cwd,join(f.root,'branch',day(),fresh.id.slice(-12)));
  const project=join(f.root,'project');mkdirSync(project);
  const shared=f.store.dispatch([{...start,cwd:project},{...start,cwd:project}]);assert(shared.every(job=>job.cwd===realpathSync(project)));
 }finally{f.store.close();}
});
