import { existsSync,readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

/** Main conversation context management. Token budgets follow the main
 * model's context window, so only the ratios are configured. */
export interface MainContextConfig { softRatio:number; keepRatio:number; summaryRatio:number; autoCompact:boolean; }
export const MAIN_CONTEXT_DEFAULTS:MainContextConfig={softRatio:.48,keepRatio:.12,summaryRatio:.037,autoCompact:true};

export function mainContextConfig(cwd:string, overrides:Partial<MainContextConfig>={}):MainContextConfig {
  const filename=process.env.BERNARD_ENV_FILE||resolve(cwd,'config/.env');
  const env={...(existsSync(filename)?parseEnv(readFileSync(filename,'utf8')):{}),...process.env};
  const ratio=(key:string,fallback:number)=>{
    const raw=env[key];if(raw===undefined||raw==='')return fallback;
    const value=Number(raw);
    if(!Number.isFinite(value)||value<=0||value>=1)throw new Error(`${key}必须是0到1之间的小数`);
    return value;
  };
  const value:MainContextConfig={softRatio:ratio('BERNARD_MAIN_COMPACT_RATIO',MAIN_CONTEXT_DEFAULTS.softRatio),
    keepRatio:ratio('BERNARD_MAIN_KEEP_RATIO',MAIN_CONTEXT_DEFAULTS.keepRatio),
    summaryRatio:ratio('BERNARD_MAIN_SUMMARY_RATIO',MAIN_CONTEXT_DEFAULTS.summaryRatio),
    autoCompact:env.BERNARD_MAIN_AUTO_COMPACT!=='false',...overrides};
  if(value.keepRatio>=value.softRatio)throw new Error('BERNARD_MAIN_KEEP_RATIO必须小于BERNARD_MAIN_COMPACT_RATIO');
  return value;
}

/** Concrete budgets for one model. Summary output never exceeds the model's
 * own output limit; compaction never starts beyond the safe share of input. */
export function mainContextBudget(config:MainContextConfig,model:{contextWindow:number;maxTokens:number},systemPromptChars:number){
  const window=model.contextWindow;
  const summary=Math.max(256,Math.min(model.maxTokens,Math.floor(window*config.summaryRatio)));
  const available=Math.max(0,window-Math.ceil(systemPromptChars/2)-summary-4096);
  const soft=Math.min(Math.floor(window*config.softRatio),Math.floor(available*.7));
  const keep=Math.floor(window*config.keepRatio);
  return {soft,keep,summary};
}
