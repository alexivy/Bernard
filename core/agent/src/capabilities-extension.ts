import {createMcpExtension,createToolSearchExtension,createCodemodeExtension,type ExtensionAPI,type ExtensionFactory} from '@earendil-works/pi-coding-agent';
import {capabilityRoot,capabilityRole,roleCapabilities,type CapabilityRole,type RoleCapabilities} from './capabilities.ts';

export function roleMcpToolPatterns(profile:RoleCapabilities):string[]{
  const enabled=profile.servers.filter(server=>server.config.enabled!==false);
  if(!enabled.length)return [];
  const exposures=new Set(enabled.flatMap(server=>[server.config.exposure||'codemode',...Object.values(server.config.toolExposure||{})]));
  return [...enabled.map(server=>'mcp__'+server.name.replaceAll('-','_')+'__*'),
    ...(exposures.has('codemode')&&profile.autoEnableCodemode?['codemode']:[]),...(exposures.has('deferred')?['tool_search']:[]),
    'list_mcp_resources','list_mcp_resource_templates','read_mcp_resource'];
}

/** Preserve only active MCP tools: Pi itself controls direct/deferred/hidden exposure. */
export function roleMcpTools(pi:ExtensionAPI,profile:RoleCapabilities):string[]{
  const prefixes=profile.servers.filter(server=>server.config.enabled!==false).map(server=>'mcp__'+server.name.replaceAll('-','_')+'__');
  return pi.getActiveTools().filter(name=>prefixes.some(prefix=>name.startsWith(prefix))||prefixes.length>0&&['codemode','tool_search','list_mcp_resources','list_mcp_resource_templates','read_mcp_resource'].includes(name));
}
export function roleCapabilitiesExtension(role:CapabilityRole=capabilityRole(),root=capabilityRoot()):ExtensionFactory{
  return pi=>{
    const profile=roleCapabilities(root,role);
    pi.on('resources_discover',()=>({skillPaths:profile.skills.map(skill=>skill.filePath)}));
    // Third-party SDK hosts can construct their own loader. The public prompt
    // hook keeps their default-discovered catalogs out of this role's prompt.
    pi.on('before_agent_start',event=>{event.systemPromptOptions.skills=profile.skills;});
    createCodemodeExtension()(pi);createToolSearchExtension()(pi);
    createMcpExtension({loadConfig:()=>{
      // The app owns MCP configuration; do not inherit global/project files or
      // unrelated extension registrations when constructing this role's client.
      for(const server of pi.getMcpServers())if(!profile.servers.some(selected=>selected.name===server.name))pi.unregisterMcpServer(server.name);
      return {servers:profile.servers,errors:[],autoEnableCodemode:profile.autoEnableCodemode};
    },updateConfig:()=>{throw new Error('请编辑 config/mcp.json 和 config/agents.json，然后重启实例。');}})(pi);
  };
}
