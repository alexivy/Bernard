import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { createServer } from 'vite';
import { createChatClient } from './client.mjs';

test('the actual chat renders through assistant-ui provider/message contexts and escapes truncated text', async () => {
  // Load TSX through the installed compiler; this starts no HTTP server or browser.
  const vite = await createServer({ configFile: false,
    root: fileURLToPath(new URL('.', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { Chat, instanceDocumentTitle } = await vite.ssrLoadModule('/ui.tsx');
    const client = createChatClient({ storage: null });
    const state = { ...client.getSnapshot(), auth: 'ready', loading: false, network: 'connected',
      connection: { status: 'connected', connected: true }, instanceId: 'synthetic-instance', instanceName:'上海 </script> "quoted" 🚀',
      messages: [
        { id: 'synthetic-user', role: 'user', text: '**用户字面标记**\n<img src=x onerror=alert(1)>', createdAt: '2026-01-01T00:00:00Z', status: 'accepted' },
        { id: 'synthetic-answer', role: 'assistant', text: '合成回复前段', createdAt: '2026-01-01T00:00:01Z', status: 'completed', truncated: true },
        { id: 'synthetic-answer-next', role: 'assistant', text: '**第二条独立回复**', createdAt: '2026-01-01T00:00:02Z', status: 'completed' },
      ],
    };
    const html = renderToString(createElement(Chat, { state, client }));
    assert.match(html, /data-message-id="synthetic-user"/);
    assert.match(html, /data-message-id="synthetic-answer"/);
    assert.match(html, /data-message-id="synthetic-answer-next"/);
    assert.equal(html.match(/class="message assistant-message"/g)?.length, 2);
    const firstAssistant = html.indexOf('data-message-id="synthetic-answer"');
    const secondAssistant = html.indexOf('data-message-id="synthetic-answer-next"');
    assert.ok(firstAssistant < html.indexOf('合成回复前段') && html.indexOf('合成回复前段') < secondAssistant);
    assert.ok(secondAssistant < html.indexOf('<strong>第二条独立回复</strong>'));
    assert.match(html, /\*\*用户字面标记\*\*/);
    assert.doesNotMatch(html, /<strong>用户字面标记<\/strong>/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /合成回复前段/);
    assert.match(html, /内容过长，当前显示前段/);
    assert.match(html, /给 Bernard 发消息/);
    assert.match(html, /<div class="identity"><img[^>]+><h1>Bernard<\/h1><span class="main-label" dir="auto">上海 &lt;\/script&gt; &quot;quoted&quot; 🚀<\/span><\/div>/);
    assert.equal(instanceDocumentTitle(state.instanceName),'Bernard Webchat — 上海 </script> "quoted" 🚀');
    for (const [instanceName, expected] of [['', 'Hybrid Super Agent'], ['hermia', 'hermia']]) {
      const branded = renderToString(createElement(Chat, { state: { ...state, instanceName }, client }));
      assert.match(branded, new RegExp(`<h1>Bernard</h1><span class="main-label" dir="auto">${expected}</span>`));
      assert.equal(instanceDocumentTitle(instanceName), `Bernard Webchat — ${expected}`);
    }
    const withUpload = renderToString(createElement(Chat, { state: { ...state,
      attachmentFiles: [new File(['synthetic'], 'upload.md', { type: 'text/markdown' })], attachmentsEnabled: true }, client }));
    assert.match(withUpload, /aria-label="待发送附件"/);
    assert.doesNotMatch(withUpload, /选作随单附件|允许将本次上传件随明确交办转交|发送后，图片和必要的文档文本|请说明要交办的工作|type="checkbox"/);
    assert.match(withUpload, /<button class="send-button" type="submit" aria-label="发送消息">/);
    const current = { request_id: 'synthetic-user', execution_id: 'synthetic-user', message_id: 'assistant:synthetic-user',
      state: 'background_processing', activity_visible: true, created_at: '2026-01-01T00:00:00Z', input_version: 1, body_version: 0,
      draft: 'UNPUBLISHED', tools: [{ name: 'PRIVATE-TOOL' }], progress: { text: 'RAW-PROGRESS' } };
    const live = { ...state, messages: [state.messages[0]], stream: { epoch: 'live', seq: 1, current } };
    const render = patch => renderToString(createElement(Chat, { state: { ...live, ...patch }, client })).replaceAll('<!-- -->', '');
    const background = render({});
    const atComposer = /<div class="composer-container"><div class="main-status"[^>]*><span class="sr-only" role="status" aria-live="polite" aria-atomic="true">main 正在处理后台任务返回的消息<\/span><span aria-hidden="true">main 正在处理后台任务返回的消息<\/span><small aria-label="当前阶段耗时">本阶段已用 \d+ 秒<\/small><\/div><form class="composer"/;
    assert.match(background, atComposer);
    assert.match(render({ readerOpen: true }), atComposer);
    assert.doesNotMatch(background, /assistant-message|assistant:synthetic-user|停止本次执行|UNPUBLISHED|PRIVATE-TOOL|RAW-PROGRESS/);
    for (const [phase, label] of Object.entries({ preparing: '正在准备', model_wait: '等待模型响应', model_working: '模型处理中', writing_reply: '正在撰写回复', tool: '正在调用工具' })) {
      const owner = render({ stream: { ...live.stream, current: { ...current, state: phase } } });
      assert.ok(owner.includes(label));assert.match(owner, /停止本次执行/);assert.doesNotMatch(owner, /assistant-message|main-activity-line|UNPUBLISHED|PRIVATE-TOOL|RAW-PROGRESS/);
    }
    const safeActivity={category:'activity',visibility:'current_user',event_id:'synthetic-user:1:1',order:1,revision:1,execution_id:'synthetic-user',display_text:'正在调用工具 Read',action:'tool',tool:{name:'Read',state:'running'},created_at:'2026-01-01T00:00:01Z'};
    const withActivity=render({messages:[state.messages[0],{id:'synthetic-human-text',role:'assistant',text:'Approved human text',createdAt:'2026-01-01T00:00:03Z',status:'completed'}],stream:{...live.stream,current:{...current,state:'tool',activity:safeActivity}}});
    assert.match(withActivity,/class="sr-only" role="status" aria-live="polite" aria-atomic="true">main 正在调用工具。当前活动：正在调用工具 Read<\/span>/);
    assert.match(withActivity,/class="main-activity-line"[^>]*tabindex="0"[^>]*title="正在调用工具 Read"[^>]*aria-label="当前活动：正在调用工具 Read"[^>]*>正在调用工具 Read<\/span>/);
    assert.equal(withActivity.match(/aria-live="polite"/g)?.length,1);assert.equal(withActivity.match(/Approved human text/g)?.length,1);assert.doesNotMatch(withActivity,/当前活动：Approved human text/);
    for (const patch of [{windowDirection:'earlier'},{loadingEarlier:true}])assert.match(render(patch),/正在处理后台任务返回的消息/);
    for (const patch of [{ network: 'disconnected' },
      { network: 'offline' }, { stream: { ...live.stream, epoch: null } }, { connection: null },
      { connection: { status: 'reconnecting', connected: false } }, { stream: { ...live.stream, current: { ...current, activity_visible: false } } }]) {
      const unknown = render(patch);assert.match(unknown, /状态未知/);assert.doesNotMatch(unknown, /正在处理后台任务返回的消息|停止本次执行/);
    }
    const idle = render({ stream: { ...live.stream, current: null } });
    assert.match(idle, /<div class="composer-container"><form class="composer"/);
    assert.doesNotMatch(idle, /class="main-status"|当前阶段耗时|暂无可见活动|状态未知/);
    const disconnected = renderToString(createElement(Chat, { state: { ...state, draft: '合成草稿',
      connection: { status: 'reconnecting', connected: false } }, client }));
    const disconnectedSend = disconnected.match(/<button class="send-button"[^>]*>/)?.[0];
    assert.match(disconnectedSend, /disabled=""/);
    assert.match(disconnectedSend, /title="Bernard 暂未连接，连接恢复后可发送。"/);
    const reconnected = renderToString(createElement(Chat, { state: { ...state, draft: '合成草稿' }, client }));
    assert.doesNotMatch(reconnected.match(/<button class="send-button"[^>]*>/)?.[0], /disabled=/);
  } finally { await vite.close(); }
});

test('active Branch rows render latest A and B with frozen runtime metadata and safe empty states',async()=>{
  const vite=await createServer({configFile:false,root:fileURLToPath(new URL('.',import.meta.url)),server:{middlewareMode:true,hmr:false,ws:false,watch:null},appType:'custom',optimizeDeps:{noDiscovery:true}});
  try{
    const {BranchActivityList}=await vite.ssrLoadModule('/branch-activity.tsx');
    const event=(category,text,id,order)=>({category,visibility:'current_user',event_id:id,order,revision:3,branch_id:'00000000-0000-4000-8000-000000000003',instance_id:'synthetic-instance',display_text:text,created_at:'2026-01-01T00:00:00Z',...(category==='activity'?{action:'progress'}:{})});
    const rows=[{key:'00000000-0000-4000-8000-000000000003.3.ABCDEFGHIJKLMNOPQRSTUV',title:'Synthetic Branch',display_state:'running',started_at:'2026-01-01T00:00:00Z',ended_at:null,domain_phase:null,runtime:{executor:'claude-code',model:'claude-opus-synthetic',reasoning:'high',reasoning_semantics:'frozen_configured'},latest:{activity:event('activity','正在核对实现','activity:1',7),human_text:event('human_text','已批准的人类正文','human:1',9)}},
      {key:'00000000-0000-4000-8000-000000000004.1.ABCDEFGHIJKLMNOPQRSTUV',title:'Unknown runtime',display_state:'running',started_at:null,ended_at:null,domain_phase:null,runtime:{executor:'unknown',model:'not reported',reasoning:'not reported',reasoning_semantics:'not_reported'},latest:{activity:null,human_text:null}}];
    const html=renderToString(createElement(BranchActivityList,{rows,now:Date.parse('2026-01-01T00:01:05Z')})).replaceAll('<!-- -->','');
    assert.match(html,/已运行 1分05秒/);assert.match(html,/已运行 —|—/);
    assert.match(html,/Synthetic Branch/);assert.match(html,/claude-code/);assert.match(html,/claude-opus-synthetic/);assert.match(html,/high · frozen configured/);
    assert.match(html,/class="branch-summary activity-summary"[^>]*tabindex="0"[^>]*title="正在核对实现"[^>]*aria-label="最新活动：正在核对实现"[^>]*>正在核对实现<\/span>/);
    assert.match(html,/class="branch-summary human-summary"[^>]*tabindex="0"[^>]*title="已批准的人类正文"[^>]*aria-label="最新回复：已批准的人类正文"[^>]*>已批准的人类正文<\/span>/);
    assert.match(html,/unknown/);assert.match(html,/not reported/);assert.match(html,/暂无可展示活动/);assert.match(html,/暂无可展示回复/);
    assert.doesNotMatch(html,/raw result|report body|thinking|tool_input/i);
  }finally{await vite.close();}
});

test('right-corner temporary layers toggle mutually and keep the reader independent', async () => {
  const vite = await createServer({ configFile: false,
    root: fileURLToPath(new URL('.', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { Chat, toggleTemporaryLayer, closeTemporaryLayer } = await vite.ssrLoadModule('/ui.tsx');
    const { handleLibraryEscape,navigationBlockReason } = await vite.ssrLoadModule('/artifacts.tsx');
    assert.equal(toggleTemporaryLayer(null, 'branch'), 'branch');
    assert.equal(toggleTemporaryLayer('branch', 'library'), 'library');
    assert.equal(toggleTemporaryLayer('library', 'library'), null);
    assert.equal(closeTemporaryLayer('library', 'branch'), 'library');
    assert.equal(closeTemporaryLayer('library', 'library'), null);
    assert.equal(typeof handleLibraryEscape, 'function');
    assert.equal(navigationBlockReason({dirty:false,documentReceipt:null,unsettledSend:null}),null);
    assert.equal(navigationBlockReason({dirty:true,documentReceipt:null,unsettledSend:null}),'dirty');
    assert.equal(navigationBlockReason({dirty:false,documentReceipt:{requestId:'doc',status:'missing'},unsettledSend:null}),'document:doc');
    assert.equal(navigationBlockReason({dirty:false,documentReceipt:null,unsettledSend:{requestId:'msg',receiptStatus:'unknown'}}),'message:msg');
    let prevented = 0, closed = 0;
    handleLibraryEscape({ key: 'Escape', isComposing: false, defaultPrevented: false,
      preventDefault() { prevented += 1; } }, () => { closed += 1; });
    for (const event of [
      { key: 'Enter', isComposing: false, defaultPrevented: false },
      { key: 'Escape', isComposing: true, defaultPrevented: false },
      { key: 'Escape', isComposing: false, defaultPrevented: true },
    ]) handleLibraryEscape({ ...event, preventDefault() { prevented += 1; } }, () => { closed += 1; });
    assert.equal(prevented, 1);
    assert.equal(closed, 1);

    const client = createChatClient({ storage: null });
    const state = { ...client.getSnapshot(), auth: 'ready', loading: false, network: 'connected',
      connection: { status: 'connected', connected: true }, instanceId: 'synthetic-instance', readerOpen: true,
      artifact: { id: 'synthetic-plan', revision: 1, title: '合成方案', summary: '', workId: 'synthetic-work',
        workTitle: '合成事项', content: '# 合成方案', updatedAt: '2026-11-25T00:00:00.000Z' } };
    const html = renderToString(createElement(Chat, { state, client }));
    assert.match(html, /<div class="header-tools"><div class="branch-activity"[\s\S]*?<button class="toolbar-button plan-button"[^>]*data-state="active"/);
    assert.doesNotMatch(html, /aria-label="关闭方案目录"/);
    assert.match(html, /id="artifact-reader"[^>]*aria-label="文档工作区"/);
    assert.match(html, /<nav class="workspace-switch" aria-label="工作区视图"><button[^>]*aria-pressed="true"[^>]*>对话<\/button><button[^>]*aria-pressed="false"[^>]*>文档<\/button><\/nav>/);
    assert.match(html, /class="document-picker-trigger"[^>]*aria-haspopup="listbox"[^>]*aria-controls="document-picker-list"/);
    assert.match(html, /class="composer-reading" role="group" aria-label="本条消息的固定阅读版本"/);
    assert.match(html, /<button type="button" class="reader-button" aria-pressed="false">对话转文档<\/button>/);
    assert.match(html, /class="reading-remove"[^>]*aria-label="移除本条消息的固定阅读版本"/);
    assert.match(html, /<button class="toolbar-button reader-icon-button" aria-label="收起文档"><svg[^>]*><path d="M15 4v16M9 8l4 4-4 4"><\/path><\/svg><\/button><\/div><\/header>/);
    assert.equal(html.match(/class="toolbar-button reader-icon-button"/g)?.length, 1);
  } finally { await vite.close(); }
});

test('responsive hierarchy removes only the widescreen conversation heading and shares active toolbar styling', async () => {
  const css = await readFile(new URL('./style.css', import.meta.url), 'utf8');
  const root = postcss.parse(css);
  const declarations = rule => Object.fromEntries(rule.nodes.filter(node => node.type === 'decl').map(node => [node.prop, node.value]));
  let headingBase, headingWide, toolbar, readerIcon, readerIconFeedback, sharedActive, branchSummary, mainActivityLine;
  root.walkRules(rule => {
    if (rule.selector === '.chat-panel-heading' && rule.parent.type === 'root') headingBase = declarations(rule);
    if (rule.selector === '.toolbar-button' && rule.parent.type === 'root') toolbar = declarations(rule);
    if (rule.selector === '.reader-icon-button' && rule.parent.type === 'root') readerIcon = declarations(rule);
    if (rule.selector.includes('.reader-icon-button:hover:not(:disabled)') && rule.selector.includes('.reader-icon-button[aria-expanded="true"]')) readerIconFeedback = declarations(rule);
    if (rule.selector.includes('.branch-toggle[data-state="active"]') && rule.selector.includes('.plan-button[data-state="active"]')) sharedActive = declarations(rule);
    if (rule.selector === '.branch-summary') branchSummary = declarations(rule);
    if (rule.selector === '.main-activity-line') mainActivityLine = declarations(rule);
  });
  root.walkAtRules('media', media => {
    if (media.params === '(min-width: 1020px)') media.walkRules(rule => {
      if (rule.selector === '.chat-panel-heading') headingWide = declarations(rule);
    });
  });
  assert.equal(toolbar.width, '44px');
  assert.equal(toolbar.height, '44px');
  assert.equal(toolbar.border, '1px solid var(--border)');
  assert.equal(toolbar.background, 'var(--surface)');
  assert.equal(readerIcon.border, '0');
  assert.equal(readerIcon.background, 'transparent');
  assert.equal(readerIconFeedback.background, 'var(--selection)');
  assert.equal(sharedActive.background, 'var(--selection)');
  assert.equal(headingBase.display, 'flex');
  assert.equal(headingWide.display, 'none');
  for(const declaration of [branchSummary,mainActivityLine]){
    assert.equal(declaration['white-space'],'nowrap');assert.equal(declaration.overflow,'hidden');assert.equal(declaration['text-overflow'],'ellipsis');assert.equal(declaration['min-width'],'0');
  }
});

test('AI Markdown renders CommonMark and GFM with scrollable tables and plain fenced code', async () => {
  const vite = await createServer({ configFile: false,
    root: fileURLToPath(new URL('.', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { MarkdownMessage } = await vite.ssrLoadModule('/markdown.tsx');
    const text = ['# 标题', '', '这是**粗体**和*斜体*与~~删除~~。', '', '> 引用', '',
      '- 无序一', '- 无序二', '', '1. 有序一', '2. 有序二', '', '- [ ] 待办', '- [x] 完成', '',
      '| 名称 | 状态 |', '| --- | --- |', '| 合成 | 通过 |', '', '行内 `x < y`。', '',
      '```js', 'const value = "<script>";', '```', '', '[示例](https://example.com/path?q=1&x=2)', ''].join('\n');
    const html = renderToString(createElement(MarkdownMessage, { text }));
    assert.match(html, /class="markdown-content"/);
    assert.match(html, /<h1>标题<\/h1>/);
    assert.match(html, /<strong>粗体<\/strong>/);
    assert.match(html, /<em>斜体<\/em>/);
    assert.match(html, /<del>删除<\/del>/);
    assert.match(html, /<blockquote>/);
    assert.match(html, /<ul>/);
    assert.match(html, /<ol>/);
    assert.match(html, /type="checkbox" disabled=""/);
    assert.match(html, /type="checkbox" disabled="" checked=""/);
    assert.match(html, /class="markdown-table-scroll"[^>]*><table>/);
    assert.match(html, /<th>名称<\/th>/);
    assert.match(html, /<td>通过<\/td>/);
    assert.match(html, /<code>x &lt; y<\/code>/);
    assert.match(html, /<pre><code class="language-js">const value = &quot;&lt;script&gt;&quot;;/);
    assert.match(html, /href="https:\/\/example\.com\/path\?q=1&amp;x=2" target="_blank" rel="noreferrer noopener"/);
  } finally { await vite.close(); }
});

test('AI Markdown escapes HTML, removes unsafe links and replaces images without remote image tags', async () => {
  const vite = await createServer({ configFile: false,
    root: fileURLToPath(new URL('.', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { MarkdownMessage } = await vite.ssrLoadModule('/markdown.tsx');
    const text = ['<script>alert("synthetic")</script>', '', '<iframe src="https://example.invalid/embed"></iframe>', '',
      '[危险](javascript:alert%281%29)', '[数据](data:text/html;base64,PHNjcmlwdD4=)',
      '[文件](file:///tmp/synthetic.txt)', '[大小写](JaVaScRiPt:alert%281%29)',
      '[控制](java&#x0a;script:alert%281%29)', '',
      '![不自动加载](https://example.invalid/image.png)', '![危险图片](data:image/svg+xml;base64,PHN2Zz4=)', '',
      '[安全](https://example.com/safe)', ''].join('\n');
    const html = renderToString(createElement(MarkdownMessage, { text }));
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /&lt;iframe /);
    assert.doesNotMatch(html, /<(?:script|iframe|img)(?:\s|>)/i);
    assert.doesNotMatch(html, /href="(?:javascript|data|file):/i);
    assert.match(html, /<span>危险<\/span>/);
    assert.match(html, /<span>控制<\/span>/);
    assert.match(html, /class="markdown-image-link" href="https:\/\/example\.invalid\/image\.png"/);
    assert.match(html, /图片：不自动加载/);
    assert.match(html, /<span>图片：危险图片<\/span>/);
    assert.match(html, /href="https:\/\/example\.com\/safe" target="_blank" rel="noreferrer noopener"/);
  } finally { await vite.close(); }
});
