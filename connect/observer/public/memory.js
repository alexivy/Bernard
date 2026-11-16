const $ = id => document.getElementById(id);
const kinds = {knowledge:'Knowledge · 知识',notebook:'Notebook · 笔记'};
const clip = (value, limit=600) => String(value??'').slice(0,limit);
const node = (tag,className,text) => {const result=document.createElement(tag);if(className)result.className=className;if(text!==undefined)result.textContent=text;return result;};
const pager = () => ({cursor:null,next:null,previous:[],page:1});
function move(page,direction){
  if(direction==='next'&&page.next){page.previous.push(page.cursor);if(page.previous.length>500)page.previous.shift();page.cursor=page.next;page.page++;}
  else if(direction==='prev'&&page.previous.length){page.cursor=page.previous.pop();page.page--;}
  page.next=null;
}
function message(id,text){$(id).textContent=clip(text,1000);$(id).hidden=!text;}
function date(value){const result=new Date(value);return value&&Number.isFinite(result.getTime())?new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(result):'时间未知';}

export function createMemoryView({api,isActive,announce=()=>{}}){
  const state={active:false,generation:0,listController:null,topicController:null,bodyController:null,documents:[],selected:null,filters:{query:'',kind:'',topics:''},list:pager(),topics:pager(),body:pager(),topicQuery:'',chunks:[],bodyCursors:[null],bodyIndex:0};
  const visible=()=>state.active&&isActive();
  function abort(key){state[key]?.abort();state[key]=null;}
  function controls(prefix,page,busy=false,label='页'){$(prefix+'-prev').disabled=busy||!page.previous.length;$(prefix+'-next').disabled=busy||!page.next;$(prefix+'-page').textContent=`第 ${page.page} ${label}`;}
  function clearDocument(){abort('bodyController');state.selected=null;state.body=pager();state.chunks=[];state.bodyCursors=[null];state.bodyIndex=0;$('memory-body').replaceChildren();message('memory-body-scroll-status','');$('memory-body-more').hidden=true;$('memory-document-topics').replaceChildren();for(const id of ['title','introduction','id','updated','kind','version'])$('memory-document-'+id).textContent='';$('memory-body-caption').textContent='按段读取';$('memory-document').hidden=true;$('memory-no-selection').hidden=false;$('memory-document').setAttribute('aria-busy','false');message('memory-document-error','');controls('memory-body',state.body,false,'段');}
  function invalidate(){state.generation++;abort('listController');abort('topicController');clearDocument();state.documents=[];$('memory-list').replaceChildren();$('topic-list').replaceChildren();$('memory-list').setAttribute('aria-busy','false');$('topic-list').setAttribute('aria-busy','false');}
  function selectedHeading(document){
    $('memory-document-title').textContent=clip(document.title,200)||'未命名文档';$('memory-document-kind').textContent=kinds[document.kind]||'记忆文档';
    $('memory-document-version').textContent='v'+clip(document.revision,12);$('memory-document-id').textContent=clip(document.id,80);$('memory-document-updated').textContent='更新于 '+date(document.updated);
    $('memory-document-introduction').textContent=clip(document.introduction,600);
    const topics=Array.isArray(document.topics)?document.topics:[],container=$('memory-document-topics');container.replaceChildren();
    for(const topic of topics.slice(0,20))container.append(node('span','memory-topic-tag',clip(topic,160)));
    const total=Number.isSafeInteger(document.topics_total)&&document.topics_total>=topics.length?document.topics_total:document.topics_truncated?null:topics.length;
    if(total!==null&&total>20)container.append(node('span','memory-topic-extra',`另有 ${total-20} 个 Topic`));
    else if(document.topics_truncated)container.append(node('span','memory-topic-extra','更多 Topic 已省略'));
  }
  function renderList(){
    const list=$('memory-list');list.replaceChildren();
    for(const document of state.documents){
      const button=node('button','task-card memory-card'+(state.selected?.id===document.id?' is-selected':''));button.type='button';button.dataset.memoryId=clip(document.id,80);button.setAttribute('aria-pressed',String(state.selected?.id===document.id));
      const top=node('div','task-card-top');top.append(node('span','task-executor',document.kind==='notebook'?'Notebook':'Knowledge'),node('span','',`v${clip(document.revision,12)}`));
      button.append(top,node('div','task-title',clip(document.title,200)||'未命名文档'),node('p','memory-card-introduction',clip(document.introduction,180)));
      const bottom=node('div','task-card-bottom');bottom.append(node('span','task-short-id',clip(document.id,22)),node('span','',date(document.updated)));button.append(bottom);
      button.addEventListener('click',()=>selectDocument(document));list.append(button);
    }
  }
  async function loadList(){
    if(!visible())return;
    abort('listController');const controller=state.listController=new AbortController(),generation=state.generation;
    $('memory-list').setAttribute('aria-busy','true');$('refresh-memory').disabled=true;controls('memory',state.list,true);message('memory-error','');message('memory-notice','');
    $('memory-list').replaceChildren(node('p','list-empty','正在读取当前记忆…'));
    const params=new URLSearchParams({...state.filters,limit:'20'});if(state.list.cursor)params.set('cursor',state.list.cursor);
    try{
      const result=await api('/api/memory?'+params,controller.signal);
      if(!visible()||state.listController!==controller||generation!==state.generation)return;
      if(!Array.isArray(result.documents))throw Error('记忆列表格式不正确。');
      state.documents=result.documents.slice(0,20);state.list.next=typeof result.next_cursor==='string'?result.next_cursor:null;
      message('memory-notice',result.notice);$('memory-count').textContent='本页 '+state.documents.length+' 项';
      renderList();
      if(result.available===false){clearDocument();$('memory-list').replaceChildren(node('p','list-empty','记忆库尚未就绪。\n稍后点击刷新读取。'));}
      else if(!state.documents.length)$('memory-list').replaceChildren(node('p','list-empty','没有匹配的当前文档。\n可以调整关键词或 Topic 条件。'));
    }catch(error){if(visible()&&state.listController===controller&&generation===state.generation&&error.name!=='AbortError'){message('memory-error',error.message);$('memory-list').replaceChildren(node('p','list-empty','未能召回文档，请检查筛选条件后重试。'));}}
    finally{if(state.listController===controller){state.listController=null;$('memory-list').setAttribute('aria-busy','false');$('refresh-memory').disabled=false;controls('memory',state.list);}}
  }
  function selectDocument(document){
    if(!visible())return;
    clearDocument();state.selected=document;state.body=pager();selectedHeading(document);$('memory-no-selection').hidden=true;$('memory-document').hidden=false;renderList();loadBody();
  }
  async function loadBody(direction='reset'){
    if(!visible()||!state.selected)return;
    if(state.bodyController)return;
    const previousChunk=state.chunks[0],lastChunk=state.chunks.at(-1);
    if(direction==='next'){if(!lastChunk?.next)return;state.bodyIndex=lastChunk.index+1;state.body.cursor=lastChunk.next;}
    else if(direction==='prev'){if(!previousChunk||previousChunk.index===0)return;state.bodyIndex=previousChunk.index-1;state.body.cursor=state.bodyCursors[state.bodyIndex];}
    else{state.chunks=[];state.bodyCursors=[null];state.bodyIndex=0;state.body=pager();}
    const controller=state.bodyController=new AbortController(),generation=state.generation,id=state.selected.id;
    $('memory-document').setAttribute('aria-busy','true');$('refresh-memory-document').disabled=true;controls('memory-body',state.body,true,'段');message('memory-document-error','');if(direction==='reset')$('memory-body').replaceChildren();$('memory-body-caption').textContent='正在读取…';message('memory-body-scroll-status','正在读取正文…');
    const params=new URLSearchParams({limit:'16000'});if(state.body.cursor)params.set('cursor',state.body.cursor);
    try{
      const result=await api('/api/memory/documents/'+encodeURIComponent(id)+'?'+params,controller.signal);
      if(!visible()||state.bodyController!==controller||generation!==state.generation||state.selected?.id!==id)return;
      if(result.id!==id||typeof result.body!=='string')throw Error('记忆正文格式不正确。');
      if(result.body.length>16000)throw Error('正文超过本段读取上限，未加载此段。');
      state.selected={...state.selected,...result};selectedHeading(state.selected);state.body.next=typeof result.next_cursor==='string'?result.next_cursor:null;
      const scroller=$('memory-content'),before=Number(scroller.scrollHeight)||0,oldTop=Number(scroller.scrollTop)||0;
      const chunk={index:state.bodyIndex,text:result.body||'此段没有文字内容。',next:state.body.next};
      state.bodyCursors[state.bodyIndex+1]=state.body.next;
      if(direction==='prev')state.chunks.unshift(chunk);else state.chunks.push(chunk);
      let removedHeight=0;
      if(state.chunks.length>10){
        if(direction==='prev')state.chunks.pop();
        else{state.chunks.shift();$('memory-body').textContent=state.chunks.slice(0,-1).map(part=>part.text).join('');removedHeight=Math.max(0,before-(Number(scroller.scrollHeight)||0));}
      }
      $('memory-body').textContent=state.chunks.map(part=>part.text).join('');
      if(direction==='prev')scroller.scrollTop=oldTop+(Number(scroller.scrollHeight)||0)-before;
      else if(direction==='reset')scroller.scrollTop=0;
      else if(removedHeight)scroller.scrollTop=Math.max(0,oldTop-removedHeight);
      $('memory-body-more').hidden=!state.chunks.at(-1)?.next;
      message('memory-body-scroll-status',state.chunks.at(-1)?.next?'向下滚动继续读取正文': '已到文档末尾');
      const total=Number.isSafeInteger(result.total_chars)&&result.total_chars>=0?result.total_chars:null,offset=Number.isSafeInteger(result.offset)&&result.offset>=0?result.offset:0;
      $('memory-body-caption').textContent=total===null?'按段读取当前版本':`从第 ${(offset+1).toLocaleString()} 字符起 · 共 ${total.toLocaleString()} 字符`;
      announce(`已读取记忆文档：${clip(result.title,100)}，第 ${state.body.page} 段。`);
    }catch(error){if(visible()&&state.bodyController===controller&&generation===state.generation&&error.name!=='AbortError'){message('memory-document-error',error.status===409?'文档已更新，请点击“刷新正文”从当前版本重新读取。':error.message);$('memory-body-caption').textContent='未能读取';state.body.next=null;message('memory-body-scroll-status','读取中断，可刷新当前文档重试');}}
    finally{if(state.bodyController===controller){state.bodyController=null;$('memory-document').setAttribute('aria-busy','false');$('refresh-memory-document').disabled=false;controls('memory-body',state.body,false,'段');}}
  }
  function insertTopic(name){
    const input=$('memory-topics'),before=input.value.trim(),valid=/^[a-z][a-z0-9_-]*#[a-z0-9][a-z0-9_-]*$/;
    if(!valid.test(name))return;
    const text=before?`(${before}) & ${name}`:name;
    if(text.length>1024){message('topic-error','条件长度已达上限，请先精简表达式。');return;}
    input.value=text;applyFilter();announce('已选择 Topic 并召回匹配文档。');
  }
  async function loadTopics(){
    if(!visible()||!$('topic-browser').open)return;
    abort('topicController');const controller=state.topicController=new AbortController(),generation=state.generation;
    $('topic-list').setAttribute('aria-busy','true');controls('topics',state.topics,true);message('topic-error','');$('topic-list').replaceChildren(node('p','list-empty','正在读取 Topic…'));
    const params=new URLSearchParams({query:state.topicQuery,limit:'20'});if(state.topics.cursor)params.set('cursor',state.topics.cursor);
    try{
      const result=await api('/api/memory/topics?'+params,controller.signal);
      if(!visible()||state.topicController!==controller||generation!==state.generation||!$('topic-browser').open)return;
      if(!Array.isArray(result.topics))throw Error('Topic 列表格式不正确。');
      state.topics.next=typeof result.next_cursor==='string'?result.next_cursor:null;$('topic-list').replaceChildren();
      for(const topic of result.topics.slice(0,20)){
        const item=node('div','topic-item'),button=node('button','topic-add',clip(topic.name,160));button.type='button';button.title='将此 Topic 以“且”加入条件并筛选';button.addEventListener('click',()=>insertTopic(topic.name));
        item.append(button,node('p','',topic.introduction===null?'尚无 Topic 介绍':clip(topic.introduction,240)));$('topic-list').append(item);
      }
      if(!result.topics.length)$('topic-list').append(node('p','list-empty',result.available===false?'记忆库尚未就绪。':'没有匹配的 Topic。'));
    }catch(error){if(visible()&&state.topicController===controller&&generation===state.generation&&error.name!=='AbortError'){message('topic-error',error.message);$('topic-list').replaceChildren();}}
    finally{if(state.topicController===controller){state.topicController=null;$('topic-list').setAttribute('aria-busy','false');controls('topics',state.topics);}}
  }
  function applyFilter(){if(!visible())return;state.generation++;abort('listController');abort('topicController');clearDocument();state.filters={query:$('memory-query').value.trim().slice(0,120),kind:$('memory-kind').value,topics:$('memory-topics').value.trim().slice(0,1024)};state.list=pager();loadList();if($('topic-browser').open)loadTopics();}
  $('memory-filter-form').addEventListener('submit',event=>{event.preventDefault();applyFilter();});
  $('reset-memory-filter').addEventListener('click',()=>{$('memory-query').value='';$('memory-kind').value='';$('memory-topics').value='';applyFilter();});
  $('refresh-memory').addEventListener('click',()=>{if(!visible())return;state.list=pager();clearDocument();loadList();if($('topic-browser').open){state.topics=pager();loadTopics();}});
  $('refresh-memory-document').addEventListener('click',()=>{if(!visible())return;state.body=pager();loadBody();});
  $('topic-browser').addEventListener('toggle',()=>{if($('topic-browser').open){state.topics=pager();loadTopics();}else{abort('topicController');$('topic-list').replaceChildren();}});
  $('topic-filter-form').addEventListener('submit',event=>{event.preventDefault();state.topicQuery=$('topic-query').value.trim().slice(0,120);state.topics=pager();loadTopics();});
  for(const direction of ['prev','next']){
    $('memory-'+direction).addEventListener('click',()=>{if(!visible()||state.listController)return;clearDocument();move(state.list,direction);loadList();$('memory-list').scrollTop=0;});
    $('memory-body-'+direction).addEventListener('click',()=>{if(!visible()||state.bodyController)return;loadBody(direction==='next'?'next':'prev');});
    $('topics-'+direction).addEventListener('click',()=>{if(!visible()||state.topicController)return;move(state.topics,direction);loadTopics();});
  }
  $('memory-body-more').addEventListener('click',()=>loadBody('next'));
  $('memory-content').addEventListener('scroll',()=>{
    if(!visible()||state.bodyController||!state.selected||!state.chunks.length)return;
    const box=$('memory-content');
    if(Number(box.scrollTop)<80&&state.chunks[0].index>0)loadBody('prev');
    else if(Number(box.scrollHeight)-Number(box.scrollTop)-Number(box.clientHeight)<160)loadBody('next');
  },{passive:true});
  return {
    activate(){invalidate();state.active=true;state.list=pager();state.topics=pager();loadList();if($('topic-browser').open)loadTopics();},
    deactivate(){state.active=false;invalidate();message('memory-error','');message('memory-notice','');message('topic-error','');},
    reset(){state.active=false;invalidate();state.filters={query:'',kind:'',topics:''};state.list=pager();state.topics=pager();state.topicQuery='';$('memory-query').value='';$('memory-kind').value='';$('memory-topics').value='';$('topic-query').value='';$('topic-browser').open=true;message('memory-error','');message('memory-notice','');message('topic-error','');},
  };
}
