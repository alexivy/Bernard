import {spawn,type ChildProcess} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import type {Socket} from 'node:net';
import {createBashToolDefinition,createPowerShellToolDefinition,getShellConfig,getPowerShellConfig,type BashOperations,type ExtensionAPI} from '@earendil-works/pi-coding-agent';

/** Public Pi tool operations only. Tool output travels to SDK, never broker. */
export function ownedShell(config:ReturnType<typeof getShellConfig>):BashOperations&{close:()=>Promise<void>}{
 let child:ChildProcess|undefined,control:Socket|undefined,serial=0,dead=false,exited:Promise<void>|undefined;
 const pending=new Map<number,{onData:(data:Buffer)=>void;resolve:(result:{exitCode:number})=>void;reject:(error:Error)=>void}>();
 const send=(frame:any)=>{const raw=JSON.stringify(frame);if(!control||Buffer.byteLength(raw)>256*1024||control.writableLength>512*1024)throw Error('pi_shell_control_budget');control.write(raw+'\n');};
 function start(env?:NodeJS.ProcessEnv){
  if(dead)throw Error('pi_shell_supervisor_exited');if(child)return;
  child=spawn(process.execPath,['--max-old-space-size=32',fileURLToPath(new URL('./pi-shell-supervisor.mjs',import.meta.url))],{
   env:env||process.env,detached:process.platform!=='win32',stdio:['ignore','ignore','ignore','pipe']});
  control=child.stdio[3] as Socket;let chunks:Buffer[]=[],bytes=0;
  const fail=()=>{dead=true;for(const p of pending.values())p.reject(Error('pi_shell_supervisor_exited'));pending.clear();control?.destroy();};
  control.on('error',fail);child.once('error',fail);
  control.on('data',(chunk:Buffer)=>{try{let from=0,end:number;while(from<chunk.length){end=chunk.indexOf(10,from);const stop=end<0?chunk.length:end;const part=chunk.subarray(from,stop);bytes+=part.length;if(bytes>256*1024)throw Error();chunks.push(part);if(end<0)break;
   const data=JSON.parse(Buffer.concat(chunks,bytes).toString());chunks=[];bytes=0;const p=pending.get(data.id);
   if(p){if(data.type==='data'){if(typeof data.data!=='string'||data.data.length>128*1024)throw Error();p.onData(Buffer.from(data.data,'base64'));}
    else if(data.type==='result'){pending.delete(data.id);if(data.error)p.reject(Error(String(data.error).slice(0,100)));else if(Number.isInteger(data.exitCode))p.resolve({exitCode:data.exitCode});else throw Error();}else throw Error();}
   from=end+1;
  }}catch{fail();}});
  exited=new Promise(resolve=>child!.once('close',()=>{fail();resolve();}));
 }
 return {
  async exec(command,cwd,{onData,signal,timeout,env}){
   if(signal?.aborted)throw Error('aborted');start(env);const id=++serial;
   const stop=()=>{try{send({op:'abort',id});}catch{control?.destroy();}};
   try{return await new Promise<{exitCode:number}>((resolve,reject)=>{
    pending.set(id,{onData,resolve,reject});signal?.addEventListener('abort',stop,{once:true});
    try{send({op:'exec',id,command,cwd,config,timeout,env});if(signal?.aborted)stop();}catch(error){pending.delete(id);reject(error);}
   });}finally{signal?.removeEventListener('abort',stop);}
  },
  async close(){control?.destroy();if(exited)await exited;dead=true;},
 };
}
export default function installOwnedShell(pi:ExtensionAPI){
 const owners:ReturnType<typeof ownedShell>[]=[];
 pi.on('session_start',(_event,ctx)=>{
  const settings=pi.getSettings(),active=pi.getActiveTools(),bash=ownedShell(getShellConfig(settings.shellPath));owners.push(bash);
  pi.registerTool(createBashToolDefinition(ctx.cwd,{commandPrefix:settings.shellCommandPrefix,operations:bash}));
  if(process.platform==='win32'){const powershell=ownedShell(getPowerShellConfig());owners.push(powershell);pi.registerTool(createPowerShellToolDefinition(ctx.cwd,{operations:powershell}));}
  pi.setActiveTools(active);
 });
 pi.on('session_shutdown',async()=>{await Promise.allSettled(owners.map(owner=>owner.close()));});
}
