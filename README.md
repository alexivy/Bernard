# Bernard

**中文** | [English](README.en.md)

基于原版 Pi 与多执行器协作体系的单入口长期私人助理。

`Bernard` 将长期对话、事项派单、跨工具/跨设备执行、共享长期记忆（`Bernard-mem`）、内置 Webchat 与 13 种 IM 渠道整合到一个统一控制面之下：用户只需与唯一的 `main` 持续交流，由 `main` 结合长期记忆理解目标、委派并协调多个后台执行分支，并将各类原生审批、追问与方案确认统一收敛后再按风险分级处理。

---

## 一、整体设计

### 1. 核心理念

- **单入口长期对话**：所有 Webchat 与已绑定 IM 渠道共享同一个托管于 `broker` 的唯一 `main`，跨天、跨周持续推进同一套上下文与事项，无需用户在多个工具会话之间手工搬运信息。
- **“人在回路”收敛**：本地与远端执行分支触发的原生权限审批、澄清提问、MCP 表单与计划确认统一汇入所在实例的 `main`（`bernard_native_interaction`）。严格在既有授权范围内、可逆且无显著外部副作用的决断由 `main` 代为处理；涉及不可逆变更、删除、外部写操作、权限扩大或需求歧义的决策，由 `main` 精炼上下文与选项后交由用户拍板。
- **确定性控制面与不可变快照**：`main` 显式决定新建/续办目标、执行器、运行时与原生选项；`broker` 同步校验策略与权限边界并冻结执行快照，保证排队、重启与恢复期间不发生隐式漂移。
- **围绕原版扩展，不修改上游核心**：基于未修改的原版 Pi（`@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai`）、原版 `pi-connect` 及官方 SDK/CLI 构建，仅使用公开扩展事件、工具注册、SDK 与 RPC，不打核心补丁、不向源码仓内嵌上游代码。

### 2. 架构总览

```text
                       +--------------------------------------+
                       |           User Entrypoints           |
                       |  Webchat (built-in, default)         |
                       |  13 IM Channels (upstream pi-connect)|
                       +------------------+-------------------+
                                          |
                              ACP v1 / pi-connect-adapter
                                          v
+---------------------------------------------------------------------------------+
|                         Deterministic Broker (core/agent)                       |
|  - Unique `main` (long-lived session, BRIEF.md compaction, configurable steer)  |
|  - Admission control, frozen ExecutionContext, short IDs (t_/w_/i_), SQLite     |
|  - Unified `team_deliveries` queue with delivery ACK & native interaction gate  |
|  - Artifact store (Markdown / HTML) & transactional publication with replies    |
+-----------------------------------------+---------------------------------------+
                                          |
                        ExecutorRegistry (pluggable branches)
          +-------------------+-----------+-----------+-------------------+
          |                   |                       |                   |
          v                   v                       v                   v
  Local Native Branches   Pi Subagents       Domain Bernard        Remote Branch
  - codex-cli             - pi-subagents-sdk - bernard:<id>        - remote:<id>:<exec>
  - claude-code             (heap & image      (Unix socket,         (LAN HTTP long-poll,
  - antigravity-cli (agy)    budgets)           own main/config,      macOS/Linux/Windows,
  (isolated .bernard/home,                      no local slot cost)   steer/resume/status/
   live runtime context)                                              review/runtime_policy)
          |                   |                       |                   |
          +-------------------+-----------+-----------+-------------------+
                                          |
                      main: Read-Write    |    local/remote branches: Read-Only
                                          v
                       +--------------------------------------+
                       |  Bernard-mem (core/bernard-mem/)     |
                       |  SQLite single source of truth       |
                       |  knowledge / notebook / matter / tool|
                       +--------------------------------------+
```

### 3. 核心子系统

- **唯一 `main` 与确定性 `broker`**：
  - `main` 是所有面向人类输出的唯一决策者（隐藏内部工具回执与思考内容），具备自定义助理上下文压缩与尾段折叠、由压缩自动提炼并支持人工编辑的常驻对齐备忘（`Bernard/BRIEF.md`，2,000 字上限与 CAS 并发保护，仅作低于当前指令与 `SOUL.md`/`USER.md` 的参考，不授予新权限）、可配置滚动时间窗口的同渠道追加输入（`main steer`，`BERNARD_MAIN_STEER_WINDOW` 支持 `off` / `always` / 正整数秒）、追加通知队列、只读聊天历史查询（`bernard_chat_history`）以及只读配置诊断（`bernard_config`）。
  - `main` 通过 `tada_tasks` 与 `bernard_main_actions` 显式派单与协作；`broker` 确定性同步校验策略并落账（`branch_admission_ops` / `branch_admission_batches`），无副作用拒绝以 `effect: "none"` 当轮返回给 `main` 修正。
  - **紧凑短 ID 体系**：新建任务（`t_xxxxxxxx`）、远端作业（`w_xxxxxxxx`）与原生交互（`i_xxxxxxxx`）统一使用 8 位 Crockford Base32 短 ID，减少上下文占用并零迁移兼容历史 36 位 UUID。
  - 普通分支回报直达 `main` 审阅；跨领域协作（`peer_request`）由发起方显式指定 `target_domain` 经上级 `broker` 双重校验转发，下级实例之间禁止直连。
- **多执行器分支体系（`ExecutorRegistry`）**：
  - `pi-subagents-sdk`：独立 Node 子进程承载原版 Subagents SDK，受 `config/pi-branch.json` 堆内存（`heap_mb`）与图片预算（`image_budget`）约束。
  - `codex-cli`：基于原版 `codex app-server --stdio`，强制使用实例私有 `CODEX_HOME`（`.bernard/home/.codex`）。
  - `claude-code`：基于官方 `@anthropic-ai/claude-agent-sdk`，强制使用实例私有 `CLAUDE_CONFIG_DIR`（`.bernard/home/.claude`）。
  - `antigravity-cli`（别名 `agy`）：基于原版 `agy acp --disable-telemetry`，强制使用实例私有 `.bernard/home/.gemini`；任务完成后的只读记忆复盘采用原生标准 ACP `session/fork`（需 `agy >= 1.5.23`），在独立只读复盘宿主中继承完整执行上下文而不污染原业务会话。
  - **分支运行事实与静态上下文注入**：本地与远端分支在业务执行时自动注入宿主实时探测的运行事实（执行器、任务 ID/版本、OS/架构/Shell/Node、工作目录、已冻结模型/推理与权限模式、隔离目录），并支持配置可选的执行器静态上下文文件（`context_file`，≤ 16 KiB）与远端宿主机环境描述（`environment_file` ≤ 32 KiB、`environment_summary` 经握手暴露给 `main`）；仅用于业务回合，不进入只读复盘且不授予额外权限。
  - **领域 Bernard 实例（`bernard:<id>`）**：通过 `config/branch-instances.json` + 同机 Unix socket + `BERNARD_UPSTREAM_TOKEN` 接入，不占上级本地并发名额（`consumesLocalSlot = false`），在独立模型与能力边界内复用持久领域 `main` 会话。
  - **Remote Branch（`remote:<runnerId>:<executor>`）**：通过 `connect/remote-branch` 在局域网其他机器（macOS / Linux / Windows）上运行轻量无状态 Runner，托管裸 `codex-cli` 或 `antigravity-cli`（远端 `.gemini` 始终隔离，支持 `allowSharedOsKeyring: true` 仅复用宿主 OS 登录态）。支持运行中 `steer`、跨版本同会话 `resume`（兼容未建立原生会话即终止的任务）、核心分支状态与等待回复协议（`bernard_branch_status` / `waiting_reply`）、完成后的独立只读记忆复盘（`remote_review`，`agy` 同样使用 ACP `session/fork`）、Runner 侧模型/思考等级默认值与白名单回落策略（`runtime_policy`）、SHA-256 产物回传、原生交互转发以及可选只读 `Bernard-mem` 代理与版本化工具缓存。同时提供零运行时依赖的独立 MCP 服务包 [`connect/remote-branch-mcp`](connect/remote-branch-mcp/README.md)，供任意 MCP 客户端直接复用。
- **共享长期记忆（`Bernard-mem`）**：
  - 独立子模块 `core/bernard-mem/`（`@bernard/mem`），以单一 `memory.sqlite` 维护 `knowledge` / `notebook`、`matter` 与 `tool` 资产，支持多 AI 客户端共享同一绝对记忆根（`BERNARD_MEM_MEMORY_ROOT`）。
  - **读写分层**：仅 `main`（及领域 Bernard `main`）持有记忆写入与整理权；本地与远端执行分支以一等**只读模式**按需检索记忆，并在汇报末尾提交已验证的知识或工具候选，由 `main` 统一审阅入库。
- **安全与权限边界**：
  - **实例强隔离**：所有原生执行器均运行在实例私有 HOME 下，绝不回退或修改日常用户全局配置。
  - **Runtime 与权限解耦**：`config/model-profiles.json`（只读 Runtime Profile）仅选择模型、连接与推理参数，从不授予文件、命令、网络或绕过权限；权限覆写或绕过模式（如 `allowTaskPermissionOverrides`、`allowDangerouslySkipPermissions`）必须由可信宿主在 `config/native-executors.json` 预先显式开启。
  - **循环与外发保护**：`main` 与 Pi 分支加载未修改的 `pi-death-loop-guard`（3/5/3 策略），原生与远端执行器在适配器侧实施同等 3/5/3 保护；执行分支禁止绕过 `main` 直接向外部渠道发消息。
- **独立 Webchat 与产物阅读区**：
  - [`connect/webchat/`](connect/webchat/README.md) 默认监听 `127.0.0.1:9840`，经 `broker` 受限 ACP v1 接入唯一 `main`，支持图文附件、固定版本 Markdown/HTML 产物阅读与下载、定向取消、`request_id` 幂等补读以及实时工作栏。
  - 未启用任何 IM 渠道时，默认以**仅 Webchat 模式**启动，无需配置 IM 或启动 `pi-connect`。

### 4. 目录结构

- `core/`：核心实现与模板
  - `core/agent/`：`broker`、唯一 `main` 托管、调度与账本、Pi 扩展及 `pi-connect-adapter`
  - `core/bernard-mem/`：独立共享记忆库 Git submodule（`@bernard/mem`）
  - `core/launcher/`：统一安装、配置检查、准备与前台监管器
  - `core/config/`：实例配置模板、`pi-connect.json` 固定提交清单与 schema
  - `core/extensions/`、`core/dependencies/`、`core/pi-guard/`：自有 Pi 扩展（如 `semantic_batch`、`loop-guard`）、依赖封装与保护层
- `connect/`：接入与执行器适配
  - `connect/webchat/`：内置本机聊天页与产物阅读区
  - `connect/codex/`、`connect/claude-code/`、`connect/antigravity-cli/`：原生执行器适配
  - `connect/remote-branch/`：跨设备局域网 Remote Runner 与执行器适配
  - `connect/remote-branch-mcp/`：可独立分发的零依赖 Remote Branch MCP 服务包
- `platform/termux/`：Android / Termux 平台适配与可选宿主活动保活
- `docs/`：架构、部署、组件、插件与许可说明
- `.env.template`、`install.sh`、`start.sh`、`VERSIONS.json`、`PUBLIC_REVIEW.md`

---

## 二、部署与使用方法

### 1. 环境要求

- **Node.js**：`>= 22.19.0`
- **Python**：`>= 3.9`（运行启动器单元测试需 `>= 3.11`）
- **Go**：`>= 1.25`（用于构建原版 `pi-connect`）
- **pnpm**：用于构建原版 `pi-connect` Web 前端

### 2. 获取源码与安装构建

克隆时请同时初始化子模块，确保 `core/bernard-mem/` 源码完整物化：

```sh
git clone --recurse-submodules <your-bernard-repo-url> Bernard
cd Bernard
```

在源码目录执行统一安装脚本（依赖与构建产物全部保存在源码目录的 `node_modules/`、`.build/` 与 `core/bernard-mem/dist/`，**与运行目录完全解绑，多实例可复用**）：

```sh
./install.sh                # 校验子模块、构建 @bernard/mem、安装依赖并构建 webchat 与原版 pi-connect
./install.sh --clean        # 清理源码侧旧依赖与构建产物后重装构建（保留运行数据与锁文件）
./install.sh --clean-only   # 仅清理源码侧依赖与构建产物（不要求 Node/Go/pnpm）

# 需要 Go 代理镜像时通过环境变量传入，不改全局配置
GOPROXY=https://goproxy.cn ./install.sh
```

> 清理前请先停止使用该源码目录的运行实例。更新源码后，停止实例并在源码目录重新执行 `./install.sh`，再回到原运行目录直接启动，无需重新初始化或覆盖配置。

### 3. 初始化运行目录与快速启动（仅 Webchat 模式）

`start.sh` 始终以**调用时的当前目录**作为实例运行根（不要在源码目录中直接存放运行数据）：

```sh
mkdir -p /absolute/run-directory
cd /absolute/run-directory

# 1. 初始化配置模板与身份文档（不覆盖已有文件，不启动服务）
/absolute/path/to/Bernard/start.sh --init

# 2. 编辑 config/.env 填写模型配置，按需编辑 Bernard/SOUL.md 与 Bernard/USER.md
# 3. 只读校验配置与固定依赖
/absolute/path/to/Bernard/start.sh --check

# 4. 启动实例（未启用 IM 时默认以“仅 Webchat 模式”启动 broker + 本机 Webchat）
/absolute/path/to/Bernard/start.sh
```

#### 最小必填配置（`config/.env`）

在运行目录编辑 `config/.env`，至少填写公共模型连接：

- `BERNARD_BASE_URL`、`BERNARD_API_KEY`、`BERNARD_MODEL`
- `BERNARD_API`：支持 `openai-responses`、`openai-completions`、`anthropic-messages`、`google-generative-ai`、`google-interactions`
- 也支持使用 Pi 内置 OAuth provider：设置 `BERNARD_PROVIDER=google-ai-ultra`（或 `BERNARD_MAIN_PROVIDER=google-ai-ultra`），并通过 `start.sh --native pi -- auth login google-ai-ultra` 登录（运行中也可在已认证会话发送 `/login-google` 续签）
- `BERNARD_MAIN_*` 留空时继承公共配置；Pi branch 的模型连接、堆内存与图片预算在首次准备后由 `config/pi-branch.json` 独立维护
- `BERNARD_MAIN_STEER_WINDOW`：可选，控制 `main` 运行中同渠道滚动追加输入（`steer`）的时间窗口，支持 `off`（禁用）、`always`（当前回合未封口前不限时追加）或正整数秒数（默认 `20`）
- `BERNARD_LLM_PROXY`：可选，供 Pi LLM/OAuth 请求通过 Node 原生 `NODE_USE_ENV_PROXY=1` 走外部 HTTP/HTTPS 代理，留空直连
- `BERNARD_MEM_MEMORY_ROOT`：可选，指定跨客户端共享的绝对记忆目录；留空默认使用当前实例的 `Bernard/`
- `BERNARD_INSTANCE_NAME`：可选显示名（默认 `Hybrid Super Agent`），仅作启动摘要、Webchat 标题与实例事实展示，不改变品牌与路由身份

前台交互终端启动后，终端会打印本机 Webchat 地址（默认 `http://127.0.0.1:9840`，含一次性 `#token=` 登录片段）；在浏览器打开即可开始对话。终端按 `Ctrl+C` 停止实例，排错日志位于 `.bernard/logs/`。

### 4. 接入 IM 渠道（可选，支持 13 种渠道）

运行向导绑定一个或多个 IM 渠道：

```sh
cd /absolute/run-directory
/absolute/path/to/Bernard/start.sh --setup-im          # 交互式菜单选择渠道
/absolute/path/to/Bernard/start.sh --setup-im feishu   # 直接配置指定渠道
```

支持原版 `pi-connect` 的全部 13 种渠道：**飞书、Lark、微信、Telegram、Discord、Slack、钉钉、企业微信、QQ/OneBot、QQ 官方机器人、LINE、微博、MAX**。原版支持扫码的渠道（如飞书/Lark、微信）直接复用扫码流程，其余渠道引导填写机器人凭据；随后向机器人私聊发送终端给出的一次性绑定码即可精确绑定本人路由并原子写入 `config/.env` 末尾的 IM 区域。

启用至少一个 IM 后：
- `start.sh` 启动 `broker` + 原版 `pi-connect`（默认原版 Web 在 `http://127.0.0.1:9820`，使用 `BERNARD_WEB_TOKEN` 登录；注意原版 Web/bridge 监听所有接口，公网主机部署前须配置防火墙或访问控制）。
- `start.sh --with-ui` 在启动 IM 服务的同时启动内置 **Webchat**（`127.0.0.1:9840`）。
- `start.sh --with-ui --local-html-preview` 仅为本次启动的 Webchat 开启自包含单页 HTML 产物预览（默认关闭，详见 [Webchat 说明](connect/webchat/README.md#本机阅读区自包含单页)）。

### 5. 实例目录与核心配置一览

| 路径 | 职责与说明 |
| --- | --- |
| `config/.env` | 主模型、`MAIN` 覆盖、`steer` 窗口、代理、记忆根、端口/Token、实例显示名与末尾 IM 配置 |
| `config/pi-branch.json` | Pi branch 独立模型连接、堆内存上限（`heap_mb`）与图片预算（`image_budget`） |
| `config/agents.json` & `config/mcp.json` | Pi `main` / `branch` 的 Skills 目录（默认可放 `config/skills/`）与 MCP 服务分配 |
| `config/execution-policy.json` | 分支执行器持久策略：`default_executor` 与 `allowed_branch_executors` |
| `config/native-executors.json` | `codex-cli`、`claude-code`、`antigravity-cli` 原生选项、权限预授权、Codex/agy 代理与可选执行器静态上下文（`context_file`） |
| `config/model-profiles.json` | 无继承、无凭据的只读 Runtime Profile 目录（`version` / `defaults` / `profiles`） |
| `config/branch-instances.json` | 同机下级领域 Bernard 实例（`bernard:<id>`）Unix socket、鉴权变量与职责声明 |
| `config/remote-runners.json` | 局域网 Remote Branch Runner（`remote:<id>:<exec>`）接入配置与可选 `memory_read` / `review` 开关 |
| `config/profiles/<名称>/` | 可选配置预设目录，配合 `start.sh --profile` 与会话内 `/profile` 切换 |
| `Bernard/SOUL.md`、`USER.md`、`ENVIRONMENT.md` 与 `BRIEF.md` | 自由 Markdown 助理身份/风格、用户偏好（下一轮 `main` 生效）、自动检测的环境说明，以及由上下文压缩自动提炼、亦可人工编辑的常驻对齐备忘（`BRIEF.md`） |
| `Bernard/memory.sqlite` | 默认共享记忆库（当 `BERNARD_MEM_MEMORY_ROOT` 未另行指定时） |
| `.bernard/` | 启动器自动生成的投影配置、私有原生 HOME（`.bernard/home/`）、会话、任务账本与日志 |
| `branch/yyyyMMdd/<任务短ID>/` | 新任务默认工作目录（如 `t_xxxxxxxx`；显式指定项目目录及已有/续办任务不搬迁） |

### 6. 原生执行器、多实例与 Remote Branch

- **原生 CLI 登录与插件管理**（在实例隔离 HOME 下执行，不污染全局环境）：
  ```sh
  /absolute/path/to/Bernard/start.sh --native codex -- login
  /absolute/path/to/Bernard/start.sh --native claude -- auth login
  /absolute/path/to/Bernard/start.sh --native agy -- --version
  /absolute/path/to/Bernard/start.sh --native pi -- auth login google-ai-ultra
  ```
  在 `config/execution-policy.json` 中将 `codex-cli`、`claude-code` 或 `antigravity-cli` 加入 `allowed_branch_executors` 并重启即可启用对应执行器。
- **配置预设切换**：
  ```sh
  /absolute/path/to/Bernard/start.sh --profile-list
  /absolute/path/to/Bernard/start.sh --profile <NAME>
  ```
  运行中亦可在已认证会话发送 `/profile [list | <名称> [--force]]` 受控切换并重载。
- **同机领域 Bernard 实例（Bernard-as-a-Branch）**：
  - 下级实例目录以 `start.sh --branch-only` 启动（仅运行核心 `broker`，需配置 `BERNARD_UPSTREAM_TOKEN`）；
  - 上级实例在 `config/branch-instances.json` 声明接入信息；标记 `autostart: true` 的下级实例会在上级启动时自动复用或拉起（加 `--no-branches` 可跳过）。
- **跨设备 Remote Branch**：
  - 在目标局域网机器（macOS / Linux / Windows）启动轻量 Runner，并在主实例配置 `config/remote-runners.json`；Runner 侧支持 `runtime_policy`（模型/思考等级默认值与白名单回落）、`environment_file` / `environment_summary`（向分支与 `main` 暴露宿主机环境）、`context_file` 以及 `allowSharedOsKeyring`（保持 `.gemini` 隔离的同时仅复用 OS 登录态）。完整步骤见 [Remote Branch 说明](connect/remote-branch/README.md)。
  - 如需在其他 MCP 客户端（Claude Code / Codex / Antigravity / Cursor）直接驱动 Remote Runner，见 [`@bernard/remote-branch-mcp`](connect/remote-branch-mcp/README.md)。

### 7. 常用命令速查

| 命令 | 作用 |
| --- | --- |
| `./install.sh [--clean \| --clean-only]` | 安装/重装/清理源码侧依赖与构建产物 |
| `start.sh --init` | 在当前运行目录初始化模板配置与身份文档 |
| `start.sh --check [--profile NAME]` | 只读校验配置、schema 与固定依赖 |
| `start.sh --prepare [--profile NAME]` | 校验并原子刷新 `.bernard/` 投影配置与运行期手册 |
| `start.sh --setup-im [PLATFORM]` | 交互式绑定或管理 13 种 IM 渠道 |
| `start.sh [--with-ui] [--local-html-preview] [--no-branches]` | 前台启动当前实例（无 IM 默认仅 Webchat 模式） |
| `start.sh --branch-only` | 仅启动核心 `broker` 作为同机下级领域实例 |
| `start.sh --native codex\|claude\|agy\|pi -- <args>` | 在实例隔离环境运行原版 CLI |
| `npm run webchat -- --root /abs/run-dir [--demo]` | 单独启动 Webchat（或 `--demo` 预览合成界面） |
| `node core/bernard-mem/bin/bernard-mem.mjs --help` | 独立运行 `Bernard-mem` 记忆管理、导出与客户端配置工具 |

### 8. 测试验证与延伸文档

常用本地隔离校验命令（在源码根目录执行）：

```sh
npm run check
npm run test:memory
npm run test:launcher
npm run test:webchat
npm run test:remote-branch
npm run test:remote-branch-mcp
```

> 本地隔离测试使用模拟模型与合成夹具，不替代真实模型、IM 平台或移动设备端到端验收。

延伸阅读：

- [部署与详细配置手册](docs/DEPLOYMENT.md) — 完整环境变量、角色 Skill/MCP、原生隔离与平台说明
- [自运维与配置控制面手册](docs/BERNARD.md) — 路径所有权、Runtime Profile、激活边界与故障恢复
- [Webchat 使用与产物预览说明](connect/webchat/README.md) — 附件配额、方案阅读、本机与独立 HTTPS HTML 预览
- [Remote Branch 配置说明](connect/remote-branch/README.md) & [Remote Branch MCP 包](connect/remote-branch-mcp/README.md)
- [Bernard-mem 共享记忆子模块](core/bernard-mem/) — 独立安装、跨 AI 客户端接入与 CLI 维护
- [组件职责清单](docs/COMPONENTS.md) & [固定插件与扩展边界](docs/PLUGINS.md)
- [公共候选边界](PUBLIC_REVIEW.md)、[许可与发布阻塞清单](docs/LICENSING.md)、[版本清单](VERSIONS.json) 与 [本地检查记录](docs/REVIEW.md)
