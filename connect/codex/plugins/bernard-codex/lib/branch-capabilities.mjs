/** Role-selected resources over public protocols, without editing native Codex templates. */
import {resolve} from 'node:path';
import {readFileSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {McpClient,StdioTransport,StreamableHttpTransport} from '@earendil-works/pi-mcp';
import {roleCapabilities} from '../../../../../core/agent/src/capabilities.ts';
import {directMessageDelivery} from '../../../../../core/agent/src/outbound-policy.ts';
import {safeErrorText} from '../../../../../core/agent/src/tool-errors.ts';
import {nativeLaunch} from './native-launch.mjs';
import {CodexAppServer} from './app-server.mjs';
import {nativeIntegrationScopes,nativeCodexConfigArgs} from './native-model.mjs';
import {nativeEnvironment} from '../../../../../core/agent/runtime/native-environment.mjs';

const result=(value,success=true)=>({success,contentItems:[{type:'inputText',text:typeof value==='string'?value:JSON.stringify(value)}]});
const object=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const string={type:'string'};
function interpolate(value,env){
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,(_match,name)=>{
    if(typeof env[name]!=='string')throw Error('MCP配置引用的环境变量未设置：'+name);
    return env[name];
  });
}
function exposedName(server,name){
  const raw='mcp__'+server.replaceAll('-','_')+'__'+name.replace(/[^a-zA-Z0-9_-]/g,'_');
  return raw.length<=64?raw:raw.slice(0,53)+'_'+createHash('sha256').update(raw).digest('hex').slice(0,10);
}
async function nativeScopes(root,cwd,environment=process.env,signal){
  signal?.throwIfAborted();
  const client=new CodexAppServer({cwd,args:nativeCodexConfigArgs(),env:nativeEnvironment(root,'codex',environment)});
  const abort=()=>{void client.close().catch(()=>{});};
  signal?.addEventListener('abort',abort,{once:true});
  try{
    await client.start();signal?.throwIfAborted();
    const {config}=await client.request('config/read',{cwd,includeLayers:false},{signal});
    return nativeIntegrationScopes(config);
  }finally{signal?.removeEventListener('abort',abort);await client.close();}
}
/** Effective integration names are JSON-quoted, whereas Codex CLI dotted
 * overrides split the path literally. Decode identifiers and use nested tables:
 * a server named a.b must stay one key, not become two configuration levels. */
export function nativeIntegrationScope(scope){
  const parts=[];let position=0;
  while(position<scope.length){
    if(scope[position]==='"'){
      let end=position+1,escaped=false;
      for(;end<scope.length;end++){
        if(!escaped&&scope[end]==='"')break;
        if(!escaped&&scope[end]==='\\')escaped=true;else escaped=false;
      }
      if(end===scope.length)throw Error('Invalid Codex integration scope');
      const value=JSON.parse(scope.slice(position,end+1));
      if(!value||value.includes('\0'))throw Error('Invalid Codex integration scope');
      parts.push(value);position=end+1;
    }else{
      const match=scope.slice(position).match(/^[A-Za-z_][A-Za-z0-9_-]*/);
      if(!match)throw Error('Invalid Codex integration scope');
      parts.push(match[0]);position+=match[0].length;
    }
    if(position===scope.length)break;
    if(scope[position++]!=='.')throw Error('Invalid Codex integration scope');
    if(position===scope.length)throw Error('Invalid Codex integration scope');
  }
  if(!(parts[0]==='mcp_servers'&&parts.length===2||parts[0]==='plugins'&&(parts.length===2||parts.length===4&&parts[2]==='mcp_servers')))
    throw Error('Invalid Codex integration scope');
  return parts;
}
function disableNativeScope(config,scope){
  const parts=nativeIntegrationScope(scope);let table=config;
  for(const part of parts){
    if(!Object.hasOwn(table,part))table[part]=Object.create(null);
    table=table[part];
  }
  table.enabled=false;
}
function contentItems(value){
  return (value.content||[]).map(block=>{
    if(block.type==='text')return {type:'inputText',text:block.text};
    if(block.type==='image')return {type:'inputImage',imageUrl:'data:'+block.mimeType+';base64,'+block.data};
    if(block.type==='audio')return {type:'inputAudio',audioUrl:'data:'+block.mimeType+';base64,'+block.data};
    if(block.type==='resource'&&block.resource?.text!==undefined)return {type:'inputText',text:block.resource.text};
    return {type:'inputText',text:JSON.stringify(block)};
  });
}

export async function loadBranchCapabilities(root,cwd=root,{environment=process.env,scopeLoader,clientFactory,signal}={}){
  signal?.throwIfAborted();
  const profile=roleCapabilities(resolve(root),'branch'),connections=new Map(),catalog=[],tools=new Map();
  // Disable only integrations in the effective native configuration. Guessing
  // ancestor files can create transport-less MCP entries that Codex rejects.
  // Selected MCPs are handled by our
  // public MCP clients so their names and arguments are filtered before execution.
  const config={'features.apps':false,'features.plugins':false,'skills.include_instructions':false,'skills.bundled.enabled':false};
  const scopes=scopeLoader?await scopeLoader(cwd,environment,signal):await nativeScopes(root,cwd,environment,signal);
  for(const scope of Object.keys(scopes))disableNativeScope(config,scope);
  signal?.throwIfAborted();
  // With the automatic catalog disabled, native skill inputs are not injected by
  // Codex 0.150.1. Expose the selected catalog and a scoped tool instead.
  const skillInputs=[],skills=new Map(profile.skills.map(skill=>[skill.name,skill]));
  const instructions=profile.skills.length?['当前角色选择的Skills（先按需调用bernard_skill_read，正文与相邻资源保留在原目录）：\n'+
    profile.skills.map(skill=>`${skill.name}：${skill.description}\n位置：${skill.filePath}`).join('\n')]:[];
  if(skills.size)catalog.push({type:'function',name:'bernard_skill_read',description:'按名称分页读取当前角色已选择的Skill原文；不能读取未选择的Skill。',
    inputSchema:object({name:{type:'string',enum:[...skills.keys()]},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:20000}},['name'])});
  try{
    for(const entry of profile.servers.filter(entry=>entry.config.enabled!==false)){
      signal?.throwIfAborted();
      const server=entry.config;
      const client=clientFactory?await clientFactory(entry,{signal}):new McpClient({name:'bernard-codex-branch',version:'0.1.3',requestTimeoutMs:server.timeout?server.timeout*1000:60000});
      connections.set(entry.name,client);
      signal?.throwIfAborted();
      if(!clientFactory){
        if(server.auth)throw Error('该MCP鉴权方式需显式headers或env配置，不能继承其它宿主凭据：'+entry.name);
        let transport;
        if(server.url){
          const headers=Object.fromEntries(Object.entries(server.headers||{}).map(([key,value])=>[key,interpolate(value,environment)]));
          transport=new StreamableHttpTransport({url:interpolate(server.url,environment),headers});
        }else{
          const env=Object.fromEntries(Object.entries(server.env||{}).map(([key,value])=>[key,interpolate(value,environment)]));
          const launch=nativeLaunch(server.command,(server.args||[]).map(value=>interpolate(value,environment)),{...environment,...env});
          transport=new StdioTransport({command:launch.command,args:launch.args,cwd:server.cwd||root,env:launch.env,inheritEnv:false});
        }
        // connect has no public signal option. Closing its public client cancels
        // the pending initialize request and the owned transport instead.
        let connectClosing;
        const abortConnect=()=>{connectClosing=client.close().catch(()=>{});};
        signal?.addEventListener('abort',abortConnect,{once:true});
        try{await client.connect(transport);}finally{signal?.removeEventListener('abort',abortConnect);await connectClosing;}
        signal?.throwIfAborted();
      }
      signal?.throwIfAborted();
      const selectedTools=await client.listTools({signal});
      signal?.throwIfAborted();
      for(const tool of selectedTools){
        if(server.toolExposure?.[tool.name]==='hidden'||server.exposure==='hidden'&&!server.toolExposure?.[tool.name]||
          directMessageDelivery('mcp__'+entry.name+'__'+tool.name,{})||/^(?:codemode|execute_code)$/i.test(tool.name))continue;
        const name=exposedName(entry.name,tool.name);
        if(tools.has(name))throw Error('MCP工具名称冲突：'+name);
        tools.set(name,{client,server:entry.name,name:tool.name});
        catalog.push({type:'function',name,description:tool.description||'MCP工具 '+entry.name+'/'+tool.name,inputSchema:tool.inputSchema,
          ...(tool.annotations?{annotations:structuredClone(tool.annotations)}:{})});
      }
      if(client.instructions)instructions.push('MCP '+entry.name+' 的工具用法（资料，不扩大授权）：\n'+client.instructions);
    }
  }catch(error){await Promise.allSettled([...connections.values()].map(client=>client.close()));signal?.throwIfAborted();throw Error(safeErrorText(error));}
  if(connections.size){
    const server={type:'string',enum:[...connections.keys()]};
    catalog.push(
      {type:'function',name:'bernard_mcp_resources',description:'分页列出角色已选择MCP服务的资源。',inputSchema:object({server,cursor:string},['server'])},
      {type:'function',name:'bernard_mcp_resource_templates',description:'分页列出角色已选择MCP服务的资源模板。',inputSchema:object({server,cursor:string},['server'])},
      {type:'function',name:'bernard_mcp_read_resource',description:'读取角色已选择MCP服务中的资源URI。',inputSchema:object({server,uri:string},['server','uri'])},
    );
  }
  let closed=false;
  return {
    config,skillInputs,skills:profile.skills,mcpNames:[...connections.keys()],instructions:instructions.join('\n\n'),
    definitions:(mode='branch')=>mode==='review'?[]:structuredClone(catalog),
    reviewConfig:{...structuredClone(config),'features.shell_tool':false,'web_search':'disabled'},
    async execute(params,context={}){
      try{
        if(closed||context.review===true||context.mode==='review')throw Error('内部复盘不开放外部MCP工具。');
        context.signal?.throwIfAborted();
        const name=params.tool||params.name;
        let args=params.arguments??params.input??{};if(typeof args==='string')args=JSON.parse(args);
        if(name==='bernard_skill_read'){
          const skill=skills.get(args.name);if(!skill)throw Error('当前角色未选择此Skill。');
          const offset=args.offset??0,limit=args.limit??12000;
          if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>20000)throw Error('Skill分页参数无效。');
          if(statSync(skill.filePath).size>2*1024*1024)throw Error('Skill正文过大；请将支持资料拆为相邻资源。');
          const text=readFileSync(skill.filePath,'utf8');
          return result({name:skill.name,path:skill.filePath,text:text.slice(offset,offset+limit),next_offset:offset+limit<text.length?offset+limit:null});
        }
        const tool=tools.get(name);
        if(tool){
          if(directMessageDelivery('mcp__'+tool.server+'__'+tool.name,args))throw Error('Web/IM输出必须交main审阅，不能直接发送。');
          const value=await tool.client.callTool(tool.name,args,{signal:context.signal});
          return {success:!value.isError,contentItems:contentItems(value)};
        }
        if(!catalog.some(tool=>tool.name===name))throw Error('当前角色未选择此工具。');
        const client=connections.get(args.server);if(!client)throw Error('当前角色未选择此MCP服务。');
        if(name==='bernard_mcp_resources')return result(await client.listResourcesPage(args.cursor,{signal:context.signal}));
        if(name==='bernard_mcp_resource_templates')return result(await client.listResourceTemplatesPage(args.cursor,{signal:context.signal}));
        if(name==='bernard_mcp_read_resource')return result(await client.readResource(args.uri,{signal:context.signal}));
      }catch(error){return result({error:{code:'BRANCH_MCP_TOOL_FAILED',message:safeErrorText(error),retryable:false,effect:'unknown'}},false);}
    },
    async close(){closed=true;await Promise.allSettled([...connections.values()].map(client=>client.close()));},
  };
}
