# Bernard 组件分类与第三方改动

## 当前默认接入

原版 pi-connect 的固定提交、下载地址及 SHA-256 由 `core/config/pi-connect.json` 声明，安装到源码忽略目录 `.build/dependencies/`，构建 `.build/bin/pi-connect`。其 `cmd` 配置启动 `core/agent/bin/pi-connect-adapter.mjs`，由 broker 包适配 Pi RPC 与通用会话协议，连接已有 broker 和唯一 main。后台审阅后的文字与附件调用原版 Unix socket `/send`。Router、branch、A2A 不改道。当前支持配置的原版 IM + Web，统一接入向导覆盖全部 13 种 IM；Web 使用原版页面，监听接口与专属定制差异见 DEPLOYMENT.md。

`connect/bridge/`、`connect/pi-rpc/` 及 3 个仅转发旧分叉的 Termux 启动包装已按用户明确授权删除。当前 `connect/` 保留 A2A、Codex 和 Claude Code 适配。旧 `main_rpc` 入口也已删除，适配器统一走 broker 的通用会话协议。

旧 Python Core（`core/runtime/`）已整体删除，统一启动只运行 broker 与 pcon，不再加载 Core 扩展或创建 C/J。来源使用现有 broker 的原生会话/轮次字段，表达与交付规则位于 `core/agent/docs/voice.md` 和 `output-policy.md`。原版 A2A 与 Subagents 保留。

当前准入使用自有 `runtime/admission.ts` / `admission-store.ts` 的操作明细，旧批次 JSON 表仅保留核对。循环保护依赖固定原版 `pi-death-loop-guard@0.1.2`，自有 `core/extensions/loop-guard.ts` 仅负责配置及公开加载；原两批失败保护已替换。下方历史分类不代表这些旧实现仍启用。

broker 当前通过通用 `ExecutorRegistry` 接入 Pi、按需加载的原生 Codex、Claude Code，以及作为普通执行器接入的领域 Bernard 实例（`bernard:<id>`，`consumesLocalSlot=false` 不占上级本地并发名额）。任务生命周期、团队消息、阶段报告、来源和接收 ACK 归 broker；原生会话引用与 receipt 对公共核心是不透明值。已有执行器／会话绑定不随默认配置改变，无确定接收证据时保留待核对，不能自动重投。

`connect/observer/` 是可选侧载观察台，独立读取任务账本元数据、Pi 原生会话及 Codex/Claude 官方历史接口。监听成功后由单一不可变 endpoint policy 统一启动 URL、bootstrap、generation API/Cookie 路径和严格 Host 校验；Origin 仅形成脱敏诊断分类，不以 advertised authority 精确相等作为准入条件。可选 advertised mapping 仅限显式回环 HTTP authority，不信任转发头，也不增加 WebSocket 或控制入口。浏览器侧安全边界另含回环监听、非简单自定义头、明确 cross-site Fetch Metadata 拒绝、无 CORS 放行、独立 token、SameSite Cookie、generation 路径和只读 API。`flow-catalog.mjs` 提供 Broker / Router / Main 记录与按精确 ID 连接的详情分区，列表只筛选 ID、类型和状态等轻量元数据，不检索正文。Main 原生过程限定在对应单个处理轮次，不以最新 Router 会话补历史；模型处理完成与实际外部交付分别记录。`memory-catalog.mjs` 将 Observer 响应适配到独立 `@bernard/mem/catalog` 只读 API，由公共包统一维护分页、正文分段和布尔 Topic 查询；缺省读实例 `Bernard/memory.sqlite`，可显式选同一共享根，不再由 Observer 自行维护记忆 SQL。

`connect/webchat/` 是独立 assistant-ui 聊天入口。Node 本机服务负责独立登录、现有 conversation 提交和重连；`catalog.mjs` 只读 Web 来源的用户输入和 main 已批准正文，双水位游标恢复晚到回复。输入沿用发送方 UUID，broker 仅增加编号幂等及会话读流断开容错，不改变唯一 main、Router 或任务调度。前端固定依赖由根 npm workspace 安装，构建到源码 `.build/webchat/`；启动与 Observer 分开，不修改原版 Connect，也不改变其外部交付状态。

执行关联复用 `ExecutionContext`：现有 `execution_contexts` 追加 `session_file`、`parent_context_id`、`source_route_id`、`source_message_id`、`run_status`、`ended`、`error`。Router 以内部 `mode=router` 记录独立执行并关联父上下文和来源；Main 复用原上下文的 `id`、`session_id`、`turn_id`。授权仍依据原始调用方上下文，不向 Router 传递调用方 token。Router 校验尝试由对应 Pi 会话的 `tada_route` 调用及结果只读解析，不落新表；开始时间使用上下文 `created`，不是精确模型启动计时。旧字段或关联缺失会明确提示 Router 执行缺口，其他原有业务信息仍可读取。Observer 不建表、不迁移或回填；不读取、迁移或删除此前试验性观察表，不保留其兼容入口。

观察台列表及分区每页 20 项、原生过程每页 30 条、预览最多 600 字符，正文按需最多 16000 字符；Broker / Router / Main 单项正文替换且只手动刷新，分支过程最多同时展开 3 项。它不参与 broker 的任务、路由或交付，不写记忆，不提供控制入口，也不修改原版 Connect Web。更新 UI 仅需重启 Observer；新增运行关联须使用者自行更新并重启 Bernard 后开始记录，当前工作不部署或重启实际实例。功能边界和启动命令见其 README。

无生产入口的旧 `runtime/branch-replies.ts` 答复队列及 main／执行器配套接口已删除，内部答复统一使用 `team_deliveries → acceptDelivery`。已迁移投递的原生接收证据仍可核对，不恢复旧队列或发送流程。

以下为本轮现行组件索引；`lib/`、`mcp/`、`hooks/` 条目相对于 `connect/codex/plugins/bernard-codex/`，其余路径相对于仓库根。后文删除前快照的旧职责和比较事实仍保留：

| 文件或范围 | 当前职责 | 边界 |
| --- | --- | --- |
| `core/bernard-mem/` | Git submodule；独立 `@bernard/mem` 的 SQLite、事项记忆、资产文件及索引、Topic 查询、公共工具和观测 | Node ≥22.19，TS 编译 dist JS + 声明；不启动 broker、不调度任务、不内置 LLM |
| `core/bernard-mem/bin/bernard-mem.mjs`、`adapters/`（含 `adapters/harnesses/`） | 独立 CLI、Pi 扩展、通用 MCP，以及按 harness 垂直切分的 Codex / Claude Code / Antigravity 原生 Hook 与配置/插件导出 | 显式绝对 root；各 harness 适配彼此隔离；不写全局配置或 Hook 信任，不将 MCP 连通视为注入证明 |
| `core/agent/src/bernard-mem/`、`core/extensions/bernard-mem.ts` | Bernard 宿主的公共记忆工具、规则装配、来源引用与分支复盘适配 | 不再自维护第二套 MemoryStore 或自动 Markdown 投影；上下文管理仍归宿主 |
| `core/agent/bin/bernard-mem-pi.mjs` | 原 Pi launcher 改名后的包装入口 | 会启动 Pi；不同于独立记忆 CLI |
| `core/agent/runtime/executors.ts` | 执行器注册、延迟加载、任务绑定、原生选项授权解析、领域 Bernard 实例发现及 receipt 分发 | 通用 resolver 接收宿主/任务选择与历史字段上下文；公共核心不解释原生权限语义 |
| `core/agent/runtime/branch-instance-protocol.ts`、`upstream-ingress.ts`、`bernard-branch-executor.ts` | 领域 Bernard 实例作为普通 `branch` 执行器（`bernard:<id>`）的协议校验、同机 Unix socket 接入、跨实例非 LLM 上下文传播（`context_envelope` + `parent_fetch`）、2B 持久领域 main 会话复用及经上级 sRouter 的无限制跨领域协作 | `consumesLocalSlot=false` 不占上级并发名额；绝不直读另一实例 `.bernard/` 私有状态；下级间不直连 |
| `core/agent/runtime/team-runtime.ts`、`core/agent/runtime/branch-delivery.ts` | 共享投递队列、首次输入绑定、等待答复与同会话恢复策略，以及跨领域协作结果回传 | 已收先补 ACK；不确定、人工暂停和中断不盲重放 |
| `core/agent/runtime/branch-reports.ts`、`core/agent/runtime/execution-context.ts` | 共用报告校验、来源和问题关联、内部消息及执行关联 | Web/IM 交唯一 main 决定，模型不指定任务身份或收件人 |
| `core/agent/runtime/subagent-worker.ts` | Pi 的公开 SDK／原版 Subagents 适配及原生证据核对 | Pi 专属格式与会话操作留在适配层 |
| `lib/codex-executor.mjs`、`lib/native-model.mjs` | broker 的 Codex branch；App Server 运行、续接、steer、中止、来源与隔离复盘 | 业务能力、模型与认证由实例原生配置管理；追加 Bernard 扩展，不覆盖原生模板 |
| `connect/claude-code/lib/claude-executor.mjs`、`sdk-host.mjs`、`claude-client.mjs` | Claude Code branch 的 broker 适配、官方 SDK 子进程及协议传输 | 独立实例配置；持久输入经公开 SDK 查询确认；业务与复盘各有原生会话 |
| `connect/antigravity-cli/lib/agy-executor.mjs`、`acp-host.mjs`、`agy-client.mjs`、`hooks/pre-tool-guard.mjs` | Antigravity CLI (`agy`) branch 的 broker 适配、官方 `agy acp` 宿主进程、PreToolUse/权限护栏及转录回执核验 | 独立 `.bernard/home/.gemini` 隔离根；支持自定义 Gemini 网关与 OAuth；不依赖 `session/fork`，复盘使用独立只读 ACP 会话 |
| `core/agent/runtime/native-environment.mjs` | 原生执行器的实例路径检查、环境清理（含 `BERNARD_UPSTREAM_TOKEN` 与分支实例 token）与显式凭据变量装配 | 不回退到日常用户配置；不是文件系统沙箱 |
| `core/agent/runtime/native-execution-options.mjs`、`native-interactions.ts` | 原生运行选择的准入/版本绑定、历史显式字段，以及统一交给各级 `main` 处理的原生交互回调（`bernard_native_interaction`） | 历史键不携带授权值；字段语义由适配器校验；各实例 `main` 先行判断，无法处理时用自然语言向上级或人类说明 |
| `connect/native-form.mjs` | 原生 MCP 表单的共享 JSON Schema 校验 | 严格验证递归类型，不支持或异步 schema 不批准 |
| `lib/app-server.mjs`、`lib/codex-session.mjs` | 原版 JSONL RPC、轮次分发、公开分页 receipt、ephemeral fork 与原生压缩 | 对外使用 `codex-native://` 引用；client ID 不当作原生幂等键 |
| `lib/tool-bridge.mjs`、`lib/tool-bridge-stdio.mjs` | 自有 MCP 前端连接宿主工具 backend，兼容新线程及已有 CLI 线程 | 私有 socket／能力令牌；真实线程和阶段由宿主绑定，不整服务器预批准 |
| `lib/branch-tools.mjs`、`lib/branch-capabilities.mjs`、`lib/branch-hooks.mjs` | 公共 Bernard-mem 调用、报告、已验证工具保存、Skill/MCP 接入和公开 Hook 逻辑 | mem 走独立公共 API；业务能力依各宿主现行配置，业务 MCP 保留 annotations／原生批准，复盘由宿主另行限权 |
| `mcp/server.mjs`、`hooks/run.mjs` | 普通 Codex 插件接入 | 不是 broker 的 App Server 执行链路；不混用其 active/read-only 配置 |

Pi 通过 `config/agents.json` 分配 branch Skill/MCP；Codex/Claude 业务保留实例原生能力发现。三端的记忆统一调用独立 `@bernard/mem`，不按 AI 分库：必须配置相同绝对 root 才共享，launcher 仅在未设置 `BERNARD_MEM_MEMORY_ROOT` 时默认实例 `Bernard/`；角色私有 HOME 不决定 mem 选库。SQLite 是知识、事项记忆与资产索引唯一真源，不自动生成 Markdown 投影；旧 Markdown/CSV/Topic 参考层不再读取。共享不包含认证、权限或会话。Bernard 在原生业务线程追加内部工具和 Hook，不枚举插件缓存或重建业务 MCP。原生复盘保持独立限制，只开放记忆、文本读取和已验证工具保存，拒绝业务 MCP、报告和 restore。Pi 图片投影及其原版循环保护不因此自动适用于原生执行器。

`core/bernard-mem/` 通过 Git submodule 引用独立 Bernard-mem 仓库，使用相对地址 `../Bernard-mem.git`，不绑定本机目录。递归克隆或初始化子模块前，对应子模块提交须已发布；普通父仓库 `git archive` 不含子模块内容，须在源码分发中显式带上物化源码。安装器先校验子模块再 `build:memory`；清理不删除子模块源码和实例状态。

公共库中的事项记忆与 broker `tasks.sqlite` 任务台账分离；工具资产实际保存 files（含 Skill 辅文件），DB 保存版本、文件指纹及索引，不自动运行资产。`stats` 的 AI 正文读取仅计 `body_returned`，与 `metadata_hit`、人类读取/导出分开，不证明模型采纳。`events` 只保存操作、身份/客户端、对象/版本、范围、耗时和结果等元数据，不保存正文；纯只读不能写事件，须明确观测缺口。共同 charter 原则与 evolution-policy 原文保留，bindings 独立映射 API；MCP 可用与 Hook 实际注入/模型遵守分别核验。管理暂复用 Observer 只读展示及 CLI export JSON → GUI 编辑器 → save，不新增页面、向量服务、常驻记忆进程或内核 LLM。

本轮原生协议及合成集成验证使用未修改的 Codex 0.150.1、隔离 HOME/CODEX_HOME 和本机 Responses 服务，未调用真实模型／账号或部署实例。详细配置、接收不确定边界与复盘范围见 [部署说明](DEPLOYMENT.md)。

## 删除前快照的分类与比较记录（历史）

下文保留的旧路径和能力说明仅用于理解来源与变更，不代表这些文件仍存在或功能仍由本地分叉提供。当前运行事实以上节、DEPLOYMENT.md 和固定原版依赖清单为准。

本清单按当前源码的实际职责划分平台、接入、任务与记忆、第三方依赖，目录已按用户确认的结构迁移，本文保留细粒度职责及后续裁剪依据。文件路径均相对于仓库根目录；一个文件可能同时承担平台和业务职责，目录名不能代替职责判断。

当前第三方 Pi 插件均已外置为固定版本依赖；仓库中仍保留一个基于上游改造的消息桥，；Pi 核心补丁已移到忽略的本地 tools/legacy，不属于源码分发。原版插件安装方式以 [插件配置](PLUGINS.md) 为准。

用户现已明确只围绕原版 Pi 开发插件，不动 Pi 核心。本文描述的宿主图片补丁属于待替换历史遗留，不再应用；插件侧重编码尚未完成。Connect 仍按已确认路线作为独立消息桥硬分叉自行迭代。

## 已确认的目标目录

用户于 2026-10-27 确定：`core/` 放 Bernard 核心；`platform/<平台>/` 放对应平台依赖的插件与适配，Termux 为 `platform/termux/`；`connect/` 放 A2A、飞书、Web 页面等接入插件；根目录 `.env.template` 作为配置模板。现行目录以 README 和部署说明为准；飞书与 Web 作为 Go fork 的内部子模块随 connect/bridge 管理，不复制独立工程。

| 当前内容 | 建议目标归属 | 边界 |
| --- | --- | --- |
| 智能派单、任务存储、并发名额、broker 的通用业务逻辑 | `core/` 下的任务模块 | 接收外部消息和操作系统启动不混入任务算法 |
| Bernard-mem 知识/来源引用及规则模板 | `core/` 下的记忆与规则模块 | 框架模板可以随核心管理；真实知识库、任务库和会话是运行数据，不放进源码 |
| 通用表达、通知是否值得发送的策略 | `core/` 下的表达或通知模块 | 飞书长度/卡片、Web 展示属于 connect；领域流程由实例按需配置，不作为核心默认规则 |
| Subagents 执行适配、Codex 作为后台执行器 | `core/` 下的执行器模块 | Codex 作为执行工具属于核心执行适配；若作为独立交流入口，则对应接入部分才放 connect |
| 通用 Pi Guard、MCP SDK 加载、模型传输依赖声明 | 建议放 `core/` 下的运行支持模块 | 跨平台支持；不在仓库携带 Pi 核心补丁 |
| 开机脚本、唤醒锁、Termux cronie、LD_PRELOAD/linker64、Android 路径及原生启动兼容 | `platform/termux/` | 包含飞书或 A2A 名称的手机启动器仍是平台层；协议实现留在 connect |
| A2A 协议注册、工具可见性和请求/结果契约 | `connect/a2a/` | 原版插件使用固定版本依赖，不重新复制源码 |
| 飞书平台适配、渠道配置、卡片和投递 | `connect/feishu/` | 与平台无关的飞书协议和展示层 |
| Web 页面、聊天 API 与附件展示 | `connect/web/` | Web 可以与飞书共享会话，但不因此成为核心任务逻辑 |
| Connect 的共享消息桥、逐轮来源握手、通知协议与通用路由 | 建议放 `connect/` 的公共桥接子模块 | 当前 Go fork 同时服务 IM/Web，不应复制到每个渠道；共享 main 的状态与业务策略需与 core 明确接口 |
| 当前各包的独立测试、文档、资源与构建配置 | 优先随所属模块放置 | 不必为了 tests/docs 再建一套平行业务目录 |
| 跨模块部署、启动与校验脚本 | 平台部署归 `platform/<平台>/`；根 `tools/` 仅本地维护 | 用户已确认根 tools 不纳入代码仓；模块运行所需脚本仍随所属模块保存 |

运行模块都能按这三个主目录归类；需要例外的是仓库层辅助内容，而不是第四个业务模块：根 README/AGENTS、统一文档 `docs/`、Git 忽略规则、包管理清单和锁文件、构建/校验清单。根 `tools/` 已按用户要求设为本地辅助目录，不提交、不随源码分发。模块自己的测试可随模块保存；仅跨模块验收才需要根目录测试位置。Codex 当前作为可选接入/执行适配整体保留于 connect/codex。

`.env.template` 为统一模板；start.sh 从调用目录 config/.env 读取配置，生成 Pi/broker JSON 和 pcon TOML，再启动 Web/main。详情见 [部署说明](DEPLOYMENT.md)。真实配置及全部运行文件归调用目录，第三方依赖安装在忽略的 node_modules。

## 运行链路

绿色是你发消息的入口，橙色是你实际收到 AI 消息的出口；蓝色是 AI 处理节点，灰色是内部执行与传输。后台虚线由进展、完成或提问事件触发，不需要你再发一条消息。图中的 main 审阅仍是同一个共享 main。

```mermaid
flowchart TD
  U[你在飞书或 Web 发消息]:::input --> IN[Connect 接收并校验本轮来源]:::infra
  IN --> M[共享 main 理解与回应]:::ai
  M -->|本轮直接回复| D[Connect 按本轮来源发送]:::infra
  D --> O[你收到本轮回复]:::output
  M -->|需要后台办理时调用 tada_tasks| B[Bernard 智能派单与持久受理]:::infra
  B --> E[独立 branch 执行：Subagents 或可选 Codex]:::ai
  E -.有进展、完成或需要你补充.-> N[持久通知队列，经 Connect 交给 main]:::infra
  N -.内部事件触发，非你的新消息.-> R[同一个 main 审阅事件并组织消息]:::ai
  R --> Q{是否需要通知你}:::ai
  Q -->|不需要| SILENT[保持安静，不发消息]:::infra
  Q -->|需要| SEND[Connect 按原事项的明确路由发送]:::infra
  SEND --> LATE[你稍后收到进展、结果或待确认问题]:::output
  M -.按需检索或保存.-> T[Bernard-mem 记忆]:::infra
  E -.按需检索或保存.-> T
  classDef input fill:#dcfce7,stroke:#15803d,color:#14532d
  classDef output fill:#ffedd5,stroke:#c2410c,color:#7c2d12
  classDef ai fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
  classDef infra fill:#f3f4f6,stroke:#6b7280,color:#111827
```

两种面向你的输出是不同路径：本轮直接回复可能是讨论、答案或受理说明，不需要经过后台通知审阅；后台任务的后续消息要先经过 main 审阅，重复进度可以不发，final_only 事项不发中间进度。提交后台任务后，你可以先收到本轮回复，稍后再收到结果；两者不要求严格先后，执行与投递还受运行状态影响。你补充要求时仍从绿色入口进入，由智能派单判断更新或续办哪项任务，不能直接把新消息塞给某个 branch。

A2A 单列如下，避免把给其他 Agent 的回包误画成给你的消息：

```mermaid
flowchart LR
  A[其他 Agent 发 A2A 请求] --> P[pi-a2a 与独立 Pi 会话]
  P -->|需要执行时调用工具| B[Bernard broker 与执行分支]
  B -->|业务状态或结果| P
  P -->|A2A 协议回复| BACK[发起请求的其他 Agent 收到回包]
```

A2A 的协议回复不经过飞书桥，也不自动成为给你的飞书通知；共享事项和记忆不表示 A2A 与飞书使用同一份前台对话。Termux 是运行这些进程的一种宿主环境，不是飞书或 A2A 协议的必需条件。

## 一 Termux 与手机运行适配

| 文件或范围 | 实际作用 | 平台边界与可拆分性 |
| --- | --- | --- |
| `platform/termux/boot/00-ph-wake-lock` | 手机息屏时保持 Termux 唤醒锁 | Android/Termux 专用；可完全放入部署层 |
| `platform/termux/boot/25-phone-cronie` | 通过 Termux services 启动 crond | Termux 运维入口；业务 schedules 已删，这个通用启动器仍在，不是派单核心 |
| `platform/termux/boot/45-bernard-runtime` | 开机启动 Core 控制器 | Termux 外壳；实际 Core 功能见后文 |
| `platform/termux/boot/46-bernard-agent` | 开机启动 Bernard broker 监督器 | Termux 外壳，与任务调度算法分开 |
| `platform/termux/boot/50-pi-phone` | 开机启动接受 A2A 的 Pi 常驻进程 | 同时属于 Termux 部署和 A2A 接入 |
| `platform/termux/boot/60-pi-feishu` | 开机直接启动 Connect 服务 | 同时属于 Termux 部署和飞书接入；不调用旧飞书包装文件 |
| `platform/termux/node.cjs` | Android 经 linker64 启动 Node 时修正 process.execPath，避免子进程把 linker 当成 Node | 真正的 Android 专用兼容代码，可独立保留 |
| `platform/termux/services/broker.py` | 守护 broker，健康查询、锁、PID、重启与停止；准备 Termux Node 路径、预加载和角色环境 | 混合平台进程管理与 broker 启动；可抽出进程管理层，当前依赖 `/proc`、fcntl 和 Termux 默认路径 |
| `connect/bridge/bernard/service.py` | 检查飞书配置与本人白名单，守护 Connect 二进制 | Linux/POSIX 监督器，带手机默认目录；不是飞书协议实现，可分离启动和配置检查 |
| `connect/bridge/bernard/launch_pi.py` | 为飞书前台启动 Pi，设 front 角色，关闭该进程的 A2A 服务端，处理 LD_PRELOAD 和 Node helper | 平台启动适配，不负责飞书 API；可独立 |
| `platform/termux/bin/pi-feishu` | 转调 launch_pi.py | Termux 命令入口，可归部署层 |
| `platform/termux/bin/codex-phone` | 同步 Pi MCP 后启动原生 Codex，使用 `/system/bin/env` 绕开 Termux exec 改写 | Android Codex 启动入口，与记忆和派单分离 |
| `platform/termux/extensions/websocket.ts` | 为 Termux 配置支持请求头的 ws 实现，注册独立 Pi Guard | 混合平台 WebSocket 准备和通用保护注册；可拆成两个入口，当前已不修改 Toolkit |
| `tools/layout.py` | 只输出源码到手机目录的兼容链接、扩展和 Bernard-mem 模板部署计划 | 部署规划工具；不会创建链接、安装依赖或启动服务 |

`/proc`、fcntl、Unix socket 属于 Linux/POSIX 限制，不等于 Android 独占；带这些能力的文件迁到 macOS/Windows 仍需分别适配和验收。

## 二 飞书 IM 与 Web 接入

| 文件或范围 | 职责 | 是否仅飞书需要 |
| --- | --- | --- |
| `connect/bridge/platform/feishu/` | 飞书 SDK 连接、收消息、卡片、流式更新、附件和消息投递 | 是，属于飞书平台适配 |
| `connect/bridge/cmd/pi-connect/feishu.go`、`docs/feishu.md` | 飞书配置命令和说明 | 是 |
| `connect/bridge/agent/pi/` | 将桥接层对话转成 Pi RPC，会话、权限与流式事件交互 | 否，所有接到 Pi 的 IM/Web 可共用；不是 Android 专用 |
| `connect/bridge/core/engine.go`、`interfaces.go`、`session.go` | 通用消息处理、平台/Agent 接口、会话映射 | 否，是消息桥的通用底座 |
| `connect/bridge/core/shared_main.go` | 飞书本人入口与 Web 路由共用 main，保存共享消息/附件，生成逐轮来源控制资料 | 否，是当前单入口交互的一部分，不能当作纯飞书插件删除 |
| `connect/bridge/bernard/turn-context.ts` | 校验逐轮来源文件的权限、时效、内容哈希和允许路由，分别向 Core/Bernard 回执 | 否，是共享 main 的来源适配；可以独立作为 Pi 扩展侧 helper |
| `connect/bridge/core/main_events.go` | 持久后台事件、去重重试、main 审阅和最终投递控制 | 否，IM/Web 通知均使用；这是修改消息桥内部调度的部分 |
| `connect/bridge/bernard/transport.py` | 将后台结果按明确路由提交到本地 `/main/events`，要求确认 queued_for_main | 否，是独立通知协议客户端，可移到通用通知适配层 |
| `connect/bridge/bernard/configure.py` | 把 transport.py 的命令位置写入 Core 私有配置 | 否，是部署配置胶水，可独立 |
| `connect/bridge/bernard/extension.ts` | 注册 `/bernard-connect` 命令，查询消息桥是否可达 | 否；是我们消息桥配套的轻量 Pi 扩展，不承担飞书收发 |
| `connect/bridge/core/shared_appearance.go`、`web/src/pages/Chat/AvatarSettings.tsx` | 共享聊天界面的头像等外观设置 | Web 展示，可独立于任务与记忆 |
| `connect/bridge/web/src/pages/Chat/SharedChatView.tsx`、`core/web_manager.go` | 共享聊天展示与 Web 管理服务 | Web 接入，不是飞书必需能力；与共享 main 有接口依赖 |
| `connect/bridge/core/setup.go`、`web/src/api/setup.ts`、`web/src/pages/Projects/PlatformSetupQR.tsx` | 飞书/微信等账号接入配置与扫码向导 | 部署/账号设置 UI，不是拟人化或派单核心 |
| `connect/bridge/config/`、`core/management.go`、`core/api.go` | 配置解析、管理 HTTP API、本地 Unix HTTP API | 通用消息桥管理层；其中接入的共享 main 和事件端点不可只删前端 |
| `platform/termux/pi-services/pi_feishu_service.py` | 仅转发 Connect service.py 的旧入口 | 当前仓库无调用者，60-pi-feishu 已直接调用正式入口；外部旧脚本未核验 |

其他平台仍在 `platform/dingtalk`、`discord`、`line`、`max`、`qq`、`qqbot`、`slack`、`telegram`、`wecom`、`weibo`、`weixin`。它们不是飞书所需；可按最终接入渠道选择编译，不把“仓库中有源码”视为当前已启用。

其他可选消息桥能力：`core/cron.go` 与 `web/src/pages/Cron/CronList.tsx`（定时）；`core/heartbeat.go`（心跳）；`core/speech.go`、`tts.go`（语音）；`core/relay.go`（多机器人转发）；`core/skill.go` 和 `web/src/pages/Skills/SkillList.tsx`（技能管理）；`core/updater.go`、`npm/`、`.goreleaser.yaml`（分发更新）。这些多为上游桥接能力，不能统称为我们的二次开发。当前 Core 的架构说明仍提及已经删除的手机业务定时模块，属于待同步的旧说明。

## 三 A2A 接入与 MCP 工具加载

| 文件或依赖 | 职责 | 与其他部分的关系 |
| --- | --- | --- |
| `@bacnh85/pi-a2a@0.9.0` | A2A 客户端和可选服务端、协议任务与会话 | 原版外部 Pi 插件；不依赖飞书或 Termux，本人身份、地址和授权在私有配置中提供 |
| `platform/termux/pi-services/pi_service.py` | 开启 A2A_SERVER_ENABLED 并守护一份 Pi RPC 进程 | 手机的 A2A 服务宿主包装；协议在外部插件中，不在该脚本中 |
| `connect/a2a/a2a-client-visibility.ts` | 将现有 a2a_call/status/list/history 工具设为活动并记录就绪状态 | 独立兼容扩展，不修改 pi-a2a 源码，也不决定接入鉴权 |
| `core/extensions/mcp-sdk-loader.ts` | 使用公开工厂按实例角色加载所引用的 MCP 和 Skill | 统一 Pi 入口的能力接入，不修改 Pi/A2A，也不继承全局 MCP 配置 |
| `platform/termux/pi-services/a2a-client-visibility.ts`、`mcp-sdk-loader.ts` | 旧独立包装入口的历史实现 | 统一启动器使用 core 版本；旧独立入口不作为本次角色能力隔离的验收范围 |
| `core/agent/runtime/extension.ts` 的 a2a 分支 | 给请求关联原生会话/轮次；tada_tasks 有界等待业务结果并返回 business_completed/input_required | 属于 Bernard 的协议适配，不能把 A2A 回包与 IM 异步通知混为一条链路 |
| `core/agent/runtime/authorization.ts` | 校验现行任务来源、真实本人确认与通知归属 | 跨入口公共逻辑，不依赖旧任务账本；A2A 消息本身不能冒充本人确认 |

客户端工具可见、服务进程已启动、服务端有监听、外部已授权、业务任务实际完成是不同状态，不能从其中一个推断其他状态。

## 四 Bernard 任务管理与 Bernard-mem 记忆

`core/agent/runtime/` 主要是常驻集成模式，混有平台路径与入口适配；不能按目录名整包认定为 Termux 专用。

| 文件或范围 | 核心职责 | 分类与后续拆分边界 |
| --- | --- | --- |
| `src/store.ts` | SQLite 任务、要求版本、回执、历史和会话关联 | 任务核心 |
| `src/controller.ts` | 执行状态、排队、暂停、恢复、取消和 worker 生命周期 | 任务核心 |
| `src/router.ts`、`src/prompts.ts` | 智能派单会话、只读目录、动作选择和模型提示 | 任务核心 |
| `runtime/admission.ts` | 并发名额、持久受理、等待新 branch、回放幂等 | 任务核心，与 Termux 无必然关系 |
| `runtime/broker.ts` | 常驻 Unix socket 服务、路由和执行器组装、通知队列与投递、定时/试验入口 | 核心服务与入口组装混合；保留来源校验，已去除旧任务账本兼容 |
| `runtime/extension.ts` | Pi 前台 tada_tasks、Bernard-mem 注册、用户附件、来源与 IM/A2A 行为 | 自维护 Pi 扩展；可拆成公共工具入口、IM 适配和 A2A 适配 |
| `runtime/task-interface.ts` | submit/query/read 契约、输入解析、回执 ID、工具失败保护 | 只接受现行任务/回执读取，不再兼容旧 J/C 任务 |
| `runtime/subagent-worker.ts`、`subagent-status.ts` | 把 Bernard 任务绑定到上游 AgentManager；关联会话、续办、结果、提问与进展 | 我们对原版 Subagents 的独立适配层，不是修改第三方插件源码 |
| `runtime/subagent-package.ts` | 校验外部 Subagents 安装位置、包名、版本和入口 | 部署/依赖定位，可留在适配层 |
| `core/dependencies/toolkit-package.ts` | 校验原版 Toolkit 的固定版本和 WebSocket 扩展位置 | 部署/依赖定位，不是模型传输实现 |
| `runtime/broker-client.ts`、`task-origins.ts` | broker socket 客户端、来源表和 OriginController | `OriginController` 是当前 BranchController 的父类；不再调用 Core，只保存现行任务来源 |
| `src/bernard.ts`、`src/index.ts`、`src/worker.ts`、`bin/` | 独立 CLI/SDK 模式及其前台和 worker | 另一套可独立使用的入口；不能与常驻 phone broker 重复启动 |
| `src/config.ts` | 独立入口的模型、目录、并发和预算配置 | 通用配置，部分模型设置来自历史 TADA 命名 |
| `src/capabilities.ts`、`capabilities-extension.ts`、`bin/check-capabilities.mjs` | 角色 Skill/MCP 引用校验、公开 Pi 加载与模型目录过滤 | 实例定义位于 config/agents.json、config/mcp.json；Skill 使用路径引用；仅 Pi 四角色，Codex 暂缓 |
| `core/bernard-mem/src/`（相对仓库根） | 共享知识、事项、工具资产、修订、索引及观测，SQLite 唯一真源 | 独立 Git 子模块与公共包；Markdown 仅显式导出 |
| `src/bernard-mem/index.ts` | bernard_mem_memory/context 两工具（context 仅报告记忆与复盘状态）、来源指纹与会话引用、规则注入 | 自维护 Pi 记忆扩展；不按业务工具名称特判，不归档聊天或工具原文 |
| `src/main-context/` | 唯一 main 的后台摘要检查点、按窗口比例的压缩预算与 bernard_main_context 工具 | 上下文核心，不属于 Bernard-mem；不等于 Toolkit 的远程压缩 |
| `src/bernard-mem/legacy-worklog.ts` | 读取旧 CSV 工作记录作为参考 | 旧数据兼容，不写旧 CSV |
| `docs/VISION.md`、`docs/CONTEXT.md` | 产品理念和上下文设计 | 核心设计资料，不是运行服务 |

## 五 旧 Core（删除前快照）

本节记录删除前职责，表中旧文件现已删除。仍需使用的表达/交付规则已迁至 `core/agent/docs/`；来源直接进入 broker，不再加载旧 Core 扩展。

| 文件 | 职责 | 归属判断 |
| --- | --- | --- |
| `core/runtime/runtime/phonepi-jobs.ts` | 前台工具约束、表达规则注入、当前来源状态摘要与来源确认；启用配置控制是否工作 | 自维护 Pi 扩展，当前仍被注册；不再向 main 注入旧任务目录或旧任务续办提示 |
| `runtime/voice.md`、`output-policy.md` | 删除前包含自然表达、结果交付、飞书消息篇幅和领域规则 | 现行通用表达/交付规则在 `core/agent/docs/`，领域定制已移除 |
| `runtime/cases.py` | 共享事项、来源关联、归属和授权确认 | 跨飞书/A2A 的兼容接口；仍被现行集成引用 |
| `runtime/daemon.py` | 旧持久 FIFO、RPC API、事项存储和通知机制 | 旧执行器仍有源码；当前 service.py 传 BERNARD_LEGACY_READ_ONLY，使旧 worker 循环不执行；不表示所有 API 都变成只读 |
| `runtime/service.py`、`control.py` | Core 进程守护和启停配置 | 平台/部署层，含 Linux/POSIX 假设 |
| `runtime/memory.py` | 旧工坊查询及 add/update 包装 | 历史适配；现行 Bernard-mem 工具与 CSV 只读参考已取代主要入口，不能当新记忆核心 |
| `runtime/wait-job.mjs` | 旧任务等待帮助函数，被旧报告工具使用 | 旧执行兼容 |

## 六 Codex 适配

`connect/codex/` 是我们给 Codex 接 Bernard 的适配，不是 Pi 插件，也不是修改 Codex CLI 源码。

| 范围 | 作用 | 平台/业务混合点 |
| --- | --- | --- |
| `.agents/plugins/marketplace.json`、`plugins/bernard-codex/package.json` | Codex 本地插件目录和元信息 | Codex 集成 |
| `mcp/server.mjs`、`lib/tools.mjs`、`socket.mjs` | 向 Codex 提供 tada_tasks 与 Bernard-mem 工具，连接现有 broker | 通用任务/记忆桥 |
| `lib/backend.mjs`、`backend-contract.json` | 校验 Bernard 版本与关键接口文件哈希 | 兼容性约束，不修改第三方运行时 |
| `hooks/run.mjs`、`lib/context.mjs` | 通用来源指纹与会话引用、上下文与权限适配 | 所有工具使用同一记录方式，保留凭据过滤和成功状态检查 |
| `bin/sync-pi-mcp.py`、`pi-mcp-stdio.py`、`instance-mcp-stdio.mjs` | 独立 Pi MCP 配置派生、stdio 命令环境桥接与实例 `config/mcp.json`（含 HTTP/OAuth 与 Stdio）通用桥接 | 无预置领域工具名单或逐工具预批准；App Server 执行器不自动运行同步脚本 |
| `lib/codex-worker.mjs`、`lib/mcp-sync.mjs`（已删除） | 旧 exec worker 及工具范围适配 | 无现行入口；已由 App Server 执行器接管 |
| `lib/request-relay.mjs`（已删除） | 旧 Codex HTTP/WS 转发与字节限制 | 当前 Codex 直接使用实例原生模型连接，不保留此链路 |

## 七 网上插件与修改清单

### 当前作为原版依赖使用

| 上游组件 | 当前版本 | 二次修改情况 | 我们保留的适配 |
| --- | --- | --- | --- |
| `@bacnh85/pi-a2a` | 0.9.0 | 历史导入源码与 npm 发布包仅 README 换行差异；当前使用原版依赖 | A2A 工具可见性扩展、Termux 常驻服务、Bernard A2A 等待/结果契约 |
| `@tintinweb/pi-subagents` | 0.26.3 | 历史导入时 193 文件与发布包字节相同；当前使用原版依赖 | subagent-worker/status、名额控制、依赖定位与会话关联 |
| `pi-openai-toolkit` | 0.25.2 | 历史导入时有修改，现已移除修改版，配置改为原版依赖 | 独立 Pi Guard、Termux WebSocket 实现准备、broker 加载路径 |

“原版依赖”描述源码与声明，不表示已经安装或通过当前环境的真实模型验收。发布包比较记录见 [pi-plugin-audit.json](../docs/provenance/pi-plugin-audit.json)。

### 历史 Toolkit 修改及独立程度

| 修改点 | 解决的问题 | 能否独立 | 当前状态 |
| --- | --- | --- | --- |
| 请求体 48MiB 检查 | 超大图片或完整恢复请求 | 完整模型请求预检可通过 before_provider_request 独立；实际帧检查不等同 | 独立预检保留；Toolkit 内实际帧/HTTP 回退检查已移除 |
| 请求、连接、回退元数据日志 | 诊断请求大小、连接复用和失败原因 | 公共请求日志可独立；内部连接事件需要传输层接口 | Pi Guard 请求日志保留，Toolkit 内部事件日志已移除 |
| 跨加载器共享连接缓存 | 多次加载 transport 时连接表与 provider 状态不一致 | 没有现成同等公开钩子；可先消除重复加载、验证上游行为，或由上游提供统一缓存 | 本地补丁已移除，使用原版连接缓存；收益与边界未重新实测 |
| 比较历史时忽略空 logprobs、完成状态元数据 | 元数据细微差异导致放弃 previous_response_id 增量请求 | 涉及内部历史比较；不宜通过篡改真实会话或 monkey patch 强行外置 | 已移除；原版仍支持增量请求，特定边界可能回发完整历史 |
| session_shutdown 主动关闭 Toolkit 连接 | 退出时显式清理本会话缓存 | 可在上游提供公开生命周期接口时注册；当前不能用移除源码后的旧导入路径 | 原适配钩子已移除，交由上游管理 |
| 图片去重与旧图退出本轮投影 | 长对话重复附带图片 | 已独立，通过 Pi context 事件实现，不是 Toolkit 本体二次开发 | `core/pi-guard/pi-guard.mjs` 保留；原图与原生会话不改 |

### 仍存在的第三方改造

**Pi 1.4.0 宿主补丁，不是 Pi 插件。** 本地忽略目录中的 `tools/legacy/pi-patches/image-resize-core.patch` 修改宿主 `dist/utils/image-resize-core.js`：原实现按候选顺序先取满足上限的编码，本地把 PNG 与首个 JPEG 候选按编码大小排序后再选，避免优先选到更大的 PNG。`global/` 与 `bernard/` 的两份覆盖文件内容相同，表示两个安装目标，不能单独运行。

已经与 npm 发布包核对，除换行格式外只有上述候选排序改动。独立可行方向是在自己的图片读取工具或上下文扩展里先缩放/重新编码，再将图片交给模型；但要覆盖 Pi 原生 read、用户图片及其他工具图片的全部路径，需要验证，不能认定已能等价替换。Pi Guard 当前仅去重/移出旧图，没有重新编码，也没有取代这个补丁。精确来源与哈希见 [补丁说明](PATCHES.md)。

**Bernard Connect 是第三方消息桥的本地 fork，不是一个原版 Pi 插件。** `go.mod` 指向 `github.com/tasercake/pi-connect`，上游本身就支持 Pi 和多种 IM；本地另有 `bernard-connect` Pi 包壳及 Go/Web 集成。上游入口见 [pi-connect](https://github.com/tasercake/pi-connect)。

| 当前可定位的本地集成 | 代码位置 | 独立可能性 |
| --- | --- | --- |
| 桥状态命令、私有配置、进程启动、通知协议客户端 | `bernard/extension.ts`、`configure.py`、`service.py`、`launch_pi.py`、`transport.py` | 已在相对独立目录，可移到 Bernard 的 Connect 适配包 |
| 逐轮来源控制资料与两个消费方回执 | `core/shared_main.go` 的 PrepareFrontendTurn、`bernard/turn-context.ts`、Pi 会话发送路径 | 消费方已独立；生产方与桥的发送生命周期耦合，需要上游 hook 或薄接口，不能只搬 TS helper |
| 飞书/Web 共用 main 与实际投递观察 | `core/shared_main.go`、Engine 共享会话入口、平台 DeliveryObservable 接口 | 与会话路由和实际发送耦合，需改造成上游可扩展的路由/观察接口后才好外置 |
| 后台结果先经 main 审阅 | `core/main_events.go`、本地 `/main/events`、`bernard/transport.py` | 客户端可外置；桥内持久事件、捕获回复和防止未审阅直发依赖 Engine，不是普通 Pi 插件能全部替代 |
| 共享 Web 聊天与外观 | `core/shared_appearance.go`、`core/shared_main.go`、Web 共享聊天页面与 API | 可拆成单独前端和服务适配，但需保留共享历史、附件、鉴权和路由协议 |
| 禁止默认从原上游自更新、限定本地启动器和分发 | `core/updater.go`、`npm/`、`.goreleaser.yaml` | 主要可用发行配置、构建参数和独立启动器管理；若上游仍有硬编码下载路径，仍需最小补丁 |

### Connect 已核实的逐文件差异

已取得上游 main 的固定提交 `0b4b34992be71c5bbe34a573198e7e32e78d35a1` 并比对：上游 400 文件，本地 410 文件；350 文件完全相同，32 个同路径文件不同，28 个文件仅本地存在，18 个文件仅上游存在。上游归档 SHA-256 为 `f70451a37a1fe1a9664863c047162bdd8c27de35bd604801aa43cc7cbd824d8b`。完整文件列表见 [Connect 比对记录](../docs/provenance/pi-connect-audit.json)。

这是当前本地快照与该固定上游提交的内容差异；导入快照仍没有原始 fork 基线，不能将所有差异自动认定为我们的历史提交或原创内容。此前 Git 下载失败，本次改用公开源码归档成功核实；不再以“没有取得上游”为由留下这一部分未核对。

| 已核实差异组 | 内容与代码位置 | 独立为外部适配的判断 |
| --- | --- | --- |
| 共享 main 与路由别名 | 新增 shared_main.go；修改 engine.go、session.go、config.go、main.go，将飞书/Web 路由映射到同一会话，同时保留实际投递来源 | 主会话所有权和路由策略应归 core；原版 Engine 没有该映射，直接换包会丢失共享行为，需要独立会话服务与接入契约 |
| 逐轮来源握手 | 新增 turn-context.ts；session_rpc.go 在 prompt 发送前 PrepareFrontendTurn，受理后等待 Core/Bernard 两份来源回执 | 消费方已独立；原版没有生产方和握手，需由受信任的接入/RPC代理提供等效元数据，不能只保留 TS 文件 |
| 后台消息统一审阅 | 新增 main_events.go；修改 api.go、engine.go，持久事件、去重/重试、捕获 main 的 send/message 决策，并阻止 /send、relay 等绕过 | 事件存储和审阅可移入 core；最终“所有出口受审阅”仍需控制发送边界。原版 hooks 为通知式、无拦截返回值，不能直接替代 |
| 用户可见历史 | session.go 新增 VisibleHistory，management.go 使用它过滤内部事件与审阅 JSON | 若 Web 自己维护展示投影，可外置；若继续使用原版聊天页，就不能只从后台隐藏文本而不检查历史接口 |
| 飞书真实投递镜像 | 新增 platform/feishu/mirror.go 及测试，修改 feishu.go、card.go；发送成功或卡片更新后记录消息 ID、附件和内容供 Web 同步 | 普通 message.sent hook 未证明覆盖卡片更新、删除与完整附件；须补齐等价投递观察接口或自己接管渠道发送 |
| Web 单入口与外观 | 新增 SharedChatView/ChatHome/ChatRoute/AvatarSettings；修改 App、ChatList/View、Layout/Sidebar/Footer、语言/标题及共享 API | Web 可独立放 connect/web，改用 core 的会话/消息 API；不要求继续维护原桥内置前端，但需要迁移接口与鉴权 |
| 减少机械系统消息 | config/main/engine 新增 silent_idle_reset、silent_queue_notice 配置及相应判断 | 原版缺少这些开关；不能靠发送后的观察 hook 撤回。可接受原行为、由上游提供开关或保留小补丁，需用户选择 |
| 监听与 Web 适配器路由 | bridge.go、management.go 与配置支持指定监听 host；bridge 路由按 bridge:adapter:project 精确选 adapter | 外部反向代理不能直接让原本监听所有地址的进程变成只监听回环；需上游配置支持或平台进程隔离。路由差异需独立适配验证 |
| 更新与分发 | updater、cmd/update、npm 启动器、GoReleaser 禁默认上游替换并改为明确本地发行 | 大多可归安装/分发层；直接换回上游会恢复原更新默认行为，应验证原版是否能配置关闭 |
| 来源泛化和构建说明 | README/INSTALL/飞书说明、Git 忽略；Vite 改为 import.meta.url 定位 ESM 路径 | 与核心功能分开，可由我们自己的文档/构建层承接；不应为这些内容永久维护整个 fork |

### Connect 当前维护决策

2026-10-28 已将唯一 main 的入口、轮次和后台审阅交付组装到 broker 服务。`core/agent/runtime/main-ingress.ts` 维护持久轮次与交付，`main-pi.ts` 仅封装原版 Pi RPC 子进程，`main-service.ts` 负责来源文件、会话引用及进程配置；`connect/pi-rpc/main.mjs` 为 Connect 提供可配置的 Pi 命令。broker 的 Router、branch 调度及独立 A2A 调用方式保持现状。Connect 继续使用渠道及 Web 管理能力，现有 fork 源码保留；普通直发仍被阻断，仅持有内部凭证且路由明确的 broker 交付可调用窄发送接口。此阶段未迁移 Web 全量聚合展示和历史 API，详细切换及验证边界见 [部署说明](DEPLOYMENT.md)。

以下两段为此前硬分叉维护决策，保留其来源和旧模式边界；不表示本次仍由 Connect 托管唯一 main。

用户已明确选择嵌入式硬分叉：Connect 源码作为 Bernard 的一部分自行迭代，保留共享 main、来源握手、通知审阅及当前 Web 集成。后续按已确认目录结构归入 connect；本轮没有重新拉取原版覆盖现有代码，也没有移动目录。

不再以移出全部修改、改装原版依赖为目标。后续可以为职责清晰做内部模块整理，但不需要为了保持与上游无差异而新增 RPC 代理或重做现有消息链路。上游按需要参考，保留来源、许可证和固定比较证据；比较提交不是已确认的初始分叉点。三个原版 Pi 插件的依赖管理不因此改变。

维护本分叉时，涉及运行行为的变更仍需验证：飞书与 Web 交替输入接续同一个 main；新旧任务结果不串路由；后台内部 JSON 不直发；无本人新消息也能经审阅主动交付；附件/卡片更新正确同步；失败和重启不会重复受理或重复发送。这些是验收要求，不表示本轮已经执行运行测试。

### 原版组件接入 Bernard 壳的可行性核对（2026-10-28）

本次仅调研未修改的原版组件能否接入 Bernard，不代表已切换维护路线或替换当前 Connect。核对对象为上文固定提交的 pi-connect、npm 原版 pi-a2a 0.8.0 与 Pi 1.4.0。

- pi-connect 的 Pi adapter 支持通过 `projects.agent.options.cmd` 配置外部命令，RPC 模式按 Pi JSONL 协议交互。临时 Go 隔离测试调用原版 `New`、`StartSession`、`Send` 和事件接口，以外部 Node RPC 代理连接本机模拟 Bernard 服务；两组模拟渠道保留不同来源，均收到 `EventResult`，`get_state` 返回服务提供的会话 ID。原归档的400个文件逐一核对未改，测试只新增临时研究文件。此结果证明外部 RPC 适配入口可用，不证明真实唯一 main 的跨入口会话语义已实现。
- pi-a2a 的原版入口在接收任务后创建独立 Pi 子会话，并从 profile 加载扩展。隔离测试通过 Pi SDK 实际加载原版插件与自有模拟 `tada_tasks` 扩展，发送本机 A2A `SendMessage`；子会话调用工具访问模拟 Bernard 服务，最终回包为 `TASK_STATE_COMPLETED` 且包含服务结果。模型为本机合成 SSE 服务，两次模型调用、一次壳工具调用，全程不经过唯一 main。已与 npm 归档逐一核对21个发布文件未改。
- 因此，可在不修改两组件的前提下，通过 Pi RPC 适配与 Pi 扩展工具接入壳；不能把任意 HTTP 后端地址直接配置给二者。pi-a2a 原版入口固定使用自身的 Pi session runner，没有公开配置项将 runner 替换成外部 HTTP 服务；内部 `A2AServer` 的 runner 注入不作为已承诺的稳定插件 API。
- 原版 Connect 的 hooks 无拦截返回值，WebSocket bridge 面向新渠道接入；二者不能单独替代上述 RPC 入口。原版 `/send` 是渠道直发，审阅必须由 Bernard 在调用前完成。

本次只验证协议及扩展接入闭环，未接真实模型、账号、飞书或运行中的 broker。真实唯一 main 的并发、取消向 broker 的传播、重启恢复、附件、实际投递历史与 Connect 自发提示的完整控制仍需后续验收，不将基础接入通过等同于现有分叉功能已经可以全部外置。

## 八 自维护代码与重复历史内容

Bernard 任务/记忆、Core、Pi Guard、Connect 的 bernard 配套层和 Codex 适配均为本工程维护的实现或集成；这里的“自维护”只描述维护边界，不作原创版权断言。调用 Pi SDK 或原版插件的公开/内部接口不等于二次修改插件源码。

`core/bernard-mem-template/` 是工坊模板，不是在线下载的 Pi 插件：charter 是随工程分发的规则模板，workshop 含 Topic、查询与记账工具，pi/ 含规则加载器和 Bernard 入口。`core/extensions/bernard-mem.ts` 与 `core/bernard-mem-template/pi/bernard-mem.ts` 是规则加载器；新的记忆数据库和两个工具在 Bernard 的 src/bernard-mem 中，不能混淆为同一职责。

当时的待选清理点包括 pi-phone-setup 重复 TS、旧飞书转发、Core、旧 CLI 分支执行/编号兼容、Connect 可选功能及领域策略。此后 Core、旧分叉和旧编号兼容已按用户授权删除；其余条目不能据此视为已有删除授权，当前状态以顶部说明为准。

## 验证范围

本轮核对注册模板、入口源码、导入/调用关系、插件发布包比较记录，并将 Pi 1.4.0 图片覆盖文件与 npm 原版逐行比较。只维护分类文档及必要入口和清单，没有修改运行代码、安装插件、启动服务或访问私人服务器。分类代表静态职责，不代表跨平台或真实消息链路已验收。
