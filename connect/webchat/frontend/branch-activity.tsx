import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Icon } from './artifacts';
import { createBranchSync, formatElapsed } from './branch-sync.mjs';

type DisplayEvent={category:'activity'|'human_text';visibility:'current_user';event_id:string;order:number;revision:number;branch_id:string;instance_id?:string;display_text:string;action?:string;created_at:string};
type Runtime={executor:string;model:string;reasoning:string;reasoning_semantics:'frozen_configured'|'not_reported'};
export type DisplayState='queued'|'running'|'waiting_confirm'|'waiting_reply'|'paused_manual'|'paused_interrupted'|'completed'|'failed'|'cancelled';
export type Task={key:string;title:string;display_state:DisplayState;started_at:string|null;ended_at:string|null;runtime:Runtime;latest:{activity:DisplayEvent|null;human_text:DisplayEvent|null};domain_phase:'progress'|'ask'|'peer'|null};
type Snapshot={epoch:string;version:number;count:number;counts:{running:number;attention:number;queued:number};rows:Task[]};
type TimelineEvent={event_id:string;order:number;display_text:string;created_at:string;action:string};
type Timeline={status:'loading'|'ready'|'error';events:TimelineEvent[]};

const stateLabel:Record<DisplayState,string>={queued:'排队中',running:'运行中',waiting_confirm:'等待确认',waiting_reply:'等待你的回答',paused_manual:'已暂停（手动）',paused_interrupted:'已中断暂停',completed:'已完成',failed:'失败',cancelled:'已停止'};
// A glyph accompanies every state so meaning never depends on colour alone.
const stateGlyph:Record<DisplayState,string>={queued:'…',running:'●',waiting_confirm:'?',waiting_reply:'?',paused_manual:'‖',paused_interrupted:'!',completed:'✓',failed:'✕',cancelled:'■'};
const domainLabel={progress:'已汇报进展',ask:'正在等待你的回答',peer:'正在向其他领域征询'} as const;
type Group={id:string;label:string;states:DisplayState[];tone:'attention'|'normal'};
// 等待确认 and 等待你的回答 are two separate groups under the same attention tone.
const GROUPS:Group[]=[
 {id:'confirm',label:'等待确认',states:['waiting_confirm'],tone:'attention'},
 {id:'reply',label:'等待你的回答',states:['waiting_reply'],tone:'attention'},
 {id:'running',label:'运行中',states:['running'],tone:'normal'},
 {id:'queued',label:'排队中',states:['queued'],tone:'normal'},
 {id:'paused',label:'已暂停',states:['paused_interrupted','paused_manual'],tone:'normal'},
 {id:'recent',label:'近期结束',states:['completed','failed','cancelled'],tone:'normal'},
];
const BRANCH_ENDPOINT='/api/branch-activity';
const clock=(iso:string)=>{const date=new Date(iso);return Number.isNaN(date.getTime())?'':new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(date);};

function elapsedText(row:Task,now:number){
 if(row.display_state==='queued')return '排队中';
 const started=row.started_at?Date.parse(row.started_at):NaN;
 if(!Number.isFinite(started))return '—';
 if(row.ended_at){const ended=Date.parse(row.ended_at);return Number.isFinite(ended)?'用时 '+formatElapsed(ended-started):'—';}
 if(row.display_state==='paused_manual'||row.display_state==='paused_interrupted')return '—';
 return '已运行 '+formatElapsed(now-started);
}
function Summary({event,kind}:{event:DisplayEvent|null;kind:'activity'|'human'}){
 const text=event?.display_text??(kind==='activity'?'暂无可展示活动':'暂无可展示回复');
 const label=kind==='activity'?'最新活动':'最新回复';
 return <span className={`branch-summary ${kind}-summary`} {...(event?{tabIndex:0,title:text,'aria-label':`${label}：${text}`}:{'aria-label':text})} dir="auto">{text}</span>;
}
function Runtime({runtime}:{runtime:Runtime}){
 return <span className="branch-runtime" title={`${runtime.executor} · ${runtime.model} · ${runtime.reasoning}`} aria-label={`执行器 ${runtime.executor}，冻结模型 ${runtime.model}，配置推理 ${runtime.reasoning}`}>
  {runtime.executor} · {runtime.model} · {runtime.reasoning}{runtime.reasoning_semantics==='frozen_configured'?' · frozen configured':''}
 </span>;
}
function TimelineList({timeline}:{timeline:Timeline|undefined}){
 if(!timeline||timeline.status==='loading')return <p className="branch-empty" role="status">正在读取时间线…</p>;
 if(timeline.status==='error')return <p className="branch-empty" role="status">暂时无法读取时间线。</p>;
 if(!timeline.events.length)return <p className="branch-empty">暂无可展示的节点。</p>;
 return <ol className="branch-timeline" aria-label="任务时间线">{timeline.events.map(event=><li key={event.event_id}><time dateTime={event.created_at}>{clock(event.created_at)}</time><span dir="auto">{event.display_text}</span></li>)}</ol>;
}

export function BranchRow({row,now,expanded,timeline,onToggle}:{row:Task;now:number;expanded?:boolean;timeline?:Timeline;onToggle?:()=>void}){
 const detailId=useId(),state=row.display_state,attention=state==='waiting_confirm'||state==='waiting_reply'||state==='paused_interrupted'||state==='failed';
 const head=<>
  <span className="branch-row-heading">
   <span className={`branch-glyph tone-${state}`} aria-hidden="true">{stateGlyph[state]}</span>
   <span className="branch-title" dir="auto" title={row.title}>{row.title}</span>
   <span className={`branch-status${attention?' attention':''}`}>{stateLabel[state]}</span>
   <span className="branch-elapsed">{elapsedText(row,now)}</span>
  </span>
  {row.domain_phase&&<span className="branch-domain"><span className="branch-chip">领域实例</span> {domainLabel[row.domain_phase]}</span>}
  <Runtime runtime={row.runtime}/>
  <Summary event={row.latest.activity} kind="activity"/><Summary event={row.latest.human_text} kind="human"/>
 </>;
 if(!onToggle)return <li className="branch-row" data-state={state}>{head}</li>;
 return <li className="branch-row" data-state={state}>
  <button type="button" className="branch-row-button" aria-expanded={!!expanded} aria-controls={detailId} onClick={onToggle}>{head}</button>
  {expanded&&<div id={detailId} className="branch-detail"><TimelineList timeline={timeline}/></div>}
 </li>;
}

export function BranchActivityList({rows,now=Date.now(),expandedKey,timelines,onToggle}:{rows:Task[];now?:number;expandedKey?:string|null;timelines?:Record<string,Timeline>;onToggle?:(key:string)=>void}){
 return <>{GROUPS.map(group=>{
  const items=rows.filter(row=>group.states.includes(row.display_state));
  if(!items.length)return null;
  const headingId=`branch-group-${group.id}`;
  return <section key={group.id} className={`branch-group ${group.tone}`} aria-labelledby={headingId}>
   <h3 id={headingId}>{group.label}<span className="branch-count">{items.length}</span></h3>
   <ul className="branch-list">{items.map(row=><BranchRow key={row.key} row={row} now={now} expanded={expandedKey===row.key} timeline={timelines?.[row.key]} onToggle={onToggle&&(()=>onToggle(row.key))}/>)}</ul>
  </section>;
 })}</>;
}

async function request(url:string,signal:AbortSignal){
 const response=await fetch(url,{signal,cache:'no-store'});
 if(!response.ok)throw Error('branch_activity_unavailable');
 return response.json();
}

/** `tick` increments for every SSE frame that only concerns this panel; `live` is whether the event stream is connected. */
export function BranchActivity({open,onOpenChange,tick,live}:{open:boolean;onOpenChange:(open:boolean)=>void;tick:number;live:boolean}){
 const [snapshot,setSnapshot]=useState<Snapshot|null>(null),[expanded,setExpanded]=useState<string|null>(null),[timelines,setTimelines]=useState<Record<string,Timeline>>({});
 const [now,setNow]=useState(Date.now);
 const anchor=useRef<HTMLDivElement>(null),toggle=useRef<HTMLButtonElement>(null),panelId=useId(),sync=useRef<ReturnType<typeof createBranchSync<Snapshot>>|null>(null);
 const openRef=useRef(open);openRef.current=open;
 const expandedRef=useRef(expanded);expandedRef.current=expanded;
 const changeOpen=useCallback((next:boolean)=>onOpenChange(next),[onOpenChange]);
 const loadTimeline=useCallback(async(key:string)=>{
  setTimelines(previous=>({...previous,[key]:{status:'loading',events:previous[key]?.events??[]}}));
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),3000);
  try{const data=await request(`${BRANCH_ENDPOINT}?panel=open&detail=${encodeURIComponent(key)}&limit=20`,controller.signal);setTimelines(previous=>({...previous,[key]:{status:'ready',events:Array.isArray(data.events)?data.events:[]}}));}
  catch{setTimelines(previous=>({...previous,[key]:{status:'error',events:[]}}));}
  finally{clearTimeout(timer);}
 },[]);
 useEffect(()=>{
  const handle=createBranchSync<Snapshot>({
   load:async isOpen=>{
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),3000);
    try{return await request(isOpen?`${BRANCH_ENDPOINT}?panel=open`:BRANCH_ENDPOINT,controller.signal);}finally{clearTimeout(timer);}
   },
   onData:data=>{
    setSnapshot(previous=>{
     // `version` is only comparable within one epoch; a new epoch always replaces the view.
     if(previous&&previous.epoch===data.epoch&&data.version<previous.version)return previous;
     return data;
    });
    if(expandedRef.current)void loadTimeline(expandedRef.current);
   },
   onError:()=>setSnapshot(null),
   isVisible:()=>document.visibilityState!=='hidden',isOnline:()=>navigator.onLine,
  });
  sync.current=handle;
  const visibility=()=>handle.visibility(),online=()=>void handle.signal();
  document.addEventListener('visibilitychange',visibility);window.addEventListener('online',online);
  handle.setOpen(openRef.current);void handle.signal();
  return()=>{handle.stop();document.removeEventListener('visibilitychange',visibility);window.removeEventListener('online',online);sync.current=null;};
 },[loadTimeline]);
 useEffect(()=>{sync.current?.setLive(live);},[live]);
 useEffect(()=>{sync.current?.setOpen(open);if(!open)setExpanded(null);},[open]);
 useEffect(()=>{if(tick>0)void sync.current?.signal();},[tick]);
 const rows=snapshot?.rows??[];
 const ticking=open&&rows.some(row=>row.display_state==='running'||row.display_state==='waiting_confirm'||row.display_state==='waiting_reply');
 useEffect(()=>{if(!ticking)return;setNow(Date.now());const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[ticking]);
 useEffect(()=>{
  if(!open)return;
  const outside=(event:PointerEvent)=>{if(!event.composedPath().includes(anchor.current!))changeOpen(false);};
  const escape=(event:KeyboardEvent)=>{if(event.key!=='Escape'||event.isComposing||event.defaultPrevented)return;if(anchor.current?.contains(document.activeElement)){event.preventDefault();event.stopPropagation();toggle.current?.focus({preventScroll:true});}changeOpen(false);};
  document.addEventListener('pointerdown',outside,true);document.addEventListener('keydown',escape,true);
  return()=>{document.removeEventListener('pointerdown',outside,true);document.removeEventListener('keydown',escape,true);};
 },[open,changeOpen]);
 const onToggle=useCallback((key:string)=>{setExpanded(current=>{const next=current===key?null:key;if(next)void loadTimeline(next);return next;});},[loadTimeline]);
 const counts=snapshot?.counts,running=counts?.running??0,attention=counts?.attention??0;
 const unknown=!snapshot,active=running>0||attention>0;
 const label=unknown?'Branch 活动：状态未确认':`Branch 活动：${running} 项运行中${attention?`，${attention} 项需要关注`:''}${counts?.queued?`，${counts.queued} 项排队中`:''}`;
 const summary=useMemo(()=>snapshot?`${running} 运行中${attention?` · ${attention} 需关注`:''}${counts?.queued?` · ${counts.queued} 排队`:''}`:'',[snapshot,running,attention,counts?.queued]);
 return <div className="branch-activity" ref={anchor}>
  <button ref={toggle} className="toolbar-button branch-toggle" type="button" aria-controls={panelId} aria-expanded={open} aria-label={label} title={label} data-state={active?'active':unknown?'unknown':'idle'} onClick={()=>changeOpen(!open)}>
   <Icon name={active?'activity':unknown?'activity-unknown':'activity-idle'}/>
   {!unknown&&<span className="branch-badge" aria-hidden="true">{running+attention}</span>}
   {attention>0&&<span className="branch-attention-mark" aria-hidden="true">!</span>}
  </button>
  <section id={panelId} className="branch-popover" aria-labelledby={`${panelId}-title`} hidden={!open}>
   <div className="branch-heading"><h2 id={`${panelId}-title`}>Branch 活动</h2>{summary&&<span>{summary}</span>}
    <button type="button" className="branch-close" aria-label="关闭 Branch 活动" onClick={()=>{changeOpen(false);toggle.current?.focus({preventScroll:true});}}>×</button></div>
   {unknown?<p className="branch-empty" role="status">暂时无法确认任务活动，正在重新读取。</p>
    :!rows.length?<p className="branch-empty" role="status">{counts&&counts.running+counts.queued+counts.attention>0?'正在读取任务…':'当前没有进行中或近期结束的任务。'}</p>
    :<div className="branch-groups"><BranchActivityList rows={rows} now={now} expandedKey={expanded} timelines={timelines} onToggle={onToggle}/></div>}
   <p className="branch-foot">{live?'实时更新':'实时连接中断，低频刷新'}</p>
  </section>
 </div>;
}
