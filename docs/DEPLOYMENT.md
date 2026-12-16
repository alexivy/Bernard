# 配置与启动

源码与运行目录分离。`start.sh` 根据自身位置找源码，保留调用时的当前目录作为运行根；不在脚本内部切换到源码目录读取配置。源码目录允许移动，但生成配置含绝对源码路径，移动后须重新执行脚本。

## 实例显示名

运行根 `config/.env` 的 `BERNARD_INSTANCE_NAME` 是正式实例显示名，缺少字段时兼容回退到精确默认值 `Hybrid Super Agent`；`start.sh --init` 新建模板会显式写入默认值。产品／助手品牌固定为 `Bernard`，Webchat／Observer 将规范化实例名放在独立的次要实例标识位置，页面标题分别按 `Bernard Webchat — <实例显示名>`／`Bernard Observer — <实例显示名>` 排列，启动摘要按 `Bernard 已启动（实例：<实例显示名>）` 排列。值会去除首尾空白，须为 1–80 个普通 Unicode 字符的单行文本，不接受 NUL、控制、格式或行／段分隔字符。`--check` 验证真源；`--prepare` 将同一规范化值原子投影到 `.bernard/config/instance.json`、Webchat 接入配置、main 进程环境与自举数据，已有投影不一致时提示重新 prepare。新 Webchat/Observer/main 进程及启动摘要在 prepare 后使用新值，正常部署通常通过重启统一生效；实例显示名不改写 SOUL 或助理自称。

该字段只用于识别当前实例的展示面，不改变项目 ID `bernard`、`webchat:bernard`、bridge/IM route、socket、运行数据目录、历史会话身份或 `BERNARD_MEM_MEMORY_ROOT`。实例显示名与 `Bernard/SOUL.md` 中 main 的身份／自称是两个概念；launcher 不据此读写 SOUL、USER 或旧会话。

## 可选只读观察台

[Bernard Observer](../connect/observer/README.md) 独立启动：源码安装依赖后执行 `npm run observer -- --root /absolute/run-directory`，默认监听 `127.0.0.1:9830`（`BERNARD_OBSERVER_PORT`），访问码为该运行根 `config/.env` 的 `BERNARD_OBSERVER_TOKEN`，由 `start.sh --init` 新建配置时生成。监听成功后生成不可变 endpoint policy，以实际端口统一启动 URL、无秘密 bootstrap、generation API base、Cookie Path、严格 Host 校验和脱敏来源诊断。Origin 的精确 scheme／hostname／port、缺失值或 `null` 只参与诊断，不阻断登录；安全边界保留回环监听、Host allowlist、浏览器 API 自定义头、明确 cross-site Fetch Metadata 拒绝、无 CORS 放行、独立 token、SameSite Cookie、generation 路径和只读 API。可选 `BERNARD_OBSERVER_ORIGIN` 只接受显式带端口的回环 HTTP origin，用于可信本机端口映射；不信任任何转发头、不扩大监听地址，留空即发布实际 `127.0.0.1` 地址。展示三种 branch 已保存的原生过程；“Broker / Router”和“Main”查看请求、内部消息、逐次 Router 执行、唯一 main 处理与交付，复用 `ExecutionContext` 并按精确 ID 跳转关联。Main 原生过程限定在对应单个处理轮次，不展示后续轮次；旧字段、历史关联及原生范围缺口明确提示，不将最新 Router 会话当作历史证据，其他原有业务信息仍可查看。模型处理完成与外部交付分别记录。运行列表只筛选 ID、类型和状态等轻量元数据，不检索消息正文。“当前记忆”通过 `@bernard/mem/catalog` 只读选定记忆根的 `memory.sqlite`，展示知识、笔记与 Topic，支持布尔组合召回和正文分段；缺省根仍为实例 `Bernard/`。独立启动 Observer 不读取 `.env` 的记忆配置；使用共用根时须在其进程环境显式提供相同的绝对 `BERNARD_MEM_MEMORY_ROOT`，或由程序化服务工厂显式传入 memoryRoot。

菜单依次为 Main、Router、Branch、当前记忆，默认 Main。Main 中间展示按精确 ID 和任务修订关联的下游图，每次展开后三层；点击节点在右侧查看详情。列表每页最多 20 项；右侧详情连续滚动读取，每次关联记录最多 20 项、原生过程最多 30 条，首次位于最新记录。向上加载历史时保留位置，有新内容时显示向下按钮，一次点击接续到最新。预览最多 600 字符、单项正文按需最多 16000 字符；Main / Router 保留单项展开正文，Branch 最多 3 项。右侧每 5 秒检查已保存新内容，展开或隐藏时暂停。当前记忆正文按阅读顺序滚动接续，保留相邻 10 段并按需重读前段。观察台没有记忆写入、任务控制、重试投递或 broker 管理接口。

Observer 不修改运行配置，除自身 token／port／origin 外不读取实例 `.env`，不建表或迁移账本，日常只读观察不要求停止 Bernard。更新观察台后仅需重启 Observer 并从新启动地址打开页面；旧标签页的 generation 会被拒绝。现有 `execution_contexts` 的执行引用与状态扩展须由使用者自行更新并重启 Bernard，使用新 core 后才开始记录；仅更新 Observer 无法让旧 core 产生扩展字段或新关联，也不会回填旧记录。此前试验性观察表不读取、不迁移、不删除，不保留旧表兼容入口。当前实现与验证范围见组件说明及 REVIEW；本次源码工作不部署、重启实际实例或跨设备导出运行数据。

## 可选宿主活动保活

实例 `config/host-activity.json` 可配置受信宿主命令；未配置时不启动保活进程，不新增模型工具。例如 Termux 使用本机实际 Python 和源码绝对路径：

```json
{"command":["/absolute/prefix/bin/python","/absolute/source/platform/termux/host-activity.py"],"idle_grace_ms":2000,"ready_timeout_ms":10000}
```

broker 在冷启动、main 执行/控制请求、Router、所有 branch 执行器（含领域 Bernard 实例）和实际投递期间持有引用计数租约；最后一个活动结束后延迟释放，空闲常驻会话、已就绪 main 的只读 state 查询、纯暂停记录、队列及重试间隔不保活。尚未释放的原生运行及其原生交互等待仍计为活动。`health.host_activity` 返回启用状态、活动数、适配器就绪状态及安全错误码；`held` 表示适配器报告持有，不是操作系统独立证明。

命令以 argv 数组直接启动，不经 shell；stdout 首行必须为 `{"version":1,"ready":true}`，成功前不执行受保护工作，握手失败会显式失败。stdin 保持打开代表持有，关闭表示释放；命令须支持 EOF/SIGTERM 清理，不输出凭据。意外退出会有限重获保活，但不会重放业务工作。命令配置仅由宿主维护，agent 不能通过任务参数选择或替换它。

Termux 适配器用原版 `termux-wake-lock`/`termux-wake-unlock`，在 `$PREFIX/var/run/bernard-host-activity` 以 flock 和进程身份协调多实例。锁属于整个 Termux 应用：启用即授权 Bernard 统一管理，其他服务不能另行依赖同一把未协调的锁。正常退出及 broker 管道关闭释放；broker 和适配器同时被 SIGKILL 时，陈旧状态要等下次适配器启动恢复。此能力仅保护 broker 已启动的活动，不保证 Android 定时唤醒，也不覆盖独立 A2A 服务。验收应在设备侧确认活动时 CPU 锁持有、空闲后释放，不能仅依据命令退出码。

## 准备

安装前必须物化 `core/bernard-mem/` 子模块源码。`.gitmodules` 使用同一托管命名空间下相邻仓库的相对地址 `../Bernard-mem.git`，不包含本机路径。通过 Git 获取源码时须递归克隆，或执行 `git submodule update --init --recursive`；父仓库引用的子模块提交必须已存在于对应远端。普通 `git archive` 父仓库不包含子模块内容，分发源码包须显式包含完整子模块源码，不能只带 gitlink。

执行源码目录的 `./install.sh`，先校验子模块包身份，再安装根 npm 并执行 `npm run build:memory`，之后安装 pi-connect Go modules 和原版 Web 依赖，再构建 Bernard Webchat、原版 Web 与 pi-connect。`@bernard/mem` 的 TypeScript 编译为 `core/bernard-mem/dist/` 中的 JavaScript 和类型声明；Webchat 产物位于 `.build/webchat/`，pi-connect 可执行文件位于 `.build/bin/pi-connect`。使用锁文件安装固定版本，成功后用户直接初始化、配置并启动，无须额外构建；更新源码后重新执行该脚本即可。脚本可从任意目录调用，不读取实例配置、不生成运行数据、不启动服务。要求预先安装 Node.js ≥22.19、Python ≥3.9、Go ≥1.25 和 pnpm；不自动安装系统工具链。安装或构建任一步失败即退出，不报告整体成功，Go 编译失败保留上一版二进制。

下载沿用包管理器默认源，可通过进程环境的 `GOPROXY`、`npm_config_registry` 等指定可访问的源；构建与安装不读取运行 `config/.env`。脚本不会修改系统或用户全局包管理配置。

安装器清理模式（先停止使用此源码的实例）：

```sh
./install.sh --clean        # 清理后安装和构建
./install.sh --clean-only   # 仅清理，不运行包管理器或编译器
GOPROXY=https://goproxy.cn ./install.sh
GOPROXY=https://goproxy.cn ./install.sh --clean
```

清理范围为源码根和 npm 工作区的 node_modules、源码 `.build/dependencies/`、`.build/cache/`、`.build/tmp/`、`.build/bin/`，不按调用目录执行删除；保留 `.build/downloads/`、安装工具 HOME、构建锁文件及 `core/bernard-mem/` 子模块源码。`config/.env`、`.bernard/`、`Bernard/` 等配置及运行数据不删除，即使它们位于源码目录。清理持有同一源码锁，不跟随依赖目录内的符号链接，也不通过修改硬链接文件权限清理 Go 只读目录。清理后的旧二进制不再存在，重装失败时需修复并再次安装；普通不带清理的安装仍在编译成功后替换二进制。`--clean-only` 不需要 Node/Go/pnpm，也不会自动重装；不能与其他清理或初始化操作混用。

pi-connect 固定提交及归档 SHA-256 由 `core/config/pi-connect.json` 管理。安装时校验归档，构建前后逐文件校验原始源码且拒绝额外源码；Web 类型检查增量文件写外部缓存，不覆盖上游文件。构建保留原版全部渠道，另编译仅用于读取设置结果的 `im-config` 辅助程序，使用原版公开配置解析器。当前启动要求至少绑定一个 IM，不再限定飞书，纯 Web 暂不支持。

普通飞书使用 App ID/Secret、本人 open_id 白名单及与机器人聊天的 chat_id；高级 DOMAIN/ENCRYPT_KEY 留空时使用原版长连接。生成配置固定 `share_session_in_channel=true`、`thread_isolation=false`，使原版产生 `feishu:<chat_id>` 路由，与 broker 精确绑定一致；白名单仍限制为配置的本人，不允许从消息正文指定投递目标。

飞书和 Lark 默认生成原版支持的 `reply_to_trigger=false`，将回复作为聊天中的独立消息发送，不引用触发消息。更新源码后正常启动会重新生成该配置，不需要重新初始化、扫码或构建；已有 OPTIONS 若显式指定 `reply_to_trigger=true`，则保留其覆盖。此设置不关闭原版排队回执，只改变发送形式。已核对原版 Reply/卡片分支及飞书/Lark 配置生成，未执行真实账号发送验收。

## IM 接入向导

在运行目录执行 `start.sh --setup-im` 选择渠道，或 `start.sh --setup-im feishu` 直接指定。不要求模型已配置完成，也不启动 broker 或真实 Pi。支持类型由 `core/config/im-platforms.json` 定义，并与实际原版注册列表回归核对。飞书/Lark 和微信使用原版 `setup` 扫码；其他类型通过交互输入所需凭据。企业微信提供 websocket/callback 两种模式，LINE 等回调型平台仍需自行配置可达的公网回调。

向导随后临时运行原版 Connect，用户在对应渠道向机器人发送一次性随机绑定码。原版同步 `message.received` hook 执行 `im-pairing.py`，从其受信元数据取得平台、用户 ID 和会话路由；验证绑定码及平台后只接受第一份回执。临时 Pi 命令仅回复接入状态，没有 AI、工具执行或真实 main。未知用户即使能联系临时机器人，没有绑定码也不能成为所有者。正常运行时白名单收紧为绑定用户，broker 仅接受精确绑定的渠道路由。

配置写回 `config/.env` 最末尾 `BEGIN/END BERNARD IM` 分区，保留模型和其他配置；已有飞书变量不改名，新渠道使用 `BERNARD_IM_<渠道>_` 命名，避免 MAX 与模型 token/并发变量冲突。OPTIONS 为向导维护的原版附加选项，不要求用户手写 JSON/TOML。其他渠道不会因重新配置一个渠道而被覆盖，菜单 `-渠道名` 可停用。微信所需上下文令牌存放在运行 `.bernard/connect/im-state/weixin/`，不因临时设置进程退出而丢失。

扫码已取得的凭据或手填凭据在绑定阶段前保存到 `.bernard/im-pending/<渠道>.json`（0600），中断可重试，日志位于 `.bernard/logs/im-setup.log`。配置过程持有运行目录锁，须先停止实例；如果 `config/.env` 在向导期间被编辑，会拒绝覆盖。该命令会按用户操作调用真实平台注册/登录接口；测试只使用模拟扫码及本机消息，不代表所有平台账号已完成真机验收。

当前原版管理 Web 与 bridge 监听所有网络接口，不提供旧分叉的 `host` 配置。`BERNARD_WEB_HOST` 只决定访问/健康检查地址，不限制监听范围；实际部署需自行设置网络访问控制，Web/bridge token 继续启用。本次源码切换不授权部署或扩大实际运行环境的网络开放范围。

在自选的运行目录中执行 `start.sh --init`，生成 `config/.env` 和三份实例文档。填写模型地址、模型名和 API Key；Web 登录 token 由初始化自动随机生成，之后可在 `config/.env` 修改 BERNARD_WEB_TOKEN。初始化只需 Python，不要求 Pi、Node 或构建依赖已安装；已有 `config/.env` 和身份文档不会被覆盖，也不会重新生成已有 token。模板中的端口、推理级别、上下文窗口、输出上限和并发数均可设置。`config/.env` 不是 Shell 脚本：不执行命令、不展开 `$HOME` 或变量，单行配置可用单/双引号。

```sh
cd /absolute/run-directory
/absolute/Bernard/start.sh --init
# 编辑模型配置；可直接仅用 Webchat 启动，也可按需配置 IM 接入渠道：
# /absolute/Bernard/start.sh --setup-im
/absolute/Bernard/start.sh --check
/absolute/Bernard/start.sh --prepare
/absolute/Bernard/start.sh
```

Bernard 配置在运行根 `config/`：`.env`、`agents.json`、`mcp.json`、`execution-policy.json`、`model-profiles.json`、`branch-instances.json`，默认 Skill 可放在 `config/skills/`。Runtime Profile 不允许继承或凭据，只选择模型、连接引用和显式推理映射；修改源文件不会改变已冻结的任务或操作。Codex/Claude Code 的原生用户配置独立放在实例 `.bernard/home/.codex/`、`.claude/`，由使用者按各自原生格式维护。身份文档仍在实例 `Bernard/`，记忆缺省在此目录，也可显式设置共享根；生成的模块配置、只读 profile catalog、手册/兼容清单、登录信息和会话状态仍在 `.bernard/`。源码根 `.env.template` 和 `core/config/` 是分发模板，不是实例配置。

升级旧目录时，先停止实例，在原运行目录执行 `start.sh --init`（普通启动也会迁移）：根 `.env` 及 `Bernard/agents.json`、`Bernard/mcp.json`、`Bernard/skills/` 迁入 `config/`。原值保留，旧 agents.json 中的 Skill 名称转换为 `config/skills/<名称>` 路径，迁移后不再读取旧位置。如果新旧位置同时有同一项配置，会在迁移前报错，需手动合并并移走旧项，不覆盖任何一方。`--check` 不执行迁移，检测到旧位置会提示先迁移；迁移不要求重新安装依赖。

- `--init`：生成 `config/.env`、`Bernard/SOUL.md`、`Bernard/USER.md`、`Bernard/ENVIRONMENT.md`；不覆盖已有身份或配置，只刷新环境自动检测区，不安装依赖、不启动服务。
- `--check`：只校验配置及固定依赖，不写运行状态。
- `--prepare`：原子生成 Pi、broker 配置、只读 Runtime Profile catalog、pcon TOML，并投影 `.bernard/docs/BERNARD.md` 与兼容清单；不启动。
- `--setup-im [渠道]`：扫码或交互配置 IM，绑定本人及会话，保存到 `config/.env` 末尾，不启动 AI。
- `--native codex|claude -- <参数>`：以实例私有环境运行原版 CLI，用于登录和原生配置；不要求 Pi/IM 配置，不自动发起模型调用。CLI 参数仍按原版执行。
- `--install`：等同于 `install.sh`，安装依赖并自动构建，不要求 `config/.env`、不写调用目录、不启动服务。
- `--install-deps`：高级维护入口，仅安装依赖，不构建；普通安装使用 `install.sh`。

不提供单独的构建命令入口；构建属于安装脚本内部步骤。安装与内部构建使用源码目录锁，避免交叉写入依赖或构建结果。
- 无参数：生成配置并启动当前实例。未启用任何 IM 渠道时默认以仅 Webchat 模式启动（依次启动 broker 与本机 Webchat，不启动 pcon，不要求 `BERNARD_WEB_TOKEN` 或 pcon 二进制，要求配置有效的 `BERNARD_WEBCHAT_TOKEN`）；启用至少一个 IM 渠道时依次启动 broker、pcon 并等待原版 Web/main 就绪。首条消息时启动原生 Pi main。若 `config/branch-instances.json` 中存在 `enabled: true` 且 `autostart: true` 的下级领域实例，会自动复用已在线的实例或按同一源码以 `--branch-only` 拉起未运行实例（可加 `--no-branches` 跳过）。
- `--branch-only`：仅验证/准备并启动核心 `broker`，作为下级领域 Bernard 实例供上级实例接入；不要求 IM、`BERNARD_WEB_TOKEN`、`BERNARD_OBSERVER_TOKEN`、`BERNARD_WEBCHAT_TOKEN`，也不启动 pcon、Webchat 或 Observer。要求 `config/.env` 配置有效的 `BERNARD_UPSTREAM_TOKEN`（`start.sh --init` 会自动随机生成）。普通完整启动的实例同样可以同时接受人类 Webchat/IM 访问和上级 Bernard 实例接入。
- `--no-branches`：仅与启动模式同用（无参数、`--with-ui` 或 `--branch-only`），跳过自动拉起 `config/branch-instances.json` 中标记 `autostart: true` 的子实例。
- `--with-ui`：正常启动 Bernard，并同时启动 Observer 和 Webchat（未启用 IM 时跳过 pcon，broker 就绪后直接启动 Observer 与 Webchat；启用 IM 时待原版 Web 就绪后启动）。两者分别监听 `config/.env` 的 `BERNARD_OBSERVER_PORT`（默认9830）与 `BERNARD_WEBCHAT_PORT`（默认9840），仅 `127.0.0.1`。Observer 始终输出无凭据地址；Webchat 只在交互终端前台启动且 stdout 是该终端时输出带 `#token=…` 的登录链接，后台、管道和文件重定向仍输出无凭据地址。访问码为 `BERNARD_OBSERVER_TOKEN` 与 `BERNARD_WEBCHAT_TOKEN`，缺少任一项时 `--with-ui` 拒绝启动。两者受同一启动器管理，Ctrl+C 一起停止；任一服务退出时，启动器指出对应日志并停止本次启动的其他进程。
- `--local-html-preview`：仅与 `--with-ui` 同用，只为本次启动的 Webchat 开启[本机单页 HTML 预览](../connect/webchat/README.md#本机阅读区自包含单页)。默认关闭，不启用独立 HTTPS 预览。

默认使用源码目录 `.build/bin/pi-connect`，多个运行目录复用同一构建。也可通过 `BERNARD_CONNECT_BINARY` 指定同版本原版二进制；相对路径以运行目录解析，不再默认使用旧分叉产物。旧分叉源码已删除，既有运行目录数据和产物不自动清理。更新固定版本后重新执行 install.sh 完成安装及内部构建；成功后原子替换二进制，失败保留上一版，已运行进程需另行重启才使用新版。配置应编辑运行 `config/.env`；已有 Bernard-mem 规则和 Pi 登录信息不会因重新生成而清空。多个实例端口必须不同，同一运行目录仅允许一个实例。

## 唯一 main 的托管

可选的独立 Webchat 位于 `connect/webchat/`。更新源码并通过根 `install.sh` 构建、由使用者正常启动 Bernard 后，在源码目录另开终端执行 `npm run webchat -- --root /absolute/run-directory`，默认仅监听 `127.0.0.1:9840`，用实例 `config/.env` 的 `BERNARD_WEBCHAT_TOKEN` 登录。启动器把当前 main ingress 能力写入实例 `.bernard/config/webchat.json`（0600），不进入模型环境；已有实例需由使用者自行更新并重启，不执行在线配置热切换。

两个独立 UI 只读取 `config/.env` 中各自的访问码和端口，不读取进程环境变量，也不与原版 Web 的 `BERNARD_WEB_TOKEN` 或 `.bernard/config/webchat.json` 的内部 `ingress_token` 混用；启动器不把这两个访问码传给 broker、main 或执行分支。`config/.env` 须由当前用户所有、权限不对组和其他用户开放、无软/硬链接，配置目录不可由组或其他用户写入。访问码缺失、格式无效（须为24–256个非空白ASCII字符）或端口无效时拒绝启动，UI 不自动生成或改写 `config/.env`。旧版 `config/observer.json`、`config/webchat.json` 不再读取；需要沿用旧码时由本人把值填入对应变量。没有登录链接时，在浏览器连接表单输入私密配置的值。终端录制、滚屏或复制可能保留登录链接，地址栏清理无法撤回这些副本；详见 [Webchat 启动说明](../connect/webchat/README.md#启动)。`--demo` 仍使用内存临时码，不读写实例配置。修改文件或更新源码后需重启对应 UI；Webchat 的 Cookie 在服务重启后失效，但访问码保持。仅本项 UI 凭据变更无需重新生成 broker 配置或重启 broker。

Webchat 经 broker 的本机 ACP v1 受限接口接入唯一 main，使用独立的 `webchat:bernard` 来源，启动器配置可信路由 `delivery: catalog`。普通输入和来源已绑定的后台审阅中，main 的普通中间文字在继续执行时投递，最终原生文本在结算后投递。无需选择模式、另调通知工具或重写。只向下交办时使用工具，允许空正文。中间正文只作具备来源绑定的独立消息，不批准产物或最终动作，不增加配置项。没有外部收件人的 `internal:main` 回合仍可结算已授权的内部动作，但不会把文本或产物发给任意其它渠道。普通回复、后台通知和系统失败说明的正文保存后即完成本渠道交付，不经过 pcon；该状态表示页面可恢复读取，不表示本人已读。输入携带发送方 UUID 作为可选 `request_id`：纯文字既有接口重复编号返回原受理号且不重复执行；图文输入还冻结正文、阅读引用、附件顺序与摘要，完全相同的重试返回原记录，任一项变化则冲突拒绝。既有来源权限继续校验；不带编号的旧客户端行为保持。浏览器只用短请求及双水位游标读取 Webchat 和已有 Web 历史，独立服务重启或页面离线后的消息可补读。阅读较早历史时仍刷新连接健康，恢复后发送按钮重新启用；回到最新后丢弃过期历史响应。main 读流断线错误只关闭对应连接，已受理业务保留。

Webchat 不是新的调度器或历史主库，页面服务不写源账本、不展示原始工具/思考/后台输入，不自动重跑业务或审批。图文输入经 Webchat 做格式、预算、来源和幂等校验后，以普通 main 消息和 Pi 原生图片块执行；工具、MCP、记忆、派单、方案、stream、steer、重试和批准规则与纯文字一致。每份文档原件最多 4 MiB，图片原件合计最多 4 MiB，整条附件合计最多 8 MiB；所有文档共同分享 12 KiB 的模型可见前缀预算。原件接收额度不是完整文档问答承诺。唯一 main 的原生历史按可信来源分片：同一 Webchat subject 复用同一 Pi 会话，subject 轮换及其他 route 不接收旧图或旧上下文。新来源可凭真实本人确认关联已有任务，原生本人交互继续严格校验冻结来源；旧历史和交互来源不自动迁移。原版 Pi compaction 仍是有损普通历史，已被压缩移出的图片需重新附上，不恢复图片专属选择/重注入机制，也不从 Webchat backing store 或原生 JSONL 隐式重装图片。原版 Web 与 IM 投递保持各自路由，Webchat 中可见的批准正文不能作为 IM 已送达的证据。更新后正常重启 Bernard，再重启 Webchat 读取新路由配置。完整启动、鉴权和恢复边界见 [Webchat 说明](../connect/webchat/README.md)。

`tada_tasks` 只搜索和读取现行 broker 任务/回执，不再混入或续接旧代 J/C 任务；旧映射表和 `bernard-runtime:` 会话引用不再使用，也不自动迁移或删除已有数据。旧 Core 服务及其扩展已删除，A2A 来源直接保存原生 session_id/turn_id 到 broker 现有来源字段，不创建 C/J 或新来源账本。

`BERNARD_MAIN_HOST=broker`。原版 pcon 的 `projects.agent.options.cmd` 指向运行配置中的 `pi-connect-adapter` 启动命令，实际代码为 broker 包内 `core/agent/bin/pi-connect-adapter.mjs`。它连接 broker 的 `conversation` v1 接口并显式选择 `delivery="deferred"`：broker 持久保存输入后返回 request_id，适配器立即回送正常 Pi 回合生命周期，内容为原版识别的 `NO_REPLY`，使 pcon 静默结束收单回合。没有指定该选项的通用接口仍保留事件与交互能力。连接丢失不自动重提受理结果未知的输入，不提供任意事件重放。旧 `main_rpc` 入口已删除。

broker 串行安排用户轮次与后台审阅，并托管一个原版 Pi RPC 子进程。`main_sessions` 以 Webchat subject 或 route 摘要绑定各来源自己的原生 session；切换来源时先停当前空闲子进程，再恢复目标来源会话，`main_state` 只指向当前活动会话。旧 Connect 明确 owner 绑定的纯文字会话可收养到该 route；含退役私有标记或原生图片的旧会话不自动收养。经 pcon 接入的 Web、飞书和其他 IM 均采用快速静默收单；main 的正常回复和错误在 broker 保存为独立投递记录，经原版 Unix socket `/send` 发回本轮来源渠道，不要求适配器持续在线。发送重试不重新调用模型，不能保证网络故障下远端恰好收到一次。pcon 显示空闲只代表收单回合已结束，不代表 main 或任务完成。Router、branch 和独立 A2A 不改道。原版会话切换/重置及模型修改命令不能重建或修改全局 main，适配器对未支持的命令明确返回错误。旧分叉 `BERNARD_MAIN_HOST=connect` 模式不再用于统一启动。

外部定时器向 Broker 的 Unix socket 提交 `schedule_submit`，字段为 `token`、`request_key`、`project`、`channel`、`task`，可选 `title`。可信宿主适配器从实例生成的 `.bernard/config/webchat.json` 读取当次启动的 `ingress_token`，使用已绑定的投递渠道。同一次触发复用相同请求键，改变工单或渠道须使用新键。定时回合由唯一 main 把正文组织成完整工单，并在直接交 branch 时明确选择允许的 `executor`、`runtime` 和 `native_options`；sRouter 只选择去向，不能从正文补选这些执行字段。Broker 持久入队，main 通过 `tada_tasks` 交 Router 新建分支。定时回合独立于真人输入合并和审批，交办后静默，分支按 `final_only` 反馈。调用 `schedule_status` 时传回执 `id` 和当前 `token`，可查询 main、Router 或 branch 阶段和状态。

main 空闲时优先选择用户输入，用户之间按持久入队顺序执行；连续处理三轮用户输入或最早待审事件已等待 30 秒时，给后台审阅一次机会，不中断正在执行的回合。同任务、同版本、同来源的待审普通 progress 按原文顺序聚合，保留事件 ID；文字按 128000 个 UTF-16 代码单元分批。已开始审阅的批次不追加内容，问题、失败、最终结果和附件事件独立处理，final_only 不投递普通进度。

main 用户执行默认支持同 channel 滚动 20 秒追加，可通过 `config/.env` 的 `BERNARD_MAIN_STEER_WINDOW` 配置：`off` 禁用、`always` 不限时（只要当前执行未封口即可追加）、正整数表示滚动窗口秒数（默认 `20`）。channel 使用已认证 conversation 握手命中的宿主完整 `route.channel`，不同聊天标识及不同 Web 身份不合并；别名也保守地按实际入口区分。broker 持久受理时刻为唯一时间依据，初始锚点取当前执行根输入，每次成功归入当前执行的输入推进锚点；有限秒数窗口按 `0..N*1000ms` 含边界判定，`always` 模式仅校验时间戳有效且不回退。跨渠道、超窗、时钟回退/无效、尚无活跃用户执行、review 执行、已 seal/approve 的输入仍按持久接收顺序排下一轮。不要求关键词或意图分类。重复 `request_id`、普通排队输入、原生人工审批回复和后台事件不推进锚点。pcon 自身尚未转交 broker 的排队时间不在窗口内；空闲入口在执行真正建立前收到的连续输入仍可能分别排队。

`main_input_executions`、`main_inputs`、`main_steer_batches`、`main_steer_contexts`、`main_steer_effects` 保存执行/代次、顺序、授权版本、批次及回执关联。Webchat 执行根另绑定 subject，跨 subject 的追加直接不归入该 run。批次的完整投影只在当次 RPC 返回内存中存在，`main_steer_batches.content` 仅保存输入 ID、投影字节数和图片块数量等证明；分批按序列化 `{batch}` 的实际字节预算计算，未装入的 accepted 输入留到后续批次。自有扩展通过 Pi 1.5 公开 `turn_end` / `agent_before_settle` 提取固定批次，返回 `custom_message` 和 `continue`，续行同一次 run；原文、逐条来源及根输入保持。`attempted` 仅代表 broker 已发起追加；`native_entry` 是对绑定 JSONL 内容/身份/摘要的核对；`context_leaf` 和独立 context 记录代表扩展在 `context_with_system` 观察到完整输入；`consumed` 还要求后续成功助手结果实际持久化并在同一分支。queued ACK、message_end、队列移除均不作为消费证明。此处消费表示请求上下文和完成结果的程序证据，不证明模型理解了要求。

同 run 不会再次触发 `before_agent_start`，扩展显式刷新完整授权、来源及图片；旧 `bernard_main_actions` 失效，需要重新调用确认完整选择。broker 阻断使用旧授权版本的新任务提交和暂存动作，已受理 Router/branch 回执仍保留其原授权版本，不撤销或重放已选工具与已有副作用。后台结果仍经既有 main review。准入和 seal 在同一 SQLite 事务互斥；最终批准另核对执行/代次、seal、覆盖版本、原生最终正文及动作版本。seal 后即使尚未外发也排下一轮。已批准/投递中的答案不修改。连续输入可以延长当前 run；三轮/30秒公平规则仍只在执行之间生效，不是运行中抢占或最长等待保证。

失败时仅从未尝试且当前执行没有任何已记录外部效果的追加输入可用原行、原 ID 回到普通队列；已有 `main_steer_effects` 时 amendment 保持 `steer_blocked`，不能换成新轮重放。已尝试而证据不明的批次保留 `uncertain`，隔离该 main 原生会话，后续输入继续受理排队但不启动模型。启动恢复及持有原维护 capability 的 `main_reconcile` 会只核对原绑定文件：既有持久 context 证据加同分支唯一的下一条成功助手记录可补消费确认；单有原生消息、错误/中断、缺失或损坏文件、分支歧义均继续 blocked。不重发、不复制排队、不补批旧答案批准。`main_status(id)` 展示输入/执行关联，`main_retry` 仍只重试已经批准的外部 outbox。存在未决批次时需要核查原件，不能以修改数据库或强行清状态替代证据。

禁用可在 `config/.env` 或 broker 进程环境设置 `BERNARD_MAIN_STEER_WINDOW=off`（亦兼容旧的 `BERNARD_MAIN_STEER=0` 回退，当未显式配置 `BERNARD_MAIN_STEER_WINDOW` 时生效），仅关闭新 amendment 准入；用户根仍建立不可变授权账本，工具与派单确认只取原始 `payload.message`，不会回退为含附件投影或阅读说明的 Pi prompt。既有账本、隔离和对账继续保留；这不是自动部署动作，也不是 `.env` 文件的隐式配置迁移。有未决批次时不可降级为不认识该账本的旧程序。SQLite 与原生 JSONL 是两次独立持久操作，不承诺跨存储严格一次或断电保证；压缩前未消费的批次禁止被压缩隐藏，消费后允许原生压缩，授权原文仍在 broker。

批准的文字、附件快照 ID、固定收件渠道和顺序号在一次数据库更新中保存，然后 main 处理下一轮。broker 同进程内独立投递，按来源渠道保序（Web 别名归同一来源），最多同时发送三个渠道；某渠道等待重试会挡住该渠道的后续内容，但不阻塞 main 或其他渠道。每条记录最多失败五次，间隔为 1、2、4、8 秒，达到上限后退出热队列。每次发送前核对任务版本与取消状态，文字和各附件分别记送达进度；重启从已保存决定及未确认分项恢复，不重新执行已完成的模型回合。远端已接受但 ACK 丢失时，仍可能重复发送。

Pi branch 每次执行在独立 Node 子进程内承载原版 Subagents SDK、原生会话和工具；broker 保留调度与批准事务，独立短进程核对原生回执/最终答案。每帧控制消息最多256KiB、结果摘要64KiB，日志只做有界排空和错误分类，不回流图片/历史。启动握手失败、退出/信号/OOM 都不能当作完成；失败任务保留会话，重启后的中断任务暂停，需显式续办。原生 bash 使用公开工具 operations 接口和一个轻量独立 shell owner：SDK 崩溃或退出时关闭私有存活管道，清理它持有的 shell 进程组；显式自行脱离该组的外部服务不是操作系统沙箱内的受控后代。

Pi branch 的模型、堆内存和图片预算统一在 `config/pi-branch.json`（0600）。首次启动或 `--prepare` 时若文件不存在，按 `config/.env` 的公共模型配置（地址、Key、模型、协议、推理强度、窗口、输出上限）生成，之后由使用者独立维护，`.env` 修改不会覆盖它；`.env` 中残留的 `BERNARD_BRANCH_*`、`BERNARD_PI_BRANCH_HEAP_MB`、`BERNARD_PI_IMAGE_BUDGET_JSON` 会被拒绝并提示删除。字段为 `base_url`、`api_key`、`model`、`api`、`thinking`、`context_window`、`max_output_tokens`、`heap_mb`、`image_budget`。`heap_mb` 默认192MiB（64..1024）；这是 V8 old space 上限，RSS、WASM 和原生工具另计。图片保守默认：单图原始编码文件4MiB、每工具批次8MiB、会话原始图片累计16MiB；边长4096、8MP；单份预览256KiB、会话预览累计4MiB、最多128个资产，预览边长1024；每请求加载预览的 Base64 编码合计1MiB。PNG/JPEG/WebP 在解码前检查压缩字节和头部尺寸；原生 read 经公开 operations 对同一文件描述符限额读取（文本最多32MiB），GIF/BMP/动画格式须先转换；不支持的格式请先生成受限静态预览。`image_budget` 设为如 `{"source":1048576,"request":524288}` 可按需收紧这些默认值；键为 `source,batch,session,preview,previews,request,dimension,pixels,count,display`，字节值为二进制字节数，像素/数量/边长为整数。配置变更由正常启动生效，不自动调整真实历史。

普通原生 user/assistant/toolResult 的 `message_end` 在写入前将图片替换为会话 SHA256 引用（包含真实 read/MCP 等工具返回）；同批重复图片仍计入批次输入量，新增唯一资产计入会话累计。图片保存在原生会话旁的 `image-assets/<session-id>/`，原始工具返回文件与预览分别有预算，引用不接受任意文件路径。模型上下文优先加载最近引用的受限预览，`bernard_image_preview` 可回看已知 SHA；既有请求前 `pi-guard` 仍独立检查请求体。资产不自动过期或删除，迁移/清理会话时须一并保留资产目录。旧会话在 SDK 打开前流式检查32MiB文件、2MiB单记录和100000条记录上限，以及旧内联图片元数据/累计；旧内联副本和新资产都占累计预算，超限明确失败且不改写历史。Pi branch 回执的全记录解析与图谱核验留在隔离侧；main 等既有同步扫描也先检查上界。

覆盖限制（Pi1.5.2 / Subagents0.25.0）：公开 `message_end` 不是全局存储钩子。扩展直接 `pi.appendEntry`、空闲/延后 `sendMessage` 的直接 custom-message 写入，以及 `turn_end` / `agent_before_settle` 返回的 `custom_message` / `context_edit` 等结构草稿不经过普通消息写前转换。它们可能绕过新写入预算；加载前预检和独立进程仅限制后续加载与故障影响。本实现不替换 SessionManager、不修改 Pi/依赖包，不声称这些入口已有写前硬保证。main RPC、Router、A2A 的图片存储策略未随 branch 扩展改变。

普通新任务没有指定 cwd 时，使用实例运行根下的 `branch/yyyyMMdd/短UUID/`，Pi 和 Codex 共用该规则。日期取任务实际准入创建时的实例本地时间；短 UUID 直接取完整任务 ID 的最后一组（末 12 位），完整 ID 仍保存在账本。不生成第二个随机 ID，不查询目录或账本进行主动查重；UUID v4 的该段保留 48 位随机量，接受极低概率重名，不保证绝对唯一。工作目录由执行器启动时创建。明确指定项目目录时仍使用该目录，并允许不同任务并发。已有任务续办保持保存的目录和会话，跨日期也不搬迁；实例记忆、配置和角色仍绑定统一运行根。独立目录不构成文件系统沙箱，不自动创建 worktree。

Codex 的原生线程 cwd 和子进程 cwd 都采用任务账本的 cwd，不自动追加其他目录的 `--add-dir`。独立 `executor_submit` 的 cwd 可省略：默认使用同一日期/短 UUID 布局，显式相对路径按实例根解析，现有目录按真实路径规范化，不再限定旧试跑根。旧回执身份保持，来源/确认和执行器策略继续校验。任务成果通常在工作目录，broker 的最终结果副本在 `.bernard/agent/results/`，Codex 执行元数据在 `.bernard/agent/codex-runs/`；记忆使用显式选定的共享根（缺省实例 `Bernard/`），不跟着任务目录变化。

可选 Codex 适配使用宿主环境及显式命令；仅 Android/Termux 走系统 env 启动并清理其子进程的 LD_PRELOAD。独立 MCP 同步工具使用实际 Python 和脚本路径，stdio 工作目录按服务器 cwd、BERNARD_WORKSPACE、BERNARD_RUN_ROOT、调用目录依次选择；详细行为见 [Codex 接入说明](../connect/codex/plugins/bernard-codex/README.md)。broker 未显式配置 BERNARD_WORKSPACE 时取 BERNARD_RUN_ROOT，再取调用目录；未配置 CC_SESSION_KEY 的 A2A 入口使用中性的 `a2a:local`。统一启动器仍注入实际运行根和渠道，不改写已有任务 cwd 或历史来源。

Termux 的独立 broker/A2A 监督包装也使用显式 `BERNARD_RUN_ROOT`，未设置时沿用调用目录；解析为绝对路径后同时用于子进程 cwd 和环境。开机调用这些独立入口时应显式设置实例运行根，不再默认某个已安装实例目录。

branch 团队消息 ID 为 `任务 UUID 末12位-六位序号`，例如 `123456789abc-000001`。每个完整任务 ID 在 `branch_message_counters` 中独立计数，范围 `000001～999999`；续办、改版、跨日和重启不重置，到上限返回 `branch_message_sequence_exhausted`，不回绕。分配序号和消息插入同事务提交。main 和 broker 的新消息使用 UUID。

`team_messages` 以 `producer_key` 和 `source_event_key` 去重：同键同内容返回原 ID，同键异内容报冲突。状态工具使用原生 session 与 tool call ID；自动完成／失败和扫描使用任务、版本、类型及报告记录。问题报告、消息及等待关联同事务保存；同版本再次提问有独立消息 ID。提交工具成功只表示持久受理。

阶段报告与 main 事件共用文字及附件校验：文字上限 128000 个 UTF-16 代码单元，最多 8 个附件，单文件 32 MiB、合计 64 MiB；必须是实例根内的真实文件，图片验证内容。状态工具新增必填 `background`；附件受理时保存不可变快照并登记 ID。超长阶段报告返回明确错误；超长最终结果保留全文文件，消息携带有界片段和全文路径。内部暂时投递错误按 1、2、4、8 秒指数退避，上限 60 秒并加少量抖动；第 5 次失败只产生一次故障消息，继续保留重试资格。故障由程序绑定 main，不能递归生成故障消息。

维护接口通过 broker 私有 Unix socket 调用，须携带启动器持有的 main 内部 `token`。`team_status`（原 `notice_status` 入口也指向此查询）不带 id 时列出至多 50 条路由失败及待处理投递；带消息 id 时返回原消息、决定与逐目标投递。`team_retry`／`notice_retry` 重试可恢复项，不重新规划已受理决定；证据未知的迁移项、损坏会话和中断 main 不自动重放。`main_status`／`main_retry` 继续查询和重试已保存决定的外部 outbox，不重新运行模型。main 内部协作决定保存后为 `completed`，无任何输出为 `suppressed`；payload 的 `message_ids` 和 `delivery_ids` 指向内部消息与输入投递，不再使用 `branch_pending` 表示消息总进度。

pcon 模式不向适配器转发 main 的文本增量或交互弹窗，确认/输入等请求自动取消，与当前原版 Pi RPC 通路一致；通用接口的来源绑定、权限确认和取消控制保持原样。重启后，已保存且尚未执行的 deferred 输入继续排队；执行中的输入不重放，改为投递回复中断提示。此方案缩短 pcon 的忙碌窗口，并不保证彻底消除收单瞬间并发触发的原版排队回执。只修改 Bernard 适配器与 broker，不修改原版 pcon。

后台结果进入 broker 的持久 main 审阅队列；审阅后的文字和附件通过原版 Unix socket `POST /send` 交付，保持事项渠道，不依赖临时适配进程存活。旧 Core 通知生产方、`main-event-adapter.mjs` 和 `transport.py` 均已删除。入口凭证只由启动器、Connect/适配器和 broker 使用，不传给实际 main 或 branch。原版发送 API 使用自身的 Unix socket 文件权限，没有分叉专属的 `X-Bernard-Delivery` 校验或全局直发阻断；main/branch 的发送工具限制仍由我们自己的 Pi 扩展和执行器白名单实现，不能将其描述为操作系统网络沙箱。

main 的原生会话仍存于 `.bernard/pi/sessions/`，broker 在 `tasks.sqlite` 中保存 main 会话引用、轮次和交付状态。首次切换托管时，只尝试接续 Connect 持久 owner 绑定明确引用的原生会话，不按文件时间猜测；已经建立 broker main 引用后，以该引用恢复。用户轮次和后台审阅一旦开始，异常或执行结果不明均不自动重放；没有有效最终决定时 `main_retry` 不会重跑原回合。已保存决定的交付重试不重复调用模型，逐项跳过已经确认的发送部分。网络中断时仍不承诺远端恰好收到一次。

若输入代理在 main 工作期间断开，悬挂的交互请求会被取消；main 已生成的普通回复转为持久交付记录，待原渠道可用后发送，不重新执行用户要求。

## 领域 Bernard 实例接入（Bernard-as-a-Branch）

独立运行的领域 Bernard 实例可通过上级实例的 `config/branch-instances.json` 直接注册为标准 `branch` 执行器（执行器 ID 为 `bernard:<id>`），不再需要单独的 iHub 控制面或专属路由模型组。初始化与准备会自动补齐空模板 `config/branch-instances.json` 并投影到 `.bernard/agent/branch-instances.json`；配置变更后需重新 `--check`、`--prepare` 并重启上级实例生效。

```json
{
  "instances": [
    {
      "id": "research",
      "responsibility": "深度资料调研与事实核查",
      "transport": {
        "type": "unix_socket",
        "socket": "/absolute/research-instance/.bernard/agent/broker.sock"
      },
      "auth_token_env": "BERNARD_BRANCH_RESEARCH_TOKEN",
      "enabled": true,
      "autostart": true
    }
  ]
}
```

接入与边界约定：

- **松耦合、`--branch-only` 与按需联动拉起**：任意普通完整实例可同时服务人类的 Webchat/IM 与上级 Bernard 委派；若某领域实例只作为下级运行以节省资源，可使用 `start.sh --branch-only` 仅启动核心 `broker`。在 `config/branch-instances.json` 为子实例项设置 `"autostart": true`（缺省 `false`；可选 `"run_root"`，省略时当 socket 符合 `<目录>/.bernard/agent/broker.sock` 自动推导）后，主实例启动时会自动按同一源码以 `--branch-only` 拉起该子实例（支持防环递归，传 `--no-branches` 可跳过）。若目标子实例已健康在线，主实例直接复用而不重复拉起，且主实例退出时不会停止原本外部运行的子实例；只有本次由主实例拉起的子实例才会随主实例退出逆序停止。某个托管子实例启动失败或运行中异常退出时仅输出告警与日志路径（`.bernard/logs/branch-instance-<id>.log`），不拖垮主实例或其他正常子实例。下级实例的鉴权令牌来自其自身 `config/.env` 的 `BERNARD_UPSTREAM_TOKEN`；上级在自身 `config/.env` 配置对应 `auth_token_env`（如 `BERNARD_BRANCH_RESEARCH_TOKEN`）。启动器与子进程环境清理会剥离这些令牌，避免透传给 Pi/Codex/Claude 子进程。
- **路由与名额隔离**：已启用的领域实例进入上级 sRouter 候选目标（`branch:<id>`），也可由上级 `main` 在 `tada_tasks` 中显式指定 `executor: "bernard:<id>"`。领域实例执行器声明 `consumesLocalSlot = false`，不占用上级 `max_active_branches` 本地并发名额；各实例独立管理自身普通 branch 并发上限。
- **持久领域 main 会话与非 LLM 上下文传播**：同一 `(parent_instance_id, origin_scope)` 的上游任务在下级共享一个持久领域 `main` 会话，并通过 `upstream_works` 账本复用多工单生命周期与状态回报（`bernard_upstream_report`）。跨实例非 LLM 上下文（附件元数据、阅读引用、SHA-256 材料声明、来源链与委派深度）通过 `context_envelope` 与受限 `parent_fetch` RPC 按需拉取并校验哈希，绝不直读另一实例 `.bernard/` 私有状态；下级产物通过 `ArtifactCandidate` 与 `path_refs` 回传上级。
- **经上级 sRouter 的跨领域协作**：禁止下级实例之间直连。领域实例 A 需其他领域协作时，通过 `bernard_upstream_report` 发送 `peer_request`（可附 `path_refs`）；上级将其送入自身 sRouter（排除发起方）路由至目标领域 `branch:<domain_b>`，由上级准入标准任务并登记 `task_collaborations`；完成后自动把结果与 `path_refs` 经 `team_deliveries` 投递回原任务；取消上游任务时级联取消协作子任务。委托链长度受 `max_delegation_depth` 与环路检测保护。

## branch 执行器与原生 Codex / Claude Code / Antigravity CLI

broker 通过 `runtime/executors.ts` 的 `ExecutorRegistry` 注册 Pi 和按需加载的 `codex-cli`、`claude-code`、`antigravity-cli`（别名 `agy`），共用任务生命周期、名额、内部消息、报告、来源关联及 ACK。可选 `.bernard/agent/execution-policy.json` 使用 `default_executor` 和 `allowed_branch_executors`，缺省分别为 `pi-subagents-sdk` 和 `["pi-subagents-sdk","codex-cli"]`。Claude Code 与 Antigravity CLI 需要显式加入允许列表。任务首次确定执行器后存入 `task_executors`；修改默认值不切换既有绑定。既有会话缺少可核验的执行器绑定时报 `executor_binding_required`，不猜测原生格式或套用新默认值。

上述缺省是 broker 在策略文件不存在时的回退值。统一启动器从运行根 `config/execution-policy.json` 读取持久配置，并投影到 `.bernard/agent/execution-policy.json`；不要编辑生成副本。初始化或准备只补缺失配置，默认模板仍为 Pi 默认且只允许 Pi，已有配置不会被重置。字段只有 `default_executor` 和 `allowed_branch_executors`：前者为非空字符串，后者为非空且不重复的字符串数组，并须包含默认值；具体执行器是否注册由 broker 核对。`--check` 只读校验，非法策略在生成运行状态前拒绝。

main 可按需通过只读 policy 取得当前允许执行器（含已注册领域 Bernard 实例）、运行 profile 及原生选项说明。实际交办 branch 的 main 明确提交彼此独立的 `executor`、`runtime` 与 `native_options`，sRouter 不补选或修改；无其它选择依据时可明确选择 policy 的默认执行器与运行 profile。`runtime` 只选择模型和推理，`native_options` 承载原生工作流/权限请求；profile 从不授予宿主能力。main 的 submit.message 是完整明确事项，不再只是必要前情。broker 校验注册、允许范围和可信入口约束，已有任务保持原执行器及冻结运行快照；不能仅凭正文声称更换绑定。

准入计划在进入持久队列前保存每项最终选择，包括省略字段时的默认值；实际创建任务时，任务和 `task_executors` 绑定在同一事务中保存。排队、重启及默认值变化不会改变已选执行器；实际准入前仍重新校验，执行器被禁用时该项失败，不自动换执行器，其他独立操作可继续。已有任务的 update/resume/pause/cancel 不能携带 `executor`，仍沿原执行器和 cwd 续办；旧回执重放返回既有结果，不重新选型。固定使用 Pi 的独立 CLI 没有多执行器选择入口，显式指定会在落账前拒绝。

将 Codex 或 Claude Code 加入允许列表不会改变默认值；默认选择分别使用 `codex-cli` 和 `claude-code`。Codex 要求 PATH 中有原版 CLI，原生 provider 使用兼容工具协议的 Responses 服务；Claude branch 通过固定官方 Agent SDK 及其原版运行时执行。策略中的允许不代表原生服务已通过登录或兼容性验证。

### 原生分支配置与实例隔离

Codex 的用户配置根为 `<实例>/.bernard/home/.codex`（`CODEX_HOME`），Claude Code 为 `<实例>/.bernard/home/.claude`（`CLAUDE_CONFIG_DIR`）；两者 HOME/USERPROFILE、XDG 及临时目录也绑定实例。prepare 只补缺失的 Codex `config.toml` 与 Claude `settings.json`，不覆盖已有原生配置、登录和会话。Codex 托管、预读、回执／历史读取及 `--native codex` 入口固定使用原生 `cli_auth_credentials_store="file"`，认证保存在本实例 `CODEX_HOME/auth.json`，不使用系统凭据库。该参数只限定凭据存储位置，不修改原生文件或覆盖模型、provider、密钥、推理和重试；Pi 四角色继续使用 `config/.env` 与 `config/pi-branch.json`。

在实例运行目录使用 `start.sh --native codex -- login` 或 `start.sh --native claude -- auth login` 登录；编辑上述目录的原生配置。该入口不要求 Pi/IM 已配置。Codex 自定义 provider 的 API Key 可直接配置为 `[model_providers.<名称>]` 下的 `experimental_bearer_token`，不必使用 `env_key` 或额外的 `executor.env`；含密钥的原生文件应为 0600，不进入源码。只有需要原生环境变量引用时，才使用下面的可选补充文件。

Codex 原生 provider 的 `env_key` / `env_http_headers`、MCP 的 `env_vars` / `bearer_token_env_var` / `env_http_headers` 专用值放在实例 `.bernard/home/.codex/executor.env`（0600）；跨执行器共用引用仍可在 `config/.env` 显式提供同名值；不继承机器同名值，不做 `BERNARD_BRANCH_API_KEY` 映射。`executor.env` 是 Bernard 的受限补充环境文件，不是原生 TOML/JSON，也不执行 Shell 或展开变量。Codex 只注入有效原生配置显式引用的键；Claude 的此文件仅接受 CLI 路径，认证及模型继续放原生 settings。Codex 引用的专用文件优先于共享 `.env`；同名不同值报错，同值仅允许作为待切源暂存。Claude CLI 路径仅消费私有文件，故意忽略旧 `.env` 中的该键；迁移工具本身仍对两者检查冲突，不自动覆盖。包含这些环境引用时，启动器需要 Python 3.11+ 的标准 TOML 解析器；原生 profile 文件同样检查与保留。Claude 的认证及地址可由原生 `settings.json` 的 `env` 配置。没有原生配置时不回退到日常用户配置或 Bernard 的模型设置。

专用环境迁移使用源码 `core/launcher/migrate-native-env.py`（Python 3.11+），必须显式指定已核实归属的键，不按名称自动搬运。示例（仅键名）：

```sh
python3 /path/to/Bernard/core/launcher/migrate-native-env.py --root /path/to/instance --stage \
  --key codex:NATIVE_SERVICE_TOKEN
```

`--stage` 以 0600 原子写入各自私有 `executor.env` 并回读校验，保留 `.env` 原值，适用于旧运行代码仍需要原源的阶段。所有冲突预检后才写入；失败可能留下一部分已验证的目标，源保持可用，重跑幂等，不创建敏感备份。必须在停止实例并让启动器及原生适配器均采用本版源码之后，将上例 `--stage` 换成 `--finish`：工具取得实例启动锁、核实目标值后，才原子移除 `.env` 的所选键。运行中拒绝 finish，不自动部署或重启；原生在途进程不热更新。切换前不得把新 worktree 代码当作运行中实现。共享代理和 Pi/MCP 变量不应加入迁移清单。目录/文件链接、宽松目标权限、重复或非法键、缺源、目标冲突和并发源修改均拒绝；诊断不回显值。

共享与私有环境文件使用相同受限语义：双引号按 JSON 字符串解码，单引号内为字面值，未引号值仅移除空白后开始的 `#` 注释；`$` 不展开，空值保留，重复键、NUL 和解码后的 CR/LF 拒绝。物理记录只按 CRLF、LF、CR 分行，BOM 仅在开头处理；Unicode U+2028/U+2029/U+0085 可作为值，迁移写入时使用 JSON 转义，并在写前解析完整候选，避免留下不可读目标。

迁移锁内读取一次源快照；预检、目标写入及回读后和成功返回前复核源内容。暂存和切源都先同步目标文件及目录祖先；finish 确保所有目标持久化后才替换源，再同步源目录并回读确认旧键全部移除，重复 finish 也同步已存在文件。同步失败不报告成功：源替换前失败保留旧源，源替换后的同步失败可能已完成切换，须核对后重试，不能假定已回滚。已有 profile 目录由初始化入口建立；迁移工具不创建缺失 profile。

协作锁不能阻止非协作编辑器在最后一次复核后改写文件；路径/链接/权限检查也不含属主校验或对抗恶意并发替换的文件描述符绑定。此实现面向使用者维护的实例目录。未选中的执行器只做目录、配置/私有文件存储安全检查及环境键名去继承，不解析其配置值；选中方继续完整校验原生配置。finish 的停机、无在途进程以及新消费者版本确认仍由操作者保证，启动锁不证明已加载新代码。

启动器与适配器清理继承的模型、认证、云凭据路径及原生子进程代理变量；不修改机器全局环境。原生执行器的标准 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY、NO_PROXY 及小写形式按执行器配置：Codex 放 `config/native-executors.json` 的 `codex-cli.proxy` 对象，Claude 放实例原生 `settings.json` 的 `env`。Codex proxy 仅接受这八个键和不含 NUL/CR/LF 的字符串，保留显式空值；含该字段的配置必须为 0600。两者不再从共享 `config/.env` 取代理，也不继承机器代理；未配置即不注入，由原生运行时解释，也可能由其工具子进程继承。Codex proxy 是仅用于启动的宿主字段，不进入任务权限快照或原生 RPC，任务 `native_options` 不能提供 proxy。BERNARD_LLM_PROXY 不传给 Codex 或 Claude。目录或配置/认证文件通过链接复用外部状态时拒绝启动；Claude 原生配置也不能重定向实例 HOME 或原生配置根。这是用户配置隔离，项目配置以及机器/组织强制策略仍按原生宿主规则生效，亦不是文件系统沙箱。Claude 的 Console 无 API Key 登录不能仅靠配置目录保证账户隔离；使用原生 claude.ai 登录或显式 API Key。已有任务保持实例内原会话，不迁移机器其他客户端的数据。

`config/native-executors.json` 独立保存托管运行选择，初始化只补缺失空节，`--check` 在不写状态时校验。空对象沿用实例原生配置，不复制模型、认证或插件配置：

```json
{
  "codex-cli": {"proxy": {}},
  "claude-code": {},
  "antigravity-cli": {"proxy": {}}
}
```

Codex 节可选 `collaborationMode`（`plan`/`default`）、`sandbox`（`read-only`/`workspace-write`/`danger-full-access`）和 `approvalPolicy`（`untrusted`/`on-request`/`never` 或原生 granular 对象）。Plan 是原生协作方式，与沙箱和审批独立；YOLO 对应 `danger-full-access` 加 `never`。Bernard 的宿主字段 `allowTaskPermissionOverrides` 为 true 时，允许 Router 为任务选择不同的 Codex 沙箱或审批；该字段不属于 Codex 原生 RPC，不由任务提供，也不会传给原生线程。未授权时只能复述宿主已显式选定的同值权限，不能把未配置的原生选项猜成已授权值。Claude 节可选六种原生 `permissionMode`（`default`、`acceptEdits`、`plan`、`dontAsk`、`auto`、`bypassPermissions`）及显式 `allowDangerouslySkipPermissions`；选择 bypass 必须同时声明该能力。Claude 文件沙箱仍在其原生 settings 中配置，`auto` 是否可用由原版模型/组织策略决定。显式不支持的字段或原生错误不会被改成普通执行。

实际交办的 main 为每个新分支确定 executor，并在 start/update/resume 动作中分别选择 `runtime` 与 `native_options`；不能仅写在工单正文，也不把选择交给 branch 或 sRouter。`runtime` 可引用冻结 profile，或使用受限的一次性模型/推理简写；`native_options` 继续表示原生工作流和权限请求。broker 在 adapter 调用前校验执行器/route/profile 冲突，并把二者分别冻结到操作和任务版本；排队恢复、重启、重试与同版本续办只读快照，不重读当前默认或 profile，也不静默换连接、模型或降级推理。新配置须通过新任务版本采用。原生配置文件仍按原版规则解释，未选定的其他设置不因此全部冻结。

例如，同一批上级交办可以给 Codex 分别选择 `{"sandbox":"read-only","approvalPolicy":"on-request"}` 与 `{"sandbox":"danger-full-access","approvalPolicy":"never"}`，均放各自 `native_options` 中；模型与推理则放在独立 `runtime` 中。改变宿主显式权限需先由实例宿主授权 `allowTaskPermissionOverrides`；Claude 的 bypass 请求则须宿主配置 `allowDangerouslySkipPermissions: true`。任务参数不得提供这些能力字段，profile、来源角色或模型说明不构成授权。Codex 已有原生会话且历史版本显式选过某权限维度时，新版本必须再次明确该维度；省略会在新准入时拒绝，既有旧空快照也会在原生启动前拒绝，避免 thread/resume 沿用前版危险权限。代码不猜测或硬编码原生权限默认值。Claude SDK host 同时按启动快照检查模式切换，内部复盘保持独立受限模式。

原生审批、澄清、MCP 表单/URL 和计划确认通过 `NativeInteractions` 保留原回调，并统一送入所在实例的 `main` 审阅。各实例（含顶层与下级领域实例）的 `main` 均可通过工具 `bernard_native_interaction`（`op: "list" | "respond"`）直接处理权限审批或澄清请求；仅当 `main` 自行判断无法决定时，再以自然语言向人类（顶层）或上级 Bernard 实例（下级通过 `bernard_upstream_report`）说明上下文与选项，由人类或上级自然语言答复后，再由 `main` 调用 `bernard_native_interaction` 完成回应。已移除旧 `原生回复 <id> <一次性码>` 文本拦截路径。任务/版本/会话/执行器/来源任一变化、取消、断线或 broker 重启都会使旧请求失效，不自动补批准或重放。等待中的执行器仍占名额。用户只要方案时可以仅交付计划；先计划后实施的任务须等明确实施确认，计划输出不自动算实施完成。本接口承接原生语义，不复刻原终端 UI。

Claude 默认优先选择已安装 SDK 对应平台的配套原版运行时，没有时再解析 PATH 的 `claude`，无需创建 `executor.env`。只有需要固定另一套安装时，才在实例 `.bernard/home/.claude/executor.env`（0600）设置 `BERNARD_CLAUDE_EXECUTABLE` 可执行文件绝对路径。`--native claude` 管理入口与 SDK 分支使用同一选定文件，显式非法路径不回退。插件安装和更新通过此实例入口调用原生命令，例如 `start.sh --native claude -- plugin update <插件>@<市场>`；不带名称的 marketplace update 仅刷新目录，不能等同更新全部插件。插件内 Skills 随原生插件管理，独立 Skill 文件仍由其来源更新。SDK 可原生发现同私有根的已安装插件，不能承诺每次 SDK 启动都会触发交互式后台自动更新，也不与日常另一套安装状态自动同步。

新计划在准入落账前校验执行器绑定、注册及启用策略，再由适配器检查原生会话的基本可用性；Pi 检查会话文件及实例路径，Codex 检查原生引用和模型 API。可选适配器在首次相关校验时按需加载，不启动实际分支。校验不补写历史绑定、不更改任务版本，也不恢复旧 Core。暂停和取消不要求原执行器可用；并发名额不足仍进入持久队列。等待准入的操作在真正改账前再次校验，已受理回执的重放不重复执行。此检查不保证后续网络、原生会话加载或工具执行一定成功，运行故障继续按原流程处理。

broker 将原生会话定位与接收证据作为适配器提供的不透明值，通用层不解析 Pi JSONL 或 Codex 原生 item。`branch-reports.ts` 统一校验任务、版本、会话及报告内容，绑定来源后入队交唯一 main；模型不传任务身份或收件人。Pi 继续使用公开 SDK／原版 Subagents。Codex 的生产入口为 `connect/codex/plugins/bernard-codex/lib/codex-executor.mjs`，通过未修改的 `codex app-server --stdio` 执行、续接、steer 和 interrupt；对外原生引用为 `codex-native://<threadId>`。适配器不覆盖 `baseInstructions`、`developerInstructions` 或注入替代原生历史，规则与角色资料通过自有公开扩展配置及正常任务输入附加。

新建和已有 CLI 线程统一追加自有 `tool-bridge.mjs`／`tool-bridge-stdio.mjs` MCP 前端，恢复保持原 thread ID，无须在旧线程上追加无法重注册的 dynamic tools。宿主闭包绑定真实任务、线程、轮次和业务／复盘阶段；本地 socket 校验随机能力令牌，模型参数不提供这些身份。业务 Skills、MCP、Apps 与插件按实例私有 Codex 的原生配置发现，不再用 Pi 的 branch 清单替换；模型服务除 Responses 外，还须兼容所选原版 Codex 的工具协议，不能把只支持普通文本 SSE 视为已兼容。

Codex 托管入口要求启动器生成的实例私有 `CODEX_HOME=<运行根>/.bernard/home/.codex`。公开 `hooks/list` 发现的五个自有 sessionFlags Hook（含 `SubagentStart`）经定义核对后，通过 `config/batchWrite` 仅登记对应精确可信 hash；不覆盖其他配置、不信任其他 Hook、不使用 bypass，不写用户全局目录，并拒绝实例状态链接和配置硬链接。原版 0.150.1 的该信任状态属于用户配置层，单给 `-c` 或 thread config 不生效。宿主在 fork 前明确标记复盘角色，公开 Hook 追加职责并按线程保留，不能依赖 SessionStart.source 推断 fork。自有 3/5/3 重复调用保护经原生路径执行，复盘触发时只中断复盘并保留业务结果。

Pi、Codex 和 Claude Code 分支经公共库访问选定记忆根；是否共享取决于是否显式选同一 root，而非角色 HOME。业务分支可通过 Bernard-mem 工具检索和保存知识；上下文管理仍归 Codex 原生宿主，不实现 Pi 检查点切换。来源记录仅写指纹、状态和原生会话／item 引用，聊天与工具正文留在原生会话。分支重要进展、提问及附件使用 `bernard_branch_status`，最终普通答复交公共生命周期处理；Web/IM 出口仍由唯一 main 决定。自有内部工具逐项预批准，外部业务 MCP 保留原生批准策略，不整服务器自动批准。Shell 使用宿主与原生 sandbox 的权限，工具白名单不构成系统网络沙箱。

Codex 模型请求由原版运行时直接连接实例原生配置的 provider；不经过 Bernard relay，不覆盖模型地址或推断内置认证的上游。公开 `config/read` 仅解析有效集成范围和 provider 环境变量引用。Bernard 不再提供 Codex 48 MiB 模型请求拦截及请求传输统计，不保留 relay 开关或兼容路径；已有统计文件不自动删除。图片、压缩及模型传输交原生 Codex 管理；业务工具、Hook、来源、ACK 与唯一 main 审阅继续保留。具体配置见 [Codex 插件说明](../connect/codex/plugins/bernard-codex/README.md)，本机合成验证范围见 REVIEW；不代表真实账号、供应商或设备验收。

Claude Code 的适配入口为 `connect/claude-code/lib/claude-executor.mjs`，执行器 ID 为 `claude-code`，原生引用为 `claude-native://<UUID>`。自有 helper 子进程使用固定官方 `@anthropic-ai/claude-agent-sdk@0.3.346` 的 query 流式输入、interrupt、getSessionMessages 和 forkSession；helper 与运行时都在实例私有环境中执行，不切换 broker 的全局 HOME。SDK 使用原生 `claude_code` preset，不替换原生模板，不传模型/provider/effort 覆盖参数。

运行中输入由 SDK 队列接收，原生写入或回显不等于业务完成。接收确认由公开历史查询核对输入 UUID 和完整冻结信封后保存；业务结算同时检查原生结果覆盖的输入与队列状态。查不到确定证据的已尝试输入保持待核对，不自动重送。正常业务完成后先交回原正文，在上级持久接收入口受理后才 fork 独立会话复盘；复盘失败保留已交付业务结果，提问、失败、中断不触发复盘。Claude 业务保留原生工具、Skills、MCP 和插件发现，只追加 Bernard 内部 MCP、原生提示附加与 Hook，不再读取 Pi branch 的业务能力清单。审批和澄清由宿主交互交给真实用户，未答复不自动批准；内部复盘仍单独限制工具。各原生执行器的传输保护与 Pi 图片投影不同，不声称三者完全相同。

Claude 的完成／失败通知来源保存在 `claude_runs.source_context`，与任务、版本、原生会话及 `run_id` 绑定；worker 清理后或适配器冷恢复时只消费匹配的终态快照，不为通知重跑业务任务或调用模型。broker 冷启动扫描待通知任务时先本地加载对应适配器读取快照，不调用原生 prepare 或创建客户端；加载前来源保持未知。加载或恢复失败时不生成通知、不标记已通知，保留待后续扫描重试，其他执行器继续处理。

Antigravity CLI（`antigravity-cli`，别名 `agy`）的适配入口为 `connect/antigravity-cli/lib/agy-executor.mjs`，原生引用为 `agy-native://<UUID>`，用户配置根固定为 `<实例>/.bernard/home/.gemini`（支持官方桌面及 Android Termux 原生 `android_arm64` 构建）。自有宿主进程 `acp-host.mjs` 通过未修改原版 `agy acp --disable-telemetry` JSON-RPC stdio 通信，使用 `_meta.antigravity.systemPrompt.append` 注入分支指令，通过 ACP `mcpServers` 挂载 Bernard `tool-bridge`，并结合 `.gemini/config/hooks.json` 的 `bernard-agy-guard` 与宿主 `session/request_permission` 回调共同执行外发/递归/冻结/3-5-3 循环保护（即使 `mode: "bypass"` 获宿主 `allowDangerouslySkipPermissions: true` 授权，也绝不裸传 `--dangerously-skip-permissions`，计划确认和用户提问仍经 `NativeInteractions` 交认证用户）。自定义 Gemini 网关场景可在 `.gemini/antigravity-cli/settings.json` 配置 `{"modelProvider":"gemini"}`，并在 `0600` 权限的 `.gemini/executor.env` 配置 `GEMINI_API_KEY` 与 `GOOGLE_GEMINI_BASE_URL`（不含尾部 `/v1beta`）；OAuth 场景可通过 `start.sh --native agy -- acp --login` 登录，代理配置在 `config/native-executors.json` 的 `antigravity-cli.proxy`（自动保留 `127.0.0.1,localhost,::1` 于 `NO_PROXY`）。因原版 `agy acp` 不提供 `session/fork`，业务完成后的隔离复盘关闭业务宿主后启动独立只读复盘会话，并通过 `bernard_review_read(path="@transcript")` 有界读取业务转录摘要。具体说明见 [Antigravity CLI 适配说明](../connect/antigravity-cli/README.md)。

新准入且无较新输入的运行可用已核验的本版本准入来源报告启动前故障；有新内部输入时先使原来源失效，取得原生完整信封与 ACK 后才采用该输入的来源。未知、冲突、运行未结算或绑定不符时保持隔离，不回退旧任务渠道；既有无来源快照的历史记录不自动补绑。快照只保存来源元数据、原生定位和消息引用，不保存聊天正文。

普通 Codex 插件的 active/read-only 接入与独立 `sync-pi-mcp.py` 不属于上述 broker 生产执行链路；不据其只读规则推断 broker 分支的能力。无现行入口的旧 `lib/codex-worker.mjs` 与 `lib/mcp-sync.mjs` 已删除。

## main 提示与最终决定

固定宿主提示位于 `core/agent/prompts/`，由 `src/main-prompt.ts` 按 role、tasks、delivery、reply 顺序启动加载；`main/review.md` 随源码加载并用于本轮事件消息。Bernard-mem 的使用方法与共同 charter 由独立 `@bernard/mem` 装配到 `bernard_memory`，不再加载宿主 `common/memory.md` 或实例运行副本 BERNARD_ENTRY。`Bernard/ENVIRONMENT.md`、SOUL、USER 每轮开始读取，整轮工具循环使用该快照；SOUL/USER 可为空，现有文档不覆盖。Pi、Codex、Claude Code 复用随包 charter 原则与 evolution-policy 完整原文，加上独立 bindings 的公共 API 映射；旧 AGENTS/charter/WORKSHOP/BERNARD_ENTRY 和 CSV 工坊流程不作为加载回退，旧文件保留。

原版 Pi 的基础、docs、安装路径和原生资源发现保留；不复制 Pi 文档、不新增 SYSTEM.md。Bernard 自有扩展对 main 只修改命名段和公开 skills 选项，不覆盖整个系统提示。实例装配失败会同时阻止工具和最终决定受理，恢复文件后下一轮重读。风格唯一来自 SOUL；默认模板只在初始化缺失时提供。

每次正常启动按运行根 `config/.env` 重新生成模型配置，main 命令同时显式指定模型和推理级别，覆盖恢复会话中的旧设置。系统段 `bernard_runtime` 每轮从实际 Pi 会话重建当前 provider/model、API、推理级别、窗口及输出上限；不包含密钥、地址或原始配置。旧会话、摘要与任务记录保留；其中的旧模型自述和旧 JSON 回复约定不代表当前配置。该段原位替换，不逐轮追加运行事实消息。修改模型配置后需重启实例，运行中不热读 `.env`。

普通输入和后台审阅最终直接回复普通文本，正文上限 128000 个 UTF-16 单元；Markdown、代码围栏和 JSON 示例原样交付，不再从正文解析 send/message 控制对象。最终正文为空或纯空白时不发送文字；不把 `NO_REPLY` 当控制指令。有内容时保留原始文本。成功回合的空白视为静默，模型异常与中止仍按失败处理。是否交办与是否回复互不绑定，不调用 tada_tasks 也能静默。

后台审阅资料由程序标记 `external_delivery_allowed`；只有绑定合法外部渠道时才允许普通文字或附件外发。`internal:main` 仍可在原授权内使用内部协作，但不外发普通文本；选择需要收件人的产物、附件或 `result_for` 会被拒绝。此类未绑定回合的失败只保留原故障记录，不再生成一条同样没有收件渠道的故障审阅。已有失败且未保存决定的回合不会因更新或 `main_retry` 自动重放。

普通轮和审阅轮需要附件、内部协作或最终结果标记时调用 `bernard_main_actions`，参数为可选 `attachment_ids`、`team_messages`、`notification_updates` 及 `result_for`。每条内部消息只含 background、message 和可选 attachment_ids；不接受目标、来源、版本或权限字段。附件 ID 必须来自本轮已登记快照且不能重复，普通轮尚无新附件登记接口。工具只暂存本轮完整选择，再次调用替换此前选择，省略数组等于清空；不需要时直接回复文字即可。调用绑定当前原生轮次及已校验来源，不允许跨轮暂存。

本轮正常结算并通过装配校验后，broker 同事务批准最终文字、附件及内部消息；失败、中止及结果不明时不执行暂存选择，也不自动重跑。只选附件时最终可用空正文，仍交付批准附件。用户发送沿既有 outbox，内部消息独立交 Router，不因内部失败重发用户消息。同一交办不得同时通过 tada_tasks 和团队消息重复提交。通用同步 conversation 只向原调用连接发送 `assistant.commentary`，最终另发 `assistant.completed`；WebChat 中间正文通过带消息编号的 ACP 更新和 catalog 交付，已绑定的 deferred IM 渠道作一次即时投递，ACK 不明不自动重发。不转发工具结果；错误反馈仍为独立系统投递项。已保存的旧交付决定继续使用原有持久结构恢复，不重新解释历史正文。

### 为指定工作追加通知

main/broker 可保留原渠道回复，同时将 main 批准的最终文字追加投递到已配置的本人 IM 渠道，不改变 `origin`、授权、任务执行器或历史读取范围。可信轮次上下文的 `BERNARD_NOTIFICATIONS` 提供目标 `target_ref`、当前来源的已登记绑定及本轮实际结果候选；不接受任意收件人或群 ID，不把通知变成跨渠道任务接管或原生审批入口。

用户回合通过 `notification_updates: [{op:"add",work_ref:"route:实际回执",target_ref:"实际目标"}]` 登记，`remove` 取消。支持任务开始后追加；只有正常 main 批准事务才生效，工具返回 staged 不表示已发出。工作最终关联到 `task:完整ID@版本`；单目标 route 在尚未准入时可等待解析。多目标 route 无统一承办事项时拒绝猜测，main 需明确实际任务版本。旧版本、取消、不同来源或失去渠道配置时保留具体错误，不回退其它渠道。`tada_tasks.read` 返回通知引用及绑定/投递状态。省略 notification_updates 只清本轮草稿，不删除此前已批准绑定。

真实结果审阅结束时，main 用 `result_for` 标记最终正文；broker 复核工作来源、实际终态、版本以及本轮报告/上游委派的绑定。普通进度、问题、控制故障、静默或同时新增必要后续 work 的回合不能形成最终额外通知；route 的 completed 不是业务完成。业务验收仍由承办方及 main 判断，不新增统一交办实体。最终正文需能独立说明哪项工作的结果；追加投递第一版只发送文字，不扩大 Webchat 附件能力。

绑定保存在 `main_notification_bindings`，独立投递及确认保存在 `main_notification_outbox`，与 main 的正常批准事务衔接。Webchat 仍以 catalog 正文交付；额外渠道独立排队，同一真实结果/目标只保存一条投递。重复登记不重复发送；追加与完成同时发生时可补投该工作已明确批准的最新最终结果，不重新生成或重跑业务。取消阻止尚未尝试的投递，不撤回已发消息；重新登记可恢复未发送且仍有效的记录。

投递沿用原有 Connect 接口和最多 5 次有限重试，共用渠道并发上限；一边失败不重发成功渠道或原工作。重启恢复 pending，sending 标为 uncertain，不盲目重送；明确 ACK 不可核验、连接中断可能已投递的记录也保持 uncertain。上游 `/send` 没有幂等键，不承诺 IM 端严格一次。`main_status` 可见 notification:编号，已明确失败且仍有效的记录可用 main_retry 单独重试；uncertain 需先人工核对。故障只经原渠道交 main，一次反馈，不递归镜像回失败目标。

main 的内部协作也可提出原请求范围内必要的新任务，例如开发完成后的独立审阅，不要求后续任务已有 ID 或用户逐项重述。main 提交充分背景及请求，并在直接交 branch 时明确执行器、`runtime` 和 `native_options`；sRouter 只决定新建/续办的去向，不增改执行选择。批准事务同时写入 broker 私有 `main_message_authority`：根原文取自真实 main 用户输入；审阅回合沿程序绑定的输入投递、任务各版本受理回执、来源表和 main 批准记录追溯，保留初始请求及后续本人修订，不把内部消息写成新的用户 `confirmation`。新工单自动附上根请求、任务/消息来源链和实际 main 委派，Router 的输入快照及任务来源表继续留存本次受理关系。普通 branch、资料正文、引用 ID、自报 role 和转发不产生新建权限；main 审阅这些资料时，授权仍只能来自其可核验的任务根请求。

同一次 main 执行含 steer 时，委派根保留初始 `request`，并在 `steer.inputs` 按受理顺序保存本次批准覆盖的全部用户原文、来源渠道、时间及版本，连同运行代次和授权版本提供给 Router 与新工单。Router 必须同时遵守后续修订，不能只读初始正文。仅封口且上下文、消费、答案覆盖版本完全一致的执行可以建立此快照；追加输入不单独充当新授权根，内部新建仍共享该根预算。批准后原文、输入渠道或版本变化、未决批次均使旧快照失效。

新建准入在 Router 准备前及写入事务内复核 main 装配与批准关联、根原文/来源、任务版本及预算。来源需完整且属于同一 project/channel；无法追溯的历史、非 main 根请求、来源歧义、过期任务版本或控制故障回合不获得新建权限，保留具体拒绝与去重错误回执，不猜测授权或回填旧消息。默认最多 8 条上游任务/消息链记录，每个根用户请求累计最多 32 个新建操作，直接 branch 与团队消息共用该预算，跨同根消息、广播目标、重启和重试按持久准入操作去重计数；待准入和已受理后失败的操作仍计数，执行失败不返还。不自动重置或绕过这些限制。已受理计划按原操作回执恢复，不重新规划或重复建任务。范围与必要性的自然语言判断由 main 及接收节点在原请求和有效约束内完成；sRouter 只选路，程序校验来源和结构边界，不声称能用字段校验判定所有语义扩权。用户执行器偏好保留在根原文中；全部执行器及原生选项仍经原有宿主策略校验和冻结，本功能不授予额外权限。

上限 8 条按去重后的任务版本/消息记录总数计，不是拓扑深度；同一任务的不同受理版本分别计数。批准后任一上游任务版本前进会使旧来源失效，重试不刷新授权；main 需重新审阅最新来源，失效的是祖先时，仅重发当前下游消息不保证恢复。预算原子性依赖受支持的单 broker、单数据库连接及串行 Router，并在受理事务内复检，不支持多个 broker 同写一库。

已移除独立 LLM 路由器（sRouter），其原职责拆分为“发起方（`main` 或跨领域发起方）显式选目标 + broker 确定性同步校验与路由”：
- `main` 通过 `tada_tasks` 直接向 broker 提交工作单（新建省略 `task_id`，续办/恢复显式填写 `task_id` 与可选 `expected_revision`，并显式指定 `executor`/`runtime`/`native_options`），broker 同步校验权限、目标、策略与原生会话状态后直接落账准入；无副作用的拒绝以 `effect: 'none'` 返回给 `main` 当轮修正。
- `main` 在 `bernard_main_actions.team_messages` 中显式填写 `work`（新建/续办）、`target_task_id`（向活跃任务补充信息）或 `reply_to_message_id`（答复当前待答问题，对应 `[BERNARD_MAIN_EVENT]` 的 `message_id` 或任务目录 `waiting_message_id`）；`stageActions` 暂存时即同步校验，批准后由 broker 确定性投递或准入。
- 普通分支汇报（progress/question/completed/failed/cancelled/notice）在通过 broker 来源与版本核验后确定性直达 `main`；协作分支结果确定性回传主推进者；`peer_request` 由发起方从 `header.peer_domains` 显式指定 `target_domain`，经子实例与上级 broker 双重确定性校验（阻断自循环与协助方级联）后直派目标领域实例。
- 定时请求（`scheduled`）由 `main` 交办时只允许新建普通本地分支，不续办既有任务也不转派领域实例。

历史 SQLite 中若仍存在旧 `mode=router` 记录，Observer 继续保持只读展示，不迁移或改写历史库。

`terminate:true` 使用原版 Pi 工具接口在受理后结束，不追加确认尾答。`effect=none` 可据错误修正去向，但不能重写正文或代选执行选项；unknown 先核对持久回执，不盲重投。blocked 保存具体失败原因，不创建空准入批次；受理不等于接收或业务完成。拒绝目标与接受目标均有持久记录，投递失败不重新选路；`team_retry` 只重试尚未受理的失败选路，旧计划及原生接收限制不改变。

程序独立保存 front 用户原文、A2A/定时原始请求与上级整理正文。前者是授权证据或协议资料，后者是原样交办，不互相冒称。提交指纹覆盖完整工单与执行选项。后续补充仍是新交办，旧编号为事实线索；不强制原负责人，不为效果不明的执行盲目新建重做。

`team_deliveries` 按目标独立记录 pending/inflight/delivered/blocked/failed/obsolete，Pi 和 Codex 均使用同一队列。首次运行合并尚未尝试的合格消息，运行中通过各自公开 steer 接收后续输入；原生受理不等于持久接收。执行器核对完整程序信封、冻结正文及原绑定会话，返回自身验证的原生 receipt 后幂等 ACK；通用账本不规定 receipt 的原生字段格式。唯一 main 在 prompt hash、session ID 和原生 user entry 均由宿主 ACK 核对后，将 `delivery_id` 的接收证明写入 `main_native_receipts`；后续对账直接核对该索引和信封摘要，不解析可能含多 MiB image block 的整条 main JSONL。重启先查原绑定执行器和会话，已收只补确认，再检查任务取消、改版或结束状态；损坏、不可查询或已尝试但无确定回执时保留 blocked，不盲目重投。main 入队同样不代表接收，具体信封在原生轮次绑定点确认。受理、原生接收与业务完成分开查询。

回执核对由同一投递批次共享，结果传给执行器，不在下层重复读取。活跃 Pi 分支复用原生 context 边界及已有 SessionManager；文件身份/版本和当前 leaf 一致时可复用已落盘的活动分支证据。冷恢复对同一未变化会话只顺序扫描一次，逐条解析并只保留 header、父子关系、候选回执和最新 user entry 等元数据，不把工具正文留在回执缓存，也不再用 SessionManager.open 二次载入。扫描仍拒绝损坏记录、重复 ID 和非法 parent graph，精确信封必须位于最终活动分支；文件替换、截断、改写或分支变化会重新核对。扫描期间的并发追加按暂时等待重新核对，不将已完成的原生写入永久停在损坏证据状态。任务取消、改版或结束前，仍先检查原绑定会话中的既有接收证据。

Codex 在适配器内通过公开 `thread/items/list` 分页核对；旧 CLI 会话改用公开 `thread/turns/list` 分页，不由 broker 解析其 rollout 文件。核验包括原生 thread、client ID 和完整信封；首轮合并消息可共用一个 client ID 和原生 user item，各条信封分别确认。`clientUserMessageId` 不是原生幂等键，同 ID 重发仍可能新建轮次；请求丢响应或查询失败时保持不确定，不能据无 ACK 自动新开 turn。

inflight 遵守 due，正常及时 ACK 仍由原生事件完成。blocked 使用任务、执行器、准入、main 回合及会话文件的轻量元数据检查条件变化；启动对账和条件变化会唤醒，不能推进且条件未变的长期阻塞不反复解析历史。临时等待容量/执行器/准入保留 30 秒兜底，条件变化仍可在常规调度时提前检查；显式重试仍沿原权限及恢复限制。状态通知从活跃原生会话取得最新 user entry，冷会话只缓存文件版本、任务版本与 entry ID，来源关联仍查现有 ACK；按确定后的来源判断 final_only，再准备附件。任务原始来源不能覆盖后续合法内部消息的来源。

上述 Pi 回执扫描与调度优化不新增进程、数据库迁移或堆上限配置，不修改 Pi/插件，也不裁剪既有聊天或新增工具结果。原版 SDK 仍持有完整历史，流式扫描的瞬时成本也取决于最大单条记录；不据此保证任意历史规模均不会耗尽内存。大历史专项可执行 `node --experimental-strip-types --test core/agent/tests/broker-memory.integration.mjs`，只生成合成材料。

tasks 的 `pause_reason` 区分 waiting_reply/manual/interrupted/unknown，`waiting_message_id` 关联当前问题。Pi 和 Codex 共用等待答复策略：只有 Router 选中、版本一致、来源一致且回复关联覆盖当前问题，才按原名额恢复同版本同会话；无关补充不占注入锁，后到的有效答复可先处理。人工暂停或中断不因投递重试恢复。已绑定消息不随执行器或会话变化改投；已有原生接收证据未知时保留待核对。

普通用户回合可能没有 `in_reply_to` 或 `related_message_ids`。Router 判断确为某个待答问题的答复时，在该目标投递填写 `reply_to_message_id`，broker 校验它属于目标 branch 的当前问题、同一版本及相同 role/project/channel，并随已受理计划保存到 `team_deliveries`。不能同时对该目标提交任务变更；无关补充不填该字段。接收时再次核对当前等待问题，过期关联失效，人工暂停／中断不恢复。既有内部消息的来源关联仍可用于核对待答问题，原始消息及 ExecutionContext 不改写。

目标在选路受理后、原生接收前已经完成或失败时，投递保留 `blocked/requires_task_action`，向 main 生成一次去重控制故障通知，单纯重试不复活任务。main 确认在原授权内续办时提交新的处理请求，Router 建立任务动作及依赖投递；动作准入后绑定真实新版本，旧版本未接收的投递记为 `obsolete`。原计划不重写，故障通知失败不递归。此次补充只调整新建库定义和新消息链路，不新增旧库升级或回填。

`final_only` 只将包含附件的普通 artifact/notice/progress 投递延后到任务结束，并以该目标实际选择的附件为准。question 和 failed/interrupted 等阻塞反馈即使携带附件，也照常交 main 决定是否通知用户，避免任务等待答复、问题却等待任务完成的循环。

团队消息初始化只创建当前结构，并保存 `broker_schema_migrations` 的 `team-messaging-v1` 标记；当前库重开会校验结构，不自动转换旧库。消息表及准入记录的历史转换代码和专用测试固定存放于本地 `.local/legacy-migrations/`，由 Git 忽略，不纳入源码分发；正式运行代码不依赖该目录。未转换的旧消息库明确报错，需要停机后单独处理，不能当成空队列继续运行。已有 broker 锁存活时仍拒绝打开写库；实际数据和备份不会因本次源码整理而移动或删除。

ExecutionContext 使用 `tasks.sqlite` 的 execution_contexts、execution_receipts、execution_tasks、execution_reports 保存确定性关联。接入层建立来源及模式；broker 校验本轮装配回执后写入原生会话/轮次；只有真实 routes 受理记录可建立 receipt，工具正常返回后记录 tool_finished，只有已落库的合法 branch 报告可建立 report 关联。消息动作使用内部 linkMessageTasks 核对已受理计划、真实操作回执和来源 ctx 后关联 execution_tasks，不伪造 routes 请求。字段级更新不整份覆写；上下文不进入模型提示／回执，不提供通用 ctx 工具。routes.context 仍是 Router 对话资料。

执行观察继续使用该上下文链，在 `execution_contexts` 追加 `session_file`、`parent_context_id`、`source_route_id`、`source_message_id`、`run_status`、`ended`、`error`，不新增观察表。Router 每次独立执行记录为内部 `mode=router` 并关联父上下文及来源；Main 沿用原上下文的 `id`、`session_id`、`turn_id`。Router 记录只用于关联，工具授权仍使用原始调用方上下文，不向 Router 传递调用方 token。Router 计划校验尝试直接从本次 Pi 原生会话的 `tada_route` 调用和工具结果只读解析，不另行持久化。开始时间为上下文 `created`，不保证精确模型启动时间或独立执行计时。旧上下文缺少扩展字段时，Observer 显示 Router 执行关联缺口，不影响读取原有请求、消息、任务或交付记录。

mem 不再逐请求注入来源编号说明；来源指纹、原生引用、可选 source_ids、知识和修订、检查点及原生工具配对继续保留。固定段与工具排列的模拟请求检查不代表真实缓存命中测量。

本阶段不提供 Web 全量聚合展示或新的历史库；broker main 的 `bernard_chat_history` 默认直接只读当前实例 `tasks.sqlite/main_turns` 可见账本，不读取 Pi 原生会话，也不需要独立 main-history 配置、schema 或 capability 投影。省略 `channels` 时覆盖全部外部实例来源，显式 `channels` 只是结果过滤。旧分叉的聚合页与 legacy Connect history reader 不是此实现的数据源。各渠道的独立新建/切换/删除会话、目录及模型变更命令在此模式禁用，避免某个窗口重置或改变全局 main；模型仍由 `config/.env` 中 MAIN 组配置决定。

下文若出现旧 Connect 托管描述，只作历史说明。统一启动器只接受 broker 托管与固定原版 pcon，不提供旧 fork 回退。

## 操作准入与恢复

Router 输出的结构化操作逐项保存于 `branch_admission_ops`，以批次回执和 seq 唯一关联，幂等键沿用 `${receipt}:admit:${seq}`。单项 action 是一个 JSON 对象，status 为 pending/admitted/failed，分别表示尚未准入/已落实/确定失败；result 保留落实时的任务 ID、版本及快照，error 保存最近准入错误。任务本身的执行状态仍在 tasks 中，admitted 不表示任务已完成。`branch_admission_batches` 只保存批次身份、顺序和 pending/completed/failed 状态，空批次也有稳定回执，不是新的任务账本或依赖图。

整批先校验，再在一个事务内保存全部操作；已有任务控制排在新建前，同组保序。同一任务的待处理操作不能相互越过，不相关的暂停/取消不被等待新建名额的操作挡住。需要名额的新操作仅保存明细，名额可用后才创建任务、会话和目录；占用计数合并 queued/running 的任务 ID 与尚未释放的执行器 ID，取消中的工具真正结束前仍占名额。来源先保存，恢复只继承批次原有来源，不猜渠道。

新建操作不能携带 `task_id`；普通派单和团队消息共用字段校验。调度逐项隔离错误：无效操作、损坏 JSON 或已不存在的目标，在没有已执行子回执时记为 failed；同批次同目标的后续操作一并失败，不越过失败的前提继续执行，其他独立操作仍可准入。未知／存储错误以及已有执行子回执的收尾错误保留 pending，凭原回执恢复，不重复应用任务变更。每个故障操作最多生成一次绑定 main 的控制通知；A2A 不因此进入唯一 main。

批次仍有待处理项时保留 pending，全部结束且含失败项时标记 failed，不生成成功的父回执；已成功的子回执保留。Router 和查询回执包含 `failed_operations`、`admission_errors`，部分失败不能显示成 completed。依赖失败操作的投递保持 `blocked/admission_failed`；调度投递和 worker 首次装配都拒绝未准入／失败依赖，重试不绕过条件。修正失败请求时只提交需要处理的操作，不重发已经部分落实的整批。本次不添加旧数据升级或回填。

任务变更与子回执在同一事务中保存；单项进度推进中断时凭子回执补齐，不能重复应用操作。最后一项的状态推进与批次完成回执同事务提交，完成后不再重写回执。调度只取 pending 明细、queued 任务及占用 ID，已完成历史不进入热扫描；Router 只在聚合结果实际变化时写回。500ms 唤醒保留，不通过延长间隔掩盖重复工作。health 的 waiting_new_branches 只计等待新建，waiting_admission_operations 计所有未准入操作；路由中的历史字段 pending_branches 仍表示未准入操作数，不能当活跃分支数使用。

准入初始化只创建当前 `branch_admission_batches`、`branch_admission_ops` 及索引，并保存 `admission-ops-v1` 标记；已有当前记录继续使用。发现未转换的 `branch_admissions` 时明确报错，不自动拆分或重做其中的操作。历史转换实现随消息转换一起保留在本地 `.local/legacy-migrations/`，不参与正常启动和调度。

## 原版循环保护

源码依赖精确固定 `pi-death-loop-guard@0.1.2`，安装方式仍为 `install.sh`。自有 `core/extensions/loop-guard.ts` 仅校验包身份、固定配置并调用原版入口；main/A2A 通过生成的 Pi 配置，Router SDK 和 Pi branch 通过 Pi 公开 resource loader 加载，每个实际会话一次。SDK 不直接用 Node 导入 node_modules 下的 TypeScript。原生 Codex 不加载该 Pi 扩展，以下 Pi 策略不代表 Codex 已具有相同保护。

配置不继承宿主同名变量：启用，WARN=3、BLOCK=5、ABORT=3，IGNORE_TOOLS 为空，IGNORE_ERRORS=false、USE_TERMINATE=false。相同工具、规范化参数及不变结果连续出现时，第三次完成后提醒模型，前四次执行后阻断第五次，当前请求累计三次阻断调用 abort。成功和失败都参与；新请求清零、不同扩展实例隔离。原版并行结果按完成批次推进计数，不能把每个并行调用当一次串行推进。

旧连续两批失败硬停、全工具关闭和强制 tool_choice=none 已删除；ToolFailure、错误结构、脱敏、来源权限、外发限制及图片/请求体保护保留。警告和工具细节不直接投递 Web/IM。中止后保存已有会话与成果，branch 不把中止前的文字当作成功结果；Router 失败不自动重新规划，main 可处理下一条输入，A2A 按原协议返回状态，不经过唯一 main。

该版本只检测连续相同调用，换参或不同调用交替循环不在覆盖范围；只指纹文本，图片主要按数量区分。合法但结果不变的轮询也可能触发，不预设豁免。参数校验、未知工具或其他扩展提前拦截，可能不经过完整 tool_call/tool_result 链；不另建自研检测器或 LLM 判断。单次时长、总轮次、等待队列长度等预算未增加。

## Pi 临时 LLM 请求错误自动重试

启动准备为 main 生成 `retry.enabled=true`、`retry.maxRetries=19`，原版 Subagents 的 Pi branch 读取实例 Pi 配置；Router 及独立 Pi SDK worker 的内存配置使用相同次数。项目级 Pi 配置仍按原版优先级合并。固定 Pi 1.5.2 自身默认重试 3 次，Bernard 显式设为连续请求失败最多重试 19 次。沿用原版 2 秒起步、单次最多 60 秒的指数退避：2、4、8、16、32 秒，随后最多 14 次各 60 秒；全部耗尽累计等待 902 秒（15 分 2 秒），不含请求本身耗时。成功后清零，等待可中止；服务商 SDK 可能另有请求级重试，19 次不是全部 HTTP 请求总上限。

只处理原版识别的临时 LLM 请求错误，不自动重放已执行工具、不重新派单、不重做已批准投递。main 最终回复不再有 JSON 格式纠正循环。工具重复调用仍由原版循环保护处理；原生 Codex 不使用此 Pi 配置。修改后需正常启动准备并重新创建相关进程才能统一生效，可继续恢复已有会话；运行中的进程不因设置文件变更自动更新重试策略。

## 按角色选择模型

main 与 Pi branch 各用独立 provider，可配置不同地址、模型、协议和密钥：

| 用途 | 地址 | 模型 | API 协议 | 密钥 |
| --- | --- | --- | --- | --- |
| main 对话与通知审阅 | BERNARD_MAIN_BASE_URL | BERNARD_MAIN_MODEL | BERNARD_MAIN_API | BERNARD_MAIN_API_KEY |
| Pi branch 执行 | `config/pi-branch.json` 的 base_url | model | api | api_key |

`.env` 中 `BERNARD_MAIN_*` 留空时使用公共 BERNARD_BASE_URL、BERNARD_MODEL、BERNARD_API、BERNARD_API_KEY。API 可选 `openai-responses`、`openai-completions`、`anthropic-messages`、`google-generative-ai` 或 `google-interactions`（Pi 1.10.0 Google AI Ultra 同款 Interactions 协议，使用 `POST <baseUrl>/interactions:createPerUserQuota` 并自动开启 `authHeader: true` 以 `Authorization: Bearer` 鉴权），各组可以混用。也可设置 `BERNARD_PROVIDER=google-ai-ultra` / `BERNARD_MAIN_PROVIDER=google-ai-ultra`（以及 `config/pi-branch.json` 的 `"provider": "google-ai-ultra"`）直接使用 Pi 1.10.0 内置 Google AI Ultra OAuth 登录（免填 `base_url` 与 `api_key`，可通过命令行 `start.sh [--profile <名>] --native pi -- auth login google-ai-ultra` 或在已认证的 Webchat/IM 会话内发送 `/login-google [profile]` 远程登录与续签；异地浏览器授权后复制最终 `http://127.0.0.1:<端口>/oauth2callback?...` 链接发送 `/login-google <回调链接>` 即可免重启即时生效，回调链接不会以明文保存在对话账本中；支持 `/login-google status [profile]` 与 `/login-google cancel`；所有 profile（含默认 `base`）的 Pi 运行配置与 OAuth 凭据均统一隔离在 `.bernard/pi/profiles/<名>/`，而对话会话 `.bernard/pi/sessions/`、任务库与共享记忆仍保持实例级共享；在 `config/profiles/<名>/` 中覆盖为 `google-ai-ultra` 时无需清空基础 `.env` 的 URL/Key，切回自定义提供方可留空或显式设 `custom`）。也可设置 BERNARD_MAIN_THINKING、_CONTEXT_WINDOW、_MAX_OUTPUT_TOKENS，留空继承对应公共设置。Pi branch 只从 `config/pi-branch.json` 读取，生成后不再继承 `.env`；Codex 与 Claude Code 使用各自实例原生配置；领域 Bernard 实例（`bernard:<id>`）使用其自身实例配置。配置变更后重新启动实例生效；已有 `config/.env` 不自动插入新字段，按模板补充即可。

生成的 Pi 配置仅保存环境变量引用，API Key 留在进程环境，不把密钥正文写入 models.json。Pi 1.4 使用 `$变量名` 解析环境引用，普通变量名字符串会被当作密钥字面量。每组独立 provider 也允许使用相同模型名而连接不同服务。选定模型不存在时直接报错，不回退到其他角色模型。

官方 `api.deepseek.com` 使用 `openai-responses` 时，启动器为对应模型生成 Pi 公开兼容项 `supportsDeveloperRole=false`，使系统提示按 `system` 发送。[DeepSeek 将 `developer` 当作 `user`](https://api-docs.deepseek.com/guides/responses_api/)，不能沿用 Pi 对 reasoning 模型的默认角色映射。此项随 Pi profile 的两组模型配置生成，不改变其他域名或协议，也不修改 Pi 本体。

原生 Codex 分支使用实例私有 Codex 配置，不跟随 Pi branch 的模型、地址或推理设置。当前版本已下线 `@bacnh85/pi-a2a` 与独立 A2A profile，不再生成 `.bernard/pi-a2a/`。

## 模型专用代理

在运行目录 `config/.env`（或对应 `config/profiles/<名称>/.env`）设置 `BERNARD_LLM_PROXY=http://127.0.0.1:7897`，随后重新启动实例。支持外部 HTTP/HTTPS 代理地址（可含用户名和密码），不支持 SOCKS/PAC；Bernard 不提供通用代理服务。

Pi 侧（`MainPi`、`pi-branch` 子进程、`/login-google` 令牌交换进程与 `start.sh --native pi`）不再在 JS 代码内劫持 `fetch` / `WebSocket` 或覆写 provider，而是统一通过 Node.js 原生环境变量代理（`NODE_USE_ENV_PROXY=1`、`HTTP_PROXY`、`HTTPS_PROXY`、`http_proxy`、`https_proxy` 与回环直连 `NO_PROXY=127.0.0.1,localhost,::1`）生效，覆盖全部 Pi 协议（含 WebSocket、Google API 与内置 `google-ai-ultra` OAuth 刷新），并保留 TLS 校验、代理故障不绕过直连。

当 `BERNARD_LLM_PROXY` 留空时：若启动进程显式设置了 `NODE_USE_ENV_PROXY=1` 及标准 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`，Pi 子进程将直接沿用该 Node 原生环境变量代理（并保证回环地址在 `NO_PROXY` 中）；否则会清理继承的代理变量并显式直连。该代理只注入 Pi LLM/OAuth 子进程，不改写 `pi-connect`（IM）、`broker` 自身通信或原生执行器；Codex、Claude Code 与 Antigravity CLI 仍使用各自原生代理配置（且不继承 `NODE_USE_ENV_PROXY`）。修改后不需要重建 Web；不要将含代理凭据的实例配置提交到源码。

## 按角色配置 Skill 与 MCP

在实例运行目录编辑 `config/agents.json`，固定两个 Pi 角色（`main` 与 `branch`），每个角色只有 `skills` 路径数组和 `mcp` 服务名数组。原生工具和 Bernard 内部工具由代码按角色提供，不配置 `tools`；`branch` 一节管理 Pi 分支。Codex 与 Claude Code 业务能力使用各自实例私有原生配置，不套用此角色清单；Bernard 只追加其内部工具和 Hook。

初始化或普通启动会补齐缺失的空模板和 `config/skills/` 目录，保留已有配置及技能文件。已有实例也可执行 `start.sh --init` 只补齐缺失模板；不要求重新安装依赖。初始清单均为空；领域协调与专业能力由各独立领域 Bernard 实例自行在其运行目录配置。以下为自行安装 `research` 技能和配置 `docs` 服务后的示例，不是默认安装的业务能力：

```json
{
  "main": { "skills": [], "mcp": [] },
  "branch": { "skills": ["config/skills/research"], "mcp": ["docs"] }
}
```

`skills` 直接填写一个 Skill 目录或其 `SKILL.md` 路径。**相对路径以启动时的运行目录为基准**，不以 config 文件或 branch 工作目录为基准；也支持绝对路径及显式指向外部的路径。可写 `config/skills/research`、`config/skills/research/SKILL.md`，或 `/absolute/shared-skills/research`。不会把 `research` 自动映射到默认技能目录；一个引用只选择一个 Skill，不递归启用整批子目录。保留原版 Skill 的 Markdown/YAML 格式及其相邻脚本、资源：

```markdown
---
name: research
description: 检索资料并保留必要来源的研究流程。
---
按任务要求读取资料、核对依据并交付结论。
```

`mcp` 引用 `config/mcp.json` 的服务名；该文件沿用 Pi 的 `mcpServers` 格式，支持原版 stdio/HTTP 配置和暴露方式。下例地址需要替换成实际服务：

```json
{
  "mcpServers": {
    "docs": {
      "url": "https://example.invalid/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "exposure": "direct"
    }
  }
}
```

`${DOCS_TOKEN}` 等环境引用可来自实例 `config/.env` 或启动环境；自定义变量放在 `config/.env` 的 IM 配置段之前。仅把 MCP 定义所引用的 `config/.env` 变量加入进程环境，固定运行路径不会被覆盖。令牌由原版 MCP 客户端读取，不注入角色提示。stdio 的相对 `command`（含路径分隔符）和 `cwd` 按实例根解析，未指定 cwd 时也使用实例根；普通命令名沿用进程 PATH。

缺失的角色或字段按空数组处理，不自动继承旧 Pi 全局/项目 MCP 和 Skill 清单。需要继续使用的服务定义及技能应放入上述实例目录，再显式引用。名称使用字母、数字、连字符、下划线；未知字段、重复引用、缺失定义、无效 Skill 或 MCP 命名空间冲突会在 `start.sh --check` 和启动准备阶段报错。检查只读验证结构、引用和基础服务参数，不连接 MCP、不验证服务登录状态；连接及认证仍由原版 Pi MCP 处理。

Pi 运行时通过公开 MCP `loadConfig`、资源发现及提示钩子提供所选能力；第三方 SDK 默认发现的 Skill 目录不会进入该角色的模型技能目录。显式 SDK 工具范围加入所引用 MCP 的命名空间匹配，保留 Pi 的 direct、deferred、codemode、hidden 行为。

Codex 与 Claude Code 的业务 Skill/MCP/插件由原版在实例配置根及可信项目中加载，保留原生权限和插件管理，不由 Bernard 枚举缓存或投影 Pi MCP。直接 Web/IM 外发、Bernard 递归派单及内部工具来源限制仍由追加 Hook 和内部工具处理。原生内部子代理不是 Bernard 的新任务；具体原版能力及其来源/Hook继承的验收边界见各适配器说明和 REVIEW。通用 Shell 和自定义 MCP 不构成系统网络隔离。复盘使用独立受限配置，不继承业务 YOLO 或业务工具目录。

配置和目录摘要在会话创建时读取；修改后重启实例以让已有 main 和后续任务使用一致配置。该配置管理会话提供的能力，不替代宿主文件权限或现有来源/外发限制，不修改 Pi/Subagents/Codex 源码。

## 实例文档与上下文注入

`Bernard/SOUL.md` 保存 main 的身份、人设与沟通风格；`Bernard/USER.md` 保存用户背景与稳定偏好。两者都是自由 Markdown，可直接复制 Hermes 同名文件的正文，无必填标题、字段、表格或分隔符，也允许空白。Bernard 的 USER 位于运行根 `Bernard/USER.md`；从 Hermes 迁入时将其 `memories/USER.md` 放到这里。文件内容由用户维护，仅注入唯一 main；router 和普通 branch 不额外加载这些文件，需要的任务背景继续通过原始要求和派单上下文传递。

main 每轮开始重新加载 SOUL 与 USER，内容不变时顺序与文本保持稳定，编辑后下一轮生效，无需重建会话。这里兼容的是文档正文格式，不照搬 Hermes 的会话冻结、记忆工具或字符额度；Bernard 保留自身的内部职责、权限和 Pi 提示装配逻辑。

SOUL/USER 继续按轮注入 main。默认 Web 已改用原版页面，不再带旧分叉的 SOUL 名称读取、头像定制、唯一 main 专页和全量交流聚合；不为恢复这些界面能力而修改上游源码。旧分叉中可选名称字段的解析代码仅作为保留实现，不代表当前原版页面已支持。

首次生成缺失的 SOUL 时，若已有 IDENTITY.md，则完整复制旧正文，避免猜测拆分导致丢失信息；USER 使用新模板。原 IDENTITY 文件保留，之后不再注入或同步。用户可自行把其中的用户背景移入 USER；已有 SOUL、USER 均不覆盖。源码改动需重新构建并启动后生效；本次仅修改公共源码，不操作实际安装实例。

`Bernard/ENVIRONMENT.md` 仅描述进程系统、架构、执行方式和设备用途，不配置路径或权限。初始化和启动时自动刷新标记区，保留区外人工补充；无法确认的宿主信息标为未知。支持检测 Termux、WSL 和 Docker 标记；必要时在 `config/.env` 设置 `BERNARD_EXECUTION_MODE=direct|termux|docker|wsl|vm`，该值标明为配置声明，不作为检测事实。缺乏标记不证明一定没有容器或虚拟机。环境描述不表示当前启动器已支持原生 Windows，平台支持仍以实际验收为准。

团队职责与 tasks 协作约定由内部代码维护，不生成 TEAM.md。运行根由代码注入，公共记忆根由接入显式配置，不再以知识/笔记 Markdown 目录作为保存位置，也不读取文档中的路径配置；不主动提供源码根。自有扩展通过 Pi 的公开 before_agent_start 钩子按角色加载文档，并从模型提示中移除 Pi 默认文档段的安装路径；不修改 Pi 包。实现路径仍供启动器使用，这不是隐藏文件系统或环境变量的安全沙箱。

每轮只保留一份实例上下文，内容未变时文本稳定；当前消息来源、任务状态继续走原来的运行消息。文档缺失、单文件超过32KiB、环境文件空白或链接到实例目录外时，本轮提示加载失败并阻止工具执行。恢复文件后下一轮重新加载。既有实例下次启动自动补齐缺少的文档，保留已编辑内容；初始化或启动均不要求用户维护 JSON/TOML。

## 文件归属

| 位置（相对调用目录） | 内容 |
| --- | --- |
| `config/.env` | 用户配置及凭据 |
| `config/agents.json`、`config/mcp.json` | Pi 三角色能力分配及 MCP 服务定义 |
| `config/branch-instances.json` | 同机下级领域 Bernard 实例（`bernard:<id>`）的接入声明与鉴权环境变量引用 |
| `config/native-executors.json` | Codex/Claude 原生运行选择；缺省节或空对象沿用原生配置 |
| `config/skills/` 或 JSON 中显式指定的路径 | 用户安装的 Skill 文件及其资源 |
| `.bernard/config/` | Connect TOML、Pi CLI wrapper |
| `.bernard/pi/` | Pi 模型配置、登录信息、main 会话 |
| `.bernard/agent/` | 事项账本、路由、执行分支会话及 broker 托管 main 的轮次和交付状态 |
| `.bernard/core/`（如已存在） | 不再使用的旧数据；启动不读取、不生成，也不自动删除 |
| `.bernard/connect/` | 渠道会话、路由、管理界面数据与媒体；旧托管方式另含共享交流记录 |
| `.bernard/home/` | 子进程隔离 HOME 与原生认证/会话；保留的实例规则/已验证工具目录不决定公共 mem 选根 |
| `.bernard/logs/`、`cache/`、`tmp/` | 日志、运行缓存和临时文件 |
| `Bernard/`（默认记忆根）或显式共享 root | `memory.sqlite` 与工具资产实际文件；无自动 Markdown 投影，实例身份文档仍在实例 `Bernard/` |
| `branch/yyyyMMdd/短UUID/` | 新任务默认工作目录及成果；已有任务保持保存的旧路径 |
| 用户指定项目目录 | 显式项目任务的工作文件及成果 |

依赖与构建位置（相对于源码目录）：根 `node_modules/` 为 Pi 等 npm 依赖；原版源码及 Web 依赖和 dist 在 `.build/dependencies/pi-connect-<commit>/`；`.build/cache/go-mod/` 为 Go modules，`.build/cache/go-build/` 为 Go 编译缓存，npm/pnpm 缓存也在 `.build/cache/`；原版二进制为 `.build/bin/pi-connect`。这些均被 Git 忽略，不进入源码分发。旧 `connect/bridge/` 与 `connect/pi-rpc/` 已删除，运行入口不再引用它们。

旧 Termux `bin/pi-feishu`、`boot/60-pi-feishu`、`pi-services/pi_feishu_service.py` 只服务已删除的分叉，现已删除。统一入口为运行目录中调用源码 `start.sh`；不再提供这些旧包装命令。此项未在真实 Termux 设备部署或验收。

安装和构建进程的 HOME、XDG、TMP 与包管理缓存指向源码 `.build/`。运行进程 HOME、XDG、Pi profile、TMP 及任务执行期间 npm/Go 缓存仍指向运行根，避免把任务数据写回共享源码缓存。启动层不因角色私有 HOME 隐式选择个人记忆；公共 mem 仅按显式绝对根选择，缺省由 launcher 提供实例 `Bernard/`。保留的 Bernard-mem 宿主模板首次复制，现行共同记忆规则来自公共包 charter + bindings，编辑旧实例规则文件不等于已向模型下发。进程可读取源码和系统依赖；这是文件归属约定，不是限制 AI 工具访问整个文件系统的沙箱。用户明确要求操作外部路径或外部工具自行写数据时，应另行审查其行为。

停止时按 Ctrl+C，启动器逆序停止它创建的进程组。启动失败时检查 `.bernard/logs/`。Unix socket 有长度限制，运行目录路径应简短；请勿将运行状态目录符号链接到外部。

## Bernard-mem 公共库与独立管理

记忆核心位于 Git submodule `core/bernard-mem/`，以独立 Node ≥22.19 包 `@bernard/mem` 提供工具目录、dispatch、MemoryStore、只读 catalog 及提示装配 API；TypeScript 先编译为 dist JavaScript 和声明，公共库不启动 broker、不提供内核 LLM、向量检索或常驻记忆服务。Bernard 的事项执行、任务台账与 main 上下文管理仍归各自宿主，`BERNARD_MAIN_*` 不属于记忆配置。

记忆根必须是显式绝对路径。独立 CLI 从 `--root` 或 `BERNARD_MEM_MEMORY_ROOT` 选择，不按 AI、cwd 或 HOME 推断；launcher 从实例配置或进程环境读取 `BERNARD_MEM_MEMORY_ROOT`，未设置才默认调用目录 `Bernard/`。Pi、Codex、Claude Code、Antigravity 如要共享必须显式选择同一 root，不自动按 AI 分库。各角色私有 HOME 不改变 mem 选根，共享记忆也不合并认证、权限和原生会话。`BERNARD_RULES_ROOT` 与 Codex 旧字段 bernardMemRoot 仅保留宿主接入/工具写入能力的配置语义，不是公共记忆根，也不再决定共享提示和工具资产的存放位置。真实知识、任务、会话及凭据不得放入源码。

SQLite `memory.sqlite` 是知识、事项记忆和索引的唯一真源，不再自动生成 `knowledge/`、`notebook/` Markdown 投影；Markdown 仅可显式导出知识。公共 `bernard_mem_memory` 的 entity 为 knowledge（含 notebook）、matter 或 tool。matter 记录事项状态和引用，不读取、迁移或驱动 broker `tasks.sqlite` 的任务；tool 保存实际 files（Skill 必须含 SKILL.md 及必要辅文件），DB 保存资产索引和指纹，保存不自动执行。旧 Markdown、CSV、Topic 分类目录不作参考读取，既有文件与旧来源正文不自动导入、迁移或删除。本次不编写迁移工具、不迁移实际数据；归档或历史恢复并非强制扩展。

唯一 main 与领域 Bernard 实例均保留公共 bernard_mem_memory 的完整读写能力（不再在工具 dispatch 层拦截 main 的 `entity: matter` 写入）。顶层 main 将事项转交下游时，不以建档作为交办或初步答复的前置步骤，由实际承办的执行器或领域 Bernard 实例按共享记忆协议负责建档与状态维护；当本实例直接承办或作为领域 Bernard 实例统筹推进时，可正常创建和更新 `entity: matter` 档案。已有知识与偏好维护能力、程序来源记录和 main 会话检查点不变，不迁移或删除既有档案。

新增来源只含指纹、角色和原生会话/条目定位，不复制聊天或工具正文；原文仍由 Pi/Codex/Claude 会话层保存。知识保存不要求 `source_ids` 或 `expected_revision`，也不检查来源数量、存在性、有效性或角色；来源仅为可选备注，未填写时新知识为空、更新保留原备注，显式空数组可清空。事实依据和适用范围由 AI 审校；同一 id 后提交的完整内容覆盖当前内容，修订在事务内生成。需要重试同一次写入时沿用 request_id 并先查 receipt，不同内容须使用新 ID；独立 MCP 缺少原生稳定标识时的自动请求 ID 仅在连接内有效，跨重连不能据此假设幂等。既有知识修订/restore 能力保留，restore 仍只需目标历史编号、不要求匹配当前版本；只读、目录边界与通用字段校验继续生效，不要求把历史恢复扩展为此次管理目标。知识正文按需检索，不自动注入固定条目或维护 MAIN.md；旧 `bernard-main` 按普通知识处理，没有专属 5000 字符或凭据格式门槛，既有同名文件/记录保留，知识更新不会触发固定知识重新注入，规则内容变化仍独立刷新说明。

独立 CLI 不启动 broker；旧启动 Pi 的包装已改名 `core/agent/bin/bernard-mem-pi.mjs`。公共入口及命令如下（示例路径需替换为本人选定位置）：

```sh
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs --help
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs init --root /absolute/shared-memory
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs doctor --root /absolute/shared-memory
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs call bernard_mem_memory \
  '{"op":"search","entity":"knowledge"}' --root /absolute/shared-memory
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs export note-id \
  --root /absolute/shared-memory --entity knowledge --output /absolute/exports/note.json
# 在自己的 GUI 编辑器中编辑完整 JSON，再保存；不直接编辑数据库。
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs save \
  --root /absolute/shared-memory --file /absolute/exports/note.json --request-id human-edit-001
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs stats --root /absolute/shared-memory
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs events --root /absolute/shared-memory
```

管理方案暂复用 Observer 的知识/笔记/Topic 只读展示，加 export JSON → GUI 编辑器 → save；没有新建编辑页。export 也支持 matter/tool JSON，Markdown 仅限 knowledge；输出必须显式指定文件，已有文件默认拒绝覆盖，需自行选择是否 `--force`。除显式 init 外，独立读取/管理接入不会为缺失库初始化；`--read-only` 或 `BERNARD_MEM_READ_ONLY=true` 禁止写入。doctor 只读检查既有库和随包提示，不证明原生 Hook、账号或模型效果。

公共 `prompt` 装配随包 charter 原则与 evolution-policy 完整原文，以及独立 bindings 的公共 API 映射，可输出文本或 manifest/hash/version。`config` 只导出指定文件，不自动改全局配置、不安装 Hook 或登记信任：

```sh
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs config \
  --root /absolute/shared-memory --client claude --section mcp --output /absolute/exports/mcp.json
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs config \
  --root /absolute/shared-memory --client claude --section hooks --output /absolute/exports/hooks.json
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs config \
  --root /absolute/shared-memory --client codex --output /absolute/exports/memory.toml
node /absolute/Bernard/core/bernard-mem/bin/bernard-mem.mjs config \
  --root /absolute/shared-memory --client antigravity --output /absolute/exports/bernard-mem
```

Claude 的 MCP JSON 与 hooks settings JSON 分别生成，不能把合并 section 当作单个原生配置直接安装；Codex 输出 TOML section，both 输出 JSON bundle 也不是原生配置；Antigravity 仅导出原生插件目录（包含 `plugin.json`、`mcp_config.json` 与 `hooks.json`，同一目录同时适用于 Antigravity 桌面版、IDE 与 CLI，用户可自行复制或安装到 `~/.gemini/config/plugins/bernard-mem` 或项目 `.agents/plugins/bernard-mem`）。生成的 Hook 命令使用 POSIX shell 引用，其他 shell 须显式适配。由使用者按原生机制合并选定 section、批准 Hook 信任并核验加载；不影响 Bernard 托管适配器现有的内部 Hook 管理。独立 mcp 是 stdio 服务；Codex/Claude hook 读取原生 `snake_case` JSON 并为 SessionStart startup/resume/clear/compact 和 SubagentStart 返回上下文，不假定 PostCompact 输出可注入，加载失败时向 stdout 返回原生 `continue:false` 停机信封；Antigravity hook 读取原生 `camelCase` JSON，以纯 Hook 方式在 `SessionStart` 动态注入 `injectSteps.systemMessage` 并记录 `prompt_emitted`，在 `PreInvocation` 做轻量健康门禁（正常返回 `{}`，失败返回 `injectSteps.errorMessage` 与 `terminationBehavior: "terminate"` 阻断本轮模型调用）。Hook 失败时 exit 0 只表示停机信封交付，不表示成功加载或允许继续，交付失败才非零退出。Pi 加载失败会拦截新输入及工具调用，恢复完整提示后才解除。MCP 连通、Hook 输出、宿主实际注入和模型遵守是不同证据，不能相互代替。

观测是本次公共接入的必要能力：AI 正文读取统计只计 actor=ai 的成功 `body_returned`，与 `metadata_hit`、CLI 默认 actor=human 的查看/导出分开，不证明模型采纳。核心 events 只保存客户端/身份、操作、对象/版本、读取范围、耗时、结果与提示指纹等元数据，不存正文。纯 readonly 不能写观测，工具返回的 `observation.recorded:false` / `reason:read_only` 须展示，不能把无事件说成未读取；Observer catalog 本身纯只读且不写使用事件，亦不是统计或 Hook 状态页面。读取统计只能反映已观测范围，不能当成原生真实模型行为验收。

broker 托管的 Pi、Codex、Claude Code branch 在正常业务完成后，先核验并保存原业务产物、提交业务完成状态、沿原路径向上级交付，待上级持久接收入口受理后才执行独立记忆复盘。唯一 main 以持久审阅队列受理为界；不等待审阅结束或 Web/IM 最终送达，也不把待路由消息或 notified_revision 当作受理。A2A 来源任务由自有扩展在真实任务工具回执的公开持久化边界确认回传，私有确认能力不进入模型正文或聊天记录；A2A 仍不经 main 外发。独立 Pi worker 宿主同样先返回业务正文，待前台会话文件实际写入匹配的 tada-result 后才启动复盘，只核对本次投递新增的记录，不另读前台完整历史；首次仅执行命令而尚无持久会话、或显式不保存会话时跳过复盘，业务结果仍正常显示。不因其它派单等待容量而压住已完成结果；没有上交确认宿主的纯扩展入口不提前复盘，记忆查询与维护工具不受影响。唯一 main、Router、A2A 角色本身及普通 Codex 插件／独立 CLI 入口不因此新增复盘。

复盘沿用当前 branch 模型、推理级别、协议及代理设置，不新增模型组、调度池或配置开关。业务完成、上交受理与资源释放分别管理：等待受理和复盘仍占原有 branch 名额，真正清理后才释放；复盘慢不再推迟上级取得原业务结果。失败、已中断或等待答复的业务轮次不触发；Pi 中仍有工具调用或排队输入的中间轮次也不触发。

Pi 复盘使用当前有效上下文的独立内存副本；Codex 使用公开 `thread/fork` 的 `ephemeral=true` 临时线程和原生 read-only sandbox。Bernard 适配层不为复盘另读全量原始日志，也不向业务会话追加复盘提示、工具消息、总结或压缩。临时会话的原生压缩与原会话隔离，业务最终答复保持。复盘只可检索／保存 Bernard-mem 知识、读取本地文本和保存已验证工具；Codex 的 `tool_search` 仅发现当前允许的内部工具，宿主按真实 fork 线程及 review 阶段二次限权，不提供业务 MCP、阶段报告、Shell、派单或发送工具，记忆 restore 被拦截。

共享工具资产保存在选定记忆根的 `tools/<id>/<内容版本>/`，经 `bernard_mem_memory` 的 `entity:"tool",op:"remember"` 保存完整 files 和说明后才进入共享检索。Codex 仍可用 `bernard_review_read` 核对原件，再用 `bernard_verified_tool` 原样复制到记忆根的 `tools/`（宿主可显式覆盖 toolsRoot）；单独复制返回 `indexed:false`，不能代替资产登记，也不能执行或改写项目原件、越界保存或跟随符号链接。宿主未启用工具文件写入能力时不提供此复制入口，公共资产保存不依赖旧规则目录。

任务版本变化、取消分支或宿主关闭会中止旧复盘与上交等待；复盘失败只记录复盘状态，不撤销或重复投递已完成业务结果，已提交的知识/工具不自动回滚。内部 `bernard_mem_context` 报告复盘状态及最近失败原因；任务库 metrics 另记业务就绪、等待上交、上交受理与复盘各阶段的时间和运行标识，记忆库 metrics 的调用／压缩计数按适配器实际记录，均不保存对话或工具正文。临时复盘对话不保存为聊天归档，进程退出不自动恢复或重做复盘。此能力通过自有扩展、公开 SDK 和原生客户端接口实现，未修改原版运行时或第三方插件。

## main 消息出口与聊天历史

本文 main 指 Web 与本人 IM 使用的“唯一 main”。A2A 使用独立协议会话调用 broker 并返回协议结果，不经过唯一 main；历史称谓“共享 main”仅指多个本人渠道使用同一个 main。

默认 broker main 绑定 Web 与显式配置的 owner IM。后台结果通过内部 main event 入队，由 main 选择回复内容及附件，再由 Connect 投递到事件绑定的渠道；不接受任意收件人或未绑定会话。A2A 与上级 Bernard 使用独立协议来源，不因此获得本人渠道历史。共享 main 启用时 `/send`、`/relay/send` 和会话直发入口拒绝旁路，不能通过清除 main-only 环境标记解除。AI 消息工具由自有 Pi 扩展拦截，A2A 内部协议消息继续使用原版插件。

共享 main/main-only 不自动展示 EventThinking、EventToolUse、EventToolResult：内部思考、工具调用及 tada_tasks 受理 JSON 等原始结果均不作为聊天消息投递，不启动 staging 自动进度时间线，并抑制初始自动开始提示。队列续轮的 instantReply 分支仍待补齐限制；启动器默认未开启该选项。普通消息和富卡片均跳过上述内部事件，也不将工具回执拼入压缩/relay的文本兜底。工具继续执行、返回给模型并保存在原生会话里，面向用户的进展说明和回复由 main 自己写；需要本人处理的实际授权交互保留。此改动阻止后续自动投递，不删除既有历史消息；重新构建 Connect 并启动后生效，无需编辑实例配置。

分支可通过 status 的 artifact 事件提交图片或文件。Connect 只从实例目录内读取普通文件并保存私有快照，拒绝越界路径与符号链接逃逸；单次最多8个、单个32MiB、合计64MiB。main 通过 attachment_ids 明确选择附件；投递前核对哈希，成功的文字或附件逐项记录进度，失败后重试跳过已记录部分。此机制不承诺网络中断时远端投递恰好一次。owner IM 适配器必须支持 DeliveryObservable，以便记录实际交付内容；当前飞书具备该接口，其他适配器须先实现后才能绑定共享 main。

broker main 的只读 `bernard_chat_history` 使用 `search`、`next`、`close`。数据源固定为本实例 `tasks.sqlite/main_turns` 中已入账的用户文本和 main 已批准可见正文；不读取 Pi JSONL、内部派单、工具、思考、附件原件或 Bernard-mem。省略 `channels` 时查询全部 external route；显式 `channels` 只过滤结果，不能扩大或缩小工具授权。`internal:`、`a2a:`、`upstream:` route 排除。默认近 7×24 小时，实际范围严格小于24小时才可省略 pattern；正则 flags 仅 `i/m/s/u` 且强制 Unicode，禁反向引用、环视和内联 flags。每页最多10条，游标绑定内存快照、活动 execution、实例与数据源身份，过期、close 或末页后必须重查。片段、扫描和累计预算有界；`incomplete`、coverage 缺口或零命中均不能解释为完整历史不存在。main 回复时间使用 turn created 近似时间，不代表批准、投递或已读。

该能力没有 `config/main-history.json`、schema/template、subject/channel binding、`same_source` 或 manifest feature version。产品按单用户实例工作；外部 route 若混入其他主体，现有账本没有逐行 subject 可供查询层拆分，必须修正入口。Pi/Codex/Claude 普通 Branch、branch-only／领域 Bernard、上级下级和其他实例不安装此工具，也不能继承当前实例 SQLite。

生效流程与普通代码更新相同：合并后执行既有 `start.sh --check`，按部署需要完成 `start.sh --prepare` 和生产构建，最后正常重启。check 不写状态，prepare 不启动，运行中 main 不热加载。源码实现和测试通过不表示当前实例已经更新；本能力没有独立配置开关可用于启停。

旧 `BERNARD_MAIN_HOST=connect` 的 Connect `/main/history` reader 使用 GET、内存凭证及 search/read/context，是兼容旧非 broker 入口的 legacy 实现；它不是 `ledger-v1`，不能通过解除 broker 工具禁用来复用，也不代表当前 broker 数据覆盖。后续若引用该旧 reader，只作历史说明。

Codex 托管分支通过上文 App Server 执行器工作，原生业务能力保留，并追加可写 Bernard-mem；旧强制只读 exec worker 已删除。读取已有 TOML 配置需要 Python ≥3.11，可用 BERNARD_PYTHON 指定；统一启动器使用自身 Python。原生 Codex CLI 不作修改。

领域输出、采集存档和报告验收要求来自当前任务或实例按需配置的 Skill，源码不预置业务平台规则。Pi 和 Codex 的来源记录统一只保留指纹、状态及原生会话引用，不按投资等领域工具名特判，不复制聊天或工具正文。

独立 `sync-pi-mcp.py` 只派生自己的 MCP 配置块，不携带领域工具预批准清单，不生成逐工具 `approval_mode="approve"`。运行脚本会重建它拥有的块，保留块外用户配置；安装或启动不会自动执行同步，也不清除个人配置中以前已写入的批准。App Server 分支的内部工具逐项预批准，外部业务 MCP 保留原生批准策略。预批准影响是否逐次确认，不改变工具可见范围、服务端权限或业务授权。

Pi 的 main、branch 通过上述 `config/agents.json` 引用分配 Skill/MCP；Codex/Claude 使用实例私有原生能力配置；领域 Bernard 实例使用各自独立实例配置。Bernard 内部工具仍由自有适配器追加，Skill 文本不构成新增工具权限。

## 工具错误与恢复

当前自有任务、记忆和聊天历史工具在失败时向模型返回 `isError=true`；错误正文包含 `error.code`、`message`、`retryable`、`effect`、`recovery` 以及能确定的 `tool`、`op`。已知校验错误额外指出字段、限制或当前版本，任务参数错误继续提供调用示例。错误正文做凭据脱敏及长度限制，不附请求全文或堆栈。`effect=none` 表示未产生本次写入或仅为只读查询；`unknown` 表示不能据此判断操作是否已经生效，不能当作未受理证明。具体恢复步骤以返回值为准，错误本身不增加授权。

`tada_tasks submit` 在发送前生成稳定回执。超时、断线或协议异常时返回 `read_task` 与对应 `op=read` 示例；先读取原回执确认状态，避免改写 message 再次提交。查询到后台任务失败仍是成功的状态查询，不等于工具调用失败；`business_completed`、`input_required` 等业务字段继续独立表达结果。任务客户端拒绝 null、数组及缺少 ok/data 的异常响应，避免调用悬挂。

main 会话检查点由 `core/agent/src/main-context/` 管理，只加载于唯一 main。预算按 main 模型上下文窗口比例计算：`BERNARD_MAIN_COMPACT_RATIO`（默认0.48）为后台摘要触发点，`BERNARD_MAIN_KEEP_RATIO`（默认0.12）为摘要后保留的最近原文，`BERNARD_MAIN_SUMMARY_RATIO`（默认0.037）为摘要长度上限且不超过 main 最大输出；触发点另受“可用输入×0.7”约束。三者须为0到1之间的小数，保留比例须小于触发比例。`BERNARD_MAIN_AUTO_COMPACT=false` 关闭自动检查点。旧的 `BERNARD_MEM_SOFT_TOKENS`、`BERNARD_MEM_KEEP_TOKENS`、`BERNARD_MEM_SUMMARY_TOKENS`、`BERNARD_MEM_AUTO_COMPACT` 不再读取。摘要以最近一条用户消息为目标准，后来的纠正覆盖之前的说法。候选检查点保存于 `.bernard/agent/main-context.sqlite`，不写入 Bernard-mem 记忆库；旧记忆库中的 checkpoints 表保留不删。

main 使用 `bernard_main_context` 查看状态或后台准备（status 返回当前预算）；`prepare` 异步运行，初始返回不表示摘要完成，`status` 含 `state`、`skip_reason`、`last_error`，失败保留原因和恢复提示，原始会话保留。各执行分支的 `bernard_mem_context` 只报告记忆根与复盘状态，`prepare` 明确报不支持；Codex、Claude Code 仍由原生宿主管理上下文。

第三方错误标记通过自有 Pi 扩展的公开 `tool_result` 钩子补齐：识别固定版本 Subagents 0.26.3 的已知请求失败格式，不根据任意成果正文中的 error 字样判断失败。Pi 循环保护使用上文的原版 0.1.2，不再使用两批失败硬停；外部 MCP 自身返回的业务字段仍由其服务端契约决定。未修改 Pi 或第三方包，也未改变任务执行与投递职责。

Codex适配的错误响应保留上述恢复元数据；MCP启动器区分配置、工作目录和执行阶段并输出安全的错误码。同步更新本项目Codex插件与后端源码，`backend-contract.json` 继续执行精确指纹校验；旧契约不会自动接受变更后的后端。

## 接入与平台

默认启动 Web、已绑定的 IM 与唯一 main。必须至少启用一个 IM，所有渠道需明确绑定用户和路由，不推断收件人。A2A 和 Codex 不因安装依赖自动启用，仍需独立配置身份、权限及入口。

`platform/termux/` 保留单组件服务和 Boot 模板，供后续设备对齐；它们依赖显式 `BERNARD_SOURCE_ROOT`，不能与统一启动器叠加启动同一实例。当前统一启动器的完整链路在 macOS 独立临时目录中使用模拟模型验收，Termux、真实模型、飞书和 A2A 收发须另行验收。不改设备部署，也不恢复历史 Pi 核心补丁。
