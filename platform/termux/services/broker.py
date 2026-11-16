"""Phone-private Bernard broker supervisor; no inbound network listener."""
from pathlib import Path
import fcntl,json,os,signal,socket,subprocess,sys,time
os.umask(0o077)
home=Path.home();source=Path(os.environ.get('BERNARD_SOURCE_ROOT',Path(__file__).resolve().parents[3]));app=source/'core/agent/runtime'
workspace=Path(os.environ.get('BERNARD_RUN_ROOT') or Path.cwd()).expanduser().resolve()
state=Path(os.environ.get('BERNARD_AGENT_STATE',home/'.local/share/bernard-agent'))
state.mkdir(parents=True,exist_ok=True,mode=0o700)
pidfile=state/'supervisor.pid';action=sys.argv[1] if len(sys.argv)>1 else 'status'
def pid():
 try:
  value=int(pidfile.read_text());args=Path('/proc')/str(value)/'cmdline'
  return value if str(Path(__file__).resolve()).encode() in args.read_bytes().split(b'\0') else None
 except (OSError,ValueError):return None
def health():
 try:
  with socket.socket(socket.AF_UNIX) as s:
   s.settimeout(2);s.connect(str(state/'broker.sock'));s.sendall(b'{"op":"health"}\n')
   return json.loads(s.makefile('rb').readline())
 except (OSError,ValueError):return {'ok':False}
if action=='status':print(json.dumps({'running':bool(pid()),'health':health()}));raise SystemExit()
if action=='stop':
 if pid():os.kill(pid(),signal.SIGTERM)
 raise SystemExit()
if action=='start':
 if pid():print(json.dumps({'already_running':True,'health':health()}));raise SystemExit()
 env=os.environ.copy();env.pop('LD_PRELOAD',None)
 with (state/'supervisor.log').open('ab') as out:
  process=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),'run'],env=env,stdin=subprocess.DEVNULL,stdout=out,stderr=out,start_new_session=True)
 for _ in range(60):
  current=health()
  if current.get('ok'):print(json.dumps({'started':True,'pid':process.pid,'health':current}));raise SystemExit()
  if process.poll() is not None:break
  time.sleep(.5)
 print(json.dumps({'started':False,'health':health()}));raise SystemExit(1)
if action!='run':raise SystemExit('start | stop | status')
with (state/'supervisor.lock').open('w') as lock:
 fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB);pidfile.write_text(str(os.getpid()))
 stopping=False;child=None
 def stop(*_):
  global stopping
  stopping=True
  if child and child.poll() is None:child.terminate()
 signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
 prefix=home.parent/'usr';env=os.environ.copy();env.update({
  'LD_PRELOAD':str(prefix/'lib/libtermux-exec.so'),'PI_CODING_AGENT_DIR':str(home/'.pi/agent'),'BERNARD_RUN_ROOT':str(workspace),
  'A2A_SERVER_ENABLED':'false','PI_OFFLINE':'1','BERNARD_ROLE':'worker','BERNARD_MAIN_ONLY':'1','BERNARD_MEM_MEMORY_ROOT':env.get('BERNARD_MEM_MEMORY_ROOT') or str(workspace/'Bernard'),
  'NODE_OPTIONS':'--require='+str(source/'platform/termux/node.cjs'),
 })
 try:
  while not stopping:
   with (state/'broker.log').open('ab') as out:
    child=subprocess.Popen([str(prefix/'bin/node'),'--experimental-strip-types',str(app/'broker.ts')],cwd=workspace,env=env,stdin=subprocess.DEVNULL,stdout=out,stderr=out)
    child.wait()
   if not stopping:time.sleep(5)
 finally:
  if child and child.poll() is None:
   child.terminate()
   try:child.wait(timeout=15)
   except subprocess.TimeoutExpired:child.kill();child.wait()
  pidfile.unlink(missing_ok=True)
