/** [CC] A page is either in flight or settled; elapsed time is never counted in both states. */
import {performance} from 'node:perf_hooks';
export class ProcessingTime {
 constructor(clock=()=>performance.now()){this.clock=clock;this.total=0;this.started=undefined;}
 begin(){if(this.started!==undefined)throw Error('processing_page_already_started');this.started=this.clock();}
 elapsed(){return this.total+(this.started===undefined?0:Math.max(0,this.clock()-this.started));}
 settle(){this.total=this.elapsed();this.started=undefined;return this.total;}
}
