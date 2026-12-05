// This launcher imports only Node builtins. No project/fixture import occurs
// before the child starts with an explicit environment and checks every root.
import {mkdtempSync,mkdirSync,writeFileSync,realpathSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
// Keep Unix socket names short; never inherit an instance TMPDIR as our root.
const root=realpathSync(mkdtempSync(join(process.platform==='win32'?tmpdir():'/tmp','bsteer-')));
for(const folder of ['home','tmp','run','memory','state','config','plugins','native','sockets','pi','run/Bernard'])mkdirSync(join(root,folder),{recursive:true,mode:0o700});
for(const name of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'run/Bernard',name),'Synthetic isolated steer test. No real identity.\n',{mode:0o600});
const env={PATH:dirname(process.execPath)+':/opt/homebrew/bin:/usr/bin:/bin',HOME:join(root,'home'),TMPDIR:join(root,'tmp'),
 BERNARD_STEER_TEST_ROOT:root,BERNARD_RUN_ROOT:join(root,'run'),BERNARD_AGENT_STATE:join(root,'state'),
 BERNARD_MEM_MEMORY_ROOT:join(root,'memory'),PI_CODING_AGENT_DIR:join(root,'pi'),CODEX_HOME:join(root,'native/codex'),CLAUDE_CONFIG_DIR:join(root,'native/claude'),
 XDG_CONFIG_HOME:join(root,'config'),XDG_DATA_HOME:join(root,'home/data'),XDG_CACHE_HOME:join(root,'home/cache'),LANG:'en_US.UTF-8'};
const args=process.argv.slice(2);
const steerTests=['core/agent/tests/main-steer.test.ts','core/agent/tests/main-steer-boundaries.test.mjs','core/agent/tests/main-steer-pi.integration.mjs'];
const regressionTests=[...steerTests,...['main-ingress.test.ts','main-pi.test.ts','main-prompt.test.ts','main-adoption.test.ts','main-service.integration.mjs'].map(name=>'core/agent/tests/'+name),
 ...['config.test.mjs','catalog.test.mjs','broker-client.test.mjs','server.test.mjs','integration.test.mjs'].map(name=>'connect/webchat/tests/'+name)];
const imageParityTests=['main-image-parity.integration.mjs','main-stream-steer.integration.mjs',
 'visible-history-regressions.test.ts','main-steer-delegation.test.ts'].map(name=>'core/agent/tests/'+name)
 .concat(steerTests,['core/agent/tests/main-ingress.test.ts','core/agent/tests/main-pi.test.ts','core/dependencies/tests/llm-proxy.test.mjs']);
const command=args[0]==='--check'?['node_modules/typescript/bin/tsc','--noEmit','-p','core/agent']:
 ['--experimental-strip-types','--import','./core/agent/tests/main-steer-preflight.mjs','--test',...(args[0]==='--regression'?regressionTests:args[0]==='--image-parity'?imageParityTests:args.length?args:steerTests)];
console.log(JSON.stringify({isolated_root:root,command:[process.execPath,...command],inheritedEnvironment:false}));
const result=spawnSync(process.execPath,command,{cwd:repo,env,stdio:'inherit'});
if(result.error)throw result.error;
process.exitCode=result.status??1;
