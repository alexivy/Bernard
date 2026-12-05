import {fromMarkdown} from 'mdast-util-from-markdown';

export const DOCUMENT_LIMITS=Object.freeze({title:160,bodyCodePoints:128000,bodyBytes:512*1024,importBytes:512*1024});
export const DOCUMENT_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const ASSET_URI=/^asset:([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

export class DocumentError extends Error{
 readonly code:string;readonly status:number;
 constructor(code:string,status=422){super(code);this.name='DocumentError';this.code=code;this.status=status;}
}
const fail=(code:string,status=422):never=>{throw new DocumentError(code,status);};
const count=(value:string)=>[...value].length;
const control=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function normalizeValidateTitle(value:unknown){
 if(typeof value!=='string')return fail('DOCUMENT_TITLE_REQUIRED');
 const title=value.normalize('NFC').trim();
 if(!title)return fail('DOCUMENT_TITLE_REQUIRED');
 if(count(title)>DOCUMENT_LIMITS.title||control.test(title))return fail('DOCUMENT_TITLE_LIMIT');
 return title;
}

export function uniqueTitle(candidate:string,exists:(title:string)=>boolean){
 const title=normalizeValidateTitle(candidate);
 if(!exists(title))return title;
 for(let index=2;index<10000;index++){
  const suffix=` (${index})`,room=DOCUMENT_LIMITS.title-count(suffix);
  const next=normalizeValidateTitle([...title].slice(0,Math.max(0,room)).join('').trimEnd()+suffix);
  if(!exists(next))return next;
 }
 return fail('DOCUMENT_TITLE_CONFLICT',409);
}

export function normalizeMarkdown(value:unknown,{importBytes=false}:{importBytes?:boolean}={}){
 let body:string;
 if(Buffer.isBuffer(value)){
  if(value.length<1)return fail('DOCUMENT_SIZE_LIMIT',413);
  if(value.length>(importBytes?DOCUMENT_LIMITS.importBytes:DOCUMENT_LIMITS.bodyBytes))return fail('DOCUMENT_SIZE_LIMIT',413);
  try{body=new TextDecoder('utf-8',{fatal:true}).decode(value);}catch{return fail('DOCUMENT_INVALID_ENCODING');}
 }else if(typeof value==='string')body=value;
 else return fail('DOCUMENT_INVALID_ENCODING');
 if(body.charCodeAt(0)===0xfeff)body=body.slice(1);
 body=body.replace(/\r\n?/g,'\n').normalize('NFC');
 if(Buffer.byteLength(body)>DOCUMENT_LIMITS.bodyBytes)return fail('DOCUMENT_SIZE_LIMIT',413);
 if(count(body)>DOCUMENT_LIMITS.bodyCodePoints)return fail('DOCUMENT_BODY_CHARACTER_LIMIT',413);
 if(control.test(body))return fail('DOCUMENT_INVALID_ENCODING');
 return body;
}

type Node={type:string;url?:string;value?:string;children?:Node[];position?:{start:{offset?:number};end:{offset?:number}}};
function tree(body:string){try{return fromMarkdown(body) as Node;}catch{return fail('DOCUMENT_IMAGE_SYNTAX_UNSUPPORTED');}}
function walk(node:Node,visit:(node:Node)=>void){
 if(node.type==='code'||node.type==='inlineCode')return;
 visit(node);for(const child of node.children||[])walk(child,visit);
}
const punctuation=/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
function decodeDestination(raw:string){
 let decoded='';
 for(let index=0;index<raw.length;index++){
  const char=raw[index];
  if(char==='\\'&&index+1<raw.length&&punctuation.test(raw[index+1])){decoded+=raw[++index];continue;}
  decoded+=char;
 }
 return decoded.replaceAll('\\','/');
}
export function normalizeSourcePath(raw:string){
 const decoded=decodeDestination(raw);
 if(!decoded||decoded.includes('\0')||decoded.startsWith('/')||decoded.startsWith('//')||/^[A-Za-z]:\//.test(decoded)||/^[A-Za-z][A-Za-z0-9+.-]*:/.test(decoded))return fail('DOCUMENT_UNSAFE_ASSET_PATH');
 const segments=decoded.split('/').filter(segment=>segment!==''&&segment!=='.');
 if(!segments.length||segments.some(segment=>segment==='..'))return fail('DOCUMENT_UNSAFE_ASSET_PATH');
 return segments.join('/');
}

type ImageToken={start:number;end:number;destinationStart:number;destinationEnd:number;rawLexeme:string;rawDestination:string;normalizedPath:string;alt:string};
function imageToken(body:string,node:Node):ImageToken{
 const start=node.position?.start.offset,end=node.position?.end.offset;
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||!(Number(start)<Number(end)))return fail('DOCUMENT_IMAGE_SYNTAX_UNSUPPORTED');
 const from=Number(start),to=Number(end),rawLexeme=body.slice(from,to);
 // Production parsing is AST-backed. This deliberately supports only direct images
 // whose destination span is unambiguous; references, nested alt text and titles fail closed.
 const match=/^!\[((?:\\.|[^\]\\])*)\]\((<[^<>\n]*>|(?:\\.|[^\s()\\])+?)\)$/.exec(rawLexeme);
 if(!match)return fail('DOCUMENT_IMAGE_SYNTAX_UNSUPPORTED');
 const destinationToken=match[2],relative=rawLexeme.indexOf(destinationToken),angled=destinationToken.startsWith('<');
 const rawDestination=angled?destinationToken.slice(1,-1):destinationToken;
 return {start:from,end:to,destinationStart:from+relative,destinationEnd:from+relative+destinationToken.length,rawLexeme,rawDestination,
  normalizedPath:normalizeSourcePath(rawDestination),alt:match[1].replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g,'$1')};
}

export function inspectImportMarkdown(value:unknown){
 const body=normalizeMarkdown(value,{importBytes:true}),root=tree(body),images:ImageToken[]=[];
 walk(root,node=>{
  if(node.type==='imageReference')return fail('DOCUMENT_IMAGE_SYNTAX_UNSUPPORTED');
  if(node.type==='image'){
   if(typeof node.url==='string'&&node.url.startsWith('asset:'))return fail('DOCUMENT_IMPORT_ASSET_URI_FORBIDDEN');
   images.push(imageToken(body,node));return;
  }
  if((node.type==='text'||node.type==='html'||node.type==='link')&&((node.value||node.url)||'').includes('asset:'))return fail('DOCUMENT_IMPORT_ASSET_URI_FORBIDDEN');
 });
 return {body,images};
}

export function rewriteImportedMarkdown(value:unknown,mappings:Map<string,string>){
 const {body,images}=inspectImportMarkdown(value),edits:{start:number;end:number;value:string}[]=[],missing=new Set<string>();
 for(const image of images){
  const assetId=mappings.get(image.normalizedPath);
  if(assetId)edits.push({start:image.destinationStart,end:image.destinationEnd,value:`asset:${assetId}`});
  else missing.add(image.normalizedPath);
 }
 edits.sort((a,b)=>b.start-a.start);
 let rewritten=body;
 for(const edit of edits)rewritten=rewritten.slice(0,edit.start)+edit.value+rewritten.slice(edit.end);
 return {body:normalizeMarkdown(rewritten),images,missingImagePaths:[...missing]};
}

export function parseAssetRefs(value:unknown){
 const body=normalizeMarkdown(value),root=tree(body),refs=new Set<string>();
 walk(root,node=>{
  if(node.type==='image'){
   if(typeof node.url!=='string')return;
   const match=ASSET_URI.exec(node.url);
   if(match){refs.add(match[1]);return;}
   if(node.url.startsWith('asset:'))return fail('DOCUMENT_ASSET_MISSING');
  }
  if((node.type==='text'||node.type==='html'||node.type==='link')&&((node.value||node.url)||'').includes('asset:'))return fail('DOCUMENT_ASSET_MISSING');
 });
 return {body,assetIds:[...refs].sort()};
}
