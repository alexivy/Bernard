// Main 体检：只读页面。全部动态文本经 textContent 写入，不拼接 HTML。
const PAGE=50,LONG_GAP='间隔较长（缓存可能已过期）';
const WINDOW_LABEL={'24h':'近 24 小时','7d':'近 7 天',all:'全部'};
const KIND_LABEL={user:'用户发起',scheduled:'定时',web_attachment:'用户发起（附件）',review:'后台审阅'};
const KIND_ROLE={user:'role-main',scheduled:'role-router',web_attachment:'role-main',review:'role-branch'};
const OUTCOME={approved:['已批准','status-running'],suppressed:['已静默',''],failed:['失败','status-failed'],cancelled:['已取消','']};
const CHECKPOINT={prepared:'已准备摘要（下一轮可能生效）',CHECKPOINT_BELOW_THRESHOLD:'低于阈值，已跳过',CHECKPOINT_FAILURE_COOLDOWN:'上次失败，冷却中',CHECKPOINT_NOT_ENOUGH_HISTORY:'历史不足，已跳过',
  CHECKPOINT_NO_MESSAGES:'没有可摘要的内容',CHECKPOINT_SOURCE_CHANGED:'来源已变化，已跳过',CHECKPOINT_MODEL_UNAVAILABLE:'模型不可用',CHECKPOINT_CLOSED:'已关闭',unknown:'状态未知'};
const SECTION={preamble:'Main 前言',tools:'工具声明',rules:'规则',docs:'文档',cwd:'工作目录',bernard_memory:'记忆',bernard_main:'Main 规则',bernard_instance:'实例信息',bernard_runtime:'运行配置',bernard_notifications:'通知',bernard_public_reply:'公开回复'};
const sectionLabel=name=>SECTION[name]||name;
const causeLabel=cause=>cause==='compaction'?'压缩刚触发':cause==='tools'?'工具定义变化':cause==='model'?'模型或推理等级变化':cause==='gap'?LONG_GAP:cause==='restart'?'重启后首轮':
  cause==='unknown'?'未命中且无变化（原因未知）':cause==='nodata'?'无可比数据':cause?.startsWith('section:')?'首个变化段：'+sectionLabel(cause.slice(8)):'';
const CAUSE_ORDER=['compaction','section:*','tools','model','gap','restart','unknown','nodata'];
const PHASES=[['queue_wait_ms','排队等待','mh-c1'],['prepare_ms','准备上下文','mh-c2'],['first_ttft_ms','模型首字等待','mh-c3'],['model_calls_total_ms','模型生成（各次调用合计）','mh-c4'],['tool_exec_total_ms','工具执行','mh-c5'],['settle_ms','审阅与结算','mh-c6']];
const COMPOSITION=[['system','系统提示','mh-c1'],['summary','压缩摘要','mh-c2'],['dialog','对话正文','mh-c3'],['tool','工具与审阅回执','mh-c5'],['other','其他','mh-c7']];
const num=v=>typeof v==='number'&&Number.isFinite(v);
const pct=(v,d=0)=>num(v)?(v*100).toFixed(d)+'%':'—';
const ms=v=>!num(v)?'—':v<1000?Math.round(v)+' ms':(v/1000).toFixed(1)+' s';
const count=v=>num(v)?String(Math.round(v)).replace(/\B(?=(\d{3})+$)/g,','):'—';
const gap=v=>!num(v)?'—':v<3600e3?Math.round(v/60e3)+' 分钟':(v/3600e3).toFixed(1)+' 小时';
const stamp=v=>{if(!num(v))return '时间未记录';const d=new Date(v);return Number.isFinite(d.getTime())?new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(d):'时间未记录';};
function make(tag,className,text){const el=document.createElement(tag);if(className)el.className=className;if(text!==undefined)el.textContent=text;return el;}
const add=(parent,...children)=>{for(const child of children)if(child!==null&&child!==undefined&&child!==false)parent.append(child);return parent;};
const label=(className,text)=>make('span',className,text);
const few=n=>n<10?make('span','mh-few','样本较少'):null;
const cov=(n,total)=>make('span','mh-cov','覆盖 '+n+'/'+total);
const hitText=turn=>num(turn.hit_rate_first)?pct(turn.hit_rate_first):turn.hit_rate_reason==='no_usage'?'未上报':'口径未核实';
const isHit=value=>num(value);

export function createMainHealthView({api,isActive,announce=()=>{}}){
  const $=id=>document.getElementById(id);
  const state={live:false,window:'24h',kinds:{user:1,scheduled:1,review:1},miss:0,compacted:0,cause:null,turns:[],cursor:null,total:0,selected:'summary',summary:null,
    listController:null,mainController:null,generation:0,mainGeneration:0,refreshes:0,unavailable:false};
  const visible=()=>state.live&&isActive();
  const abort=key=>{state[key]?.abort();state[key]=null;};
  const notice=(id,text)=>{const el=$(id);if(!el)return;el.textContent=String(text||'').slice(0,600);el.hidden=!text;};
  const unavailable=error=>error?.status===503||/UNAVAILABLE|SCHEMA/.test(String(error?.code||''));

  function bar(items,className='mh-bar'){const box=make('div',className);box.setAttribute('aria-hidden','true');for(const [value,cls] of items){const i=make('i',cls);i.style.width=Math.max(0,Math.min(100,value)).toFixed(2)+'%';box.append(i);}return box;}
  function meter(percent){const m=make('div','mh-meter'+(percent>=0.95?' err':percent>=0.8?' warn':''));m.setAttribute('aria-hidden','true');const i=make('i');i.style.width=Math.min(100,(percent||0)*100)+'%';add(m,i,make('span','tick'));return m;}
  function box(title,...children){const el=make('section','mh-box');if(title)el.append(make('h3','',title));return add(el,...children);}
  function line(...parts){const div=make('div');for(const part of parts){if(part===null||part===undefined||part===false)continue;div.append(part instanceof Node?part:document.createTextNode(String(part)));}return div;}

  // ---- list -----------------------------------------------------------------
  function row(turn){
    const li=make('li'),button=make('button','mh-card'+(state.selected===turn.turn_id?' is-selected':''));button.type='button';button.dataset.id=turn.turn_id;
    if(state.selected===turn.turn_id)button.setAttribute('aria-current','true');
    const [outcome,outcomeClass]=OUTCOME[turn.outcome]||['未结算',''];
    const top=make('span','mh-top');add(top,make('b','',stamp(turn.created_ms)),label('badge '+(KIND_ROLE[turn.kind]||''),KIND_LABEL[turn.kind]||turn.kind),label('status-badge '+outcomeClass,outcome));
    const user=turn.kind==='user'||turn.kind==='web_attachment';
    const grid=make('span','mh-grid');
    const kv=(name,value,extra)=>{const el=make('span','mh-kv');add(el,make('span','l',name),make('b','',value),extra);return el;};
    const hit=kv('缓存命中',isHit(turn.hit_rate_first)?pct(turn.hit_rate_first):'—');if(!isHit(turn.hit_rate_first))hit.append(label('sr-only',hitText(turn)));
    const ctx=make('span','mh-mini'+(turn.context_percent>=0.95?' err':turn.context_percent>=0.8?' warn':''));ctx.setAttribute('aria-hidden','true');const fill=make('i');fill.style.width=Math.min(100,(turn.context_percent||0)*100)+'%';ctx.append(fill);
    add(grid,hit,kv('上下文',pct(turn.context_percent),num(turn.context_percent)?ctx:null),kv('首答总耗时',user?ms(turn.total_ms):'不适用'),kv('工具',num(turn.tool_count)?turn.tool_count+' 次':'—'));
    const tags=[];
    if(turn.compaction_since_last_turn===1)tags.push('压缩后');else if(turn.compaction_since_last_turn===2)tags.push('压缩状态未知');
    if(turn.first_after_restart===1)tags.push('重启后首轮');
    if(!turn.sections)tags.push('段未记录');
    for(const name of turn.changed_sections||[])tags.push(sectionLabel(name)+'变');
    if(turn.steer_merged)tags.push('含追加输入');
    const badges=make('span','mh-badges');for(const tag of tags.slice(0,2))badges.append(label('badge',tag));if(tags.length>2)badges.append(label('badge','+'+(tags.length-2)));
    add(button,top,grid,tags.length?badges:null);li.append(button);return li;
  }
  function renderList(){
    const list=$('mh-list');
    const summary=make('li'),sb=make('button','mh-card'+(state.selected==='summary'?' is-selected':''));sb.type='button';sb.dataset.id='summary';if(state.selected==='summary')sb.setAttribute('aria-current','true');
    add(sb,add(make('span','mh-top'),make('b','','汇总'),label('badge',WINDOW_LABEL[state.window])),make('span','muted','默认视图：指标汇总与失效归因'));summary.append(sb);
    list.replaceChildren(summary,...(state.turns.length?state.turns.map(row):state.unavailable?[]:[add(make('li'),make('p','inline-notice','当前筛选下没有轮次。'))]));
    $('mh-more').hidden=!state.cursor;$('mh-count').textContent=state.turns.length?'已显示 '+state.turns.length+' / 共 '+state.total+' 轮':'';
    const chip=$('mh-cause-chip');chip.hidden=!state.cause;chip.replaceChildren();
    if(state.cause){const c=make('span','mh-chip','失效原因：'+causeLabel(state.cause)),x=make('button','','×');x.type='button';x.dataset.clearCause='1';x.setAttribute('aria-label','清除失效原因过滤');c.append(x);chip.append(c);}
  }
  async function loadList({append=false}={}){
    if(!visible())return;abort('listController');const controller=state.listController=new AbortController(),generation=++state.generation;
    $('mh-list').setAttribute('aria-busy','true');notice('mh-list-error','');
    const kinds=Object.entries(state.kinds).filter(([,on])=>on).map(([k])=>k);
    if(!kinds.length){state.turns=[];state.cursor=null;state.total=0;state.unavailable=false;renderList();$('mh-list').setAttribute('aria-busy','false');state.listController=null;return;}
    const params=new URLSearchParams({limit:String(PAGE),window:state.window});
    if(kinds.length===1)params.set('kind',kinds[0]);
    if(state.miss)params.set('miss','1');if(state.compacted)params.set('compacted','1');if(state.cause)params.set('cause',state.cause);
    if(append&&state.cursor)params.set('cursor',state.cursor);
    try{
      const data=await api('/api/main-health/turns?'+params,controller.signal);
      if(!visible()||generation!==state.generation)return;
      let turns=Array.isArray(data.turns)?data.turns:[];
      if(kinds.length>1&&kinds.length<3)turns=turns.filter(t=>kinds.includes(t.kind==='web_attachment'?'user':t.kind));
      state.unavailable=false;
      state.turns=append?state.turns.concat(turns):turns;state.cursor=typeof data.next_cursor==='string'?data.next_cursor:null;state.total=Number.isSafeInteger(data.total)?data.total:state.turns.length;
      renderList();
    }catch(error){
      if(error.name==='AbortError'||!visible()||generation!==state.generation)return;
      state.turns=[];state.cursor=null;state.unavailable=unavailable(error);renderList();
      if(state.unavailable)notice('mh-list-error','暂无体检数据。');else notice('mh-list-error',error.message||'无法读取体检数据。');
    }finally{if(generation===state.generation){state.listController=null;$('mh-list').setAttribute('aria-busy','false');}}
  }

  // ---- summary --------------------------------------------------------------
  function emptyState(){
    const el=make('div','mh-main');
    add(el,make('h2','','汇总'),make('p','inline-notice','暂无体检数据。'),make('p','muted','体检默认关闭。需要在运行实例的 config/.env 中设置 BERNARD_MAIN_TELEMETRY=1 并重启后才开始记录；记录开始前，本页没有可展示的内容。'));
    el.querySelector('h2').id='mh-heading';el.querySelector('h2').tabIndex=-1;return el;
  }
  function renderSummary(data){
    const el=make('div','mh-main'),h=make('h2','','汇总');h.tabIndex=-1;h.id='mh-heading';
    add(el,h,make('p','inline-notice',`统计范围：${WINDOW_LABEL[state.window]} · 共 ${data.total} 轮（用户发起 ${data.user} 轮）。定时与后台审阅没有用户在等，首答延迟不适用，不进入下列统计。`));
    if(data.holes)el.append(make('p','mh-hole','此时间窗内有 '+data.holes+' 轮未记录（埋点写入失败），未计入下列统计。'));
    if(!data.user){el.append(make('p','inline-notice','此时间窗内还没有用户发起的轮次。'));return el;}
    const cards=make('div','mh-cards');
    const hit=data.hit;
    cards.append(box('跨轮缓存命中',
      line(make('span','mh-big',hit.n?pct(hit.median):'无数据'),' ',make('span','muted','每轮首次调用命中率，中位数')),line(cov(hit.n,data.user),few(hit.n)),
      line('按 token 加权整体命中率 ',make('b','',hit.weighted!==null?pct(hit.weighted):'无数据'),' ',make('span','muted','（含工具循环，偏高）')),
      make('div','muted',`未参与统计：未上报 ${hit.no_usage} 轮 · 口径未核实 ${hit.unverified_api} 轮`)));
    const c=data.context;
    const pair=make('div','mh-pair');add(pair,add(make('div'),make('span','muted','中位'),make('b','mh-big',c.n?pct(c.median):'无数据')),add(make('div'),make('span','muted','最大'),make('b','mh-big',c.n?pct(c.max):'无数据')));
    cards.append(box('上下文占用',pair,c.n?meter(c.median):null,make('div','',`刻度线为 80%；≥80% 为警告，≥95% 为危险。≥80% 的轮次 ${c.over80} 轮。`),line(cov(c.n,data.user),few(c.n),` · 触发压缩 `,make('b','',String(c.compacted)),' 轮',c.compaction_unknown?` · 压缩状态未知 ${c.compaction_unknown} 轮`:'')));
    const w=data.wait,wp=make('div','mh-pair');
    const pairItem=(name,stat)=>add(make('div'),make('span','muted',name),make('b','',`${ms(stat.median)} / ${stat.p90===null?'样本不足':ms(stat.p90)}`));
    add(wp,pairItem('首字等待 中位 / P90',w.to_first_token),pairItem('审阅批准提交 中位 / P90',w.to_approval),add(make('div'),make('span','muted','含追加输入'),make('b','',w.steer_merged+' 轮（等待偏大）')));
    cards.append(box('用户等待时间',wp,line(cov(w.to_approval.n,data.user),few(w.to_approval.n))));
    const causes=make('div');causes.setAttribute('role','list');
    const items=Object.entries(data.causes.items),order=key=>{const i=CAUSE_ORDER.findIndex(o=>o===key||o.endsWith('*')&&key.startsWith(o.slice(0,-1)));return i<0?99:i;};
    const max=Math.max(1,...items.map(([,n])=>n));
    for(const [key,n] of items.sort((a,b)=>order(a[0])-order(b[0])||b[1]-a[1])){
      const b=make('button','mh-cause'+(state.cause===key?' is-selected':''));b.type='button';b.setAttribute('role','listitem');b.dataset.cause=key;
      const cb=make('span','cb');cb.setAttribute('aria-hidden','true');const i=make('i');i.style.width=(n/max*100).toFixed(0)+'%';cb.append(i);add(b,make('span','',causeLabel(key)),cb,make('span','n',String(n)));causes.append(b);
    }
    if(!items.length)causes.append(make('p','muted','没有未命中的轮次。'));
    cards.append(box('缓存失效原因',make('div','mh-cov',`未命中 ${data.causes.miss} 轮 / 可判断 ${data.causes.judged} 轮。点击某一行，左侧列表只显示对应轮次。`),few(data.causes.miss),causes));
    el.append(cards);
    // phases
    const mean=data.phases.mean,total=data.phases.total_mean,parts=PHASES.map(([k])=>Math.max(0,mean[k]||0)),sum=parts.reduce((a,b)=>a+b,0);
    const unatt=num(total)?total-PHASES.reduce((a,[k])=>a+(mean[k]||0),0):null;
    const table=make('table','mh-tbl'),thead=make('thead'),hr=make('tr');for(const t of ['阶段','平均','占总耗时'])hr.append(make('th',t==='阶段'?'':'num',t));thead.append(hr);table.append(thead);
    const body=make('tbody');
    const tr=(l,cls,v,share,bold)=>{const r=make('tr'),a=make('td'),b=make('td','num',ms(v)),c=make('td','num',share);if(cls)a.append(make('span','mh-sw '+cls));a.append(document.createTextNode(l));if(bold)for(const x of [a,b,c])x.style.fontWeight='700';return add(r,a,b,c);};
    PHASES.forEach(([k,l,cls])=>body.append(tr(l,cls,mean[k],num(total)&&total>0?pct((mean[k]||0)/total,1):'—')));
    body.append(tr(unatt!==null&&unatt<0?'未归因（为负：阶段可能重叠）':'未归因','mh-c7',unatt,num(total)&&total>0&&unatt!==null?pct(unatt/total,1):'—'));
    body.append(tr('合计（入队 → 批准提交）','',total,'100%',true));table.append(body);
    const wrap=make('div','mh-wrap');wrap.append(table);
    el.append(box('首答分拆（用户发起轮次的平均构成）',bar(PHASES.map(([,,cls],i)=>[sum?parts[i]/sum*100:0,cls])),wrap,make('div','mh-cov','各阶段之和与总耗时不一致的部分显示为「未归因」；负数表示阶段可能重叠。覆盖 '+data.phases.samples+'/'+data.user),few(data.phases.samples)));
    const cards2=make('div','mh-cards');
    const comp=data.composition,ul=make('ul');
    if(comp)for(const [k,l,cls] of COMPOSITION){const li=make('li');add(li,make('span','mh-sw '+cls),document.createTextNode(`${l} ${pct(comp[k],1)}`));ul.append(li);}
    cards2.append(box('上下文构成（平均占比，估算）',comp?bar(COMPOSITION.map(([k,,cls])=>[comp[k]*100,cls])):make('p','mh-na','无数据'),comp?ul:null));
    const ol=make('ol');if(!data.top_tools.length)ol.append(make('li','','无数据'));
    for(const t of data.top_tools){const li=make('li');add(li,make('span','mh-mono',t.name),document.createTextNode(` ${count(t.tokens)} tokens · ${t.calls} 次`));ol.append(li);}
    cards2.append(box('Top 工具（按结果估算体积）',ol,make('div','mh-cov','估算 token 与调用次数；只记录工具名，不记录参数与结果。')));
    el.append(cards2);
    const strip=make('div','mh-strip');strip.setAttribute('aria-hidden','true');
    for(const item of data.strip){const b=make('button','mh-sbar'+(item.hit===null?' na':item.miss?' low':''));b.type='button';b.tabIndex=-1;b.dataset.jump=item.id;if(item.hit!==null)b.style.height=Math.max(4,item.hit*100)+'%';strip.append(b);}
    el.append(box(`最近每轮命中率（最近 ${data.strip.length} 个用户发起轮次）`,strip,make('div','mh-legend','左旧右新；矮红柱 = 未命中（<50%），斜纹 = 无数据（未上报或口径未核实）。鼠标可点击竖条跳转到该轮；键盘请用左侧列表。')));
    return el;
  }

  // ---- detail ---------------------------------------------------------------
  const na=text=>make('span','mh-na',text);
  const usage=v=>num(v)?count(v):na('未上报');
  function renderDetail(data){
    const turn=data.turn,calls=data.calls,el=make('div','mh-main'),user=turn.kind==='user'||turn.kind==='web_attachment';
    const head=make('div','mh-head'),back=make('button','secondary-button','← 返回汇总');back.type='button';back.dataset.back='1';
    const h=make('h2','','轮次详情 ');h.tabIndex=-1;h.id='mh-heading';h.append(make('span','mh-mono',turn.turn_id.slice(0,8)+'…'));add(head,back,h);el.append(head);
    const [outcome,outcomeClass]=OUTCOME[turn.outcome]||['未结算',''];
    const dl=make('dl','mh-dl');
    const item=(k,...v)=>{const d=make('div');d.append(make('dt','',k));const dd=make('dd');for(const part of v)dd.append(part instanceof Node?part:document.createTextNode(String(part)));d.append(dd);dl.append(d);};
    item('入队时间',stamp(turn.created_ms));item('类型 / 状态',label('badge '+(KIND_ROLE[turn.kind]||''),KIND_LABEL[turn.kind]||turn.kind),' ',label('status-badge '+outcomeClass,outcome));
    item('模型',make('span','mh-mono',turn.model_id||'—'));item('provider / api',make('span','mh-mono',(turn.provider||'—')+' / '+(turn.api||'—')));
    item('推理等级',turn.thinking_level||'—');item('距上一轮',gap(turn.gap_since_prev_ms)+(num(turn.gap_since_prev_ms)&&turn.gap_since_prev_ms>30*60e3?'（较长）':''));
    item('工具次数',num(turn.tool_count)?turn.tool_count+' 次':'—');item('完整 id',make('span','mh-mono',turn.turn_id));
    const basic=box('基本信息',dl);
    if(turn.first_after_restart===1)basic.append(make('p','inline-notice mh-notice-warn','重启后首轮：无可比较轮次，段哈希与模型变化无法对比。'));
    if(turn.gap_before>0)basic.append(make('p','mh-hole',`本轮之前有 ${turn.gap_before} 轮未记录（埋点写入失败），本轮无法与上一轮对比。`));
    if(!(turn.quality&2))basic.append(make('p','inline-notice mh-notice-warn','未记录：本轮没有收到子进程遥测行，段哈希与上下文构成缺失。'));
    el.append(basic);
    // cache
    const pair=make('div','mh-pair');
    const rate=(v)=>isHit(v)?pct(v,1):turn.hit_rate_reason==='no_usage'?'未上报':'口径未核实';
    add(pair,add(make('div'),make('span','muted','首次调用命中率'),make('b','mh-big',rate(turn.hit_rate_first))),add(make('div'),make('span','muted','整轮命中率（含工具循环，偏高）'),make('b','mh-big',rate(turn.hit_rate_sum))));
    const cache=box('缓存',pair);
    if(turn.hit_rate_reason==='unverified_api')cache.append(make('p','inline-notice mh-notice-warn',(turn.api||'该 api')+' 的 usage 口径尚未核实，不计算命中率，下表展示原始数值。'));
    const table=make('table','mh-tbl'),hr=make('tr');for(const t of ['序号','input','output','cacheRead','cacheWrite','命中率','耗时','停止原因'])hr.append(make('th',/^(序号|停止原因)$/.test(t)?'':'num',t));table.append(add(make('thead'),hr));
    const body=make('tbody');
    for(const c of calls){
      const r=make('tr');const cell=(content,cls)=>{const td=make('td',cls||'');if(content instanceof Node)td.append(content);else td.textContent=content;r.append(td);};
      const callHit=num(c.cache_read)&&['anthropic-messages','openai-responses'].includes(c.api)?pct(c.cache_read/Math.max(1,(c.input||0)+c.cache_read+(c.cache_write||0)),1):num(c.cache_read)?na('口径未核实'):na('未上报');
      cell(String(c.seq));cell(usage(c.input),'num');cell(usage(c.output),'num');cell(usage(c.cache_read),'num');cell(usage(c.cache_write),'num');cell(callHit,'num');cell(ms(c.duration_ms),'num');cell(c.stop_reason||'—','mh-mono');body.append(r);
    }
    if(!calls.length){const r=make('tr'),td=make('td','',  '本轮没有模型调用记录。');td.colSpan=8;body.append(r);r.append(td);}
    table.append(body);const wrap=make('div','mh-wrap');wrap.append(table);cache.append(wrap);el.append(cache);
    // sections
    const secBox=box('system prompt 各段短哈希（按渲染顺序）');
    if(turn.sections){
      const t=make('table','mh-tbl'),r0=make('tr');for(const x of ['#','段','短哈希','相对上一轮'])r0.append(make('th','',x));t.append(add(make('thead'),r0));
      const b=make('tbody'),firstAt=turn.first_changed_section?turn.sections.findIndex(s=>s[0]===turn.first_changed_section):-1;
      turn.sections.forEach(([name,hash],i)=>{
        const r=make('tr',i===firstAt?'first':''),changed=turn.changed_sections?turn.changed_sections.includes(name):null;
        const state_=changed===null?na('无可比较轮次'):i===firstAt?make('b','','已变 · 首个变化'):document.createTextNode(changed?'已变':(firstAt>=0&&i>firstAt?'未变（但因前缀缓存连带失效）':'未变'));
        const cells=[String(i+1),null,null,null];
        const td=(content)=>{const c=make('td');if(content instanceof Node)c.append(content);else c.textContent=content;r.append(c);};
        td(cells[0]);const name_=make('span');name_.append(document.createTextNode(sectionLabel(name)+' '),make('span','mh-mono muted',name));td(name_);
        const hashEl=make('span','mh-mono',hash);hashEl.title='相同内容得到相同哈希，仅用于判断是否变化';td(hashEl);td(state_);b.append(r);
      });
      t.append(b);const w=make('div','mh-wrap');w.append(t);
      secBox.append(w,make('p','mh-cov','哈希相同表示内容相同，仅用于判断是否变化，无法还原内容。缓存按前缀匹配：'+(firstAt>=0?'「首个变化」之后的各段即使未变也会连带失效。':'本轮没有变化段。')));
    }else secBox.append(make('p','inline-notice mh-notice-warn','未记录：本轮没有收到子进程遥测行，段哈希缺失。'));
    el.append(secBox);
    // attribution
    let conclusion;
    if(!isHit(turn.hit_rate_first))conclusion=make('p','inline-notice mh-notice-warn','无法归因：'+(turn.hit_rate_reason==='no_usage'?'未上报（服务商没有返回 usage）':'口径未核实（'+(turn.api||'—')+'）')+'。');
    else if(!turn.miss)conclusion=make('p','inline-notice','首次调用命中 '+pct(turn.hit_rate_first,1)+'，无需归因。');
    else{
      conclusion=make('p','inline-notice mh-notice-err');conclusion.append(document.createTextNode('首次调用未命中（'+pct(turn.hit_rate_first,1)+'）。'),make('b','','可能原因：'+causeLabel(turn.cause)),document.createTextNode('。'));
      if(turn.confounders.length)conclusion.append(document.createTextNode('同时存在的其他因素：'+turn.confounders.map(causeLabel).join('；')+'。'));
      conclusion.append(document.createTextNode('归因由规则推断，不是确定结论。'));
    }
    el.append(box('本轮归因结论',conclusion));
    // context
    const cpair=make('div','mh-pair');add(cpair,add(make('div'),make('span','muted','占用'),make('b','mh-big',pct(turn.context_percent,1))),add(make('div'),make('span','muted','估算 / 窗口'),make('b','',`${count(turn.est_context_tokens)} / ${count(turn.context_window)} tokens`)));
    const ctx=box('上下文（进入模型前估算）',cpair);
    if(num(turn.context_percent)){ctx.append(meter(turn.context_percent));if(turn.context_percent>=0.8)ctx.append(make('p','inline-notice '+(turn.context_percent>=0.95?'mh-notice-err':'mh-notice-warn'),`占用已达 ${pct(turn.context_percent,1)}，超过 ${turn.context_percent>=0.95?'95%':'80%'} 阈值。`));}
    else ctx.append(make('p','mh-na','状态未知：无法取得上下文占用。'));
    if(turn.composition){const sum=Object.values(turn.composition).reduce((a,b)=>a+b,0)||1,ul=make('ul');
      ctx.append(bar(COMPOSITION.map(([k,,cls])=>[turn.composition[k]/sum*100,cls])));
      for(const [k,l,cls] of COMPOSITION){const li=make('li');add(li,make('span','mh-sw '+cls),document.createTextNode(`${l} ${count(turn.composition[k])} tokens（${pct(turn.composition[k]/sum,1)}）`));ul.append(li);}
      ctx.append(ul);}
    ctx.append(make('h4','','Top 工具（按结果估算体积）'));
    const ol=make('ol');if(!turn.top_tools?.length)ol.append(make('li','',turn.top_tools?'本轮没有工具调用':'无数据'));
    for(const t of turn.top_tools||[]){const li=make('li');add(li,make('span','mh-mono',t.n),document.createTextNode(` ${count(t.t)} tokens · ${t.c} 次`));ol.append(li);}
    ctx.append(ol);el.append(ctx);
    // phases
    const span=Math.max(turn.total_ms||0,PHASES.reduce((a,[k])=>a+(turn[k]||0),0))||1;
    const phase=box(user?'首答分拆':'处理耗时分拆');
    if(!user)phase.append(make('p','inline-notice','本轮是'+(KIND_LABEL[turn.kind]||turn.kind)+'，没有用户在等，首答延迟不适用，仅展示处理耗时。'));
    if(turn.steer_merged)phase.append(make('p','inline-notice mh-notice-warn','含追加输入：被并入的输入入队早于模型真正处理它的时刻，排队等待偏大；追加输入不再产生独立的指标行。'));
    phase.append(bar(PHASES.map(([k,,cls])=>[(turn[k]||0)/span*100,cls])));
    if(user){const first=(turn.queue_wait_ms||0)+(turn.prepare_ms||0)+(turn.first_ttft_ms||0);phase.append(make('div','mh-legend',`▎首字等待 ${ms(first)}　▎审阅批准提交 ${ms(turn.total_ms)}　首次调用 TTFT ${ms(turn.first_ttft_ms)}`));}
    const pt=make('table','mh-tbl'),pr=make('tr');for(const t of ['阶段','耗时'])pr.append(make('th',t==='耗时'?'num':'',t));pt.append(add(make('thead'),pr));
    const pb=make('tbody');
    for(const [k,l,cls] of PHASES){const r=make('tr'),a=make('td');a.append(make('span','mh-sw '+cls),document.createTextNode(l+(k==='tool_exec_total_ms'&&num(turn.tool_count)?`（${turn.tool_count} 次）`:'')+(k==='model_calls_total_ms'&&num(turn.model_call_count)?`（${turn.model_call_count} 次调用）`:'')));add(r,a,make('td','num',ms(turn[k])));pb.append(r);}
    const parts=PHASES.reduce((a,[k])=>a+(turn[k]||0),0),un=num(turn.total_ms)?turn.total_ms-parts:null;
    const ur=make('tr'),ua=make('td');ua.append(make('span','mh-sw mh-c7'),document.createTextNode(un!==null&&un<0?'未归因（可能重叠）':'未归因'));add(ur,ua,make('td','num',ms(un)));pb.append(ur);
    const tr=make('tr'),ta=make('td'),tb=make('b','','合计（入队 → 批准提交）');ta.append(tb);add(tr,ta,make('td','num',ms(turn.total_ms)));pb.append(tr);pt.append(pb);
    const pw=make('div','mh-wrap');pw.append(pt);phase.append(pw);el.append(phase);
    // compaction
    const cdl=make('dl','mh-dl'),citem=(k,...v)=>{const d=make('div');d.append(make('dt','',k));const dd=make('dd');for(const part of v)dd.append(part instanceof Node?part:document.createTextNode(String(part)));d.append(dd);cdl.append(d);};
    citem('本轮前是否刚压缩',turn.compaction_since_last_turn===1?'是':turn.compaction_since_last_turn===2?na('状态未知'):turn.compaction_since_last_turn===0?'否':na('未记录'));
    citem('本轮结算后的检查（作用于下一轮）',CHECKPOINT[turn.checkpoint_after_prev]||'未记录');
    citem('估算占用 / 上下文窗口',`${count(turn.est_context_tokens)} / ${count(turn.context_window)} tokens`);
    el.append(box('main-context 压缩决策',cdl,make('p','mh-cov','摘要在本轮回复结算后异步准备，决策只影响下一轮，不影响本轮。')));
    return el;
  }

  async function loadMain({focus=false}={}){
    if(!visible())return;abort('mainController');const controller=state.mainController=new AbortController(),generation=++state.mainGeneration,selected=state.selected;
    try{
      let node;
      if(selected==='summary'){
        const data=await api('/api/main-health/summary?window='+encodeURIComponent(state.window),controller.signal);if(!visible()||generation!==state.mainGeneration)return;state.summary=data;node=renderSummary(data);
      }else{
        const data=await api('/api/main-health/turns/'+encodeURIComponent(selected),controller.signal);if(!visible()||generation!==state.mainGeneration)return;node=renderDetail(data);
      }
      $('mh-main').replaceChildren(...node.childNodes);
      if(focus)$('mh-heading')?.focus({preventScroll:false});
    }catch(error){
      if(error.name==='AbortError'||!visible()||generation!==state.mainGeneration)return;
      if(unavailable(error)){$('mh-main').replaceChildren(...emptyState().childNodes);return;}
      const e=make('p','inline-notice error-notice',error.message||'无法读取体检数据。');e.setAttribute('role','alert');$('mh-main').replaceChildren(e);
    }
  }
  function select(id,{focus=true}={}){state.selected=id;renderList();loadMain({focus});announce(id==='summary'?'已显示汇总':'已显示轮次详情');}
  function refresh({announceText=true}={}){state.refreshes++;loadList();loadMain();if(announceText){$('mh-refreshed').textContent='已刷新（第 '+state.refreshes+' 次）';announce('已刷新，选中状态已保留');}}
  function syncFilters(){for(const input of document.querySelectorAll('#mh-filters [data-kind]'))input.checked=!!state.kinds[input.dataset.kind];$('mh-only-miss').checked=!!state.miss;$('mh-only-compact').checked=!!state.compacted;}

  let wired=false;
  function wire(){
    if(wired)return;wired=true;
    $('mh-window').addEventListener('click',event=>{const b=event.target.closest('button[data-window]');if(!b)return;state.window=b.dataset.window;
      for(const x of $('mh-window').querySelectorAll('button'))x.setAttribute('aria-pressed',String(x===b));
      state.cursor=null;if(state.selected!=='summary')state.selected='summary';renderList();loadList();loadMain();announce('时间窗 '+WINDOW_LABEL[state.window]);});
    $('mh-filters').addEventListener('change',event=>{const c=event.target;
      if(c.dataset.kind)state.kinds[c.dataset.kind]=c.checked?1:0;else if(c.id==='mh-only-miss')state.miss=c.checked?1:0;else if(c.id==='mh-only-compact')state.compacted=c.checked?1:0;
      state.cursor=null;loadList();announce('已更新筛选');});
    $('mh-refresh').addEventListener('click',()=>refresh());
    $('mh-more').addEventListener('click',()=>loadList({append:true}));
    $('mh-cause-chip').addEventListener('click',event=>{if(event.target.closest('[data-clear-cause]')){state.cause=null;loadList();loadMain();announce('已清除失效原因过滤');}});
    $('mh-list').addEventListener('click',event=>{const b=event.target.closest('button[data-id]');if(b)select(b.dataset.id);});
    $('mh-main').addEventListener('click',event=>{
      const target=event.target.closest('button');if(!target)return;
      if(target.dataset.back){select('summary');return;}
      if(target.dataset.cause){state.cause=state.cause===target.dataset.cause?null:target.dataset.cause;state.kinds={user:1,scheduled:0,review:0};syncFilters();state.cursor=null;loadList();loadMain();
        announce(state.cause?'已按失效原因「'+causeLabel(state.cause)+'」过滤':'已清除失效原因过滤');return;}
      if(target.dataset.jump){state.cause=null;state.miss=0;state.compacted=0;state.kinds={user:1,scheduled:1,review:1};syncFilters();select(target.dataset.jump);loadList();}
    });
  }
  function activate(){state.live=true;wire();syncFilters();renderList();loadList();loadMain();}
  function deactivate(){state.live=false;abort('listController');abort('mainController');state.generation++;state.mainGeneration++;}
  function reset(){deactivate();Object.assign(state,{turns:[],cursor:null,total:0,selected:'summary',summary:null,cause:null,miss:0,compacted:0,kinds:{user:1,scheduled:1,review:1},window:'24h'});
    if(wired){$('mh-list').replaceChildren();$('mh-main').replaceChildren();for(const x of $('mh-window').querySelectorAll('button'))x.setAttribute('aria-pressed',String(x.dataset.window==='24h'));syncFilters();}}
  return {activate,deactivate,reset,refresh};
}
