import {readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DEFAULT_INSTANCE_NAME,normalizeInstanceName} from './instance-name-value.mjs';
export {DEFAULT_INSTANCE_NAME,INSTANCE_NAME_MAX_LENGTH,javascriptLiteral,normalizeInstanceName} from './instance-name-value.mjs';

/** Read the launcher-owned display projection. Missing legacy projections use the stable default. */
export function loadInstanceName(instanceRoot){
  try{
    const filename=join(resolve(instanceRoot),'.bernard','config','instance.json');
    const value=JSON.parse(readFileSync(filename,'utf8'));
    if(value?.version!==1||typeof value.name!=='string')throw Error('invalid projection');
    return normalizeInstanceName(value.name,{missingDefault:false});
  }catch(error){
    if(error?.code==='ENOENT')return DEFAULT_INSTANCE_NAME;
    throw Object.assign(new Error('实例显示名投影不可用；请执行 start.sh --prepare。'),{code:'INSTANCE_NAME_CONFIG_INVALID'});
  }
}
