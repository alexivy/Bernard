"""Launch the original Pi MCP entry directly; no shell or credential output."""
from pathlib import Path
import argparse,json,os,sys,shutil,re

def native_launch(binary,args,environ,platform=None):
 env=dict(environ);platform=platform or sys.platform
 termux=platform=='android' or (platform.startswith('linux') and (env.get('TERMUX_VERSION') or 'com.termux' in env.get('PREFIX','')))
 if termux:
  env.pop('LD_PRELOAD',None)
  return '/system/bin/env',['env',binary,*args],env
 return binary,[binary,*args],env

def launch_error(error):
 messages={
  'BAD_SERVER_NAME':'服务器名称只能包含字母、数字、下划线和连字符。',
  'SERVER_NOT_ENABLED_STDIO':'服务器未启用或为URL服务；此入口仅启动已启用的stdio服务。',
  'SERVER_LAUNCH_SCHEMA':'command、args或env类型不合法；检查MCP配置。',
  'MCP_EXECUTABLE_NOT_FOUND':'PATH中找不到配置的MCP可执行程序；检查安装及command。',
 }
 code=str(error) if isinstance(error,ValueError) and str(error) in messages else None
 if code:return {'code':code,'message':messages[code]}
 if isinstance(error,json.JSONDecodeError):return {'code':'MCP_CONFIG_INVALID_JSON','message':'MCP配置不是合法JSON；检查语法。'}
 if isinstance(error,KeyError):return {'code':'MCP_CONFIG_ENTRY_MISSING','message':'MCP配置缺少服务器条目或必需字段；检查mcpServers及command。'}
 if isinstance(error,OSError):return {'code':'MCP_LAUNCH_OS_ERROR','message':'无法读取配置、进入工作目录或执行程序；检查文件存在性、权限及平台入口。','errno':error.errno}
 return {'code':'MCP_LAUNCH_FAILED','message':'MCP启动失败；检查服务器配置及平台运行环境。','type':type(error).__name__}
def launch_spec(home,name,environ):
 if not re.fullmatch(r'[A-Za-z0-9_-]+',name):raise ValueError('BAD_SERVER_NAME')
 servers=json.loads((home/'.pi/agent/mcp.json').read_text())['mcpServers'];s=servers[name]
 if s.get('disabled',False) or not s.get('enabled',True) or s.get('url'):raise ValueError('SERVER_NOT_ENABLED_STDIO')
 cmd=s['command'];args=s.get('args',[]);extra=s.get('env',{})
 if not isinstance(cmd,str) or not isinstance(args,list) or not all(isinstance(x,str) for x in args) or not isinstance(extra,dict) or not all(isinstance(k,str) and isinstance(v,str) for k,v in extra.items()):raise ValueError('SERVER_LAUNCH_SCHEMA')
 env={**environ,**extra}
 cwd=s.get('cwd') or env.get('BERNARD_WORKSPACE') or env.get('BERNARD_RUN_ROOT') or os.getcwd()
 if not isinstance(cwd,str):raise ValueError('SERVER_LAUNCH_SCHEMA')
 cwd=str(Path(cwd).resolve())
 # Resolve relative executables/PATH entries against the server's actual cwd.
 search_path=os.pathsep.join(str(Path(cwd)/p) if not os.path.isabs(p) else p for p in env.get('PATH',os.defpath).split(os.pathsep))
 binary=str(Path(cwd)/cmd) if os.path.dirname(cmd) else shutil.which(cmd,path=search_path)
 if not binary:raise ValueError('MCP_EXECUTABLE_NOT_FOUND')
 return binary,args,env,cwd
if __name__=='__main__':
 os.umask(0o077)
 stage='configuration'
 try:
  parser=argparse.ArgumentParser();parser.add_argument('name');parser.add_argument('--home',type=Path,default=Path.home());options=parser.parse_args()
  binary,args,env,cwd=launch_spec(options.home,options.name,os.environ)
  stage='working_directory'
  os.chdir(cwd)
  stage='execute'
  executable,argv,env=native_launch(binary,args,env)
  os.execve(executable,argv,env)
 except Exception as e:
  print('BERNARD_MCP_LAUNCH_FAILED:'+json.dumps({**launch_error(e),'stage':stage},ensure_ascii=False),file=sys.stderr);raise SystemExit(78)
