"""Derive only the owned Codex MCP block from the existing private Pi config."""
from pathlib import Path
import json,tomllib,os,fcntl,re,argparse,sys

BEGIN='# BEGIN BERNARD PI MCP MIRROR'
END='# END BERNARD PI MCP MIRROR'
def source_servers(home):
 d=json.loads((home/'.pi/agent/mcp.json').read_text())
 servers=d.get('mcpServers')
 if not isinstance(servers,dict):raise ValueError('MCP_SOURCE_SCHEMA')
 for name,s in servers.items():
  if not re.fullmatch(r'[A-Za-z0-9_-]+',name) or not isinstance(s,dict):raise ValueError('MCP_SOURCE_ENTRY')
 return servers
def remove_block(text):
 if BEGIN not in text and END not in text:return text
 if text.count(BEGIN)!=1 or text.count(END)!=1:raise ValueError('MCP_BLOCK_AMBIGUOUS')
 a,b=text.split(BEGIN);_,c=b.split(END);return a.rstrip()+c
def build_block(home,servers):
 quote=lambda x:json.dumps(x,ensure_ascii=False)
 lines=[BEGIN,'# Generated from ~/.pi/agent/mcp.json; never edit credentials here.']
 for name,s in servers.items():
  lines += ['',f'[mcp_servers.{quote(name)}]', 'enabled = '+str(not s.get('disabled',False) and s.get('enabled',True)).lower(),'startup_timeout_sec = 60','tool_timeout_sec = 120','default_tools_approval_mode = "writes"']
  if s.get('url'):
   if not isinstance(s['url'],str) or not s['url'].startswith(('http://','https://')):raise ValueError('MCP_URL_SCHEMA')
   lines.append('url = '+quote(s['url']))
   headers=s.get('headers',{})
   if headers:
    if not isinstance(headers,dict) or not all(isinstance(k,str) and isinstance(v,str) for k,v in headers.items()):raise ValueError('MCP_HEADERS_SCHEMA')
    lines.append('http_headers = { '+', '.join(quote(k)+' = '+quote(v) for k,v in headers.items())+' }')
  elif isinstance(s.get('command'),str):
   lines += ['command = '+quote(sys.executable),'args = '+quote([str(Path(__file__).resolve().with_name('pi-mcp-stdio.py')),name,'--home',str(home)]),
             'env_vars = '+quote(['HOME','USERPROFILE','PATH','PATHEXT','SYSTEMROOT','SHELL','TMPDIR','TMP','TEMP','PREFIX','TERMUX_VERSION','ANDROID_ROOT','ANDROID_DATA','BERNARD_WORKSPACE','BERNARD_RUN_ROOT'])]
  else:raise ValueError('MCP_TRANSPORT_UNSUPPORTED')
 lines += ['',END,''];return '\n'.join(lines)
def sync(home):
 state=home/'.local/state/bernard-mcp-parity-20261026';state.mkdir(parents=True,exist_ok=True,mode=0o700)
 with (state/'sync.lock').open('a') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX)
  servers=source_servers(home);path=home/'.codex/config.toml';old=path.read_text();base=remove_block(old);existing=tomllib.loads(base)
  if set(servers)&set(existing.get('mcp_servers',{})):raise ValueError('MCP_NAME_COLLISION')
  new=base.rstrip()+'\n\n'+build_block(home,servers);parsed=tomllib.loads(new)
  # Provider, auth helper, plugin and all unowned settings must be identical.
  check=dict(parsed);check.pop('mcp_servers',None);prior=dict(existing);prior.pop('mcp_servers',None)
  if check!=prior:raise ValueError('UNOWNED_CONFIG_CHANGED')
  changed=new!=old
  if changed:
   if path.read_text()!=old:raise ValueError('CODEX_CONFIG_CHANGED_DURING_SYNC')
   tmp=path.with_name('config.toml.bernard-mcp.tmp');tmp.write_text(new);tmp.chmod(0o600);os.replace(tmp,path)
  return {'servers':list(servers),'changed':changed,'source':'existing-private-pi-config','private_mirror_mode':oct(path.stat().st_mode&0o777)}
if __name__=='__main__':
 p=argparse.ArgumentParser();p.add_argument('--quiet',action='store_true');a=p.parse_args();os.umask(0o077)
 try:
  result=sync(Path.home())
  if not a.quiet:print(json.dumps(result))
 except Exception as e:
  print('BERNARD_MCP_SYNC_FAILED:'+type(e).__name__,file=__import__('sys').stderr);raise SystemExit(78)
