import assert from 'node:assert/strict';
import {realpathSync,mkdirSync,readFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join,basename} from 'node:path';
const root=process.env.BERNARD_STEER_TEST_ROOT;
assert(root&&realpathSync(root)===root&&basename(root).startsWith('bsteer-'));
for(const key of ['BERNARD_CODEX_CONFIG','BERNARD_MAIN_CONFIG','BERNARD_MAIN_INGRESS_TOKEN','OPENAI_API_KEY','ANTHROPIC_API_KEY','CC_SESSION_KEY'])assert.equal(process.env[key],undefined,key);
for(const value of [homedir(),tmpdir(),...['BERNARD_RUN_ROOT','BERNARD_AGENT_STATE','BERNARD_MEM_MEMORY_ROOT','PI_CODING_AGENT_DIR','CODEX_HOME','CLAUDE_CONFIG_DIR','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME'].map(key=>process.env[key])]){
 assert(value?.startsWith(root+'/'),String(value));mkdirSync(value,{recursive:true});assert(realpathSync(value).startsWith(root+'/'));
}
for(const name of ['ENVIRONMENT.md','SOUL.md','USER.md'])assert(readFileSync(join(process.env.BERNARD_RUN_ROOT,'Bernard',name),'utf8').startsWith('Synthetic'));
