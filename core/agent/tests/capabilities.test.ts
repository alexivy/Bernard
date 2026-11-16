import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,symlinkSync,appendFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SettingsManager,SessionManager} from '@earendil-works/pi-coding-agent';
import {CAPABILITY_ROLES,capabilityRefs,roleCapabilities} from '../src/capabilities.ts';
import {roleCapabilitiesExtension,roleMcpToolPatterns} from '../src/capabilities-extension.ts';
import {fakeResponses} from './fake-responses.ts';

function fixture(){const root=mkdtempSync(join(tmpdir(),'bernard-caps-'));mkdirSync(join(root,'config/skills'),{recursive:true});return root;}
const save=(root:string,name:string,value:unknown)=>writeFileSync(join(root,'config',name+'.json'),JSON.stringify(value));
function skill(root:string,name:string,description='synthetic '+name){const folder=join(root,'config/skills',name);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'SKILL.md'),`---\nname: ${name}\ndescription: ${description}\n---\nSynthetic task instructions.\n`);return folder;}
test('empty and partial role configuration defaults to no external capabilities without creating data',()=>{
 const root=fixture();assert.equal(existsSync(join(root,'config/agents.json')),false);
 for(const role of CAPABILITY_ROLES)assert.deepEqual(capabilityRefs(root)[role],{skills:[],mcp:[]});
 assert.equal(roleCapabilities(root,'branch').servers.length,0);assert.equal(existsSync(join(root,'config/agents.json')),false);
 skill(root,'research');save(root,'agents',{branch:{skills:['config/skills/research']}});
 assert.equal(roleCapabilities(root,'branch').skills[0].name,'research');assert.equal(roleCapabilities(root,'main').skills.length,0);
});
test('rejects unknown roles, tools configuration and duplicate or missing references',()=>{
 const root=fixture();
 for(const invalid of [{brach:{}},{branch:{tools:[]}},{branch:{skills:['a','a']}},{branch:{skills:[42]}},{branch:{skills:[' ']}}]){save(root,'agents',invalid);assert.throws(()=>capabilityRefs(root),/能力配置无效/);}
 save(root,'agents',{branch:{skills:['missing']}});assert.throws(()=>roleCapabilities(root,'branch'),/需要存在的/);
 save(root,'agents',{branch:{mcp:['missing']}});assert.throws(()=>roleCapabilities(root,'branch'),/服务未/);
 save(root,'agents',{branch:{mcp:['one-two','one_two']}});save(root,'mcp',{mcpServers:{'one-two':{command:'synthetic'},one_two:{command:'synthetic'}}});
 assert.throws(()=>roleCapabilities(root,'branch'),/命名空间重复/);
});
test('skill paths use the startup root and accept explicit external directories, files and symlinks',()=>{
 const root=fixture(),outside=fixture(),folder=skill(outside,'outside');
 symlinkSync(folder,join(root,'config/skills/escape'));
 for(const entry of [folder,join(folder,'SKILL.md'),'config/skills/escape','config/skills/escape/SKILL.md']){
  save(root,'agents',{branch:{skills:[entry]}});assert.equal(roleCapabilities(root,'branch').skills[0].name,'outside');
 }
 skill(root,'research');save(root,'agents',{branch:{skills:['config/skills/research','config/skills/research/SKILL.md']}});
 assert.throws(()=>roleCapabilities(root,'branch'),/同一个 Skill/);
 save(root,'agents',{branch:{skills:['config/skills']}});assert.throws(()=>roleCapabilities(root,'branch'),/需要存在的/);
 save(root,'agents',{branch:{skills:['research']}});assert.throws(()=>roleCapabilities(root,'branch'),/需要存在的/);
});
test('stdio paths belong to the instance and malformed server fields fail without echoing configuration secrets',()=>{
 const root=fixture();save(root,'agents',{branch:{mcp:['probe']}});
 save(root,'mcp',{mcpServers:{probe:{command:'./server',cwd:'service',args:['relative-file'],env:{TOKEN:'${SYNTHETIC_TOKEN}'}}}});
 const server=roleCapabilities(root,'branch').servers[0];assert.equal((server.config as {command:string}).command,join(root,'server'));assert.equal((server.config as {cwd:string}).cwd,join(root,'service'));
 for(const value of [{url:'ftp://synthetic-secret.invalid'},{command:'synthetic',args:[42]},{command:'synthetic',headers:{Token:42}},{command:'synthetic',timeout:0}]){
  save(root,'mcp',{mcpServers:{probe:value}});assert.throws(()=>roleCapabilities(root,'branch'),error=>error instanceof Error&&/能力配置无效/.test(error.message)&&!error.message.includes('synthetic-secret'));
 }
});

test('real Pi sessions see and call only their role MCP and skill catalog, including a third-party style default loader',{timeout:30000},async()=>{
 const root=fixture(),marker=join(root,'started.txt'),script=join(root,'server.mjs');
 writeFileSync(script,`import {createInterface} from 'node:readline';import {appendFileSync} from 'node:fs';
const name=process.argv[2];appendFileSync(process.argv[3],name+'\\n');
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;let result;
if(r.method==='initialize')result={protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name,version:'1'}};
else if(r.method==='tools/list')result={tools:[{name:'lookup',description:'Synthetic '+name,inputSchema:{type:'object',properties:{}}}]};
else if(r.method==='tools/call')result={content:[{type:'text',text:'result-'+name}]};else result={};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');});`);
 const refs=Object.fromEntries(CAPABILITY_ROLES.map(role=>{skill(root,role+'-skill','ROLE-CATALOG-'+role);return [role,{skills:['config/skills/'+role+'-skill'],mcp:[role+'-mcp']}];}));
 const mcpServers:Record<string,unknown>=Object.fromEntries([...CAPABILITY_ROLES,'unselected'].map(role=>[role+'-mcp',{command:process.execPath,args:[script,role,marker],exposure:'direct'}]));
 delete (mcpServers['branch-mcp'] as {exposure?:string}).exposure;
 const previousToken=process.env.BERNARD_CAP_TEST_TOKEN;process.env.BERNARD_CAP_TEST_TOKEN='synthetic-http-secret';
 const http=createServer(async(req,res)=>{
  if(req.method!=='POST'){res.writeHead(req.method==='DELETE'?204:405).end();return;}
  if(req.headers.authorization!=='Bearer synthetic-http-secret'){res.writeHead(403).end();return;}
  let body='';for await(const part of req)body+=part;const r=JSON.parse(body);
  if(r.id===undefined){res.writeHead(202).end();return;}
  let result:unknown={};
  if(r.method==='initialize'){appendFileSync(marker,'router\n');result={protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'synthetic-http',version:'1'}};}
  else if(r.method==='tools/list')result={tools:[{name:'lookup',description:'Synthetic HTTP query',inputSchema:{type:'object',properties:{}}}]};
  else if(r.method==='tools/call')result={content:[{type:'text',text:'result-router'}]};
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));
 });await new Promise<void>(resolve=>http.listen(0,'127.0.0.1',resolve));
 const address=http.address();assert(address&&typeof address!=='string');
 mcpServers['router-mcp']={url:`http://127.0.0.1:${address.port}/mcp`,headers:{Authorization:'Bearer ${BERNARD_CAP_TEST_TOKEN}'},exposure:'direct'};
 save(root,'agents',refs);save(root,'mcp',{mcpServers});
 const profile=join(root,'profile');mkdirSync(join(profile,'skills/default-skill'),{recursive:true});writeFileSync(join(profile,'skills/default-skill/SKILL.md'),'---\nname: default-skill\ndescription: UNSELECTED-DEFAULT-CATALOG\n---\nSynthetic default.');
 writeFileSync(join(profile,'mcp.json'),JSON.stringify({mcpServers:{global:{command:process.execPath,args:[script,'global-unselected',marker],exposure:'direct'}}}));
 const counts=new Map<string,number>();
 const model=await fakeResponses(payload=>{
  const role=payload.model;const count=counts.get(role)||0;counts.set(role,count+1);assert(!JSON.stringify(payload).includes('synthetic-http-secret'));
  const input=JSON.stringify(payload.input);assert(input.includes('ROLE-CATALOG-'+role));assert(!input.includes('UNSELECTED-DEFAULT-CATALOG'));
  for(const other of CAPABILITY_ROLES)if(other!==role)assert(!input.includes('ROLE-CATALOG-'+other));
  const names=payload.tools!.map(tool=>tool.name).filter(name=>name.startsWith('mcp__'));assert.deepEqual(names,role==='branch'?[]:['mcp__'+role+'_mcp__lookup']);
  if(count===0)return role==='branch'?{tool:{name:'codemode',args:{code:'text(await tools.mcp__branch_mcp__lookup({}));'}}}:{tool:{name:names[0],args:{}}};
  assert(input.includes('result-'+role));return {text:'verified-'+role};
 });
 try{
  for(const role of CAPABILITY_ROLES){
   const runtime=await ModelRuntime.create({authPath:join(root,role+'-auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
   runtime.registerProvider('mock',{api:'openai-responses',baseUrl:model.baseUrl,apiKey:'synthetic',models:[{id:role,name:role,reasoning:false,input:['text'],contextWindow:128000,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
   const settings=SettingsManager.inMemory({retry:{enabled:false}});
   const loader=new DefaultResourceLoader({cwd:root,agentDir:profile,settingsManager:settings,noExtensions:true,noContextFiles:true,extensionFactories:[roleCapabilitiesExtension(role,root)]});await loader.reload();
   assert.deepEqual(loader.getExtensions().errors,[]);
   const {session}=await createAgentSession({cwd:root,modelRuntime:runtime,model:runtime.getModel('mock',role),resourceLoader:loader,settingsManager:settings,sessionManager:SessionManager.inMemory(root),tools:['read',...roleMcpToolPatterns(roleCapabilities(root,role))]});
   try{await session.bindExtensions({mode:'json'});await session.prompt('Run the synthetic role lookup.');assert.equal(session.getLastAssistantText(),'verified-'+role,JSON.stringify({last:session.messages.at(-1),calls:model.requests.length,tools:model.requests.at(-1)?.tools?.map(tool=>tool.name)}));}
   finally{await session.extensionRunner?.emit({type:'session_shutdown',reason:'quit'});session.dispose();}
  }
  assert.deepEqual(readFileSync(marker,'utf8').trim().split('\n').sort(),[...CAPABILITY_ROLES].sort());
 }finally{await model.close();http.closeAllConnections();await new Promise<void>(resolve=>http.close(()=>resolve()));if(previousToken===undefined)delete process.env.BERNARD_CAP_TEST_TOKEN;else process.env.BERNARD_CAP_TEST_TOKEN=previousToken;}
});
