import {createHash,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,realpathSync,renameSync,statSync,writeFileSync} from 'node:fs';
import {basename,dirname,extname,isAbsolute,join,resolve,sep} from 'node:path';
import type {Api,AssistantMessage,Context,Model,ThinkingLevel,UserMessage} from '@earendil-works/pi-ai';
import {defineTool,resizeImage,type ExtensionAPI,type ExtensionContext} from '@earendil-works/pi-coding-agent';
import {Type} from 'typebox';
import {imageDimensions} from './pi-image-budget.ts';
import {boundedRead} from './pi-session-budget.ts';

export type SemanticThinking='off'|ThinkingLevel;
export type SemanticDetail='standard'|'high';

export interface SemanticBatchConfig {
  model?:string;
  thinking:SemanticThinking;
  concurrency:number;
  max_items:number;
  max_total_images:number;
  max_prompt_chars:number;
  max_inline_text_chars:number;
  max_question_chars:number;
  max_text_file_bytes:number;
  max_text_batch_bytes:number;
  max_text_batch_items:number;
  max_chunk_text_chars:number;
  max_batch_bytes:number;
  max_batch_images:number;
  max_batch_tiles:number;
  max_source_bytes:number;
  max_source_dimension:number;
  max_source_pixels:number;
  standard_max_side:number;
  standard_max_bytes:number;
  high_max_side:number;
  high_max_bytes:number;
  long_aspect_ratio:number;
  max_tiles_per_image:number;
  tile_overlap_ratio:number;
  auto_high_detail_max:number;
  inline_result_bytes:number;
  request_timeout_ms:number;
  max_retries:number;
}

export const SEMANTIC_THINKING_VALUES=new Set<SemanticThinking>(['off','minimal','low','medium','high','xhigh']);

export const SEMANTIC_BATCH_DEFAULTS:Readonly<SemanticBatchConfig>=Object.freeze({
  thinking:'low',
  concurrency:4,
  max_items:512,
  max_total_images:256,
  max_prompt_chars:4000,
  max_inline_text_chars:6000,
  max_question_chars:1000,
  max_text_file_bytes:512*1024,
  max_text_batch_bytes:16*1024,
  max_text_batch_items:10,
  max_chunk_text_chars:14_000,
  max_batch_bytes:1536*1024,
  max_batch_images:5,
  max_batch_tiles:8,
  max_source_bytes:16*1024*1024,
  max_source_dimension:16384,
  max_source_pixels:32*1024*1024,
  standard_max_side:1280,
  standard_max_bytes:220*1024,
  high_max_side:2048,
  high_max_bytes:520*1024,
  long_aspect_ratio:2.2,
  max_tiles_per_image:8,
  tile_overlap_ratio:0.1,
  auto_high_detail_max:6,
  inline_result_bytes:32*1024,
  request_timeout_ms:90_000,
  max_retries:2,
});

const CONFIG_INT_BOUNDS:Record<string,[number,number]>={
  concurrency:[1,8],
  max_items:[1,1024],
  max_total_images:[1,512],
  max_prompt_chars:[200,16000],
  max_inline_text_chars:[200,20000],
  max_question_chars:[100,4000],
  max_text_file_bytes:[4*1024,4*1024*1024],
  max_text_batch_bytes:[4*1024,128*1024],
  max_text_batch_items:[1,64],
  max_chunk_text_chars:[2000,60000],
  max_batch_bytes:[256*1024,8*1024*1024],
  max_batch_images:[1,12],
  max_batch_tiles:[1,16],
  max_source_bytes:[512*1024,32*1024*1024],
  max_source_dimension:[1024,32768],
  max_source_pixels:[1024*1024,64*1024*1024],
  standard_max_side:[512,2048],
  standard_max_bytes:[64*1024,1024*1024],
  high_max_side:[768,4096],
  high_max_bytes:[128*1024,2*1024*1024],
  max_tiles_per_image:[1,12],
  auto_high_detail_max:[0,24],
  inline_result_bytes:[4*1024,256*1024],
  request_timeout_ms:[10_000,600_000],
  max_retries:[0,5],
};

export function semanticBatchConfig(raw=process.env.BERNARD_PI_SEMANTIC_BATCH_CONFIG_JSON):SemanticBatchConfig{
  const cfg:SemanticBatchConfig={...SEMANTIC_BATCH_DEFAULTS};
  if(!raw||!raw.trim())return cfg;
  if(raw.length>4096)throw Error('pi_semantic_batch_config_invalid');
  let values:unknown;
  try{values=JSON.parse(raw);}catch{throw Error('pi_semantic_batch_config_invalid');}
  if(!values||typeof values!=='object'||Array.isArray(values))throw Error('pi_semantic_batch_config_invalid');
  for(const [key,value]of Object.entries(values)){
    if(key==='model'){
      if(typeof value!=='string'||!value.trim()||value.trim().length>200)throw Error('pi_semantic_batch_config_invalid');
      cfg.model=value.trim();
      continue;
    }
    if(key==='thinking'){
      if(typeof value!=='string'||!SEMANTIC_THINKING_VALUES.has(value as SemanticThinking))throw Error('pi_semantic_batch_config_invalid');
      cfg.thinking=value as SemanticThinking;
      continue;
    }
    if(key==='long_aspect_ratio'){
      if(typeof value!=='number'||!Number.isFinite(value)||value<1.5||value>6)throw Error('pi_semantic_batch_config_invalid');
      cfg.long_aspect_ratio=value;
      continue;
    }
    if(key==='tile_overlap_ratio'){
      if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>0.35)throw Error('pi_semantic_batch_config_invalid');
      cfg.tile_overlap_ratio=value;
      continue;
    }
    const bounds=CONFIG_INT_BOUNDS[key];
    if(!bounds||typeof value!=='number'||!Number.isSafeInteger(value)||value<bounds[0]||value>bounds[1])throw Error('pi_semantic_batch_config_invalid');
    (cfg as any)[key]=value;
  }
  return cfg;
}

export interface SemanticItemInput {
  id:string;
  text?:string;
  text_path?:string;
  context_id?:string;
  images?:string[];
  question?:string;
}

export interface SemanticBatchInput {
  path?:string;
  prompt?:string;
  base_dir?:string;
  contexts?:Record<string,string>;
  detail?:SemanticDetail;
  auto_high_detail_max?:number;
  output_path?:string;
  items?:SemanticItemInput[];
}

export interface ResolvedSemanticBatchInput {
  sourceKind:'directory'|'manifest'|'inline';
  sourceDir?:string;
  prompt:string;
  baseDir:string;
  contexts:Record<string,string>;
  contextFromFiles:boolean;
  detail:SemanticDetail;
  auto_high_detail_max?:number;
  output_path?:string;
  items:SemanticItemInput[];
}

export interface SemanticItemResult {
  id:string;
  status:'ok'|'error';
  kind?:'text'|'multimodal';
  answer?:string;
  needs_high_detail?:boolean;
  detail_used?:SemanticDetail;
  image_count?:number;
  tiles?:number;
  chunks?:number;
  cached?:boolean;
  error?:string;
}

export interface SemanticBatchStats {
  total:number;
  ok:number;
  failed:number;
  text_items:number;
  multimodal_items:number;
  total_images:number;
  cached:number;
  deduped_in_call:number;
  chunked_long_texts:number;
  split_multi_image_items:number;
  sliced_long_images:number;
  adaptive_high_res_images:number;
  auto_high_detail_upgraded:number;
  text_batches:number;
  multimodal_batches:number;
  model_calls:number;
  uploaded_image_bytes:number;
  duration_ms:number;
}

export interface SemanticBatchOutput {
  results:SemanticItemResult[];
  stats:SemanticBatchStats;
  output_path?:string;
  truncated_inline?:boolean;
}

export interface PreparedTile {
  data:string;
  mimeType:string;
  width:number;
  height:number;
  tileIndex:number;
  tileCount:number;
}

export interface TileRegion {
  x1:number;
  y1:number;
  x2:number;
  y2:number;
}

interface PhotonImageLike {
  get_width():number;
  get_height():number;
  get_bytes_jpeg(quality:number):Uint8Array;
  get_bytes():Uint8Array;
  free():void;
}
interface PhotonModuleLike {
  PhotonImage:{new_from_byteslice(bytes:Uint8Array):PhotonImageLike};
  crop(img:PhotonImageLike,x1:number,y1:number,x2:number,y2:number):PhotonImageLike;
}

let photonPromise:Promise<PhotonModuleLike|null>|undefined;
async function loadPhotonModule():Promise<PhotonModuleLike|null>{
  if(!photonPromise){
    const spec='@silvia-odwyer/photon-node';
    photonPromise=(import(spec) as Promise<any>)
      .then(mod=>{
        const m=mod?.default&&typeof mod.default.crop==='function'?mod.default:mod;
        return m&&typeof m.crop==='function'&&m.PhotonImage?.new_from_byteslice?m as PhotonModuleLike:null;
      })
      .catch(()=>null);
  }
  return photonPromise;
}

const IMAGE_EXTS=new Set(['.jpg','.jpeg','.png','.webp']);
const MANIFEST_MAX_BYTES=4*1024*1024;

function detectMime(head:Buffer):string|undefined{
  if(head.length>=4&&head[0]===137&&head.toString('ascii',1,4)==='PNG')return 'image/png';
  if(head.length>=2&&head[0]===255&&head[1]===216)return 'image/jpeg';
  if(head.length>=12&&head.toString('ascii',0,4)==='RIFF'&&head.toString('ascii',8,12)==='WEBP')return 'image/webp';
  return undefined;
}

function readOptionalTextFile(dir:string,names:readonly string[],maxBytes:number):string|undefined{
  for(const name of names){
    const file=join(dir,name);
    if(existsSync(file)&&statSync(file).isFile()){
      return boundedRead(file,maxBytes).toString('utf8').trim();
    }
  }
  return undefined;
}

export function loadBatchFromDirectory(
  dirPath:string,
  overrides:SemanticBatchInput,
  config:SemanticBatchConfig
):ResolvedSemanticBatchInput{
  const itemsDir=join(dirPath,'items');
  if(!existsSync(itemsDir)||!statSync(itemsDir).isDirectory()){
    throw Error(`semantic_batch_dir_invalid: 目录 "${dirPath}" 既不包含 batch.json 也不包含 items/ 子目录。`);
  }
  const filePrompt=readOptionalTextFile(dirPath,['prompt.md','prompt.txt'],config.max_prompt_chars*4);
  const contexts:Record<string,string>={};
  const contextsDir=join(dirPath,'contexts');
  if(existsSync(contextsDir)&&statSync(contextsDir).isDirectory()){
    for(const entry of readdirSync(contextsDir).sort()){
      if(entry.startsWith('.'))continue;
      const full=join(contextsDir,entry);
      if(!statSync(full).isFile())continue;
      const ext=extname(entry).toLowerCase();
      if(ext!=='.md'&&ext!=='.txt')continue;
      const cid=basename(entry,ext).trim();
      if(!cid)continue;
      contexts[cid]=boundedRead(full,config.max_text_file_bytes).toString('utf8').trim();
    }
  }
  if(overrides.contexts){
    Object.assign(contexts,overrides.contexts);
  }
  const items:SemanticItemInput[]=[];
  const entries=readdirSync(itemsDir).sort();
  for(const entry of entries){
    if(entry.startsWith('.'))continue;
    const itemDir=join(itemsDir,entry);
    if(!statSync(itemDir).isDirectory())continue;
    const id=entry.trim();
    if(!id)continue;
    let textPath:string|undefined;
    for(const name of ['text.md','text.txt']){
      const candidate=join(itemDir,name);
      if(existsSync(candidate)&&statSync(candidate).isFile()){
        textPath=candidate;
        break;
      }
    }
    const question=readOptionalTextFile(itemDir,['question.txt','question.md'],config.max_question_chars*4);
    const contextId=readOptionalTextFile(itemDir,['context.txt'],256);
    const images:string[]=[];
    for(const child of readdirSync(itemDir).sort()){
      if(child.startsWith('.'))continue;
      const ext=extname(child).toLowerCase();
      if(!IMAGE_EXTS.has(ext))continue;
      const imgFull=join(itemDir,child);
      if(statSync(imgFull).isFile())images.push(imgFull);
    }
    if(!textPath&&images.length===0&&!contextId){
      throw Error(`semantic_batch_item_empty: 目录 items/${id} 中既没有 text.md/text.txt 也没有图片文件。`);
    }
    items.push({
      id,
      ...(textPath?{text_path:textPath}:{}),
      ...(contextId?{context_id:contextId}:{}),
      ...(images.length?{images}:{}),
      ...(question?{question}:{}),
    });
  }
  return {
    sourceKind:'directory',
    sourceDir:dirPath,
    prompt:(overrides.prompt??filePrompt??'').trim(),
    baseDir:overrides.base_dir?resolve(dirPath,overrides.base_dir):dirPath,
    contexts,
    contextFromFiles:true,
    detail:overrides.detail??'standard',
    auto_high_detail_max:overrides.auto_high_detail_max,
    output_path:overrides.output_path,
    items,
  };
}

export function resolveSemanticInput(input:SemanticBatchInput,cwd:string,config:SemanticBatchConfig):ResolvedSemanticBatchInput{
  if(!input||typeof input!=='object')throw Error('semantic_batch_input_invalid: 参数必须为对象。');
  if(input.path!==undefined){
    if(typeof input.path!=='string'||!input.path.trim()){
      throw Error('semantic_batch_path_invalid: path 必须为非空文件或目录路径。');
    }
    if(input.items!==undefined){
      throw Error('semantic_batch_input_conflict: path 与内联 items 不能同时传入，请二选一。');
    }
    const target=isAbsolute(input.path.trim())?resolve(input.path.trim()):resolve(cwd,input.path.trim());
    if(!existsSync(target))throw Error(`semantic_batch_path_not_found: 路径不存在：${target}`);
    const st=statSync(target);
    let manifestFile:string|undefined;
    if(st.isDirectory()){
      const candidate=join(target,'batch.json');
      if(existsSync(candidate)&&statSync(candidate).isFile()){
        manifestFile=candidate;
      }else{
        return loadBatchFromDirectory(target,input,config);
      }
    }else if(st.isFile()){
      manifestFile=target;
    }else{
      throw Error(`semantic_batch_path_invalid: path 必须为目录或 JSON 文件：${target}`);
    }

    const rawBuf=boundedRead(manifestFile,MANIFEST_MAX_BYTES);
    let fileData:any;
    try{fileData=JSON.parse(rawBuf.toString('utf8'));}catch{throw Error('semantic_batch_manifest_json_invalid: batch.json 不是合法 JSON。');}
    if(!fileData||typeof fileData!=='object'||Array.isArray(fileData)){
      throw Error('semantic_batch_manifest_invalid: batch.json 顶层必须为 JSON 对象（含 items 数组）。');
    }
    const manifestDir=dirname(manifestFile);
    const mergedContexts:Record<string,string>={};
    if(fileData.contexts!==undefined){
      if(!fileData.contexts||typeof fileData.contexts!=='object'||Array.isArray(fileData.contexts)){
        throw Error('semantic_batch_contexts_invalid: contexts 必须为键到字符串的映射对象。');
      }
      Object.assign(mergedContexts,fileData.contexts);
    }
    if(input.contexts!==undefined){
      if(!input.contexts||typeof input.contexts!=='object'||Array.isArray(input.contexts)){
        throw Error('semantic_batch_contexts_invalid: contexts 必须为键到字符串的映射对象。');
      }
      Object.assign(mergedContexts,input.contexts);
    }
    const rawBaseDir=input.base_dir??fileData.base_dir;
    const baseDir=typeof rawBaseDir==='string'&&rawBaseDir.trim()
      ?(isAbsolute(rawBaseDir.trim())?resolve(rawBaseDir.trim()):resolve(manifestDir,rawBaseDir.trim()))
      :manifestDir;
    return {
      sourceKind:'manifest',
      sourceDir:manifestDir,
      prompt:String(input.prompt??fileData.prompt??fileData.common_prompt??'').trim(),
      baseDir,
      contexts:mergedContexts,
      contextFromFiles:false,
      detail:(input.detail??fileData.detail??'standard') as SemanticDetail,
      auto_high_detail_max:input.auto_high_detail_max??fileData.auto_high_detail_max,
      output_path:input.output_path??fileData.output_path,
      items:fileData.items,
    };
  }

  const baseDir=typeof input.base_dir==='string'&&input.base_dir.trim()
    ?(isAbsolute(input.base_dir.trim())?resolve(input.base_dir.trim()):resolve(cwd,input.base_dir.trim()))
    :cwd;
  return {
    sourceKind:'inline',
    prompt:typeof input.prompt==='string'?input.prompt.trim():'',
    baseDir,
    contexts:input.contexts??{},
    contextFromFiles:false,
    detail:input.detail??'standard',
    auto_high_detail_max:input.auto_high_detail_max,
    output_path:input.output_path,
    items:input.items as SemanticItemInput[],
  };
}

export function validateSemanticInput(input:ResolvedSemanticBatchInput,config:SemanticBatchConfig):void{
  if(!input.prompt)throw Error('semantic_batch_prompt_required: prompt 不能为空（可在参数传入或在目录中提供 prompt.md）。');
  if(input.prompt.length>config.max_prompt_chars){
    throw Error(`semantic_batch_prompt_too_long: prompt 长度 ${input.prompt.length} 超过上限 ${config.max_prompt_chars} 字。`);
  }
  if(input.detail!=='standard'&&input.detail!=='high'){
    throw Error('semantic_batch_detail_invalid: detail 仅支持 "standard" 或 "high"。');
  }
  if(input.auto_high_detail_max!==undefined&&(!Number.isSafeInteger(input.auto_high_detail_max)||input.auto_high_detail_max<0||input.auto_high_detail_max>24)){
    throw Error('semantic_batch_auto_high_detail_invalid: auto_high_detail_max 必须为 0..24 的整数。');
  }
  if(!Array.isArray(input.items)||input.items.length===0){
    throw Error('semantic_batch_items_empty: items 至少需要 1 项。');
  }
  if(input.items.length>config.max_items){
    throw Error(`semantic_batch_items_limit: 单次最多处理 ${config.max_items} 条（当前 ${input.items.length}），请拆批。`);
  }
  if(!input.contexts||typeof input.contexts!=='object'||Array.isArray(input.contexts)){
    throw Error('semantic_batch_contexts_invalid: contexts 必须为对象。');
  }
  const ctxEntries=Object.entries(input.contexts);
  if(ctxEntries.length>config.max_items){
    throw Error(`semantic_batch_contexts_limit: contexts 最多包含 ${config.max_items} 项。`);
  }
  const ctxLengths=new Map<string,number>();
  const oversizedContexts:string[]=[];
  for(const [rawKey,rawVal] of ctxEntries){
    const key=rawKey.trim();
    if(!key||key.length>128||key!==rawKey){
      throw Error(`semantic_batch_context_id_invalid: contexts 键 "${rawKey}" 必须为 1..128 字符且不含首尾空白。`);
    }
    if(typeof rawVal!=='string'){
      throw Error(`semantic_batch_context_value_invalid: contexts["${key}"] 必须为字符串。`);
    }
    if(!input.contextFromFiles&&rawVal.length>config.max_inline_text_chars){
      oversizedContexts.push(`${key}(${rawVal.length}字)`);
    }
    ctxLengths.set(key,rawVal.length);
  }
  if(oversizedContexts.length){
    throw Error(
      `semantic_batch_context_too_long: 以下内联 contexts 超过单条上限 ${config.max_inline_text_chars} 字：${oversizedContexts.join(', ')}。`+
      '长背景文本请放入目录 contexts/<id>.md 并以 path 模式调用，切勿在内联参数中搬运整篇长文。'
    );
  }

  const seenIds=new Set<string>();
  const missingContexts:string[]=[];
  const oversizedText:string[]=[];
  const oversizedQuestion:string[]=[];
  let totalImages=0;

  for(let i=0;i<input.items.length;i++){
    const item=input.items[i];
    if(!item||typeof item!=='object')throw Error(`semantic_batch_item_invalid: items[${i}] 无效。`);
    const id=typeof item.id==='string'?item.id.trim():'';
    if(!id||id.length>128)throw Error(`semantic_batch_item_id_invalid: items[${i}].id 必须为 1..128 字符的非空字符串。`);
    if(seenIds.has(id))throw Error(`semantic_batch_duplicate_id: items 中存在重复 id "${id}"。`);
    seenIds.add(id);

    if(item.text!==undefined&&typeof item.text!=='string'){
      throw Error(`semantic_batch_text_invalid: id="${id}" 的 text 必须为字符串。`);
    }
    if(item.text_path!==undefined&&(typeof item.text_path!=='string'||!item.text_path.trim())){
      throw Error(`semantic_batch_text_path_invalid: id="${id}" 的 text_path 必须为非空路径。`);
    }
    if(input.sourceKind==='inline'&&item.text_path!==undefined){
      throw Error(`semantic_batch_inline_no_text_path: 内联模式不支持 item.text_path（id="${id}"）；请整理到目录或 batch.json 后以 path 模式调用。`);
    }
    let sharedLen=0;
    if(item.context_id!==undefined){
      if(typeof item.context_id!=='string'||!item.context_id.trim()){
        throw Error(`semantic_batch_context_id_invalid: id="${id}" 的 context_id 必须为非空字符串。`);
      }
      const ref=item.context_id.trim();
      const len=ctxLengths.get(ref);
      if(len===undefined)missingContexts.push(`${id}->${ref}`);
      else sharedLen=len;
    }
    if(item.text!==undefined){
      const combined=(!input.contextFromFiles?sharedLen:0)+item.text.length;
      if(combined>config.max_inline_text_chars){
        oversizedText.push(`${id}(${combined}字)`);
      }
    }
    if(item.question!==undefined){
      if(typeof item.question!=='string')throw Error(`semantic_batch_question_invalid: id="${id}" 的 question 必须为字符串。`);
      if(item.question.length>config.max_question_chars)oversizedQuestion.push(`${id}(${item.question.length}字)`);
    }
    let imgCount=0;
    if(item.images!==undefined){
      if(!Array.isArray(item.images)||item.images.some(p=>typeof p!=='string'||!p.trim())){
        throw Error(`semantic_batch_images_invalid: id="${id}" 的 images 必须为非空路径字符串数组。`);
      }
      imgCount=item.images.length;
      totalImages+=imgCount;
    }
    if(!item.text?.trim()&&!item.text_path&&!item.context_id&&imgCount===0){
      throw Error(`semantic_batch_item_empty: id="${id}" 必须至少提供 text/text_path/context_id 或 images 之一。`);
    }
  }
  if(totalImages>config.max_total_images){
    throw Error(`semantic_batch_total_images_limit: 单次最多处理 ${config.max_total_images} 张图片（当前 ${totalImages}），请拆批。`);
  }
  if(missingContexts.length){
    throw Error(`semantic_batch_context_not_found: 以下条目的 context_id 未定义：${missingContexts.join(', ')}。`);
  }
  if(oversizedText.length){
    throw Error(
      `semantic_batch_text_too_long: 以下条目的内联文本超过上限 ${config.max_inline_text_chars} 字：${oversizedText.join(', ')}。`+
      '请勿把整篇长文内联塞进工具参数；请整理到目录 items/<id>/text.md（或 batch.json 的 text_path）后只传 path 调用，或先精简后再内联传入。'
    );
  }
  if(oversizedQuestion.length){
    throw Error(`semantic_batch_question_too_long: 以下条目的 question 超过上限 ${config.max_question_chars} 字：${oversizedQuestion.join(', ')}。`);
  }
}

export function shouldSliceLongImage(width:number,height:number,config:Pick<SemanticBatchConfig,'long_aspect_ratio'>):boolean{
  if(width<1||height<1)return false;
  const longSide=Math.max(width,height),shortSide=Math.min(width,height);
  return longSide>2048&&longSide/shortSide>config.long_aspect_ratio;
}

export function isHighResDenseImage(width:number,height:number,config:Pick<SemanticBatchConfig,'long_aspect_ratio'>):boolean{
  if(width<1||height<1)return false;
  if(shouldSliceLongImage(width,height,config))return false;
  return width*height>=6_000_000&&Math.min(width,height)>=2000;
}

export function computeTileRegions(
  width:number,
  height:number,
  options:{longAspectRatio:number;maxTiles:number;overlapRatio:number;targetMaxSide:number}
):TileRegion[]{
  if(!shouldSliceLongImage(width,height,{long_aspect_ratio:options.longAspectRatio})){
    return [{x1:0,y1:0,x2:width,y2:height}];
  }
  const vertical=height>=width;
  const longSide=vertical?height:width;
  const shortSide=vertical?width:height;
  const idealTileLen=Math.max(512,Math.min(Math.round(shortSide*1.4),Math.round(options.targetMaxSide*1.25)));
  const overlapRatio=Math.max(0,Math.min(0.35,options.overlapRatio));
  const rawStep=Math.max(256,Math.round(idealTileLen*(1-overlapRatio)));
  let count=Math.max(2,Math.ceil((longSide-idealTileLen)/rawStep)+1);
  if(count>options.maxTiles)count=options.maxTiles;
  const regions:TileRegion[]=[];
  const denom=1+(count-1)*(1-overlapRatio);
  const tileLen=Math.min(longSide,Math.ceil(longSide/denom));
  const step=count>1?Math.floor((longSide-tileLen)/(count-1)):longSide;
  for(let i=0;i<count;i++){
    const start=i===count-1?Math.max(0,longSide-tileLen):Math.min(longSide-1,i*step);
    const end=i===count-1?longSide:Math.min(longSide,start+tileLen);
    if(vertical)regions.push({x1:0,y1:start,x2:width,y2:end});
    else regions.push({x1:start,y1:0,x2:end,y2:height});
  }
  return regions;
}

export async function prepareImageTiles(
  raw:Buffer,
  mime:string,
  dims:[number,number],
  detail:SemanticDetail,
  config:SemanticBatchConfig,
  overridePerTileMaxBytes?:number
):Promise<PreparedTile[]>{
  const maxSide=detail==='high'?config.high_max_side:config.standard_max_side;
  const baseMaxBytes=detail==='high'?config.high_max_bytes:config.standard_max_bytes;
  const [headerW,headerH]=dims;
  const wantsSlice=shouldSliceLongImage(headerW,headerH,config);

  if(wantsSlice){
    const photon=await loadPhotonModule();
    if(photon){
      const img=photon.PhotonImage.new_from_byteslice(new Uint8Array(raw.buffer,raw.byteOffset,raw.byteLength));
      try{
        const pw=img.get_width(),ph=img.get_height();
        const regions=computeTileRegions(pw,ph,{
          longAspectRatio:config.long_aspect_ratio,
          maxTiles:config.max_tiles_per_image,
          overlapRatio:config.tile_overlap_ratio,
          targetMaxSide:maxSide,
        });
        if(regions.length>1){
          const perTileBinaryCap=Math.max(
            48*1024,
            Math.min(
              overridePerTileMaxBytes??baseMaxBytes,
              Math.floor((config.max_batch_bytes*0.72*0.75)/regions.length)
            )
          );
          const tiles:PreparedTile[]=[];
          for(let i=0;i<regions.length;i++){
            const r=regions[i];
            const cropped=photon.crop(img,r.x1,r.y1,r.x2,r.y2);
            let tileBytes:Uint8Array;
            try{
              tileBytes=mime==='image/png'?cropped.get_bytes():cropped.get_bytes_jpeg(84);
            }finally{
              cropped.free();
            }
            const tileMime=mime==='image/png'?'image/png':'image/jpeg';
            const resized=await resizeImage(tileBytes,tileMime,{maxWidth:maxSide,maxHeight:maxSide,maxBytes:perTileBinaryCap});
            if(!resized)throw Error('semantic_batch_tile_resize_failed');
            tiles.push({
              data:resized.data,
              mimeType:resized.mimeType,
              width:resized.width,
              height:resized.height,
              tileIndex:i+1,
              tileCount:regions.length,
            });
          }
          return tiles;
        }
      }finally{
        img.free();
      }
    }
  }

  const adaptiveHighRes=detail==='standard'&&isHighResDenseImage(headerW,headerH,config);
  const singleMaxSide=adaptiveHighRes
    ?Math.min(config.high_max_side,Math.max(config.standard_max_side,1600))
    :maxSide;
  const singleBaseBytes=adaptiveHighRes
    ?Math.min(config.high_max_bytes,Math.max(config.standard_max_bytes,340*1024))
    :baseMaxBytes;
  const singleCap=Math.min(overridePerTileMaxBytes??singleBaseBytes,Math.floor(config.max_batch_bytes*0.72*0.75));
  const resized=await resizeImage(new Uint8Array(raw.buffer,raw.byteOffset,raw.byteLength),mime,{
    maxWidth:singleMaxSide,
    maxHeight:singleMaxSide,
    maxBytes:Math.max(48*1024,singleCap),
  });
  if(!resized)throw Error('semantic_batch_image_resize_failed');
  return [{
    data:resized.data,
    mimeType:resized.mimeType,
    width:resized.width,
    height:resized.height,
    tileIndex:1,
    tileCount:1,
  }];
}

export function splitTextIntoChunks(text:string,maxChunkChars:number,overlapChars=400):string[]{
  if(text.length<=maxChunkChars)return [text];
  const chunks:string[]=[];
  const stepMin=Math.max(500,maxChunkChars-overlapChars);
  let pos=0;
  while(pos<text.length){
    let end=Math.min(text.length,pos+maxChunkChars);
    if(end<text.length){
      const nl=text.lastIndexOf('\n',end);
      if(nl>pos+Math.floor(maxChunkChars*0.6))end=nl;
    }
    const piece=text.slice(pos,end).trim();
    if(piece)chunks.push(piece);
    if(end>=text.length)break;
    pos=Math.max(pos+stepMin,end-overlapChars);
  }
  return chunks.length?chunks:[text];
}

export interface ImageMeta {
  index:number; // 1-based original image index within the item
  resolvedPath:string;
  mime:string;
  dims:[number,number];
  rawBytes:number;
  imageSha:string;
  estimatedTiles:number;
  adaptiveHighRes:boolean;
  estimatedEncodedBytes:number;
}

export interface WorkUnit {
  unitId:string;
  parentId:string;
  subGroupIndex?:number;
  subGroupCount?:number;
  sharedContextId?:string;
  sharedContextText?:string;
  sharedContextBytes:number;
  textContent:string;
  textPath?:string;
  question?:string;
  images:ImageMeta[];
  cacheKey:string;
  estimatedTiles:number;
  estimatedEncodedBytes:number;
  estimatedTextBytes:number;
}

function clusterByContext<T extends {sharedContextId?:string}>(items:readonly T[]):T[]{
  const byCtx=new Map<string,T[]>();
  for(const entry of items){
    if(entry.sharedContextId){
      const arr=byCtx.get(entry.sharedContextId)||[];
      arr.push(entry);
      byCtx.set(entry.sharedContextId,arr);
    }
  }
  const ordered:T[]=[];
  const emitted=new Set<string>();
  for(const entry of items){
    if(!entry.sharedContextId){
      ordered.push(entry);
    }else if(!emitted.has(entry.sharedContextId)){
      emitted.add(entry.sharedContextId);
      ordered.push(...byCtx.get(entry.sharedContextId)!);
    }
  }
  return ordered;
}

export function packTextBatches(
  units:readonly WorkUnit[],
  prompt:string,
  config:Pick<SemanticBatchConfig,'max_text_batch_bytes'|'max_text_batch_items'>
):WorkUnit[][]{
  const ordered=clusterByContext(units);
  const baseOverhead=Buffer.byteLength(prompt,'utf8')+512;
  const batches:WorkUnit[][]=[];
  let current:WorkUnit[]=[];
  let seenCtx=new Set<string>();
  let bytes=baseOverhead;
  for(const u of ordered){
    const save=(u.sharedContextId&&seenCtx.has(u.sharedContextId))?u.sharedContextBytes:0;
    const marginal=Math.max(128,u.estimatedTextBytes-save);
    if(current.length>0&&(bytes+marginal>config.max_text_batch_bytes||current.length>=config.max_text_batch_items)){
      batches.push(current);
      current=[];
      seenCtx=new Set<string>();
      bytes=baseOverhead;
    }
    const actualSave=(u.sharedContextId&&seenCtx.has(u.sharedContextId))?u.sharedContextBytes:0;
    current.push(u);
    if(u.sharedContextId)seenCtx.add(u.sharedContextId);
    bytes+=Math.max(128,u.estimatedTextBytes-actualSave);
  }
  if(current.length)batches.push(current);
  return batches;
}

export function packMultimodalBatches(
  units:readonly WorkUnit[],
  prompt:string,
  config:Pick<SemanticBatchConfig,'max_batch_bytes'|'max_batch_images'|'max_batch_tiles'>
):WorkUnit[][]{
  const ordered=clusterByContext(units);
  const baseOverhead=Buffer.byteLength(prompt,'utf8')+1024;
  const batches:WorkUnit[][]=[];
  let current:WorkUnit[]=[];
  let seenCtx=new Set<string>();
  let bytes=baseOverhead;
  let imgs=0;
  let tiles=0;
  for(const u of ordered){
    const save=(u.sharedContextId&&seenCtx.has(u.sharedContextId))?u.sharedContextBytes:0;
    const marginal=Math.max(256,u.estimatedEncodedBytes-save);
    const exceedBytes=current.length>0&&bytes+marginal>config.max_batch_bytes;
    const exceedImgs=current.length>0&&imgs+u.images.length>config.max_batch_images;
    const exceedTiles=current.length>0&&tiles+u.estimatedTiles>config.max_batch_tiles;
    if(exceedBytes||exceedImgs||exceedTiles){
      batches.push(current);
      current=[];
      seenCtx=new Set<string>();
      bytes=baseOverhead;
      imgs=0;
      tiles=0;
    }
    const actualSave=(u.sharedContextId&&seenCtx.has(u.sharedContextId))?u.sharedContextBytes:0;
    current.push(u);
    if(u.sharedContextId)seenCtx.add(u.sharedContextId);
    bytes+=Math.max(256,u.estimatedEncodedBytes-actualSave);
    imgs+=u.images.length;
    tiles+=u.estimatedTiles;
  }
  if(current.length)batches.push(current);
  return batches;
}

export function splitImagesIntoSubGroups(
  images:readonly ImageMeta[],
  config:Pick<SemanticBatchConfig,'max_batch_bytes'|'max_batch_images'|'max_batch_tiles'>,
  textOverheadBytes:number
):ImageMeta[][]{
  const groups:ImageMeta[][]=[];
  let current:ImageMeta[]=[];
  let bytes=textOverheadBytes+1024;
  let tiles=0;
  for(const img of images){
    const exceedBytes=current.length>0&&bytes+img.estimatedEncodedBytes>config.max_batch_bytes;
    const exceedImgs=current.length>=config.max_batch_images;
    const exceedTiles=current.length>0&&tiles+img.estimatedTiles>config.max_batch_tiles;
    if(exceedBytes||exceedImgs||exceedTiles){
      groups.push(current);
      current=[];
      bytes=textOverheadBytes+1024;
      tiles=0;
    }
    current.push(img);
    bytes+=img.estimatedEncodedBytes;
    tiles+=img.estimatedTiles;
  }
  if(current.length)groups.push(current);
  return groups;
}

export interface ParsedBatchEntry {
  id:string;
  answer:string;
  needs_high_detail:boolean;
  high_detail_image_indices?:number[];
}

export function parseSemanticBatchResponse(
  rawText:string,
  expectedIds:readonly string[]
):{matched:Map<string,ParsedBatchEntry>;missing:string[];malformed:boolean}{
  const expected=new Set(expectedIds);
  const matched=new Map<string,ParsedBatchEntry>();
  const trimmed=rawText.trim();
  const candidates:string[]=[];
  for(const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)){
    if(m[1]?.trim())candidates.push(m[1].trim());
  }
  candidates.push(trimmed);
  const firstBrace=trimmed.indexOf('{'),lastBrace=trimmed.lastIndexOf('}');
  if(firstBrace>=0&&lastBrace>firstBrace)candidates.push(trimmed.slice(firstBrace,lastBrace+1));
  const firstBracket=trimmed.indexOf('['),lastBracket=trimmed.lastIndexOf(']');
  if(firstBracket>=0&&lastBracket>firstBracket)candidates.push(trimmed.slice(firstBracket,lastBracket+1));

  let parsed:any;
  for(const candidate of candidates){
    try{parsed=JSON.parse(candidate);break;}catch{}
  }
  if(parsed===undefined)return {matched,missing:[...expectedIds],malformed:true};
  const list=Array.isArray(parsed)?parsed:Array.isArray(parsed?.results)?parsed.results:null;
  if(!list)return {matched,missing:[...expectedIds],malformed:true};

  for(const entry of list){
    if(!entry||typeof entry!=='object')continue;
    const id=typeof entry.id==='string'?entry.id.trim():'';
    if(!id||!expected.has(id)||matched.has(id))continue;
    const answer=typeof entry.answer==='string'?entry.answer.trim():'';
    if(!answer)continue;
    const indices=Array.isArray(entry.high_detail_image_indices)
      ?entry.high_detail_image_indices.filter((n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=1)
      :undefined;
    matched.set(id,{
      id,
      answer,
      needs_high_detail:entry.needs_high_detail===true,
      ...(indices?.length?{high_detail_image_indices:indices}:{}),
    });
  }
  const missing=expectedIds.filter(id=>!matched.has(id));
  return {matched,missing,malformed:false};
}

export interface SemanticCacheEntry {
  answer:string;
  needs_high_detail:boolean;
  high_detail_image_indices?:number[];
  tiles:number;
  chunks?:number;
  createdAt:number;
}

export interface SemanticCache {
  get(key:string):SemanticCacheEntry|undefined;
  set(key:string,entry:SemanticCacheEntry):void;
}

export class MemorySemanticCache implements SemanticCache {
  private map=new Map<string,SemanticCacheEntry>();
  get(key:string){return this.map.get(key);}
  set(key:string,entry:SemanticCacheEntry){this.map.set(key,entry);}
}

export class DiskSemanticCache implements SemanticCache {
  readonly dir:string;
  private mem=new Map<string,SemanticCacheEntry>();
  constructor(dir:string){
    this.dir=dir;
    mkdirSync(dir,{recursive:true,mode:0o700});
  }
  get(key:string):SemanticCacheEntry|undefined{
    const hit=this.mem.get(key);
    if(hit)return hit;
    if(!/^[a-f0-9]{64}$/.test(key))return undefined;
    const file=join(this.dir,key+'.json');
    if(!existsSync(file))return undefined;
    try{
      if(lstatSync(file).isSymbolicLink())return undefined;
      const parsed=JSON.parse(readFileSync(file,'utf8'));
      if(parsed&&typeof parsed.answer==='string'){
        const entry:SemanticCacheEntry={
          answer:parsed.answer,
          needs_high_detail:parsed.needs_high_detail===true,
          high_detail_image_indices:Array.isArray(parsed.high_detail_image_indices)?parsed.high_detail_image_indices:undefined,
          tiles:Number.isSafeInteger(parsed.tiles)?parsed.tiles:0,
          chunks:Number.isSafeInteger(parsed.chunks)?parsed.chunks:undefined,
          createdAt:Number(parsed.createdAt)||0,
        };
        this.mem.set(key,entry);
        return entry;
      }
    }catch{}
    return undefined;
  }
  set(key:string,entry:SemanticCacheEntry):void{
    if(!/^[a-f0-9]{64}$/.test(key))return;
    this.mem.set(key,entry);
    try{
      const file=join(this.dir,key+'.json');
      const tmp=join(this.dir,'.'+randomUUID()+'.tmp');
      writeFileSync(tmp,JSON.stringify(entry),{mode:0o600,flag:'wx'});
      renameSync(tmp,file);
    }catch{}
  }
}

export const TEXT_BATCH_SYSTEM_PROMPT=`你是一个高精度批量文本语义提炼引擎。
输入包含一个统一提取要求、可选共享背景（=== SHARED CONTEXT context_id="<cid>" ===），以及若干按 === ITEM id="<id>" === 分隔的文本条目。

规则：
1. 逐条独立提炼，严禁将不同 id 的作者、主体、数字或结论混为一谈。
2. 忠实保留关键事实、数字、日期、作者归属、标的/主体与核心逻辑，不编造原文未提及的信息。
3. 回答精炼、信息密度高，去掉寒暄与套话；若某条无实质增量信息或不在关注范围内，简明写明“无实质增量信息”。
4. 仅输出严格合法 JSON，不要输出任何额外解释文字，格式如下：
{"results":[{"id":"<原样id>","answer":"<精炼回答>"}]}`;

export const MULTIMODAL_BATCH_SYSTEM_PROMPT=`你是一个高精度批量图文语义理解引擎。
输入包含一个统一提取要求、可选共享背景（=== SHARED CONTEXT context_id="<cid>" ===），以及若干按 === ITEM id="<id>" === 分隔的条目。每个条目给出正文/关联文本、可选专项问题以及紧随其后的 1 张或多张图片（若为长图，会自动按顺序切分为带轻微重叠的连续切片，请合并完整阅读并归入同一 id）。

规则：
1. 严格结合每条的正文/关联文本与对应图片作答，严禁将不同 id 的数字、标的或结论张冠李戴。
2. 忠实保留关键事实、数字、日期、主体名称与图表趋势；不得编造看不清的数字。若某张图片字太小、压缩模糊或高密度表格难以确认关键数字，在 answer 中说明已看清的部分并设置 "needs_high_detail": true（多图时可在 "high_detail_image_indices" 中标出看不清的图片 1-based 序号数组）。
3. 回答精炼、信息密度高，去掉寒暄与套话；若图文均无实质增量信息，直接写明“无实质增量信息”。
4. 仅输出严格合法 JSON，不要输出任何额外解释文字，格式如下：
{"results":[{"id":"<原样id>","answer":"<精炼回答>","needs_high_detail":false}]}`;

const LONG_TEXT_DISTILL_PROMPT=`你是高精度长文分块提炼助手。请根据用户的统一提取目标，从给定的长文片段中忠实提炼全部关键事实、作者/来源、时间、核心观点、具体数字与与配图相关的背景说明，去掉寒暄与重复废话，直接输出精炼中文要点（勿编造）。`;

function extractAssistantText(msg:AssistantMessage):string{
  if(!Array.isArray(msg.content))return '';
  return msg.content
    .filter((b:any)=>b&&b.type==='text'&&typeof b.text==='string')
    .map((b:any)=>b.text)
    .join('\n')
    .trim();
}

function isParentAborted(parentSignal?:AbortSignal):boolean{
  return Boolean(parentSignal?.aborted);
}

function safeShortError(error:unknown):string{
  const msg=String((error as Error)?.message||error||'semantic_batch_failed').replace(/\s+/g,' ').trim();
  return msg.slice(0,200);
}

async function sleepWithSignal(ms:number,signal?:AbortSignal):Promise<void>{
  if(ms<=0)return;
  if(signal?.aborted)throw Error('aborted');
  await new Promise<void>((resolvePromise,rejectPromise)=>{
    const onAbort=()=>{clearTimeout(timer);rejectPromise(Error('aborted'));};
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',onAbort);resolvePromise();},ms);
    signal?.addEventListener('abort',onAbort,{once:true});
  });
}

function isInsideRoot(target:string,root:string):boolean{
  const realRoot=realpathSync(resolve(root));
  const resolved=resolve(target);
  return resolved===realRoot||resolved.startsWith(realRoot+sep);
}

function resolveSafeOutputPath(target:string,cwd:string):string{
  const root=realpathSync(resolve(process.env.BERNARD_RUN_ROOT||cwd));
  const resolved=isAbsolute(target)?resolve(target):resolve(cwd,target);
  const parent=dirname(resolved);
  if(!resolved.startsWith(root+sep))throw Error('semantic_batch_output_outside_root: output_path 必须位于当前工作目录或实例目录内。');
  if(existsSync(resolved)&&lstatSync(resolved).isSymbolicLink())throw Error('semantic_batch_output_symlink');
  mkdirSync(parent,{recursive:true,mode:0o700});
  const realParent=realpathSync(parent);
  if(realParent!==root&&!realParent.startsWith(root+sep))throw Error('semantic_batch_output_outside_root');
  return resolved;
}

function writeAtomicJson(file:string,data:unknown):void{
  const tmp=join(dirname(file),'.'+randomUUID()+'.tmp');
  writeFileSync(tmp,JSON.stringify(data,null,2)+'\n',{mode:0o600,flag:'wx'});
  renameSync(tmp,file);
}

export interface SemanticExecutionDeps {
  cwd:string;
  model:Model<Api>;
  config:SemanticBatchConfig;
  cache:SemanticCache;
  complete:(model:Model<Api>,context:Context,options:{reasoning?:ThinkingLevel;signal?:AbortSignal})=>Promise<AssistantMessage>;
  signal?:AbortSignal;
  onProgress?:(message:string)=>void;
}

export async function runSemanticBatch(rawInput:SemanticBatchInput,deps:SemanticExecutionDeps):Promise<SemanticBatchOutput>{
  const started=Date.now();
  const {config,model,cwd,cache,signal,onProgress}=deps;
  const input=resolveSemanticInput(rawInput,cwd,config);
  validateSemanticInput(input,config);

  const hasAnyImages=input.items.some(it=>Array.isArray(it.images)&&it.images.length>0);
  if(hasAnyImages&&(!Array.isArray(model.input)||!model.input.includes('image'))){
    throw Error(`semantic_batch_model_no_image_input: 当前模型 ${model.provider}/${model.id} 不支持图片输入。`);
  }

  const prompt=input.prompt;
  const detail:SemanticDetail=input.detail;
  const effectiveAutoHighMax=detail==='standard'?(input.auto_high_detail_max??config.auto_high_detail_max):0;
  const modelKey=`${model.provider}/${model.id}`;
  const reasoning:ThinkingLevel|undefined=config.thinking==='off'?undefined:config.thinking;
  const explicitOutputPath=input.output_path?resolveSafeOutputPath(input.output_path,cwd):undefined;

  const contextsMap=new Map<string,string>();
  for(const [k,v] of Object.entries(input.contexts)){
    const trimmed=v.trim();
    if(trimmed)contextsMap.set(k.trim(),trimmed);
  }

  let modelCalls=0;
  let uploadedImageBytes=0;
  let cachedCount=0;
  let dedupedInCall=0;
  let chunkedLongTexts=0;
  let splitMultiImageItems=0;
  let slicedLongImages=0;
  let adaptiveHighResImages=0;
  let autoHighDetailUpgraded=0;
  let textItemsCount=0;
  let multimodalItemsCount=0;
  let totalImagesCount=0;

  async function callSimpleWithRetry(
    systemPrompt:string,
    userContent:UserMessage['content'],
    maxRetries=config.max_retries,
    attempt=0
  ):Promise<string>{
    if(signal?.aborted)throw Error('aborted');
    modelCalls++;
    const timeoutController=new AbortController();
    const timer=setTimeout(()=>timeoutController.abort(Error('semantic_batch_timeout')),config.request_timeout_ms);
    const combinedSignal=signal?AbortSignal.any([signal,timeoutController.signal]):timeoutController.signal;
    try{
      const resp=await deps.complete(model,{systemPrompt,messages:[{role:'user',content:userContent,timestamp:Date.now()}]},{reasoning,signal:combinedSignal});
      if(isParentAborted(signal))throw Error('aborted');
      if(timeoutController.signal.aborted)throw Error('semantic_batch_timeout');
      if(resp.stopReason==='error'||resp.stopReason==='aborted'){
        throw Error(resp.errorMessage||`model_${resp.stopReason}`);
      }
      return extractAssistantText(resp);
    }catch(error){
      if(isParentAborted(signal))throw Error('aborted');
      const normalizedError=timeoutController.signal.aborted?Error('semantic_batch_timeout'):error;
      if(attempt<maxRetries){
        await sleepWithSignal(Math.min(4000,800*(attempt+1)),signal);
        return callSimpleWithRetry(systemPrompt,userContent,maxRetries,attempt+1);
      }
      throw normalizedError;
    }finally{
      clearTimeout(timer);
    }
  }

  const distillInflight=new Map<string,Promise<{distilled:string;chunks:number}>>();
  async function distillLongText(fullText:string,question?:string):Promise<{distilled:string;chunks:number}>{
    const textSha=createHash('sha256').update(fullText).digest('hex');
    const distillKey=createHash('sha256').update(JSON.stringify({
      v:2,kind:'long_text_distill',textSha,prompt,question:question??'',modelKey,thinking:config.thinking,
    })).digest('hex');
    const hit=cache.get(distillKey);
    if(hit){
      return {distilled:hit.answer,chunks:hit.chunks??2};
    }
    const existing=distillInflight.get(distillKey);
    if(existing)return existing;
    const job=(async()=>{
      const chunks=splitTextIntoChunks(fullText,config.max_chunk_text_chars);
      chunkedLongTexts++;
      const partials:string[]=new Array(chunks.length);
      let next=0;
      const workers=Array.from({length:Math.min(config.concurrency,chunks.length)},async()=>{
        for(;;){
          if(signal?.aborted)throw Error('aborted');
          const idx=next++;
          if(idx>=chunks.length)return;
          const msg=`[统一提取要求]\n${prompt}${question?`\n[专项问题]\n${question}`:''}\n\n[长文第 ${idx+1}/${chunks.length} 段]\n${chunks[idx]}`;
          partials[idx]=await callSimpleWithRetry(LONG_TEXT_DISTILL_PROMPT,[{type:'text',text:msg}]);
        }
      });
      await Promise.all(workers);
      const merged=partials.map((p,i)=>`[片段 ${i+1}/${chunks.length}]\n${p}`).join('\n\n');
      cache.set(distillKey,{answer:merged,needs_high_detail:false,tiles:0,chunks:chunks.length,createdAt:Date.now()});
      return {distilled:merged,chunks:chunks.length};
    })();
    distillInflight.set(distillKey,job);
    try{return await job;}finally{distillInflight.delete(distillKey);}
  }

  const makeCacheKey=(
    kind:'text'|'mm',
    textSha:string,
    sharedContextText:string|undefined,
    question:string|undefined,
    imageShas:readonly string[],
    d:SemanticDetail,
    subTag=''
  )=>createHash('sha256').update(JSON.stringify({
    v:2,kind,textSha,prompt,sharedContext:sharedContextText??'',question:question??'',imageShas,detail:d,subTag,modelKey,thinking:config.thinking,
  })).digest('hex');

  const resultsById=new Map<string,SemanticItemResult>();
  const textUnitsByKey=new Map<string,WorkUnit>();
  const textAliases=new Map<string,string[]>();
  const mmUnitsByKey=new Map<string,WorkUnit>();
  const mmAliases=new Map<string,string[]>();
  // Track multi-image split parent items so sub-groups merge cleanly back into parentId.
  interface SplitParentTracker {
    parentId:string;
    parentCacheKey:string;
    imageCount:number;
    totalTiles:number;
    chunks?:number;
    subUnits:{unitId:string;subIndex:number;subCount:number;unit:WorkUnit}[];
    subResults:Map<number,SemanticItemResult>;
  }
  const splitParents=new Map<string,SplitParentTracker>();
  const singleMmMetaById=new Map<string,WorkUnit>();
  const longTextTasks:Array<() => Promise<void>>=[];

  const maxSide=detail==='high'?config.high_max_side:config.standard_max_side;
  const estPerTileBinary=detail==='high'?Math.min(config.high_max_bytes,280*1024):Math.min(config.standard_max_bytes,150*1024);

  // Phase 1: Scan metadata, resolve disk texts/images, check caches, and classify into tracks.
  for(const rawItem of input.items){
    if(signal?.aborted)throw Error('aborted');
    const id=rawItem.id.trim();
    const sharedContextId=rawItem.context_id?.trim()||undefined;
    const sharedContextText=sharedContextId?contextsMap.get(sharedContextId):undefined;
    const sharedContextBytes=Buffer.byteLength(sharedContextText||'','utf8');
    const question=rawItem.question?.trim()||undefined;
    const rawImages=rawItem.images||[];

    try{
      let textContent=rawItem.text?.trim()||'';
      let resolvedTextPath:string|undefined;
      if(rawItem.text_path){
        resolvedTextPath=isAbsolute(rawItem.text_path.trim())
          ?resolve(rawItem.text_path.trim())
          :resolve(input.baseDir,rawItem.text_path.trim());
        const fileText=boundedRead(resolvedTextPath,config.max_text_file_bytes).toString('utf8').trim();
        textContent=textContent?(fileText?`${fileText}\n\n${textContent}`:textContent):fileText;
      }
      const textSha=createHash('sha256').update(textContent).digest('hex');

      // Pure-text item
      if(rawImages.length===0){
        textItemsCount++;
        const cacheKey=makeCacheKey('text',textSha,sharedContextText,question,[],detail);
        const hit=cache.get(cacheKey);
        if(hit){
          cachedCount++;
          resultsById.set(id,{id,status:'ok',kind:'text',answer:hit.answer,chunks:hit.chunks,cached:true});
          continue;
        }
        if(textContent.length>config.max_chunk_text_chars){
          longTextTasks.push(async()=>{
            try{
              const {distilled,chunks}=await distillLongText(textContent,question);
              cache.set(cacheKey,{answer:distilled,needs_high_detail:false,tiles:0,chunks,createdAt:Date.now()});
              resultsById.set(id,{id,status:'ok',kind:'text',answer:distilled,chunks,cached:false});
            }catch(error){
              resultsById.set(id,{id,status:'error',kind:'text',error:safeShortError(error)});
            }
          });
          continue;
        }
        if(textUnitsByKey.has(cacheKey)){
          dedupedInCall++;
          const arr=textAliases.get(cacheKey)||[];
          arr.push(id);
          textAliases.set(cacheKey,arr);
          continue;
        }
        const estimatedTextBytes=sharedContextBytes+Buffer.byteLength(textContent,'utf8')+Buffer.byteLength(question||'','utf8')+256;
        textUnitsByKey.set(cacheKey,{
          unitId:id,
          parentId:id,
          sharedContextId,
          sharedContextText,
          sharedContextBytes,
          textContent,
          textPath:resolvedTextPath,
          question,
          images:[],
          cacheKey,
          estimatedTiles:0,
          estimatedEncodedBytes:estimatedTextBytes,
          estimatedTextBytes,
        });
        continue;
      }

      // Multimodal item (1 or more images)
      multimodalItemsCount++;
      totalImagesCount+=rawImages.length;
      const imageMetas:ImageMeta[]=[];
      for(let imgIdx=0;imgIdx<rawImages.length;imgIdx++){
        const imgSpec=rawImages[imgIdx].trim();
        const resolvedImg=isAbsolute(imgSpec)?resolve(imgSpec):resolve(input.baseDir,imgSpec);
        const raw=boundedRead(resolvedImg,config.max_source_bytes);
        const mime=detectMime(raw);
        if(!mime)throw Error(`semantic_batch_image_format_unsupported: ${basename(resolvedImg)}`);
        const dims=imageDimensions(raw,mime);
        if(dims[0]<1||dims[1]<1||dims[0]>config.max_source_dimension||dims[1]>config.max_source_dimension||dims[0]*dims[1]>config.max_source_pixels){
          throw Error(`semantic_batch_image_dimensions_budget: ${basename(resolvedImg)} (${dims[0]}x${dims[1]})`);
        }
        const imageSha=createHash('sha256').update(mime).update('\0').update(raw).digest('hex');
        const regions=computeTileRegions(dims[0],dims[1],{
          longAspectRatio:config.long_aspect_ratio,
          maxTiles:config.max_tiles_per_image,
          overlapRatio:config.tile_overlap_ratio,
          targetMaxSide:maxSide,
        });
        const adaptiveHighRes=detail==='standard'&&regions.length===1&&isHighResDenseImage(dims[0],dims[1],config);
        const perTileEst=adaptiveHighRes
          ?Math.min(config.high_max_bytes,Math.max(estPerTileBinary,240*1024),raw.length)
          :(regions.length===1?Math.min(estPerTileBinary,raw.length):estPerTileBinary);
        imageMetas.push({
          index:imgIdx+1,
          resolvedPath:resolvedImg,
          mime,
          dims,
          rawBytes:raw.length,
          imageSha,
          estimatedTiles:regions.length,
          adaptiveHighRes,
          estimatedEncodedBytes:regions.length*Math.ceil(perTileEst/3)*4,
        });
      }

      const imageShas=imageMetas.map(m=>m.imageSha);
      const totalTiles=imageMetas.reduce((s,m)=>s+m.estimatedTiles,0);
      const itemCacheKey=makeCacheKey('mm',textSha,sharedContextText,question,imageShas,detail);
      const itemHit=cache.get(itemCacheKey);
      if(itemHit){
        cachedCount++;
        resultsById.set(id,{
          id,
          status:'ok',
          kind:'multimodal',
          answer:itemHit.answer,
          needs_high_detail:itemHit.needs_high_detail||undefined,
          detail_used:detail,
          image_count:imageMetas.length,
          tiles:itemHit.tiles,
          chunks:itemHit.chunks,
          cached:true,
        });
        // Keep metadata in case auto_high_detail_max wants to upgrade cached standard result.
        singleMmMetaById.set(id,{
          unitId:id,parentId:id,sharedContextId,sharedContextText,sharedContextBytes,textContent,textPath:resolvedTextPath,question,
          images:imageMetas,cacheKey:itemCacheKey,estimatedTiles:totalTiles,
          estimatedEncodedBytes:imageMetas.reduce((s,m)=>s+m.estimatedEncodedBytes,0)+sharedContextBytes+Buffer.byteLength(textContent,'utf8')+256,
          estimatedTextBytes:sharedContextBytes+Buffer.byteLength(textContent,'utf8')+256,
        });
        continue;
      }

      // If this multimodal item has an ultra-long text (> max_chunk_text_chars), distill text first before packing with images.
      const registerMmItem=(effectiveText:string,chunksCount?:number)=>{
        for(const im of imageMetas){
          if(im.estimatedTiles>1)slicedLongImages++;
          if(im.adaptiveHighRes)adaptiveHighResImages++;
        }
        const textBytes=sharedContextBytes+Buffer.byteLength(effectiveText,'utf8')+Buffer.byteLength(question||'','utf8')+256;
        const imagesEncodedBytes=imageMetas.reduce((s,m)=>s+m.estimatedEncodedBytes,0);
        const needsSplit=
          imageMetas.length>config.max_batch_images||
          totalTiles>config.max_batch_tiles||
          (imageMetas.length>1&&textBytes+imagesEncodedBytes>config.max_batch_bytes);

        if(!needsSplit){
          if(mmUnitsByKey.has(itemCacheKey)){
            dedupedInCall++;
            const arr=mmAliases.get(itemCacheKey)||[];
            arr.push(id);
            mmAliases.set(itemCacheKey,arr);
            return;
          }
          const unit:WorkUnit={
            unitId:id,
            parentId:id,
            sharedContextId,
            sharedContextText,
            sharedContextBytes,
            textContent:effectiveText,
            textPath:resolvedTextPath,
            question,
            images:imageMetas,
            cacheKey:itemCacheKey,
            estimatedTiles:totalTiles,
            estimatedEncodedBytes:textBytes+imagesEncodedBytes,
            estimatedTextBytes:textBytes,
          };
          mmUnitsByKey.set(itemCacheKey,unit);
          singleMmMetaById.set(id,unit);
          return;
        }

        // Giant multi-image item: split images into sub-groups and merge back into parentId transparently.
        splitMultiImageItems++;
        const groups=splitImagesIntoSubGroups(imageMetas,config,textBytes);
        const tracker:SplitParentTracker={
          parentId:id,
          parentCacheKey:itemCacheKey,
          imageCount:imageMetas.length,
          totalTiles,
          chunks:chunksCount,
          subUnits:[],
          subResults:new Map(),
        };
        for(let g=0;g<groups.length;g++){
          const grp=groups[g];
          const subId=`${id}__part_${g+1}_of_${groups.length}`;
          const grpShas=grp.map(m=>m.imageSha);
          const subKey=makeCacheKey('mm',textSha,sharedContextText,question,grpShas,detail,`part_${g+1}_${groups.length}`);
          const unit:WorkUnit={
            unitId:subId,
            parentId:id,
            subGroupIndex:g+1,
            subGroupCount:groups.length,
            sharedContextId,
            sharedContextText,
            sharedContextBytes,
            textContent:effectiveText,
            textPath:resolvedTextPath,
            question,
            images:grp,
            cacheKey:subKey,
            estimatedTiles:grp.reduce((s,m)=>s+m.estimatedTiles,0),
            estimatedEncodedBytes:textBytes+grp.reduce((s,m)=>s+m.estimatedEncodedBytes,0),
            estimatedTextBytes:textBytes,
          };
          tracker.subUnits.push({unitId:subId,subIndex:g+1,subCount:groups.length,unit});
          const subHit=cache.get(subKey);
          if(subHit){
            cachedCount++;
            tracker.subResults.set(g+1,{
              id,
              status:'ok',
              kind:'multimodal',
              answer:subHit.answer,
              needs_high_detail:subHit.needs_high_detail||undefined,
              detail_used:detail,
              image_count:grp.length,
              tiles:subHit.tiles,
              cached:true,
            });
          }else{
            mmUnitsByKey.set(subKey,unit);
          }
        }
        splitParents.set(id,tracker);
      };

      if(textContent.length>config.max_chunk_text_chars){
        longTextTasks.push(async()=>{
          try{
            const {distilled,chunks}=await distillLongText(textContent,question);
            registerMmItem(distilled,chunks);
          }catch(error){
            resultsById.set(id,{id,status:'error',kind:'multimodal',error:safeShortError(error)});
          }
        });
      }else{
        registerMmItem(textContent);
      }
    }catch(error){
      resultsById.set(id,{id,status:'error',error:safeShortError(error)});
    }
  }

  // Execute any long-text chunk distillations first (bounded concurrency) so their multimodal units join Phase 2.
  if(longTextTasks.length){
    let idx=0;
    const workers=Array.from({length:Math.min(config.concurrency,longTextTasks.length)},async()=>{
      for(;;){
        if(signal?.aborted)throw Error('aborted');
        const i=idx++;
        if(i>=longTextTasks.length)return;
        await longTextTasks[i]();
      }
    });
    await Promise.all(workers);
  }

  const textBatches=packTextBatches([...textUnitsByKey.values()],prompt,config);
  const mmBatches=packMultimodalBatches([...mmUnitsByKey.values()],prompt,config);
  let totalTextBatches=textBatches.length;
  let totalMmBatches=mmBatches.length;
  let completedWorkBatches=0;
  const initialTotalBatches=textBatches.length+mmBatches.length;

  function recordTextUnitResult(unit:WorkUnit,res:SemanticItemResult){
    resultsById.set(unit.parentId,res);
    const aliases=textAliases.get(unit.cacheKey);
    if(aliases){
      for(const aliasId of aliases)resultsById.set(aliasId,{...res,id:aliasId});
    }
  }

  function recordMmUnitResult(
    unit:WorkUnit,
    res:SemanticItemResult,
    aliasMap:Map<string,string[]>,
    preserveExistingOnError:boolean
  ):boolean{
    if(preserveExistingOnError&&res.status==='error')return false;
    if(unit.subGroupIndex&&unit.subGroupCount){
      const tracker=splitParents.get(unit.parentId);
      if(tracker)tracker.subResults.set(unit.subGroupIndex,res);
      return res.status==='ok';
    }
    resultsById.set(unit.parentId,res);
    const aliases=aliasMap.get(unit.cacheKey);
    if(aliases){
      for(const aliasId of aliases)resultsById.set(aliasId,{...res,id:aliasId});
    }
    return res.status==='ok';
  }

  async function runTextBatchCall(batch:WorkUnit[],attempt:number):Promise<void>{
    if(signal?.aborted)throw Error('aborted');
    const content:UserMessage['content']=[
      {type:'text',text:`[统一提取要求]\n${prompt}\n\n本批共 ${batch.length} 条文本，请严格按 id 返回 JSON。`},
    ];
    const ctxCounts=new Map<string,number>();
    const ctxTexts=new Map<string,string>();
    for(const u of batch){
      if(u.sharedContextId&&u.sharedContextText){
        ctxCounts.set(u.sharedContextId,(ctxCounts.get(u.sharedContextId)||0)+1);
        ctxTexts.set(u.sharedContextId,u.sharedContextText);
      }
    }
    const hoisted=new Set<string>();
    for(const [cid,cnt] of ctxCounts){
      if(cnt>=2){
        hoisted.add(cid);
        content.push({type:'text',text:`\n=== SHARED CONTEXT context_id="${cid}" ===\n${ctxTexts.get(cid)}`});
      }
    }
    for(const u of batch){
      const lines=[`\n=== ITEM id="${u.unitId}" ===`];
      if(u.sharedContextId&&u.sharedContextText){
        if(hoisted.has(u.sharedContextId))lines.push(`[共享背景引用: context_id="${u.sharedContextId}"]`);
        else lines.push(`[关联背景 (${u.sharedContextId})]\n${u.sharedContextText}`);
      }
      if(u.textContent)lines.push(`[正文]\n${u.textContent}`);
      if(u.question)lines.push(`[专项问题]\n${u.question}`);
      content.push({type:'text',text:lines.join('\n')});
    }

    let text:string;
    try{
      // Multi-item batches halve immediately on failure instead of retrying an oversized payload.
      text=await callSimpleWithRetry(TEXT_BATCH_SYSTEM_PROMPT,content,batch.length>1?0:config.max_retries);
    }catch(error){
      if(isParentAborted(signal))throw Error('aborted');
      if(batch.length>1){
        const mid=Math.ceil(batch.length/2);
        await runTextBatchCall(batch.slice(0,mid),attempt);
        await runTextBatchCall(batch.slice(mid),attempt);
        return;
      }
      recordTextUnitResult(batch[0],{id:batch[0].parentId,status:'error',kind:'text',error:safeShortError(error)});
      return;
    }

    const expectedIds=batch.map(u=>u.unitId);
    const parsed=parseSemanticBatchResponse(text,expectedIds);
    for(const u of batch){
      const hit=parsed.matched.get(u.unitId);
      if(hit){
        cache.set(u.cacheKey,{answer:hit.answer,needs_high_detail:false,tiles:0,createdAt:Date.now()});
        recordTextUnitResult(u,{id:u.parentId,status:'ok',kind:'text',answer:hit.answer,cached:false});
      }
    }
    if(parsed.missing.length){
      const missing=batch.filter(u=>parsed.missing.includes(u.unitId));
      if(missing.length<batch.length&&attempt<config.max_retries){
        await runTextBatchCall(missing,attempt+1);
        return;
      }
      if(missing.length>1){
        const mid=Math.ceil(missing.length/2);
        await runTextBatchCall(missing.slice(0,mid),attempt);
        await runTextBatchCall(missing.slice(mid),attempt);
        return;
      }
      if(attempt<config.max_retries){
        await sleepWithSignal(500*(attempt+1),signal);
        await runTextBatchCall(missing,attempt+1);
        return;
      }
      for(const u of missing){
        if(batch.length===1&&text&&parsed.malformed){
          cache.set(u.cacheKey,{answer:text,needs_high_detail:false,tiles:0,createdAt:Date.now()});
          recordTextUnitResult(u,{id:u.parentId,status:'ok',kind:'text',answer:text,cached:false});
        }else{
          recordTextUnitResult(u,{id:u.parentId,status:'error',kind:'text',error:'semantic_batch_missing_item_response'});
        }
      }
    }
  }

  async function executeMultimodalBatch(
    batch:WorkUnit[],
    passDetail:SemanticDetail,
    aliasMap:Map<string,string[]>,
    preserveExistingOnError:boolean
  ):Promise<number>{
    if(signal?.aborted)throw Error('aborted');
    const prepared=new Map<string,Array<{meta:ImageMeta;tiles:PreparedTile[]}>>();
    const ready:WorkUnit[]=[];
    const totalBatchTiles=Math.max(1,batch.reduce((s,u)=>s+u.estimatedTiles,0));
    const perTileBudget=Math.max(64*1024,Math.floor((config.max_batch_bytes*0.72*0.75)/totalBatchTiles));
    const tilesBySha=new Map<string,PreparedTile[]>();

    for(const u of batch){
      try{
        const imgList:Array<{meta:ImageMeta;tiles:PreparedTile[]}>=[];
        for(const meta of u.images){
          let tiles=tilesBySha.get(meta.imageSha);
          if(!tiles){
            const raw=boundedRead(meta.resolvedPath,config.max_source_bytes);
            const cap=passDetail==='high'
              ?config.high_max_bytes
              :(meta.adaptiveHighRes
                ?Math.min(config.high_max_bytes,Math.max(config.standard_max_bytes,340*1024))
                :config.standard_max_bytes);
            tiles=await prepareImageTiles(raw,meta.mime,meta.dims,passDetail,config,Math.min(cap,perTileBudget));
            tilesBySha.set(meta.imageSha,tiles);
          }
          imgList.push({meta,tiles});
        }
        prepared.set(u.unitId,imgList);
        ready.push(u);
      }catch(error){
        recordMmUnitResult(u,{id:u.parentId,status:'error',kind:'multimodal',error:safeShortError(error)},aliasMap,preserveExistingOnError);
      }
    }

    let okInBatch=0;
    async function callMmSubBatch(subBatch:WorkUnit[],attempt:number):Promise<void>{
      if(signal?.aborted)throw Error('aborted');
      const content:UserMessage['content']=[
        {type:'text',text:`[统一提取要求]\n${prompt}\n\n本批共 ${subBatch.length} 项，请严格按 id 返回 JSON。`},
      ];
      const ctxCounts=new Map<string,number>();
      const ctxTexts=new Map<string,string>();
      for(const u of subBatch){
        if(u.sharedContextId&&u.sharedContextText){
          ctxCounts.set(u.sharedContextId,(ctxCounts.get(u.sharedContextId)||0)+1);
          ctxTexts.set(u.sharedContextId,u.sharedContextText);
        }
      }
      const hoisted=new Set<string>();
      for(const [cid,cnt] of ctxCounts){
        if(cnt>=2){
          hoisted.add(cid);
          content.push({type:'text',text:`\n=== SHARED CONTEXT context_id="${cid}" ===\n${ctxTexts.get(cid)}`});
        }
      }
      let batchImgBytes=0;
      for(const u of subBatch){
        const imgEntries=prepared.get(u.unitId)!;
        const lines=[`\n=== ITEM id="${u.unitId}" ===`];
        if(u.subGroupIndex&&u.subGroupCount){
          lines.push(`[本条为同一文档配图的第 ${u.subGroupIndex}/${u.subGroupCount} 组，请结合正文提取本组图片核心信息]`);
        }
        if(u.sharedContextId&&u.sharedContextText){
          if(hoisted.has(u.sharedContextId))lines.push(`[共享背景引用: context_id="${u.sharedContextId}"]`);
          else lines.push(`[关联背景 (${u.sharedContextId})]\n${u.sharedContextText}`);
        }
        if(u.textContent)lines.push(`[正文/关联文本]\n${u.textContent}`);
        if(u.question)lines.push(`[专项问题]\n${u.question}`);
        content.push({type:'text',text:lines.join('\n')});

        for(const {meta,tiles} of imgEntries){
          if(imgEntries.length>1||tiles.length>1){
            const sliceNote=tiles.length>1?`（长图自动切分为 ${tiles.length} 张重叠切片，请合并理解）`:'';
            content.push({type:'text',text:`[ITEM ${u.unitId} 图片 #${meta.index}${sliceNote}]`});
          }
          for(const tile of tiles){
            if(tiles.length>1){
              content.push({type:'text',text:`[图片 #${meta.index} 切片 ${tile.tileIndex}/${tile.tileCount} (${tile.width}x${tile.height})]`});
            }
            batchImgBytes+=Buffer.byteLength(tile.data,'utf8');
            content.push({type:'image',data:tile.data,mimeType:tile.mimeType});
          }
        }
      }
      uploadedImageBytes+=batchImgBytes;

      let text:string;
      try{
        // Multi-item batches halve immediately on failure instead of retrying an oversized payload.
        text=await callSimpleWithRetry(MULTIMODAL_BATCH_SYSTEM_PROMPT,content,subBatch.length>1?0:config.max_retries);
      }catch(error){
        if(isParentAborted(signal))throw Error('aborted');
        if(subBatch.length>1){
          const mid=Math.ceil(subBatch.length/2);
          await callMmSubBatch(subBatch.slice(0,mid),attempt);
          await callMmSubBatch(subBatch.slice(mid),attempt);
          return;
        }
        recordMmUnitResult(subBatch[0],{id:subBatch[0].parentId,status:'error',kind:'multimodal',error:safeShortError(error)},aliasMap,preserveExistingOnError);
        return;
      }

      const expectedIds=subBatch.map(u=>u.unitId);
      const parsed=parseSemanticBatchResponse(text,expectedIds);
      for(const u of subBatch){
        const hit=parsed.matched.get(u.unitId);
        if(hit){
          const tileCount=prepared.get(u.unitId)!.reduce((s,e)=>s+e.tiles.length,0);
          cache.set(u.cacheKey,{
            answer:hit.answer,
            needs_high_detail:hit.needs_high_detail,
            high_detail_image_indices:hit.high_detail_image_indices,
            tiles:tileCount,
            createdAt:Date.now(),
          });
          if(recordMmUnitResult(u,{
            id:u.parentId,
            status:'ok',
            kind:'multimodal',
            answer:hit.answer,
            needs_high_detail:hit.needs_high_detail||undefined,
            detail_used:passDetail,
            image_count:u.images.length,
            tiles:tileCount,
            cached:false,
          },aliasMap,preserveExistingOnError)){
            okInBatch++;
          }
        }
      }

      if(parsed.missing.length){
        const missing=subBatch.filter(u=>parsed.missing.includes(u.unitId));
        if(missing.length<subBatch.length&&attempt<config.max_retries){
          await callMmSubBatch(missing,attempt+1);
          return;
        }
        if(missing.length>1){
          const mid=Math.ceil(missing.length/2);
          await callMmSubBatch(missing.slice(0,mid),attempt);
          await callMmSubBatch(missing.slice(mid),attempt);
          return;
        }
        if(attempt<config.max_retries){
          await sleepWithSignal(500*(attempt+1),signal);
          await callMmSubBatch(missing,attempt+1);
          return;
        }
        for(const u of missing){
          if(subBatch.length===1&&text&&parsed.malformed){
            const tileCount=prepared.get(u.unitId)!.reduce((s,e)=>s+e.tiles.length,0);
            cache.set(u.cacheKey,{answer:text,needs_high_detail:false,tiles:tileCount,createdAt:Date.now()});
            if(recordMmUnitResult(u,{
              id:u.parentId,status:'ok',kind:'multimodal',answer:text,detail_used:passDetail,image_count:u.images.length,tiles:tileCount,cached:false,
            },aliasMap,preserveExistingOnError)){
              okInBatch++;
            }
          }else{
            recordMmUnitResult(u,{id:u.parentId,status:'error',kind:'multimodal',error:'semantic_batch_missing_item_response'},aliasMap,preserveExistingOnError);
          }
        }
      }
    }

    if(ready.length){
      await callMmSubBatch(ready,0);
    }
    prepared.clear();
    tilesBySha.clear();
    return okInBatch;
  }

  // Phase 2: Run all pure-text and multimodal batches through one shared bounded concurrency pool.
  const workQueue:Array<() => Promise<void>>=[
    ...textBatches.map(batch=>async()=>{
      await runTextBatchCall(batch,0);
      completedWorkBatches++;
      onProgress?.(`批量语义处理进度：${completedWorkBatches}/${initialTotalBatches} 批（缓存命中 ${cachedCount}，共 ${input.items.length} 项）`);
    }),
    ...mmBatches.map(batch=>async()=>{
      await executeMultimodalBatch(batch,detail,mmAliases,false);
      completedWorkBatches++;
      onProgress?.(`批量语义处理进度：${completedWorkBatches}/${initialTotalBatches} 批（缓存命中 ${cachedCount}，共 ${input.items.length} 项）`);
    }),
  ];

  if(workQueue.length){
    let next=0;
    const workers=Array.from({length:Math.min(config.concurrency,workQueue.length)},async()=>{
      for(;;){
        if(signal?.aborted)throw Error('aborted');
        const idx=next++;
        if(idx>=workQueue.length)return;
        await workQueue[idx]();
      }
    });
    await Promise.all(workers);
  }

  // Merge split multi-image parent items cleanly back into single parent results.
  for(const [parentId,tracker] of splitParents){
    const parts:string[]=[];
    let anyHigh=false;
    const errors:string[]=[];
    for(let g=1;g<=tracker.subUnits.length;g++){
      const r=tracker.subResults.get(g);
      if(r?.status==='ok'&&r.answer){
        parts.push(`[配图组 ${g}/${tracker.subUnits.length}] ${r.answer}`);
        if(r.needs_high_detail)anyHigh=true;
      }else{
        errors.push(`组${g}:${r?.error||'missing'}`);
      }
    }
    if(parts.length){
      const mergedAnswer=errors.length?`${parts.join('\n')}\n[部分配图组失败：${errors.join('; ')}]`:parts.join('\n');
      if(!errors.length){
        cache.set(tracker.parentCacheKey,{
          answer:mergedAnswer,
          needs_high_detail:anyHigh,
          tiles:tracker.totalTiles,
          chunks:tracker.chunks,
          createdAt:Date.now(),
        });
      }
      resultsById.set(parentId,{
        id:parentId,
        status:'ok',
        kind:'multimodal',
        answer:mergedAnswer,
        needs_high_detail:anyHigh||undefined,
        detail_used:detail,
        image_count:tracker.imageCount,
        tiles:tracker.totalTiles,
        chunks:tracker.chunks,
        cached:false,
      });
    }else{
      resultsById.set(parentId,{id:parentId,status:'error',kind:'multimodal',error:errors.join('; ')||'semantic_batch_split_failed'});
    }
  }

  // Phase 3: Optional in-tool automatic high-detail recheck for items flagged needs_high_detail.
  if(effectiveAutoHighMax>0&&!signal?.aborted){
    const highUnitsByKey=new Map<string,WorkUnit>();
    const highAliases=new Map<string,string[]>();
    let selected=0;
    const highEstBinary=Math.min(config.high_max_bytes,280*1024);

    for(const rawItem of input.items){
      if(selected>=effectiveAutoHighMax)break;
      const id=rawItem.id.trim();
      const cur=resultsById.get(id);
      const meta=singleMmMetaById.get(id);
      if(!cur||cur.status!=='ok'||!cur.needs_high_detail||!meta)continue;
      const textSha=createHash('sha256').update(meta.textContent).digest('hex');
      const highKey=makeCacheKey('mm',textSha,meta.sharedContextText,meta.question,meta.images.map(m=>m.imageSha),'high');
      const highHit=cache.get(highKey);
      if(highHit){
        cachedCount++;
        autoHighDetailUpgraded++;
        selected++;
        resultsById.set(id,{
          id,
          status:'ok',
          kind:'multimodal',
          answer:highHit.answer,
          needs_high_detail:highHit.needs_high_detail||undefined,
          detail_used:'high',
          image_count:meta.images.length,
          tiles:highHit.tiles,
          cached:true,
        });
        continue;
      }
      if(highUnitsByKey.has(highKey)){
        const arr=highAliases.get(highKey)||[];
        arr.push(id);
        highAliases.set(highKey,arr);
        continue;
      }
      selected++;
      const highImages=meta.images.map(im=>{
        const regs=computeTileRegions(im.dims[0],im.dims[1],{
          longAspectRatio:config.long_aspect_ratio,
          maxTiles:config.max_tiles_per_image,
          overlapRatio:config.tile_overlap_ratio,
          targetMaxSide:config.high_max_side,
        });
        const estBin=regs.length===1?Math.min(highEstBinary,im.rawBytes):highEstBinary;
        return {...im,estimatedTiles:regs.length,adaptiveHighRes:false,estimatedEncodedBytes:regs.length*Math.ceil(estBin/3)*4};
      });
      highUnitsByKey.set(highKey,{
        ...meta,
        images:highImages,
        cacheKey:highKey,
        estimatedTiles:highImages.reduce((s,m)=>s+m.estimatedTiles,0),
        estimatedEncodedBytes:meta.estimatedTextBytes+highImages.reduce((s,m)=>s+m.estimatedEncodedBytes,0),
      });
    }

    if(highUnitsByKey.size>0){
      const highBatches=packMultimodalBatches([...highUnitsByKey.values()],prompt,config);
      totalMmBatches+=highBatches.length;
      let next=0;
      const workers=Array.from({length:Math.min(config.concurrency,highBatches.length)},async()=>{
        for(;;){
          if(signal?.aborted)throw Error('aborted');
          const idx=next++;
          if(idx>=highBatches.length)return;
          autoHighDetailUpgraded+=await executeMultimodalBatch(highBatches[idx],'high',highAliases,true);
        }
      });
      await Promise.all(workers);
    }
  }

  // Assemble ordered results matching input.items order.
  const orderedResults=input.items.map(raw=>{
    const id=raw.id.trim();
    return resultsById.get(id)??{id,status:'error' as const,error:'semantic_batch_result_missing'};
  });
  const okCount=orderedResults.filter(r=>r.status==='ok').length;
  const failedCount=orderedResults.length-okCount;
  const stats:SemanticBatchStats={
    total:orderedResults.length,
    ok:okCount,
    failed:failedCount,
    text_items:textItemsCount,
    multimodal_items:multimodalItemsCount,
    total_images:totalImagesCount,
    cached:cachedCount,
    deduped_in_call:dedupedInCall,
    chunked_long_texts:chunkedLongTexts,
    split_multi_image_items:splitMultiImageItems,
    sliced_long_images:slicedLongImages,
    adaptive_high_res_images:adaptiveHighResImages,
    auto_high_detail_upgraded:autoHighDetailUpgraded,
    text_batches:totalTextBatches,
    multimodal_batches:totalMmBatches,
    model_calls:modelCalls,
    uploaded_image_bytes:uploadedImageBytes,
    duration_ms:Date.now()-started,
  };

  const fullOutput:SemanticBatchOutput={results:orderedResults,stats};
  const serializedBytes=Buffer.byteLength(JSON.stringify(fullOutput),'utf8');
  let persistedPath=explicitOutputPath;
  let truncatedInline=false;

  if(explicitOutputPath){
    writeAtomicJson(explicitOutputPath,fullOutput);
  }else if(serializedBytes>config.inline_result_bytes){
    // Never write into an external read-only Path A outside cwd; write inside sourceDir only if it lives under cwd.
    if(input.sourceDir&&isInsideRoot(input.sourceDir,cwd)){
      persistedPath=join(input.sourceDir,'results.json');
    }else{
      const autoDir=join(cwd,'.semantic-batch-results');
      mkdirSync(autoDir,{recursive:true,mode:0o700});
      persistedPath=join(autoDir,`batch-${Date.now()}-${randomUUID().slice(0,8)}.json`);
    }
    writeAtomicJson(persistedPath,fullOutput);
    truncatedInline=true;
  }

  if(persistedPath&&(truncatedInline||serializedBytes>config.inline_result_bytes)){
    const compactResults=orderedResults.map(r=>({
      id:r.id,
      status:r.status,
      ...(r.kind?{kind:r.kind}:{}),
      ...(r.needs_high_detail?{needs_high_detail:true}:{}),
      ...(r.cached?{cached:true}:{}),
      ...(r.error?{error:r.error}:{answer:r.answer&&r.answer.length>140?r.answer.slice(0,140)+'…':r.answer}),
    }));
    return {
      results:compactResults,
      stats,
      output_path:persistedPath,
      truncated_inline:true,
    };
  }

  return persistedPath?{...fullOutput,output_path:persistedPath}:fullOutput;
}

function resolveSemanticModel(ctx:ExtensionContext,config:SemanticBatchConfig):Model<Api>{
  if(config.model){
    const slash=config.model.indexOf('/');
    const provider=slash>0?config.model.slice(0,slash):ctx.model?.provider;
    const modelId=slash>0?config.model.slice(slash+1):config.model;
    if(!provider)throw Error(`semantic_batch_model_unresolved: 无法解析模型 ${config.model}`);
    const found=ctx.modelRegistry.find(provider,modelId);
    if(!found)throw Error(`semantic_batch_model_not_found: 找不到配置的模型 ${provider}/${modelId}`);
    return found;
  }
  if(!ctx.model)throw Error('semantic_batch_model_unavailable: 当前会话没有可用模型。');
  return ctx.model;
}

function createSessionCache(ctx:ExtensionContext):SemanticCache{
  const explicitDir=process.env.BERNARD_PI_SEMANTIC_BATCH_CACHE_DIR?.trim();
  if(explicitDir)return new DiskSemanticCache(explicitDir);
  const sessionFile=ctx.sessionManager.getSessionFile();
  const sessionId=ctx.sessionManager.getSessionId();
  if(sessionFile&&sessionId&&/^[a-zA-Z0-9-]{1,128}$/.test(sessionId)){
    return new DiskSemanticCache(join(dirname(sessionFile),'semantic-batch-cache',sessionId));
  }
  return new MemorySemanticCache();
}

export default function installSemanticBatch(pi:ExtensionAPI){
  let cache:SemanticCache|undefined;
  let config:SemanticBatchConfig=semanticBatchConfig();

  pi.on('session_start',(_event,ctx)=>{
    config=semanticBatchConfig();
    cache=createSessionCache(ctx);
  });

  pi.registerTool(defineTool({
    name:'semantic_batch',
    label:'批量图文/文本语义提炼',
    description:
      '统一批量语义理解工具（支持纯文本、纯图片及图文混排），原文大文件与图片二进制均由工具直读盘，绝不进入主上下文，大幅降低主循环 token 吞吐。\n'+
      '自动完成：纯文/图文分流装箱、超长文分块提炼、超多图单条拆批归并、长图重叠切片、高分大图首轮提档、默认自动高清复核（auto_high_detail_max=6）、并发执行、弱网拆批重试与结果缓存。\n\n'+
      '两种互斥调用方式：\n'+
      '1) 路径直通模式（大批量首选，只传 path）：若外部目录已符合规范直接传该目录；否则用脚本整理到工作目录 B 后只传 {"path": "<dir>"}。\n'+
      '   标准目录结构：<dir>/prompt.md（可选）、<dir>/contexts/<cid>.md（可选）、<dir>/items/<id>/{text.md, question.txt, context.txt, *.jpg|png|webp}（图片可拷贝或软链）；\n'+
      '   或放清单文件 <dir>/batch.json：{"prompt":"...","base_dir":"/img/root","items":[{"id":"1","text_path":"/abs/a.md","images":["a.jpg"]}]}。\n'+
      '2) 轻量内联模式（少量图文随手问）：传 prompt + items（可选 contexts/base_dir）。内联 text 与 contexts 严格限制 ≤6000 字，超限直接报错，长文请改用路径模式。',
    parameters:Type.Object({
      path:Type.Optional(Type.String({description:'模式1：标准目录路径（含 items/ 或 batch.json）或 .json 清单路径；与内联 items 互斥'})),
      prompt:Type.Optional(Type.String({description:'统一提取目标/提问（路径模式中若目录已有 prompt.md 或 batch.json 已含 prompt 可省略；传入则覆盖）'})),
      base_dir:Type.Optional(Type.String({description:'可选：相对图片/文本路径的公共根目录'})),
      contexts:Type.Optional(Type.Record(Type.String(),Type.String(),{description:'可选：内联共享背景字典（≤6000字/条），供多个 item 通过 context_id 复用'})),
      detail:Type.Optional(Type.Union([Type.Literal('standard'),Type.Literal('high')],{description:'standard（默认，快速且高分大图自动提档）或 high（全量高清）'})),
      auto_high_detail_max:Type.Optional(Type.Integer({minimum:0,maximum:24,description:'可选：standard 模式下对 needs_high_detail=true 图片自动原地高清复核上限（默认 6；0 关闭）'})),
      output_path:Type.Optional(Type.String({description:'可选：将完整结果 JSON 写入工作目录内的目标路径'})),
      items:Type.Optional(Type.Array(Type.Object({
        id:Type.String({description:'当前批内唯一标识'}),
        text:Type.Optional(Type.String({description:'可选：精炼短文本/背景（≤6000字，超限直接报错）'})),
        context_id:Type.Optional(Type.String({description:'可选：引用顶层 contexts 中的共享背景 key'})),
        images:Type.Optional(Type.Array(Type.String(),{description:'可选：0 张、1 张或多张图片路径'})),
        question:Type.Optional(Type.String({description:'可选：针对该项的专项补充问题'})),
      }),{minItems:1,description:'模式2：内联条目列表（与 path 互斥）'})),
    }),
    async execute(_toolCallId,params,signal,onUpdate,ctx){
      const activeConfig=config;
      const activeCache=cache??(cache=createSessionCache(ctx));
      const selectedModel=resolveSemanticModel(ctx,activeConfig);
      const output=await runSemanticBatch(params as SemanticBatchInput,{
        cwd:ctx.cwd,
        model:selectedModel,
        config:activeConfig,
        cache:activeCache,
        signal,
        onProgress:message=>onUpdate?.({content:[{type:'text',text:message}],details:{}}),
        complete:async(m,context,options)=>{
          const stream=ctx.modelRegistry.streamSimple(m,context,options);
          return stream.result();
        },
      });
      return {
        content:[{type:'text',text:JSON.stringify(output,null,2)}],
        details:{stats:output.stats,output_path:output.output_path,truncated_inline:output.truncated_inline},
      };
    },
  }));
}
