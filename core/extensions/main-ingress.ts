import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

/** Keep the legacy Connect reader disabled unless the host granted the broker-owned reader. */
export default function mainIngressPolicy(pi:ExtensionAPI){
 if(process.env.BERNARD_ROLE!=='front'||process.env.BERNARD_MAIN_HOST!=='broker')return;
 pi.on('before_agent_start',event=>{
  if(process.env.BERNARD_MAIN_VISIBLE_HISTORY!=='ledger-v1')pi.setActiveTools(pi.getActiveTools().filter(name=>name!=='bernard_chat_history'));

 });
 pi.on('tool_call',event=>event.toolName==='bernard_chat_history'&&process.env.BERNARD_MAIN_VISIBLE_HISTORY!=='ledger-v1'?{block:true,reason:'当前入口未获得用户可见聊天读取能力。'}:undefined);
}
