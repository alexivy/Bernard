export function assertNativeProfile(root:string,kind:'codex'|'claude'):string;
export function validNativeEnvKey(name:string,kind:'codex'|'claude'):boolean;
export function parseNativeEnv(content:string):Record<string,string>;
export function nativeExecutorValues(root:string,kind:'codex'|'claude'):Record<string,string>;
export function nativeEnvironment(root:string,kind:'codex'|'claude',environment?:Record<string,string|undefined>,options?:{envKeys?:string[]}):Record<string,string|undefined>;
