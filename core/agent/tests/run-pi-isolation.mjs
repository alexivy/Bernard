// Builtins only until the child starts with a clean environment and preflight.
import {mkdtempSync,mkdirSync,writeFileSync,realpathSync,rmSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const root=realpathSync(mkdtempSync('/tmp/bsteer-'));
for(const folder of ['home','tmp','run','memory','state','config','native','pi','run/Bernard'])mkdirSync(join(root,folder),{recursive:true,mode:0o700});
for(const name of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'run/Bernard',name),'Synthetic isolated Pi budget test.\n');
const env={PATH:dirname(process.execPath)+':/opt/homebrew/bin:/usr/bin:/bin',HOME:join(root,'home'),TMPDIR:join(root,'tmp'),
 BERNARD_STEER_TEST_ROOT:root,BERNARD_RUN_ROOT:join(root,'run'),BERNARD_AGENT_STATE:join(root,'state'),BERNARD_MEM_MEMORY_ROOT:join(root,'memory'),
 PI_CODING_AGENT_DIR:join(root,'pi'),CODEX_HOME:join(root,'native/codex'),CLAUDE_CONFIG_DIR:join(root,'native/claude'),
 XDG_CONFIG_HOME:join(root,'config'),XDG_DATA_HOME:join(root,'home/data'),XDG_CACHE_HOME:join(root,'home/cache'),LANG:'en_US.UTF-8'};
let args=process.argv.slice(2);
if(args[0]==='--regression')args=[
 ...`admission-failure admission-migration branch-admission branch-notices core execution-runtime executor-admission executors main-adoption main-catalog-delivery main-decision main-delegation main-idempotency main-ingress main-pi main-steer main-steer-delegation main-stream main-stream-pi main-unification native native-environment native-execution-options native-interactions router-executors router-submission shared-origin task-handoff team-messaging team-receipt-scheduling team-receiver team-router pi-image-budget pi-branch-process pi-schema-compat subagent-package`.split(' ').map(name=>'core/agent/tests/'+name+'.test.ts'),
 ...`main-service.integration main-steer-boundaries.test main-steer-pi.integration main-stream-steer.integration pi-branch-isolation.integration`.split(' ').map(name=>'core/agent/tests/'+name+'.mjs'),
];
const executable=args[0]==='--launcher-tests'?'python3':process.execPath;
const command=args[0]==='--launcher-tests'?['-B','-m','unittest','discover','-s','core/launcher/tests','-v']:args[0]==='--check'?['node_modules/typescript/bin/tsc','--noEmit','-p','core/agent']:
 ['--experimental-strip-types','--import','./core/agent/tests/main-steer-preflight.mjs','--test','--test-concurrency=1',...args];
console.log(JSON.stringify({isolated:true,command:[executable,...command]}));
try{const result=spawnSync(executable,command,{cwd:repo,env,stdio:'inherit',detached:process.platform!=='win32',timeout:300000,killSignal:'SIGTERM'});
 // Reap only this launcher's private process group, also after a test timeout.
 if(process.platform!=='win32'&&result.pid)try{process.kill(-result.pid,'SIGKILL');}catch{}
 if(result.error)throw result.error;process.exitCode=result.status??1;}
finally{rmSync(root,{recursive:true,force:true});}
