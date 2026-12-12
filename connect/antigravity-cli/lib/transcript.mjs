import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';

export const UUID_RE=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DEFAULT_MAX_BYTES=16*1024*1024;

export function assertUuid(value){
  if(typeof value!=='string'||!UUID_RE.test(value))throw Error('agy_session_ref_invalid');
  return value;
}

export const injectedUserMessage=item=>item?.is_meta===true||item?.isMeta===true||item?.isQueuedCommand===true||
  item?.isCompactSummary===true||item?.isSynthetic===true||
  (typeof item?.source==='string'&&item.source!=='USER_EXPLICIT'&&item.source!=='user')||
  ['task-notification','auto-continuation','observer','observer-activity','system'].includes(item?.origin?.kind);

function textOf(item){
  const raw=item?.text??item?.content??item?.message?.content;
  if(typeof raw==='string')return raw;
  if(Array.isArray(raw))return raw.filter(part=>part&&typeof part==='object'&&part.type==='text'&&typeof part.text==='string').map(part=>part.text).join('\n');
  return '';
}

function isUserRecord(item){
  const role=item?.role??item?.type??item?.kind??item?.message?.role;
  return role==='user'||role==='USER_INPUT';
}

function explicitEntryId(item){
  for(const key of ['uuid','id','entry_id','step_id']){
    if(typeof item?.[key]==='string'&&item[key].trim())return item[key].trim();
  }
  return undefined;
}

function entryIdOf(item,index,seen){
  const explicit=explicitEntryId(item);
  if(explicit){
    if(seen.has(explicit))throw Error('agy_session_evidence_invalid');
    return explicit;
  }
  if(Number.isInteger(item?.step_index)&&item.step_index>=0){
    const stepId=`step:${item.step_index}`;
    return seen.has(stepId)?`${stepId}:line:${index+1}`:stepId;
  }
  return `line:${index+1}`;
}

export function transcriptPaths(home,sessionId){
  assertUuid(sessionId);
  const base=resolve(home);
  const logsDir=join(base,'.gemini','antigravity-cli','brain',sessionId,'.system_generated','logs');
  return [join(logsDir,'transcript_full.jsonl'),join(logsDir,'transcript.jsonl')];
}

export function readTranscriptRecords(home,sessionId,{maxBytes=DEFAULT_MAX_BYTES}={}){
  if(!home)return [];
  const base=resolve(home),geminiDir=join(base,'.gemini');
  if(!existsSync(geminiDir))return [];
  const geminiRoot=realpathSync(geminiDir);
  const candidates=transcriptPaths(base,sessionId);
  const file=candidates.find(candidate=>existsSync(candidate));
  if(!file)return [];
  const info=lstatSync(file);
  if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1||info.size>maxBytes)throw Error('agy_session_evidence_invalid');
  const resolved=realpathSync(file);
  if(!resolved.startsWith(geminiRoot+'/'))throw Error('agy_session_evidence_invalid');
  const raw=readFileSync(file,'utf8');
  const records=[];
  for(const line of raw.split(/\r?\n/)){
    const trimmed=line.trim();
    if(!trimmed)continue;
    let parsed;
    try{parsed=JSON.parse(trimmed);}catch{throw Error('agy_session_evidence_invalid');}
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('agy_session_evidence_invalid');
    const itemSession=parsed.session_id??parsed.conversation_id;
    if(itemSession!==undefined&&itemSession!==sessionId)throw Error('agy_session_evidence_invalid');
    records.push(parsed);
  }
  return records;
}

/** Read-only transcript receipt verification. Matches Bernard-sent input markers
 * (`[bernard-input:<uuid>]`) and detects foreign native user inputs. */
export function lookupReceipts({home,sessionId,targets=[],inputs=[],recorded:wanted=[],auditUsers=false,records:provided}){
  assertUuid(sessionId);
  const records=provided??readTranscriptRecords(home,sessionId);
  const found=[],seen=new Set(),own=new Set(inputs),asked=new Set(wanted),recorded=[],users=[];
  let latestUser,latestInput;
  for(let index=0;index<records.length;index++){
    const item=records[index];
    const itemSession=item?.session_id??item?.conversation_id;
    if(itemSession!==undefined&&itemSession!==sessionId)throw Error('agy_session_evidence_invalid');
    const id=entryIdOf(item,index,seen);
    seen.add(id);
    const body=textOf(item);
    if(isUserRecord(item)){
      for(const marker of asked){
        if(marker===id||body.includes(`[bernard-input:${marker}]`))recorded.push(marker);
      }
    }
    if(!isUserRecord(item)||item.parent_tool_use_id||injectedUserMessage(item))continue;
    if(!body)continue;
    const matchedOwn=own.has(id)?id:[...own].find(marker=>body.includes(`[bernard-input:${marker}]`));
    const canonicalId=matchedOwn||id;
    if(auditUsers)users.push(canonicalId);
    latestUser=canonicalId;
    if(matchedOwn)latestInput=matchedOwn;
    for(const target of targets){
      if(typeof target.text!=='string'||!target.text.length)continue;
      const uuidMatch=!target.uuid||target.uuid===canonicalId||body.includes(`[bernard-input:${target.uuid}]`);
      if(uuidMatch&&body.includes(target.text))found.push({id:target.id,entry_id:canonicalId});
    }
  }
  return {found,latestUser,latestInput,recorded:[...new Set(recorded)],...(auditUsers?{users}:{})};
}

/** Bounded read-only excerpt of a business transcript for isolated review sessions. */
export function readTranscriptExcerpt(home,sessionId,{offset=0,limit=40,maxChars=16000}={}){
  const records=readTranscriptRecords(home,sessionId);
  const start=Math.max(0,Number.isInteger(offset)?offset:0);
  const count=Math.min(100,Math.max(1,Number.isInteger(limit)?limit:40));
  const slice=records.slice(start,start+count);
  const items=[];
  let chars=0;
  for(let i=0;i<slice.length;i++){
    const item=slice[i];
    const summary={
      index:start+i,
      type:String(item.type||item.role||'unknown'),
      source:typeof item.source==='string'?item.source:undefined,
      status:typeof item.status==='string'?item.status:undefined,
      text:textOf(item).slice(0,2000),
    };
    const size=JSON.stringify(summary).length;
    if(chars+size>maxChars&&items.length>0)break;
    chars+=size;
    items.push(summary);
  }
  return {total:records.length,offset:start,returned:items.length,next_offset:start+items.length<records.length?start+items.length:null,items};
}
