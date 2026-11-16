import {createHash} from 'node:crypto';

type Route={channel:string;origin:string};
export type HistoryGrant={subject:string;project:string;channels:string[];version:string};
export type HistoryPolicy={version:1;same_source:boolean;bindings:{subject:string;channels:string[]}[];routes:Route[]};
/** Explicit host policy only. An absent policy disables history, even for configured routes. */
export function historyPolicy(input:any,routes:Route[]):HistoryPolicy|undefined{
 if(input===undefined)return;
 const exact=(s:any)=>typeof s==='string'&&s.length>0&&s.length<=200&&!/[\x00-\x20\x7f*]/.test(s)&&! /^(internal|a2a):/.test(s);
 if(!input||input.version!==1||typeof input.same_source!=='boolean'||!Array.isArray(input.bindings)||input.bindings.length>16||
  Object.keys(input).some(k=>!['version','same_source','bindings'].includes(k)))throw Error('history_policy_invalid');
 const allowed=routes.filter(r=>exact(r.channel)&&exact(r.origin)).map(r=>({channel:r.channel,origin:r.origin}));
 const used=new Set<string>(),subjects=new Set<string>();
 const bindings:HistoryPolicy['bindings']=input.bindings.map((b:any)=>{
  if(!b||!exact(b.subject)||Object.keys(b).some(k=>!['subject','channels'].includes(k))||!Array.isArray(b.channels)||!b.channels.length||b.channels.length>16)throw Error('history_policy_invalid');
  if(subjects.has(b.subject))throw Error('history_policy_ambiguous');subjects.add(b.subject);
  const channels=[...new Set<string>(b.channels)].sort();
  for(const channel of channels){if(!exact(channel)||!allowed.some(r=>r.channel===channel)||used.has(channel))throw Error('history_policy_invalid');used.add(channel);}
  return {subject:b.subject as string,channels};
 });
 // A shared origin is already a trusted alias; it must not straddle different subjects.
 for(const route of allowed){const subjects=new Set(bindings.filter(b=>b.channels.some(c=>allowed.some(r=>r.channel===c&&r.origin===route.origin))).map(b=>b.subject));if(subjects.size>1)throw Error('history_policy_ambiguous');}
 return {version:1,same_source:input.same_source,bindings,routes:allowed};
}
export function historyGrant(policy:HistoryPolicy|undefined,channel:string,project:string):HistoryGrant|undefined{
 if(!policy||!project)return;
 const current=policy.routes.filter(r=>r.origin===channel);if(!current.length)return;
 const bound=policy.bindings.find(b=>b.channels.some(c=>current.some(r=>r.channel===c)));
 const channels=bound?bound.channels:policy.same_source?current.map(r=>r.channel).sort():[];
 if(!channels.length)return;
 const subject=bound?bound.subject:'source:'+channel;
 return {subject,project,channels:[...new Set(channels)],version:createHash('sha256').update(JSON.stringify(policy)).digest('hex')};
}
