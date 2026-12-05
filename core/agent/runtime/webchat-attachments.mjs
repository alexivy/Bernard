import {createHash,createHmac,randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,fsyncSync,lstatSync,mkdirSync,openSync,readdirSync,readSync,realpathSync,renameSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {extname,join} from 'node:path';

const MiB=1024*1024;
export const WEB_INPUT_LIMITS=Object.freeze({count:4,image:4*MiB,document:4*MiB,total:8*MiB,dimension:4096,pixels:4*1024*1024,excerpt:12*1024,slots:64});
const STAGE_AGE=60*60*1000;
export const WEB_INPUT_SHA=/^[a-f0-9]{64}$/;
export const WEB_INPUT_BATCH=/^([0-9]|[1-5][0-9]|6[0-3])-([a-f0-9-]{36})$/;
const docTypes={'.txt':'text/plain','.md':'text/markdown','.markdown':'text/markdown','.csv':'text/csv'};
const imageTypes=new Set(['image/png','image/jpeg']);
const pngMagic=Buffer.from([137,80,78,71,13,10,26,10]);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const bad=(code='web_input_invalid')=>{throw Error(code);};
export const webInputSubject=(instance,token)=>createHmac('sha256',token).update('bernard:web-input:v1\0'+instance).digest('hex');
const validName=name=>typeof name==='string'&&name.length>0&&name.isWellFormed()&&Buffer.byteLength(name)<=240&&!/[\u0000-\u001f\u007f-\u009f/\\]/u.test(name);
const isImage=part=>imageTypes.has(part.mime);

function dimensions(bytes,mime){
  if(mime==='image/png'){
    let width=0,height=0,seenData=false;
    for(let pos=8,chunks=0;pos+12<=bytes.length&&chunks++<4096;){
      const size=bytes.readUInt32BE(pos),tag=bytes.toString('latin1',pos+4,pos+8),end=pos+size+12;
      if(end>bytes.length||['acTL','fcTL','fdAT'].includes(tag))bad('web_input_format');
      if(pos===8){
        if(tag!=='IHDR'||size!==13||![1,2,4,8,16].includes(bytes[pos+16]))bad('web_input_format');
        width=bytes.readUInt32BE(pos+8);height=bytes.readUInt32BE(pos+12);
      }else if(tag==='IHDR')bad('web_input_format');
      if(tag==='IDAT')seenData=true;
      if(tag==='IEND'&&size===0&&seenData&&end===bytes.length)return [width,height];
      pos=end;
    }
  }else{
    let width=0,height=0,seenScan=false;
    for(let pos=2,markers=0;pos<bytes.length&&markers++<1024;){
      if(bytes[pos++]!==255)bad('web_input_format');
      while(bytes[pos]===255)pos++;
      const tag=bytes[pos++];
      if(tag===217&&seenScan&&width&&height&&pos===bytes.length)return [width,height];
      if(pos+2>bytes.length)bad('web_input_format');
      const size=bytes.readUInt16BE(pos),end=pos+size;
      if(size<2||end>bytes.length||![192,194,196,218,219,221,254].includes(tag)&&!(tag>=224&&tag<=239))bad('web_input_format');
      if(tag===192||tag===194){
        if(width||height||size<8||bytes[pos+2]!==8)bad('web_input_format');
        height=bytes.readUInt16BE(pos+3);width=bytes.readUInt16BE(pos+5);
        if(!width||!height)bad('web_input_format');
      }
      pos=end;
      if(tag===218){
        if(!width||!height)bad('web_input_format');
        seenScan=true;
        while((pos=bytes.indexOf(255,pos))>=0){
          const marker=bytes[pos+1];
          if(marker!==0&&!(marker>=208&&marker<=215))break;
          pos+=2;
        }
        if(pos<0)break;
      }
    }
  }
  bad('web_input_format');
}

export function webInputText(bytes){
  let text;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{bad('web_input_format');}
  if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text))bad('web_input_format');
  return text;
}

function checkedParts(parts){
  const {count,total,image,document,dimension,pixels}=WEB_INPUT_LIMITS;
  if(!Array.isArray(parts)||parts.length<1||parts.length>count)bad();
  let all=0,imageBytes=0,imagePixels=0;
  for(const part of parts){
    if(!part||!validName(part.name)||!WEB_INPUT_SHA.test(part.sha)||!Number.isSafeInteger(part.size)||part.size<1)bad();
    all+=part.size;
    if(isImage(part)){
      if(![part.width,part.height].every(side=>Number.isSafeInteger(side)&&side>=1&&side<=dimension))bad('web_input_budget');
      imageBytes+=part.size;imagePixels+=part.width*part.height;
    }else if(part.mime!==docTypes[extname(part.name).toLowerCase()]||!part.mime||part.size>document)bad('web_input_format');
  }
  if(all>total||imageBytes>image||imagePixels>pixels)bad('web_input_budget');
  return parts.map(({name,size,mime,sha,width,height})=>({name,size,mime,sha,...(width?{width,height}:{})}));
}

export function publicWebInputs(parts){
  try{return checkedParts(parts).map(({name,mime,size},index)=>({index,name,mime,size}));}catch{return [];}
}

export function projectWebInputForMain(message,items){
 if(typeof message!=='string'||!Array.isArray(items)||!items.length||items.some(item=>!item||!Buffer.isBuffer(item.bytes)))bad();
 const parts=checkedParts(items.map(item=>item.part));
 if(parts.some((part,index)=>items[index].bytes.length!==part.size))bad('web_input_changed');
 const documents=parts.filter(part=>!isImage(part)).length;
 const documentLimit=documents?Math.floor(WEB_INPUT_LIMITS.excerpt/documents):0;
 const projected=[],images=[];
 for(const [index,part] of parts.entries()){
  const common={index,name:part.name,mime:part.mime,size:part.size};
  if(isImage(part)){
   projected.push({...common,type:'image'});
   images.push({type:'image',data:items[index].bytes.toString('base64'),mimeType:part.mime});
   continue;
  }
  const text=webInputText(items[index].bytes);
  let used=0,end=0;
  for(const character of text){const size=Buffer.byteLength(character);if(used+size>documentLimit)break;used+=size;end+=character.length;}
  projected.push({...common,type:'document',excerpt:text.slice(0,end),truncated:end<text.length});
 }
 return {message:'[BERNARD_WEBCHAT_ATTACHMENTS]\n'+JSON.stringify({items:projected})+'\n[/BERNARD_WEBCHAT_ATTACHMENTS]\n'+message,images};
}

function assertDirectory(path){
  const info=lstatSync(path);
  if(!info.isDirectory()||realpathSync(path)!==path||(info.mode&0o077)!==0||info.uid!==process.getuid?.())bad('web_input_store');
}
function syncDirectory(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
function write(path,bytes){
  const fd=openSync(path,'wx',0o600);
  try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
}
function checkFile(info,limit){
  if(!info.isFile()||info.nlink!==1||(info.mode&0o077)!==0||info.uid!==process.getuid?.()||info.size>limit||info.size<1)bad('web_input_store');
}
function read(path,limit){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const info=fstatSync(fd);checkFile(info,limit);
    const bytes=Buffer.allocUnsafe(info.size);
    for(let offset=0;offset<bytes.length;){
      const size=readSync(fd,bytes,offset,bytes.length-offset,offset);
      if(size===0)bad('web_input_store');
      offset+=size;
    }
    const after=fstatSync(fd);checkFile(after,limit);
    if(after.size!==info.size)bad('web_input_store');
    return bytes;
  }finally{closeSync(fd);}
}
function erase(parent,dir){
  assertDirectory(dir);
  for(const key of ['manifest','0','1','2','3'])try{unlinkSync(join(dir,key));}catch(error){if(error.code!=='ENOENT')throw error;}
  rmdirSync(dir);
  try{rmdirSync(parent);}catch(error){if(!['ENOTEMPTY','ENOENT'].includes(error.code))throw error;}
}

export function createWebInputStore(root){
  const agent=join(root,'.bernard','agent'),base=join(agent,'webchat-input');
  function directory(create){
    if(realpathSync(agent)!==agent||!lstatSync(agent).isDirectory())bad('web_input_store');
    if(create)try{mkdirSync(base,{mode:0o700});syncDirectory(agent);}catch(error){if(error.code!=='EEXIST')throw error;}
    assertDirectory(base);return base;
  }
  function locate(batch,state){
    const match=WEB_INPUT_BATCH.exec(batch);
    if(!match)bad();
    const parent=join(directory(false),match[1]);assertDirectory(parent);
    return {parent,dir:join(parent,state+'-'+match[2]),nonce:match[2]};
  }
  function releaseState(batch,state){
    try{
      const {parent,dir,nonce}=locate(batch,state),discard=join(parent,'discard-'+nonce);
      renameSync(dir,discard);erase(parent,discard);
    }catch(error){if(error.code!=='ENOENT')throw error;}
  }
  const release=batch=>releaseState(batch,'staged');
  async function stage(files){
    if(!Array.isArray(files)||files.length<1||files.length>WEB_INPUT_LIMITS.count||files.some(file=>!Buffer.isBuffer(file?.bytes)||!validName(file.name)||file.bytes.length<1||file.bytes.length>WEB_INPUT_LIMITS.document)||
      files.reduce((total,file)=>total+file.bytes.length,0)>WEB_INPUT_LIMITS.total)bad();
    const base=directory(true);
    let parent,nonce,batch,writing;
    for(let slot=0;slot<WEB_INPUT_LIMITS.slots;slot++){
      const candidate=join(base,String(slot));
      try{
        assertDirectory(candidate);
        for(const child of readdirSync(candidate).slice(0,8))if(/^staged-[a-f0-9-]{36}$/.test(child)&&Date.now()-lstatSync(join(candidate,child)).mtimeMs>STAGE_AGE)release(`${slot}-${child.slice(7)}`);
      }catch(error){if(error.code!=='ENOENT')throw error;}
      try{mkdirSync(candidate,{mode:0o700});parent=candidate;nonce=randomUUID();batch=`${slot}-${nonce}`;break;}
      catch(error){if(error.code!=='EEXIST')throw error;}
    }
    if(!parent)bad('web_input_quota');
    try{
      writing=join(parent,'writing-'+nonce);mkdirSync(writing,{mode:0o700});
      for(const [index,file] of files.entries())write(join(writing,String(index)),file.bytes);
      const parts=checkedParts(files.map(({name,bytes})=>{
        if(!validName(name))bad('web_input_format');
        const mime=bytes.subarray(0,8).equals(pngMagic)?'image/png':bytes[0]===255&&bytes[1]===216?'image/jpeg':docTypes[extname(name).toLowerCase()];
        if(!mime)bad('web_input_format');
        const image=imageTypes.has(mime),[width,height]=image?dimensions(bytes,mime):[];
        if(!image)webInputText(bytes);
        return {name,mime,size:bytes.length,sha:digest(bytes),...(image?{width,height}:{})};
      }));
      if(parts.some(isImage)){
        const {resizeImage}=await import('@earendil-works/pi-coding-agent');
        for(const [index,part] of parts.entries())if(isImage(part)){
          const decoded=await resizeImage(files[index].bytes,part.mime,{maxWidth:WEB_INPUT_LIMITS.dimension,maxHeight:WEB_INPUT_LIMITS.dimension,maxBytes:WEB_INPUT_LIMITS.image*2});
          if(!decoded||decoded.originalWidth!==part.width||decoded.originalHeight!==part.height)bad('web_input_format');
        }
      }
      write(join(writing,'manifest'),JSON.stringify(parts));syncDirectory(writing);
      renameSync(writing,join(parent,'staged-'+nonce));syncDirectory(parent);syncDirectory(base);
      return {batch,parts};
    }catch(error){
      try{if(writing)erase(parent,writing);}catch{}
      throw error;
    }
  }
  function loadPart(dir,part,index){
    const bytes=read(join(dir,String(index)),part.size);
    if(bytes.length!==part.size||digest(bytes)!==part.sha)bad('web_input_changed');
    return bytes;
  }
  function verifiedManifest(batch,expected,state){
    const {dir}=locate(batch,state);assertDirectory(dir);
    const parts=checkedParts(JSON.parse(read(join(dir,'manifest'),8192).toString('utf8')));
    if(JSON.stringify(parts)!==JSON.stringify(checkedParts(expected)))bad('web_input_changed');
    return {dir,parts};
  }
  function verifiedParts(batch,expected,state){
    const {dir,parts}=verifiedManifest(batch,expected,state);
    return parts.map((part,index)=>({part,bytes:loadPart(dir,part,index)}));
  }
  return {stage,release,inspect:(batch,expected)=>verifiedParts(batch,expected,'staged').map(({part})=>part),
    readBound:(batch,expected)=>verifiedParts(batch,expected,'bound'),releaseUncommitted:batch=>releaseState(batch,'bound'),
    bind(batch){
      const {parent,dir,nonce}=locate(batch,'staged');assertDirectory(dir);
      renameSync(dir,join(parent,'bound-'+nonce));syncDirectory(parent);
    },
    checkBound(batch,expected,index){
      const {dir,parts}=verifiedManifest(batch,expected,'bound'),part=parts[index];
      if(!part)bad();
      const info=lstatSync(join(dir,String(index)));checkFile(info,part.size);
      if(info.size!==part.size)bad('web_input_changed');
    },
    read(batch,parts,index){
      const {dir}=locate(batch,'bound');assertDirectory(dir);
      const part=checkedParts(parts)[index];if(!part)bad();
      return {part,bytes:loadPart(dir,part,index)};
    },
  };
}
