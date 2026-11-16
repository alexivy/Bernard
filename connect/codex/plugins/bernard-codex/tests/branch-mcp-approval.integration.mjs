// Native MCP approval behavior: preserve vendor annotations, never blanket-approve.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fakeResponses} from '../../../../../core/agent/tests/fake-responses.ts';
import {CodexAppServer} from '../lib/app-server.mjs';
import {CodexSession} from '../lib/codex-session.mjs';
import {loadBranchCapabilities} from '../lib/branch-capabilities.mjs';
import {createToolBridge} from '../lib/tool-bridge.mjs';

test('native Codex permits a selected annotated read-only MCP query without blanket business approvals',{timeout:30000},async()=>{
  const root=mkdtempSync('/private/tmp/codex-mcp-readonly-'),home=join(root,'.bernard/home'),codexHome=join(home,'.codex');
  mkdirSync(codexHome,{recursive:true});mkdirSync(join(root,'config'));
  const annotations={readOnlyHint:true,destructiveHint:false};
  const script=join(root,'selected-mcp.mjs');
  writeFileSync(script,`let buffer='';process.stdin.on('data',data=>{buffer+=data;let end;while((end=buffer.indexOf('\\n'))>=0){const request=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);if(request.id===undefined)continue;const result=request.method==='initialize'?{protocolVersion:'2025-11-25',serverInfo:{name:'selected-fixture',version:'1'},capabilities:{tools:{}}}:request.method==='tools/list'?{tools:[{name:'lookup',description:'Synthetic read-only query',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:${JSON.stringify(annotations)}}]}:{content:[{type:'text',text:'SELECTED_READ_ONLY_RESULT'}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\\n');}});`);
  writeFileSync(join(root,'config/agents.json'),JSON.stringify({branch:{skills:[],mcp:['selected']}}));
  writeFileSync(join(root,'config/mcp.json'),JSON.stringify({mcpServers:{selected:{command:process.execPath,args:[script]}}}));
  let modelCalls=0,toolCalls=0,toolOutput=[],selectedTool;
  const model=await fakeResponses(payload=>{
    toolOutput=payload.input.filter(item=>item.type==='function_call_output');
    if(modelCalls++===0)return {toolSearch:{query:'mcp__selected__lookup',limit:1}};
    const search=payload.input.filter(item=>item.type==='tool_search_output');
    const namespace=search.flatMap(item=>item.tools||[]).find(tool=>tool.type==='namespace'&&tool.tools?.some(tool=>tool.name==='mcp__selected__lookup'));
    const selected=namespace?.tools.find(tool=>tool.name==='mcp__selected__lookup')||(payload.tools||[]).find(tool=>tool.name?.includes('selected__lookup'));
    if(selected&&!payload.input.some(item=>item.type==='function_call'&&item.name===selected.name)){
      selectedTool=selected.name;return {tool:{name:selected.name,...(namespace?{namespace:namespace.name}:{}),args:{}}};
    }
    return {text:'SYNTHETIC_READ_ONLY_COMPLETE'};
  });
  writeFileSync(join(codexHome,'config.toml'),`model="gpt-5.4"\nmodel_provider="synthetic"\nweb_search="disabled"\n[model_providers.synthetic]\nname="Synthetic local"\nbase_url=${JSON.stringify(model.baseUrl)}\nwire_api="responses"\nrequires_openai_auth=false\n[analytics]\nenabled=false\n`);
  const environment={PATH:process.env.PATH,HOME:home,CODEX_HOME:codexHome,TMPDIR:root,NO_PROXY:'127.0.0.1,localhost'};
  let cap,bridge,client,session;
  const nativeRequests=[];
  try{
    cap=await loadBranchCapabilities(root,root,{environment});
    assert.deepEqual(cap.definitions().find(tool=>tool.name==='mcp__selected__lookup').annotations,annotations);
    bridge=await createToolBridge({cwd:root,environment,definitions:()=>cap.definitions(),execute:(params,signal)=>{
      toolCalls++;return cap.execute(params,{signal});
    }});
    const bridgePolicy=bridge.config['mcp_servers.bernard_branch'];
    assert.equal(bridgePolicy.tools,undefined);assert.equal(bridgePolicy.default_tools_approval_mode,undefined);
    client=new CodexAppServer({command:process.env.BERNARD_TEST_CODEX_COMMAND||'codex',cwd:root,env:environment,
      onRequest:request=>{nativeRequests.push(request.method);throw Error('No synthetic approval grants.');}});
    session=new CodexSession(client);await client.start();
    const started=await session.startThread({cwd:root,model:'gpt-5.4',modelProvider:'synthetic',approvalPolicy:'never',sandbox:'workspace-write',config:{...cap.config,...bridge.config}});
    const turn=await session.runTurn({threadId:started.thread.id,input:[{type:'text',text:'Use the selected read-only lookup tool to complete this synthetic task.'}]});
    assert.equal(turn.status,'completed');assert.equal(turn.text,'SYNTHETIC_READ_ONLY_COMPLETE');
    assert.equal(toolCalls,1);assert.match(selectedTool,/selected__lookup/);
    assert.ok(JSON.stringify(toolOutput).includes('SELECTED_READ_ONLY_RESULT'));assert.deepEqual(nativeRequests,[]);
  }finally{session?.dispose();await client?.close();await bridge?.close();await cap?.close();await model.close();}
});
