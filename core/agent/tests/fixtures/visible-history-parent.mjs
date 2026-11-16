// [CC] Synthetic orphan-cleanup fixture; never inherits the real instance environment.
import {VisibleHistoryClient} from '../../runtime/visible-history-client.mjs';
const scope={role:'front',channel:'webchat:bernard',project:'synthetic',execution:{id:'test',token:'synthetic-only'},grant:{subject:'synthetic',project:'synthetic',channels:['webchat:bernard'],version:'test'}};
const c=new VisibleHistoryClient({root:process.argv[2],capture:()=>scope,authorize:async()=>{}});
void c.request({op:'search',from:new Date(Date.now()-3600000).toISOString(),pattern:'^(a+)+$'});
const timer=setInterval(()=>{const e=[...c.searches][0];if(e?.workerPid&&e.workerStage==='item'){clearInterval(timer);setTimeout(()=>process.send({worker:e.workerPid,thread:e.workerThreadId,watchdog:e.child.pid}),25);}},5);
