import {createHash,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,writeFileSync,renameSync,statSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {access} from 'node:fs/promises';
import {resizeImage,defineTool,createReadToolDefinition,type ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {Type} from 'typebox';
import {SESSION_BYTES,RECORD_BYTES,boundedRead} from './pi-session-budget.ts';

// Encoded strings are measured before Buffer allocation. Original bytes and
// previews have independent lifetime budgets; no asset eviction or migration.
export const IMAGE_LIMITS=Object.freeze({source:4*1024*1024,batch:8*1024*1024,session:16*1024*1024,
 preview:256*1024,previews:4*1024*1024,request:1024*1024,dimension:4096,pixels:8*1024*1024,count:128,display:1024});
const REF=/\[BERNARD_IMAGE sha256=([a-f0-9]{64})\]/g;
export type Limits={ -readonly [K in keyof typeof IMAGE_LIMITS]:number };
export function imageLimits(raw=process.env.BERNARD_PI_IMAGE_BUDGET_JSON):Limits{
 const limits:Limits={...IMAGE_LIMITS};if(!raw)return limits;if(raw.length>2048)throw Error('pi_image_config_invalid');
 const values=JSON.parse(raw);if(!values||typeof values!=='object'||Array.isArray(values))throw Error('pi_image_config_invalid');
 for(const [key,value]of Object.entries(values)){if(!(key in limits)||!Number.isSafeInteger(value)||Number(value)<1||Number(value)>limits[key as keyof Limits])throw Error('pi_image_config_invalid');limits[key as keyof Limits]=Number(value);}
 return limits;
}
type Asset={sha:string;previewSha:string;mime:string;bytes:number;previewBytes:number;width:number;height:number};
/** Read dimensions from compressed headers; never decode an unbounded input. */
export function imageDimensions(b:Buffer,mime:string):[number,number]{
 if(mime==='image/png'&&b.length>=24&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&b.toString('ascii',12,16)==='IHDR'){
  for(let i=8;i+8<=b.length;){const size=b.readUInt32BE(i),tag=b.toString('ascii',i+4,i+8);if(tag==='acTL')throw Error('pi_image_animation_unsupported');if(tag==='IDAT')break;if(size>b.length-i-12)throw Error('pi_image_header_invalid');i+=size+12;}
  return [b.readUInt32BE(16),b.readUInt32BE(20)];
 }
 if(mime==='image/jpeg'&&b[0]===255&&b[1]===216){
  let i=2;while(i+4<=b.length){if(b[i++]!==255)break;while(b[i]===255)i++;const tag=b[i++];if(tag===217||tag===218)break;if(tag===1||tag>=208&&tag<=215)continue;
   const n=b.readUInt16BE(i);if(n<2||i+n>b.length)break;
   if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(tag)&&n>=7)return [b.readUInt16BE(i+5),b.readUInt16BE(i+3)];i+=n;
  }
 }
 if(mime==='image/webp'&&b.length>=30&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'){
  const tag=b.toString('ascii',12,16);
  if(tag==='VP8X'){if(b[20]&2)throw Error('pi_image_animation_unsupported');return [1+b.readUIntLE(24,3),1+b.readUIntLE(27,3)];}
  if(tag==='VP8 '&&b[23]===157&&b[24]===1&&b[25]===42)return [b.readUInt16LE(26)&16383,b.readUInt16LE(28)&16383];
  if(tag==='VP8L'&&b[20]===47)return [1+(((b[22]&63)<<8)|b[21]),1+(((b[24]&15)<<10)|(b[23]<<2)|(b[22]>>6))];
 }
 throw Error('pi_image_format_unsupported: 请提供PNG/JPEG/WebP静态图片。');
}
function imageMime(head:Buffer):string|undefined{
 if(head[0]===137&&head.toString('ascii',1,4)==='PNG')return 'image/png';
 if(head[0]===255&&head[1]===216)return 'image/jpeg';
 if(head.toString('ascii',0,4)==='RIFF'&&head.toString('ascii',8,12)==='WEBP')return 'image/webp';
 if(/^GIF8[79]a/.test(head.toString('ascii',0,6))||head.toString('ascii',0,2)==='BM')throw Error('pi_image_format_unsupported: 请先生成受限PNG/JPEG/WebP静态预览。');
}
/** Same-fd metadata/header checks precede allocation and native image decoding. */
export function budgetedRead(file:string,limits:Limits=IMAGE_LIMITS){
 const raw=boundedRead(file,SESSION_BYTES,head=>imageMime(head)?limits.source:SESSION_BYTES),mime=imageMime(raw);
 if(mime){if(raw.length>limits.source)throw Error('pi_image_single_budget');const [w,h]=imageDimensions(raw,mime);
  if(w<1||h<1||w>limits.dimension||h>limits.dimension||w*h>limits.pixels)throw Error('pi_image_dimensions_budget');}
 return {raw,mime};
}
export class ImageBudget {
 readonly assets=new Map<string,Asset>();private sourceBytes=0;private previewBytes=0;
 readonly directory:string;readonly limits:Limits;
 constructor(directory:string,limits:Limits=IMAGE_LIMITS,legacyBytes=0){
  this.directory=directory;this.limits=limits;this.sourceBytes=legacyBytes;
  for(const path of [join(directory,'..'),directory])if(existsSync(path)&&lstatSync(path).isSymbolicLink())throw Error('pi_image_assets_symlink');
  mkdirSync(directory,{recursive:true,mode:0o700});
  const file=join(directory,'manifest.json');let data:any;
  try{if(lstatSync(file).isSymbolicLink())throw Error('pi_image_manifest_symlink');const s=statSync(file);if(s.size>65536)throw Error('pi_image_manifest_budget');data=JSON.parse(boundedRead(file,65536).toString('utf8'));}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(data!==undefined){if(!Array.isArray(data)||data.length>this.limits.count)throw Error('pi_image_manifest_invalid');
   for(const a of data){if(!a||!/^[a-f0-9]{64}$/.test(a.previewSha)||!/^[a-f0-9]{64}$/.test(a.sha)||!['image/png','image/jpeg','image/webp'].includes(a.mime)||
    !Number.isSafeInteger(a.bytes)||a.bytes<1||a.bytes>this.limits.source||!Number.isSafeInteger(a.previewBytes)||a.previewBytes<1||a.previewBytes>this.limits.preview||this.assets.has(a.sha))throw Error('pi_image_manifest_invalid');
    this.assets.set(a.sha,a);this.sourceBytes+=a.bytes;this.previewBytes+=a.previewBytes;
   }
   if(this.sourceBytes>this.limits.session||this.previewBytes>this.limits.previews)throw Error('pi_image_session_budget');
  }
 }
 private write(name:string,data:Buffer|string){const file=join(this.directory,name),temp=join(this.directory,'.'+randomUUID()+'.tmp');writeFileSync(temp,data,{mode:0o600,flag:'wx'});renameSync(temp,file);}
 private save(){this.write('manifest.json',JSON.stringify([...this.assets.values()]));}
 async store(block:any,batch:{bytes:number}){
  const {data,mimeType}=block;
  if(typeof data!=='string'||data.length>Math.ceil(this.limits.source/3)*4||data.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(data))throw Error('pi_image_single_budget_or_encoding');
  const bytes=data.length/4*3-(data.endsWith('==')?2:data.endsWith('=')?1:0);
  if(bytes<1||bytes>this.limits.source)throw Error('pi_image_single_budget');
  if((batch.bytes+=bytes)>this.limits.batch)throw Error('pi_image_batch_budget');
  const raw=Buffer.from(data,'base64'),[width,height]=imageDimensions(raw,mimeType);
  if(width<1||height<1||width>this.limits.dimension||height>this.limits.dimension||width*height>this.limits.pixels)throw Error('pi_image_dimensions_budget: 请先在外部生成不超过4096边长/8MP的预览。');
  const sha=createHash('sha256').update(mimeType).update('\0').update(raw).digest('hex');
  if(this.assets.has(sha))return `[BERNARD_IMAGE sha256=${sha}]`;
  if(this.assets.size>=this.limits.count||this.sourceBytes+bytes>this.limits.session)throw Error('pi_image_session_budget: 已保留已有图片，请显式新建事项。');
  const preview=await resizeImage(raw,mimeType,{maxWidth:this.limits.display,maxHeight:this.limits.display,maxBytes:this.limits.preview});
  if(!preview||preview.data.length>Math.ceil(this.limits.preview/3)*4||preview.width>this.limits.display||preview.height>this.limits.display)throw Error('pi_image_preview_unavailable');
  const small=Buffer.from(preview.data,'base64');if(small.length>this.limits.preview||this.previewBytes+small.length>this.limits.previews)throw Error('pi_image_preview_session_budget');
  // Images live with this session until the user explicitly removes the session
  // and assets. Originals never reenter model context or broker control messages.
  this.write(sha+'.source',raw);
  this.write(sha+'.preview',small);
  this.assets.set(sha,{sha,previewSha:createHash('sha256').update(small).digest('hex'),mime:preview.mimeType,bytes,previewBytes:small.length,width,height});
  this.sourceBytes+=bytes;this.previewBytes+=small.length;this.save();
  return `[BERNARD_IMAGE sha256=${sha}]`;
 }
 preview(sha:string){
  const a=this.assets.get(sha);if(!a)throw Error('pi_image_reference_unknown');
  const file=join(this.directory,sha+'.preview');if(!realpathSync(file).startsWith(realpathSync(this.directory)+'/'))throw Error('pi_image_reference_outside_session');
  if(statSync(file).size!==a.previewBytes)throw Error('pi_image_reference_changed');
  const b=boundedRead(file,this.limits.preview);if(createHash('sha256').update(b).digest('hex')!==a.previewSha)throw Error('pi_image_reference_changed');return {type:'image' as const,data:b.toString('base64'),mimeType:a.mime};
 }
 async transform(value:any,batch:{bytes:number;nodes?:number;strings?:number}={bytes:0},depth=0):Promise<any>{
  batch.nodes=(batch.nodes||0)+1;if(batch.nodes>16384)throw Error('pi_message_items_budget');
  if(depth>24)throw Error('pi_message_depth_budget');
  if(value===null||typeof value==='number'||typeof value==='boolean'||value===undefined)return value;
  if(typeof value==='string'){batch.strings=(batch.strings||0)+Buffer.byteLength(value);if(value.length>RECORD_BYTES/2||batch.strings>RECORD_BYTES/2)throw Error('pi_message_string_budget');return value;}
  if(typeof value!=='object')throw Error('pi_message_value_invalid');
  if(value.type==='image')return {type:'text',text:await this.store(value,batch)};
  const keys=Object.keys(value);if(keys.length>8192)throw Error('pi_message_items_budget');
  const result:any=Array.isArray(value)?[]:{};for(const key of keys)result[key]=await this.transform(value[key],batch,depth+1);return result;
 }
 project(messages:readonly any[]){
  const selected=new Set<string>();let bytes=0;
  for(let i=messages.length-1;i>=0;i--)for(const b of [...(Array.isArray(messages[i].content)?messages[i].content:[])].reverse()){
   if(b.type!=='text')continue;for(const m of String(b.text).matchAll(REF)){const a=this.assets.get(m[1]);if(!a||selected.has(m[1]))continue;
    const encoded=4*Math.ceil(a.previewBytes/3);if(bytes+encoded<=this.limits.request){bytes+=encoded;selected.add(m[1]);}}
  }
  return [...messages].reverse().map(m=>{
   if(!Array.isArray(m.content))return m;const content:any[]=[];
   for(const b of [...m.content].reverse()){
    content.push(b);if(b.type==='text')for(const match of String(b.text).matchAll(REF))if(selected.delete(match[1]))content.push(this.preview(match[1]));
   }return {...m,content:content.reverse()};
  }).reverse();
 }
}
export function legacyImageInspector(limits=imageLimits()){
 let total=0,count=0,nodes=0;
 const visit=(value:any,depth=0)=>{
  if(++nodes>65536||depth>24)throw Error('pi_legacy_image_metadata_budget');
  if(!value||typeof value!=='object')return;
  if(value.type==='image'){
   const data=value.data;if(typeof data!=='string'||data.length>Math.ceil(limits.source/3)*4||data.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(data))throw Error('pi_legacy_image_single_budget');
   const bytes=data.length/4*3-(data.endsWith('==')?2:data.endsWith('=')?1:0);total+=bytes;
   if(++count>limits.count||total>limits.session)throw Error('pi_legacy_image_session_budget');
   const raw=Buffer.from(data,'base64'),[w,h]=imageDimensions(raw,value.mimeType);
   if(w<1||h<1||w>limits.dimension||h>limits.dimension||w*h>limits.pixels)throw Error('pi_legacy_image_dimensions_budget');return;
  }
  for(const v of Object.values(value))visit(v,depth+1);
 };
 return {visit:(record:any)=>{nodes=0;visit(record);},bytes:()=>total};
}
export const IMAGE_FAILURE=Symbol.for('bernard.pi.image.failure');
export default function installImageBudget(pi:ExtensionAPI){
 let budget:ImageBudget|undefined,chain=Promise.resolve(),failure:string|undefined;let turnBytes=0;
 pi.on('turn_start',()=>{turnBytes=0;});
 pi.on('session_start',(_e,ctx)=>{
  const file=ctx.sessionManager.getSessionFile(),id=ctx.sessionManager.getSessionId();
  if(!file||!/^[a-zA-Z0-9-]{1,128}$/.test(id))throw Error('pi_image_session_identity_invalid');
  budget=new ImageBudget(join(file,'..','image-assets',id),imageLimits(),Number((globalThis as any)[Symbol.for('bernard.pi.legacy.image.bytes')]||0));
 });
 // Public built-in definition and operations preserve native results/rendering.
 // Check the exact bytes passed to Pi, closing the tool_call/read race as well.
 pi.on('session_start',(_event,ctx)=>{
  const active=pi.getActiveTools();
  pi.registerTool(createReadToolDefinition(ctx.cwd,{operations:{access:async file=>{await access(file);},
   detectImageMimeType:async file=>budgetedRead(file,budget!.limits).mime,
   readFile:async file=>budgetedRead(file,budget!.limits).raw}}));
  pi.setActiveTools(active);
 });
 // message_end runs BEFORE persistence in Pi1.5.0, including actual tool returns
 // through agent-core. Direct extension appendEntry/custom-message drafts bypass
 // this public hook in Pi1.5.0; there is no supported global persistence gate.
 pi.on('message_end',async(event,ctx)=>{
  let message:any;const run=chain.then(async()=>{
   try{
    if(failure||!budget)throw Error(failure||'pi_image_budget_unavailable');
    const batch={bytes:event.message.role==='toolResult'?turnBytes:0};
    try{message=await budget.transform(event.message,batch);}finally{if(event.message.role==='toolResult')turnBytes=batch.bytes;}
    const bytes=Buffer.byteLength(JSON.stringify(message));const file=ctx.sessionManager.getSessionFile();
    if(bytes>RECORD_BYTES-1024||file&&(existsSync(file)?statSync(file).size:0)+bytes+1024>SESSION_BYTES)throw Error('pi_session_write_budget');
   }catch(error){
    failure=String((error as Error).message).slice(0,300);(globalThis as any)[IMAGE_FAILURE]=failure;
    message={...event.message,content:[{type:'text',text:`[图片/会话预算拒绝本条新增内容：${failure}；已有历史及原附件保留。]`}],details:undefined,structuredContent:undefined};
    if(message.role==='assistant'){message.stopReason='error';message.errorMessage=failure;}
    void ctx.abort();
   }
  });chain=run.catch(()=>{});await run;return {message};
 });
 pi.on('context',async(event,ctx)=>{
  if(!budget)return;
  try{
   const messages=[];
   for(const m of event.messages as any[]){if(!Array.isArray(m.content)){messages.push(m);continue;}
    const content=[];for(const b of m.content)content.push(b.type==='image'?{type:'text',text:await budget.store(b,{bytes:0})}:b);
    messages.push({...m,content});
   }
   return {messages:budget.project(messages) as any};
  }catch{
   failure='pi_image_context_budget_or_reference';(globalThis as any)[IMAGE_FAILURE]=failure;void ctx.abort();
   return {messages:(event.messages as any[]).map(m=>Array.isArray(m.content)?{...m,content:m.content.filter((b:any)=>b.type!=='image')}:m) as any};
  }
 });
 pi.registerTool(defineTool({name:'bernard_image_preview',label:'按预算回看图片',
  description:'回看当前会话已保存图片的SHA256引用；最多1024边长/256KiB预览，受每请求1MiB编码预算约束。原图不能经此工具无界加载。',
  parameters:Type.Object({sha256:Type.String({pattern:'^[a-f0-9]{64}$'})}),
  async execute(_id,{sha256}){if(!budget?.assets.has(sha256))throw Error('pi_image_reference_unknown');return {content:[{type:'text',text:`[BERNARD_IMAGE sha256=${sha256}]`}],details:{}};},
 }));
}
