# Bernard Observer 0.1.0

侧载的本机只读观察台。菜单依次为 Main、Router、Branch、当前记忆，默认进入 Main。查看 Pi、Codex、Claude Code branch 的原生历史，包括文字、可用的思考块、工具参数与结果、错误和压缩边界；Main 和 Router 视图查看请求归属、内部消息、逐次 Router 执行、唯一 main 处理与实际交付的关联；当前记忆查看 Bernard-mem 当前知识、笔记和 Topic。观察台独立启动，不进入 broker 的调度和交付链路。

## 启动

源码已通过根 `install.sh` 安装依赖后，在源码目录执行：

```sh
npm run observer -- --root /absolute/bernard-run-directory
```

也可从任意目录用绝对源码路径启动：

```sh
node /absolute/Bernard/connect/observer/bin/observer.mjs --root /absolute/bernard-run-directory --port 9830
```

`--root` 必须明确指向已有实例运行根。观察台品牌始终为 `Bernard`，`Observer` 是独立模块名，规范化实例显示名作为次要实例标识；页面标题按 `Bernard Observer — <实例显示名>` 排列。观察台只从该实例 `config/.env` 读取 `BERNARD_OBSERVER_TOKEN`、`BERNARD_OBSERVER_PORT`（默认9830，`--port` 优先）和可选 `BERNARD_OBSERVER_ORIGIN`，并从 launcher 生成的 `.bernard/config/instance.json` 读取规范化实例显示名；不读取其他模型配置、不修改账本或启动模型。显示投影缺失的旧实例使用 `Hybrid Super Agent`，配置过新值后先执行 `start.sh --prepare`，再重启 Observer。进程仍只监听 `127.0.0.1`。访问码由 `start.sh --init` 新建配置时生成，观察台不生成或改写配置。`config/.env` 须为当前用户所有的普通文件、权限不对组和其他用户开放、无软/硬链接，配置目录不可由组或其他用户写入。访问码缺失、格式无效（须为24–256个非空白ASCII字符）、端口或发布地址无效时拒绝启动，不关闭认证。旧版 `config/observer.json` 不再读取。

监听成功并取得实际端口后，Observer 生成一份不可变 endpoint policy。启动输出、同源 bootstrap、浏览器 API base、Cookie Path、Host 校验和诊断 generation 全部引用这份 policy；API 与 Cookie 路径包含每次启动的新 generation，旧标签页和另一实例的 Cookie 不能落入新实例。页面先读取不含秘密的 `/bootstrap.js`，校验 generation 和相对 API base 的结构，再发起认证或数据请求；不再用页面端口自行拼 API 路径，也不以 `location.origin` 与 advertised origin 的精确相等作为登录条件。

`BERNARD_OBSERVER_ORIGIN` 留空时 advertised origin 是 `http://127.0.0.1:<实际监听端口>`。如确需可信的本机端口映射，可显式填写例如 `http://localhost:19830`；只接受带端口的 `http` 回环 authority，不能含 credentials、path、query 或 fragment。`localhost` 与 `127.0.0.1` 只有显式配置时才会切换，IPv6 仅在服务实际监听 `::1` 时允许。映射允许代理保留 advertised Host 或将 Host 严格改写为实际监听 authority，但不会读取或信任 `Forwarded`、`X-Forwarded-*`，也不会扩大监听地址。请求 `Host` 仍须精确匹配实际监听或显式映射的 authority。

在本机交互终端前台执行 `start.sh --with-ui` 时，Observer 成功监听后会向该终端打印带 `#token=…` 的回环登录链接，不写入应用日志。后台、重定向、管道、无法确认前台终端或独立实例 CLI 只打印无访问码的地址和手动提示；请在本机私密查看 `config/.env`，将 `BERNARD_OBSERVER_TOKEN` 填入页面连接表单。

Observer 保留地址栏片段。刷新时优先使用有效会话 Cookie；没有有效会话时，页面尝试用片段中的访问码登录一次，失败则提示手动连接。访问码不进入请求地址或浏览器存储，只在同源认证请求的 Authorization 头中发送。复制完整 URL、截图、浏览器记录和书签可能泄露访问码。点击“断开”终止当前会话，但刷新仍含有效片段的地址会重新登录。

Observer 不复用 Webchat、原版 Web 或 broker 的凭据。浏览器会话最多有效 24 小时，重启 Observer 后失效；重启本身不更换访问码。程序化只读请求仍使用 Bearer 访问码。手动轮换只需修改 Observer 自己的配置值并重启 Observer。`--demo` 仍使用内存临时访问码，不读写实例配置。

Origin 仅用于脱敏诊断：与 advertised origin 的 scheme、hostname 或 port 不同，以及 Safari 可能发送的缺失或 `null` Origin，都不阻断本机登录。安全边界由仅监听回环、严格 Host allowlist、浏览器 API 必需的 `X-Bernard-Observer` 非简单请求头、明确 `Sec-Fetch-Site: cross-site` 拒绝、无 CORS 放行、独立访问码、SameSite Cookie、generation API 路径和只读路由共同承担。若收到 403，请按页面所示原因检查 Host、endpoint generation、浏览器标记或明确的跨站来源。来源拒绝诊断只含随机 request id、endpoint generation、受控的方法／阶段／原因、Host／Origin 分类、scheme／hostname／port mismatch 位图和受控的 Fetch-Site 分类；不记录 URL、Host／Origin 原文、query／fragment、Cookie、Authorization、访问码、消息或附件。复测请使用原先失败的浏览器和入口；不要分享登录链接或网络抓包。

预览合成数据，不连接实例：

```sh
npm run observer -- --demo
```

## 主题与角色配色

右上角“深色模式”按钮切换明暗，选择保存在浏览器本地 `bernard-observer-theme`，刷新后恢复；不写入运行实例配置。首次访问或偏好值无效时采用系统明暗偏好，无法读取系统偏好则默认浅色。浏览器禁止本地存储时仍可切换，但刷新后不保证保留。主题脚本在样式加载前应用偏好，登录页及分支、Broker / Router、Main、记忆视图共用主题。

Main 使用柔和绿色，Router 使用柔和蓝色，Branch 使用低饱和柔和紫色。角色通过文字标签、标记和少量选中底色/边框表示；普通请求、内部消息及无法识别的角色用中性色，不按消息正文推测角色。关联节点依据已有精确关联类型配色，原生会话节点依据所属执行角色配色；失败/错误提示独立于角色颜色，选中项仍有侧边标记和 `aria-pressed`。

此 UI 更新无需额外构建，也无需重启 Bernard 主实例；需从含修改的源码目录重启 Observer，再打开新启动地址。仅重启另一源码目录的 Observer 不会加载 worktree 改动。

## 页面与读取限制

| 范围 | 读取限制 |
| --- | --- |
| 任务列表 | 每页最多 20 项；支持执行器、状态和关键词筛选 |
| Router / Main 列表及详情分区 | 列表每页最多 20 项；详情每次读取 20 项，向上滚动加载历史；筛选只查询 ID、类型、状态等轻量元数据 |
| 原生过程列表 | 每次最多 30 项；默认读取最新一批并滚到底部，向上滚动加载历史；Branch 类型支持复选，默认“输入、助手”，筛选作用于已加载记录 |
| 默认预览 | 每项最多 600 字符，不加载详情正文或媒体 |
| 展开详情 | 点击后单独请求，单项最多 16000 字符；分支过程最多同时展开 3 项，Broker / Router / Main 只保留单项正文，展开下一项即替换 |
| 后端响应 | 每次最多 512 KiB；原生读取最多 1 项并发，不堆积读取队列 |

左侧列表保留分页，右侧详情不显示上一页／下一页。时间线按从旧到新排列，首次位于最新记录，向上滚动时保留阅读位置。每 5 秒检查已保存的新记录；阅读历史时保持位置并显示向下按钮，点击连续接续到最新记录后滚到底部。跨越多批的新记录会逐批接续，不直接跳过中间记录。切换视图、运行记录或分区会取消当前读取并清空已展开的内容；断开或访问码失效时清空已展示正文。长行换行显示；工具和消息只作为文本展示，不执行原文 HTML，不加载内联图片、音频或 Base64。截断内容会标记，不提供无上限全文展开或文件下载。

页面读取的是已保存的原生过程。原生工具仍在运行时，尚未落盘的增量可能不可见。刷新不会启动、恢复或重新执行任务；它与 token 级实时事件流不同。

Branch 的“跟随已保存过程”默认开启，展开详情、读取未完成或标签页隐藏时暂停。任务列表的自动刷新单独控制。Branch 独立页与 Main 右侧的 Branch 详情共用类型复选，可同时查看输入、助手、思考、工具和系统；全部取消时提示选择类型。

后台自动刷新保留已有列表、详情和阅读位置，只更新变化的记录，不显示整区加载占位或反复禁用控件。Main / Router 列表及右侧详情每 5 秒检查已保存记录；查询关键词和状态以点击“筛选”时为准，输入中的条件不会随轮询提前应用。正文展开时暂停右侧内容轮询。

## Broker / Router / Main（只读）

Router 默认展示 Router 执行，可切换普通请求和内部消息；Main 查看唯一 main 对各轮输入及后台消息的处理。Main 左侧事件来源使用单选，默认“用户发起”，可切换“后台审阅”“其他回复／交付”及“全部事件”。用户轮次完成后即使转为回复／交付记录，仍按已保存的 prompt 标记或同 ID 用户执行上下文归入用户发起；未知来源仅在全部事件中显示。

Router 左侧的“拓扑”展示当前实例接入的领域 Bernard 分支实例，节点显示 ID 和完整职责范围。打开或点击“刷新拓扑”时查询 broker 当前的分支实例清单及上级接入状态；无法连接 broker 时，回退展示已投影的 `.bernard/agent/branch-instances.json`，页面会标明当前状态。接口为 `GET /api/router-topology`。

Main 左侧选轮次，中间显示该轮 Main → Router → Branch 及后续返回链路，右侧显示所选节点详情；点击节点保留当前轮次和链路图。中栏默认收窄，右上角“全屏”将链路铺满页面视口；点击“退出全屏”或按 Esc 返回，保留当前轮次、选中节点和原阅读位置。箭头每次展开后三层，宽层分批读取。任务节点按修订区分，历史修订缺少可读取的原生会话时明确提示，不以当前修订代替。多次 Router 执行无法明确归因同一结果时显示关联缺口。图只根据现有精确 ID、修订和接收记录关联，不通过标题、时间邻近或当前最新会话推测。模型处理完成与外部交付分别显示，处理状态不能作为消息已送达的证据。Main 处理概况只在保存了非空错误时展示“处理错误”。

列表来源筛选使用 Observer 自有只读接口 `GET /api/flows?kind=main&source=user|review|reply`，省略或空值表示全部；分页游标绑定来源与其他已应用条件。该投影读取现有账本，不要求 broker 增加接口或改变架构。

图接口为 `GET /api/flows/main/:id/graph?cursor=…`。每次最多 80 节点／160 边，首次至三层，后续扩展三层；全图读取上限为 480 节点／960 边／30 层。续读游标绑定当前轮次与已读取拓扑，拓扑改变时提示刷新。只新增 Observer 只读投影，不要求 Bernard 新增字段或改动调度。

列表关键词只匹配记录 ID、类型及状态等轻量元数据，不检索消息正文；正文从详情按需读取。内部消息可查看路由错误、尝试次数、下次重试时间及接收确认，Main 可查看输入、原生执行状态、交付决定与进度。

已关联原生会话的 Router 与 Main 记录可查看“会话过程”，展示可用文字、思考与工具记录。Router 使用该次执行绑定的会话；Main 限定到该条处理记录对应的单个原生轮次，不把唯一 main 的整段历史或后续轮次混入当前记录。无法确认会话或轮次边界时显示缺口，不使用最新 Router 会话代替历史执行。

逐次关联复用 `ExecutionContext`，在现有 `execution_contexts` 追加 `session_file`、`parent_context_id`、`source_route_id`、`source_message_id`、`run_status`、`ended`、`error` 字段。Router 每次执行有独立的内部 `mode=router` 上下文，以父上下文和来源 ID 关联；Main 沿用原有上下文的 `id`、`session_id`、`turn_id`，不另建观察记录。Router 的执行记录不改变授权：工具仍依据原始调用方上下文校验，不向 Router 传递调用方 token。

Router 计划校验尝试从该次 Pi 原生会话的 `tada_route` 调用与结果只读解析，不另存尝试表。列表开始时间使用上下文的 `created`，不表示精确的模型启动时间或独立计时。Observer 只读已有字段，不建表、不迁移或回填历史；此前试验性的观察表不读取、不迁移、不删除，也不保留兼容读取。旧上下文缺少扩展字段时，Router 执行视图会明确显示缺口，其他已有请求、内部消息、任务与交付信息仍可查看。左侧列表及右侧详情自动检查新内容，关联图通过刷新按钮重新读取；没有重试、任务控制或编辑入口。

只更新 Observer 时，重启观察台并刷新页面即可使用新 UI。若要开始记录扩展的执行上下文字段，需由使用者自行更新并重启 Bernard，使用新 core 后才生效；仅重启 Observer 不会让旧 core 产生这些记录。本次源码工作不部署或重启任何实际实例。

## 当前记忆（只读）

顶部选择“当前记忆”，通过 `@bernard/mem/catalog` 读取选定记忆根 `memory.sqlite` 的当前 Knowledge／Notebook。默认根是实例 `Bernard/`；若 launcher 或其他客户端选择了共用根，独立启动 Observer 也须显式传入同一绝对路径，例如：

```sh
BERNARD_MEM_MEMORY_ROOT=/absolute/shared-memory npm run observer -- --root /absolute/bernard-run-directory
```

Observer 不从实例 `.env` 读取这一记忆变量；程序化服务工厂亦可显式提供 memoryRoot。任务和原生会话仍从 `--root` 所选实例读取，不随共享记忆根改变。列表只加载编号、标题、简介、Topic、修订号和更新时间，每页最多 20 条；正文点击后单独读取，每段最多 16000 字符，向下滚动接续正文，也可点击继续读取。页面只保留相邻 10 段，向上滚动会重新读取已释放的前段。文档从开头阅读，emoji 不会在分段边界被拆散。

可按类型和元数据关键词筛选；关键词匹配编号、标题、简介与 Topic，不搜索正文。Topic 条件支持精确标签及布尔组合：

```text
system#bernard & (work#implementation | work#design-review) & !work#testing
```

`&` 表示且，`|` 表示或，`!` 表示非；优先级为非、且、或，可用括号调整，也可输入 `AND`、`OR`、`NOT`。Topic 名称按完整名称精确匹配。表达式最多 1024 字符、64 个标签或操作符、8 层括号。“浏览 Topic”默认展开，分页列出已有标签及介绍；点击标签将其以“且”加入条件并立即召回。

记忆库尚未生成时显示“未就绪”，刷新可重新检查；不会创建库、迁移结构或生成 Markdown。SQLite 是记忆唯一真源，Markdown 仅通过独立 CLI 显式导出，不再自动投影。读取的是当前文档，分页期间文档更新时提示重新读取。没有编辑、保存、恢复或删除入口，不读取聊天来源正文、历史修订或会话检查点。切换视图或断开连接会释放已展示的正文；记忆视图不自动轮询，隐藏的分支视图也暂停轮询。

## 记忆管理与观测边界

本轮管理方案复用当前只读页，没有新建 GUI 编辑、事项或资产管理页。需要编辑时，在源码和公共库已构建的前提下使用独立 CLI 显式导出 JSON，在自己的 GUI 编辑器修改后通过公共 remember 保存；不要直接改数据库：

```sh
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs export note-id \
  --root /absolute/shared-memory --entity knowledge --output /absolute/exports/note.json
# 在 GUI 编辑器中编辑 note.json，保留完整实体字段。
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs save \
  --root /absolute/shared-memory --file /absolute/exports/note.json --request-id human-edit-001
```

同一 request-id 用于同一次完整写入重试；后续不同编辑用新 ID。CLI 默认 actor 为 human，人类查看或导出不计入 AI 正文读取。`stats` 的 AI `body_returned` 仅表示工具向 AI 返回过正文，与 `metadata_hit` 分开，不能证明模型理解或采纳；`events` 不存正文。Observer 的 catalog 是纯只读，不写这些观测，页面浏览不能补充或充当 AI 使用证据。这是明确的观测缺口，不应把无事件解释为从未读取；当前页也不是 stats/events 或 Hook 注入状态面板。其他公共只读接入返回的 `observation.recorded:false` / `reason:read_only` 应向操作者展示，不为计数改成可写连接。

## 数据边界

- 从实例 `.bernard/agent/tasks.sqlite` 读取任务元数据和既有执行器绑定，使用独立 SQLite 只读连接，不调用 `TaskStore` 或恢复逻辑。
- 当前记忆使用公共 `@bernard/mem/catalog` 的单独 SQLite 只读连接查询显式记忆根下的 `memory.sqlite`，不实例化可写的 `MemoryStore`，不扫描旧 CSV、外部参考根或 Markdown。
- Pi 按任务绑定的 v3 JSONL 文件解析当前有效会话链；Codex 使用原版 App Server 的历史分页接口；Claude Code 使用官方 SDK 的历史读取接口。两种原生客户端都限定在该实例的私有配置根，不回退到日常客户端。
- Codex 需要 PATH 中可用的原版 CLI。Claude 的读取 helper 使用根目录固定安装的 SDK，不需要启动一个 Claude 模型会话。
- 不提供 WebSocket、任务控制、聊天输入、模型设置、审批、重试投递等接口；观察台访问码独立于 broker/Connect 的管理凭证。
- 不复制历史到 Bernard-mem，不生成完整会话归档。只使用内存内有限数据；超出读取预算、文件缺失、结构不支持或读取超时时显示明确错误。
- Broker / Router / Main 使用同一任务账本中的既有业务记录与 `execution_contexts` 执行引用，按明确关联读取相应 Pi 原生范围。没有记录的历史链路不会自动重建；独立复盘会话不在当前页面范围。

真实运行数据保持在实例所在设备。本地开发和自动化验收只使用合成记录；本次实现不包含部署、访问手机实例或将其数据导出到电脑。

## 验证

```sh
npm run test:observer
# 原版 Codex + 本机合成模型的隔离历史读取验证，要求 PATH 中有 Codex CLI：
npm run test:observer-native
```

`test:observer` 在显式提供 `BERNARD_TEST_CHROME`（或源码 `.build/test-browsers/chromium/` 中存在项目隔离 Chromium）及 Python PTY 支持时，还会让真实 Observer CLI 在 PTY 中启动，消费其实际打印 URL，由真实 Chromium 原样打开并验证登录、status、刷新 Cookie 恢复和退出。浏览器始终使用全新临时 `user-data-dir`、basic password store 与 mock keychain，禁用代理和后台联网，结束后终止整个测试进程组并清理临时 profile；不会自动选择系统默认 Chrome。缺少这些宿主能力时该项明确跳过，不替代平台实机验收。

测试在临时目录创建合成账本与会话。实际执行范围记于根目录 `docs/REVIEW.md`；本组件版本不替代整个 Bernard 的包版本。

2026-11-04 本轮执行 `npm run test:observer`，102 项合成测试通过，另通过前端 JavaScript 语法与 diff 检查。新增验证覆盖 Main 来源分类及分页绑定、真实错误保留、复选默认值与组合、延迟轮询中的控件和 DOM 稳定性、滚动位置、全屏退出与视图切换清理；未追加浏览器视觉验收或操作真实实例。
