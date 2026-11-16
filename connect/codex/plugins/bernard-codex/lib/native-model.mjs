import {nativeEnvironment,assertNativeProfile} from '../../../../../core/agent/runtime/native-environment.mjs';

/** Keep native authentication in this instance's CODEX_HOME, never the OS keyring. */
export const nativeCodexConfigArgs=()=>['-c','cli_auth_credentials_store="file"'];

/** Keep only effective integration names; transport settings and credentials stay native. */
export function nativeIntegrationScopes(config){
  const scopes=Object.create(null);
  for(const name of Object.keys(config.mcp_servers||{}))scopes['mcp_servers.'+JSON.stringify(name)]=[];
  for(const [name,plugin] of Object.entries(config.plugins||{})){
    const key='plugins.'+JSON.stringify(name);scopes[key]=null;
    for(const server of Object.keys(plugin.mcp_servers||{}))scopes[key+'.mcp_servers.'+JSON.stringify(server)]=[];
  }
  return scopes;
}
function nativeCredentialKeys(config,selected){
  const keys=new Set([selected?.env_key,...Object.values(selected?.env_http_headers||{})].filter(Boolean));
  const addServer=server=>{
    for(const key of [...server?.env_vars||[],server?.bearer_token_env_var,...Object.values(server?.env_http_headers||{})])
      if(key)keys.add(key);
  };
  for(const server of Object.values(config.mcp_servers||{}))addServer(server);
  for(const plugin of Object.values(config.plugins||{}))for(const server of Object.values(plugin?.mcp_servers||{}))addServer(server);
  return [...keys];
}

/** Discover native integration scopes and instance credential variable names. */
export async function nativeModelSettings({root,cwd,environment,command,spawnProcess,appServerFactory,signal}){
  assertNativeProfile(root,'codex');
  const initial=nativeEnvironment(root,'codex',environment);
  const client=appServerFactory({command,args:nativeCodexConfigArgs(),cwd,env:initial,spawnProcess});
  try{
    signal?.throwIfAborted();await client.start();
    const {config}=await client.request('config/read',{cwd,includeLayers:false},{signal});
    const provider=config.model_provider||'openai',selected=config.model_providers?.[provider];
    const env=nativeEnvironment(root,'codex',environment,{envKeys:nativeCredentialKeys(config,selected)});
    return {provider,model:config.model,reasoningEffort:config.model_reasoning_effort,
      environment:env,integrationScopes:nativeIntegrationScopes(config)};
  }finally{await client.close();}
}
