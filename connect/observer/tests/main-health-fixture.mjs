// 合成体检数据库：通过生产写入器生成，列结构与真实库一致。只含合成数值，不读取任何真实运行目录。
import {mkdirSync,mkdtempSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';

export const SECTIONS=['preamble','tools','bernard_memory','bernard_main','bernard_instance','bernard_runtime','bernard_notifications','bernard_public_reply'];
const hash=text=>createHash('sha256').update(text).digest('hex').slice(0,12);

export async function writeFixture(root,{count=60,now=Date.now(),api='anthropic-messages'}={}){
  const {TelemetryStore}=await import('../../../core/agent/runtime/main-telemetry-store.ts');
  const directory=join(root,'.bernard/agent');mkdirSync(directory,{recursive:true,mode:0o700});
  const db=new TelemetryStore(directory);const versions=Object.fromEntries(SECTIONS.map(name=>[name,1]));
  const rows=[];let prev=null,seed=7;const rnd=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed/0x7fffffff;};
  for(let i=0;i<count;i++){
    const created=now-(count-i)*5*60e3-(i%11===0?3*3600e3:0),kind=i%9===6?'review':i%11===4?'scheduled':'user';
    if(i===12)versions.bernard_notifications++;if(i===25)versions.bernard_memory++;if(i===40)versions.bernard_instance++;
    const compaction=i===30?1:i===0?2:0,restart=i===0||i===45;
    const sections=SECTIONS.map(name=>[name,hash(name+':'+versions[name])]);
    const miss=i===12||i===25||i===30||i===40||i===45||i===51,rate=miss?0.1+rnd()*0.2:0.9+rnd()*0.08;
    const prompt=20000+i*400,cacheRead=Math.round(prompt*rate),fresh=prompt-cacheRead;
    const reported=i!==8,verifiedApi=i===9?'openai-completions':api;
    const calls=[0,1,2].slice(0,1+(i%3)).map((n)=>({turn_id:'t-'+i,seq:n+1,input:reported?Math.round(fresh*(n?0.05:1)):null,output:reported?200+n*10:null,cache_read:reported?(n?Math.round(prompt*0.99):cacheRead):null,cache_write:reported?0:null,reasoning:reported?0:null,total_tokens:null,
      duration_ms:1500+n*400,ttft_ms:900+n*100,stop_reason:n===i%3?'stop':'toolUse',api:verifiedApi,provider:'bernard',model_id:'model-a'}));
    const sum=k=>reported?calls.reduce((a,c)=>a+c[k],0):null,total=2000+Math.round(rnd()*6000);
    const hitFirst=reported&&['anthropic-messages','openai-responses'].includes(verifiedApi)?cacheRead/(cacheRead+fresh):null;
    const turn={turn_id:i===5?'team-delivery:5':i===6?'event:'+'a'.repeat(64):'t-'+i,kind,scope_key:'abcdef012345',steer_merged:i===2?1:0,outcome:i===20?'failed':'approved',created_ms:created,started_ms:created+200,prepared_ms:created+350,sent_ms:created+360,
      first_token_ms:created+1400,first_text_ms:created+1500,first_tool_call_ms:null,settled_ms:created+total-300,approved_ms:created+total,queue_wait_ms:200,prepare_ms:150,first_ttft_ms:900,model_calls_total_ms:calls.reduce((a,c)=>a+c.duration_ms,0),tool_exec_total_ms:calls.length>1?1200:null,
      settle_ms:300,total_ms:total,model_call_count:calls.length,tool_count:calls.length-1,tool_error_count:0,compaction_count:compaction===1?1:0,retry_count:0,
      usage_sum_input:sum('input'),usage_sum_output:sum('output'),usage_sum_cache_read:sum('cache_read'),usage_sum_cache_write:sum('cache_write'),usage_first_input:calls[0].input,usage_first_output:calls[0].output,usage_first_cache_read:calls[0].cache_read,usage_first_cache_write:calls[0].cache_write,
      hit_rate_first:hitFirst,hit_rate_sum:hitFirst===null?null:0.95,hit_rate_reason:!reported?'no_usage':hitFirst===null?'unverified_api':'ok',api:verifiedApi,provider:'bernard',model_id:'model-a',thinking_level:'high',
      preamble_hash:sections[0][1],tools_hash:'bbbbbbbbbbbb',sections:i===15?null:JSON.stringify(sections),first_after_restart:restart?1:0,compaction_since_last_turn:compaction,checkpoint_after_prev:i%7===3?'prepared':'CHECKPOINT_BELOW_THRESHOLD',
      est_context_tokens:prompt,context_window:i===22?prompt+1000:200000,composition:JSON.stringify({system:8000,summary:compaction===1?0:2000,dialog:Math.round(prompt*0.5),tool:Math.round(prompt*0.2),other:100}),top_tools:JSON.stringify([{n:'read',t:3000,c:2},{n:'bernard_mem_memory',t:1200,c:1}]),quality:(reported?1:0)|(i===15?0:2),gap_before:0};
    rows.push({turn,calls});prev=turn;
  }
  // Two rows are lost between t-30 and t-31 through the production drop path, which stamps t-31 and writes a gap record.
  db.write(rows.slice(0,31));
  db.drop(2,'write_failed');
  db.write(rows.slice(31));db.close();
  return rows.length;
}
export function instanceRoot(){const root=realpathSync(mkdtempSync(join(tmpdir(),'main-health-')));mkdirSync(join(root,'.bernard/agent'),{recursive:true,mode:0o700});return root;}

