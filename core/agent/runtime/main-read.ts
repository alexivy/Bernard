import {constants} from 'node:fs';
import {access,open,readFile,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {createReadToolDefinition,detectSupportedImageMimeTypeFromFile,type ExtensionAPI} from '@earendil-works/pi-coding-agent';

function within(root:string,path:string){
 const rel=relative(root,path);
 return rel===''||rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel);
}

/** Keep Pi's builtin read schema, offset/limit, image handling and output.
 * Private backing files have their own Broker-authorized read paths. */
export function installMainRead(pi:ExtensionAPI,state:string,memoryRoot:string){
 pi.on('session_start',async(_event,ctx)=>{
  const stateDir=await realpath(state);
  const sessionFile=typeof ctx.sessionManager.getSessionFile==='function'?ctx.sessionManager.getSessionFile():undefined;
  const sessionDir=await realpath(sessionFile?dirname(sessionFile):typeof ctx.sessionManager.getSessionDir==='function'?ctx.sessionManager.getSessionDir():ctx.cwd);
  const instance=await realpath(ctx.cwd);
  const profile=process.env.PI_CODING_AGENT_DIR;
  const databases=[join(stateDir,'tasks.sqlite'),join(stateDir,'main-context.sqlite'),resolve(memoryRoot,'memory.sqlite')];
  const credentials=[join(instance,'config','.env'),join(instance,'config','mcp.json'),join(instance,'config','pi-branch.json'),
   join(instance,'.bernard','config','effective.env'),process.env.BERNARD_ENV_FILE,process.env.BERNARD_MCP_FILE,
   ...['auth.json','mcp-auth.json','models.json'].map(name=>join(instance,'.bernard','pi',name)),
   ...(profile?['auth.json','mcp-auth.json','models.json'].map(name=>join(profile,name)):[])];
  const fileTargets=await Promise.all(credentials.filter((path):path is string=>!!path).map(path=>realpath(path).catch(()=>resolve(path))));
  const profilesDir=await realpath(join(instance,'config','profiles')).catch(()=>resolve(instance,'config','profiles'));
  const piProfilesDir=await realpath(join(instance,'.bernard','pi','profiles')).catch(()=>resolve(instance,'.bernard','pi','profiles'));
  const checked=async(path:string)=>{
   const actual=await realpath(path);
   if(within(join(stateDir,'webchat-input'),actual)||within(join(stateDir,'main'),actual)||within(sessionDir,actual)||
    within(profilesDir,actual)||within(piProfilesDir,actual)||
    databases.some(file=>actual===file||actual===file+'-wal'||actual===file+'-shm'||actual===file+'-journal')||fileTargets.includes(actual))
    throw Error('该文件由 Bernard 按会话与来源单独授权读取。');
   return actual;
  };
  const active=pi.getActiveTools();
  pi.registerTool(createReadToolDefinition(ctx.cwd,{operations:{
   access:async path=>access(await checked(path),constants.R_OK),
   detectImageMimeType:async path=>detectSupportedImageMimeTypeFromFile(await checked(path)),
   readFile:async path=>readFile(await checked(path)),
   createReadStream:async function*(path,{signal}){
    const file=await open(await checked(path),'r');
    try{
     const stats=await file.stat();
     const end=stats.isFile()&&stats.size>0?stats.size-1:undefined;
     yield* file.createReadStream({end,signal,autoClose:false});
    }finally{await file.close();}
   },
  }}));
  pi.setActiveTools(active);
 });
}
