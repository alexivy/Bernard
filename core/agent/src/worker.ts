import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, getAgentDir,
  type ExtensionContext, type ExtensionFactory, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { providerConfig, responsesPayload, splitModel, type Config } from "./config.ts";
import { WORKER_PROMPT } from "./prompts.ts";
import {outboundPolicy} from './outbound-policy.ts';
import type { Job, Requirement } from "./store.ts";
import type { Worker } from "./controller.ts";
import {loopGuardExtensionPath} from '../../dependencies/loop-guard.ts';
import {roleCapabilities,type CapabilityRole} from './capabilities.ts';
import {roleCapabilitiesExtension,roleMcpTools,roleMcpToolPatterns} from './capabilities-extension.ts';
import {activityWorker,type HostActivity} from '../runtime/host-activity.ts';
import {bernardMemReview,type BernardMemPreparedReview} from './bernard-mem/index.ts';

export const NATIVE_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"];

export type SessionSpec=Pick<Job,'id'|'title'|'cwd'|'session_file'|'revision'>;
export type SessionWorkerFactory=(session:SessionSpec)=>Promise<Worker>;
export async function workerFactory(config: Config, context: ExtensionContext,
  metric: (job: SessionSpec, data: unknown) => void, options: {activity?:HostActivity;extensions?:ExtensionFactory[];createExtensions?:(session:SessionSpec)=>ExtensionFactory[];prompt?:string;tools?:string[];toolNames?:string[];role?:CapabilityRole;structuredResult?:(session:SessionSpec)=>unknown;cacheKey?:string} = {}): Promise<SessionWorkerFactory> {
  mkdirSync(config.stateRoot, { recursive: true, mode: 0o700 });
  const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false,
    authPath: join(config.stateRoot, "runtime-auth.json"), modelsPath: null });
  const provider = providerConfig(config);
  if (provider) runtime.registerProvider("tada", provider);
  const factory:SessionWorkerFactory=async (job: SessionSpec) => {
  const extensions=[...(options.extensions||[]),...(options.createExtensions?.(job)||[])];
  const selection = config.workerModel || (context.model ? `${context.model.provider}/${context.model.id}` : "");
  if (!selection) throw new Error("请先在Pi中选择模型，或配置TADA_WORKER_MODEL。");
  const [providerId, modelId] = splitModel(selection, provider ? "tada" : context.model?.provider || "openai");
  // Resolve the selected Pi provider's credentials without changing global Pi configuration.
  if (providerId !== "tada") {
    const selected = context.modelRegistry.find(providerId, modelId);
    if (!selected) throw new Error(`找不到后台模型：${providerId}/${modelId}`);
    const auth = await context.modelRegistry.getApiKeyAndHeaders(selected);
    if (!auth.ok) throw new Error(auth.error);
    const registered = context.modelRegistry.getRegisteredProviderConfig(providerId);
    const headers = Object.fromEntries(Object.entries(auth.headers || {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    runtime.registerProvider(providerId, { ...registered, api: selected.api, baseUrl: auth.baseUrl || selected.baseUrl,
      apiKey: auth.apiKey, headers: { ...selected.headers, ...headers }, models: [{ ...selected }] });
  }
  const model = runtime.getModel(providerId, modelId) || context.modelRegistry.find(providerId, modelId);
  if (!model) throw new Error(`找不到后台模型：${providerId}/${modelId}`);
    mkdirSync(job.cwd, { recursive: true });
    const settings = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 19 }, compaction: { enabled: true } });
    let capabilityApi:ExtensionAPI|undefined;
    const extension: ExtensionFactory = pi => {
      capabilityApi=pi;
      if(options.role==='router'){
       pi.on('before_agent_start',event=>{event.systemPromptOptions.customPrompt=options.prompt;event.systemPromptOptions.appendSystemPrompt='';event.systemPromptOptions.contextFiles=[];event.systemPromptOptions.skills=[];});
       pi.on('tool_call',event=>{
        const allowed=event.toolName==='tada_catalog'||event.toolName==='tada_route';
        // MCP author hints are not a permission grant. Unclassified tools, code
        // execution are closed. Only the broker-owned route tool may submit a plan.
        if(!allowed)return {block:true,reason:'router_read_only'};
       });
      }
      pi.on("before_provider_request", event => {
        const payload = responsesPayload(event.payload, config.workerMaxTokens) as Record<string, unknown> | undefined;
        // Each route uses a fresh session; share the cache bucket so the fixed rules/tools prefix can hit.
        return payload && options.cacheKey && "prompt_cache_key" in payload && payload.prompt_cache_key !== undefined ? { ...payload, prompt_cache_key: options.cacheKey } : payload;
      });
    };
    const capabilities=options.role==='router'?{root:config.cwd,role:'router' as const,skills:[],servers:[],autoEnableCodemode:false}:roleCapabilities(config.cwd,options.role||'branch');
    // Pi includes a selected Skill catalog only when a public file reader is
    // available. Router otherwise has no native tools; selected skills need read.
    const roleTools=[...new Set([...(options.tools||NATIVE_TOOLS),...(capabilities.skills.length?['read']:[])])];
    const loader = new DefaultResourceLoader({ cwd: job.cwd, agentDir: getAgentDir(), settingsManager: settings,
      noExtensions: true, noSkills:true, noPromptTemplates: true, noThemes: true,
      appendSystemPrompt: [options.prompt || WORKER_PROMPT], additionalExtensionPaths:[loopGuardExtensionPath()],extensionFactories: [extension,...extensions,...(options.role==='router'?[]:[roleCapabilitiesExtension(options.role||'branch',config.cwd)]),outboundPolicy] });
    await loader.reload();
    if(loader.getExtensions().errors.length)throw new Error("后台扩展加载失败，未启动执行。" );
    const sessionsDir = join(config.stateRoot, "worker-sessions", job.id);
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    if(options.role==='ihub'&&job.session_file&&!existsSync(job.session_file))throw Error('ihub_session_unavailable');
    const manager = job.session_file && existsSync(job.session_file) ? SessionManager.open(job.session_file) : SessionManager.create(job.cwd, sessionsDir);
    const { session } = await createAgentSession({ cwd: job.cwd, modelRuntime: runtime, model,
      thinkingLevel: config.workerThinking, settingsManager: settings, sessionManager: manager,
      resourceLoader: loader, tools:[...roleTools,...(options.toolNames||[]),...(extensions.length?['bernard_mem_memory','bernard_mem_context','tada_catalog',...(options.role==='router'?['tada_route']:[])]:[]),...roleMcpToolPatterns(capabilities)] });
    await session.bindExtensions({ mode: "json" });
    if(extensions.length)session.setActiveToolsByName([...new Set([...roleTools,...(options.toolNames||[]),...session.getAllTools().map(tool=>tool.name).filter(name=>name.startsWith('bernard_mem_')||name==='tada_catalog'||options.role==='router'&&name==='tada_route'),...roleMcpTools(capabilityApi!,capabilities)])]);
    let appliedRevision = 0;
    for (const message of session.messages) {
      if (message.role !== "user") continue;
      const value = typeof message.content === "string" ? message.content : message.content.filter(b => b.type === "text").map(b => b.text).join("\n");
      const match = value.match(/^\[TADA requirements through v(\d+)\]/);
      if (match) appliedRevision = Math.max(appliedRevision, Number(match[1]));
    }
    let aborted=false,preparedReview:BernardMemPreparedReview|undefined;
    session.subscribe(event => {
      if(event.type==='agent_settled'&&event.aborted)aborted=true;
      if (event.type === "message_end" && event.message.role === "assistant") {
        metric(job, { usage: event.message.usage, stopReason: event.message.stopReason });
      }
    });
    return {
      sessionFile: session.sessionFile!, appliedRevision,
      async run(events: Requirement[], revision: number) {
        aborted=false;
        const prompt = options.role==='router'||options.role==='ihub'?events.map(e=>e.text).join('\n'):`[TADA requirements through v${revision}]\n任务：${job.title}\n工作目录：${job.cwd}\n` +
          events.map(e => `要求v${e.revision}（${e.action}）：${e.text}`).join("\n\n") +
          "\n\n按全部仍有效的约束继续执行；若上次执行中断，先核查现有成果。";
        await session.prompt(prompt, { expandPromptTemplates: false });
        if(aborted)throw new Error('后台执行已中止，会话与成果保留。');
        const last = [...session.messages].reverse().find(m => m.role === "assistant");
        if (last?.role === "assistant" && ["error", "aborted"].includes(last.stopReason)) throw new Error(last.errorMessage || `后台${last.stopReason}`);
        const structured=options.structuredResult?.(job);
        if(structured!==undefined)return JSON.stringify(structured);
        const answer = session.getLastAssistantText();
        if (!answer?.trim()) throw new Error("后台没有返回有效结果。");
        preparedReview=bernardMemReview(session.sessionId)?.prepare();
        return answer;
      },
      get review(){const capsule=preparedReview;return capsule?(signal:AbortSignal)=>capsule.run(signal):undefined;},
      abort: async()=>{await Promise.allSettled([session.abort(),preparedReview?.dispose()]);},
      async dispose(){
        try{await preparedReview?.dispose();}
        finally{try{await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});}finally{session.dispose();}}
      },
    };
  };
  return activityWorker(options.activity,options.role||'branch',factory);
}
