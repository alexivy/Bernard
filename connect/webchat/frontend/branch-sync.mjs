/** Branch panel sync: one request at a time, SSE-driven, with a low-frequency fallback only while the stream is down.
 * Framework-free so the scheduling rules can be tested without a DOM. */
export const BRANCH_POLL_OPEN_MS=10000;
export const BRANCH_POLL_CLOSED_MS=30000;
export function createBranchSync({load,onData,onError=()=>{},isVisible=()=>true,isOnline=()=>true,schedule=(run,ms)=>setTimeout(run,ms),cancel=handle=>clearTimeout(handle)}){
 let inflight=false,again=false,live=false,open=false,stopped=false,timer;
 const disarm=()=>{if(timer!==undefined){cancel(timer);timer=undefined;}};
 function arm(){
  disarm();
  // A live stream pushes changes; a hidden page never polls.
  if(stopped||live||!isVisible())return;
  timer=schedule(()=>{timer=undefined;void run();},open?BRANCH_POLL_OPEN_MS:BRANCH_POLL_CLOSED_MS);
 }
 async function run(){
  if(stopped||!isVisible()||!isOnline())return;
  // Signals that arrive while a request is in flight collapse into exactly one follow-up request.
  if(inflight){again=true;return;}
  inflight=true;disarm();
  try{const data=await load(open);if(!stopped)onData(data);}
  catch(error){if(!stopped)onError(error);}
  finally{
   inflight=false;
   if(again&&!stopped){again=false;void run();}else arm();
  }
 }
 return {
  /** Any change signal: SSE branch frame, reconnect, visibility or network recovery. */
  signal:run,
  /** The stream going live again always forces one unconditional read. */
  setLive(next){const was=live;live=next;if(next&&!was)void run();else arm();},
  setOpen(next){if(open===next)return;open=next;void run();},
  visibility(){if(isVisible())void run();else disarm();},
  stop(){stopped=true;disarm();},
  get inflight(){return inflight;},
 };
}
export function formatElapsed(ms){
 if(!Number.isFinite(ms)||ms<0)return '—';
 const total=Math.floor(ms/1000),h=Math.floor(total/3600),m=Math.floor(total%3600/60),s=total%60;
 return h?`${h}时${String(m).padStart(2,'0')}分`:m?`${m}分${String(s).padStart(2,'0')}秒`:`${s}秒`;
}
