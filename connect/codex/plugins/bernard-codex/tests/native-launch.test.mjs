import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeLaunch} from '../lib/native-launch.mjs';

test('desktop launch preserves the command, arguments and host environment',()=>{
  const env={SHELL:'/custom/shell',PATH:'/custom/bin',LD_PRELOAD:'host-library',PREFIX:'/data/data/com.termux/files/usr'};
  for(const platform of ['darwin','win32']){
    const result=nativeLaunch('/custom/codex',['literal;argument'],env,platform);
    assert.deepEqual(result,{command:'/custom/codex',args:['literal;argument'],env});
  }
  const linux={...env,PREFIX:'/opt/toolchain'};
  assert.deepEqual(nativeLaunch('codex',[],linux,'linux'),{command:'codex',args:[],env:linux});
  assert.equal(Object.hasOwn(nativeLaunch('codex',[],{},'linux').env,'SHELL'),false);
});

test('Termux alone escapes exec interception and respects an explicit executable and shell',()=>{
  const env={PREFIX:'/custom/termux',SHELL:'/custom/zsh',LD_PRELOAD:'libtermux-exec.so',PATH:'/custom/termux/bin'};
  const launch=nativeLaunch('/chosen/codex',['exec','-'],env,'android');
  assert.equal(launch.command,'/system/bin/env');
  assert.deepEqual(launch.args,['/chosen/codex','exec','-']);
  assert.equal(launch.env.SHELL,env.SHELL);assert.equal(launch.env.LD_PRELOAD,undefined);
  assert.equal(env.LD_PRELOAD,'libtermux-exec.so');
  const fallback=nativeLaunch('codex',[],{PREFIX:'/custom/termux',TERMUX_VERSION:'synthetic'},'linux');
  assert.deepEqual(fallback.args,['/custom/termux/bin/codex']);
  assert.equal(fallback.env.SHELL,'/custom/termux/bin/bash');
});
