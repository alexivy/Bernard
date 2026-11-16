import type {ExtensionFactory} from '@earendil-works/pi-coding-agent';

const platform='(?:feishu|lark|telegram|slack|discord|dingtalk|wecom|wechat|weixin|whatsapp|qq|qqbot|line|weibo|max|teams|matrix|mattermost|zulip)';
const mutation='(?:send|reply|post|publish|create|update|patch|delete|upload)';
export function directMessageDelivery(name:string,input:unknown){
  const payload=JSON.stringify(input??{});
  if(/(?:^|\b)(?:a2a|mcp__a2a)/i.test(name))return false;
  const provider=new RegExp('(?:^|[_:.\\s])'+platform+'(?:$|[_:.\\s])','i').test(name);
  if(provider&&new RegExp(mutation,'i').test(name)){
    if(/(?:get|list|search|read|fetch|query)[_-]/i.test(name)&&!/(?:send|reply|create|update|patch|delete|upload)/i.test(name))return false;
    return true;
  }
  if(/^(?:codemode|bash|shell|run_shell_command|powershell)$/i.test(name)){
    if(new RegExp('(?:mcp__|tools\\.|await\\s+)'+platform+'[\\s\\S]{0,150}'+mutation,'i').test(payload))return true;
    if(/(?:curl|wget|fetch|requests\.|httpx\.|https?\.request)/i.test(payload)&&/(?:open\.(?:feishu|larksuite)\.(?:cn|com).*?(?:messages|images|files)|api\.telegram\.org\/bot|hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|oapi\.dingtalk\.com\/robot|qyapi\.weixin\.qq\.com)/i.test(payload))return true;
    if(/(?:curl|fetch|requests\.|httpx\.)/i.test(payload)&&/(?:\/send\b|\/relay\/send\b)/i.test(payload))return true;
  }
  return /(?:send|reply|post)[_-]?(?:chat[_-]?)?message|send[_-]?(?:image|file|card)/i.test(name);
}

export const outboundPolicy:ExtensionFactory=pi=>{
  if(process.env.BERNARD_MAIN_ONLY!=='1'&&!process.env.BERNARD_RUN_ROOT)return;
  pi.on('tool_call',event=>directMessageDelivery(event.toolName,event.input)
    ?{block:true,reason:'Web/IM输出必须交main审阅并由Connect投递；请提交内部结果或附件，不直接调用消息发送工具。'}:undefined);
};
