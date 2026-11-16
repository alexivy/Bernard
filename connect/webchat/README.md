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

首版没有附件上传、模型切换、会话分叉、任务控制、自动审批和事务侧栏。原生任务的本人提问仍由 main 以文字展示，可通过聊天框按原有方式回复。每条消息独立显示为气泡，AI 回复在左侧、用户消息在右侧，相邻 AI 消息不合并。AI 正文支持 CommonMark/GFM Markdown，包括标题、强调、引用、列表、任务列表、表格、链接和代码块；用户输入保留字面文本。长代码和宽表格在气泡内滚动，不执行原生 HTML；图片显示为用户可点击的链接，不自动加载外部媒体。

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
BERNARD_WEBCHAT_REPLY_PREVIEW=0
```

活动默认开启，正文预览默认关闭；缺省值不从宿主同名环境变量继承。这里仅说明源码能力，修改模板不会更新已有实例。启用正文预览应由使用者先接受下述语义，再将实例开关设为 `1`，按正常方式启动更新后的 Bernard 和 Webchat。本功能不提供网页内切换或自动重启。关闭预览即可恢复严格的先批准后显示正文；将活动也设为 `0` 可隐藏活动提示，原短请求读取继续工作。

活动由程序把已核实事件映射为固定枚举：等待处理、处理中、工具调用处理中、重试、整理上下文、运行停止、回复定稿/静默或失败。工具开始事件可能处于执行前检查，工具结束不代表业务成功；`agent_end` 不等于运行最终结束，`agent_settled` 也不等于批准或事项完成。没有可靠工具分类时不显示“检索中”等推测标签。不发送 thinking、内部 prompt、工具名称/参数/回执、重试错误原文、内部队列或后台审阅正文。

预览开启时，main 在内部工作结束后，单独调用 Bernard 自有的 `bernard_main_reply_mode(speak|silent)`。程序检查完整工具调用及其唯一批次，绑定可信 execution/输入版本；下一模型请求才开启公开写作阶段。该阶段撤下工具声明，并在 `tool_call` 硬阻断模型工具调用（包括嵌套调用）。只发布这条指定助手消息的 `text_delta`，text_end/message_end 修正草稿；其他阶段 text 和所有 thinking/toolcall 内容均不发布。阶段选择是 Bernard 新增能力，不是 Pi 内置“最终答案通道”，提示词也不是隔离机制。通常增加一次公开写作模型请求。模型未进入该阶段时，仍按既有批准流程显示完整正文。

最终还必须在 `agent_settled` 的权威 session projection 中确认同一 writer entry 未被 context_edit 废弃、仍为最后助手消息且无工具调用，才能 seal。broker 随后核对原生最终文本与 sealed 文本一致，再执行原 approve 事务；任何缺失、过期、失败或不一致均撤下草稿，不能假定 message_end 后永不修改。写作阶段遇重试或额外续跑会关闭预览，旧草稿不会重新成为正式正文；不因此重放已有工具副作用。

草稿标明“未定稿”，可替换或撤下；已看见的信息无法撤销。silent 在正文发布前关闭通道；可能构成完整 `NO_REPLY` 的分片前缀先暂存，完整 sentinel 不作为正文显示。但如果后续权威修正把此前普通文字改成 NO_REPLY，或执行/批准后来失败，先前可见内容仍无法收回。需要绝对禁止任何最终未批准正文提前外露时，保持预览关闭。公开写作边界隔离阶段与事件类型，不对模型在普通文字中复述资料提供内容保密证明。

### 自有传输协议

conversation v1 hello 可增加 `stream: "main.v1"`，仅 broker 已配置的可信 catalog Webchat 路由接受，原 deferred 受理和非本渠道行为保持原样。原生事件不直接通过该旁路。主扩展使用本机、带 execution capability 的 `main_stream` 私有操作发布阶段事件；能力不发给浏览器。

Webchat 新增 `GET /api/events`，复用同源 Host/Origin 与 HttpOnly Cookie 鉴权，拒绝查询参数。SSE `main` 事件为固定字段白名单：

- `stream.snapshot` / `stream.unavailable`：恢复或清除全部临时显示。
- `run.state`、`reply.start`、`reply.delta`、`reply.replace`、`reply.invalidate`、`reply.commit`。
- 身份：`request_id`、`execution_id`、`runtime_epoch`、递增 `seq`、`input_version`、`body_version`、`message_id`；正文事件另有受限 `text`。

开启 main steer 时，同可信渠道滚动 20 秒追加由既有 `MainSteer` 账本提供 execution、runtime epoch 和输入版本。受理追加即撤下旧草稿并拒绝旧版本发布；追加真正进入 provider context 后，才刷新本地权限版本并允许重新单独选择 speak/silent。恢复私有工具发生在续跑边界，工具使用仍须通过当前版本检查；公开阶段继续硬阻断工具。最终须同时通过 steer 的版本/消费/封口校验与公开 writer 的 settled projection 校验。silent 的发布结果可归一化为 NO_REPLY，但原生答案仍独立交给 steer 校验，不能用归一化文本替代原生证据。未启用 steer 时版本为 1。新请求用独立 execution，晚到旧回调不能污染新请求。撤稿无法撤销工具副作用、已批准投递或已受理交办。

每次订阅发送当前快照，随后按 seq 接增量；重复丢弃、缺口重连取快照，broker 重启产生新 epoch。只在内存保留当前一条有界公开投影（正文上限 128000 UTF-16 单位），完成后清除正文，不保存原始事件、增量日志或额外聊天档案。没有独立重放队列或数据库；过期草稿不会由旧事件复活。允许公开的正文首段立即发布，后续约 50ms 合并并在块/消息结束校准。

Webchat 保持一条上游连接，标签页各自订阅，无执行所有权；标签页关闭不取消 main。每个 Cookie 最多 8 条 SSE，15 秒心跳检查过期；注销和服务关闭清理订阅。Unix/SSE 写入积压超过 256 KiB 时断开慢连接，通过快照恢复；单帧另受现有 1 MiB 接收上限约束。掉线时清除临时草稿，保留轮询；最终批准正文以 catalog 为唯一真相源，commit 触发补读，丢失 commit 仍由原批准分页恢复。预览不写 sessionStorage。

订阅前、转发事件和心跳时重新核验配置/来源身份及只读账本路径；来源被替换或失效时关闭流，不继续发送缓存草稿。短请求读取失败也清除浏览器临时预览，正式已批准消息仍走原恢复流程。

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
