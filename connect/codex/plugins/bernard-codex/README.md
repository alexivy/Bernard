# Bernard Tasks & Bernard-mem for Codex

bernard-codex 0.1.3，连接 Bernard broker，并通过独立公共包 `@bernard/mem` 访问显式选择的共享记忆根；纯记忆 API 不依赖 broker。broker 托管路径使用 `lib/codex-executor.mjs`，通过原版 Codex 的公开 App Server 与自有 MCP 工具前端工作；普通前台插件是另一个入口。分支结果及内部报告交唯一 main 审阅，没有独立的 IM 直发通道。

Codex 的 Bernard 能力只通过自有插件、工具、Hook 或公开宿主接口接入。保留 Codex 原生模板、源码和已安装文件，不覆盖原生系统模板，不替换内部函数或模型循环。Bernard 规则由插件附加，公开 App Server 客户端属于自有适配层；使用该接口也不得用 baseInstructions 覆盖原生模板。

托管入口使用启动器的实例私有 `CODEX_HOME=<运行根>/.bernard/home/.codex`。启动时通过公开 `hooks/list` 核对五个自有 Hook 定义（含 `SubagentStart`），再以 `config/batchWrite` 登记其精确可信 hash；保留其他配置与 Hook 信任状态，拒绝全局目录及链接路径，不启用 bypass。自有 Hook 附加职责并提供 3/5/3 重复工具调用保护；复盘职责由宿主在 fork 前指定，按原生线程保留，不能根据 SessionStart 的 source 猜测是否为 fork。

broker 托管的 Codex branch 共用任务、准入/容量、来源、工作目录和取消规则，支持运行中公开 `turn/steer`、内部 progress/question/artifact 报告，以及提问后沿同任务、同版本和同一原生线程续办。公共层只处理执行器注册与不透明会话/回执，Claude Code 也通过同一接口接入，其适配器位于 `connect/claude-code/`。

投递先保存原生尝试，再查询公开线程条目中的用户输入、clientId 和完整信封确认接收。clientId 是关联键，原版 Codex 不保证相同键自动去重。未知接收保留待核对，不盲目重投；丢失 ACK 可以只补确认，不调用模型。已有线程使用本次进程的 MCP 工具前端恢复，不依赖恢复接口新增 dynamicTools。

托管分支从实例 `<运行根>/.bernard/home/.codex/config.toml` 加载原生模型、provider、认证、推理级别及 request/stream 重试设置，不读取或回退到日常 `~/.codex`，也不使用 `BERNARD_BRANCH_*` 覆盖这些设置。HOME、CODEX_HOME、XDG 与临时目录均绑定实例，配置和认证文件拒绝符号链接及硬链接。托管、配置预读、回执读取、观察台历史读取及 `start.sh --native codex -- login` 均显式采用 `cli_auth_credentials_store="file"`，登录只保存在本实例 `auth.json`，不使用系统凭据库；`--native codex` 拒绝另传该存储参数。存储参数不改写原生配置文件，认证与会话仍由 Codex 在实例内维护。项目及机器/组织配置仍按 Codex 原生层级和信任规则生效。

模型请求由原版 Codex 直接连接原生配置中的 provider，不经过 Bernard relay，不覆盖模型服务地址，也不推断 API Key 与 ChatGPT 的上游地址。公开 `config/read` 仅用于有效 MCP/plugin 范围及认证环境变量引用。内置 OpenAI 的 API Key 与 ChatGPT 登录继续由 Codex 管理；自定义 provider 须支持所用原生版本的协议（包括 tool_search 与 namespace）。自定义 provider 可直接在原生 `config.toml` 设置 `experimental_bearer_token`，不需要另配密钥 env 文件。只有显式使用环境引用时，原生 provider 的 `env_key` 和 `env_http_headers`、MCP 的环境引用从实例私有 `.bernard/home/.codex/executor.env`（0600）取得同名值；该文件仅补充原生环境引用，不承载 TOML 模型字段或权限。不沿用机器同名认证值，也不映射 Pi branch 的密钥。跨执行器共用的 MCP 引用仍可从 `config/.env` 显式取得；同名双源值不同则拒绝启动，相同值仅用于迁移暂存，完成切源后移除专用旧键。未被有效原生配置引用的私有键不传给 Codex，私有值不进入 Pi 或 Claude 环境。

Codex 的标准 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及小写形式只从实例 `config/native-executors.json` 的 `codex-cli.proxy` 对象取得；该文件须为 0600，值仅接受不含 NUL/CR/LF 的字符串，允许显式空值。共享 `.env` 和宿主继承的代理均不注入，交原生运行时解释。proxy 只用于进程启动，不是任务可选权限，不进入冻结选项或原生 RPC。`BERNARD_LLM_PROXY` 仅用于 Pi，不传给 Codex 或其工具；需要 Codex 代理时显式填写标准变量。标准代理也可能由原生工具子进程继承，不再提供 Bernard 的 Codex 模型专用代理选择、绕过及失败回退规则。不修改全局环境、fetch 或 dispatcher。

Bernard 不再为 Codex 提供 48 MiB 模型请求拦截或 `requests.jsonl` 传输统计，不保留 relay 开关或兼容路径。已有统计文件不自动删除。Pi 的图片、请求体及模型代理扩展保持原有实现。

Codex 图片处理、压缩、权限和审批由原生实现负责。Router 在每项任务的 `native_options` 中选择 `collaborationMode`、`sandbox`、`approvalPolicy`，broker 准入时解析并按操作/版本冻结，业务 adapter 只执行这份选择。运行根 `config/native-executors.json` 的 `codex-cli` 节提供宿主授权范围：`allowTaskPermissionOverrides: true` 允许任务选择不同沙箱/审批，否则仅可复述宿主已显式选定的同值权限；任务不能提供该开关，原生 RPC 也不会收到它。省略其他设置仍由原生解释。Plan 使用公开 collaboration API 及原生内置模式指令，与文件权限和审批分开；YOLO 对应 `danger-full-access` 加 `never`，不禁用 Bernard Hook。原版及场景验收范围见 REVIEW，不代表真实账号或供应商验收。

工作目录统一使用 branch 任务账本的 cwd：未指定时为运行根下 `branch/yyyyMMdd/短UUID/`，日期取准入时的实例本地日期，短 UUID 为完整任务 ID 的最后一组（末 12 位），不另生成 ID、不主动查重，接受极低概率重名。明确指定项目目录时使用该目录，续办跨日也沿用保存值。原生命令的 `-C` 与进程 cwd 一致，不自动追加其他目录写权限；独立提交也使用相同规则。

托管分支通过受信后端使用 `bernard_mem_memory`、`bernard_mem_context` 和 `bernard_branch_status`，可保存知识与已验证的复用脚本/模板，不注册递归派单工具。知识写入不要求 source_ids 或 expected_revision，修订编号自动生成，历史可查询；新增来源仅保存指纹、角色和原生会话/条目引用。实例 `BERNARD_MEM_MEMORY_ROOT` 优先于独立插件私有配置；launcher 缺省取运行根 `Bernard/`，三端若要共享须显式选同一绝对 root。角色私有 HOME、认证及原生会话隔离不影响 mem 选库，也不随共享记忆而合并。

`bernard_mem_memory topics` 返回标签名称与介绍，模型按含义和适用范围选择后再搜索知识。新建或修订 Topic 用 `save_topic`，必填 `topic` 和非空单行 `introduction`；未填写介绍的标签不能用于新的 `remember` 写入。此操作属于写入，普通插件的 read-only 模式拒绝，托管分支及隔离复盘可用。定义与 Pi 共用同一实例记忆库；Topic 介绍、已有标签缺失说明和恢复边界见 [上下文说明](../../../../core/agent/docs/CONTEXT.md)。

正常业务结果完成后，在 ephemeral 原生 fork 中执行隔离复盘，使用相同模型与推理级别。复盘仅开放记忆检索/保存、受限读取及已验证工具保存；禁用业务 MCP、Shell、Web、派单、报告和 restore。公共工具资产保存在选定记忆根的 `tools/<id>/<内容版本>/`；宿主启用的原样复制入口缺省使用同一记忆根的 `tools/`，单独复制不登记共享索引，须再通过公共工具保存完整资产。复盘失败保留业务结果，父任务取消会中止；复盘消息和其压缩不进入原线程，指标不保存复盘正文。

业务线程保留实例私有原生配置及可信项目中的 Skills、MCP、Apps 和插件发现，不再读取 Pi 的 `config/agents.json` branch 清单重建业务能力。Bernard MCP 只追加内部任务/记忆工具，不替换原生业务服务器或复制其凭据。内部复盘仍单独关闭业务集成和 Shell/Web。主会话历史/入口凭据不传给分支。

普通前台插件仍提供 tada_tasks、bernard_mem_memory、bernard_mem_context，默认全局停用，私有配置由使用者创建。旧 `lib/codex-worker.mjs` exec 包装及其 `lib/mcp-sync.mjs` 已退役删除。`bin/sync-pi-mcp.py` 是保留的独立配置派生工具，不由 App Server 执行器自动调用；它不携带领域工具名单或业务工具预批准，也不自动清除个人配置中的旧批准。

执行器不内置平台专属报告、输入冻结或覆盖清单验收。交付内容与验证要求来自当前任务和实例配置的可选领域Skill。

Codex App Server 和工具配置读取进程按当前宿主启动，保留显式命令、Shell、PATH 与环境。只有 Android/Termux 使用 `/system/bin/env` 绕开父进程 libtermux-exec，并在该子进程去掉 LD_PRELOAD；未配置 Shell 时才补 Termux Bash。平台适配集中在 `lib/native-launch.mjs`。

独立 `sync-pi-mcp.py` 使用执行同步的 Python 解释器及脚本实际位置生成 stdio 配置，插件可放在任意源码路径；通过 `--home` 固定原 Pi 配置所属目录，不要求插件位于用户主目录。`pi-mcp-stdio.py` 沿用宿主环境并合并服务器显式 env，工作目录依次取服务器 cwd、BERNARD_WORKSPACE、BERNARD_RUN_ROOT、调用目录；相对命令和 PATH 项按该工作目录解析。只有 Android/Termux 走系统 env 入口。该同步工具仍使用 POSIX 文件锁；此项改动不表示整个部署入口已支持原生 Windows。

`bin/instance-mcp-stdio.mjs` 为原生执行器提供面向实例 `config/mcp.json` 的 stdio 桥接（同时支持 Streamable HTTP + 实例 `.bernard/pi/mcp-auth.json` OAuth 凭据复用与 Stdio MCP，不复制 URL/凭据到执行器配置，并过滤隐藏工具与脱敏错误）。脚本默认按自身位置解析 Bernard 源码根，也可由 `BERNARD_SOURCE_ROOT` 显式指定；launcher 检查阶段会校验 Codex 配置中已启用 `mcp_servers` 引用的绝对脚本路径存在。

内部工具范围、来源与外发检查由自有适配层和 Hook 执行，工作目录代码写入由原生权限管理；通用 Shell 仍受宿主权限约束，不构成系统网络沙箱。提示词按当前 Bernard 实例描述任务和记忆，不预设设备类型或与其他机器的关系。

Bernard-mem 只查询显式记忆根的 `memory.sqlite`，SQLite 是记忆和索引的唯一真源，不再自动产生 Markdown 投影，Markdown 仅显式导出；已移除旧 Markdown、worklog.csv 和旧 Topic 分类目录的兼容查询，也不自动导入或删除这些文件。工具资产通过公共 `entity: "tool"` 保存实际 files（含 Skill 必需的 SKILL.md 与辅助文件），数据库保存索引，保存不自动执行。`entity: "matter"` 是事项记忆，不读取或驱动 broker 的任务台账。现有宿主的已验证工具原样复制入口保留，但不再默认写旧规则目录。记忆选根不代表文件读取权限完全隔离：`bernard_review_read` 当前未按实例或工作目录限制可读根，宿主有权限时仍可读取实例外普通文本。

通用行为指令和命令规则仍使用 Codex 原生机制：实例私有 `CODEX_HOME/AGENTS.md`（或优先的 AGENTS.override.md）提供行为指令，`CODEX_HOME/rules/*.rules` 提供执行前缀决策，项目层按原生发现与信任规则加载。Bernard 当前不自动生成 Git 远端写入禁令；Bernard-mem 现在附加的是 `@bernard/mem` 随包 `prompts/charter/principles.md` 与 `evolution-policy.md` 完整原文，加上独立 `prompts/bindings.md` 的公共 API 映射，并校验 API 版本与实际 prompt manifest/hash。旧实例 AGENTS/charter/WORKSHOP/BERNARD_ENTRY 不再作为记忆规则加载回退，缺失或变化不触发记忆规则重新附加；不能把修改旧文件当作已向分支下发规则。MCP 连通只能证明工具接入，不能证明 Hook 已注入共同规则或模型已遵守。0.150.1 已用无害命令验证 forbidden 可拦匹配的沙箱内调用，但简单前缀不覆盖脚本、重定向和所有等价操作，不构成完整的远端权限隔离。

`config/agents.json` 管理 Pi 角色的 Skill/MCP 引用；托管 Codex 的业务能力及模型参数维护在实例 Codex 配置中。业务 Web 搜索、细粒度文件/网络权限、Shell 环境、自动压缩阈值、历史/日志和原生 Memories 按所装 Codex 的原生配置生效，并受项目及托管层约束。任务级权限只能在宿主预授权范围内选择，已受理操作恢复不重读宿主开关。有原生会话且历史快照曾显式选定 sandbox/approvalPolicy 时，新版本不能省略相应维度；准入和 worker 启动前均会检查历史字段存在性，覆盖暂停间隔及旧空快照，不把历史能力值重新当作授权。复盘固定 read-only + never，不继承业务任务权限。原生基础提示替换入口不用于附加规则，继续遵守保留原模板的约定。

backend-contract.json用于依赖版本/接口漂移检查。保留源码与安装缓存的一致性；不要只升级一份。模型、鉴权、记忆、任务和历史均不包含在此公开源码中。

适配契约将两类边界分开：任务宿主仍按精确文件哈希校验，记忆通过 `@bernard/mem` 的 `API_VERSION` 校验并使用公共 toolCatalog/dispatch。记忆实现不再从 Agent 内部源码动态导入，也不把公共库内部文件逐个列入任务哈希；升级仍须核对公共协议、prompt manifest 和原版托管链路，不能只验证 Pi 或普通前台接口。独立插件使用 `BERNARD_MEM_MEMORY_ROOT`、显式 memoryRoot 或宿主提供的 BERNARD_RUN_ROOT/Bernard；没有绝对记忆根时拒绝接入，不按客户端 HOME 猜测。

独立于任务插件的记忆 CLI 为 `core/bernard-mem/bin/bernard-mem.mjs`，提供 init/call/export/save/stats/events/doctor/prompt/config/mcp/hook，不启动 broker；旧 Pi 启动包装为 `core/agent/bin/bernard-mem-pi.mjs`。`config --output FILE --client codex` 只导出 TOML section，Hook 命令按 POSIX shell 引用，不改全局配置或自动信任 Hook。Claude MCP 与 hooks settings 通过 `--section mcp`、`--section hooks` 分开导出，both 仅为 JSON bundle；生成产物不等于已安装或实际注入。

AI 的正文返回统计 `body_returned` 与元数据命中、人类查看/导出分开，核心 events 不保存正文，也不能证明模型采纳。普通 read-only 接入不能写观测，返回的 `observation.recorded:false` / `reason:read_only` 须保留展示，不把缺事件当作无读取。管理暂复用 Observer 只读展示与 CLI export JSON → GUI 编辑器 → save，无新增编辑页面，不直接编辑数据库。子模块须先物化并 build:memory；本次合成 CLI/MCP/Hook 烟测不是原生真实模型效果或完整父回归通过的证明，最终结果见 REVIEW。
