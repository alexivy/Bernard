import { mkdirSync,existsSync,statSync,openSync,readSync,closeSync,fstatSync } from "node:fs";
import { join } from "node:path";
import { createHash,randomUUID } from "node:crypto";
import { Type } from "typebox";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readConfig, providerConfig, responsesPayload, splitModel } from "./config.ts";
import { TaskStore, type Action,type Job } from "./store.ts";
import { Controller } from "./controller.ts";
import { workerFactory } from "./worker.ts";
import { MAIN_PROMPT, roster, resultNotice, taskSnapshot, taskResultPage } from "./prompts.ts";
import { Router } from './router.ts';
import { createBernardMem,BERNARD_MEM_TOOLS } from './bernard-mem/index.ts';
import { bernardMemConfig } from './bernard-mem/config.ts';
import {capabilityRoot,roleCapabilities} from './capabilities.ts';
import {roleMcpTools} from './capabilities-extension.ts';
import {OriginController} from '../runtime/task-origins.ts';
import {TASK_TOOL_DESCRIPTION,parseTaskInput,inputFailure,TaskInputError,submissionId,readRequest} from '../runtime/task-interface.ts';
import {workOrderSchema} from '../runtime/work-orders.ts';
const WORK_ORDER_SCHEMA=workOrderSchema(Type);

export const BERNARD_PROMPT=`你是Bernard，代号Phantom，用户的单入口长期私人助理。理解用户的目标、约定、当前话题与未完成承诺，直接进行必要的交流和思考，自主使用Bernard-mem沉淀和召回知识。
派单前由你把用户短话结合前情组织成明确、充分的事项，写清目标、必要背景、有效约束及交付要求。sRouter只原样选路，不替你组织工单或选择执行选项；不要编造任务ID或扩大用户目标。后续补充仍提交新事项，可说明原事项关联，由后续节点处理。独立Pi入口固定使用当前Pi执行器，不猜外部执行器。
查询、读取和提交明确使用op=query/read/submit，policy读取当前执行约束。工具快速返回的是已受理，不是执行完成。长任务交办后结束本轮，不等待。代码默认未提交，不删除原有文件，除非用户明确授权。`;

export default function tada(pi: ExtensionAPI, options: {smart?:boolean} = {}) {
  const capabilities=roleCapabilities(capabilityRoot(),'main');
  const initial = readConfig(process.cwd());
  const customProvider = providerConfig(initial);
  if (customProvider) pi.registerProvider("tada", customProvider);
  let controller: Controller | undefined;
  let router: Router | undefined;
  let context: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;
  let startupError: string | undefined;
  let startedAt = 0;
  type Receipt={file:string;dev:number;ino:number;offset:number;pending:Buffer};
  type Handoff={job:Job;store:TaskStore;signal:AbortSignal;resolve:(accepted:boolean)=>void;cancel:()=>void;receipt?:Receipt};
  const handoffs=new Map<string,Handoff>();
  function finishHandoff(key:string,handoff:Handoff,accepted:boolean){
    if(handoffs.get(key)!==handoff)return;
    handoffs.delete(key);handoff.signal.removeEventListener('abort',handoff.cancel);
    if(accepted)try{handoff.store.notified(handoff.job.id,handoff.job.revision);}catch{}
    handoff.resolve(accepted);
  }
  function persistedResult(handoff:Handoff):boolean|undefined{
    const receipt=handoff.receipt;if(!receipt)return;
    const fd=openSync(receipt.file,'r');
    try{
      const stat=fstatSync(fd);
      if(stat.dev!==receipt.dev||stat.ino!==receipt.ino||stat.size<receipt.offset)return false;
      const end=Math.min(stat.size,receipt.offset+1024*1024);
      while(receipt.offset<end){
        const chunk=Buffer.allocUnsafe(Math.min(65536,end-receipt.offset)),size=readSync(fd,chunk,0,chunk.length,receipt.offset);
        if(!size)break;receipt.offset+=size;
        const bytes=Buffer.concat([receipt.pending,chunk.subarray(0,size)]);let start=0,newline:number;
        while((newline=bytes.indexOf(10,start))!==-1){
          const line=bytes.subarray(start,newline).toString('utf8');start=newline+1;
          let entry;try{entry=JSON.parse(line);}catch{continue;}
          const details=entry.details;
          if(entry.type==='custom_message'&&entry.customType==='tada-result'&&details?.task_id===handoff.job.id&&details.revision===handoff.job.revision&&details.result_path===handoff.job.result_path&&entry.content===resultNotice(handoff.job))return true;
        }
        receipt.pending=Buffer.from(bytes.subarray(start));
        if(receipt.pending.length>2*1024*1024)return false;
      }
    }finally{closeSync(fd);}
  }

  function refresh() {
    if (!controller || !context) return;
    const jobs = controller.store.list();
    const running = jobs.filter(j => j.status === "running").length;
    const queued = jobs.filter(j => j.status === "queued").length;
    context.ui.setStatus("tada", `TADA · ${running}进行中 · ${queued}排队 · ${jobs.length}项`);
    context.ui.setWidget("tada", jobs.slice(-8).map(j => `${j.id.slice(0, 8)}  ${j.title}  ${j.status} · v${j.revision}`));
    if (!context.isIdle()) return;
    if(handoffs.size){
      for(const [key,handoff]of handoffs){
        const current=handoff.store.get(handoff.job.id);
        if(handoff.signal.aborted||current?.revision!==handoff.job.revision||current.status!=='completed'||current.session_file!==handoff.job.session_file||current.result_path!==handoff.job.result_path||handoff.receipt&&context.sessionManager.getSessionFile()!==handoff.receipt.file){finishHandoff(key,handoff,false);continue;}
        let received:boolean|undefined;try{received=persistedResult(handoff);}catch{received=false;}
        if(received!==undefined)finishHandoff(key,handoff,received);
      }
    }
    router?.deliver(row=>{const result=JSON.parse(row.result||'{}');pi.sendMessage({customType:'tada-route',content:row.error?`派单未完成：${row.error}`:String(result.question||result.summary||'派单已处理'),display:true,
      details:{route_id:row.id,status:row.status,tasks:result.tasks||[]}}, {triggerTurn:false});});
    if(router?.pending&&!handoffs.size)return;
    controller.deliver(job=>{
      for(const [key,handoff]of handoffs){
        if(handoff.job.id!==job.id||handoff.job.revision!==job.revision)continue;
        try{
          const file=context!.sessionManager.getSessionFile(),stat=file&&statSync(file);
          if(!file||!stat||!stat.isFile()){finishHandoff(key,handoff,false);continue;}
          // Verify only bytes appended by this delivery, never the front's historical conversation.
          handoff.receipt={file,dev:stat.dev,ino:stat.ino,offset:stat.size,pending:Buffer.alloc(0)};
        }catch{finishHandoff(key,handoff,false);}
      }
      pi.sendMessage({customType:'tada-result',content:resultNotice(job),display:true,
        details:{task_id:job.id,revision:job.revision,result_path:job.result_path}},{triggerTurn:false});
    });
  }
  async function stop() {
    generation++;
    for(const [key,handoff]of handoffs)finishHandoff(key,handoff,false);
    if (timer) clearInterval(timer);
    timer = undefined;
    const previous = controller; const previousRouter=router;router=undefined;controller = undefined; context = undefined;
    await previousRouter?.close();
    await previous?.close();
  }
  pi.on("session_start", async (_event, ctx) => {
    await stop(); context = ctx; startupError = undefined;
    const currentGeneration = generation;
    const config = readConfig(ctx.cwd);
    try {
      if (config.mainModel) {
        const [provider, id] = splitModel(config.mainModel, customProvider ? "tada" : ctx.model?.provider || "openai");
        const model = ctx.modelRegistry.find(provider, id);
        if (!model || !await pi.setModel(model)) throw new Error(`主模型不可用：${provider}/${id}`);
      }
      pi.setThinkingLevel(config.mainThinking);
      pi.setActiveTools([...(capabilities.skills.length?["read"]:[]),"tada_tasks",...pi.getAllTools().map(tool=>tool.name).filter(name=>BERNARD_MEM_TOOLS.includes(name)),...roleMcpTools(pi,capabilities)]);
      const sessionId = ctx.sessionManager.getSessionId();
      const directory = join(config.stateRoot, createHash("sha256").update(sessionId).digest("hex").slice(0, 24));
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const store = new TaskStore(join(directory, "tasks.sqlite"), ctx.cwd, config.workspaceRoot);
      try {
        const factory = await workerFactory(config, ctx, (job, data) => store.metric(job.id, job.revision, data), options.smart?{
          extensions:[createBernardMem(bernardMemConfig(ctx.cwd,{role:'worker'}))]}:{});
        controller = new (options.smart?OriginController:Controller)(store, factory, config.maxConcurrent, () => {
          try { refresh(); } catch (error) { ctx.ui.notify(`TADA状态更新失败：${String(error)}`, "error"); }
        });
        controller.setResultHandoff((job,runId,signal)=>new Promise(resolve=>{
          const file=ctx.sessionManager.getSessionFile();
          if(signal.aborted||!file||!existsSync(file)){resolve(false);return;}
          const key=`${job.id}:${job.revision}:${runId}`;
          const handoff:Handoff={job,store,signal,resolve,cancel:()=>finishHandoff(key,handoff,false)};
          handoffs.set(key,handoff);signal.addEventListener('abort',handoff.cancel,{once:true});
        }));
        if(options.smart)router=await Router.create(controller,config,ctx,()=>{try{refresh();}catch{}});
      } catch (error) { store.close(); throw error; }
      if (generation !== currentGeneration) { await controller.close(); controller = undefined; return; }
      // Reconcile already persisted notices if a process exited between send and ledger acknowledgement.
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type === "custom_message" && entry.customType === "tada-result") {
          const details = entry.details as { task_id?: string; revision?: number } | undefined;
          if (details?.task_id && details.revision) store.notified(details.task_id, details.revision);
        }
      }
      controller.kick(); router?.kick(); refresh();
      timer = setInterval(() => {
        try { refresh(); } catch { /* contexts can become invalid during a session switch */ }
      }, 250);
      timer.unref();
    } catch (error) {
      startupError = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`TADA启动失败：${startupError}`, "error");
    }
  });
  pi.on("session_shutdown", stop);
  pi.on("before_agent_start", event => {
    startedAt = Date.now();
    return { systemPrompt: event.systemPrompt + "\n\n" + (options.smart?BERNARD_PROMPT:MAIN_PROMPT) };
  });
  pi.on("before_provider_request", event => responsesPayload(event.payload, initial.mainMaxTokens));
  pi.on("context", event => controller && !options.smart ? { messages: [...event.messages.filter(m => !(m.role === "custom" && m.customType === "tada-status")), {
    role: "user" as const, content: [{ type: "text" as const, text: roster(controller.store.list()) }], timestamp: 0,
  }] } : undefined);
  pi.on("agent_settled", () => {
    if (controller && startedAt) {
      controller.store.metric("main", 0, { latency_ms: Date.now() - startedAt }); startedAt = 0;
    }
    refresh();
  });

  if(options.smart)pi.registerTool(defineTool({
    name:'tada_tasks',label:'明确交办与选路',description:TASK_TOOL_DESCRIPTION,
    parameters:Type.Object({op:Type.Union(['query','read','submit','policy'].map(op=>Type.Literal(op))),message:Type.Optional(Type.String()),query:Type.Optional(Type.String()),read_task:Type.Optional(Type.String()),offset:Type.Optional(Type.Integer({minimum:0})),
      ...Object.fromEntries(Object.entries(WORK_ORDER_SCHEMA.properties).filter(([key])=>key!=='instruction'))},{additionalProperties:false}),
    async execute(callId,raw){
      if(!controller||!router||!context)throw new Error(startupError||'Bernard尚未启动');
      let p;try{p=parseTaskInput(raw);}catch(error){if(error instanceof TaskInputError)return inputFailure(error);throw error;}
      if(p.op==='policy')return {content:[{type:'text',text:JSON.stringify({fixed_executor:'当前独立Pi会话，不填写executor或native_options',native_options:{}})}],details:{}};
      if(p.op==='submit'){
        const user=[...context.sessionManager.getBranch()].reverse().find(entry=>entry.type==='message'&&entry.message.role==='user');
        const id=submissionId(context.sessionManager.getSessionId(),user?.id||callId,p.work!);
        const message=user?.type==='message'?user.message:undefined;
        const original=message&&'content' in message?(typeof message.content==='string'?message.content:message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n')):undefined;
        const origin={role:'front',project:context.cwd,channel:'standalone:'+context.sessionManager.getSessionId(),session_id:context.sessionManager.getSessionId(),turn_id:user?.id,confirmation:original};
        const saved=controller.store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(id);
        if(saved&&String(saved.origin)!==JSON.stringify(origin))throw Error('回执来源发生变化。');
        controller.store.db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(id,JSON.stringify(origin));
        const accepted=router.submit(id,p.work!);refresh();return {content:[{type:'text',text:JSON.stringify({...accepted,read_task:'route:'+id})}],details:accepted};
      }
      if(p.op==='read'){
        const request=readRequest(p);
        if(request.op==='route'){const row=router.get(request.id);if(!row)throw Error('派单回执不存在。');return {content:[{type:'text',text:JSON.stringify({...row,result:row.result?JSON.parse(row.result):null})}],details:{}};}
        const job=controller.store.get(controller.store.resolveId(request.id))!;
        return {content:[{type:'text',text:JSON.stringify({id:job.id,title:job.title,revision:job.revision,status:job.status,...taskResultPage(job,p.offset)})}],details:{}};
      }
      return {content:[{type:'text',text:JSON.stringify(taskSnapshot(controller.store.list(),p.query,p.offset))}],details:{}};
    }
  }));
  else pi.registerTool(defineTool({
    name: "tada_tasks", label: "TADA任务",
    description: "查看当前任务，或批量创建/修改/暂停/恢复/取消后台任务。立即返回，不等待后台工作。目标不清楚时先问用户。",
    parameters: Type.Object({ query: Type.Optional(Type.String({ description: "按任务名称或ID检索；不填则按活跃状态与最近更新时间列出" })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "任务列表分页偏移；默认0，每页24项" })), actions: Type.Optional(Type.Array(Type.Object({
      op: Type.Union([Type.Literal("start"), Type.Literal("update"), Type.Literal("pause"), Type.Literal("resume"), Type.Literal("cancel")]),
      task_id: Type.Optional(Type.String({ description: "现有任务ID，优先用完整ID" })),
      title: Type.Optional(Type.String()), instruction: Type.Optional(Type.String({ description: "新任务的充分背景，或已有任务的增量要求" })),
      cwd: Type.Optional(Type.String({ description: "仅创建任务时可设置；用户明确指定的项目路径" })),
    }), { maxItems: 50 })) }),
    async execute(callId, params) {
      if (!controller) throw new Error(startupError || "TADA尚未启动。");
      const changed = params.actions?.length ? controller.dispatch(params.actions as Action[], callId) : [];
      return { content: [{ type: "text", text: JSON.stringify({ accepted: changed.map(j => ({ id: j.id, title: j.title, revision: j.revision, status: j.status })),
        ...taskSnapshot(controller.store.list(), params.query, params.offset) }) }], details: { changed: changed.map(j => j.id) } };
    },
  }));
  pi.registerCommand("tada", {
    description: "任务列表；/tada show|update|pause|resume|cancel <ID> [要求]；/tada new 名称 | 要求 | 可选目录",
    handler: async (args, ctx) => {
      if (!controller) { ctx.ui.notify(startupError || "TADA尚未启动。", "error"); return; }
      try {
        const [op, id, ...words] = args.trim().split(/\s+/);
        const manualDispatch=(actions:Action[])=>{
          const route='cli:'+randomUUID(),origin={role:'front',project:ctx.cwd,channel:'standalone:'+ctx.sessionManager.getSessionId(),confirmation:args};
          controller!.store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run(route,JSON.stringify(origin));
          return controller!.dispatch(actions,'route:'+route);
        };
        if (!op || op === "list") {
          pi.sendMessage({ customType: "tada-status", content: controller.store.list().map(j =>
            `${j.id.slice(0, 8)} · ${j.title} · ${j.status} · v${j.revision}\n目录：${j.cwd}`).join("\n\n") || "还没有后台任务。", display: true });
        } else if (op === "show") {
          const job = controller.store.get(controller.store.resolveId(id || ""))!;
          pi.sendMessage({ customType: "tada-status", content: `${job.title} · ${job.status} · v${job.revision}\n目录：${job.cwd}\n\n` +
            controller.store.requirements(job.id).map(e => `v${e.revision} ${e.action}: ${e.text}`).join("\n") +
            `\n\n${(job.result || job.error || "").slice(0, 4000)}\n完整结果：${job.result_path || "尚无"}`, display: true });
        } else if (op === "new") {
          const [title, instruction, cwd] = args.slice(3).split("|").map(s => s.trim());
          const changed = manualDispatch([{ op: "start", title, instruction, cwd: cwd || undefined }]);
          ctx.ui.notify(`已安排：${changed[0].title} · ${changed[0].id.slice(0, 8)}`);
        } else if (["update", "pause", "resume", "cancel"].includes(op)) {
          const changed = manualDispatch([{ op: op as Action["op"], task_id: id, instruction: words.join(" ") || undefined }]);
          ctx.ui.notify(`已处理：${changed[0].title} · v${changed[0].revision} · ${changed[0].status}`);
        } else throw new Error("用法：/tada；/tada show|update|pause|resume|cancel <ID> [要求]；/tada new 名称 | 要求 | 可选目录");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
}
