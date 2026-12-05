import {createHash,randomUUID} from 'node:crypto';
import type {Socket} from 'node:net';
import {isAbsolute} from 'node:path';
import {ARTIFACT_ID,readingReference} from './artifact-reader.mjs';
import {acpLine,readAcpLines,ACP_WIRE_LIMIT} from './acp-wire.mjs';

// Stable Agent Client Protocol schema: v0.10.8, protocolVersion=1, not draft v2.
// https://github.com/agentclientprotocol/agent-client-protocol/blob/59fdb36c3520fe40109e628c48eede5a2a6204df/schema/schema.json
// Restricted profile: v1 session-setup normally requires client-provided stdio MCP. This
// host deliberately refuses client commands, environment changes and foreign workspaces.
// The private socket preface authenticates transport, not an ACP initialize/auth method.
type Frame=Record<string,any>;
type Id=string|number|null;
type Reference={artifactId:string;revision:number};
export type AcpParentText={messageId:string;text:string};
export type AcpHost={
  cwd:string;boundSubject:string;subject:()=>string|undefined;
  submit:(input:{requestId:string;text:string;readingContext?:Reference})=>Promise<Frame>;
  cancel:(requestId:string)=>Promise<Frame>;
  // Must authorize BOTH the original input and any steered root before reading its approval.
  outcome:(requestId:string)=>{status:'pending'|'completed'|'cancelled'|'failed';text?:string};
  parentText?:(id:string,after:number)=>(AcpParentText&{seq:number})[];
  subscribeParentText?:(send:(id:string,review:boolean,item:AcpParentText)=>void)=>()=>void;
  subscribeActivity?:(send:(event:Frame)=>void)=>()=>void;
  // Live, post-commit review decisions for this exact subject; never global rows/history.
  subscribeApproved?:(send:(entry:{text:string})=>void)=>()=>void;
};
type Turn={requestId:string;id:Id;cursor:number;admitted:boolean;cancelRequested:boolean;cancelSent:boolean};
const object=(v:unknown):v is Frame=>!!v&&typeof v==='object'&&!Array.isArray(v);
const states=new Set(['queued','processing','preparing','model_wait','model_working','tool','retrying','compacting','writing_reply','settled','cancelling','approved','suppressed','failed','cancelled','background_processing']);
const invalid=()=>new Error('Invalid params');
function promptText(blocks:unknown){
  if(!Array.isArray(blocks)||!blocks.length||blocks.length>128)throw invalid();
  const text=blocks.map(block=>{
    if(block?.type==='text'&&typeof block.text==='string')return block.text;
    if(block?.type==='resource_link'&&typeof block.name==='string'&&typeof block.uri==='string'&&block.uri.length<=4096&&URL.canParse(block.uri)){
      // Baseline resource links are references, not authority to read the client's filesystem or fetch URLs.
      return '[resource_link] '+JSON.stringify({name:block.name,uri:block.uri});
    }
    throw invalid();
  }).join('\n');
  if(!text.trim()||text.length>20000||text.includes('\0'))throw invalid();
  return text;
}
// Standard ACP does not define durable request identities. Scope retries of a plain RPC id
// to this connection/session; our Webchat extension supplies the existing UUID across reconnects.
function scopedId(sessionId:string,id:Id){
  const b=createHash('sha256').update(JSON.stringify([sessionId,id])).digest();b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
  const s=b.toString('hex');return `${s.slice(0,8)}-${s.slice(8,12)}-${s.slice(12,16)}-${s.slice(16,20)}-${s.slice(20,32)}`;
}

/** Install only after existing ingress token/project/exact catalog route authentication. */
export function attachAcpAgent(socket:Socket,host:AcpHost){
  let initialized=false,sessionId='',receipts=false,activity=false,background=false,sourceActivity=false,turn:Turn|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined,unsubscribe=()=>{},unpublish=()=>{},unparent=()=>{},stopReading=()=>{};
  const current=()=>{try{return !socket.destroyed&&typeof host.boundSubject==='string'&&/^[0-9a-f]{64}$/.test(host.boundSubject)&&host.subject()===host.boundSubject;}catch{return false;}};
  function authorized(){if(current())return true;socket.destroy();return false;}
  function send(frame:Frame){if(!authorized())return;if(socket.writableLength>ACP_WIRE_LIMIT){socket.destroy();return;}socket.write(acpLine(frame));}
  const result=(id:Id,value:Frame)=>send({jsonrpc:'2.0',id,result:value});
  const error=(id:Id,code:number,message:string)=>send({jsonrpc:'2.0',id,error:{code,message}});
  const notify=(method:string,params:Frame)=>send({jsonrpc:'2.0',method,params});
  const body=(text:string,messageId?:string)=>notify('session/update',{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text},...(messageId?{_meta:{'bernard/parentText':true,'bernard/messageId':messageId}}:{})}});
  function activityFrame(frame:Frame){
    if(!activity||!sessionId||!authorized())return;
    if(!['stream.snapshot','run.state','reply.commit','reply.invalidate','catalog.changed'].includes(frame?.event)||typeof frame.runtime_epoch!=='string'||!ARTIFACT_ID.test(frame.runtime_epoch)||!Number.isSafeInteger(frame.seq)||frame.seq<0)return;
    const common={sessionId,epoch:frame.runtime_epoch,seq:frame.seq,event:frame.event};
    if(frame.event==='catalog.changed'){if(sourceActivity)notify('_bernard/activity',common);return;}
    const run=frame.event==='stream.snapshot'?frame.current:frame;
    if(run===null&&background){notify('_bernard/activity',{...common,state:'idle'});return;}
    // A source-wide observer is an explicit opt-in. Its host subscription MUST be bound to boundSubject.
    if(!object(run)||run.activity_visible!==true||!states.has(run.state)||typeof run.request_id!=='string'||!ARTIFACT_ID.test(run.request_id)||run.execution_id!==run.request_id||
       !Number.isSafeInteger(run.input_version)||run.input_version<1||typeof run.created_at!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(run.created_at))return;
    if(run.state==='background_processing'?!background:!sourceActivity&&run.request_id!==turn?.requestId)return;
    notify('_bernard/activity',{...common,state:run.state,ref:run.request_id,version:run.input_version,at:run.created_at});
  }
  function poll(t:Turn){
    if(turn!==t||!authorized())return;
    clearTimeout(timer);
    try{
      const entries=host.parentText?.(t.requestId,t.cursor)??[];
      for(const entry of entries){body(entry.text,entry.messageId);t.cursor=entry.seq;}
      if(entries.length===8){timer=setTimeout(()=>poll(t),0);timer.unref();return;}
      const out=host.outcome(t.requestId);
      if(out.status==='pending'){timer=setTimeout(()=>poll(t),500);timer.unref();return;}
      turn=undefined;
      if(out.status==='cancelled')return result(t.id,{stopReason:'cancelled'});
      if(out.status!=='completed'||out.text!==undefined&&(typeof out.text!=='string'||out.text.length>128000))throw Error();
      if(out.text)body(out.text);
      result(t.id,{stopReason:'end_turn'});
    }catch{turn=undefined;error(t.id,-32603,'Prompt outcome unavailable');}
  }
  async function cancel(t:Turn){
    if(!authorized()||turn!==t||!t.admitted||t.cancelSent)return;
    t.cancelSent=true;
    try{await host.cancel(t.requestId);}catch{/* A stale or ambiguous cancel is not a cancelled outcome. */}
  }
  async function prompt(id:Id,p:Frame){
    if(turn){error(id,-32000,'Session busy');return;}
    const meta=p._meta??{};if(!object(meta))throw invalid();
    const requestId=meta['bernard/requestId']===undefined?scopedId(sessionId,id):meta['bernard/requestId'];
    if(typeof requestId!=='string'||!ARTIFACT_ID.test(requestId))throw invalid();
    const text=promptText(p.prompt),readingContext=readingReference(meta['bernard/readingContext']);
    const t:Turn={id,requestId,cursor:0,admitted:false,cancelRequested:false,cancelSent:false};turn=t;
    try{
      const ack=await host.submit({requestId,text,readingContext});
      if(!authorized()||turn!==t)return;
      if(ack?.request_id!==requestId)throw Error();
      t.admitted=true;
      if(receipts)notify('_bernard/admitted',{sessionId,requestId});
      if(t.cancelRequested)void cancel(t);
      poll(t);
    }catch(e){
      turn=undefined;
      const cause=e instanceof Error?e.message:'';
      if(['main_request_payload_changed','main_request_id_unavailable'].includes(cause))error(id,-32009,'Request identity conflict');
      else if(['artifact_invalid_reading_context','artifact_invalid_reference','artifact_not_found','artifact_reading_route_denied'].includes(cause))error(id,-32602,'Invalid reading context');
      else error(id,-32603,'Prompt admission unconfirmed');
    }
  }
  async function handle(line:string){
    if(!authorized())return;
    let f;try{f=JSON.parse(line);}catch{error(null,-32700,'Parse error');return;}
    if(!object(f)||f.jsonrpc!=='2.0'||typeof f.method!=='string'){error(null,-32600,'Invalid Request');return;}
    const p=f.params,id=f.id,hasId=Object.hasOwn(f,'id');
    if(!hasId){if(f.method==='session/cancel'&&sessionId&&p?.sessionId===sessionId&&turn){turn.cancelRequested=true;void cancel(turn);}return;}
    if(id!==null&&!(typeof id==='string'&&id.length<=256)&&!Number.isSafeInteger(id)){error(null,-32600,'Invalid Request');return;}
    if(!object(p)){error(id,-32602,'Invalid params');return;}
    try{
      if(f.method==='initialize'){
        if(initialized||!Number.isSafeInteger(p.protocolVersion)||p.protocolVersion<1)throw invalid();
        initialized=true;
        const meta=p.clientCapabilities?._meta;
        receipts=meta?.['bernard/admitted']===true;activity=meta?.['bernard/activity']===true&&!!host.subscribeActivity;
        result(id,{protocolVersion:1,agentCapabilities:{loadSession:false,promptCapabilities:{image:false,audio:false,embeddedContext:false},mcpCapabilities:{http:false,sse:false},_meta:{'bernard/mcpPolicy':'instance-only','bernard/cwdPolicy':'instance-root','bernard/admitted':true,'bernard/activity':!!host.subscribeActivity,'bernard/review':!!host.subscribeApproved}},authMethods:[]});return;
      }
      if(!initialized){error(id,-32000,'Initialize first');return;}
      if(f.method==='session/new'){
        if(sessionId||!isAbsolute(host.cwd)||p.cwd!==host.cwd||!Array.isArray(p.mcpServers))throw invalid();
        if(p.mcpServers.length){error(id,-32003,'Client-provided MCP servers are disabled by host policy');return;}
        sessionId=randomUUID();background=p._meta?.['bernard/background']===true;
        sourceActivity=activity&&p._meta?.['bernard/sourceActivity']===true;
        result(id,{sessionId});
        if(activity&&host.subscribeActivity)unsubscribe=host.subscribeActivity(activityFrame);
        if(host.subscribeParentText)unparent=host.subscribeParentText((id,review,item)=>{
          if(!authorized())return;
          if(review&&background)body(item.text,item.messageId);
          else if(!review&&turn?.admitted&&turn.requestId===id)poll(turn);
        });
        if(background&&host.subscribeApproved)unpublish=host.subscribeApproved(entry=>{if(authorized()&&typeof entry?.text==='string'&&entry.text&&entry.text.length<=128000)body(entry.text);});
        return;
      }
      if(f.method==='session/prompt'){
        if(!sessionId||p.sessionId!==sessionId)throw invalid();
        await prompt(id,p);return;
      }
      error(id,-32601,'Method not found');
    }catch{error(id,-32602,'Invalid params');}
  }
  if(!authorized())return;
  socket.setTimeout(0);
  socket.once('close',()=>{turn=undefined;clearTimeout(timer);stopReading();unsubscribe();unpublish();unparent();});
  socket.on('error',()=>socket.destroy());
  stopReading=readAcpLines(socket,line=>{void handle(line);},()=>socket.destroy());
  send({kind:'ready',version:1,protocol:'acp.v1'});
}
