export function validateLLMProxy(value?:string):string;
export function captureNodeEnvProxy():unknown;
export function restoreNodeEnvProxy():boolean;
export function applyNodeLLMProxyEnv(baseEnv?:NodeJS.ProcessEnv,rawProxy?:string):NodeJS.ProcessEnv;
