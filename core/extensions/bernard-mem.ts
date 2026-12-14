import { assemblePrompt } from '@bernard/mem';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { bernardMemConfig } from '../agent/src/bernard-mem/config.ts';
import { safeErrorText } from '../agent/src/tool-errors.ts';

/** Prompt-only loader for native Pi profiles. Host memory tools and worker
 * review remain in core/agent; the public package owns the complete rules. */
export default function bernardMemRules(pi: ExtensionAPI) {
  if(process.env.BERNARD_ROLE==='front')return; // main has one managed assembly.
  let failure:string|undefined;
  pi.on('before_agent_start',(event,context)=>{
    try {
      const {root}=bernardMemConfig(context.cwd);
      event.systemPromptOptions.sections.bernard_memory=assemblePrompt({root,mode:'read-only'}).text;
      failure=undefined;
    } catch(error) {
      failure='Bernard-mem规则装配失败：'+safeErrorText(error);
      event.systemPromptOptions.sections.bernard_memory=failure+'；本轮停止执行，不绕过规则加载。';
      context.ui.notify(failure,'error');
      throw error;
    }
  });
  pi.on('tool_call',()=>failure?{block:true,reason:failure}:undefined);
}
