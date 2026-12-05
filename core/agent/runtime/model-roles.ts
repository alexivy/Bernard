import type {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {splitModel} from '../src/config.ts';

export function roleModel(runtime:ModelRuntime,settings:any,role:'main'|'branch',frozenSelection?:string){
  const selection=frozenSelection||settings.bernardModels?.[role]||`${settings.defaultProvider}/${settings.defaultModel}`;
  const [provider,id]=splitModel(selection,settings.defaultProvider);
  const model=runtime.getModel(provider,id);
  if(!model)throw new Error(`找不到${role}模型：${selection}；不切换到其他模型。`);
  return model;
}
