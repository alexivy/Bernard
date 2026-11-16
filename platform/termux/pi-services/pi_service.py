import fcntl,json,os,signal,subprocess,sys,time,shutil
from pathlib import Path
os.umask(0o077)
home=Path.home();root=Path(os.environ.get('BERNARD_A2A_PROFILE',home/'.pi/agent'));run=root/'service';run.mkdir(parents=True,exist_ok=True)
workspace=Path(os.environ.get('BERNARD_RUN_ROOT') or Path.cwd()).expanduser().resolve()
pidfile=run/'supervisor.pid'
if len(sys.argv)<2:raise SystemExit('start | status | stop | run')
cmd=sys.argv[1]
def alive(pid):
 try:os.kill(pid,0);return True
 except ProcessLookupError:return False
if cmd=='start':
 if pidfile.exists() and alive(int(pidfile.read_text())):print('already running');raise SystemExit()
 with (run/'supervisor.log').open('ab') as log:
  p=subprocess.Popen([sys.executable,__file__,'run'],stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
 print(json.dumps({'started':True,'pid':p.pid}));raise SystemExit()
if cmd=='status':
 pid=int(pidfile.read_text()) if pidfile.exists() else None
 print(json.dumps({'running':bool(pid and alive(pid)),'pid':pid}));raise SystemExit()
if cmd=='stop':
 if pidfile.exists():os.kill(int(pidfile.read_text()),signal.SIGTERM)
 raise SystemExit()
lock=(run/'supervisor.lock').open('w');fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
pidfile.write_text(str(os.getpid()));child=None;stopping=False
def stop(*_):
 global stopping
 stopping=True
 if child and child.poll() is None:child.terminate()
signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
env=os.environ.copy();env['PI_OFFLINE']='1';env['NO_COLOR']='1';env['BERNARD_RUN_ROOT']=str(workspace)
env['PI_CODING_AGENT_DIR']=str(root);env['A2A_SERVER_ENABLED']='true'
env['BERNARD_ROLE']='a2a';env.pop('BERNARD_MAIN_HISTORY_TOKEN',None)
source=Path(os.environ.get('BERNARD_SOURCE_ROOT',Path(__file__).resolve().parents[3]))
helper=source/'platform/termux/node.cjs'
pi_command=[str(home.parent/'usr/bin/pi')]
if env.get('BERNARD_SOURCE_ROOT'):
 node=shutil.which('node')
 if not node:raise SystemExit('Node.js is required')
 pi_command=[node,str(source/'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')]
if helper.exists():env['NODE_OPTIONS']=(env.get('NODE_OPTIONS','')+' --require='+str(helper)).strip()
try:
 while not stopping:
  child=subprocess.Popen([*pi_command,'--mode','rpc','--no-session','--no-approve'],cwd=workspace,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
  # Keep stdin open, consume RPC output, persist only to an app-private bounded log.
  with (run/'pi.log').open('a') as log:
   for line in child.stdout:
    if log.tell()>2_000_000:log.seek(0);log.truncate()
    log.write(line);log.flush()
  code=child.wait()
  if not stopping:print('Pi exited:',code,flush=True);time.sleep(10)
finally:
 if child and child.poll() is None:child.terminate()
 pidfile.unlink(missing_ok=True)
