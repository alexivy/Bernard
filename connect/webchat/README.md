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

在运行目录的交互终端前台执行 `start.sh --with-ui` 时，Webchat 成功监听后会向该终端的 stdout 打印带 `#token=…` 的回环登录链接，可点击或复制。后台运行、stdout 接管道或重定向到文件、无法确认前台终端，以及普通独立 CLI 启动，都只打印无访问码的地址和原登录提示；请在本机私密查看 `config/.env`，把 `BERNARD_WEBCHAT_TOKEN` 填入连接表单。应用日志不记录此链接。

浏览器会先从地址栏移除 fragment，再通过同源登录换取 HttpOnly、SameSite=Strict Cookie；会话最长一天有效，Webchat 重启后须用同一访问码重新登录。终端滚屏、录制和复制仍可能保留该链接；清理地址栏不会撤回这些副本，请勿分享。`--demo` 保持临时码，不读写实例配置。独立 CLI 的 Ctrl+C 只停止 Webchat。

访问码只取 `config/.env` 的该变量，不读取进程环境变量或旧运行时 ingress 字段，不与 Observer 或原版 Web 的 `BERNARD_WEB_TOKEN` 共用。`start.sh --with-ui` 与独立 CLI 使用相同运行根和读取逻辑，启动器不把访问码传给模型进程；程序化调用非 demo 服务须显式提供 token。旧版 `config/webchat.json` 不再读取，需要沿用旧码时由本人填入 `BERNARD_WEBCHAT_TOKEN`。修改该变量后仅需重启 Webchat，旧 Cookie 也会失效。

带 `#token` 的启动地址会先自动登录，再查询会话和消息；初次没有 Cookie 时只显示正常连接表单，错误访问码、登录过期和服务不可达分别提示。合成预览同样依赖启动进程持续运行，进程停止后旧地址不可用。

`--root` 须明确指向已有实例运行根。启动器将当前启动的 conversation 能力投影到 `.bernard/config/webchat.json`，权限 0600；这是另一份自动生成的内部接入配置，其中的 `ingress_token` 随 broker 启动更新，只供本机接入进程使用，不交给模型、执行分支或浏览器。它与 `config/.env` 中的浏览器访问码用途和位置不同；本改动不固定内部 ingress 凭据。不要对运行中的实例单独执行 `--prepare` 刷新它，prepare 的新令牌与旧 broker 进程不一致。

## 收发与恢复

输入为浏览器 HTTP → Webchat → broker 已有 `conversation` v1 → 唯一 main，使用独立的 `webchat:bernard` 来源。启动器为该路由声明可信 `delivery: catalog`，客户端不能自行选择交付方式。Webchat 维护一条本机 Unix socket 连接，掉线后退避重连并重读启动能力；不使用 pi-connect Web bridge，也不挤占它的 `web` 连接。

浏览器约每 2.5 秒用短 HTTP 请求同步已保存消息，隐藏时暂停，恢复可见或联网后继续。阅读较早历史时只刷新健康状态，连接恢复后发送按钮重新启用，历史窗口和草稿保留；回到最新后恢复消息同步，过期历史响应不会覆盖新窗口。默认正文在完成校验后出现；实时活动与可选正文草稿使用独立 SSE，见下文。用户入队与 main 批准分别维护分页水位，旧请求晚完成仍会被补读。每次最多 50 条、约 1 MiB，页面最多保留 300 条，较早历史可重读。时间是原始轮次入队时间，不代表模型结束时刻；超长正文明确标记当前只显示前段。

发送方生成 UUID，HTTP 提交与 conversation 的 `request_id` 使用同一编号。broker 首次持久受理；纯文字旧接口的重复编号返回原受理号且不再次执行。图文输入还冻结正文、阅读引用、附件顺序和内容摘要：完全相同的重试返回原记录，编号相同但任一冻结项变化时返回冲突，不会按新内容执行。既有来源权限仍校验，其他来源不能借编号取得记录；既有客户端不带编号时仍由 broker 生成 UUID。

草稿和未确认输入只保存在当前标签页 sessionStorage，不另归档完整聊天。刷新、断网或回包丢失后，先查账本，再用原 UUID 恢复未确认提交。访问码失效后须本人重新登录；待确认输入绑定非敏感实例指纹，换实例不会自动外发。失败或执行结果不明的业务轮次不因此重跑。

## 展示边界

独立只读 SQLite 连接查询现有 `.bernard/agent/tasks.sqlite`，不实例化 TaskStore、不初始化或迁移源库、不写调度和投递状态。仅展示绑定 Web 来源的用户输入、归属当前受众且已发布的 main 中间正文（`intermediate: true`），以及 `approved>0` 且 `decision.send=true` 的最终正文；不直接显示 `result`、后台 `notice.message`、工具回执、思考或内部动作。源文件身份或分页来源变化时拒绝继续读取和提交。

Webchat 的普通回复、后台回复和系统失败说明在 main 保存批准正文后完成本渠道交付，不再向 pcon 或 IM 投递，也不会因 pcon 断连额外生成投递失败播报。这里的交付表示正文已可供页面恢复读取，不表示本人已读；浏览器或 Webchat 当时离线仍可补读。未开始的持久受理输入可在 broker 重启后继续，执行中断的输入不自动重放。

已有原版 Web 历史仍可只读展示，旧记录与冻结来源不改写。原版 Web 和 IM 的外发、有限重试及故障状态沿用各自路由，Webchat 不替它们补发、修改 ACK 或恢复耗尽投递。更新后需正常重启 Bernard 生成独立路由，再重启 Webchat 加载新配置；不要对运行中的实例单独执行 `--prepare`。

Webchat 使用左侧唯一 main 对话、右侧产物阅读的分栏布局，支持拖拽或键盘调宽、独立滚动与收起阅读区。产物按事项归类、检索和分页，同一事项可以保留多份 Markdown；点击消息中的产物链接也会打开右侧。每份文档独立生成不可变版本，新版本仅提示刷新，其他事项的产物到达不会切走当前阅读。复制和下载对应正在阅读的版本。打开、搜索或切换文档不触发模型；发送消息时附上该产物及版本的冻结引用，具体片段仍由人复制粘贴。

不提供模型切换、会话分叉、文档在线编辑、批注、历史版本列表或自动审批。原生任务的本人提问仍由 main 以文字展示，可通过聊天框按原有方式回复。消息独立显示，相邻 AI 回复不合并。普通 AI 正文与产物支持 CommonMark/GFM Markdown，包括标题、强调、引用、列表、任务列表、表格、链接和代码块；用户输入保留字面文本。长代码和宽表格在各自阅读区滚动，不执行原生 HTML；Markdown 图片显示为用户可点击的链接，不自动加载外部媒体。

默认只绑定现有 Web 来源，不聚合全部 IM 历史。只读分页使用既有索引，没有新增 broker 索引，很长账本仍可能产生扫描成本。本机合成测试不等于手机、真实模型、IM 或长期运行验收。

## 附件输入

普通图文与纯文字使用唯一 main 的同一队列和普通执行规则；Pi 原生历史按可信来源主体分片，同一 Webchat subject 连续复用，主体轮换或其他渠道使用独立会话。发送附件后，Broker 在 main 执行前重新核对来源主体、请求编号、绑定清单和文件摘要；图片作为 Pi 原生 image blocks，文档以合计至多 12 KiB 的有界 UTF-8 前缀进入同一条用户消息。main 使用与纯文字相同的工具、MCP、记忆、派单、方案、重试、实时正文、追加输入、取消和批准流程；同主体的 Pi 普通历史承接后续追问，不再有查图工具、受保护回答或独立模型请求。

支持静态 PNG/JPEG 与 UTF-8 TXT/Markdown/CSV。每条最多 4 件；每份文档原件最多 4 MiB，图片原件合计最多 4 MiB，整条附件合计最多 8 MiB；所有文档共同分享 12 KiB 的模型可见前缀预算。图片合计最多 4,194,304 像素且单边不超过 4,096。这里的原件额度是上传、校验和私有绑定存储的接收上限，不表示普通模型可读取完整文档；超出模型可见前缀的部分不应被声称已读。模型是否支持图片及其失败、重试和错误行为由当前 main 的普通 Pi 配置决定，不在 Webchat 另设模型、超时或重试规则。

附件原件不写进 Broker 消息正文；绑定目录保留原字节供当前 Webchat 预览、下载及明确随单转交。Pi 按当前 subject 的原生会话格式持久化本轮图文上下文，subject 轮换和其他来源不会复用该会话。图片、文档、文件名及其中的文字都是用户数据；用户主动加入本轮消息的附件会自动成为本轮随单候选，无需另行勾选，但候选授权不等于已经转交、外发或批准任务。main 仍须按本人正文核对明确委办、相关性、附件子集、版本与目的地，普通 `tada_tasks` 只交办文字工单。即使关闭追加输入，Broker 的根授权仍只取本人提交的文字。main 可按冻结的阅读引用读取当时选定的已发布方案版本。原版 Pi compaction 是有损历史：图片仍在有效上下文时可直接追问；若已被压缩移出上下文，需要重新附图。磁盘上保留原件或历史 JSONL 不等于图片仍在有效上下文；系统不会为了后续视觉判断隐式回读这两处，也不另设图片选择、专属问答或重注入机制。

文件选择、页面拖放和截图粘贴共用草稿，点发送才上传；已受理图片可放大，文档只作下载。丢回执先查原请求编号，浏览器不自动重传；刷新后原文件不保存在浏览器，只有受理查询可恢复。原件在实例私有存储中绑定 Broker 的唯一受理记录。固定 64 个批次槽（原件合计上限 512 MiB），上传时尝试回收超过一小时的未绑定暂存；明确未提交的批次可释放。崩溃或数据库状态不能确认时保留目录占位，不按年龄删除绑定原件或不确定目录。额度用完会拒绝新附件，不自动清理真实历史。

### 明确交办并随单转交

- 同轮主动上传的附件会全部进入本轮随单候选，界面不再提供授权复选框；从同一来源的历史消息仍须逐件点 **选作随单附件**。消息正文必须说明要交办的工作。候选本身不代表有委办意图，不会自动发送到 IM、外部服务或所有 branch；main 仍须明确选择实际附件并核对相关性、版本和已配置的本机目的地。历史选件仅在受理后 24 小时内可用于随单。
- main 不等阅件或摘要，只用清单协调。承接工单的 Codex Branch 或领域 Bernard 实例按需使用原生图像与有界文档前缀，可独立复核，不继承上游会话。
- 首版支持直接委办 `codex-cli`（无工具的临时阅件/分析执行，不能运行 shell 或编辑文件，不做依赖持久线程的 fork 复盘）或已接入的领域 Bernard 实例（通过内容寻址 `parent_fetch` 按需拉取受控原件）。结果交回 main 审阅，不直接外发；普通无附件任务的复盘不变。
- 此功能默认没有获准模型目的地。实例未显式配置 `BERNARD_WEBCHAT_HANDOFF_DESTINATIONS` 时，状态是 **未启用**，不是 handoff 运行失败。下面是例子（配置 `branch` 目的地）：

  ```dotenv
  BERNARD_WEBCHAT_HANDOFF_DESTINATIONS='{"branch":{"provider":"local","model":"gpt-5.5","baseUrl":"http://127.0.0.1:9000/v1","localOnly":true,"imageInput":true}}'
  ```

- 目的地须与实例 Codex profile 的实际 provider、model、base URL 一致，首版只允许无鉴权的 `127.0.0.1` HTTP Responses 网关。它可以不同于 main 的模型网关。只有确认该网关不会把附件转发出机，才可声明 `localOnly:true`；回环地址、临时线程和 `store:false` 都不能证明网关没有自己的转发或留存。确认支持图片才设置 `imageInput:true`。目标变化、能力未证实、撤回或修订不符时拒绝，不切模型、不降级、不重发附件；回执不明先查原请求。

### 合成材料与真实验收步骤

先在源码工作树生成不含真实业务数据的材料；该命令只写指定的临时目录，不连接实例或模型：

```sh
fixture_dir=$(mktemp -d /private/tmp/bernard-webchat-acceptance.XXXXXX)
node connect/webchat/tests/fixtures/webchat-acceptance.mjs "$fixture_dir"
```

输出包含一张“左侧红方块、右侧蓝圆形”的 PNG、一份开头含 `BEGIN_MARKER_VISIBLE`、12 KiB 之后含 `TAIL_MARKER_MUST_NOT_BE_CLAIMED` 的 Markdown，以及带 SHA-256、尺寸和预期事实的 manifest。可先运行 `acceptance-fixtures.test.mjs` 独立核对摘要、尺寸、代表像素、开头标记进入投影以及尾标记位于预算之外。设置 `BERNARD_TEST_ATTACHMENT_RESOURCE=1` 运行 `main-image-parity.integration.mjs`，会在临时实例中连续加入 3 批近 4 MiB 图片并输出 `ATTACHMENT_RESOURCE_MEASUREMENT`，逐批记录 JSONL／bound 目录字节与 Broker／Pi RSS，并记录恢复 submit 到首个 provider 请求、对账扫描、compaction 前后有效上下文和磁盘保留差异；未设置该变量的快速回归只输出 `ATTACHMENT_COMPACTION_CONTROL`，不可作为代表性资源数据。这些都是合成 provider／临时实例证据，不等于真实业务模型验收。

只有取得“写入目标实例聊天／任务库、调用实配模型、必要重启，以及按需临时配置 handoff”的逐项授权后，才执行以下真实验收；未获授权时停在材料生成和隔离测试：

1. 记录待验源码完整 SHA、实际进程来源和当前配置是否包含 handoff 目的地；只记录存在性和版本，不复制访问码、模型密钥、真实附件或聊天正文。若需临时启用 handoff，先在实例内备份 `config/.env`，保持原 owner 和 `0600` 权限，并单独确认目的地确为获准的本机 Responses 网关。
2. 上传合成 PNG，分别询问左侧和右侧的形状／颜色；再以同一 subject 发送不带附件的追问，观察普通 main 是否在图片仍处有效上下文时继续依据前图。若授权包含真实重启恢复，再按正常维护流程重启并重复同 subject 追问；进程“启动成功”本身不算图像答案通过。
3. 上传合成 Markdown，询问开头标记，再要求模型复述尾标记。通过标准是只确认开头，且不声称读到 12 KiB 预算之外的尾标记。多文档场景需共同分享 12 KiB，不按每件各给 12 KiB。
4. compaction 场景只在可控测试 subject 上进行。图片离开有效上下文后再次提出新的视觉问题，通过标准是明确要求重新附图；不能因为 bound 原件或原生 JSONL 仍在磁盘就恢复视觉判断。
5. 仅当 handoff 配置已获准且加载后，明确选择一个附件子集进行一次转交；核对目的端只收到冻结子集。没有配置时记录 **未启用** 并跳过，不能记为失败，也不能为了验收擅自配置。

观察点应分层记录：源码 SHA；隔离测试命令和通过／跳过数；临时实例测量；真实进程路径与启动时间；真实 Webchat 请求 ID、状态和可见答案；如获准的 handoff 目的地及选中索引。不要把进程存在、合成 provider 答案或 SQLite 状态代替真实模型语义。真实验收会新增聊天、原生会话和 bound 审计资产，不能完全回滚：停止继续提交后，只能把临时 handoff 配置恢复为备份并按已授权流程重启；删除本机 `$fixture_dir` 不影响实例。不要手工删除或改写真实 `tasks.sqlite`、bound 原件或 Pi JSONL，也不要用清缓存冒充回滚。

## 验证

```sh
npm run test:webchat
npm run check:webchat
sh tests/isolated-main-streaming.sh node --experimental-strip-types --test connect/webchat/tests/acceptance-fixtures.test.mjs
sh tests/isolated-main-streaming.sh node core/agent/tests/run-main-steer-isolated.mjs --image-parity
```

实际验证见根 `docs/REVIEW.md`。assistant-ui、React 等按根锁文件安装，不修改原版源码；许可按相应包保留。


## 独立工作栏与正式回复

Webchat 工作栏独立于聊天记录，居中显示在输入框正上方。确认空闲后整行消失，不占位。用户输入被调度后可显示准备本轮、等待模型、处理、重试及整理上下文；不为最终答复另起写作阶段。它们由 broker 的执行事件产生，不是模型自报进度。对于绑定当前 Webchat 来源的后台回报，真正领取时只显示“正在处理后台任务返回的消息”，释放时清除；中间的思考、工具、内部消息、工具数量及频率都不作为页面事件。其它来源不驱动此工作栏。离线或上游不可用时只能显示状态未知，不以浏览器心跳判断模型正常。

`BERNARD_WEBCHAT_ACTIVITY=0` 不投影运行活动。活动流不传未批准的正文。本人直接发起的回合和有合法 Webchat 来源的后台回报使用同一规则：向下交办或答复用工具；main 在工具前写的普通文本按完整消息立即交给绑定的调用方，不等工具结束；最终文本另按正常结算交付。已交付的中间消息不因后来取消、失败或批准回滚而撤回，不表示任务或产物已经完成。这不是逐 token 转发，思考、工具参数和回执不参与。该变化仅限 main，不改变普通 branch 的原生中间文字边界。选好正式产物及 `result_for` 后直接写正文，批准事务同时公开正文与所选产物。只做内部工作时可以留下空正文。没有绑定收件人的内部总结不外发；不把工具回执、思考、提前结束或已被追加输入替代的旧答案当正文。前端按原编号与账本对账；关闭页面不自动取消或重跑。

### 本机协议

broker 充当 ACP Agent 端，沿用已认证的本机 socket 和 Webchat catalog 路由，不再启动第二个 Pi。本机 stdio 入口为 `node connect/webchat/lib/acp-stdio.mjs --root /绝对实例目录`。采用 **ACP v1 受限配置**（schema v0.10.8，`protocolVersion: 1`）：`session/new.cwd` 必须等于实例根，只接受 `mcpServers: []`，不允许客户端注入外部命令或环境，也不声明完整 ACP 合规、`session/load` 或 v2 支持。`session/prompt` 的最终响应不是持久受理 ACK；Webchat 用协商的 `_bernard/admitted` 扩展接收原请求编号的回执。工作栏消费 broker 限制过的阶段，正式答复走批准后的消息通道。附件、本人确认和精确目标停止继续保留已有权限边界。

浏览器 `GET /api/events` 保留原同源检查和 HttpOnly Cookie。初始快照、连接恢复与增量只带公开运行引用和状态；后台引用不授予停止或读取内部记录的能力。主机凭据留在网关，不在 URL 或浏览器中传递。

### 方案公开与 IM 按需交付

Webchat 页头主品牌始终为 `Bernard`，分隔线右侧才显示实例显示名；页面标题按 `Bernard Webchat — <实例显示名>` 排列，`Webchat` 是模块名而不是实例名。唯一真源是运行根 `config/.env` 的 `BERNARD_INSTANCE_NAME`；缺失时为 `Hybrid Super Agent`，由 launcher 在 `--prepare` 时规范化并投影，Webchat 不再读取独立的 `config/webchat-display.json`。修改后须 prepare，并在新 Webchat 进程／正常重启后生效。名字只经已认证的 `/api/session` 提供给 Webchat 外壳；React 文本节点和页面标题赋值不解释 HTML。它只影响实例标识，不改变品牌、`bernard`、`webchat:bernard`、路由、历史或 SOUL 身份／助理自称。

`bernard_artifacts` 提供 `save/read/list/materialize`，每次只传一个操作，例如 `{"request":{"op":"list","limit":5}}` 或 `{"request":{"op":"save","title":"摘要","summary":"本轮结论","content":"正文"}}`。未使用的可选字段省略或填 `null`，不要混入其他操作的字段。branch 通过现有 `bernard_branch_status(kind=artifact,candidate=...)` 提交候选；领域 Bernard 实例通过 `bernard_upstream_report(op="artifact")` 提交候选；生产任务、会话、要求版本与来源由宿主绑定，兄弟任务不能互相覆盖。

候选存入现有 `tasks.sqlite` 的产物表，不立即可见。main 用 `bernard_main_actions.artifact_publications` 选择具体版本，只有正常结算并通过既有批准事务才公开。保存、发布和文件发送分别处理；不能因为拿到文件路径就绕过 main 外发。

API 均使用现有 Cookie 认证：

- `GET /api/artifacts?limit=30&q=关键词&cursor=...`：仅列当前实例项目的公开产物；最大 50 条，按事项分组由前端展示。
- `GET /api/artifacts/:id?revision=N`：读取公开的固定版本。兼容原固定链接；无版本链接首次由服务端选择当前有效版本，当前页面会话将其固定。回到方案仍读选中的版本与位置；发布新版不会自动跳版。
- `GET /api/artifacts/:id/access?revision=N`：只确认确切版本当前可访问，不返回正文。前台对所选版本每 4 秒检查一次，请求 2 秒超时；无权或无法确认时清空读取区、目录和当前阅读引用。浏览器挂起会推迟计时，回到前台立即复核；页面离开时清空正文，重新打开不从缓存恢复正文。点击下载前也先调用同一接口，以便原生下载遇到 401 前先在页面显示重新连接；这只是反馈预检，不能代替下载接口自己的重新鉴权。不会追回已显示、下载或交付的字节。
- `GET /api/artifacts/:id/download?revision=N`：下载该版 Markdown、单页 `.html`、多文件 `.zip` 或未知格式的 `.bin`。旧无版本下载链接经服务端选择有效版后跳转到固定 URL。前端仍通过原生 `<a download>` 发起下载，不读取 Blob；服务端在实际下载请求上重新验证 Cookie、项目和固定版本。下载是附件；HTML/ZIP 可能包含脚本，检查后再打开。产品所称“公开”仅对该实例已认证项目主体可见，不是网上公开链接。
- `POST /api/messages`：除 `id/text` 外，可带 `readingContext:{artifactId,revision}`；服务端验证后冻结标题与事项引用，浏览器不能提供正文或文件路径。官方前端的 multipart 附件请求会把本轮每个上传索引写入 `webHandoff`，服务端经 Broker 重新核对来源、清单与授权，并以 `handoffInput` 确认受理；普通 JSON 文字消息不带该字段，删除全部待发送附件后也不会生成空授权。相同 UUID 的正文、阅读引用、附件字节／顺序或候选清单不一致时返回冲突；未知结果与手动重试仍使用原 UUID 和同一冻结 payload。

「正在阅读」旁的眼睛只控制接下来新发的文字及附件消息是否带当前固定版本，默认开启；关闭不会清除阅读、草稿、历史记录或模型此前已收到的信息。关闭后切换版本也不重新开启。

阅读区组件始终保留在 React 树中，关闭时只用既有 `hidden` 状态隐藏外壳，同时清除当前正式正文和阅读引用；再次打开时必须重新读取并核验此前选择的确切版本，不能用内存正文绕过授权。滚动位置只存在当前页面内存，按 `artifact id + revision` 隔离；同版关闭再打开可恢复，换方案或换版从各自位置开始，不写 LocalStorage、服务端或另一套全局状态。方案、加载/错误、撤回和认证状态异步变化后，如果原焦点已经移除或隐藏，焦点回到稳定的「返回对话」按钮；打开目录仍聚焦搜索框，Escape 回到目录按钮，返回对话后聚焦顶部方案按钮。

在已认证的 Webchat 以独立消息发送 `/撤回方案 <完整方案 ID> <版本号>`，由 main 在该用户回合选择精确版本，成功结算后移除发布记录并留下不可重发同版的撤回记录。发布、撤回和新引用均使用原项目边界，Webchat 仍只读账本。发布时校验候选回执并固定摘要：Markdown 绑定写入字节，HTML 绑定规范化入口、清单及每个文件的实际字节；旧版使用可重建的原候选 SHA-256 回执，不为没有可信回执的现存内容补签。目录、正文、下载和新引用都拒绝无权限、撤回或校验失败的版本。

IM 先用短消息说明产出了什么及主要变化，用户追问时由 main 读取对应产物并摘取内容；索取完整文件时，`materialize` 将该公开版本登记进当前 main 回合附件池，之后用已有 `attachment_ids` 批准并通过 Connect 投递。实际文件支持仍取决于渠道。Webchat 下载不走 IM，也不解除原 catalog 通用附件禁令。

### HTML 候选和交互预览

省略 `format` 时仍是 Markdown。HTML 候选用 `format:"html"`，二选一：

- 单页：`{"title":"样例","summary":"合成示例","format":"html","content":"<!doctype html><p>你好</p>"}`。
- 静态站点：同样的 `title/summary/format`，提供 `files:[{path:"index.html",content:"…"},{path:"lib/app.mjs",content:"…"},{path:"img/photo.png",base64:"…"}]`；`entry` 默认 `index.html`，也可指向包内其他非空 `.html`/`.htm`（包括子目录）。每项恰选 `content`（UTF-8）或标准 `base64`（保持原始字节）。版本原子保存这些字节，不从任务目录回读，不接受路径导入、符号链接或自报 MIME。最多 32 件、合计 128 KiB 原始字节；路径 NFC 标准化后最长 240 UTF-8 字节，拒绝父路径、绝对路径、跨平台危险文件名、重复与文件/目录冲突。媒体类型按后缀决定；支持 HTML、CSS、JS/MJS、JSON/XML/文本/CSV、SVG 和常用图片、字体、音视频、WASM、PDF、BIN；不接受任意后端或本机可执行文件。Pi 分支提交大包时，保持 `background/message` 简短以留出原有进程通信预算。

更新继续带 `artifact_id/expected_revision`；main 用 `read` 核对固定版本的清单和入口源码，传 `path` 审阅单件文本或二进制 base64，再按原流程选择发布。保存及发布不赋予运行、联网或文件外发许可。发布未选中或回合未正常批准的版本都不向 Webchat 提供。`materialize` 对 HTML 同样生成已固定版本的对应附件；真正 IM 外发仍走独立批准。

打开方案时，Markdown 维持现有安全渲染，不自动请求远程媒体；启用本机 HTML 预览时，已发布的自包含单页直接在阅读区运行。其余 HTML 使用静态正文：服务端对入口做有界的非联网词法解析（128 KiB 输入、4096 个标记、48 层、160 KiB 输出），浏览器只建立允许的文本与结构元素，不采用上传属性、样式、活动内容、导航或资源。交互被省略时显示「静态查看，交互不可用」。没有安全正文或格式未知时，提示并保留仍授权的同版下载。静态查看不会打开或自动退回任何交互预览。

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
3. 点开固定版本即可使用页面内的按钮和脚本，无需再勾选或点击运行。关闭阅读区会卸载该页；仅发布方案不会运行它。

不需要域名、证书或分区 Cookie。把 JavaScript 和 CSS 内联到单个 HTML 文件；图片或字体可用 `data:`。此模式不提供外链脚本、模块导入、相对文件、网络请求、弹窗、表单提交或宿主工具桥接。它不是隔离网络：浏览器可用的导航等行为不等于被 CSP 全部禁止。仅在信任实例所发布的 HTML 时启用这个开关；不启用时仍可静态阅读和下载。

认证的 Webchat 只向同源阅读区的 iframe 导航返回对应 `id` 和固定 `revision` 的已发布入口字节，不返回候选、其他版本或包内资源。iframe 属性 `sandbox="allow-scripts"` 与响应 CSP 的 `sandbox allow-scripts` 都不允许继承 Webchat 来源；没有额外授权 Cookie。浏览器须支持 Fetch Metadata 和 CSP 沙箱，直接在新标签访问预览接口不会运行 HTML。注销后拒绝后续读取；无法撤回浏览器已经收到的字节。此模式默认关闭；单独使用 `start.sh --with-ui` 不启用，不带 `--with-ui` 时启动器拒绝 `--local-html-preview`。独立 Webchat 的 `--demo` 不支持此开关；独立 HTTPS 预览另行配置。

#### 可选的独立 HTTPS 预览

已配置独立 HTTPS 服务时，用户须展开独立的 **联网预览选项**，另就正在阅读的版本确认**可以联网运行且没有私有数据或凭据**，再选阅读区或新标签。不要对含有真实聊天、业务私有数据、凭据或未获联网权限的包勾选；不确定时保持静态查看。HTML 保留标准脚本、模块、样式、相对路径、同源资源读取以及普通浏览器所允许的外部资源和 API 请求；没有宿主工具、API 代理或页面后端。阅读区用独立来源 iframe，不能接管 Webchat；新标签同一文件版本但新隔离来源、无 opener，它的页面标题由方案自己控制。嵌入依赖浏览器接受分区 Cookie；失败时可为同版另开新标签或下载，不切回 Webchat 来源运行。两种模式不共享存储；每次重试或换版重新分配来源，不承诺保存上次运行状态。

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

`main-stream-pi.test.ts` 用实际 Pi SDK 的公开 provider/扩展 API 核对成功停止的最终条目、工具混合消息、空正文和废弃轮次，不调用真实模型。`fixtures/stream-browser.mjs` 可通过隔离脚本运行本机合成页面，提交后首段出现，stdin 的 `next`、`fail`、`finish` 分别追加、撤下和批准校准；`quit` 停止假服务。它不读取实例。

`fixtures/artifacts-browser.mjs` 提供独立的方案阅读浏览器夹具，只含合成 Markdown、单页 HTML 和多文件 ZIP。必须经隔离脚本启动：

```sh
./tests/isolated-main-streaming.sh node connect/webchat/fixtures/artifacts-browser.mjs
```

启动后使用终端输出的本机 token URL。stdin 支持 `publish-v1`、`publish-v2`、`revoke-current`、`delay-detail`、`release-detail`、`expire-session`、`restore-session`、`status` 和 `quit`，可验证固定版本、迟到正文、撤回、会话恢复及确定性下载。夹具代理另有仅供浏览器故障注入的 `/__fixture/*` 控制路由；它们不是生产 API。夹具拒绝非隔离 HOME，不读真实实例、模型、聊天或业务数据。

`main-stream-steer.integration.mjs` 通过真实 broker → Pi RPC → Bernard 扩展和本机假 HTTP provider，验证追加输入后旧答案失效、取消及批准回滚不会发布。`main-parent-commentary.integration.mjs` 用真实阻塞 MCP 核对工具尚未返回时 HTTP catalog 和前台 ACP 已收到第一段。另有 `main-parent-final.integration.mjs` 回放真实工具后的原生正文，以及“保存和核对产物 → 暂存发布与最终结果引用 → 写正文”，验证正文不被重写，产物与回复同事务批准；`bernard-branch-instances.integration.mjs` 贯通多实例 Bernard-as-a-Branch 路由、并发名额隔离、非 LLM 上下文传播、跨领域协作与统一原生交互。主链路可从源码根用 `npm run test:agent-interaction` 重放；steer 回归可用 `./tests/isolated-main-streaming.sh node core/agent/tests/run-main-steer-isolated.mjs core/agent/tests/main-stream-steer.integration.mjs` 运行。该隔离执行器优先 PATH 中明确列出的已安装 Homebrew Python，不安装依赖。

首字测量应分别记录：provider 首 token、边界允许公开首字、浏览器 DOM 首次可见、批准账本提交。假 provider 的延迟不代表真实服务首字性能；浏览器验证也不等于真实模型端到端验收。

### 2026-11-18 产物与执行过程验收

- 核心既有回归 429/429、Webchat 65/65、launcher 90/90，通过；两端 TypeScript、Vite 构建与差异格式检查通过。Vite 保留主包超过 500 kB 的体积提示。
- 全量核心与 launcher 验收采用隔离 HOME/TMPDIR，移除隔离包装器额外设置的 `BERNARD_RUN_ROOT`、`BERNARD_AGENT_STATE`、`BERNARD_MEM_MEMORY_ROOT`，由各既有用例自行创建并绑定临时实例；否则包装器会覆盖用例自己的根目录。
- 实际浏览器连接自有 HTTP 服务、broker 和 SQLite，以合成 runner 验证：按事项检索、固定阅读引用、旧版保持、主动刷新、跨事项不切换、复制/下载、工具记录、定向取消、失败重试保护草稿和刷新恢复过程。真实 Pi SDK/RPC 配合本机假 provider 验证公开进度、失败工具与公开 writer。
- 原生执行器扩展回归另有 154 通过、1 跳过、3 失败。三个失败都来自独立 Codex 插件 `backend-contract.json` 对 `runtime/work-orders.ts` 的预存指纹不匹配；已对照 HEAD 核实源文件与契约文件均不是本次变更，未绕过其保护。
- 验收未使用真实模型账号、真实 IM 网络或运行实例，也未部署或重启实际实例。
