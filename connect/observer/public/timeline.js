/** Scroll mechanics only; callers own cursor reads, cancellation and record windows. */
export function createTimeline({container,list,jump,loadOlder=()=>{},loadLatest=()=>{},isActive=()=>true}) {
  let scroller=container,hasOlder=false,hasNew=false,readingOlder=false,jumping=false;
  const height=()=>Number(scroller?.scrollHeight)||0;
  const top=()=>Number(scroller?.scrollTop)||0;
  const atBottom=()=>height()-top()-(Number(scroller?.clientHeight)||0)<64;
  function paint(){if(!jump)return;jump.hidden=!hasNew;jump.disabled=jumping;jump.setAttribute?.('aria-label','跳到最新内容');}
  function scrollToBottom(){if(scroller)scroller.scrollTop=height();hasNew=false;paint();}
  async function onScroll(){
    if(!isActive())return;
    if(atBottom()&&hasNew){hasNew=false;paint();}
    if(top()>100||!hasOlder||readingOlder||jumping)return;
    readingOlder=true;try{await loadOlder();}finally{readingOlder=false;}
  }
  async function onJump(){if(jumping||!isActive())return;jumping=true;paint();try{const ready=await loadLatest();if(ready!==false&&isActive())scrollToBottom();}finally{jumping=false;paint();}}
  scroller?.addEventListener?.('scroll',onScroll,{passive:true});jump?.addEventListener?.('click',onJump);
  return {
    atBottom,
    reset(){hasOlder=false;hasNew=false;readingOlder=false;jumping=false;paint();},
    update({hasOlder:older=hasOlder,hasNew:fresh=hasNew}={}){hasOlder=Boolean(older);hasNew=Boolean(fresh);paint();},
    preservePrepend(render){const before=height(),offset=top();render();if(scroller)scroller.scrollTop=offset+height()-before;},
    scrollToBottom,
    setContainer(next){if(next===scroller)return;scroller?.removeEventListener?.('scroll',onScroll);scroller=next;scroller?.addEventListener?.('scroll',onScroll,{passive:true});},
    destroy(){scroller?.removeEventListener?.('scroll',onScroll);jump?.removeEventListener?.('click',onJump);hasOlder=false;hasNew=false;paint();},
  };
}
