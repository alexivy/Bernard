import {createTimeline} from './timeline.js';

const LIMITS = {list:20, items:20, events:30, preview:600, detail:16000};
const LABELS = {route:'普通请求', message:'内部消息', router:'Router 执行', main:'Main 处理', task:'分支任务'};
const STATUS = {new:'新请求',routing:'归属处理中',routed:'已归属',pending_route:'待路由',no_delivery:'无需内部投递',route_failed:'路由失败',waiting_capacity:'等待准入容量',error:'错误',delivering:'交付处理中',pending:'待处理',queued:'排队中',starting:'正在启动',running:'执行中',inflight:'投递中',completed:'处理完成',decided:'已作出决策',sending:'交付中',delivered:'已交付',suppressed:'静默',failed:'失败',interrupted:'已中断',superseded:'已被替代',batched:'已合并',cancelled:'已取消',blocked:'受阻',obsolete:'已过期',sent:'已发送',done:'已处理',accepted:'已受理',already_accepted:'此前已受理',rejected:'已拒绝',resolved:'已归属',stale:'已失效',unknown:'未知'};
const STATUS_SUGGESTIONS = {route:['pending','running','waiting_capacity','completed','failed'],message:['pending_route','routing','routed','no_delivery','route_failed'],router:['running','completed','failed','interrupted'],main:['pending','running','decided','sending','delivered','suppressed','failed','interrupted','superseded','batched']};
const roleClass = kind => 'role-' + (kind === 'main' ? 'main' : kind === 'router' ? 'router' : kind === 'task' ? 'branch' : 'neutral');
const ROLE_LABELS = {main:'Main',router:'Router',task:'Branch'};
const EVENT_KINDS = {user:'输入',assistant:'助手',thinking:'思考',tool:'工具',system:'系统'};
const bound = (value,max=LIMITS.preview) => String(value ?? '').slice(0,max);
const pager = () => ({cursor:null,previous:[],next:null,page:1});
const isFlow = kind => Object.hasOwn(LABELS,kind) && kind !== 'task';
const key = item => String(item.id ?? item.ref ?? '');
const signature = item => JSON.stringify(item);
function make(tag,className,text){const el=document.createElement(tag);if(className)el.className=className;if(text!==undefined)el.textContent=text;return el;}
function time(value){if(value===undefined||value===null||value==='')return '时间未记录';const date=new Date(value);return Number.isFinite(date.getTime())?new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(date):'时间未记录';}
function reconcile(box,cards){
  if(cards.length===box.children.length&&cards.every((card,i)=>box.children[i]===card))return;
  for(let i=0;i<cards.length;i++)if(box.children[i]!==cards[i])box.insertBefore(cards[i],box.children[i]||null);
  while(box.children.length>cards.length)box.children[box.children.length-1].remove();
}
function move(p,direction){if(direction==='next'&&p.next){p.previous.push(p.cursor);p.cursor=p.next;p.page++;}else if(direction==='prev'&&p.previous.length){p.cursor=p.previous.pop();p.page--;}p.next=null;}

export function createFlowsView({api,isActive,announce=()=>{},onNavigate=()=>{},onTaskInspect=()=>{},onInspectorReset=()=>{}}){
  const $=id=>document.getElementById(id);
  const s={live:false,kind:'router',root:null,record:null,section:'overview',session:false,sections:[],list:[],listPager:pager(),items:[],next:null,catchup:null,listGeneration:0,contentGeneration:0,graphGeneration:0,listController:null,contentController:null,graphController:null,topologyController:null,detail:null,graphNodes:new Map(),graphEdges:new Map(),graphCursor:null,selectedNode:null,graphFullscreen:false,graphScrollTop:0,filters:{query:'',status:'',source:'user'}};
  const active=()=>s.live&&isActive();
  const show=(id,on)=>{const el=$(id);if(el)el.hidden=!on;};
  const notice=(id,text)=>{const el=$(id);if(!el)return;const value=bound(text,1200);if(el.textContent!==value)el.textContent=value;el.hidden=!text;};
  const timeline=createTimeline({container:$('flow-inspector'),list:$('flow-items'),jump:$('flow-items-latest'),isActive:()=>active()&&!!s.record,loadOlder:()=>loadItems('older'),loadLatest:()=>jumpLatest()});
  function gaps(id,items){const box=$(id);if(!box)return;const values=Array.isArray(items)?items.slice(0,10):[],stamp=signature(values);if(box.dataset.signature===stamp)return;box.dataset.signature=stamp;box.replaceChildren();box.hidden=!values.length;if(values.length){box.append(make('strong','','记录缺口'));for(const value of values)box.append(make('p','',bound(value,800)));}}
  function updatePager(p,busy=false){$('flows-prev').disabled=busy||!p.previous.length;$('flows-next').disabled=busy||!p.next;$('flows-page').textContent='第 '+p.page+' 页';}
  function closeText(){const d=s.detail;if(!d)return;d.controller.abort();d.body.replaceChildren();d.body.hidden=true;d.button.textContent='展开正文 ↓';d.button.setAttribute('aria-expanded','false');s.detail=null;}
  function abortContent(){s.contentController?.abort();s.contentController=null;s.contentGeneration++;closeText();s.items=[];s.next=null;s.catchup=null;timeline.reset();$('flow-items').replaceChildren();$('flow-items').setAttribute('aria-busy','false');}
  function clearInspector(){closeTopology();abortContent();onInspectorReset();s.record=null;s.sections=[];s.section='overview';s.session=false;for(const id of ['flow-record-kind','flow-record-status','flow-record-title','flow-record-id','flow-record-created','flow-record-preview','flow-section-caption'])$(id).textContent='';$('flow-sections').replaceChildren();notice('flow-detail-notice','');notice('flow-detail-error','');notice('flow-items-scroll-status','');gaps('flow-detail-gaps',[]);show('flow-document',false);show('flow-no-selection',true);$('refresh-flow-record').disabled=false;}
  function clearGraph(){s.graphController?.abort();s.graphController=null;s.graphGeneration++;s.graphNodes.clear();s.graphEdges.clear();s.graphCursor=null;s.selectedNode=null;$('graph-nodes')?.replaceChildren();notice('graph-error','');gaps('graph-gaps',[]);show('graph-more',false);show('graph-empty',true);}
  function deactivate(){setGraphFullscreen(false);s.live=false;s.listController?.abort();s.listController=null;s.listGeneration++;clearInspector();clearGraph();s.root=null;s.list=[];s.listPager=pager();$('flow-list').replaceChildren();$('flow-list').setAttribute('aria-busy','false');$('flow-count').textContent='运行记录';notice('flow-list-notice','');notice('flow-list-error','');gaps('flow-list-gaps',[]);updatePager(s.listPager);$('refresh-flows').disabled=false;}
  function heading(record){const stamp=signature(record),document=$('flow-document');if(!document.hidden&&document.dataset.signature===stamp)return;document.dataset.signature=stamp;const kind=record.kind;$('flow-document').className='task-view flow-document '+roleClass(kind);$('flow-record-kind').textContent=LABELS[kind];$('flow-record-status').className='status-badge'+(['failed','error','interrupted'].includes(record.status)?' status-failed':record.status==='running'?' status-running':'');$('flow-record-status').textContent=STATUS[record.status]||bound(record.status,40)||'状态未记录';$('flow-record-title').textContent=bound(record.title,300)||'未命名记录';$('flow-record-id').textContent=bound(record.id,200);$('flow-record-created').textContent=time(record.created);$('flow-record-preview').textContent=bound(record.preview);show('flow-document',true);show('flow-no-selection',false);}
  function resetFilters(){$('flow-query').value='';$('flow-status').value='';$('flow-source').value='user';s.filters={query:'',status:'',source:'user'};}
  function suggestStatuses(){$('flow-status-options').replaceChildren();for(const status of STATUS_SUGGESTIONS[s.kind]||[]){const option=make('option','',STATUS[status]||status);option.value=status;$('flow-status-options').append(option);}}
  function renderList(){
    const box=$('flow-list'),old=new Map(Array.from(box.children,el=>[el.dataset.recordId,el])),cards=[];
    if(!s.list.length){if(box.textContent!=='没有匹配的运行记录。')box.replaceChildren(make('p','list-empty','没有匹配的运行记录。'));return;}
    for(const record of s.list){
      let button=old.get(record.id);const stamp=signature(record),selected=record.id===s.root?.id;
      if(!button||button.dataset.signature!==stamp){button=make('button','');button.type='button';button.dataset.recordId=record.id;button.dataset.signature=stamp;const top=make('div','task-card-top');top.append(make('span','task-executor',LABELS[s.kind]),make('span','',STATUS[record.status]||bound(record.status,40)||'状态未记录'));const bottom=make('div','task-card-bottom');bottom.append(make('span','task-short-id',bound(record.id,28)),make('span','',time(record.created)));button.append(top,make('div','task-title',bound(record.title,200)||'未命名记录'),make('p','flow-card-preview',bound(record.preview,180)),bottom);button.addEventListener('click',()=>selectRecord(record));}
      button.className='task-card flow-card '+roleClass(s.kind)+(selected?' is-selected':'');button.setAttribute('aria-pressed',String(selected));cards.push(button);
    }
    reconcile(box,cards);
  }
  function path(record=s.record){return '/api/flows/'+encodeURIComponent(record.kind)+'/'+encodeURIComponent(record.id);}
  function current(generation,id,kind){return active()&&generation===s.contentGeneration&&s.record?.id===id&&s.record?.kind===kind;}
  async function loadList({quiet=false}={}){
    if(!active()||quiet&&s.listController)return;
    s.listController?.abort();const controller=s.listController=new AbortController(),generation=++s.listGeneration,kind=s.kind;
    $('flow-list').setAttribute('aria-busy','true');if(!quiet){$('refresh-flows').disabled=true;notice('flow-list-error','');updatePager(s.listPager,true);if(!s.list.length)$('flow-list').replaceChildren(make('p','list-empty','正在读取记录…'));}
    const params=new URLSearchParams({kind,query:s.filters.query,status:s.filters.status,limit:String(LIMITS.list)});if(kind==='main')params.set('source',s.filters.source);if(s.listPager.cursor)params.set('cursor',s.listPager.cursor);
    try{const data=await api('/api/flows?'+params,controller.signal);if(!active()||generation!==s.listGeneration||kind!==s.kind)return;if(!Array.isArray(data.records))throw new Error('运行记录列表格式不正确。');s.list=data.records.slice(0,LIMITS.list).filter(record=>record&&typeof record.id==='string');s.listPager.next=typeof data.next_cursor==='string'?data.next_cursor:null;renderList();notice('flow-list-error','');$('flow-count').textContent='本页 '+s.list.length+' 项';notice('flow-list-notice',data.notice||(data.available===false?'当前实例尚无此类观察记录。':''));gaps('flow-list-gaps',data.gaps);}
    catch(error){if(active()&&generation===s.listGeneration&&error.name!=='AbortError'&&!(quiet&&error.status===503)){notice('flow-list-error',error.message||'无法读取运行记录。');if(!s.list.length)$('flow-list').replaceChildren(make('p','list-empty','未能读取记录，请刷新重试。'));}}
    finally{if(active()&&generation===s.listGeneration){s.listController=null;$('flow-list').setAttribute('aria-busy','false');$('refresh-flows').disabled=false;updatePager(s.listPager);}}
  }
  function renderSections(){const box=$('flow-sections'),stamp=signature([s.sections,s.session,s.section,s.record?.kind,s.record?.has_session]);if(box.children.length&&box.dataset.signature===stamp)return;box.dataset.signature=stamp;box.replaceChildren();for(const section of s.sections){const button=make('button','flow-section'+(!s.session&&s.section===section.id?' is-active':''),bound(section.label,60)||section.id);button.type='button';button.setAttribute('aria-pressed',String(!s.session&&s.section===section.id));button.addEventListener('click',()=>changeSection(section.id,false));box.append(button);}if(['main','router'].includes(s.record?.kind)&&s.record?.has_session===true){const button=make('button','flow-section'+(s.session?' is-active':''),'会话过程');button.type='button';button.setAttribute('aria-pressed',String(s.session));button.addEventListener('click',()=>changeSection('events',true));box.append(button);}}
  function inspect(record,nodeKey){clearInspector();s.selectedNode=nodeKey||record.kind+':'+record.id;if(record.kind==='task'){show('flow-no-selection',false);onTaskInspect(record);renderGraph();return;}s.record={...record};heading(s.record);renderGraph();loadItems();}
  function selectRecord(record){if(!active()||!record||typeof record.id!=='string')return;s.root={...record,kind:s.kind};clearGraph();inspect(s.root);renderList();if(s.kind==='main')loadGraph();announce('已选择'+LABELS[s.kind]+'：'+bound(record.title||record.id,100));}
  function changeSection(section,session){if(!active()||!s.record)return;abortContent();s.section=section;s.session=session;renderSections();loadItems();}
  function requestParams(cursor){const params=new URLSearchParams({limit:String(s.session?LIMITS.events:LIMITS.items)});if(s.session)params.set('order','desc');else params.set('section',s.section);if(cursor)params.set('cursor',cursor);return params;}
  function pageItems(data){const values=data.items.slice(0,s.session?LIMITS.events:LIMITS.items);return !s.session&&s.section==='overview'?values:values.reverse();}
  function metadata(data){if(!s.session){if(data.record){s.record={...data.record,id:s.record.id,kind:s.record.kind};heading(s.record);}s.sections=Array.isArray(data.sections)?data.sections.slice(0,20).filter(section=>typeof section?.id==='string'&&section.id!=='events'):[];if(typeof data.section==='string')s.section=data.section;}renderSections();$('flow-section-title').textContent=s.session?'会话过程':(s.sections.find(section=>section.id===s.section)?.label||'关联记录');notice('flow-detail-notice',data.notice);gaps('flow-detail-gaps',data.gaps);}
  function caption(){const older=!!s.next;$('flow-section-caption').textContent=(s.session?'原生历史 · ':'')+'已读取 '+s.items.length+' 条';notice('flow-items-scroll-status',older?'向上滚动，继续读取更早内容':'已到已保存记录的开头');timeline.update({hasOlder:older});}
  async function loadItems(mode='initial'){
    if(!active()||!s.record||s.contentController||s.detail)return false;
    if(mode==='older'&&!s.next)return;
    const controller=s.contentController=new AbortController(),generation=s.contentGeneration,id=s.record.id,kind=s.record.kind,base=path(),session=s.session,initial=mode==='initial',older=mode==='older';
    $('flow-items').setAttribute('aria-busy','true');if(mode!=='latest')$('refresh-flow-record').disabled=true;if(initial){notice('flow-detail-error','');$('flow-items').replaceChildren(make('p','event-empty','正在读取…'));}
    try{
      if(mode==='latest'&&s.items.length&&(session||s.section!=='overview')){
        // Keep the old window until every intervening page has reached a known ID.
        const pending=s.catchup||{cursor:null,items:[],seen:new Set(),known:new Set(s.items.map(key)),updates:new Map(),first:null};s.catchup=pending;let complete=false;
        for(let count=0;count<12;count++){
          const data=await api(base+(session?'/events?':'?')+requestParams(pending.cursor),controller.signal);if(!current(generation,id,kind))return;if(!Array.isArray(data.items))throw Error('详情记录格式不正确。');if(!pending.first)pending.first=data;
          const page=data.items.slice(0,session?LIMITS.events:LIMITS.items);let overlap=false;
          for(const item of page){if(pending.known.has(key(item))){overlap=true;pending.updates.set(key(item),item);}else if(!overlap&&!pending.seen.has(key(item))){pending.seen.add(key(item));pending.items.push(item);}}
          pending.cursor=typeof data.next_cursor==='string'?data.next_cursor:null;
          if(overlap||!pending.cursor){complete=true;break;}
        }
        if(!complete){notice('flow-items-scroll-status','正在连续读取新增记录，已有位置保持不变…');timeline.update({hasNew:true});return 'pending';}
        const newer=pending.items.reverse(),updated=s.items.map(item=>pending.updates.get(key(item))||item),changed=signature(updated)!==signature(s.items),scroller=$('flow-inspector'),offset=scroller?.scrollTop;s.catchup=null;metadata(pending.first);s.items=[...updated,...newer];if(changed){renderItems(s.items,generation,id,kind,base,session);if(scroller)scroller.scrollTop=offset;}else if(newer.length)renderItems(newer,generation,id,kind,base,session,'append');if(changed||newer.length){timeline.update({hasNew:true});announce(newer.length?'有 '+newer.length+' 条新内容，可以跳到最新。':'已保存的过程内容有更新，可以跳到最新。');}caption();return true;
      }
      const data=await api(base+(session?'/events?':'?')+requestParams(older?s.next:null),controller.signal);if(!current(generation,id,kind))return;if(!Array.isArray(data.items))throw Error('详情记录格式不正确。');metadata(data);
      const values=pageItems(data),existing=new Set(s.items.map(key)),items=older?values.filter(item=>!existing.has(key(item))):values;
      if(older){s.next=typeof data.next_cursor==='string'?data.next_cursor:null;s.items.unshift(...items);timeline.preservePrepend(()=>renderItems(items,generation,id,kind,base,session,'prepend'));}
      else if(mode==='latest'){
        if(signature(s.items)!==signature(items)){closeText();s.items=items;renderItems(items,generation,id,kind,base,session);timeline.update({hasNew:true});}
        s.next=typeof data.next_cursor==='string'?data.next_cursor:null;
      }else{s.items=items;s.next=typeof data.next_cursor==='string'?data.next_cursor:null;renderItems(items,generation,id,kind,base,session);timeline.scrollToBottom();}
      notice('flow-detail-error','');caption();return true;
    }catch(error){if(current(generation,id,kind)&&error.name!=='AbortError'&&!(mode==='latest'&&error.status===503)){notice('flow-detail-error',error.message||'无法读取详情。');if(initial)$('flow-items').replaceChildren(make('p','event-empty','未能读取详情，请刷新重试。'));}return false;}
    finally{if(current(generation,id,kind)){s.contentController=null;$('flow-items').setAttribute('aria-busy','false');$('refresh-flow-record').disabled=false;}}
  }
  async function jumpLatest(){let result;do{result=await loadItems('latest');}while(result==='pending'&&active()&&s.record);return result===true;}
  function renderItems(items,generation,id,recordKind,base,session,mode='replace'){
    const box=$('flow-items'),cards=[],old=new Map(Array.from(box.children,el=>[el.dataset.itemId,el]));
    if(!items.length&&mode==='replace'){box.replaceChildren(make('p','event-empty',session?'当前范围内没有可展示的原生会话记录。':'此分区没有已记录的条目。'));return;}
    for(const item of items){const previous=old.get(key(item)),stamp=signature(item);if(previous?.dataset.signature===stamp){cards.push(previous);continue;}const kind=Object.hasOwn(EVENT_KINDS,item.kind)?item.kind:'system',roleKind=session?recordKind:(item.link?item.link.kind:recordKind);const article=make('article','event-card '+roleClass(roleKind)+' kind-'+kind),head=make('div','event-head'),titles=make('div','event-title-group');article.dataset.itemId=key(item);article.dataset.signature=stamp;
      if(Object.hasOwn(ROLE_LABELS,roleKind))titles.append(make('span','role-label',ROLE_LABELS[roleKind]));if(session)titles.append(make('span','event-kind',EVENT_KINDS[kind]));titles.append(make('span','event-title',bound(item.title||item.toolName||item.id,200)));if(item.status)titles.append(make('span','event-status'+(['failed','error','interrupted'].includes(item.status)?' is-error':''),STATUS[item.status]||bound(item.status,40)));head.append(titles);if(item.timestamp)head.append(make('time','event-time',time(item.timestamp)));article.append(make('span','event-marker'),head,make('p','event-preview',bound(item.preview)));const actions=make('div','event-actions');
      if(typeof item.ref==='string'&&item.ref){const button=make('button','expand-button','展开正文 ↓'),body=make('div','event-body');button.type='button';button.setAttribute('aria-expanded','false');body.hidden=true;button.addEventListener('click',()=>toggleText({ref:item.ref,button,body,generation,id,kind:recordKind,base,session}));actions.append(button);article.append(actions,body);}else article.append(actions);
      if(item.link&&Object.hasOwn(LABELS,item.link.kind)&&typeof item.link.id==='string'){const target={...item.link};const button=make('button','flow-link '+roleClass(target.kind),'查看'+LABELS[target.kind]+' ↗');button.type='button';button.addEventListener('click',()=>{if(!current(generation,id,recordKind))return;if(s.kind==='main')inspect({...target,title:target.id});else onNavigate(target);});actions.append(button);}if(item.truncated)actions.append(make('span','truncated-label','预览已截断'));cards.push(article);
    }
    if(mode==='prepend')reconcile(box,[...cards,...box.children]);else if(mode==='append')box.append(...cards);else reconcile(box,cards);
  }
  async function toggleText({ref,button,body,generation,id,kind,base,session}){if(!current(generation,id,kind)||s.contentController)return;if(s.detail?.button===button){closeText();return;}closeText();const controller=new AbortController(),detail={controller,button,body};s.detail=detail;button.textContent='读取中…';try{const data=await api(base+(session?'/event-detail?':'/text?')+new URLSearchParams({ref}),controller.signal);if(!current(generation,id,kind)||s.detail!==detail)return;body.replaceChildren(make('pre','',bound(data.text,LIMITS.detail)||'没有文字内容。'));if(data.truncated||String(data.text??'').length>LIMITS.detail)body.append(make('p','detail-truncation','详情最多展示 16000 字符。'));body.hidden=false;button.textContent='收起正文 ↑';button.setAttribute('aria-expanded','true');}catch(error){if(current(generation,id,kind)&&s.detail===detail&&error.name!=='AbortError'){body.replaceChildren(make('p','form-error',bound(error.message,600)||'无法读取正文。'));body.hidden=false;button.textContent='收起正文 ↑';button.setAttribute('aria-expanded','true');}}}
  function drawEdges(){
    const box=$('graph-nodes');if(!box||!document.createElementNS||!box.getBoundingClientRect)return;for(const old of box.querySelectorAll('.graph-wires'))old.remove();const positions=new Map();for(const el of box.querySelectorAll('.graph-node'))positions.set(el.dataset.nodeKey,el.getBoundingClientRect());const rootRect=box.getBoundingClientRect(),svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.classList.add('graph-wires');svg.setAttribute('aria-hidden','true');svg.setAttribute('width',String(box.scrollWidth));svg.setAttribute('height',String(box.scrollHeight));
    for(const edge of s.graphEdges.values()){const from=positions.get(edge.from),to=positions.get(edge.to);if(!from||!to)continue;const horizontal=Math.abs(from.top-to.top)<8,forward=to.left>from.left;const x1=(horizontal?(forward?from.right:from.left):from.left+from.width/2)-rootRect.left,y1=(horizontal?from.top+from.height/2:from.bottom)-rootRect.top,x2=(horizontal?(forward?to.left:to.right):to.left+to.width/2)-rootRect.left,y2=(horizontal?to.top+to.height/2:to.top)-rootRect.top;const line=document.createElementNS('http://www.w3.org/2000/svg','path');line.setAttribute('d',horizontal?`M ${x1} ${y1} C ${x1+(forward?12:-12)} ${y1}, ${x2+(forward?-12:12)} ${y2}, ${x2} ${y2}`:`M ${x1} ${y1} C ${x1} ${y1+18}, ${x2} ${y2-18}, ${x2} ${y2}`);line.setAttribute('fill','none');line.setAttribute('stroke','currentColor');line.setAttribute('stroke-width','1.5');svg.append(line);const arrow=document.createElementNS('http://www.w3.org/2000/svg','path');arrow.setAttribute('d',horizontal?`M ${x2+(forward?-5:5)} ${y2-3} L ${x2} ${y2} L ${x2+(forward?-5:5)} ${y2+3}`:`M ${x2-3} ${y2-5} L ${x2} ${y2} L ${x2+3} ${y2-5}`);arrow.setAttribute('fill','none');arrow.setAttribute('stroke','currentColor');svg.append(arrow);}box.append(svg);
  }
  function renderGraph(){
    if(s.kind!=='main')return;const box=$('graph-nodes');if(!box)return;const old=new Map(Array.from(box.children,el=>[el.dataset.nodeKey,el])),cards=[];const nodes=[...s.graphNodes.values()].sort((a,b)=>a.depth-b.depth||a.key.localeCompare(b.key)),positions=new Map(),occupied=new Set(),edges=[...s.graphEdges.values()];
    for(const node of nodes){const lane=node.kind==='main'?1:node.kind==='router'?2:3;let row=1;for(const edge of edges.filter(edge=>edge.to===node.key)){const parent=positions.get(edge.from);if(!parent)continue;let next=parent.row+(parent.lane===lane||parent.lane===3&&lane<3?1:0);if(parent.lane===3&&lane===2){for(const upstream of edges.filter(link=>link.to===edge.from)){for(const sibling of edges.filter(link=>link.from===upstream.from)){const siblingPosition=positions.get(sibling.to);if(siblingPosition?.lane===3)next=Math.max(next,siblingPosition.row+1);}}}row=Math.max(row,next);}while(occupied.has(lane+':'+row))row++;occupied.add(lane+':'+row);positions.set(node.key,{lane,row});const stamp=signature([node,lane,row]),previous=old.get(node.key);if(previous?.dataset.signature===stamp){previous.className='graph-node '+roleClass(node.kind)+(node.key===s.selectedNode?' is-selected':'');previous.setAttribute('aria-pressed',String(node.key===s.selectedNode));cards.push(previous);continue;}const button=make('button','graph-node '+roleClass(node.kind)+(node.key===s.selectedNode?' is-selected':''));button.dataset.signature=stamp;button.type='button';button.dataset.nodeKey=node.key;button.setAttribute('aria-pressed',String(node.key===s.selectedNode));if(button.style){button.style.gridColumn=String(lane);button.style.gridRow=String(row);}button.append(make('span','graph-node-role',ROLE_LABELS[node.kind]||LABELS[node.kind]),make('span','graph-node-title',bound(node.title,150)||node.id),make('span','graph-node-meta',(STATUS[node.status]||bound(node.status,30)||'状态未记录')+(Number.isSafeInteger(node.revision)?' · v'+node.revision:'')));button.addEventListener('click',()=>{if(!active())return;inspect(node,node.key);announce('已选择'+(ROLE_LABELS[node.kind]||'节点')+'：'+bound(node.title||node.id,100));});cards.push(button);}
    reconcile(box,cards);show('graph-empty',nodes.length===0);show('graph-more',!!s.graphCursor);if($('graph-more'))$('graph-more').disabled=!!s.graphController;globalThis.requestAnimationFrame?.(()=>{if(active())drawEdges();});
  }
  async function loadGraph(more=false){
    if(!active()||s.kind!=='main'||!s.root||s.graphController||more&&!s.graphCursor)return;const controller=s.graphController=new AbortController(),generation=s.graphGeneration,id=s.root.id;const params=new URLSearchParams();if(more)params.set('cursor',s.graphCursor);notice('graph-error','');if($('graph-more'))$('graph-more').disabled=true;
    try{const data=await api('/api/flows/main/'+encodeURIComponent(id)+'/graph'+(params.size?'?'+params:''),controller.signal);if(!active()||generation!==s.graphGeneration||s.root?.id!==id)return;if(!Array.isArray(data.nodes)||!Array.isArray(data.edges))throw Error('关联图格式不正确。');for(const node of data.nodes.slice(0,80)){if(typeof node.key==='string'&&['main','router','task'].includes(node.kind)&&typeof node.id==='string'&&Number.isSafeInteger(node.depth))s.graphNodes.set(node.key,node);}for(const edge of data.edges.slice(0,160)){if(typeof edge.from==='string'&&typeof edge.to==='string')s.graphEdges.set(JSON.stringify([edge.from,edge.to,edge.label]),edge);}s.graphCursor=typeof data.next_cursor==='string'?data.next_cursor:null;gaps('graph-gaps',data.gaps);renderGraph();}
    catch(error){if(active()&&generation===s.graphGeneration&&error.name!=='AbortError'){notice('graph-error',error.status===409?'关联记录已变化，请刷新运行记录重新查看。':error.message||'无法读取本轮关联图。');if(error.status===409)s.graphCursor=null;}}
    finally{if(active()&&generation===s.graphGeneration){s.graphController=null;if($('graph-more'))$('graph-more').disabled=false;show('graph-more',!!s.graphCursor);}}
  }
  function resetTopology(){
    notice('router-topology-version','');
    notice('router-topology-notice','');
    notice('router-topology-error','');
    $('router-topology-roots').replaceChildren();
    show('router-topology-tree',false);
  }
  function topologyBusy(busy){
    $('flow-topology').setAttribute('aria-busy',String(busy));
    $('refresh-router-topology').disabled=busy;
  }
  function closeTopology(){
    s.topologyController?.abort();
    s.topologyController=null;
    show('flow-topology',false);
    $('open-router-topology').setAttribute('aria-expanded','false');
    topologyBusy(false);
    notice('router-topology-status','');
    resetTopology();
  }
  function topologyCard(entry,role){
    const item=make('li','topology-item'),card=make('div','topology-node'),title=make('h4','topology-node-title');
    title.append(make('span','role-label',role),make('code','',entry.id));
    card.append(title,make('p','topology-responsibility',entry.responsibility));
    item.append(card);
    return item;
  }
  function renderTopology(data){
    if(!data||!Array.isArray(data.nodes)||!['enabled','disabled','unavailable'].includes(data.routing)||
       (data.revision!==null&&(!Number.isSafeInteger(data.revision)||data.revision<0))||
       (data.manager!==null&&typeof data.manager!=='boolean'))throw Error('拓扑数据格式不正确。');
    const nodes=new Map(),children=new Map(),roots=[];
    for(const entry of data.nodes){
      if(!entry||typeof entry.id!=='string'||!entry.id||typeof entry.responsibility!=='string'||
         (entry.parent_id!==undefined&&typeof entry.parent_id!=='string')||nodes.has(entry.id))throw Error('拓扑节点格式不正确。');
      nodes.set(entry.id,entry);
    }
    for(const entry of nodes.values()){
      if(entry.parent_id===undefined){roots.push(entry);continue;}
      const parent=nodes.get(entry.parent_id);
      if(!parent||parent.parent_id!==undefined)throw Error('拓扑父子关系不正确。');
      if(!children.has(parent.id))children.set(parent.id,[]);
      children.get(parent.id).push(entry);
    }
    const runtime={enabled:'Broker 动态路由已启用',disabled:'Broker 动态路由已关闭',unavailable:'Broker 暂不可用，运行状态未知'}[data.routing];
    const manager=data.manager===null?'':' · iHubRootManager '+(data.manager?'已开启':'已关闭');
    notice('router-topology-status',runtime+manager);
    const saved=data.revision>0;
    if(saved)notice('router-topology-version','已保存拓扑 · 版本 '+data.revision);
    if(!roots.length)notice('router-topology-notice',saved||data.routing==='enabled'?'当前没有 iHub 根节点。':'暂无已保存的 iHub 拓扑。');
    else if(data.routing!=='enabled')notice('router-topology-notice','下方展示已保存的拓扑。');
    $('router-topology-roots').replaceChildren(...roots.map(root=>{
      const item=topologyCard(root,'iHub 根'),members=children.get(root.id);
      if(members){
        const branch=make('ul','topology-level');
        branch.append(...members.map(child=>topologyCard(child,'子 iHub')));
        item.append(branch);
      }
      return item;
    }));
    show('router-topology-tree',saved||data.routing==='enabled');
  }
  async function loadTopology(){
    if(!active()||s.kind==='main'||$('flow-topology').hidden||s.topologyController)return;
    const controller=s.topologyController=new AbortController();
    const current=()=>active()&&s.topologyController===controller;
    topologyBusy(true);
    resetTopology();
    notice('router-topology-status','正在读取拓扑…');
    try{
      const data=await api('/api/router-topology',controller.signal);
      if(current())renderTopology(data);
    }catch(error){
      if(current()&&error.name!=='AbortError'){
        notice('router-topology-status','');
        notice('router-topology-error',error.message||'无法读取拓扑，请刷新重试。');
      }
    }finally{
      if(current()){
        s.topologyController=null;
        topologyBusy(false);
      }
    }
  }
  function openTopology(){
    if(!active()||s.kind==='main')return;
    if(!$('flow-topology').hidden){clearInspector();return;}
    clearInspector();
    s.root=null;
    renderList();
    show('flow-no-selection',false);
    show('flow-topology',true);
    $('open-router-topology').setAttribute('aria-expanded','true');
    $('router-topology-title').focus();
    loadTopology();
  }
  function activate(kind='router',id){deactivate();s.kind=isFlow(kind)?kind:'router';s.live=true;$('flows-workspace').className='workspace flows-workspace '+roleClass(s.kind)+(s.kind==='main'?' has-graph':'');$('flow-heading').textContent=s.kind==='main'?'Main':'Router';const main=s.kind==='main';show('graph-panel',main);show('open-router-topology',!main);show('flow-kind',!main);show('flow-kind-label',!main);show('flow-source',main);show('flow-source-label',main);if(!main)$('flow-kind').value=s.kind;resetFilters();suggestStatuses();loadList();if(typeof id==='string')selectRecord({id,title:id,kind:s.kind});}
  $('flow-filter-form').addEventListener('submit',event=>{event.preventDefault();if(!active())return;s.filters={query:bound($('flow-query').value.trim(),120),status:bound($('flow-status').value.trim(),80),source:$('flow-source').value};s.listPager=pager();loadList();});
  $('flow-source').addEventListener('change',()=>{if(!active()||s.kind!=='main')return;s.filters.source=$('flow-source').value;s.listPager=pager();$('flow-list').scrollTop=0;loadList();});
  $('flow-kind').addEventListener('change',()=>{if(!active()||s.kind==='main')return;const kind=$('flow-kind').value;if(!['route','message','router'].includes(kind))return;clearInspector();clearGraph();s.root=null;s.kind=kind;$('flows-workspace').className='workspace flows-workspace '+roleClass(kind);s.listPager=pager();resetFilters();suggestStatuses();loadList();});
  $('refresh-flows').addEventListener('click',()=>{loadList();if(s.kind==='main'&&s.root){clearGraph();loadGraph();}});
  $('open-router-topology').addEventListener('click',openTopology);
  $('refresh-router-topology').addEventListener('click',loadTopology);
  $('close-router-topology').addEventListener('click',()=>{
    clearInspector();
    $('open-router-topology').focus();
  });
  $('refresh-flow-record').addEventListener('click',()=>{if(!active()||!s.record)return;closeText();loadItems('latest');});
  $('graph-more')?.addEventListener('click',()=>loadGraph(true));
  for(const direction of ['prev','next'])$('flows-'+direction).addEventListener('click',()=>{if(!active()||s.listController)return;move(s.listPager,direction);loadList();$('flow-list').scrollTop=0;});
  function setGraphFullscreen(expanded){
    const panel=$('graph-panel'),button=$('graph-fullscreen');if(!panel||!button||s.graphFullscreen===expanded)return;
    if(expanded)s.graphScrollTop=panel.scrollTop;s.graphFullscreen=expanded;panel.classList.toggle('is-fullscreen',expanded);button.textContent=expanded?'退出全屏':'全屏';button.setAttribute('aria-pressed',String(expanded));button.setAttribute('aria-label',expanded?'退出下游链路全屏':'全屏查看下游链路');
    if(expanded){panel.setAttribute('role','dialog');panel.setAttribute('aria-modal','true');}else{panel.removeAttribute('role');panel.removeAttribute('aria-modal');}
    for(const el of [$('flows-workspace').querySelector('.sidebar'),$('flow-inspector'),document.querySelector?.('.topbar'),$('view-navigation')])if(el)el.inert=expanded;
    if(!expanded)panel.scrollTop=s.graphScrollTop;button.focus({preventScroll:true});globalThis.requestAnimationFrame?.(()=>drawEdges());
  }
  $('graph-fullscreen')?.addEventListener('click',()=>{if(active()&&s.kind==='main')setGraphFullscreen(!s.graphFullscreen);});
  const graphKeys=event=>{if(!s.graphFullscreen)return;if(event.key==='Escape'){event.preventDefault();setGraphFullscreen(false);}else if(event.key==='Tab'){const buttons=Array.from($('graph-panel').querySelectorAll('button')).filter(button=>!button.disabled&&!button.hidden),first=buttons[0],last=buttons.at(-1);if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}};
  document.addEventListener('keydown',graphKeys);
  const graphResize=globalThis.ResizeObserver?new ResizeObserver(()=>{if(active()&&s.kind==='main')drawEdges();}):null;
  if($('graph-nodes'))graphResize?.observe($('graph-nodes'));
  const timer=setInterval(()=>{if(!active()||document.hidden)return;loadList({quiet:true});if(s.record&&!s.detail&&!s.contentController)loadItems('latest');},5000);
  return {activate,deactivate,reset:deactivate,destroy(){deactivate();clearInterval(timer);graphResize?.disconnect();document.removeEventListener?.('keydown',graphKeys);timeline.destroy();}};
}
