import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,createConnection,type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {MainIngress} from '../runtime/main-ingress.ts';
import type {MainRunner,Frame} from '../runtime/main-pi.ts';

const token='synthetic-request-id-ingress-token-123456';
async function until(check:()=>boolean){
  const deadline=Date.now()+5000;
  while(!check()){if(Date.now()>deadline)throw Error('synthetic request-id test deadline');await new Promise(resolve=>setTimeout(resolve,5));}
}
class Runner implements MainRunner{
  calls:Frame[]=[];
  blocked=true;
  releases:(()=>void)[]=[];
  async state(){return {sessionId:'synthetic-main'};}
  async control(_command:Frame){return {data:{}};}
  async run(command:Frame,event:(frame:Frame)=>void){
    this.calls.push(command);event({type:'agent_start'});
    if(this.blocked)await new Promise<void>(resolve=>this.releases.push(resolve));
    event({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'synthetic final'}],stopReason:'stop'}]});
    return 'synthetic final';
  }
  release(){this.blocked=false;for(const release of this.releases.splice(0))release();}
  async close(){this.release();}
}
async function fixture(){
  const root=mkdtempSync(join(tmpdir(),'bernard-main-request-id-')),db=new DatabaseSync(join(root,'tasks.sqlite')),runner=new Runner();
  const nativeInputs:string[]=[],delivered:string[]=[],clients:Socket[]=[];
  let ingress:MainIngress;
  ingress=new MainIngress({db,root,token,project:'synthetic',runner,
    routes:[{channel:'bridge:web:synthetic',origin:'bridge:web:synthetic'},{channel:'bridge:web-admin:synthetic',origin:'bridge:web:synthetic'},{channel:'feishu:owner',origin:'feishu:owner'}],
    prepare:(_route,_prompt,binding)=>ingress.executionContexts.assembled(binding.id,'synthetic-main','synthetic-native-turn',true),
    validatePrompt:()=>({ok:true,session_id:'synthetic-main',turn_id:'synthetic-native-turn'}),
    deliver:async(_route,message)=>{delivered.push(message);},
  });
  ingress.setUserInputHandler((_origin,text)=>{nativeInputs.push(text);return {handled:text.startsWith('原生回复 '),accepted:true};});
  const filename=join(root,'broker.sock'),server=createServer(socket=>{
    const lines=createInterface({input:socket});
    lines.once('line',line=>{lines.close();ingress.attach(socket,JSON.parse(line));});
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(filename,resolve);});
  async function peer(channel='bridge:web:synthetic',{discardResponses=false,capability=token}={}){
    const socket=createConnection(filename),frames:Frame[]=[];clients.push(socket);
    createInterface({input:socket}).on('line',line=>{const frame=JSON.parse(line);if(!discardResponses||frame.kind!=='response')frames.push(frame);});
    await new Promise<void>((resolve,reject)=>{socket.once('connect',resolve);socket.once('error',reject);});
    socket.write(JSON.stringify({op:'conversation',version:1,project:'synthetic',channel,token:capability})+'\n');
    await until(()=>frames.length>0);
    const write=(params:Frame,id=randomUUID())=>{socket.write(JSON.stringify({id,method:'submit',params})+'\n');return id;};
    async function submit(params:Frame){const id=write(params);await until(()=>frames.some(frame=>frame.kind==='response'&&frame.id===id));return frames.find(frame=>frame.kind==='response'&&frame.id===id)!;}
    return {socket,frames,write,submit};
  }
  return {db,runner,ingress,nativeInputs,delivered,peer,async close(){
    runner.release();await until(()=>Number(db.prepare("SELECT count(*) n FROM main_turns WHERE status IN ('pending','running','decided','sending')").get()!.n)===0);
    await ingress.close();for(const socket of clients)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));db.close();
  }};
}

test('a repeated sender UUID executes only the first body and never repeats a native response',async()=>{
  const f=await fixture();
  try{
    const peer=await f.peer(),id=randomUUID();
    const accepted=await peer.submit({request_id:id,text:'原生回复 synthetic first answer',images:[]});
    assert.equal(accepted.ok,true);assert.equal(accepted.data.request_id,id);assert.equal(accepted.data.duplicate,undefined);
    await until(()=>f.runner.calls.length===1);
    const repeated=await peer.submit({request_id:id,text:'a different second body',images:[{data:'synthetic different image'}]});
    assert.equal(repeated.ok,true);assert.equal(repeated.data.duplicate,true);assert.equal(repeated.data.request_id,id);
    assert.deepEqual(f.nativeInputs,['原生回复 synthetic first answer']);assert.equal(f.runner.calls.length,1);
    const row=f.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(id)!;
    const payload=JSON.parse(String(row.payload));assert.equal(payload.message,'原生回复 synthetic first answer');assert.deepEqual(payload.images,[]);
    assert.equal(f.db.prepare('SELECT count(*) n FROM main_turns').get()!.n,1);
    f.runner.release();await until(()=>f.db.prepare('SELECT status FROM main_turns WHERE id=?').get(id)?.status==='delivered');
    const completedRetry=await peer.submit({request_id:id,text:'third body after completion'});
    assert.equal(completedRetry.data.duplicate,true);assert.equal(completedRetry.data.status,'delivered');assert.equal(f.runner.calls.length,1);assert.equal(f.nativeInputs.length,1);
  }finally{await f.close();}
});

test('UUID reuse is limited to the authenticated origin while configured Web aliases share that origin',async()=>{
  const f=await fixture();
  try{
    const web=await f.peer(),im=await f.peer('feishu:owner'),alias=await f.peer('bridge:web-admin:synthetic'),id=randomUUID();
    await web.submit({request_id:id,text:'first Web input'});
    const denied=await im.submit({request_id:id,text:'cross-origin body'});
    assert.equal(denied.ok,false);assert.equal(denied.error,'main_request_id_unavailable');
    const duplicate=await alias.submit({request_id:id,text:'same-origin alias body'});
    assert.equal(duplicate.ok,true);assert.equal(duplicate.data.duplicate,true);assert.equal(duplicate.data.request_id,id);
    assert.equal(f.db.prepare('SELECT route FROM main_turns WHERE id=?').get(id)!.route,'bridge:web:synthetic');
    assert.deepEqual(f.nativeInputs,['first Web input']);
    const wrongToken=await f.peer('bridge:web:synthetic',{capability:'synthetic-wrong-capability-123456'});
    assert.deepEqual(wrongToken.frames,[{kind:'rejected',error:'unbound_main_route'}]);
    const unbound=await f.peer('bridge:web:unbound');assert.equal(unbound.frames[0].kind,'rejected');
  }finally{await f.close();}
});

test('a lost acceptance response and reconnect return the same request without rerunning it',async()=>{
  const f=await fixture();
  try{
    const lost=await f.peer('bridge:web:synthetic',{discardResponses:true}),id=randomUUID();
    lost.write({request_id:id,text:'input with a lost receipt'});
    await until(()=>f.db.prepare('SELECT 1 FROM main_turns WHERE id=?').get(id)!==undefined&&f.runner.calls.length===1);
    assert.equal(lost.frames.some(frame=>frame.kind==='response'),false);lost.socket.destroy();
    const reconnected=await f.peer(),receipt=await reconnected.submit({request_id:id,text:'input with a lost receipt'});
    assert.equal(receipt.ok,true);assert.equal(receipt.data.request_id,id);assert.equal(receipt.data.duplicate,true);
    assert.equal(f.runner.calls.length,1);assert.equal(f.nativeInputs.length,1);
    assert.equal(f.db.prepare('SELECT count(*) n FROM main_turns').get()!.n,1);
    f.runner.release();await until(()=>f.db.prepare('SELECT status FROM main_turns WHERE id=?').get(id)?.status==='delivered');
    assert.deepEqual(f.delivered,['synthetic final']);
  }finally{await f.close();}
});

test('legacy inputs without a sender UUID continue receiving independent broker UUIDs',async()=>{
  const f=await fixture();
  try{
    f.runner.release();const peer=await f.peer();
    const first=await peer.submit({text:'same legacy input'}),second=await peer.submit({text:'same legacy input'});
    assert.equal(first.ok,true);assert.equal(second.ok,true);
    const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    assert.match(first.data.request_id,uuid);assert.match(second.data.request_id,uuid);assert.notEqual(first.data.request_id,second.data.request_id);
    await until(()=>f.runner.calls.length===2);
    assert.equal(f.nativeInputs.length,2);assert.equal(f.db.prepare('SELECT count(*) n FROM main_turns').get()!.n,2);
  }finally{await f.close();}
});

test('invalid IDs and collisions with non-user rows do not produce native callbacks or executions',async()=>{
  const f=await fixture();
  try{
    const peer=await f.peer();
    for(const request_id of ['',null,42,'../../synthetic','00000000-0000-1000-8000-000000000000']){
      const response=await peer.submit({request_id,text:'invalid request'});
      assert.equal(response.ok,false);assert.equal(response.error,'invalid_main_request_id');
    }
    const collision=randomUUID();
    f.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,'bridge:web:synthetic','review','{}','suppressed',1)").run(collision);
    const response=await peer.submit({request_id:collision,text:'cannot reuse an internal record UUID'});
    assert.equal(response.ok,false);assert.equal(response.error,'main_request_id_unavailable');
    assert.equal(f.runner.calls.length,0);assert.deepEqual(f.nativeInputs,[]);
  }finally{await f.close();}
});
