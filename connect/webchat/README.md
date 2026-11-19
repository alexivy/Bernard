# Bernard Webchat

基于 assistant-ui 的独立本机聊天页，首版只有消息流、历史读取和聊天框。唯一 main、Router、branch 与任务调度沿用 Bernard；Observer 保持原来的只读组件。

## 启动

根 `install.sh` 安装固定版本依赖并构建前端，产物在源码 `.build/webchat/`。首次使用需由使用者使用更新后的源码正常启动 Bernard，以生成私有接入配置；不会自动更新或重启已有实例。

在源码目录执行：

```sh
npm run webchat -- --root /absolute/run-directory
npm run webchat -- --root /absolute/run-directory --port 9841
# 合成预览，不读取实例或调用模型：
npm run webchat -- --demo
```

端口为实例 `config/.env` 的 `BERNARD_WEBCHAT_PORT`（默认9840，`--port` 优先），只监听 `127.0.0.1`。浏览器访问码为 `config/.env` 的 `BERNARD_WEBCHAT_TOKEN`，由 `start.sh --init` 新建配置时生成；Webchat 不生成或改写配置。访问码缺失、格式无效（须为24–256个非空白ASCII字符）、端口无效或 `config/.env` 权限不安全时拒绝启动。`config/.env` 须由当前用户所有、普通文件、无软/硬链接且权限不对组和其他用户开放，配置目录不可由组或其他用户写入。

终端只输出无访问码的本机地址和配置位置；请在本机私密查看 `config/.env`，把 `BERNARD_WEBCHAT_TOKEN` 填入连接表单。经同源登录换取 HttpOnly、SameSite=Strict Cookie；会话最长一天有效，Webchat 重启后须用同一访问码重新登录。旧 fragment 登录入口保留并从地址栏移除访问码，但生产启动不再打印含长期凭据的链接。`--demo` 保持临时码，不读写实例配置。Ctrl+C 只停止 Webchat。

访问码只取 `config/.env` 的该变量，不读取进程环境变量或旧运行时 ingress 字段，不与 Observer 或原版 Web 的 `BERNARD_WEB_TOKEN` 共用。`start.sh --with-ui` 与独立 CLI 使用相同运行根和读取逻辑，启动器不把访问码传给模型进程；程序化调用非 demo 服务须显式提供 token。旧版 `config/webchat.json` 不再读取，需要沿用旧码时由本人填入 `BERNARD_WEBCHAT_TOKEN`。修改该变量后仅需重启 Webchat，旧 Cookie 也会失效。

带 `#token` 的启动地址会先自动登录，再查询会话和消息；初次没有 Cookie 时只显示正常连接表单，错误访问码、登录过期和服务不可达分别提示。合成预览同样依赖启动进程持续运行，进程停止后旧地址不可用。

`--root` 须明确指向已有实例运行根。启动器将当前启动的 conversation 能力投影到 `.bernard/config/webchat.json`，权限 0600；这是另一份自动生成的内部接入配置，其中的 `ingress_token` 随 broker 启动更新，只供本机接入进程使用，不交给模型、执行分支或浏览器。它与 `config/.env` 中的浏览器访问码用途和位置不同；本改动不固定内部 ingress 凭据。不要对运行中的实例单独执行 `--prepare` 刷新它，prepare 的新令牌与旧 broker 进程不一致。

## 收发与恢复

输入为浏览器 HTTP → Webchat → broker 已有 `conversation` v1 → 唯一 main，使用独立的 `webchat:bernard` 来源。启动器为该路由声明可信 `delivery: catalog`，客户端不能自行选择交付方式。Webchat 维护一条本机 Unix socket 连接，掉线后退避重连并重读启动能力；不使用 pi-connect Web bridge，也不挤占它的 `web` 连接。

浏览器约每 2.5 秒用短 HTTP 请求同步已保存消息，隐藏时暂停，恢复可见或联网后继续。阅读较早历史时只刷新健康状态，连接恢复后发送按钮重新启用，历史窗口和草稿保留；回到最新后恢复消息同步，过期历史响应不会覆盖新窗口。默认正文在完成校验后出现；实时活动与可选正文草稿使用独立 SSE，见下文。用户入队与 main 批准分别维护分页水位，旧请求晚完成仍会被补读。每次最多 50 条、约 1 MiB，页面最多保留 300 条，较早历史可重读。时间是原始轮次入队时间，不代表模型结束时刻；超长正文明确标记当前只显示前段。

发送方生成 UUID，HTTP 提交与 conversation 的 `request_id` 使用同一编号。broker 首次持久受理；重复编号只返回原受理号，不比较正文或再次执行。既有来源权限仍校验，其他来源不能借编号取得记录；既有客户端不带编号时仍由 broker 生成 UUID。

草稿和未确认输入只保存在当前标签页 sessionStorage，不另归档完整聊天。刷新、断网或回包丢失后，先查账本，再用原 UUID 恢复未确认提交。访问码失效后须本人重新登录；待确认输入绑定非敏感实例指纹，换实例不会自动外发。失败或执行结果不明的业务轮次不因此重跑。

## 展示边界

独立只读 SQLite 连接查询现有 `.bernard/agent/tasks.sqlite`，不实例化 TaskStore、不初始化或迁移源库、不写调度和投递状态。仅展示绑定 Web 来源的用户输入，以及 `approved>0` 且 `decision.send=true` 的 main 正文；不直接显示 `result`、后台 `notice.message`、工具回执、思考或内部动作。源文件身份或分页来源变化时拒绝继续读取和提交。

Webchat 的普通回复、后台回复和系统失败说明在 main 保存批准正文后完成本渠道交付，不再向 pcon 或 IM 投递，也不会因 pcon 断连额外生成投递失败播报。这里的交付表示正文已可供页面恢复读取，不表示本人已读；浏览器或 Webchat 当时离线仍可补读。未开始的持久受理输入可在 broker 重启后继续，执行中断的输入不自动重放。

已有原版 Web 历史仍可只读展示，旧记录与冻结来源不改写。原版 Web 和 IM 的外发、有限重试及故障状态沿用各自路由，Webchat 不替它们补发、修改 ACK 或恢复耗尽投递。更新后需正常重启 Bernard 生成独立路由，再重启 Webchat 加载新配置；不要对运行中的实例单独执行 `--prepare`。

Webchat 使用左侧唯一 main 对话、右侧产物阅读的分栏布局，支持拖拽或键盘调宽、独立滚动与收起阅读区。产物按事项归类、检索和分页，同一事项可以保留多份 Markdown；点击消息中的产物链接也会打开右侧。每份文档独立生成不可变版本，新版本仅提示刷新，其他事项的产物到达不会切走当前阅读。复制和下载对应正在阅读的版本。打开、搜索或切换文档不触发模型；发送消息时附上该产物及版本的冻结引用，具体片段仍由人复制粘贴。

仍不提供附件上传、模型切换、会话分叉、文档在线编辑、批注、历史版本列表或自动审批。原生任务的本人提问仍由 main 以文字展示，可通过聊天框按原有方式回复。消息独立显示，相邻 AI 回复不合并。AI 正文与产物支持 CommonMark/GFM Markdown，包括标题、强调、引用、列表、任务列表、表格、链接和代码块；用户输入保留字面文本。长代码和宽表格在各自阅读区滚动，不执行原生 HTML；图片显示为用户可点击的链接，不自动加载外部媒体。

默认只绑定现有 Web 来源，不聚合全部 IM 历史。只读分页使用既有索引，没有新增 broker 索引，很长账本仍可能产生扫描成本。本机合成测试不等于手机、真实模型、IM 或长期运行验收。

## 验证

```sh
npm run test:webchat
npm run check:webchat
node --experimental-strip-types --test core/agent/tests/main-idempotency.test.ts
```

实际验证见根 `docs/REVIEW.md`。assistant-ui、React 等按根锁文件安装，不修改原版源码；许可按相应包保留。


## main 实时活动与可选正文预览

本功能只覆盖独立 `webchat:bernard` 的用户 main 回合，不流式展示后台审阅、Router、branch、IM 或原版 Connect。使用安装的原版 Pi 1.5.2 RPC 与公开扩展 API，无 Pi 核心补丁、node_modules 修改或内部函数替换。

源码 `.env.template` 提供两个独立开关，由启动器从本人维护的实例 `config/.env` 显式读取：

```dotenv
BERNARD_WEBCHAT_ACTIVITY=1
BERNARD_WEBCHAT_REPLY_PREVIEW=1
```

活动与正文预览默认开启；缺省值不从宿主同名环境变量继承。已有实例明确配置 `0` 时继续关闭，不会因更新源码而覆盖实例配置。需要实时正文的已有实例应确认 `config/.env` 中 `BERNARD_WEBCHAT_REPLY_PREVIEW=1`，再按正常流程启动更新后的 Bernard 和 Webchat。本功能不提供网页内切换或自动重启。将预览设为 `0` 可恢复严格的先批准后显示正文；将活动也设为 `0` 可隐藏活动提示，原短请求读取继续工作。

活动由真实事件驱动，包含工具名、开始、完成、失败、耗时、重试与上下文整理状态，支持展开查看。main 也可通过 `bernard_main_progress` 发布简短公开进度。工具开始事件可能处于执行前检查，工具结束不代表业务成功；`agent_end` 不等于运行最终结束，`agent_settled` 也不等于批准或事项完成。工具摘要来自固定运行事实，不猜测业务结果；不发送 thinking、内部 prompt、工具参数/原始回执、重试错误原文、内部队列或后台审阅正文。

预览开启时，main 在内部工作结束后，单独调用 Bernard 自有的 `bernard_main_reply_mode(speak|silent)`。程序检查完整工具调用及其唯一批次，绑定可信 execution/输入版本；下一模型请求才开启公开写作阶段。该阶段撤下工具声明，并在 `tool_call` 硬阻断模型工具调用（包括嵌套调用）。只发布这条指定助手消息的 `text_delta`，text_end/message_end 修正草稿；其他阶段 text 和所有 thinking/toolcall 内容均不发布。阶段选择是 Bernard 新增能力，不是 Pi 内置“最终答案通道”，提示词也不是隔离机制。通常增加一次公开写作模型请求。模型未进入该阶段时，仍按既有批准流程显示完整正文。

最终还必须在 `agent_settled` 的权威 session projection 中确认同一 writer entry 未被 context_edit 废弃、仍为最后助手消息且无工具调用，才能 seal。broker 随后核对原生最终文本与 sealed 文本一致，再执行原 approve 事务；任何缺失、过期、失败或不一致均撤下草稿，不能假定 message_end 后永不修改。写作阶段遇重试或额外续跑会关闭预览，旧草稿不会重新成为正式正文；不因此重放已有工具副作用。

草稿以“生成中”状态展示，并带有“尚未定稿”的可访问标记，可替换或撤下；已看见的信息无法撤销。silent 在正文发布前关闭通道；可能构成完整 `NO_REPLY` 的分片前缀先暂存，完整 sentinel 不作为正文显示。但如果后续权威修正把此前普通文字改成 NO_REPLY，或执行/批准后来失败，先前可见内容仍无法收回。需要绝对禁止任何最终未批准正文提前外露时，保持预览关闭。公开写作边界隔离阶段与事件类型，不对模型在普通文字中复述资料提供内容保密证明。

### 自有传输协议

conversation v1 hello 可增加 `stream: "main.v1"`，仅 broker 已配置的可信 catalog Webchat 路由接受，原 deferred 受理和非本渠道行为保持原样。原生事件不直接通过该旁路。主扩展使用本机、带 execution capability 的 `main_stream` 私有操作发布阶段事件；能力不发给浏览器。

Webchat 新增 `GET /api/events`，复用同源 Host/Origin 与 HttpOnly Cookie 鉴权，拒绝查询参数。SSE `main` 事件为固定字段白名单：

- `stream.snapshot` / `stream.unavailable`：恢复或清除全部临时显示。
- `run.state`、`reply.start`、`reply.delta`、`reply.replace`、`reply.invalidate`、`reply.commit`；`tool.start`、`tool.end`、`progress.update`。
- `tool` 含调用 ID、工具名、状态、开始/结束时间和可用耗时；不包含原始参数或结果。快照保留至多 64 条工具记录。
- `progress` 只含简短公开文字、来源和时间；可由运行事实或 main 的显式公开进度工具产生。
- 身份：`request_id`、`execution_id`、`runtime_epoch`、递增 `seq`、`input_version`、`body_version`、`message_id`；正文事件另有受限 `text`。

开启 main steer 时，同可信渠道滚动 20 秒追加由既有 `MainSteer` 账本提供 execution、runtime epoch 和输入版本。受理追加即撤下旧草稿并拒绝旧版本发布；追加真正进入 provider context 后，才刷新本地权限版本并允许重新单独选择 speak/silent。恢复私有工具发生在续跑边界，工具使用仍须通过当前版本检查；公开阶段继续硬阻断工具。最终须同时通过 steer 的版本/消费/封口校验与公开 writer 的 settled projection 校验。silent 的发布结果可归一化为 NO_REPLY，但原生答案仍独立交给 steer 校验，不能用归一化文本替代原生证据。未启用 steer 时版本为 1。新请求用独立 execution，晚到旧回调不能污染新请求。撤稿无法撤销工具副作用、已批准投递或已受理交办。

每次订阅发送当前快照，随后按 seq 接增量；重复丢弃、缺口重连取快照，broker 重启产生新 epoch。内存保留当前一条有界公开投影（正文上限 128000 UTF-16 单位），完成后清除草稿。白名单工具过程与最后进度随原 `main_turns.payload.execution` 记录，历史消息刷新后仍可展开；不保存原始事件、增量日志或额外聊天档案。没有独立重放队列或新的消息数据库；过期草稿不会由旧事件复活。允许公开的正文首段立即发布，后续约 50ms 合并并在块/消息结束校准。

Webchat 保持一条上游连接，标签页各自订阅，无执行所有权；标签页关闭不取消 main。每个 Cookie 最多 8 条 SSE，15 秒心跳检查过期；注销和服务关闭清理订阅。Unix/SSE 写入积压超过 256 KiB 时断开慢连接，通过快照恢复；单帧另受现有 1 MiB 接收上限约束。掉线时清除临时草稿，保留轮询；最终批准正文以 catalog 为唯一真相源，commit 触发补读，丢失 commit 仍由原批准分页恢复。预览不写 sessionStorage。

订阅前、转发事件和心跳时重新核验配置/来源身份及只读账本路径；来源被替换或失效时关闭流，不继续发送缓存草稿。短请求读取失败也清除浏览器临时预览，正式已批准消息仍走原恢复流程。

### 产物公开与 IM 按需交付

`bernard_artifacts` 提供 `save/read/list/materialize`。branch 通过现有 `bernard_branch_status(kind=artifact,candidate=...)` 提交候选；生产任务、会话、要求版本与来源由宿主绑定。iHub 子任务的产物按真实根事项分组，生产分支身份独立保留，兄弟任务不能互相覆盖。

候选存入现有 `tasks.sqlite` 的产物表，不立即可见。main 用 `bernard_main_actions.artifact_publications` 选择具体版本，只有正常结算并通过既有批准事务才公开。保存、发布和文件发送分别处理；不能因为拿到文件路径就绕过 main 外发。

API 均使用现有 Cookie 认证：

- `GET /api/artifacts?limit=30&q=关键词&cursor=...`：仅列当前实例项目的公开产物；最大 50 条，按事项分组由前端展示。
- `GET /api/artifacts/:id?revision=N`：读取公开的固定版本；不传版本取本次查询时的最新公开版。Markdown 保持原 `content` 响应；HTML 返回 `format:"html"`、`entry`、文件清单、标题/摘要及 `localPreview`（本机）和 `preview`（独立 HTTPS）可用性，不返回可执行正文。
- `GET /api/artifacts/:id/download?revision=N`：下载该版 Markdown、单页 `.html` 或多文件 `.zip`。下载是附件；HTML/ZIP 可能包含脚本，检查后再打开。产品所称“公开”仅对该实例已认证项目主体可见，不是网上公开链接。
- `POST /api/messages`：除 `id/text` 外，可带 `readingContext:{artifactId,revision}`；服务端验证后冻结标题与事项引用，浏览器不能提供正文、文件路径或授权。相同 UUID 的正文/阅读引用不一致时返回冲突；网络失联重试仍使用原 UUID。

IM 先用短消息说明产出了什么及主要变化，用户追问时由 main 读取对应产物并摘取内容；索取完整文件时，`materialize` 将该公开版本登记进当前 main 回合附件池，之后用已有 `attachment_ids` 批准并通过 Connect 投递。实际文件支持仍取决于渠道。Webchat 下载不走 IM，也不解除原 catalog 通用附件禁令。

### HTML 候选和交互预览

省略 `format` 时仍是 Markdown。HTML 候选用 `format:"html"`，二选一：

- 单页：`{"title":"样例","summary":"合成示例","format":"html","content":"<!doctype html><p>你好</p>"}`。
- 静态站点：同样的 `title/summary/format`，提供 `files:[{path:"index.html",content:"…"},{path:"lib/app.mjs",content:"…"},{path:"img/photo.png",base64:"…"}]`；`entry` 默认 `index.html`，也可指向包内其他非空 `.html`/`.htm`（包括子目录）。每项恰选 `content`（UTF-8）或标准 `base64`（保持原始字节）。版本原子保存这些字节，不从任务目录回读，不接受路径导入、符号链接或自报 MIME。最多 32 件、合计 128 KiB 原始字节；路径 NFC 标准化后最长 240 UTF-8 字节，拒绝父路径、绝对路径、跨平台危险文件名、重复与文件/目录冲突。媒体类型按后缀决定；支持 HTML、CSS、JS/MJS、JSON/XML/文本/CSV、SVG 和常用图片、字体、音视频、WASM、PDF、BIN；不接受任意后端或本机可执行文件。Pi 分支提交大包时，保持 `background/message` 简短以留出原有进程通信预算。

更新继续带 `artifact_id/expected_revision`；main 用 `read` 核对固定版本的清单和入口源码，传 `path` 审阅单件文本或二进制 base64，再按原流程选择发布。保存及发布不赋予运行、联网或文件外发许可。发布未选中或回合未正常批准的版本都不向 Webchat 提供。`materialize` 对 HTML 同样生成已固定版本的对应附件；真正 IM 外发仍走独立批准。

#### 本机阅读区：自包含单页

1. 构建更新后的 Webchat（`npm run build --workspace connect/webchat`）。随 Bernard 启动时，在实例运行目录执行：
   ```sh
   /absolute/path/to/Bernard/start.sh --with-ui --local-html-preview
   ```
   该开关仅传给 Webchat。也可在源码目录为已启动的实例单独启动 Webchat：
   ```sh
   npm run webchat -- --root /absolute/run-directory --local-html-preview
   ```
2. 在同一设备打开终端给出的 `http://127.0.0.1:<端口>/`，按正常流程登录并打开已发布的单页 HTML 版本。
3. 确认该版本不含私有数据或凭据，点击 **在阅读区本机运行**。发布和打开摘要都不会执行脚本；可随时点 **关闭本机预览**。换版须重新确认和打开。

不需要域名、证书或分区 Cookie。把 JavaScript 和 CSS 内联到单个 HTML 文件；图片或字体可用 `data:`。此模式不提供外链脚本、模块导入、相对文件、网络请求、弹窗、表单提交或宿主工具桥接。它不是隔离网络：浏览器可用的导航等行为不等于被 CSP 全部禁止。只运行可信、非敏感内容；不确认内容时先下载静态检查。

认证的 Webchat 只向同源阅读区的 iframe 导航返回对应 `id` 和固定 `revision` 的已发布入口字节，不返回候选、其他版本或包内资源。iframe 属性 `sandbox="allow-scripts"` 与响应 CSP 的 `sandbox allow-scripts` 都不允许继承 Webchat 来源；没有额外授权 Cookie。浏览器须支持 Fetch Metadata 和 CSP 沙箱，直接在新标签访问预览接口不会运行 HTML。注销后拒绝后续读取；无法撤回浏览器已经收到的字节。此模式默认关闭；单独使用 `start.sh --with-ui` 不启用，不带 `--with-ui` 时启动器拒绝 `--local-html-preview`。独立 Webchat 的 `--demo` 不支持此开关；独立 HTTPS 预览另行配置。

#### 可选的独立 HTTPS 预览

默认只显示标题、固定版本、摘要与认证下载。已配置独立 HTTPS 服务时，用户须另就正在阅读的版本确认**可以联网运行且没有私有数据或凭据**，再选阅读区或新标签。不要对含有真实聊天、业务私有数据、凭据或未获联网权限的包勾选；不确定时先下载做静态检查。HTML 保留标准脚本、模块、样式、相对路径、同源资源读取以及普通浏览器所允许的外部资源和 API 请求；没有宿主工具、API 代理或页面后端。阅读区用独立来源 iframe，不能接管 Webchat；新标签同一文件版本但新隔离来源、无 opener，它的页面标题由产物自己控制。嵌入依赖浏览器接受分区 Cookie；失败时可为同版另开新标签或下载，不切回 Webchat 来源运行。两种模式不共享存储；每次重试或换版重新分配来源，不承诺保存上次运行状态。

- `POST /api/artifacts/:id/preview?revision=N`：需 Webchat 认证、原有 Origin 验证、明确版本，以及 JSON `{acknowledgePublic:true,mode:"embed"|"page"}`。返回非敏感运行编号、HTTPS 表单地址与约 30 秒有效的一次性 `code`，仅向该地址 POST `code` 字段，不拼入 URL/日志。隔离服务只接收授权对应 Webchat 来源的兑换请求，之后靠作用域限于该 HTTPS 主机的短期 HttpOnly Cookie 读取该一版资源；每个请求重新核对有效授权和发布记录。新标签使用独立 Cookie。不会发 Webchat 会话凭据给内容服务。
- `GET /api/artifacts/:id/preview/:grant?revision=N`：仅签发会话能查。`served` 仅表示服务已提供入口字节，不表示脚本、模块和外部资源已运行；iframe 不回传页面事件。过期（运行最长 10 分钟）、Webchat 注销或服务重启后停止供应后续资源。不提供 Service Worker 注册；无 HTTP 缓存承诺以 `no-store` 实现，但不保证浏览器清除页面已收到的字节、内存、下载或页面主动建立的客户端存储。关闭阅读区会卸载 iframe，不会关闭已另开的标签；过期不能撤回已经执行的浏览器网络操作。

#### 显式部署条件

仅独立启动 Webchat 时可额外传入 `--preview-domain <专用站点后缀> --preview-port <TLS 端口> --preview-cert <绝对 PEM 证书链路径> --preview-key <绝对 PEM 私钥路径>`；`--with-ui` 与 `--demo` 不启用。独立 HTTPS listener 只绑定 `127.0.0.1`；Webchat 的 Host/Origin 与 Cookie 验证不放宽。管理员须预先具备以下条件，不满足时保留关闭：

- 每次运行的 `<随机标签>.<专用站点后缀>` 必须在使用的浏览器中是**独立注册站点**，不只是不同子域或端口。需专用的站点后缀边界（例如浏览器公共后缀规则所认可的适用配置）；不能用与现有信任服务共享 Cookie 域的普通通配子域冒充。隔离服务在运行前用短期父域 Cookie 探针检测浏览器是否接受共享域 Cookie；不符合时拒绝执行。这是运行校验，不代替管理员核对所用浏览器的站点边界。
- 浏览器能把这些随机主机名解析/转发到指定 HTTPS 端口，信任 `*.<专用站点后缀>` 的证书链。不能使用改 Host/Origin、禁用证书验证、共享认证 Cookie 或回退同源来开通；服务核对 TLS SNI、HTTP Host、短期授权和精确版本映射，不提供通用读取端点。私钥在源码仓和产物之外。反向代理如有须保留原 HTTPS 主机和端口及 TLS 终止边界（本实现需收到原 TLS SNI），不缓存、不记录兑换表单或 Cookie，不对公网暴露本地监听器。

### 定向停止与重试

`POST /api/requests/:requestId/cancel` 接受可选 `{executionId,runtimeEpoch}`，只作用于可信 Webchat 来源的指定请求。排队项可直接取消；活动请求先返回 `cancelling`，原生执行真正停止后才显示 `cancelled`。关闭页面或 SSE 不会停止 main，陈旧请求不能中止后来或其他渠道的执行；停止不撤销已经发生的副作用。

失败后的“重新发送”经用户确认，使用新 UUID，保留原消息及阅读引用，不清空输入框中无关的新草稿。它不是网络失败的幂等重传，也不是重新投递旧决定。

### 隔离验证

启动器测试需要 Python ≥3.11；系统 `python3` 较旧时，显式使用已安装的新版本路径。

仓库根 `tests/isolated-main-streaming.sh <command...>` 在导入项目模块前使用 `env -i`，显式隔离 HOME、TMPDIR、运行根、配置、memory、state 和 Pi/Codex 路径，并预检解析位置。仅使用合成事件、临时数据库、假能力和进程内假 provider；不访问实例配置/凭据、真实模型或实际投递。

```sh
./tests/isolated-main-streaming.sh node --experimental-strip-types --test core/agent/tests/main-stream*.test.ts core/agent/tests/main-ingress.test.ts core/agent/tests/main-pi.test.ts core/agent/tests/main-adoption.test.ts
./tests/isolated-main-streaming.sh node --test connect/webchat/tests/*.test.mjs connect/webchat/frontend/*.test.mjs
./tests/isolated-main-streaming.sh python3 -B -m unittest discover -s core/launcher/tests -p 'test_*.py'
```

`main-stream-pi.test.ts` 用实际 Pi SDK 的公开 provider/扩展 API 验证写作阶段、工具关闭/阻断、silent 和废弃轮次，不调用真实模型。`fixtures/stream-browser.mjs` 可通过隔离脚本运行本机合成页面，提交后首段出现，stdin 的 `next`、`fail`、`finish` 分别追加、撤下和批准校准；`quit` 停止假服务。它不读取实例。

`main-stream-steer.integration.mjs` 通过真实 broker → Pi RPC → Bernard 扩展和本机假 HTTP provider，验证公开写作中追加输入、立即撤稿、拒绝晚到旧片段、新版本重建阶段、silent、取消及批准失败。可用 `./tests/isolated-main-streaming.sh node core/agent/tests/run-main-steer-isolated.mjs core/agent/tests/main-stream-steer.integration.mjs` 运行；该隔离执行器优先 PATH 中明确列出的已安装 Homebrew Python，不安装依赖。

首字测量应分别记录：provider 首 token、边界允许公开首字、浏览器 DOM 首次可见、批准账本提交。假 provider 的延迟不代表真实服务首字性能；浏览器验证也不等于真实模型端到端验收。

### 2026-11-18 产物与执行过程验收

- 核心既有回归 429/429、Webchat 65/65、launcher 90/90，通过；两端 TypeScript、Vite 构建与差异格式检查通过。Vite 保留主包超过 500 kB 的体积提示。
- 全量核心与 launcher 验收采用隔离 HOME/TMPDIR，移除隔离包装器额外设置的 `BERNARD_RUN_ROOT`、`BERNARD_AGENT_STATE`、`BERNARD_MEM_MEMORY_ROOT`，由各既有用例自行创建并绑定临时实例；否则包装器会覆盖用例自己的根目录。
- 实际浏览器连接自有 HTTP 服务、broker 和 SQLite，以合成 runner 验证：按事项检索、固定阅读引用、旧版保持、主动刷新、跨事项不切换、复制/下载、工具记录、定向取消、失败重试保护草稿和刷新恢复过程。真实 Pi SDK/RPC 配合本机假 provider 验证公开进度、失败工具与公开 writer。
- 原生执行器扩展回归另有 154 通过、1 跳过、3 失败。三个失败都来自独立 Codex 插件 `backend-contract.json` 对 `runtime/work-orders.ts` 的预存指纹不匹配；已对照 HEAD 核实源文件与契约文件均不是本次变更，未绕过其保护。
- 验收未使用真实模型账号、真实 IM 网络或运行实例，也未部署或重启实际实例。
