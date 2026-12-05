import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const source=fileURLToPath(new URL('../../../',import.meta.url));
const chromeCandidates=[process.env.BERNARD_TEST_CHROME,
  join(source,'.build/test-browsers/chromium/Chromium.app/Contents/MacOS/Chromium'),
  join(source,'.build/test-browsers/chromium/chrome'),join(source,'.build/test-browsers/chromium/chromium')].filter(Boolean);
const chrome=chromeCandidates.find(existsSync);
const python=['/usr/bin/python3','/usr/local/bin/python3'].find(existsSync);
const ptyRelay=`import os,pty,signal,sys
pid,fd=pty.fork()
if pid==0:
    os.execv(sys.argv[1],sys.argv[1:])
def forward(sig,frame):
    try: os.kill(pid,sig)
    except ProcessLookupError: pass
for sig in (signal.SIGTERM,signal.SIGINT): signal.signal(sig,forward)
while True:
    try: data=os.read(fd,4096)
    except OSError: break
    if not data: break
    os.write(1,data)
_,status=os.waitpid(pid,0)
sys.exit(os.waitstatus_to_exitcode(status))`;
const wait=async(predicate,message,timeout=15000)=>{const deadline=Date.now()+timeout;while(Date.now()<deadline){const value=await predicate();if(value)return value;await delay(25);}assert.fail(typeof message==='function'?message():message);};
const stop=async child=>{if(!child||child.exitCode!==null)return;const exited=new Promise(resolve=>child.once('exit',resolve));try{process.kill(-child.pid,'SIGTERM');}catch{child.kill('SIGTERM');}await Promise.race([exited,delay(3000)]);if(child.exitCode===null){try{process.kill(-child.pid,'SIGKILL');}catch{child.kill('SIGKILL');}await exited;}};

class Cdp {
  constructor(url){this.next=0;this.pending=new Map();this.socket=new WebSocket(url);this.socket.addEventListener('message',event=>{const value=JSON.parse(event.data);if(!value.id)return;const pending=this.pending.get(value.id);if(!pending)return;this.pending.delete(value.id);value.error?pending.reject(new Error(value.error.message)):pending.resolve(value.result);});}
  async open(){if(this.socket.readyState===WebSocket.OPEN)return;await new Promise((resolve,reject)=>{this.socket.addEventListener('open',resolve,{once:true});this.socket.addEventListener('error',reject,{once:true});});}
  send(method,params={}){const id=++this.next;return new Promise((resolve,reject)=>{this.pending.set(id,{resolve,reject});this.socket.send(JSON.stringify({id,method,params}));});}
  async evaluate(expression){const result=await this.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(result.exceptionDetails)throw new Error(result.exceptionDetails.text);return result.result.value;}
  close(){this.socket.close();}
}

test('PTY launcher URL drives a real Chromium login, status, refresh and logout round trip',{timeout:45000},async t=>{
  if(!python){t.skip('Python PTY relay is unavailable');return;}
  if(!chrome){t.skip('isolated test Chromium not found; set BERNARD_TEST_CHROME explicitly');return;}
  const directory=mkdtempSync(join(tmpdir(),'observer-chromium-')),profile=join(directory,'profile');
  let launcher,browser,cdp;
  t.after(async()=>{cdp?.close();await stop(browser);await stop(launcher);rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const cli=join(source,'connect/observer/bin/observer.mjs');
  launcher=spawn(python,['-u','-c',ptyRelay,process.execPath,cli,'--demo','--port','0'],{cwd:directory,detached:true,env:{...process.env,TMPDIR:directory}});
  let output='';launcher.stdout.on('data',chunk=>output+=chunk);launcher.stderr.on('data',chunk=>output+=chunk);
  const printed=await wait(()=>output.match(/Local: (http:\/\/127\.0\.0\.1:\d+\/#token=[^\s\r\n]+)/)?.[1],()=>`Observer did not print a URL: ${output}`);
  assert(!printed.includes('?'));assert.match(printed,/#token=[A-Za-z0-9%._~+-]+$/);

  browser=spawn(chrome,['--headless=new','--disable-gpu','--disable-background-networking','--disable-component-update','--disable-crash-reporter','--disable-breakpad','--no-proxy-server','--proxy-bypass-list=*','--password-store=basic','--use-mock-keychain','--no-first-run','--no-default-browser-check',`--user-data-dir=${profile}`,'--remote-debugging-port=0','about:blank'],{detached:true,stdio:['ignore','ignore','pipe']});
  let browserError='';browser.stderr.on('data',chunk=>browserError+=chunk);
  const devtools=join(profile,'DevToolsActivePort');
  await wait(()=>existsSync(devtools),'Chromium did not expose DevToolsActivePort: '+browserError);
  const port=readFileSync(devtools,'utf8').split(/\r?\n/)[0];assert.match(port,/^\d+$/);
  const targetResponse=await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(printed)}`,{method:'PUT'});
  assert.equal(targetResponse.status,200);const target=await targetResponse.json();
  cdp=new Cdp(target.webSocketDebuggerUrl);await cdp.open();await cdp.send('Runtime.enable');await cdp.send('Page.enable');
  const navigation=await cdp.send('Page.navigate',{url:printed});assert.equal(navigation.errorText,undefined);
  let lastState;
  await wait(async()=>{lastState=await cdp.evaluate("({href:location.href,ready:document.readyState,label:document.getElementById('connection-label')?.textContent,error:document.getElementById('auth-error')?.textContent})");return lastState.ready==='complete'&&lastState.label==='合成数据';},()=>`Observer did not authenticate from the printed launcher URL: ${JSON.stringify(lastState)}`);
  assert.equal(await cdp.evaluate('location.href'),printed);
  assert.equal(await cdp.evaluate("fetch(globalThis.__BERNARD_OBSERVER_ENDPOINT__.apiBase+'status',{headers:{'X-Bernard-Observer':'1'}}).then(r=>r.status)"),200);
  await cdp.send('Page.reload',{ignoreCache:true});
  await wait(async()=>await cdp.evaluate("document.readyState==='complete' && document.getElementById('connection-label')?.textContent==='合成数据'"),'Observer did not restore its cookie after refresh');
  assert.equal(await cdp.evaluate("document.getElementById('disconnect').click(); true"),true);
  await wait(async()=>await cdp.evaluate("document.getElementById('connection-label')?.textContent==='已断开' && !document.getElementById('connect-button')?.disabled"),'Observer did not complete logout');
  assert.equal(await cdp.evaluate("fetch(globalThis.__BERNARD_OBSERVER_ENDPOINT__.apiBase+'status',{headers:{'X-Bernard-Observer':'1'}}).then(r=>r.status)"),401);
});
