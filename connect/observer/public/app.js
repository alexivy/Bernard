import {createMemoryView} from './memory.js';
import {createFlowsView} from './flows.js';
import {createMainHealthView} from './main-health.js';
import {createTimeline} from './timeline.js';

const $ = id => document.getElementById(id);
const LIMITS = { tasks: 20, items: 30, preview: 600, detail: 16000, responseBytes: 512 * 1024, expanded: 3 };
let apiBase,endpointPolicyError,instanceName;
try {
  const endpoint=globalThis.__BERNARD_OBSERVER_ENDPOINT__,generation=endpoint?.generation,origin=new URL(endpoint?.advertisedOrigin);
  if(endpoint?.version!==1||typeof generation!=='string'||!/^[a-f0-9]{24}$/.test(generation)||
    endpoint.apiBase!==`/api/observer/${generation}/`||origin.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(origin.hostname)||
    !origin.port||origin.origin!==endpoint.advertisedOrigin||typeof endpoint.instanceName!=='string'||!endpoint.instanceName.trim()||
    Array.from(endpoint.instanceName.trim()).length>80||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(endpoint.instanceName))throw new Error();
  apiBase=endpoint.apiBase;
  instanceName=endpoint.instanceName.trim();
} catch { endpointPolicyError=new Error('观察台启动 endpoint 配置无效，请关闭此标签页并重新打开终端显示的地址。'); }
if(instanceName){document.title=`Bernard Observer — ${instanceName}`;if($('instance-name'))$('instance-name').textContent=instanceName;}
const executors = { 'pi-subagents-sdk': 'Pi', 'codex-cli': 'Codex', 'claude-code': 'Claude Code' };
const statuses = { running: '执行中', queued: '排队中', paused: '已暂停', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断', inProgress: '执行中', pending: '待处理', succeeded: '成功', success: '成功', declined: '已拒绝', errored: '错误', unknown: '未知' };
const kinds = { user: '输入', assistant: '助手', thinking: '思考', tool: '工具', system: '系统' };
const state = { connected: false, view:'main', embeddedTask:false, eventPending:null, eventHasNew:false, task: null, tasks: [], taskGeneration: 0, viewGeneration: 0, taskController: null, eventController: null, detailInFlight: null, authController: null, taskPager: pager(), eventPager: pager(), details: new Map(), eventItems: [], filters: { query: '', executor: '', status: '' } };
let searchTimer,memoryView,flowsView,mainHealthView,navigationController,branchTimeline;
let taskRows=new Map(),eventRows=new Map();

function pager() { return { cursor: null, previous: [], next: null, page: 1 }; }
function bounded(value, max = 600) { return String(value ?? '').slice(0, max); }
function node(tag, className, text) { const element = document.createElement(tag); if (className) element.className = className; if (text !== undefined) element.textContent = text; return element; }
function reconcileRows(container, rows) {
  const wanted=new Set(rows);
  for(const child of Array.from(container.children))if(!wanted.has(child))child.remove();
  rows.forEach((row,index)=>{if(container.children[index]!==row)container.insertBefore(row,container.children[index]||null);});
}
const eventKindInputs=()=>Object.keys(kinds).map(kind=>$('event-kind-'+kind)).filter(Boolean);
function resetEventKinds(){for(const input of eventKindInputs())input.checked=['user','assistant'].includes(input.value);updateEventKindSummary();}
function selectedEventKinds(){return new Set(eventKindInputs().filter(input=>input.checked).map(input=>input.value));}
function updateEventKindSummary(){const selected=selectedEventKinds();const summary=$('event-kind-summary');if(summary)summary.textContent=selected.size?Object.keys(kinds).filter(kind=>selected.has(kind)).map(kind=>kinds[kind]).join('、'):'未选择类型';}
function show(id, visible) { $(id).hidden = !visible; }
function announce(text) { $('announcements').textContent = text; }
function setConnection(label, type = '') { $('connection-label').textContent = label; $('connection').className = 'connection' + (type ? ' is-' + type : ''); }
function notice(id, text) { $(id).textContent = bounded(text, 1000); show(id, Boolean(text)); }
function date(value, short = false) {
  if (value === undefined || value === null || value === '') return '时间未知';
  const d = new Date(value); if (!Number.isFinite(d.getTime())) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', short ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false } : { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}
function errorText(error) { return error?.name === 'AbortError' ? '' : bounded(error?.message || '请求失败，请稍后重试。', 500); }

async function api(path, signal, {method='GET',token,auth=false}={}) {
  if(endpointPolicyError)throw endpointPolicyError;
  const headers = {'X-Bernard-Observer':'1', Accept:'application/json'};
  if (token !== undefined) headers.Authorization='Bearer '+token;
  const response = await fetch(apiBase+path.slice('/api/'.length), {method, signal, cache:'no-store', mode:'same-origin', credentials:'same-origin', redirect:'error', referrerPolicy:'no-referrer', headers});
  if (Number(response.headers.get('content-length')) > LIMITS.responseBytes) { await response.body?.cancel(); throw new Error('返回内容超过页面读取上限。'); }
  let text = '';
  if (response.body) {
    const reader = response.body.getReader(), decoder = new TextDecoder(); let bytes = 0;
    try { for (;;) { const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.byteLength; if (bytes > LIMITS.responseBytes) { await reader.cancel(); throw new Error('返回内容超过页面读取上限。'); } text += decoder.decode(chunk.value, { stream: true }); } text += decoder.decode(); }
    finally { reader.releaseLock(); }
  } else text = await response.text();
  let result; try { result = JSON.parse(text); } catch { throw new Error('观察服务返回了无效数据。'); }
  if (!response.ok) {
    if (response.status === 401 && !auth && !signal?.aborted) disconnect({label:'会话已失效',invalid:true});
    const error = new Error(bounded(result?.error?.message || '请求失败，请稍后重试。', 500)); error.status = response.status; error.code = result?.error?.code; throw error;
  }
  return result;
}

async function connect(token) {
  state.authController?.abort(); const controller = state.authController = new AbortController();
  $('connect-button').disabled = true; notice('auth-error', ''); setConnection('正在连接');
  try {
    let result;
    if (token === undefined) {
      try { result=await api('/api/status',controller.signal,{auth:true}); }
      catch (error) {
        if (error.status!==401 || controller.signal.aborted) throw error;
        token=new URLSearchParams(location.hash.slice(1)).get('token');
        if (token===null) { setConnection('未连接'); show('auth-panel',true); $('access-token').focus(); return; }
      }
    }
    if (!result) {
      if (!/^[\x21-\x7e]{24,256}$/.test(token)) throw new Error('访问码无效，请手动连接。');
      await api('/api/login',controller.signal,{method:'POST',token,auth:true});
      result=await api('/api/status',controller.signal,{auth:true});
    }
    if (state.authController !== controller) return;
    if (!result.connected) throw new Error(result.notice || '尚未连接到 Bernard 任务账本。');
    state.connected = true; show('auth-panel', false); show('view-navigation',true); show('disconnect', true); show('demo-badge', result.demo === true);
    setConnection(result.demo ? '合成数据' : '已连接', 'connected');
    $('access-token').value = '';
    activateView(state.view);
  } catch (error) { if (state.authController===controller&&error.name !== 'AbortError') { state.connected = false; setConnection('未连接', 'error'); show('auth-panel', true); show('workspace', false);show('memory-workspace',false);show('flows-workspace',false);show('main-health-workspace',false);show('view-navigation',false); notice('auth-error', errorText(error)); } }
  finally { if (state.authController === controller) $('connect-button').disabled = false; }
}

function loadingRows(container, count) {
  container.replaceChildren();
  for (let i = 0; i < count; i++) { const row = node('div', 'loading-row'); for (let j = 0; j < 3; j++) row.append(node('div', 'loading-line')); container.append(row); }
}
function updatePager(prefix, data, loading = false) {
  $(prefix + '-prev').disabled = loading || data.previous.length === 0;
  $(prefix + '-next').disabled = loading || !data.next;
  $(prefix + '-page').textContent = '第 ' + data.page + ' 页';
}
function nativeBusy() { return Boolean(state.eventController || state.detailInFlight); }
function syncNativeControls() {
  const busy = Boolean(state.detailInFlight || (state.eventController && state.eventReadMode!=='poll'));
  $('refresh-events').disabled = busy || !state.connected;
  $('event-kind-filter').disabled = busy;
  for(const input of eventKindInputs())input.disabled=busy;
  $('follow-events').disabled = busy;
  show('native-read-status', busy);
  updatePager('events', state.eventPager, busy);
  for (const button of $('event-list').querySelectorAll('.expand-button')) button.disabled = busy || !button.dataset.detailRef;
  for (const button of $('task-list').querySelectorAll('.task-card')) button.disabled = busy;
}
function pageMove(data, direction) {
  if (direction === 'next' && data.next) { data.previous.push(data.cursor); if (data.previous.length > 500) data.previous.shift(); data.cursor = data.next; data.page++; }
  else if (direction === 'prev' && data.previous.length) { data.cursor = data.previous.pop(); data.page--; }
  data.next = null;
}

async function loadTasks({ quiet = false } = {}) {
  if (!state.connected || state.view!=='branches' || (quiet && state.taskController)) return;
  state.taskController?.abort(); const controller = new AbortController(), generation = ++state.taskGeneration; state.taskController = controller;
  $('task-list').setAttribute('aria-busy', 'true'); if(!quiet){$('refresh-tasks').disabled = true; updatePager('tasks', state.taskPager, true);}
  if (!quiet) { notice('task-error', ''); loadingRows($('task-list'), 4); }
  const params = new URLSearchParams({ ...state.filters, limit: String(LIMITS.tasks) }); if (state.taskPager.cursor) params.set('cursor', state.taskPager.cursor);
  try {
    const result = await api('/api/tasks?' + params, controller.signal);
    if (generation !== state.taskGeneration) return;
    if (!Array.isArray(result.tasks)) throw new Error('任务列表格式不正确。');
    state.tasks = result.tasks.slice(0, LIMITS.tasks);
    state.taskPager.next = typeof result.next_cursor === 'string' ? result.next_cursor : null;
    renderTasks(); notice('task-error', '');
    const count = Number.isSafeInteger(result.total) ? result.total + ' 项任务' : '本页 ' + state.tasks.length + ' 项'; $('task-count').textContent = count;
    if (state.task) { const current = state.tasks.find(task => task.id === state.task.id); if (current) { const changed=JSON.stringify(current)!==JSON.stringify(state.task);state.task = current;if(changed)renderTaskHeading(current); } }
  } catch (error) { if (generation === state.taskGeneration && error.name !== 'AbortError') { notice('task-error', errorText(error)); if (!quiet) $('task-list').replaceChildren(node('p', 'list-empty', '暂时无法读取任务，点击右上角刷新重试。')); } }
  finally { if (generation === state.taskGeneration) { state.taskController = null; $('task-list').setAttribute('aria-busy', 'false'); $('refresh-tasks').disabled = false; updatePager('tasks', state.taskPager); } }
}

function renderTasks() {
  const list = $('task-list'), focused = document.activeElement?.dataset?.taskId, rows=[],nextRows=new Map();
  if (!state.tasks.length) { if(taskRows.size||!list.children.length||list.children[0].className!=='list-empty')list.replaceChildren(node('p', 'list-empty', '没有匹配的任务。\n试试调整筛选条件。'));taskRows.clear();return; }
  for (const task of state.tasks) {
    const selected=state.task?.id===task.id,signature=JSON.stringify([task,selected]),cached=taskRows.get(task.id);
    if(cached?.signature===signature){rows.push(cached.button);nextRows.set(task.id,cached);continue;}
    const button = node('button', 'task-card role-branch' + (selected ? ' is-selected' : '')); button.type = 'button'; button.dataset.taskId = task.id; button.setAttribute('aria-pressed', String(selected));
    const top = node('div', 'task-card-top'), executor = node('span', 'task-executor', 'Branch · ' + (executors[task.executor] || '未知执行器')), status = node('span', 'status-' + bounded(task.status, 30)); status.append(node('span', 'status-dot'), document.createTextNode(statuses[task.status] || '未知'));
    top.append(executor, status); button.append(top, node('div', 'task-title', bounded(task.title, 200) || '未命名任务'));
    const bottom = node('div', 'task-card-bottom'); bottom.append(node('span', 'task-short-id', bounded(task.id, 8)), node('span', '', date(task.updated, true))); button.append(bottom);
    button.addEventListener('click', () => selectTask(task));rows.push(button);nextRows.set(task.id,{signature,button});
  }
  const scroll=list.scrollTop;reconcileRows(list,rows);list.scrollTop=scroll;taskRows=nextRows;
  if(focused&&document.activeElement?.parentElement!==list)rows.find(row=>row.dataset.taskId===focused)?.focus({preventScroll:true});
  syncNativeControls();
}
function renderTaskHeading(task) {
  $('task-title').textContent = bounded(task.title, 300) || '未命名任务'; $('task-executor').textContent = 'Branch · ' + (executors[task.executor] || '未知执行器');
  $('task-status').textContent = statuses[task.status] || '未知状态'; $('task-status').className = 'status-badge status-' + bounded(task.status, 30);
  $('task-version').textContent = 'v' + bounded(task.revision, 10); $('task-id').textContent = bounded(task.id, 80); $('task-updated').textContent = '更新于 ' + date(task.updated); $('task-cwd').textContent = bounded(task.cwd, 1000);
}
function clearDetails() { for (const detail of state.details.values()) {detail.controller.abort();detail.body.replaceChildren();detail.body.hidden=true;detail.expand.textContent='展开详情 ↓';detail.expand.setAttribute('aria-expanded','false');}state.details.clear(); }
function branchVisible(){return state.connected&&(state.view==='branches'||state.embeddedTask);}
function ensureBranchTimeline(){
  const container=$(state.embeddedTask?'flow-inspector':'branch-content');
  if(branchTimeline?.container===container)return branchTimeline;
  branchTimeline?.destroy();
  branchTimeline=createTimeline({container,list:$('event-list'),jump:$('events-latest'),loadOlder:()=>loadEvents({mode:'older'}),loadLatest:async()=>{do{if(await loadEvents({mode:'latest'})!==true)return false;}while(branchVisible()&&state.eventPending&&!nativeBusy());return !state.eventPending;},isActive:branchVisible});
  branchTimeline.container=container;
  const seenLatest=()=>{if(branchVisible()&&!state.eventPending&&branchTimeline?.atBottom())state.eventHasNew=false;};
  container?.addEventListener?.('scroll',seenLatest,{passive:true});
  const destroy=branchTimeline.destroy;
  branchTimeline.destroy=()=>{container?.removeEventListener?.('scroll',seenLatest);destroy();};
  return branchTimeline;
}
function selectTask(task) {
  if(!branchVisible())return;
  if (nativeBusy()) { announce('正在读取原生记录，请稍候再切换任务。'); return; }
  state.eventController?.abort(); state.viewGeneration++; clearDetails(); state.task = task; state.eventPager = pager(); state.eventItems = []; state.eventPending=null;state.eventHasNew=false;
  ensureBranchTimeline().reset();
  $('follow-events').checked = true; $('follow-events').disabled = false; resetEventKinds();
  renderTasks(); renderTaskHeading(task); show('no-selection', false); show('task-view', true); notice('event-error', ''); notice('source-notice', ''); $('task-view').querySelector('.working-directory').open = false;
  loadEvents(); announce('已选择任务：' + bounded(task.title, 100));
}

const eventKey=item=>String(item?.id??item?.ref??'');
const uniqueEvents=items=>{const seen=new Set();return items.filter(item=>{const key=eventKey(item);if(!key||seen.has(key))return false;seen.add(key);return true;});};
async function loadEvents({mode='initial',quiet=false}={}) {
  if(!state.task||!branchVisible()||document.hidden)return;
  if(quiet)mode='poll';
  if(nativeBusy()||(mode==='poll'&&state.details.size))return;
  if(mode==='older'&&!state.eventPager.next)return;
  const timeline=ensureBranchTimeline(),follow=timeline.atBottom(),controller=state.eventController=new AbortController(),generation=state.viewGeneration,task=state.task;
  const valid=()=>branchVisible()&&generation===state.viewGeneration&&task.id===state.task?.id&&state.eventController===controller;
  const initial=mode==='initial';if(initial){state.eventPending=null;state.eventHasNew=false;}
  state.eventReadMode=mode;$('event-list').setAttribute('aria-busy','true');syncNativeControls();
  if(initial){notice('event-error','');notice('source-notice','');loadingRows($('event-list'),3);}
  const read=async cursor=>{const params=new URLSearchParams({limit:String(LIMITS.items),order:'desc'});if(cursor)params.set('cursor',cursor);const result=await api('/api/tasks/'+encodeURIComponent(task.id)+'/events?'+params,controller.signal);if(!Array.isArray(result.items))throw new Error('会话记录格式不正确。');return {...result,items:result.items.slice(0,LIMITS.items),next_cursor:typeof result.next_cursor==='string'?result.next_cursor:null};};
  try{
    if(initial||mode==='older'){
      const result=await read(initial?null:state.eventPager.next);if(!valid())return;
      const descending=result.order!=='asc',page=descending?[...result.items].reverse():result.items;
      clearDetails();state.eventItems=uniqueEvents(initial?page:[...page,...state.eventItems]);state.eventPager.next=result.next_cursor;
      const render=()=>renderFilteredEvents(generation,task.id);
      if(initial){render();timeline.scrollToBottom();}else timeline.preservePrepend(render);
      notice('source-notice',result.notice);if(initial)state.eventHasNew=false;
    }else{
      // Retain an unfinished catch-up page chain so even a burst spanning several
      // pages is joined to the known latest event before it is appended.
      const known=new Set(state.eventItems.map(eventKey));
      let pending=state.eventPending||{items:[],updates:new Map(),cursor:null,cursors:new Set(),notice:''},complete=false;
      for(let pages=0;pages<12;pages++){
        const result=await read(pending.cursor);if(!valid())return;
        pending.notice=result.notice||pending.notice;
        const ordered=result.order==='asc'?[...result.items].reverse():result.items;
        const overlap=ordered.findIndex(item=>known.has(eventKey(item)));
        // An overlap ends the search for new entries, but already-read rows
        // can still contain changed tool results or refreshed detail refs.
        for(const item of ordered)if(known.has(eventKey(item)))pending.updates.set(eventKey(item),item);
        pending.items.push(...(overlap<0?ordered:ordered.slice(0,overlap)));
        if(overlap>=0||!result.next_cursor){complete=true;break;}
        if(pending.cursors.has(result.next_cursor))throw new Error('过程分页位置没有前进，请刷新过程。');
        pending.cursors.add(result.next_cursor);pending.cursor=result.next_cursor;
      }
      if(!valid())return;
      const changed=state.eventItems.some(item=>pending.updates.has(eventKey(item))&&JSON.stringify(pending.updates.get(eventKey(item)))!==JSON.stringify(item));
      state.eventHasNew=state.eventHasNew||changed||pending.items.some(item=>!known.has(eventKey(item)));
      if(complete){
        state.eventPending=null;
        const fresh=uniqueEvents([...pending.items].reverse()).filter(item=>!known.has(eventKey(item))),updates=pending.updates;
        if(fresh.length||changed){const scroll=timeline.container?.scrollTop;clearDetails();state.eventItems=uniqueEvents([...state.eventItems.map(item=>updates.get(eventKey(item))||item),...fresh]);renderFilteredEvents(generation,task.id);if(!follow&&Number.isFinite(scroll))timeline.container.scrollTop=scroll;}
        notice('source-notice',pending.notice);
        if(mode==='latest'||follow){timeline.scrollToBottom();state.eventHasNew=false;}
      }else{state.eventPending=pending;notice('source-notice','正在连续读取新记录；向下箭头可继续追到最新。');}
    }
    notice('event-error','');
    $('process-caption').textContent='原生历史 · 已加载 '+state.eventItems.length+' 条 · 向上滚动读取更早记录';
    $('events-scroll-status').textContent=state.eventPending?'正在接续新记录…':state.eventPager.next?'向上滚动加载更早记录':'已到最早记录';
    timeline.update({hasOlder:Boolean(state.eventPager.next),hasNew:state.eventHasNew});
    return true;
  }catch(error){if(valid()&&error.name!=='AbortError'&&!(mode==='poll'&&error.status===503)){notice('event-error',errorText(error));if(initial)$('event-list').replaceChildren(node('div','event-empty','未能读取过程记录。可以刷新重试。'));}return false;}
  finally{if(state.eventController===controller){state.eventController=null;state.eventReadMode=null;$('event-list').setAttribute('aria-busy','false');syncNativeControls();}}
}

function renderFilteredEvents(generation, taskId) {
  const selected=selectedEventKinds();updateEventKindSummary();
  renderEvents(state.eventItems.filter(item=>selected.has(Object.hasOwn(kinds,item.kind)?item.kind:'system')),generation,taskId,selected.size===0);
}
function renderEvents(items, generation, taskId,noneSelected=false) {
  const list=$('event-list'),rows=[],nextRows=new Map();
  if (!items.length) { const message=noneSelected?'请选择要展示的过程信息类型。':state.task?.has_session===false?'这个任务尚未生成会话记录。':state.eventItems.length?'已加载记录中没有所选类型，向上滚动可读取更早记录。':'当前没有可展示的过程记录。';if(eventRows.size||list.textContent!==message)list.replaceChildren(node('div','event-empty',message));eventRows.clear();return; }
  for (const item of items) {
    const itemKey=eventKey(item),signature=JSON.stringify([item,generation,taskId]),cached=eventRows.get(itemKey);
    if(cached?.signature===signature){rows.push(cached.article);nextRows.set(itemKey,cached);continue;}
    const kind = Object.hasOwn(kinds, item.kind) ? item.kind : 'system';
    const article = node('article', 'event-card role-branch kind-' + kind), head = node('div', 'event-head'), titleGroup = node('div', 'event-title-group');
    titleGroup.append(node('span', 'event-kind', kinds[kind]), node('span', 'event-title', bounded(item.title || item.toolName || kinds[kind], 160)));
    if (item.status) { const status = node('span', 'event-status' + (['failed', 'errored', 'declined', 'error'].includes(item.status) ? ' is-error' : ''), statuses[item.status] || bounded(item.status, 35)); titleGroup.append(status); }
    head.append(titleGroup); if (item.timestamp) head.append(node('time', 'event-time', date(item.timestamp, true))); article.append(node('span', 'event-marker'), head, node('p', 'event-preview', bounded(item.preview, LIMITS.preview)));
    const actions = node('div', 'event-actions'), expand = node('button', 'expand-button', '展开详情 ↓'); expand.type = 'button'; expand.setAttribute('aria-expanded', 'false');
    const body = node('div', 'event-body'); body.hidden = true; const ref = typeof item.ref === 'string' ? item.ref : '';
    expand.dataset.detailRef = ref; expand.disabled = nativeBusy() || !ref;
    expand.addEventListener('click', () => toggleDetail({ item, ref, expand, body, generation, taskId })); actions.append(expand);
    if (item.truncated) actions.append(node('span', 'truncated-label', '预览已截断'));
    article.append(actions, body);rows.push(article);nextRows.set(itemKey,{signature,article});
  }
  reconcileRows(list,rows);eventRows=nextRows;
}
function closeDetail(ref) {
  const detail = state.details.get(ref); if (!detail) return;
  detail.controller.abort(); detail.body.replaceChildren(); detail.body.hidden = true; detail.expand.textContent = '展开详情 ↓'; detail.expand.setAttribute('aria-expanded', 'false'); state.details.delete(ref); syncNativeControls();
}
async function toggleDetail({ item, ref, expand, body, generation, taskId }) {
  if (!ref || generation !== state.viewGeneration || !branchVisible()) return;
  if (nativeBusy()) { announce('正在读取原生记录，请稍候再展开详情。'); return; }
  if (state.details.has(ref)) { closeDetail(ref); return; }
  if (state.details.size >= LIMITS.expanded) closeDetail(state.details.keys().next().value);
  const controller = new AbortController(), detail = { controller, expand, body }; state.details.set(ref, detail); state.detailInFlight = detail;
  expand.textContent = '读取中…'; syncNativeControls();
  try {
    const result = await api('/api/tasks/' + encodeURIComponent(taskId) + '/detail?' + new URLSearchParams({ ref }), controller.signal);
    if (generation !== state.viewGeneration || taskId !== state.task?.id || state.details.get(ref) !== detail) return;
    const text = bounded(result.text, LIMITS.detail); body.replaceChildren(node('pre', '', text || '没有文字内容。')); body.hidden = false;
    if (result.truncated || String(result.text || '').length > LIMITS.detail) body.append(node('p', 'detail-truncation', '为保持页面流畅，详情最多展示 ' + LIMITS.detail.toLocaleString() + ' 个字符。'));
    expand.textContent = '收起详情 ↑'; expand.setAttribute('aria-expanded', 'true');
  } catch (error) {
    if (generation === state.viewGeneration && state.details.get(ref) === detail && error.name !== 'AbortError') { body.replaceChildren(node('p', 'form-error', errorText(error))); body.hidden = false; expand.textContent = '收起详情 ↑'; expand.setAttribute('aria-expanded', 'true'); }
  } finally { if (state.detailInFlight === detail) state.detailInFlight = null; syncNativeControls(); }
}

function resetTaskFilter() { state.taskPager = pager(); loadTasks(); }
function clearBranchView(){
  branchTimeline?.reset();branchTimeline?.destroy();branchTimeline=null;
  state.embeddedTask=false;state.eventPending=null;state.eventHasNew=false;
  const home=$('branch-content');if(home&&$('task-view').parentElement!==home)home.append($('task-view'));
  show('branch-inspector-host',false);
  navigationController?.abort();navigationController=null;
  state.taskController?.abort();state.eventController?.abort();state.detailInFlight?.controller.abort();state.taskGeneration++;state.viewGeneration++;clearDetails();clearTimeout(searchTimer);
  state.taskController=null;state.eventController=null;state.eventReadMode=null;state.detailInFlight=null;taskRows.clear();eventRows.clear();state.task=null;state.tasks=[];state.eventItems=[];state.taskPager=pager();state.eventPager=pager();
  for(const id of ['task-title','task-executor','task-status','task-version','task-id','task-updated','task-cwd','events-scroll-status'])$(id).textContent='';notice('event-error','');notice('source-notice','');
  $('follow-events').checked=false;$('task-list').replaceChildren();$('event-list').replaceChildren();show('task-view',false);show('no-selection',true);$('task-list').setAttribute('aria-busy','false');$('event-list').setAttribute('aria-busy','false');$('refresh-tasks').disabled=false;updatePager('tasks',state.taskPager);syncNativeControls();
}
function activateView(view,{kind,id}={}){
  if(!state.connected)return;
  clearBranchView();memoryView?.deactivate();flowsView?.deactivate();mainHealthView?.deactivate();state.view=['memory','broker','main','main-health'].includes(view)?view:'branches';
  const memory=state.view==='memory',flows=['broker','main'].includes(state.view);show('workspace',state.view==='branches');show('memory-workspace',memory);show('flows-workspace',flows);show('main-health-workspace',state.view==='main-health');
  for(const [name,tabId] of [['branches','view-branches'],['broker','view-broker'],['main','view-main'],['main-health','view-main-health'],['memory','view-memory']]){$(tabId).classList.toggle('is-active',state.view===name);$(tabId).setAttribute('aria-pressed',String(state.view===name));}
  if(state.view==='main-health')mainHealthView.activate();else if(memory)memoryView.activate();else if(flows)flowsView.activate(state.view==='main'?'main':kind||'router',id);else loadTasks();
}
async function navigateFlow(target){
  if(!state.connected||typeof target?.id!=='string')return;
  if(target.kind!=='task'){if(['route','message','router','main'].includes(target.kind))activateView(target.kind==='main'?'main':'broker',target);return;}
  activateView('branches');const controller=navigationController=new AbortController();
  try{const result=await api('/api/tasks/'+encodeURIComponent(target.id),controller.signal);if(navigationController!==controller||!state.connected||state.view!=='branches')return;const task=result.task||result;if(task.id!==target.id)throw new Error('关联任务的编号不匹配。');selectTask(task);}
  catch(error){if(navigationController===controller&&error.name!=='AbortError')notice('task-error',errorText(error));}
  finally{if(navigationController===controller)navigationController=null;}
}
function resetTaskInspector(){
  if(!state.embeddedTask&&!navigationController)return;
  clearBranchView();
}
async function inspectTask(target){
  if(!state.connected||state.view!=='main'||typeof target?.id!=='string')return;
  clearBranchView();state.embeddedTask=true;
  show('flow-document',false);show('flow-no-selection',false);show('branch-inspector-host',true);
  $('branch-inspector-host').append($('task-view'));show('task-view',false);
  const controller=navigationController=new AbortController();
  try{
    const result=await api('/api/tasks/'+encodeURIComponent(target.id),controller.signal);
    if(navigationController!==controller||!branchVisible()||!state.embeddedTask)return;
    const task=result.task||result;if(task.id!==target.id)throw new Error('关联任务的编号不匹配。');
    if(Number.isSafeInteger(target.revision)&&target.revision!==task.revision){renderTaskHeading({...task,revision:target.revision});show('task-view',true);notice('source-notice','这是任务的历史修订 v'+target.revision+'；当前任务已是 v'+task.revision+'，现有原生详情仅支持当前修订，未读取当前会话。');$('process-caption').textContent='历史修订 · 无可验证的原生会话';$('refresh-events').disabled=true;$('follow-events').checked=false;return;}
    selectTask(task);
  }catch(error){if(navigationController===controller&&error.name!=='AbortError'){show('task-view',true);notice('event-error',errorText(error));}}
  finally{if(navigationController===controller)navigationController=null;}
}

function disconnect({label='已断开',invalid=false}={}){
  state.authController?.abort();state.authController=null;state.connected=false;clearBranchView();memoryView?.reset();flowsView?.reset();mainHealthView?.reset();$('connect-button').disabled=false;
  show('auth-panel',true);show('workspace',false);show('memory-workspace',false);show('flows-workspace',false);show('main-health-workspace',false);show('view-navigation',false);show('disconnect',false);show('demo-badge',false);setConnection(label,invalid?'error':'');notice('auth-error',invalid?'会话已失效，请手动重新连接。':'');
}
memoryView=createMemoryView({api,isActive:()=>state.connected&&state.view==='memory',announce});
mainHealthView=createMainHealthView({api,isActive:()=>state.connected&&state.view==='main-health',announce});
flowsView=createFlowsView({api,isActive:()=>state.connected&&['broker','main'].includes(state.view),announce,onNavigate:navigateFlow,onTaskInspect:inspectTask,onInspectorReset:resetTaskInspector});
$('view-branches').addEventListener('click',()=>{if(state.view!=='branches')activateView('branches');});
$('view-memory').addEventListener('click',()=>{if(state.view!=='memory')activateView('memory');});
$('view-main-health').addEventListener('click',()=>{if(state.view!=='main-health')activateView('main-health');});
for(const view of ['broker','main'])$('view-'+view).addEventListener('click',()=>{if(state.view!==view)activateView(view);});
$('auth-form').addEventListener('submit', event => {
  event.preventDefault(); if ($('connect-button').disabled) return;
  const token=$('access-token').value.trim(); $('access-token').value=''; connect(token);
});
$('disconnect').addEventListener('click',async()=>{
  disconnect(); $('connect-button').disabled=true;
  try { await api('/api/logout',undefined,{method:'POST',auth:true}); }
  catch (error) { notice('auth-error','未能确认浏览器会话已结束。'+(error.status===403?errorText(error):'请稍后重试。')); }
  finally { $('connect-button').disabled=false; }
});
$('task-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.filters.query = $('task-search').value.trim().slice(0, 120); resetTaskFilter(); }, 300); });
for (const [id, key] of [['executor-filter', 'executor'], ['status-filter', 'status']]) $(id).addEventListener('change', () => { state.filters[key] = $(id).value; resetTaskFilter(); });
$('refresh-tasks').addEventListener('click', () => loadTasks());
$('refresh-events').addEventListener('click', () => loadEvents());
$('event-kind-filter').addEventListener('change', () => { if (state.detailInFlight || (state.eventController && state.eventReadMode!=='poll')) return; clearDetails(); renderFilteredEvents(state.viewGeneration, state.task?.id); });
for (const direction of ['prev', 'next']) {
  $('tasks-' + direction).addEventListener('click', () => { pageMove(state.taskPager, direction); loadTasks(); $('task-list').scrollTop = 0; });

}
setInterval(()=>{if(document.hidden||!state.connected)return;if(state.view==='branches'&&$('auto-refresh').checked)loadTasks({quiet:true});if(branchVisible()&&$('follow-events').checked)loadEvents({mode:'poll'});},5000);
document.addEventListener('visibilitychange', () => { if (document.hidden) { if (state.taskController) { state.taskController.abort(); state.taskController = null; state.taskGeneration++; $('refresh-tasks').disabled = false; $('task-list').setAttribute('aria-busy', 'false'); updatePager('tasks', state.taskPager); } } });
try { sessionStorage.removeItem('bernard-observer-token'); } catch {}
connect();
