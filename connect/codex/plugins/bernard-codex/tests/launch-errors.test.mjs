import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('MCP launcher reports actionable configuration codes without printing configured credentials',()=>{
  const root=mkdtempSync(join(tmpdir(),'mcp-launch-error-'));
  const script=fileURLToPath(new URL('../bin/pi-mcp-stdio.py',import.meta.url));
  const folder=join(root,'.pi/agent');mkdirSync(folder,{recursive:true});
  const cases=[
    ['bad!',{},'BAD_SERVER_NAME'],
    ['synthetic',{disabled:true,command:'ignored'},'SERVER_NOT_ENABLED_STDIO'],
    ['synthetic',{command:42,env:{TOKEN:'synthetic-private-credential'}},'SERVER_LAUNCH_SCHEMA'],
    ['synthetic',{command:'bernard-synthetic-executable-that-does-not-exist',env:{TOKEN:'synthetic-private-credential'}},'MCP_EXECUTABLE_NOT_FOUND'],
  ];
  try{
    for(const [name,config,code] of cases){
      writeFileSync(join(folder,'mcp.json'),JSON.stringify({mcpServers:{synthetic:config}}));
      const result=spawnSync(process.env.BERNARD_PYTHON||'python3',[script,name,'--home',root],{env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'},encoding:'utf8'});
      assert.equal(result.status,78);assert.equal(result.stdout,'');
      const error=JSON.parse(result.stderr.trim().replace(/^BERNARD_MCP_LAUNCH_FAILED:/,''));
      assert.equal(error.code,code);assert.ok(error.message.length>10);assert.ok(!result.stderr.includes('synthetic-private-credential'));
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('MCP stdio starts a real server with instance cwd, literal arguments and inherited environment',()=>{
  const root=mkdtempSync(join(tmpdir(),'mcp-portable-')),folder=join(root,'.pi/agent');mkdirSync(folder,{recursive:true});
  const script=fileURLToPath(new URL('../bin/pi-mcp-stdio.py',import.meta.url));
  try{
    writeFileSync(join(folder,'mcp.json'),JSON.stringify({mcpServers:{synthetic:{command:process.execPath,args:['-e',
      'let text="";process.stdin.on("data",d=>text+=d);process.stdin.on("end",()=>console.log(JSON.stringify({cwd:process.cwd(),arg:process.argv[1],text,shell:process.env.SHELL,extra:process.env.SYNTHETIC_VALUE})));','literal;$(no-shell)'],env:{SYNTHETIC_VALUE:'server-value'}}}}));
    const result=spawnSync(process.env.BERNARD_PYTHON||'python3',[script,'synthetic','--home',root],{
      env:{...process.env,BERNARD_WORKSPACE:root,SHELL:'/synthetic/shell'},cwd:root,input:'stdio payload',encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    const output=JSON.parse(result.stdout);
    assert.equal(output.arg,'literal;$(no-shell)');assert.equal(output.text,'stdio payload');
    assert.equal(output.shell,'/synthetic/shell');assert.equal(output.extra,'server-value');
    assert.equal(output.cwd,realpathSync(root));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Python launch adapter preserves normal hosts and applies Termux escape only on Android/Termux',()=>{
  const script=fileURLToPath(new URL('../bin/pi-mcp-stdio.py',import.meta.url));
  const probe=`import runpy,sys,json
launch=runpy.run_path(sys.argv[1])['native_launch']
env={'PATH':'/custom/bin','LD_PRELOAD':'host-library'}
print(json.dumps([launch('/custom/server',['literal'],env,p) for p in ['darwin','linux','win32','android']]))`;
  const result=spawnSync(process.env.BERNARD_PYTHON||'python3',['-B','-c',probe,script],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const launches=JSON.parse(result.stdout);
  for(const launch of launches.slice(0,3))assert.deepEqual(launch,['/custom/server',['/custom/server','literal'],{PATH:'/custom/bin',LD_PRELOAD:'host-library'}]);
  assert.deepEqual(launches[3],['/system/bin/env',['env','/custom/server','literal'],{PATH:'/custom/bin'}]);
});

test('explicit MCP cwd controls relative commands and relative PATH entries',()=>{
  const root=mkdtempSync(join(tmpdir(),'mcp-relative-')),folder=join(root,'.pi/agent'),cwd=join(root,'server');
  mkdirSync(folder,{recursive:true});mkdirSync(join(cwd,'bin'),{recursive:true});
  const script=fileURLToPath(new URL('../bin/pi-mcp-stdio.py',import.meta.url));
  try{
    symlinkSync(process.execPath,join(cwd,'bin','synthetic-node'));
    for(const command of ['./bin/synthetic-node','synthetic-node']){
      writeFileSync(join(folder,'mcp.json'),JSON.stringify({mcpServers:{synthetic:{command,cwd,args:['-e','console.log(process.cwd())'],env:{PATH:'bin'}}}}));
      const result=spawnSync(process.env.BERNARD_PYTHON||'python3',[script,'synthetic','--home',root],{cwd:root,env:{...process.env,BERNARD_WORKSPACE:root},encoding:'utf8'});
      assert.equal(result.status,0,result.stderr);assert.equal(result.stdout.trim(),realpathSync(cwd));
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
