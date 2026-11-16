import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import installPiGuard,{projectImages} from './pi-guard.mjs';
import {checkRequest} from './transport-guard.mjs';

const image=data=>({type:'image',mimeType:'image/png',data});
test('duplicate images keep the latest copy without changing original messages',()=>{
  const messages=[{role:'toolResult',content:[image('same')]},{role:'toolResult',content:[image('same')]}];
  const original=JSON.stringify(messages),result=projectImages(messages);
  assert.equal(result.stats.duplicates,1);
  assert.equal(result.messages[0].content[0].type,'text');
  assert.equal(result.messages[1].content[0].type,'image');
  assert.equal(JSON.stringify(messages),original);
});
test('old tool images may leave the projection while new images are preserved',()=>{
  const messages=[{role:'toolResult',content:[image('a'.repeat(100))]},
    {role:'assistant',stopReason:'stop'},
    {role:'toolResult',content:[image('b'.repeat(100))]}];
  const original=JSON.stringify(messages),result=projectImages(messages,{imageBudget:150,retainBudget:50});
  assert.equal(result.stats.evicted,1);
  assert.equal(result.messages[0].content[0].type,'text');
  assert.equal(result.messages[2].content[0].type,'image');
  assert.equal(JSON.stringify(messages),original);
});
test('Pi Guard registers its own hooks and enforces UTF-8 bytes without Toolkit',()=>{
  const log=mkdtempSync(join(tmpdir(),'bernard-guard-')),previous=process.env.BERNARD_PI_GUARD_LOG_DIR;
  process.env.BERNARD_PI_GUARD_LOG_DIR=log;
  try{
    const hooks=new Map();installPiGuard({on:(name,fn)=>hooks.set(name,fn)});
    assert.deepEqual([...hooks.keys()],['context','before_provider_request']);
    const ctx={sessionManager:{getSessionId:()=> 'test'}};
    hooks.get('before_provider_request')({payload:{input:[]}},ctx);
    assert.equal(checkRequest('é','test','test',2),2);
    assert.throws(()=>checkRequest('é','test','test',1),error=>error.code==='BERNARD_REQUEST_BYTE_BUDGET');
  }finally{
    if(previous===undefined)delete process.env.BERNARD_PI_GUARD_LOG_DIR;
    else process.env.BERNARD_PI_GUARD_LOG_DIR=previous;
    rmSync(log,{recursive:true,force:true});
  }
});
