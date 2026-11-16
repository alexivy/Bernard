import { existsSync,readFileSync } from 'node:fs';
import { resolve,isAbsolute } from 'node:path';
import { parseEnv } from 'node:util';
export interface BernardMemConfig { root:string; toolsRoot?:string; role:'main'|'worker'|'router'|'ihub'|'a2a'; }
export function bernardMemConfig(cwd:string, overrides:Partial<BernardMemConfig>={},runRoot?:string):BernardMemConfig {
  const filename=process.env.BERNARD_ENV_FILE||process.env.TADA_ENV_FILE||resolve(cwd,'config/.env');
  const env={...(existsSync(filename)?parseEnv(readFileSync(filename,'utf8')):{}),...process.env};
  // This adapter's cwd is the Bernard instance root. Standalone Pi/MCP use
  // the public package adapters and require their own explicit shared root.
  const runtimeRoot=runRoot??env.BERNARD_RUN_ROOT??cwd;
  const root=overrides.root??env.BERNARD_MEM_MEMORY_ROOT??(runtimeRoot?resolve(runtimeRoot,'Bernard'):undefined);
  if(!root||!isAbsolute(root))throw new Error('Bernard-mem需要显式绝对记忆根：设置BERNARD_MEM_MEMORY_ROOT或传入root；Bernard宿主可设置BERNARD_RUN_ROOT。');
  return {...overrides,root:resolve(root),toolsRoot:overrides.toolsRoot??(env.BERNARD_RULES_ROOT?resolve(root,'tools'):undefined),role:overrides.role??'main'};
}
