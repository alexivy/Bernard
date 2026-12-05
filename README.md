# Bernard

基于原版 Pi 的单入口私人助理，整合长期对话、事项分派、Bernard-mem 记忆，以及 Web、飞书与多实例 Bernard 协作接入。

## 目录

- `core/`：Bernard 的 Agent、事项运行时、自有 Pi 扩展、配置生成及启动层；`core/bernard-mem/` 为独立共享记忆库的 Git submodule。
- `platform/termux/`：Android/Termux 兼容扩展及可选的旧组件启动模板。
- `connect/`：Webchat、Observer、Codex 与 Claude Code 适配；原版 pi-connect 由安装脚本下载，RPC 适配器归 broker 包管理。
- `.env.template`：统一配置模板；`install.sh`：安装依赖并构建；`start.sh`：统一启动入口。
- `docs/`：架构、来源、许可和验收说明。

Pi 本体以及 Subagents、Toolkit、Loop Guard 通过 `package.json` 和 `package-lock.json` 固定版本安装。pi-connect 使用 `core/config/pi-connect.json` 固定的原版提交和归档校验值，安装到忽略的 `.build/dependencies/`；不修改上游源码或 Pi 核心。broker 自带 `pi-connect-adapter`，由原版 Connect 启动。

## 启动

准备 Node.js ≥22.19、Python ≥3.9、Go ≥1.25 和 pnpm，并确保 `core/bernard-mem/` 子模块源码已完整物化，再执行源码目录的 `./install.sh`。安装器校验子模块并执行 `build:memory`，将独立 `@bernard/mem` 的 TypeScript 编译为 dist JavaScript 与声明，然后构建原版 pi-connect、其 Web 页面和 Bernard Webchat。成功后直接初始化、配置并启动。脚本可从任意目录调用，依赖和构建产物保存在源码目录。

当前子模块来自同级本地 Bernard-mem 仓库，父仓库整合改动尚未提交；这个本地 source URL 不能供手机直接 clone。普通 `git archive` 父仓库不含子模块内容，源码分发必须另行包含物化子模块源码。未来远端由使用者自行配置，本次不推送或假设远端已可用。

安装器提供三种模式，清理前先停止使用这份源码的实例：

```sh
./install.sh                # 安装依赖并构建
./install.sh --clean        # 清理旧依赖与产物，再安装并构建
./install.sh --clean-only   # 仅清理，不下载、不安装、不构建

GOPROXY=https://goproxy.cn ./install.sh --clean
```

清理只针对脚本所在源码目录的根/工作区 node_modules，以及 `.build/` 中的已安装原版依赖、包管理和编译缓存、临时文件、二进制；保留下载归档、安装锁和子模块源码。不按调用目录执行删除，源码根和独立运行根的 `config/.env`、`.bernard/`、`Bernard/` 不清理，不提供配置重置；若当前目录本身位于待清理目标内则拒绝操作。仅清理模式不要求 Node、Go 或 pnpm。显式清理会删除旧二进制，之后须安装成功才能再次启动。

在希望保存运行数据的新目录中，先通过 `--init` 生成 `config/.env`、实例文档，填写模型，再用接入向导配置至少一个 IM：

```sh
cd /absolute/run-directory
/absolute/Bernard/start.sh --init
# 编辑 config/.env 的模型配置；按需填写 SOUL.md 和 USER.md。
# 模型需要代理时设置 BERNARD_LLM_PROXY=http://127.0.0.1:7897；留空直连。
/absolute/Bernard/start.sh --setup-im
/absolute/Bernard/start.sh --check
/absolute/Bernard/start.sh
```

初始化后编辑运行目录 `config/.env`：至少填写公共模型的 `BERNARD_BASE_URL`、`BERNARD_API_KEY`、`BERNARD_MODEL`，并按服务选择 `BERNARD_API=openai-responses` 或 `openai-completions`。MAIN、ROUTER 的独立字段可先留空，继承公共配置；Pi branch 由 `config/pi-branch.json` 独立维护。

`BERNARD_INSTANCE_NAME` 是实例显示名，`--init` 新建配置时默认精确为 `Hybrid Super Agent`；旧配置缺少该字段时也使用同一默认值。可设为 `hermia` 或普通 Unicode/空格名称，最长 80 个字符且必须为不含控制字符的单行文本。它在 `--prepare` 后由新进程用于启动摘要、Webchat、Observer 和 main 的实例事实；通常随下一次正常重启统一生效。产品／助手品牌始终为 `Bernard`，`Webchat`／`Observer` 是模块名，实例显示名只占独立的次要实例标识位置。它不改项目 ID `bernard`、`webchat:bernard`、bridge/IM 路由、socket、数据目录、历史会话身份或共享记忆根，也不会改写 `Bernard/SOUL.md`、`USER.md` 或助理自称。

Pi 角色能力在运行目录 `config/agents.json` 分配：main、router、branch 各引用需要的 Skill 和 MCP。Skill 直接写目录或 `SKILL.md` 路径，相对启动运行目录或使用绝对路径，默认可放 `config/skills/`；MCP 按服务名引用 `config/mcp.json`。默认全部为空，初始化或启动只补缺失文件。Codex/Claude Code 保留各自原生工具、Skills、MCP 和插件发现，Bernard 追加内部工具、提示和 Hook。格式与示例见[角色能力配置](docs/DEPLOYMENT.md#按角色配置-skill-与-mcp)。

分支执行器由 `config/execution-policy.json` 持久选择，默认使用 Pi。Codex 使用 `codex-cli`，Claude Code 使用 `claude-code`：将所需 ID 加入 `allowed_branch_executors`，并以 `default_executor` 选择普通新任务的默认执行器。实际交办的 main 或 iHub 在允许列表内为每个新任务指定 `executor`、独立的 `runtime` 模型/推理选择和权限承载的 `native_options`；sRouter 只选去向，不增改这些字段。选择在准入排队前冻结，已有任务不因默认值或 profile 内容变化而切换执行器、模型或权限。profile 只选择运行模型，不能授予宿主能力。策略修改后重启生效。

`config/model-profiles.json` 可声明无继承、无凭据的只读 Runtime Profile；`--prepare` 校验后原子投影 catalog、`docs/BERNARD.md` 和兼容清单。唯一 main 的 `bernard_config` 仅支持 describe/get/list_profiles/explain/validate/plan，不提供 apply、bind、rebind、rollback、热切、自动重启或源码修改。iHub 的 Root Policy 与职责拓扑分离，按根追加修订并只影响未来新会话；已有事项、任务版本和会话继续使用冻结快照。

Codex 与 Claude Code 使用实例内的原生配置和会话，分别位于 `.bernard/home/.codex/` 和 `.bernard/home/.claude/`，不回退到日常用户目录，模型和登录不从 `BERNARD_BRANCH_*` 映射。已有原生文件不会被 prepare 覆盖。Codex 直接使用原生模型连接，托管与原生命令入口固定使用实例文件凭据存储。在实例目录执行 `/absolute/Bernard/start.sh --native codex -- login` 或 `--native claude -- auth login` 可独立登录；Claude 插件也经此入口调用原生命令安装和更新。Claude 默认优先用已安装 SDK 的配套运行时，再回退 PATH，通常无需配置 CLI 路径；确需固定安装时仍可用私有 `executor.env` 的 `BERNARD_CLAUDE_EXECUTABLE`，管理与分支执行选择一致。Codex API Key 可直接填在原生 provider 的 `experimental_bearer_token`。代理分别放 Codex 的 `config/native-executors.json` → `codex-cli.proxy` 和 Claude 的原生 `settings.json.env`，不再从主 `.env` 统一注入。`config/native-executors.json` 保存可选原生运行选择，空对象沿原生配置；Plan、审批、用户问答经唯一 main 交互，权限不会由任务自行扩大。详见[原生分支配置](docs/DEPLOYMENT.md#原生分支配置与实例隔离)。

`--setup-im` 提供原版所有 13 个渠道类型：飞书、Lark、微信、Telegram、Discord、Slack、钉钉、企业微信、QQ/OneBot、QQ 官方机器人、LINE、微博、MAX。也可直接 `--setup-im feishu` 或 `--setup-im telegram`。原版支持的飞书/Lark、微信流程复用其扫码命令；其他渠道引导输入已有机器人凭据。对应平台的机器人权限、发布状态或公网回调仍需按平台要求配置，不代表所有平台都能扫码创建。

凭据就绪后，向机器人私聊发送终端给出的一次性绑定码。临时原版 Connect 通过公开消息 hook 识别本人和精确会话路由，不启动 AI，也不从提示词猜收件人。配置原子写入 `config/.env` 最后的 IM 区域，不改变模型配置；已有飞书手工配置仍可用。可重复向导添加其他渠道，菜单输入 `-渠道名` 停用。微信首次消息的上下文状态保留在运行根，普通启动不再要求必须使用飞书，只要求至少绑定一个 IM。

`config/.env` 的 `BERNARD_WEB_TOKEN` 由初始化自动生成，保留并用于浏览器登录。可按需编辑运行目录 `Bernard/SOUL.md`（助理身份与风格）、`Bernard/USER.md`（用户背景和偏好）；自由 Markdown，下一轮 main 生效。ENVIRONMENT 的检测区由启动器维护。

启动成功后打开 `http://127.0.0.1:9820`，输入 Web token，选择 Bernard 项目进行对话，也可在已配置的飞书私聊继续交流。终端按 Ctrl+C 停止；下次在同一运行目录直接调用 `start.sh`。排错先看运行目录 `.bernard/logs/`。更新源码后停止服务、执行源码 `install.sh`，再回原运行目录启动；不必重新初始化或覆盖 `config/.env`。

安装及内部构建按脚本位置定位源码，不需要运行配置；Web 依赖和产物在源码 `.build/dependencies/pi-connect-<commit>/web/`，Go modules 和包管理缓存归源码 `.build/cache/`，默认原版二进制在源码 `.build/bin/pi-connect`，多个实例可复用。构建前后校验原始文件未变，额外源码也会被拒绝。更新源码后重新执行 `install.sh` 即可更新依赖和产物。

启动脚本以执行时的当前目录为运行根，启动 broker 和 pcon 的 Web/main 入口。main 在首条消息时创建原生 Pi 会话。模块配置、会话、日志与运行缓存位于该目录 `.bernard/`；记忆默认位于该目录 `Bernard/memory.sqlite`，不再自动生成 `knowledge/`、`notebook/` Markdown 投影。按 Ctrl+C 停止本实例。详细参数和配置边界见 [部署说明](docs/DEPLOYMENT.md)。

Bernard-mem 是与任务台账分离的独立 Node 库和 CLI，不依赖启动 broker；SQLite 是知识、事项记忆和工具资产索引的唯一真源，Markdown 仅显式导出。工具资产包含实际文件（包括 Skill 辅文件），保存不自动执行。Pi、Codex、Claude Code、Antigravity 不按 AI 分库：跨端共享必须显式指向同一绝对记忆根，可用 `BERNARD_MEM_MEMORY_ROOT` 设置；launcher 缺省才取实例 `Bernard/`。角色私有 HOME 不改变这一选择，共享记忆不共享认证、权限或会话，真实记忆不得放入源码。

独立入口为 `node core/bernard-mem/bin/bernard-mem.mjs --help`，支持 init/call/export/save/stats/events/doctor/prompt/config/mcp/hook（其中 `--client antigravity` 导出原生 Plugin 目录，覆盖桌面版、IDE 与 CLI）；旧 Pi 启动包装已改名 `core/agent/bin/bernard-mem-pi.mjs`。管理暂复用 Observer 只读展示，编辑走显式 JSON 导出 → GUI 编辑器 → CLI save，不新增编辑页。正文返回事件 `body_returned` 的 AI 统计与元数据命中、人类读取/导出分开，不能证明模型采纳；纯只读连接不能写观测，须展示这一缺口。配置导出、MCP 连通、Hook 实际注入与模型遵守也分别核验，详见部署说明。

在运行目录执行 `/absolute/path/to/Bernard/start.sh --with-ui`，可随实例一起启动 Observer（9830）和 Webchat（9840）。两个页面均监听本机，请打开终端打印的临时访问地址。按 Ctrl+C 一起停止。

HTML 产物的本机交互预览默认关闭。需要时在运行目录执行 `/absolute/path/to/Bernard/start.sh --with-ui --local-html-preview`，仅为本次启动的 Webchat 开启；登录后仍须手动打开已发布的固定版本，仅限不含私有数据或凭据的自包含单页 HTML。详见 [Webchat 本机预览与浏览器限制](connect/webchat/README.md#本机阅读区自包含单页)。

默认链路为原版 pi-connect → `pi-connect-adapter` → broker → 唯一 main；所有已绑定 IM 和 Web 接续该 main，后台结果经审阅后按原事项渠道投递。Router 与 branch（含领域 Bernard 实例）沿用统一 broker 路径。纯 Web 启动仍被当前原版限制，至少需一个 IM（纯下级领域实例可使用 `--branch-only`）；旧 Connect 托管模式不再使用。Web 使用原版页面，暂不提供旧 SOUL 名称定制和全量交流聚合。原版 Web/bridge 监听所有接口，WEB_HOST 仅用于访问及健康检查，部署前须配置网络访问控制。

可另行启动本机只读 [Bernard Observer](connect/observer/README.md)：在源码目录执行 `npm run observer -- --root /absolute/run-directory`，查看三种 branch 的已保存工作过程、Broker / Router / Main 的消息流转，以及选定共享根中的当前 Bernard-mem 知识、笔记和 Topic（独立启动 Observer 时也须传入同一 `BERNARD_MEM_MEMORY_ROOT`）。运行记录复用 `ExecutionContext` 并按精确 ID 关联，Main 原生过程限定到对应单轮；旧上下文字段或历史关联缺失时明确显示缺口，其他已有业务信息仍可查看，模型处理完成与外部交付分别记录。运行列表只筛选 ID、类型、状态等轻量元数据，不检索正文。记忆支持 `& | ! ()` 布尔条件召回；列表及详情分区每页 20 项、原生过程每页 30 条、预览 600 字符、正文按需最多 16000 字符。用 `npm run observer -- --demo` 可预览合成数据；观察台不编辑记忆、不启动或控制任务，不并入默认服务。

更新 Observer 后重启观察台即可使用新 UI；`execution_contexts` 的执行引用与状态扩展须由使用者自行更新并重启 Bernard、使用新 core 后才开始记录，Observer 不建表或回填旧数据。Router 校验尝试只读解析对应 Pi 原生工具调用，不另存观察表。Broker / Router / Main 视图只手动刷新，正文每次替换；分支过程最多同时展开 3 项。当前源码工作不部署或重启实际实例。

可另行启动独立 [Bernard Webchat](connect/webchat/README.md)：`npm run webchat -- --root /absolute/run-directory`，默认本机端口 9840，首版只有消息流和聊天框。它通过既有 conversation 接口提交用户输入，只读账本补读 main 已批准的 Web 正文，不依赖 pi-connect Web bridge。发送方 UUID 支持回包丢失后同编号恢复；浏览器短请求同步、刷新和多标签页独立工作。前端由根 `install.sh` 构建，私有接入配置由更新后的 `start.sh` 正常启动时生成；不自动部署、重启或并入默认进程。`npm run webchat -- --demo` 仅预览合成消息。

本地隔离验收使用模拟模型，不等于真实模型、飞书或 Termux 设备验收；结果见 [检查记录](docs/REVIEW.md)。来源及许可仍需按 [许可清单](docs/LICENSING.md) 处理，本轮未部署到服务器或设备。

插件的版本和扩展边界见 [插件配置](docs/PLUGINS.md)，细粒度职责见 [组件分类](docs/COMPONENTS.md)。旧公开快照的比较资料保存在 `docs/provenance/`，其中历史名称和路径用于识别来源。
