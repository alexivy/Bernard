import {createHash} from 'node:crypto';

const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
const fingerprint=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const invalid=()=>{throw Error('native_thread_binding_invalid');};
export const nativeMessageContext=context=>context===undefined?undefined:{
  ...(Array.isArray(context?.related)?{related:context.related.filter(value=>typeof value==='string')}:{}),
  origin:Object.fromEntries(['role','project','channel','notification_policy'].filter(key=>typeof context?.origin?.[key]==='string').map(key=>[key,context.origin[key]])),
};

/** Trust native thread metadata and notifications, never model tool arguments. */
export class NativeThreadBindings{
  constructor({readThread,onChild=()=>undefined,onChange=()=>{}}={}){
    this.readThread=readThread;this.onChild=onChild;this.onChange=onChange;this.threads=new Map();this.pending=new Map();this.calls=new Map();this.turns=new Map();this.knownIds=new Set();
  }
  register(threadId,mode,context,parentId){this.threads.set(threadId,{threadId,mode,context:nativeMessageContext(context),...parentId?{parentId}:{}});this.knownIds.add(threadId);this.onChange();}
  async resolve(threadId){await this.pending.get(threadId);return this.threads.get(threadId);}
  bindChild(threadId,parentId,savedContext){
    if(this.threads.has(threadId)||this.pending.has(threadId))return;
    const parent=this.threads.get(parentId);if(parent?.mode!=='branch'&&!this.pending.has(parentId))return;
    // Capture the originating input before a later parent steer can replace it.
    this.knownIds.add(threadId);this.onChange();
    const context=Promise.resolve(savedContext??this.onChild(parentId,threadId));void context.catch(()=>{});
    const pending=(async()=>{
      if((await this.resolve(parentId))?.mode!=='branch')invalid();
      const child=await this.readThread(threadId),source=child?.source?.subAgent?.thread_spawn;
      if(child?.id!==threadId||child.parentThreadId!==parentId||source?.parent_thread_id!==parentId)invalid();
      this.register(threadId,'branch',await context,parentId);
    })();
    this.pending.set(threadId,pending);void pending.catch(()=>{this.knownIds.delete(threadId);this.onChange();});
  }
  observe(event){
    const p=event.params||{},item=p.item||{};
    if(event.method==='item/completed'&&item.type==='collabAgentToolCall'&&item.tool==='spawnAgent'&&item.status==='completed'&&
      item.senderThreadId===p.threadId&&(this.threads.get(p.threadId)?.mode==='branch'||this.pending.has(p.threadId)))
      for(const child of item.receiverThreadIds||[])this.bindChild(child,p.threadId);
    if(event.method==='thread/started'){
      const thread=p.thread,parent=thread?.source?.subAgent?.thread_spawn?.parent_thread_id;
      if(parent)this.bindChild(thread.id,parent);
    }
    if(event.method==='turn/started')this.turns.set(p.threadId,p.turn.id);
    if(event.method==='turn/completed')this.turns.delete(p.threadId);
    if(item.type==='mcpToolCall'){
      const key=p.threadId+':'+item.id;
      if(event.method==='item/started')this.calls.set(key,{threadId:p.threadId,turnId:p.turnId,callId:item.id,server:item.server,tool:item.tool,arguments:fingerprint(item.arguments)});
      if(event.method==='item/completed')this.calls.delete(key);
    }
  }
  async mcpContext(params){
    const meta=params.nativeMeta,turn=meta?.['x-codex-turn-metadata'];
    if(typeof meta?.threadId!=='string'||typeof meta.callId!=='string'||typeof turn?.turn_id!=='string'||turn.thread_id!==meta.threadId)invalid();
    const binding=await this.resolve(meta.threadId),call=this.calls.get(meta.threadId+':'+meta.callId);
    if(!binding||!call||call.server!=='bernard_branch'||call.turnId!==turn.turn_id||call.tool!==params.tool||call.arguments!==fingerprint(params.arguments))invalid();
    return {...binding,turnId:call.turnId,callId:call.callId};
  }
  childTurns(root){return [...this.turns].filter(([thread])=>thread!==root&&this.threads.get(thread)?.mode==='branch');}
  snapshot(root){return {root,children:[...this.threads.values()].filter(value=>value.parentId)};}
  async restore(root,snapshot){
    if(snapshot?.root!==root||!Array.isArray(snapshot.children))return;
    let remaining=[...snapshot.children];
    while(remaining.length){
      const next=[];let advanced=false;
      for(const child of remaining){
        if(!child||typeof child.threadId!=='string'||typeof child.parentId!=='string')continue;
        if(this.threads.get(child.parentId)?.mode!=='branch'){next.push(child);continue;}
        this.bindChild(child.threadId,child.parentId,child.context??{origin:{}});await this.pending.get(child.threadId);advanced=true;
      }
      if(!advanced)break;remaining=next;
    }
  }
}
