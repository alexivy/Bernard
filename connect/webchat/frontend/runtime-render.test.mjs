import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
    const { Chat } = await vite.ssrLoadModule('/ui.tsx');
    const client = createChatClient({ storage: null });
    const state = { ...client.getSnapshot(), auth: 'ready', loading: false, network: 'connected',
      connection: { status: 'connected', connected: true }, instanceId: 'synthetic-instance',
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
    const disconnected = renderToString(createElement(Chat, { state: { ...state, draft: '合成草稿',
      connection: { status: 'reconnecting', connected: false } }, client }));
    const disconnectedSend = disconnected.match(/<button class="send-button"[^>]*>/)?.[0];
    assert.match(disconnectedSend, /disabled=""/);
    assert.match(disconnectedSend, /title="Bernard 暂未连接，连接恢复后可发送。"/);
    const reconnected = renderToString(createElement(Chat, { state: { ...state, draft: '合成草稿' }, client }));
    assert.doesNotMatch(reconnected.match(/<button class="send-button"[^>]*>/)?.[0], /disabled=/);
  } finally { await vite.close(); }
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
