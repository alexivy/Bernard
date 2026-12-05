import {constants,openSync,closeSync,fstatSync,lstatSync,realpathSync,readSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DEFAULT_INSTANCE_NAME,normalizeInstanceName} from './instance-name-value.mjs';
export {DEFAULT_INSTANCE_NAME,INSTANCE_NAME_MAX_LENGTH,javascriptLiteral,normalizeInstanceName} from './instance-name-value.mjs';

function safeDirectory(path){
  const info=lstatSync(path);
  if(!info.isDirectory()||info.isSymbolicLink()||realpathSync(path)!==path||info.uid!==process.getuid()||(info.mode&0o022))throw Error('unsafe directory');
}
/** Read the launcher-owned display projection. Missing legacy projections use the stable default. */
export function loadInstanceName(instanceRoot){
  let fd;
  try{
    const root=resolve(instanceRoot),state=join(root,'.bernard'),directory=join(state,'config'),filename=join(directory,'instance.json');
    safeDirectory(root);safeDirectory(state);safeDirectory(directory);
    fd=openSync(filename,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const info=fstatSync(fd),named=lstatSync(filename),buffer=Buffer.alloc(4097);
    if(!info.isFile()||info.uid!==process.getuid()||(info.mode&0o077)||info.nlink!==1||info.size>=buffer.length||named.dev!==info.dev||named.ino!==info.ino)throw Error('unsafe file');
    const length=readSync(fd,buffer,0,buffer.length,0);
    if(length!==info.size)throw Error('file changed');
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,length)));
    if(value?.version!==1||Object.keys(value).sort().join(',')!=='name,version')throw Error('invalid projection');
    return normalizeInstanceName(value.name,{missingDefault:false});
  }catch(error){
    if(error?.code==='ENOENT')return DEFAULT_INSTANCE_NAME;
    throw Object.assign(new Error('实例显示名投影不可用；请执行 start.sh --prepare。'),{code:'INSTANCE_NAME_CONFIG_INVALID'});
  }finally{if(fd!==undefined)closeSync(fd);}
}
