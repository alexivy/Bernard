import {nativeIntegrationScope} from './branch-capabilities.mjs';

/** Business threads keep Codex's own catalog. Only the separate review is reduced. */
export function nativeReviewConfig(scopes={}) {
  const config={'features.apps':false,'features.plugins':false,'features.shell_tool':false,
    'web_search':'disabled','skills.include_instructions':false,'skills.bundled.enabled':false};
  for(const scope of Object.keys(scopes)){
    const parts=nativeIntegrationScope(scope);let table=config;
    for(const part of parts)table=table[part]??=Object.create(null);
    table.enabled=false;
  }
  return config;
}

export function nativeBranchCapabilities(scopes={}) {
  return {config:{},reviewConfig:nativeReviewConfig(scopes),instructions:'',skillInputs:[],
    definitions:()=>[],close:async()=>{}};
}
