import { useCallback, useEffect, useId, useReducer, useRef } from 'react';
import { Icon } from './artifacts';

type DisplayEvent={category:'activity'|'human_text';visibility:'current_user';event_id:string;order:number;revision:number;branch_id:string;instance_id?:string;display_text:string;action?:string;created_at:string};
type Runtime={executor:string;model:string;reasoning:string;reasoning_semantics:'frozen_configured'|'not_reported'};
type Task={key:string;title:string;status:'running'|'completed'|'failed'|'cancelled';runtime:Runtime;latest:{activity:DisplayEvent|null;human_text:DisplayEvent|null}};
type Snapshot={epoch:string;count:number;rows:Task[]};
type View={epoch:string|null;count:number|null;rows:Task[]};
type Action={type:'panel'}|{type:'invalidate'}|{type:'snapshot';open:boolean;watch:string;data:Snapshot};

export const branchWatchKeys=(rows:Task[])=>rows.slice(0,24).map(row=>row.key).join(',');
const watched=(view:View)=>branchWatchKeys(view.rows);
const emptyView:View={epoch:null,count:null,rows:[]};
const statusLabel={running:'运行中',completed:'已完成',failed:'失败',cancelled:'已取消'};

function reduce(view:View,action:Action):View{
 if(action.type==='panel')return {...view,rows:[]};
 if(action.type==='invalidate')return emptyView;
 const {epoch,count,rows}=action.data;
 if(!action.open)return {...emptyView,epoch,count};
 if(action.watch!==watched(view))return view;
 if(epoch!==view.epoch)return {...emptyView,epoch,count,rows:rows.filter(row=>row.status==='running')};
 const next=new Map(rows.map(row=>[row.key,row]));
 const ordered=view.rows.flatMap(row=>{const current=next.get(row.key);next.delete(row.key);return current?[current]:[];});
 return {...view,count,rows:[...ordered,...next.values()]};
}

function Summary({event,kind}:{event:DisplayEvent|null;kind:'activity'|'human'}){
 const text=event?.display_text??(kind==='activity'?'暂无可展示活动':'暂无可展示回复');
 const label=kind==='activity'?'最新活动':'最新回复';
 return <span className={`branch-summary ${kind}-summary`} {...(event?{tabIndex:0,title:text,'aria-label':`${label}：${text}`}:{'aria-label':text})} dir="auto">{text}</span>;
}

export function BranchActivityList({rows}:{rows:Task[]}){
 return <ul className="branch-list">{rows.map(row=><li className="branch-row" key={row.key}>
  <div className="branch-row-heading"><span className="branch-title" dir="auto" title={row.title}>{row.title}</span><span className="branch-status">{statusLabel[row.status]}</span></div>
  <span className="branch-runtime" title={`${row.runtime.executor} · ${row.runtime.model} · ${row.runtime.reasoning}`} aria-label={`执行器 ${row.runtime.executor}，冻结模型 ${row.runtime.model}，配置推理 ${row.runtime.reasoning}`}>
   {row.runtime.executor} · {row.runtime.model} · {row.runtime.reasoning}{row.runtime.reasoning_semantics==='frozen_configured'?' · frozen configured':''}
  </span>
  <Summary event={row.latest.activity} kind="activity"/><Summary event={row.latest.human_text} kind="human"/>
 </li>)}</ul>;
}

export function BranchActivity({open,onOpenChange}:{open:boolean;onOpenChange:(open:boolean)=>void}){
 const [view,dispatch]=useReducer(reduce,emptyView);
 const anchor=useRef<HTMLDivElement>(null),toggle=useRef<HTMLButtonElement>(null),panelId=useId();
 const {count,rows}=view,watch=watched(view),requestWatch=open?watch:'';
 const changeOpen=useCallback((next:boolean)=>{dispatch({type:'panel'});onOpenChange(next);},[onOpenChange]);
 useEffect(()=>{
  let timer:ReturnType<typeof setTimeout>,current:AbortController|undefined;
  const stop=()=>{current?.abort();current=undefined;clearTimeout(timer);};
  const url=new URLSearchParams();if(open)url.set('panel','open');if(requestWatch)for(const key of requestWatch.split(','))url.append('watch',key);
  const poll=async()=>{
   if(!navigator.onLine||document.visibilityState==='hidden')return;
   const request=current=new AbortController(),deadline=setTimeout(()=>{if(current===request){dispatch({type:'invalidate'});request.abort();}},3000);
   try{const response=await fetch(`/api/branch-activity?${url}`,{signal:request.signal,cache:'no-store'});if(!response.ok)throw Error('branch_activity_unavailable');const data:Snapshot=await response.json();if(current===request&&!request.signal.aborted)dispatch({type:'snapshot',open,watch:requestWatch,data});}
   catch{if(current===request)dispatch({type:'invalidate'});}finally{clearTimeout(deadline);if(current===request)timer=setTimeout(poll,open?1250:3000);}
  };
  const resume=()=>{stop();if(!navigator.onLine||document.visibilityState==='hidden')dispatch({type:'invalidate'});else void poll();};
  document.addEventListener('visibilitychange',resume);window.addEventListener('online',resume);window.addEventListener('offline',resume);void poll();
  return()=>{stop();document.removeEventListener('visibilitychange',resume);window.removeEventListener('online',resume);window.removeEventListener('offline',resume);};
 },[open,requestWatch]);
 useEffect(()=>{
  if(!open)return;
  const outside=(event:PointerEvent)=>{if(!event.composedPath().includes(anchor.current!))changeOpen(false);};
  const escape=(event:KeyboardEvent)=>{if(event.key!=='Escape'||event.isComposing||event.defaultPrevented)return;if(anchor.current?.contains(document.activeElement)){event.preventDefault();event.stopPropagation();toggle.current?.focus({preventScroll:true});}changeOpen(false);};
  document.addEventListener('pointerdown',outside,true);document.addEventListener('keydown',escape,true);
  return()=>{document.removeEventListener('pointerdown',outside,true);document.removeEventListener('keydown',escape,true);};
 },[open,changeOpen]);
 const active=count!==null&&count>0,runningRows=rows.filter(row=>row.status==='running').length,label=`Branch 活动：${count===null?'状态未确认':`${count} 项运行中`}`;
 return <div className="branch-activity" ref={anchor}>
  <button ref={toggle} className="toolbar-button branch-toggle" type="button" aria-controls={panelId} aria-expanded={open} aria-label={label} title={label} data-state={active?'active':count===null?'unknown':'idle'} onClick={()=>changeOpen(!open)}>
   <Icon name={active?'activity':count===null?'activity-unknown':'activity-idle'}/>{count!==null&&<span className="branch-badge" aria-hidden="true">{count}</span>}
  </button>
  <section id={panelId} className="branch-popover" aria-labelledby={`${panelId}-title`} hidden={!open}>
   <div className="branch-heading"><h2 id={`${panelId}-title`}>Branch 活动</h2>{count!==null&&<span>{count} 项运行中</span>}</div>
   {count===null?<p className="branch-empty" role="status">暂时无法确认任务活动，正在重新读取。</p>:!rows.length?<p className="branch-empty" role="status">{count===0?'当前没有运行中的任务。':'正在读取运行任务…'}</p>:<BranchActivityList rows={rows}/>}
   {count!==null&&count>runningRows&&rows.length>0&&<p className="branch-empty">仅显示其中 {runningRows} 项运行任务。</p>}
  </section>
 </div>;
}
