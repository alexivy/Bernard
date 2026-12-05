import {readFileSync,statSync,writeFileSync,renameSync} from 'node:fs';
import {createHash} from 'node:crypto';

export type FrontOrigin={channel:string;project:string;role:string};
export type TrustedTurn={turn_id:string;channel:string;project:string;mode:'user'|'review';execution?:import('./execution-context.ts').ExecutionBinding;history_scope?:string;scheduled?:true;upstream?:{work_id:string;parent_instance_id:string;parent_task_id:string;parent_revision:number};reading_reference?:{artifactId:string;revision:number};notifications?:Record<string,unknown>;reply_control?:{required:true;input_version:number;parentBound:boolean}};
export function trustedTurn(prompt:string,brokerMain:boolean):TrustedTurn|undefined {
 const file=process.env.BERNARD_CONNECT_TURN_CONTEXT;if(!file)return;
 // Use the same permission/hash validation as the origin consumer.
 const turn=readContext(file,prompt,'bernard');
 if(brokerMain&&(!['user','review'].includes(turn.mode)||turn.execution?.id!==turn.turn_id||typeof turn.execution?.token!=='string'||!turn.execution.token||turn.reply_control?.required!==true||turn.reply_control.input_version!==1||typeof turn.reply_control.parentBound!=='boolean'))throw Error('main_publication_context_invalid');
 return turn;
}
// Broker owns this control-plane file. Never parse routing from user text.
export function frontendOrigin(prompt:string,fallback:FrontOrigin,consumer:'bernard'):FrontOrigin {
 const path=process.env.BERNARD_CONNECT_TURN_CONTEXT;
 if(fallback.role!=='front'||!path)return fallback;
 const d=readContext(path,prompt,consumer);
 return {channel:d.channel,project:d.project,role:fallback.role};
}
function readContext(path:string,prompt:string,consumer:'bernard'){
 const info=statSync(path),folder=statSync(path.slice(0,path.lastIndexOf('/')));
 if((info.mode&0o077)!==0||(folder.mode&0o077)!==0)throw Error('Untrusted frontend turn context permissions');
 const d=JSON.parse(readFileSync(path,'utf8'));
 const bytes=Buffer.from(prompt,'utf8');
 const hash=createHash('sha256').update(bytes.subarray(Math.max(0,bytes.length-d.prompt_bytes))).digest('hex');
 if(d.version!==1||d.conversation!==process.env.BERNARD_CONNECT_CONVERSATION_KEY||!d.turn_id||
    typeof d.channel!=='string'||typeof d.project!=='string'||!Array.isArray(d.allowed_routes)||!d.allowed_routes.includes(d.channel)||
    !Number.isInteger(d.prompt_bytes)||d.prompt_bytes<0||d.prompt_bytes>bytes.length||hash!==d.prompt_sha256)
  throw Error('Frontend turn context is missing or mismatched; refusing to guess delivery route');
 const target=path+'.'+consumer+'.ack',tmp=target+'.tmp';
 writeFileSync(tmp,JSON.stringify({turn_id:d.turn_id,conversation:d.conversation,channel:d.channel}),{mode:0o600});renameSync(tmp,target);
 return d;
}
