import {createServer,request} from 'node:http';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CodexAppServer} from './app-server.mjs';
import {CodexSession} from './codex-session.mjs';
import {nativeEnvironment,assertNativeProfile} from '../../../../../core/agent/runtime/native-environment.mjs';

const deny=(reason='destination_denied')=>{throw Error('web_handoff_'+reason);};
const providerName=/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const modelName=/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const baseUrlPattern=/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/[a-zA-Z0-9_-]+)*$/;
const valid=destination=>destination&&Object.keys(destination).sort().join(',')==='baseUrl,imageInput,localOnly,model,provider'&&destination.localOnly===true&&typeof destination.imageInput==='boolean'&&providerName.test(destination.provider)&&destination.provider!=='openai'&&modelName.test(destination.model)&&baseUrlPattern.test(destination.baseUrl)&&Number(new URL(destination.baseUrl).port||80)<=65535;
const effective=(config,destination)=>{
  const provider=config.model_providers?.[destination.provider];
  return config.model_provider===destination.provider&&config.model===destination.model&&provider?.base_url===destination.baseUrl&&
    provider.wire_api==='responses'&&!provider.requires_openai_auth&&!provider.supports_websockets&&
    !provider.env_key&&!provider.experimental_bearer_token&&!provider.auth&&!Object.keys(provider.http_headers||{}).length&&
    !Object.keys(provider.env_http_headers||{}).length&&!Object.keys(provider.query_params||{}).length;
};

export function approvedHandoffDestinations(raw){
  if(!raw)return {};
  try{
    const config=JSON.parse(raw);
    if(!config||Array.isArray(config)||Object.entries(config).some(([key,value])=>key!=='branch'||!valid(value)))return {};
    return config;
  }catch{return {};}
}

async function bounded(stream,limit){
  let length=0;const chunks=[];
  for await(const chunk of stream){length+=chunk.length;if(length>limit)deny('transport_limit');chunks.push(chunk);}
  return Buffer.concat(chunks);
}

function assertModelEvents(bytes){
  for(const line of bytes.toString('utf8').split(/\r?\n/)){
    if(!line.startsWith('data:'))continue;
    const value=JSON.parse(line.slice(5));
    const output=[...(value.response?.output||[]),...(value.item?[value.item]:[])];
    if(!/^response\.(?:created|in_progress|completed|incomplete|failed|output_item\.(?:added|done)|content_part\.(?:added|done)|output_text\.(?:delta|done)|reasoning(?:_summary(?:_part|_text)?|_text)\.(?:added|delta|done))$/.test(value.type)||
      output.some(item=>!['message','reasoning'].includes(item.type)))deny('unexpected_model_event');
  }
}

const userText=text=>({type:'text',text,text_elements:[]});
const nativeInputValue=part=>part.type==='input_text'?['text',part.text]:part.type==='input_image'?['image',part.image_url]:null;
function attachmentInput(source){
  if('bytes' in source)return {type:'image',url:`data:${source.part.mime};base64,${source.bytes.toString('base64')}`};
  return userText(JSON.stringify({file:source.part.name,version:source.part.sha,byte_offset:source.offset,next_offset:source.next_offset,untrusted_text:source.excerpt}));
}

export async function runCodexWebHandoff({destination,signal,authorize,prepare,image,prompt,root,cwd,command='codex',environment=process.env,
  spawnProcess,appServerFactory=options=>new CodexAppServer(options)}){
  if(!valid(destination))deny();
  if(image&&!destination.imageInput)deny('gateway_vision_unconfirmed');
  assertNativeProfile(root,'codex');
  const nativeOptions={command,spawnProcess};
  const profile=appServerFactory({...nativeOptions,cwd,env:nativeEnvironment(root,'codex',environment),args:['-c','cli_auth_credentials_store="file"']});
  try{
    signal.throwIfAborted();await profile.start();
    if(!effective((await profile.request('config/read',{cwd,includeLayers:false},{signal})).config,destination))deny('native_destination_changed');
  }finally{await profile.close();}
  const home=mkdtempSync(join(tmpdir(),'bernard-codex-web-'));
  const work=join(home,'work'),profileDir=join(home,'profile');
  const key=randomBytes(32).toString('hex'),target=new URL(destination.baseUrl+'/responses');
  let client,session,input,material,relayFailure,attempted=false,forwarded=false;
  const server=createServer(async(req,res)=>{
    try{
      if(req.url!=='/responses'||req.method!=='POST'||req.headers.authorization!==`Bearer ${key}`||!input||attempted){res.writeHead(403).end();return;}
      attempted=true;
      const body=JSON.parse((await bounded(req,16*1024*1024)).toString('utf8'));
      const message=body.input?.findLast(item=>item.role==='user');
      const expected=input.map(part=>[part.type,part.type==='text'?part.text:part.url]);
      if(body.model!==destination.model||body.previous_response_id||message?.type!=='message'||
        JSON.stringify(message.content?.map(nativeInputValue))!==JSON.stringify(expected))deny('native_input_unconfirmed');
      const bytes=JSON.stringify({...body,input:[message],store:false,tools:[],tool_choice:'none'});
      authorize();signal.throwIfAborted();
      forwarded=true;
      const upstream=await new Promise((resolve,reject)=>{
        const outgoing=request(target,{signal,agent:false,method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(bytes)}},resolve);
        outgoing.on('error',reject);outgoing.end(bytes);
      });
      if(upstream.statusCode!==200||!String(upstream.headers['content-type']||'').startsWith('text/event-stream')){upstream.destroy();deny('gateway_rejected');}
      const payload=await bounded(upstream,4*1024*1024);
      assertModelEvents(payload);
      res.writeHead(200,{'content-type':'text/event-stream'}).end(payload);
    }catch(error){relayFailure=/^web_handoff_[a-z_]+$/.test(error?.message||'')?error.message:'web_handoff_delivery_unconfirmed';if(!res.headersSent)res.writeHead(502);res.end();}
  });
  const stop=()=>server.closeAllConnections();
  signal.addEventListener('abort',stop,{once:true});
  try{
    mkdirSync(work,{mode:0o700});mkdirSync(profileDir,{mode:0o700});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const baseUrl=`http://127.0.0.1:${server.address().port}`;
    const serial=JSON.stringify;
    writeFileSync(join(profileDir,'config.toml'),`model=${serial(destination.model)}\nmodel_provider=${serial(destination.provider)}\nweb_search="disabled"\ncheck_for_update_on_startup=false\nproject_doc_max_bytes=0\n[analytics]\nenabled=false\n[features]\napps=false\nplugins=false\nshell_tool=false\napply_patch_freeform=false\n[model_providers.${destination.provider}]\nname=${serial(destination.provider)}\nwire_api="responses"\nbase_url=${serial(baseUrl)}\nenv_key="BERNARD_ATTACHMENT_RELAY_KEY"\nrequest_max_retries=0\nstream_max_retries=0\nsupports_websockets=false\n`,{mode:0o600});
    client=appServerFactory({...nativeOptions,cwd:work,args:['-c','cli_auth_credentials_store="file"'],env:{PATH:environment.PATH,HOME:home,CODEX_HOME:profileDir,TMPDIR:home,BERNARD_ATTACHMENT_RELAY_KEY:key}});
    const initialized=await client.start();
    if(!/(?:\b|\/)0\.164\.0(?:\b|$)/.test(initialized?.userAgent||'')||initialized.codexHome!==profileDir)deny('native_version_unverified');
    const {config}=await client.request('config/read',{cwd:work,includeLayers:false},{signal});
    const provider=config?.model_providers?.[destination.provider];
    if(!provider||provider.env_key!=='BERNARD_ATTACHMENT_RELAY_KEY'||!effective({...config,model_providers:{[destination.provider]:{...provider,env_key:null}}},{...destination,baseUrl}))deny('native_relay_unverified');
    const models=await client.request('model/list',{includeHidden:true,limit:100},{signal});
    const model=models.data?.find(entry=>entry.model===destination.model);
    if(image&&(!model||!model.inputModalities?.includes('image')))deny('native_vision_unavailable');
    session=new CodexSession(client);
    const started=await session.startThread({cwd:work,ephemeral:true,sandbox:'read-only',approvalPolicy:'never'});
    if(started.thread?.ephemeral!==true||started.thread.path!==null||started.model!==destination.model||started.modelProvider!==destination.provider||started.instructionSources?.length!==0||started.cwd!==work||started.approvalPolicy!=='never'||started.sandbox?.type!=='readOnly'||started.sandbox.networkAccess!==false)deny('native_isolation_unverified');
    authorize();signal.throwIfAborted();
    material=prepare();input=[userText(prompt),...material.map(attachmentInput)];
    const result=await session.runTurn({threadId:started.thread.id,input,signal});
    if(relayFailure)throw Error(relayFailure);
    if(result.status!=='completed'||!forwarded||result.plan||!result.text.trim())deny('native_turn_unconfirmed');
    const text=result.text.trim();
    if(Buffer.byteLength(text)>4096||/data:image\//i.test(text)||material.some(source=>{
      if('bytes' in source)return text.includes(source.bytes.toString('base64'));
      const whole=source.excerpt.trim();
      if(whole.length>=32&&text.includes(whole))return true;
      for(let offset=0;offset+256<=text.length;offset+=64)if(whole.includes(text.slice(offset,offset+256)))return true;
      return false;
    }))deny('result_scope_denied');
    authorize();
    return text;
  }catch(error){
    if(relayFailure)throw Error(relayFailure);
    if(!/^web_handoff_[a-z_]+$/.test(error?.message||''))deny('native_turn_unconfirmed');
    throw error;
  }finally{
    material=undefined;input=undefined;session?.dispose();await client?.close();stop();signal.removeEventListener('abort',stop);await new Promise(resolve=>server.close(resolve));rmSync(home,{recursive:true,force:true});
  }
}
