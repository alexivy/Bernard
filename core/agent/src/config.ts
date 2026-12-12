import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ModelApi = "openai-responses" | "openai-completions" | "anthropic-messages" | "google-generative-ai" | "google-interactions";
export interface Config {
  cwd: string; stateRoot: string; workspaceRoot: string; maxConcurrent: number;
  mainThinking: Thinking; workerThinking: Thinking; mainModel?: string; workerModel?: string;
  baseUrl?: string; apiKey?: string; api: ModelApi;
  mainMaxTokens: number; workerMaxTokens: number; contextWindow: number;
}
export function readConfig(cwd: string): Config {
  const filename = process.env.BERNARD_ENV_FILE || process.env.TADA_ENV_FILE || resolve(cwd, "config/.env");
  if(!process.env.BERNARD_ENV_FILE&&!process.env.TADA_ENV_FILE&&!existsSync(filename)&&existsSync(resolve(cwd,'.env')))throw new Error('请先执行 start.sh --init，将旧 .env 迁入 config/.env。');
  // Read credentials into memory; do not export .env secrets into bash's environment.
  const file = existsSync(filename) ? parseEnv(readFileSync(filename, "utf8")) : {};
  const env = { ...file, ...process.env };
  const number = (key: string, fallback: number) => {
    const value = Number(env[key] || fallback);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${key}必须是正整数`);
    return value;
  };
  const thinking = (key: string, fallback: Thinking): Thinking => {
    const value = env[key] === "none" ? "off" : env[key] || fallback;
    if (!["off", "minimal", "low", "medium", "high", "xhigh"].includes(value)) throw new Error(`${key}不是支持的推理级别`);
    return value as Thinking;
  };
  const mode = env.TADA_API_MODE || "responses";
  const apiMap: Record<string, ModelApi> = {
    responses: "openai-responses",
    "openai-responses": "openai-responses",
    chat_completions: "openai-completions",
    "openai-completions": "openai-completions",
    "anthropic-messages": "anthropic-messages",
    "google-generative-ai": "google-generative-ai",
    "google-interactions": "google-interactions",
  };
  const api = apiMap[mode];
  if (!api) throw new Error("TADA_API_MODE必须是responses、chat_completions、anthropic-messages、google-generative-ai或google-interactions");
  return {
    cwd, stateRoot: resolve(cwd, env.BERNARD_STATE_ROOT || env.TADA_PI_STATE_ROOT || ".bernard/pi"),
    workspaceRoot: resolve(cwd, env.BERNARD_WORKSPACE_ROOT || env.TADA_PI_WORKSPACE_ROOT || "branch"),
    maxConcurrent: number("TADA_MAX_ACTIVE", 3),
    mainThinking: thinking("TADA_MAIN_REASONING", "low"), workerThinking: thinking("TADA_WORKER_REASONING", "high"),
    mainModel: env.TADA_MAIN_MODEL, workerModel: env.TADA_WORKER_MODEL,
    baseUrl: env.TADA_BASE_URL, apiKey: env.TADA_API_KEY,
    api,
    mainMaxTokens: number("TADA_MAIN_MAX_OUTPUT_TOKENS", 2048),
    workerMaxTokens: number("TADA_WORKER_MAX_OUTPUT_TOKENS", 16384), contextWindow: number("TADA_CONTEXT_WINDOW", 128000),
  };
}
export function providerConfig(config: Config) {
  if (!config.baseUrl || !config.apiKey) return undefined;
  const ids = [...new Set([config.mainModel, config.workerModel].filter((x): x is string => !!x && !x.includes("/")))];
  if (!ids.length) return undefined;
  return {
    baseUrl: config.baseUrl, apiKey: config.apiKey, api: config.api,
    ...(config.api === "google-interactions" ? { authHeader: true } : {}),
    models: ids.map(id => ({ id, name: id, reasoning: true, input: ["text", "image"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: config.contextWindow, maxTokens: Math.max(config.workerMaxTokens, config.mainMaxTokens) })),
  };
}
export function splitModel(value: string, defaultProvider: string): [string, string] {
  const slash = value.indexOf("/");
  return slash < 0 ? [defaultProvider, value] : [value.slice(0, slash), value.slice(slash + 1)];
}
export function responsesPayload(payload: unknown, maxTokens: number, api?: string): unknown {
  if (api && api !== "openai-responses" && api !== "azure-openai-responses" && api !== "openai-codex-responses") return undefined;
  if (!payload || typeof payload !== "object" || !("input" in payload) || !("model" in payload)) return undefined;
  const p = payload as Record<string, unknown>;
  if ("generation_config" in p || "system_instruction" in p) return undefined;
  return { ...p, store: false, max_output_tokens: maxTokens,
    include: [...new Set([...(Array.isArray(p.include) ? p.include : []), "reasoning.encrypted_content"])] };
}
