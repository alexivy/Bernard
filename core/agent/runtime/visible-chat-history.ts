import {defineTool,type ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {Type} from 'typebox';
import type {ExecutionBinding} from './execution-context.ts';

export type HistoryScope={role:string;project:string;execution:ExecutionBinding}|undefined;
export function installVisibleChatHistory(pi:ExtensionAPI,options:{query:(input:Record<string,unknown>,signal?:AbortSignal)=>Promise<Record<string,unknown>>}){
 pi.registerTool(defineTool({name:'bernard_chat_history',label:'用户可见聊天记录',executionMode:'sequential',
  description:'只读检索当前 Bernard 实例 main_turns 账本中 Webchat、飞书及 Connect 的用户文本与 main 已批准可见正文（不含 Pi 内部会话与内部路由）。默认近 7 天，跨度 ≥24 小时须提供正则 pattern；每页最多 10 条。',
  parameters:Type.Object({op:Type.Union(['search','next','close'].map(x=>Type.Literal(x))),
   pattern:Type.Optional(Type.String({maxLength:1024})),flags:Type.Optional(Type.String({maxLength:4})),
   from:Type.Optional(Type.String({description:'RFC3339，含时区；含起点'})),until:Type.Optional(Type.String({description:'RFC3339，含时区；不含终点'})),
   roles:Type.Optional(Type.Array(Type.Union([Type.Literal('user'),Type.Literal('main')]),{minItems:1,maxItems:2})),
   sources:Type.Optional(Type.Array(Type.Union(['user_input','main_reply','background_review','system_notice'].map(x=>Type.Literal(x))),{minItems:1,maxItems:4})),
   channels:Type.Optional(Type.Array(Type.String({minLength:1,maxLength:200}),{minItems:1,maxItems:16})),
   limit:Type.Optional(Type.Integer({minimum:1,maximum:10})),cursor:Type.Optional(Type.String({maxLength:48}))},{additionalProperties:false}),
  async execute(_id,input,signal){
   const data=await options.query(input as Record<string,unknown>,signal);
   return {content:[{type:'text',text:JSON.stringify(data)}],details:{read_only:true},...('error' in data?{isError:true}:{})};
  }
 }));
 return {async reset(){},async close(){}};
}
