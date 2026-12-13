import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {resolveSubagentsRoot} from '../runtime/subagent-package.ts';

test('Pi branch registration explicitly disallows the main chat history tool',()=>{
 const source=readFileSync(new URL('../runtime/pi-branch-child.ts',import.meta.url),'utf8');
 assert.match(source,/disallowedTools:\['tada_tasks','bernard_chat_history'\]/);
});

test('external subagents package must match the exact package and version',()=>{
  const root=mkdtempSync(join(tmpdir(),'bernard-plugin-'));
  try{
    assert.throws(()=>resolveSubagentsRoot(root),/npm ci/);
    mkdirSync(join(root,'dist'));
    for(const entry of ['agent-manager.js','agent-types.js'])writeFileSync(join(root,'dist',entry),'');
    for(const pkg of [{name:'other',version:'0.26.3'},{name:'@tintinweb/pi-subagents',version:'0.25.0'}]){
      writeFileSync(join(root,'package.json'),JSON.stringify(pkg));
      assert.throws(()=>resolveSubagentsRoot(root),/BERNARD_SUBAGENTS_ROOT/);
    }
    writeFileSync(join(root,'package.json'),JSON.stringify({name:'@tintinweb/pi-subagents',version:'0.26.3'}));
    assert.equal(resolveSubagentsRoot(root),root);
    rmSync(join(root,'dist/agent-types.js'));
    assert.throws(()=>resolveSubagentsRoot(root),/完整安装目录/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
