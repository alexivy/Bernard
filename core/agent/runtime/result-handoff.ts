import {randomUUID,timingSafeEqual} from 'node:crypto';
import type {TaskStore,Job} from '../src/store.ts';
import type {Origin} from './broker-client.ts';
import type {ExecutionContexts} from './execution-context.ts';
import {eventKey} from './team-messages.ts';

export type ResultHandoffProof={task_id:string;revision:number;run_id:string;token:string};
type Waiting={job:Job;runId:string;origin:Origin;token:string;signal:AbortSignal;promise:Promise<boolean>;resolve:(accepted:boolean)=>void;cancel:()=>void};

export class ResultHandoffs {
 private waiting=new Map<string,Waiting>();
 private store:TaskStore;
 private contexts:ExecutionContexts;
 constructor(store:TaskStore,contexts:ExecutionContexts){this.store=store;this.contexts=contexts;}
 private key(job:Pick<Job,'id'|'revision'>,runId:string){return eventKey(job.id,job.revision,runId);}
 private current(entry:Waiting){
  const current=this.store.get(entry.job.id);
  return !entry.signal.aborted&&current?.revision===entry.job.revision&&current.status==='completed'&&
   current.session_file===entry.job.session_file&&current.result_path===entry.job.result_path;
 }
 private sameConsumer(expected:Origin,actual:Origin|undefined){
  return actual?.role==='a2a'&&expected.role==='a2a'&&!!expected.session_id&&
   expected.project===actual.project&&expected.channel===actual.channel&&expected.session_id===actual.session_id;
 }
 private accepted(entry:Waiting):boolean|undefined{
  if(!this.current(entry))return false;
  if(entry.origin.role==='a2a')return entry.origin.session_id?undefined:false;
  if(entry.origin.channel.startsWith('a2a:'))return false;
  const message=this.store.db.prepare("SELECT * FROM team_messages WHERE source_event_key=? AND sender_kind='branch' AND source_task_id=? AND source_revision=?")
   .get(eventKey('branch-event',entry.job.id,entry.job.revision,'complete',0),entry.job.id,entry.job.revision);
  if(!message)return;
  const plan=this.store.db.prepare("SELECT plan_id,decision FROM team_route_plans WHERE message_id=? AND status='accepted'").get(message.message_id);
  if(plan){
   const decision=JSON.parse(String(plan.decision));
   if(typeof decision.ihub_receipt==='string'&&this.hasTable('ihub_mailbox')){
    const mail=this.store.db.prepare('SELECT envelope FROM ihub_mailbox WHERE id=?').get(decision.ihub_receipt);
    const envelope=mail&&JSON.parse(String(mail.envelope));
    if(envelope?.source_message_id===message.message_id&&envelope.source_task_id===entry.job.id&&envelope.source_revision===entry.job.revision)return true;
   }
   if(this.hasTable('main_turns')){
    const turns=this.store.db.prepare("SELECT m.payload FROM team_deliveries d JOIN main_turns m ON m.id=d.receiver_key WHERE d.message_id=? AND d.plan_id=? AND d.target_kind='main' AND m.kind='review'")
     .all(message.message_id,plan.plan_id);
    for(const turn of turns){
     const payload=JSON.parse(String(turn.payload)),notice=payload.notice;
     if(payload.fingerprint===message.payload_digest&&notice?.notification_id===message.message_id&&notice.task_id===entry.job.id&&notice.task_revision===entry.job.revision)return true;
    }
   }
   if(!decision.ihub_receipt&&!decision.deliveries?.some((delivery:{target_kind?:string})=>delivery.target_kind==='main'))return false;
  }
  if(['no_delivery','route_failed'].includes(String(message.route_status)))return false;
 }
 private hasTable(name:string){return !!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);}
 private finish(key:string,entry:Waiting,accepted:boolean){
  if(this.waiting.get(key)!==entry)return;
  this.waiting.delete(key);entry.signal.removeEventListener('abort',entry.cancel);entry.resolve(accepted);
 }
 async wait(job:Job,runId:string,signal:AbortSignal):Promise<boolean>{
  if(signal.aborted)return false;
  const key=this.key(job,runId),old=this.waiting.get(key);if(old)return old.promise;
  const context=this.contexts.forTask(job.id,job.revision).at(-1);
  const source=context?undefined:this.store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
  const origin:Origin|undefined=context?{...context.origin,session_id:context.session_id,turn_id:context.turn_id}:source?JSON.parse(String(source.origin)):undefined;
  if(!origin)return false;
  let resolve!:(accepted:boolean)=>void;
  const promise=new Promise<boolean>(done=>{resolve=done;});
  const entry:Waiting={job,runId,origin,token:randomUUID(),signal,promise,resolve,cancel:()=>this.finish(key,entry,false)};
  this.waiting.set(key,entry);signal.addEventListener('abort',entry.cancel,{once:true});
  this.refresh();return promise;
 }
 refresh(){
  for(const [key,entry]of this.waiting){
   try{const accepted=this.accepted(entry);if(accepted!==undefined)this.finish(key,entry,accepted);}
   catch{this.finish(key,entry,false);}
  }
 }
 offer(jobs:readonly Job[],origin:Origin|undefined):ResultHandoffProof[]{
  const proofs:ResultHandoffProof[]=[];
  for(const entry of this.waiting.values()){
   if(!this.sameConsumer(entry.origin,origin)||!this.current(entry))continue;
   if(!jobs.some(job=>job.id===entry.job.id&&job.revision===entry.job.revision&&job.session_file===entry.job.session_file&&job.result_path===entry.job.result_path))continue;
   proofs.push({task_id:entry.job.id,revision:entry.job.revision,run_id:entry.runId,token:entry.token});
  }
  return proofs;
 }
 acknowledge(proofs:unknown,origin:Origin|undefined){
  if(!Array.isArray(proofs)||proofs.length>50)throw Error('result_handoff_invalid');
  const accepted:Waiting[]=[];
  for(const proof of proofs){
   if(!proof||typeof proof.task_id!=='string'||!Number.isSafeInteger(proof.revision)||typeof proof.run_id!=='string'||typeof proof.token!=='string')throw Error('result_handoff_invalid');
   const entry=this.waiting.get(this.key({id:proof.task_id,revision:proof.revision},proof.run_id));if(!entry)continue;
   if(!this.sameConsumer(entry.origin,origin)||Buffer.byteLength(proof.token)!==Buffer.byteLength(entry.token)||!timingSafeEqual(Buffer.from(proof.token),Buffer.from(entry.token)))throw Error('result_handoff_invalid');
   if(this.current(entry))accepted.push(entry);
  }
  for(const entry of accepted)this.finish(this.key(entry.job,entry.runId),entry,true);
  return {accepted:accepted.length};
 }
}
