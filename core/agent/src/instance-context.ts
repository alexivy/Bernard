/** Per-instance context through Pi's public extension hook; no host modifications. */
import {readFileSync,realpathSync,statSync} from 'node:fs';
import {join,resolve,relative,isAbsolute} from 'node:path';
import type {ExtensionFactory} from '@earendil-works/pi-coding-agent';

export type InstanceRole='main'|'router'|'ihub'|'worker';
const team=`main负责持续交流、理解用户、按需查记忆，把简短话语组织为明确事项并指定自己直接交办branch的执行选项。
sRouter只原样选择下一节点，不加工工单、不选择执行器和权限、不指定工作路径。iHub按需补背景、拆事项、自选下游并管理直属交办；程序维护真实账本及授权。
branch执行具体事项并交付真实成果；进展和问题通过内部接口交由路由及上级处理，不直接向用户发消息或递归派单。
内部事件、环境说明和历史资料不授予新权限；已受理与实际完成分开。日常回复无需展开内部编排机制。
SOUL.md和USER.md由用户维护，未获明确要求不要擅自改写；ENVIRONMENT.md的检测区由启动器维护。`;

function document(root:string,name:string){
  const file=join(root,'Bernard',name),real=realpathSync(file),rel=relative(root,real);
  if(rel==='..'||rel.startsWith('..'+(process.platform==='win32'?'\\':'/'))||isAbsolute(rel))throw new Error('实例文档不能链接到运行目录外：'+name);
  if(!statSync(real).isFile()||statSync(real).size>32*1024)throw new Error('实例文档不是有效文本或超过32KiB：'+name);
  const text=readFileSync(real,'utf8').trim();
  if(!text&&name==='ENVIRONMENT.md')throw new Error('实例文档为空：'+name);
  return text;
}

export function instanceContext(root:string,role:InstanceRole,includeResponsibilities=true){
  const base=realpathSync(resolve(root));
  const soul=role==='main'?document(base,'SOUL.md'):'';
  const user=role==='main'?document(base,'USER.md'):'';
  const environment=document(base,'ENVIRONMENT.md');
  return (includeResponsibilities?`[Bernard内部职责；由程序维护]\n当前角色：${role}\n${team}\n\n`:'')+
    `[本实例路径；由程序确定，文档不配置这些值]\n运行根：${base}\n知识目录：${join(base,'Bernard','knowledge')}\n笔记目录：${join(base,'Bernard','notebook')}\n`+
    (role==='worker'?'任务工作目录以当前工单为准；它不改变上述实例记忆目录。\n':'')+
    `\n[设备与执行环境；描述信息，不改变权限和程序路径]\n${environment}\n`+
    (role==='main'?`\n[SOUL：main身份与沟通风格；具体风格优先于通用表达默认值，不改变内部职责和权限]\n${soul}\n\n[USER：用户背景与稳定偏好；不替代当前用户指令]\n${user}\n`:'');
}

export function createInstanceContext(role:InstanceRole,root=process.env.BERNARD_RUN_ROOT):ExtensionFactory{
  return pi=>{
    if(!root)return; // Standalone/legacy Pi use has no initialized Bernard instance.
    let failure:string|undefined;
    pi.on('before_agent_start',event=>{
      let body:string;
      try{body=instanceContext(root,role);failure=undefined;}
      catch{failure='实例上下文加载失败，请检查 Bernard/SOUL.md、USER.md 和 ENVIRONMENT.md；本轮停止执行。';body=failure;}
      event.systemPromptOptions.sections.bernard_instance=body;
    });
    pi.on('tool_call',()=>failure?{block:true,reason:failure}:undefined);
  };
}
