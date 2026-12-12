export function assertNativeProfile(root:string,kind:'codex'|'claude'|'agy'):string;
export function validNativeEnvKey(name:string,kind:'codex'|'claude'|'agy'):boolean;
export function parseNativeEnv(content:string):Record<string,string>;
export function nativeExecutorValues(root:string,kind:'codex'|'claude'|'agy'):Record<string,string>;
export function nativeEnvironment(root:string,kind:'codex'|'claude'|'agy',environment?:Record<string,string|undefined>,options?:{envKeys?:string[];platform?:NodeJS.Platform;hostHome?:string}):Record<string,string|undefined>;
