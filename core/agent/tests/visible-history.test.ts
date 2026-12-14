import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {VisibleHistoryService,DAY} from '../runtime/visible-history.ts';

function seedDb(){
 const db=new DatabaseSync(':memory:');
 db.exec('CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,status TEXT,created INTEGER,approved INTEGER DEFAULT 0,payload TEXT)');
 return db;
}

test('VisibleHistoryService searches main_turns directly, paginates, excludes internal routes, and enforces regex safety',()=>{
 const db=seedDb();
 const now=Date.UTC(2026,11,14,12,0,0);
 const insert=db.prepare('INSERT INTO main_turns(id,route,kind,status,created,approved,payload) VALUES(?,?,?,?,?,?,?)');
 insert.run('t1','feishu:u1','user','delivered',now-3600_000,1,JSON.stringify({type:'prompt',message:'帮我查一下合同审批进度',decision:{send:true,message:'已发起查询，稍后汇报'},publicReplyVersion:1}));
 insert.run('t2','internal:main','review','delivered',now-1800_000,1,JSON.stringify({type:'prompt',message:'内部事件不应出现',decision:{send:true,message:'内部回复'},publicReplyVersion:1}));
 insert.run('t3','webchat:bernard','user','delivered',now-600_000,2,JSON.stringify({type:'prompt',message:'合同进度有更新吗',decision:{send:true,message:'最新合同已完成归档'},publicReplyVersion:1}));
 insert.run('t4','webchat:bernard','user','delivered',now-300_000,3,JSON.stringify({type:'prompt',message:'其他无关闲聊',decision:{send:true,message:'好的'},publicReplyVersion:1}));

 const service=new VisibleHistoryService(db);
 const page1:any=service.request({op:'search',pattern:'合同',limit:2},now);
 assert.equal(page1.error,undefined);
 assert.equal(page1.items.length,2);
 assert.equal(page1.has_more,true);
 assert.ok(page1.next_cursor);
 assert.ok(page1.items.every((item:any)=>item.channel!=='internal:main'));

 const page2:any=service.request({op:'next',cursor:page1.next_cursor},now);
 assert.equal(page2.error,undefined);
 assert.equal(page2.items.length,1);
 assert.equal(page2.items[0].turn_id,'t1');

 // Close invalidates cursor
 const pageForClose:any=service.request({op:'search',pattern:'合同',limit:1},now);
 assert.equal(service.request({op:'close',cursor:pageForClose.next_cursor},now).closed,true);
 assert.equal(service.request({op:'next',cursor:pageForClose.next_cursor},now).error,'invalid_or_expired_cursor');

 // Rejects backreference / lookahead regex patterns
 assert.equal(service.request({op:'search',pattern:'(a)\\1'},now).error,'unsupported_pattern');
 assert.equal(service.request({op:'search',pattern:'(?=abc)'},now).error,'unsupported_pattern');
 // Allows omitting pattern when window < 24h
 const shortWindow:any=service.request({op:'search',from:new Date(now-2*3600_000).toISOString(),until:new Date(now).toISOString()},now);
 assert.equal(shortWindow.error,undefined);
 assert.ok(shortWindow.items.length>=4);
 // Requires pattern when window >= 24h
 assert.equal(service.request({op:'search',from:new Date(now-2*DAY).toISOString(),until:new Date(now).toISOString()},now).error,'pattern_required');
 db.close();
});
