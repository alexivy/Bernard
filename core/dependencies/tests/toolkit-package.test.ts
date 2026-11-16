import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {toolkitWebSocketPath} from '../toolkit-package.ts';

test('Toolkit loader requires exact package version and upstream extension',()=>{
  const root=mkdtempSync(join(tmpdir(),'bernard-toolkit-'));
  try{
    assert.throws(()=>toolkitWebSocketPath(root),/npm ci/);
    mkdirSync(join(root,'src/responses-websocket'),{recursive:true});
    const entry=join(root,'src/responses-websocket/extension.ts');writeFileSync(entry,'');
    for(const pkg of [{name:'other',version:'0.25.2'},{name:'pi-openai-toolkit',version:'0.25.0'}]){
      writeFileSync(join(root,'package.json'),JSON.stringify(pkg));
      assert.throws(()=>toolkitWebSocketPath(root),/BERNARD_TOOLKIT_ROOT/);
    }
    writeFileSync(join(root,'package.json'),JSON.stringify({name:'pi-openai-toolkit',version:'0.25.2'}));
    assert.equal(toolkitWebSocketPath(root),entry);
    rmSync(entry);assert.throws(()=>toolkitWebSocketPath(root),/BERNARD_TOOLKIT_ROOT/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
