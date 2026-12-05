import {crc32} from 'node:zlib';

// Keep the base64 form plus paths below the existing Pi branch IPC frame ceiling.
export const HTML_LIMITS=Object.freeze({files:32,bytes:128*1024,path:240});
export const HTML_BASE64_LIMIT=4*Math.ceil(HTML_LIMITS.bytes/3);
const types=Object.freeze({
 html:'text/html',htm:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',json:'application/json',
 map:'application/json',webmanifest:'application/manifest+json',txt:'text/plain',csv:'text/csv',xml:'application/xml',
 svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',
 avif:'image/avif',ico:'image/x-icon',woff:'font/woff',woff2:'font/woff2',ttf:'font/ttf',otf:'font/otf',
 wasm:'application/wasm',bin:'application/octet-stream',pdf:'application/pdf',
 mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',mp4:'video/mp4',webm:'video/webm',
});
const fail=code=>{throw Error(code);};
const shape=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>keys.includes(key));
const textType=type=>type.startsWith('text/')||['application/json','application/manifest+json','application/xml','image/svg+xml'].includes(type);
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
export function htmlPath(value){
 if(typeof value!=='string'||!value.isWellFormed()||value.length>HTML_LIMITS.path)return fail('artifact_html_invalid_path');
 const path=value.normalize('NFC');
 if(Buffer.byteLength(path)>HTML_LIMITS.path||/[\\:%?#<>"|*\p{Cc}\p{Cf}]/u.test(path)||path.split('/').some(part=>
   !part||part.trim()!==part||part.endsWith('.')||/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))||
   path.split('/')[0].toLowerCase()==='_bernard_preview')return fail('artifact_html_invalid_path');
 return path;
}
export const htmlUrlPath=path=>'/'+path.split('/').map(encodeURIComponent).join('/');

/** Validate inline bytes only. Neither candidate paths nor URLs are filesystem inputs. */
export function freezeHtml({entry='index.html',files,content}){
 entry=htmlPath(entry);
 if((files===undefined)===(content===undefined))return fail('artifact_html_invalid_package');
 if(files===undefined){
  if(typeof content!=='string')return fail('artifact_html_invalid_content');
  files=[{path:entry,content}];
 }
 if(!Array.isArray(files)||!files.length||files.length>HTML_LIMITS.files)return fail('artifact_html_file_limit');
 const seen=new Set(),dirs=new Map();let size=0;
 const saved=files.map(file=>{
  if(!shape(file,['path','content','base64'])||(file.content===undefined)===(file.base64===undefined))return fail('artifact_html_invalid_file');
  const path=htmlPath(file.path),folded=path.toLowerCase(),ext=path.split('/').at(-1).split('.');
  const type=ext.length>1&&Object.hasOwn(types,ext.at(-1).toLowerCase())?types[ext.at(-1).toLowerCase()]:null;
  if(!type)return fail('artifact_html_unsupported_type');
  if(seen.has(folded))return fail('artifact_html_duplicate_path');
  seen.add(folded);
  const parts=path.split('/');
  for(let i=1;i<parts.length;i++){
   const prefix=parts.slice(0,i).join('/'),key=prefix.toLowerCase();
   if(dirs.has(key)&&dirs.get(key)!==prefix)return fail('artifact_html_duplicate_path');
   dirs.set(key,prefix);
  }
  let bytes;
  if(file.content!==undefined){
   if(typeof file.content!=='string'||file.content.length>HTML_LIMITS.bytes||!file.content.isWellFormed())return fail('artifact_html_invalid_content');
   bytes=Buffer.from(file.content,'utf8');
  }else{
   if(typeof file.base64!=='string'||file.base64.length>HTML_BASE64_LIMIT)return fail('artifact_html_invalid_base64');
   bytes=Buffer.from(file.base64,'base64');
   if(bytes.toString('base64')!==file.base64)return fail('artifact_html_invalid_base64');
  }
  size+=bytes.length;
  if(size>HTML_LIMITS.bytes)return fail('artifact_html_byte_limit');
  if(textType(type))try{if(utf8.decode(bytes).includes('\0'))return fail('artifact_html_invalid_content');}catch{return fail('artifact_html_invalid_content');}
  return {path,type,size:bytes.length,base64:bytes.toString('base64')};
 }).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 if([...dirs.keys()].some(key=>seen.has(key)))return fail('artifact_html_duplicate_path');
 const start=saved.find(file=>file.path===entry);
 if(start?.type!=='text/html'||!utf8.decode(htmlBytes(start)).trim())return fail('artifact_html_entry_required');
 return {entry,files:saved};
}
export const htmlBytes=file=>Buffer.from(file.base64,'base64');
export const htmlManifest=({entry,files})=>({entry,files:files.map(({path,type,size})=>({path,type,size}))});
export function reviewHtml(pkg,path=pkg.entry){
 const file=pkg.files.find(file=>file.path===htmlPath(path));
 if(!file)return fail('artifact_html_file_not_found');
 return {...htmlManifest(pkg),path:file.path,...(textType(file.type)?{content:utf8.decode(htmlBytes(file))}:{base64:file.base64})};
}
export const htmlContentType=file=>file.type+(textType(file.type)?'; charset=utf-8':'');

/** Stored (uncompressed) ZIP records: constrained paths, UTF-8 names, no symlinks or external metadata. */
function zip(files){
 const local=[],central=[];let offset=0,directorySize=0;
 for(const file of files){
  const name=Buffer.from(file.path),bytes=htmlBytes(file),checksum=crc32(bytes);
  const lh=Buffer.alloc(30),ch=Buffer.alloc(46);
  lh.writeUInt32LE(0x04034b50);lh.writeUInt16LE(20,4);lh.writeUInt16LE(0x800,6);lh.writeUInt16LE(33,12);
  lh.writeUInt32LE(checksum,14);lh.writeUInt32LE(bytes.length,18);lh.writeUInt32LE(bytes.length,22);lh.writeUInt16LE(name.length,26);
  ch.writeUInt32LE(0x02014b50);ch.writeUInt16LE(20,4);lh.copy(ch,6,4,30);ch.writeUInt32LE(offset,42);
  local.push(lh,name,bytes);central.push(ch,name);
  offset+=lh.length+name.length+bytes.length;directorySize+=ch.length+name.length;
 }
 const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(files.length,8);end.writeUInt16LE(files.length,10);
 end.writeUInt32LE(directorySize,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...local,...central,end]);
}
export function artifactDownload(artifact){
 const name=`${artifact.id}-r${artifact.revision}`;
 if(artifact.format==='unknown')return {name:name+'.bin',type:'application/octet-stream',bytes:Buffer.from(artifact.content)};
 if(artifact.format!=='html')return {name:name+'.md',type:'text/markdown; charset=utf-8',bytes:Buffer.from(artifact.content)};
 const {files}=artifact.package;
 return files.length===1?{name:name+'.html',type:'application/octet-stream',bytes:htmlBytes(files[0])}:
  {name:name+'.zip',type:'application/zip',bytes:zip(files)};
}
