import {readFileSync} from 'node:fs';
import {estimateTokens,type ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {CHILD_PREFIX,CHILD_LINE_MAX_BYTES,TURN_ID,TOOL_NAME,SECTION_NAME,canonicalJson,shortHash,telemetryEnabled} from '../runtime/main-telemetry-schema.ts';
import {checkpointDecision} from './main-telemetry-bus.ts';

/** Replay every system message's section patches in transcript order (matching Pi's getCurrentSystemMessage). */
function effectiveSections(messages:readonly any[]):Record<string,string>{
 const map=new Map<string,string>();
 for(const message of messages){
  if(message?.role!=='system'||!message.sections||typeof message.sections!=='object')continue;
  for(const [name,value] of Object.entries(message.sections)){
   if(value===null)map.delete(name);
   else if(typeof value==='string')map.set(name,value);
  }
 }
 return Object.fromEntries(map);
}

/** Pi-side collector. Emits one validated stderr line per run with hashes and numbers only. Never awaits, never alters any event result. */
export function createMainTelemetryChild(env:NodeJS.ProcessEnv=process.env,write:(line:string)=>unknown=line=>process.stderr.write(line)){
 return (pi:ExtensionAPI)=>{
  if(!telemetryEnabled(env)||!env.BERNARD_CONNECT_TURN_CONTEXT)return;
  let turnId:string|undefined,pending=false,lastCompaction:string|null|undefined,seen=false,model:string|undefined,level:string|undefined;
  pi.on('before_agent_start',(_event,ctx)=>{
   try{
    pending=false;turnId=undefined;
    const control=JSON.parse(readFileSync(env.BERNARD_CONNECT_TURN_CONTEXT!,'utf8'));
    if(typeof control?.turn_id==='string'&&TURN_ID.test(control.turn_id)&&control.execution?.id===control.turn_id){turnId=control.turn_id;pending=true;}
    void ctx;
   }catch{}
  });
  pi.on('context_with_system',(event,ctx)=>{
   if(!pending||!turnId)return;
   pending=false;
   try{
    const messages=event.messages as any[];
    const effective=effectiveSections(messages);
    const names=Object.keys(effective).filter(name=>SECTION_NAME.test(name)).slice(0,16);
    const sections=names.map(name=>[name,shortHash(effective[name])]);
    const preamble=effective.preamble;
    const active=new Set(pi.getActiveTools());
    const definitions=pi.getAllTools().filter(tool=>active.has(tool.name)).map(tool=>({name:tool.name,description:tool.description,parameters:tool.parameters}))
     .sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
    const composition={system:0,summary:0,dialog:0,tool:0,other:0},perTool=new Map<string,{t:number;c:number}>();
    for(const message of messages){
     let tokens=0;try{tokens=estimateTokens(message);}catch{}
     const role=message?.role;
     if(role==='system')composition.system+=tokens;
     else if(role==='compactionSummary'||role==='branchSummary')composition.summary+=tokens;
     else if(role==='user'||role==='assistant')composition.dialog+=tokens;
     else if(role==='toolResult'){
      composition.tool+=tokens;
      const name=typeof message.toolName==='string'&&TOOL_NAME.test(message.toolName)?message.toolName:'other';
      const item=perTool.get(name)||{t:0,c:0};item.t+=tokens;item.c++;perTool.set(name,item);
     }else composition.other+=tokens;
    }
    const top=[...perTool].sort((a,b)=>b[1].t-a[1].t).slice(0,5).map(([n,v])=>({n,t:v.t,c:v.c}));
    const branch=ctx.sessionManager.getBranch();
    const compaction=[...branch].reverse().find((entry:any)=>entry.type==='compaction')?.id??null;
    const first=!seen;
    const compacted=first?2:compaction!==lastCompaction?1:0;
    seen=true;lastCompaction=compaction;
    const usage=ctx.getContextUsage();
    const window=typeof usage?.contextWindow==='number'?usage.contextWindow:ctx.model?.contextWindow;
    const current=ctx.model?`${ctx.model.provider}/${ctx.model.id}`:undefined,thinking=pi.getThinkingLevel();
    void model;void level;model=current;level=thinking;
    const line=CHILD_PREFIX+JSON.stringify({v:1,turn_id:turnId,preamble_hash:typeof preamble==='string'?shortHash(preamble):null,tools_hash:shortHash(canonicalJson(definitions)),sections,
     thinking_level:/^[a-z]{2,16}$/.test(String(thinking))?thinking:null,first_after_restart:first?1:0,compaction_since_last_turn:compacted,checkpoint_after_prev:checkpointDecision(),
     est_context_tokens:typeof usage?.tokens==='number'&&usage.tokens>=0?Math.floor(usage.tokens):null,context_window:typeof window==='number'&&window>0?Math.floor(window):null,composition,top_tools:top});
    if(Buffer.byteLength(line)<=CHILD_LINE_MAX_BYTES)write(line+'\n');
   }catch{}
  });
 };
}
