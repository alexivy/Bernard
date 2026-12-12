import {restoreNodeEnvProxy} from '../../dependencies/model-proxy.mjs';
import {createInterface} from 'node:readline';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';

const GOOGLE_AI_ULTRA_PROVIDER='google-ai-ultra';

function emit(frame:Record<string,unknown>){
 process.stdout.write(JSON.stringify(frame)+'\n');
}

function sanitizeError(error:unknown):string{
 const raw=error instanceof Error?error.message:String(error||'unknown error');
 return raw.replace(/\s+/g,' ').trim().slice(0,400)||'Google 登录失败';
}

async function main(){
 restoreNodeEnvProxy();
 const authPath=process.env.BERNARD_GOOGLE_LOGIN_AUTH_PATH?.trim()||'';
 if(!authPath){
  emit({type:'error',message:'missing_auth_path'});
  process.exit(1);
 }

 const ac=new AbortController();
 let pendingPrompt:((url:string)=>void)|undefined;
 let rejectPrompt:((error:Error)=>void)|undefined;
 let queuedCallback:string|undefined;
 let usedManual=false;
 let finished=false;

 const cancel=(reason='login_cancelled')=>{
  if(finished)return;
  if(!ac.signal.aborted)ac.abort(new Error(reason));
  if(rejectPrompt){
   const reject=rejectPrompt;
   pendingPrompt=undefined;
   rejectPrompt=undefined;
   reject(new Error(reason));
  }
 };

 process.on('SIGTERM',()=>cancel('login_cancelled'));
 process.on('SIGINT',()=>cancel('login_cancelled'));

 const rl=createInterface({input:process.stdin,crlfDelay:Infinity});
 rl.on('line',line=>{
  const trimmed=line.trim();
  if(!trimmed)return;
  let message:Record<string,unknown>;
  try{
   message=JSON.parse(trimmed);
  }catch{
   return;
  }
  if(message.type==='cancel'){
   cancel('login_cancelled');
   return;
  }
  if(message.type==='callback'&&typeof message.url==='string'){
   usedManual=true;
   if(pendingPrompt){
    const resolve=pendingPrompt;
    pendingPrompt=undefined;
    rejectPrompt=undefined;
    resolve(message.url);
   }else{
    queuedCallback=message.url;
   }
  }
 });
 rl.on('close',()=>{
  if(!finished)cancel('stdin_closed');
 });

 try{
  const runtime=await ModelRuntime.create({
   authPath,
   modelsPath:null,
   allowModelNetwork:false,
   refreshOnCreate:false,
  });

  const credential=await runtime.login(GOOGLE_AI_ULTRA_PROVIDER,'oauth',{
   signal:ac.signal,
   notify(event:any){
    if(event?.type==='auth_url'&&typeof event.url==='string'&&event.url.trim()){
     emit({type:'auth_url',url:event.url.trim()});
    }
   },
   prompt(request:any){
    if(queuedCallback!==undefined){
     const url=queuedCallback;
     queuedCallback=undefined;
     return Promise.resolve(url);
    }
    return new Promise<string>((resolve,reject)=>{
     const promptSignal:AbortSignal|undefined=request?.signal;
     if(ac.signal.aborted||promptSignal?.aborted){
      reject(new Error('login_cancelled'));
      return;
     }
     const onAbort=()=>{
      pendingPrompt=undefined;
      rejectPrompt=undefined;
      promptSignal?.removeEventListener('abort',onAbort);
      ac.signal.removeEventListener('abort',onAbort);
      reject(new Error('login_cancelled'));
     };
     promptSignal?.addEventListener('abort',onAbort,{once:true});
     ac.signal.addEventListener('abort',onAbort,{once:true});
     pendingPrompt=(url:string)=>{
      promptSignal?.removeEventListener('abort',onAbort);
      ac.signal.removeEventListener('abort',onAbort);
      resolve(url);
     };
     rejectPrompt=(err:Error)=>{
      promptSignal?.removeEventListener('abort',onAbort);
      ac.signal.removeEventListener('abort',onAbort);
      reject(err);
     };
    });
   },
  });

  finished=true;
  rl.close();
  const expires=typeof (credential as any)?.expires==='number'?(credential as any).expires:undefined;
  emit({type:'done',mode:usedManual?'manual':'loopback',...(expires!==undefined?{expires}:{})});
  process.exit(0);
 }catch(error){
  finished=true;
  rl.close();
  emit({type:'error',message:sanitizeError(error)});
  process.exit(1);
 }
}

void main();
