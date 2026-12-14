import {existsSync,lstatSync,readdirSync,readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';

export const BASE_PROFILE='base';
export const PROFILE_NAME=/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function readJsonObject(filename:string,maxBytes=65536):Record<string,any>|undefined{
 if(!existsSync(filename))return undefined;
 try{
  const info=statSync(filename);
  if(!info.isFile()||info.size>maxBytes)return undefined;
  const parsed=JSON.parse(readFileSync(filename,'utf8'));
  return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:undefined;
 }catch{return undefined;}
}

export function scanProfilesOnDisk(root:string):string[]{
 const names=[BASE_PROFILE];
 const dir=join(root,'config','profiles');
 if(!existsSync(dir))return names;
 try{
  for(const entry of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
   if(entry.name===BASE_PROFILE||!PROFILE_NAME.test(entry.name))continue;
   if(entry.isDirectory())names.push(entry.name);
  }
 }catch{}
 return names;
}

export function profileExistsOnDisk(root:string,name:string):boolean{
 if(name===BASE_PROFILE)return true;
 if(!PROFILE_NAME.test(name))return false;
 const dir=join(root,'config','profiles',name);
 try{return statSync(dir).isDirectory();}catch{return false;}
}

export function readCurrentProfileName(root:string,state:string):string{
 const fromEnv=process.env.BERNARD_ACTIVE_PROFILE?.trim();
 if(fromEnv&&PROFILE_NAME.test(fromEnv))return fromEnv;
 const projected=readJsonObject(join(state,'active-profile.json'));
 if(typeof projected?.active_profile==='string'&&PROFILE_NAME.test(projected.active_profile))return projected.active_profile;
 const file=join(root,'config','active-profile');
 try{
  if(existsSync(file)&&lstatSync(file).size<=256){
   const raw=readFileSync(file,'utf8').trim();
   if(raw&&PROFILE_NAME.test(raw))return raw;
  }
 }catch{}
 return BASE_PROFILE;
}
