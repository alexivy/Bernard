import {existsSync,lstatSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {basename,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {loadSkills,type Skill,type McpExtensionOptions} from '@earendil-works/pi-coding-agent';
type McpServerConfig=ReturnType<NonNullable<McpExtensionOptions['loadConfig']>>['servers'][number]['config'];

export const CAPABILITY_ROLES=['main','branch'] as const;
export type CapabilityRole=typeof CAPABILITY_ROLES[number];
export type CapabilityRefs={skills:string[];mcp:string[]};
export type RoleCapabilities={root:string;role:CapabilityRole;skills:Skill[];autoEnableCodemode:boolean;servers:{name:string;config:McpServerConfig;source:string;scope:'global'}[]};
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const namePattern=/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const fail=(field:string):never=>{throw new Error(`Bernard 能力配置无效：${field}`);};
function json(filename:string,fallback:unknown):unknown{
  if(!existsSync(filename))return fallback;
  try{return JSON.parse(readFileSync(filename,'utf8'));}catch{return fail(filename+'：需要合法 JSON');}
}
function references(value:unknown,field:string):string[]{
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.some(name=>typeof name!=='string'||!namePattern.test(name))||new Set(value).size!==value.length)return fail(field+'：需要不重复的名称数组（字母、数字、下划线、连字符）');
  return value;
}
function skillReferences(value:unknown,field:string):string[]{
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.some(entry=>typeof entry!=='string'||!entry.trim()||entry.includes('\0'))||new Set(value).size!==value.length)return fail(field+'：需要不重复的 Skill 路径数组');
  return value;
}
function configJson(root:string,name:string,fallback:unknown):unknown{
  const override=(name==='agents'?process.env.BERNARD_AGENTS_FILE:name==='mcp'?process.env.BERNARD_MCP_FILE:undefined)?.trim();
  if(override){
    const base=realpathSync(resolve(root)),target=resolve(override),rel=relative(base,target);
    if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))return fail(`${name}.json：覆盖路径必须在实例运行根内`);
    if(!existsSync(target))return fallback;
    const info=lstatSync(target);
    if(info.isSymbolicLink()||!info.isFile())return fail(`${name}.json：覆盖路径必须是普通文件`);
    return json(target,fallback);
  }
  const filename=join(root,'config',name+'.json');
  if(!existsSync(filename)&&existsSync(join(root,'Bernard',name+'.json')))return fail(`请先执行 start.sh --init，将旧配置迁入 config/${name}.json`);
  return json(filename,fallback);
}
export function capabilityRoot(cwd=process.cwd()):string{return resolve(process.env.BERNARD_RUN_ROOT||process.env.BERNARD_WORKSPACE||cwd);}
export function capabilityRole():CapabilityRole{
  const role=process.env.BERNARD_ROLE||'front';
  if(role==='front')return 'main';
  if(role==='worker')return 'branch';
  if(CAPABILITY_ROLES.includes(role as CapabilityRole))return role as CapabilityRole;
  return fail('未知角色');
}
export function capabilityRefs(root:string):Record<CapabilityRole,CapabilityRefs>{
  const filename=join(root,'config/agents.json'),input=configJson(root,'agents',{});
  if(!record(input))return fail(filename+'：需要角色对象');
  if(Object.keys(input).some(key=>!CAPABILITY_ROLES.includes(key as CapabilityRole)))return fail(filename+'：仅支持 main、branch');
  return Object.fromEntries(CAPABILITY_ROLES.map(role=>{
    const entry=input[role]??{};
    if(!record(entry)||Object.keys(entry).some(key=>!['skills','mcp'].includes(key)))return fail(`${filename} ${role}：仅支持 skills、mcp`);
    return [role,{skills:skillReferences(entry.skills,`${role}.skills`),mcp:references(entry.mcp,`${role}.mcp`)}];
  })) as Record<CapabilityRole,CapabilityRefs>;
}
function skillPath(root:string,entry:string):string{
  const target=resolve(root,entry),filename=existsSync(target)&&statSync(target).isDirectory()?join(target,'SKILL.md'):target;
  if(basename(filename)!=='SKILL.md'||!existsSync(filename)||!statSync(filename).isFile())return fail(`${entry}：需要存在的 Skill 目录或 SKILL.md，相对路径按启动运行目录解析`);
  return realpathSync(filename);
}
export function roleCapabilities(root:string,role:CapabilityRole):RoleCapabilities{
  root=resolve(root);const refs=capabilityRefs(root)[role];
  const paths=refs.skills.map(entry=>skillPath(root,entry));
  if(new Set(paths).size!==paths.length)return fail(`${role}.skills：不同路径引用了同一个 Skill`);
  const loaded=paths.length?loadSkills({cwd:root,agentDir:root,skillPaths:paths,includeDefaults:false}):{skills:[],diagnostics:[]};
  if(loaded.diagnostics.length||loaded.skills.length!==paths.length)return fail(`${role}.skills：请检查 SKILL.md 的 description、名称格式及重复项`);
  const filename=join(root,'config/mcp.json'),input=configJson(root,'mcp',{mcpServers:{}});
  if(!record(input)||Object.keys(input).some(key=>!['mcpServers','autoEnableCodemode'].includes(key))||!record(input.mcpServers))return fail(filename+'：需要 mcpServers 对象');
  if(input.autoEnableCodemode!==undefined&&typeof input.autoEnableCodemode!=='boolean')return fail(filename+'：autoEnableCodemode 需要布尔值');
  const definitions=input.mcpServers,namespaces=new Set<string>();
  const servers=refs.mcp.map(name=>{
    const raw=definitions[name];
    if(!record(raw))return fail(`${role}.mcp ${name}：服务未在 config/mcp.json 定义`);
    const ns=name.replaceAll('-','_');if(namespaces.has(ns))return fail(`${role}.mcp：服务名称的 MCP 命名空间重复`);namespaces.add(ns);
    const config={...raw};
    if(typeof config.url==='string'){
      let url:URL;try{url=new URL(config.url);}catch{return fail(`mcp ${name}.url`);}
      if(!['http:','https:'].includes(url.protocol)||config.command!==undefined||config.type!==undefined&&config.type!=='http')return fail(`mcp ${name}：HTTP 服务使用 http(s) URL`);
    }else{
      if(typeof config.command!=='string'||!config.command.trim()||config.type!==undefined&&config.type!=='stdio')return fail(`mcp ${name}.command / type`);
      if(config.args!==undefined&&(!Array.isArray(config.args)||config.args.some(arg=>typeof arg!=='string')))return fail(`mcp ${name}.args`);
      if(config.cwd!==undefined&&typeof config.cwd!=='string')return fail(`mcp ${name}.cwd`);
      config.cwd=resolve(root,config.cwd as string||'.');
      if(config.command.includes('/')&&!isAbsolute(config.command))config.command=resolve(root,config.command);
    }
    for(const field of ['env','headers'])if(config[field]!==undefined&&(!record(config[field])||Object.values(config[field]).some(value=>typeof value!=='string')))return fail(`mcp ${name}.${field}`);
    if(config.enabled!==undefined&&typeof config.enabled!=='boolean')return fail(`mcp ${name}.enabled`);
    if(config.timeout!==undefined&&(typeof config.timeout!=='number'||!Number.isFinite(config.timeout)||config.timeout<=0))return fail(`mcp ${name}.timeout`);
    const exposures=['direct','deferred','codemode','hidden'];
    if(config.exposure!==undefined&&!exposures.includes(String(config.exposure)))return fail(`mcp ${name}.exposure`);
    if(config.toolExposure!==undefined&&(!record(config.toolExposure)||Object.values(config.toolExposure).some(value=>!exposures.includes(String(value)))))return fail(`mcp ${name}.toolExposure`);
    return {name,config:config as unknown as McpServerConfig,source:filename,scope:'global' as const};
  });
  return {root,role,skills:loaded.skills,servers,autoEnableCodemode:input.autoEnableCodemode!==false};
}
