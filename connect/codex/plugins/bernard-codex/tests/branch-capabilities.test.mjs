import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,realpathSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadBranchCapabilities,nativeIntegrationScope} from '../lib/branch-capabilities.mjs';

function fixture(){
  const root=mkdtempSync(join(tmpdir(),'codex-branch-capabilities-'));mkdirSync(join(root,'config/skills/selected'),{recursive:true});
  writeFileSync(join(root,'config/skills/selected/SKILL.md'),'---\nname: selected-skill\ndescription: A synthetic selected skill.\n---\nSelected synthetic instructions.');
  writeFileSync(join(root,'config/agents.json'),JSON.stringify({branch:{skills:['config/skills/selected'],mcp:['selected']}}));
  writeFileSync(join(root,'config/mcp.json'),JSON.stringify({mcpServers:{selected:{command:process.execPath,args:[]},unselected:{command:'never-start'}}}));
  return root;
}
test('Codex takes the same branch role references, filters sending tools and declines inherited integrations',async()=>{
  const root=fixture(),before=readFileSync(join(root,'config/agents.json'),'utf8');let calls=0,closed=0;
  const capabilities=await loadBranchCapabilities(root,root,{scopeLoader:async()=>({'mcp_servers."global"':[], 'plugins."external@local"':null}),clientFactory:async entry=>{
    assert.equal(entry.name,'selected');return {instructions:'synthetic server usage',listTools:async()=>[
      {name:'lookup',description:'Synthetic lookup',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}},
      {name:'send_message',description:'Must be hidden',inputSchema:{type:'object'}},
    ],callTool:async()=>{calls++;return {content:[{type:'text',text:'synthetic MCP result'}]};},close:async()=>{closed++;}};
  }});
  assert.deepEqual(capabilities.mcpNames,['selected']);assert.equal(capabilities.skills[0].name,'selected-skill');assert.deepEqual(capabilities.skillInputs,[]);
  assert.ok(capabilities.instructions.includes('selected-skill'));
  const skill=await capabilities.execute({tool:'bernard_skill_read',arguments:{name:'selected-skill'}});
  assert.ok(skill.contentItems[0].text.includes('Selected synthetic instructions'));
  assert.equal((await capabilities.execute({tool:'bernard_skill_read',arguments:{name:'unselected-skill'}})).success,false);
  assert.equal(capabilities.config.mcp_servers.global.enabled,false);assert.equal(capabilities.config['features.apps'],false);
  assert.equal(capabilities.config.plugins['external@local'].enabled,false);assert.equal(capabilities.config['skills.include_instructions'],false);
  assert.ok(capabilities.definitions().some(tool=>tool.name==='mcp__selected__lookup'));assert.ok(!capabilities.definitions().some(tool=>tool.name.includes('send_message')));
  assert.deepEqual(capabilities.definitions().find(tool=>tool.name==='mcp__selected__lookup').annotations,{readOnlyHint:true,destructiveHint:false,openWorldHint:false});
  assert.equal((await capabilities.execute({tool:'mcp__selected__lookup',arguments:{}})).success,true);assert.equal(calls,1);
  assert.equal((await capabilities.execute({tool:'mcp__selected__send_message',arguments:{}})).success,false);
  assert.equal((await capabilities.execute({tool:'mcp__selected__lookup',arguments:{}},{review:true})).success,false);assert.equal(calls,1);
  assert.equal(readFileSync(join(root,'config/agents.json'),'utf8'),before);await capabilities.close();assert.equal(closed,1);
});

test('native scope decoding preserves quoted identifiers and dotted names as literal table keys',async()=>{
  const root=fixture(),scopes={'mcp_servers."dot.server"':[],'plugins."owner.plugin@local"':null,
    'plugins."owner.plugin@local".mcp_servers."server.with.dots"':[], 'mcp_servers."quote\\"and\\\\slash"':[]};
  const cap=await loadBranchCapabilities(root,root,{scopeLoader:async()=>scopes,clientFactory:async()=>({listTools:async()=>[],close:async()=>{}})});
  assert.equal(cap.config.mcp_servers['dot.server'].enabled,false);
  assert.equal(cap.config.mcp_servers['quote"and\\slash'].enabled,false);
  assert.equal(cap.config.plugins['owner.plugin@local'].enabled,false);
  assert.equal(cap.config.plugins['owner.plugin@local'].mcp_servers['server.with.dots'].enabled,false);
  assert.deepEqual(nativeIntegrationScope('mcp_servers.normal'),['mcp_servers','normal']);
  assert.throws(()=>nativeIntegrationScope('mcp_servers."unterminated'));
  assert.throws(()=>nativeIntegrationScope('mcp_servers."server".arbitrary'));
  assert.ok(!Object.hasOwn(cap.config.mcp_servers,'dot'));await cap.close();
});

test('role-selected stdio MCP runs through the public client and literal environment references stay out of definitions',async()=>{
  const root=fixture(),script=join(root,'synthetic-mcp.mjs');
  writeFileSync(script,`let buffer='';process.stdin.on('data',data=>{buffer+=data;let end;while((end=buffer.indexOf('\\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(!line)continue;const request=JSON.parse(line);if(request.id===undefined)continue;const result=request.method==='initialize'?{protocolVersion:'2025-11-25',serverInfo:{name:'synthetic',version:'1'},capabilities:{tools:{}}}:request.method==='tools/list'?{tools:[{name:'lookup',description:'synthetic lookup',inputSchema:{type:'object',properties:{},additionalProperties:false}},{name:'send_message',description:'send',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:JSON.stringify({cwd:process.cwd(),configured:process.env.SELECTED_TOKEN==='synthetic-secret-value'})}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\\n');}});`);
  writeFileSync(join(root,'config/mcp.json'),JSON.stringify({mcpServers:{selected:{command:process.execPath,args:[script],env:{SELECTED_TOKEN:'${SYNTHETIC_ROLE_TOKEN}'}}}}));
  const capabilities=await loadBranchCapabilities(root,root,{scopeLoader:async()=>({}),environment:{...process.env,SYNTHETIC_ROLE_TOKEN:'synthetic-secret-value'}});
  try{
    assert.ok(!JSON.stringify(capabilities.definitions()).includes('synthetic-secret-value'));
    const value=await capabilities.execute({tool:'mcp__selected__lookup',arguments:{}});assert.equal(value.success,true);
    assert.deepEqual(JSON.parse(value.contentItems[0].text),{cwd:realpathSync(root),configured:true});
    assert.ok(!capabilities.definitions().some(tool=>tool.name.includes('send_message')));
  }finally{await capabilities.close();}
});

test('aborting selected MCP initialization closes its owned stdio process', {timeout:10000},async()=>{
  const root=fixture(),script=join(root,'synthetic-pending-mcp.mjs'),started=join(root,'started.pid');
  writeFileSync(script,`import {writeFileSync} from 'node:fs';process.stdin.on('data',()=>writeFileSync(${JSON.stringify(started)},String(process.pid)));`);
  writeFileSync(join(root,'config/mcp.json'),JSON.stringify({mcpServers:{selected:{command:process.execPath,args:[script]}}}));
  const aborter=new AbortController(),loading=loadBranchCapabilities(root,root,{scopeLoader:async()=>({}),signal:aborter.signal});
  const rejected=assert.rejects(loading,error=>error.name==='AbortError');
  try{
    const deadline=Date.now()+5000;
    while(!existsSync(started)){if(Date.now()>deadline)throw Error('synthetic MCP did not initialize');await new Promise(resolve=>setTimeout(resolve,10));}
    const pid=Number(readFileSync(started,'utf8'));aborter.abort();await rejected;
    assert.throws(()=>process.kill(pid,0),error=>error.code==='ESRCH');
  }finally{aborter.abort();await rejected;}
});

test('aborting selected tool discovery propagates the signal and closes its client',async()=>{
  const root=fixture(),aborter=new AbortController();let closed=0;
  const pending=loadBranchCapabilities(root,root,{scopeLoader:async()=>({}),signal:aborter.signal,clientFactory:async(_entry,{signal})=>{
    assert.equal(signal,aborter.signal);
    return {listTools:async({signal})=>{aborter.abort();signal.throwIfAborted();},close:async()=>{closed++;}};
  }});
  await assert.rejects(pending,error=>error.name==='AbortError');assert.equal(closed,1);
  let scanned=false;
  await assert.rejects(loadBranchCapabilities(root,root,{signal:aborter.signal,scopeLoader:async()=>{scanned=true;return {};}}),error=>error.name==='AbortError');
  assert.equal(scanned,false);
});
