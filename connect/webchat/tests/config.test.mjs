import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,chmodSync,symlinkSync,linkSync,unlinkSync,renameSync,rmSync,realpathSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createAttachmentSubject,createConfigLoader} from '../lib/config.mjs';
import {DEFAULT_INSTANCE_NAME,loadInstanceName,normalizeInstanceName} from '../../lib/instance-name.mjs';
import {webInputSubject} from '../../../core/agent/runtime/webchat-attachments.mjs';

function fixture(t){
  const root=realpathSync(mkdtempSync('/private/tmp/webchat-config-'));
  mkdirSync(join(root,'.bernard/config'),{recursive:true});mkdirSync(join(root,'.bernard/agent'));
  const database=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));database.close();
  const filename=join(root,'.bernard/config/webchat.json');
  const config={version:1,root,project:'bernard',channel:'webchat:bernard',instance_name:DEFAULT_INSTANCE_NAME,broker_socket:join(root,'.bernard/agent/broker.sock'),ingress_token:'synthetic-ingress-token-000000000000'};
  const write=(value=config)=>{writeFileSync(filename,typeof value==='string'?value:JSON.stringify(value));chmodSync(filename,0o600);};
  write();t.after(()=>rmSync(root,{recursive:true,force:true}));return {root,filename,config,write};
}

test('instance display projection accepts Unicode text and rejects unsafe or stale data',t=>{
  const {root}=fixture(t),filename=join(root,'.bernard/config/instance.json');
  assert.equal(loadInstanceName(root),DEFAULT_INSTANCE_NAME);
  const write=name=>{writeFileSync(filename,JSON.stringify({version:1,name}),{mode:0o600});chmodSync(filename,0o600);};
  for(const name of ['', 'a\nb', '\nwrapped\n', '\twrapped\t', 'A\u202eB', '文'.repeat(81)]){
    write(name);assert.throws(()=>loadInstanceName(root),{code:'INSTANCE_NAME_CONFIG_INVALID'});
  }
  write('上海 Agent 🚀 / </script> "quoted"');assert.equal(loadInstanceName(root),'上海 Agent 🚀 / </script> "quoted"');
  assert.equal(normalizeInstanceName(undefined),DEFAULT_INSTANCE_NAME);
});

test('private capability reloads rotated tokens while instance identity remains stable and source data is unchanged',t=>{
  const first=fixture(t),second=fixture(t),before=readFileSync(join(first.root,'.bernard/agent/tasks.sqlite'));
  const config=createConfigLoader(first.root);
  assert.equal(config.root,first.root);assert.deepEqual(config.load(),first.config);
  assert.match(config.instanceId,/^[0-9a-f]{32}$/);assert.notEqual(config.instanceId,createConfigLoader(second.root).instanceId);
  const rotated={...first.config,ingress_token:'synthetic-rotated-ingress-token-000000'};
  first.write(rotated);assert.deepEqual(config.load(),rotated);assert.equal(createConfigLoader(first.root).instanceId,config.instanceId);
  assert.deepEqual(readFileSync(join(first.root,'.bernard/agent/tasks.sqlite')),before);
});

test('invalid version, role, root, channel, socket and token declarations fail closed without rewriting the file',t=>{
  const f=fixture(t),loader=createConfigLoader(f.root);
  for(const patch of [{version:2},{project:'another-project'},{root:join(f.root,'other')},{channel:'internal:main'},
    {channel:'bridge:web:bernard'},{channel:'bridge:web-admin:bernard'},{broker_socket:'/private/tmp/outside-broker.sock'},
    {broker_socket:join(f.root,'.bernard/agent/../broker.sock')},{ingress_token:'short'},{ingress_token:'x'.repeat(257)}]){
    f.write({...f.config,...patch});const before=readFileSync(f.filename);
    assert.throws(()=>loader.load(),{code:'WEBCHAT_CONFIG_UNAVAILABLE'});assert.deepEqual(readFileSync(f.filename),before);
  }
  for(const data of ['{invalid-json']){f.write(data);assert.throws(()=>loader.load(),{code:'WEBCHAT_CONFIG_UNAVAILABLE'});}
  f.write();assert.deepEqual(loader.load(),f.config);
});

test('attachment scope follows Webchat access rotation but never a replacement database',t=>{
  const {root}=fixture(t),config=createConfigLoader(root),subject=createAttachmentSubject(root);
  const dotenv=join(root,'config/.env'),database=join(root,'.bernard/agent/tasks.sqlite');
  mkdirSync(join(root,'config'),{mode:0o700});
  assert.equal(subject(),undefined);
  for(const token of ['synthetic-attachment-token-0001','synthetic-attachment-token-0002']){
    writeFileSync(dotenv,`BERNARD_WEBCHAT_TOKEN=${token}\n`,{mode:0o600});
    assert.equal(subject(),webInputSubject(config.instanceId,token));
  }
  chmodSync(dotenv,0o644);assert.equal(subject(),undefined);
});

test('missing capabilities fail closed without creating files',t=>{
  const empty=realpathSync(mkdtempSync('/private/tmp/webchat-empty-config-'));t.after(()=>rmSync(empty,{recursive:true,force:true}));
  assert.throws(()=>createConfigLoader(empty),{code:'WEBCHAT_CONFIG_UNAVAILABLE'});assert.deepEqual(readdirSync(empty),[]);
});
