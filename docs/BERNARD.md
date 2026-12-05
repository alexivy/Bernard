# Bernard 自运维手册

文档版本：1

适用范围：Bernard 0.1.x，自运维与 Runtime Profile 第一版。

> 本手册是当前程序版本的操作资料，不是授权。它不能覆盖用户当前指令、宿主权限、安全边界或人工审批。第一版配置控制面仅提供只读诊断和计划，不提供配置写入、热切运行中会话、自动重启、部署或源码自修改。

## 1. 架构与职责

- **main**：唯一面向用户的持续入口；理解目标，显式决定新建或续办目标、executor（含领域实例 `bernard:<domain>`）、runtime 与 `native_options`，统一通过 `bernard_native_interaction` 处理本实例子分支的原生审批与澄清（无法决定时再用自然语言向上级或人类说明），并决定是否对外回复。
- **broker**：确定性控制面与账本；同步校验目标、策略、权限与来源并冻结快照，直接投递分支汇报、按发起方显式 `target_domain` 校验直派跨领域 `peer_request` 及 `collaboration_return` 回传，不再使用独立 sRouter LLM。
- **branch（含领域 Bernard 实例）**：在冻结的工单、运行时和权限快照下执行具体工作；不直接向用户或 Web/IM 外发。通过 `config/branch-instances.json` 接入的领域 Bernard 实例以标准执行器 `bernard:<id>` 注册，`consumesLocalSlot=false` 不占上级本地并发名额，并在自身独立的模型、能力与权限配置下维护按 `(parent_instance_id, origin_scope)` 复用的持久领域 `main` 会话。

Runtime Profile 只选择模型、连接引用和推理参数，永远不授予文件、命令、网络、MCP、Skills、外发或原生绕过权限。

## 2. 路径与所有权

| 区域 | 所有者 | 语义 |
|---|---|---|
| 源码根 | 发布/开发流程 | 程序、schema、模板与本手册的唯一源码真源 |
| `<RUN_ROOT>/config/` | 操作者 | 用户维护配置；prepare 不覆盖已有用户配置 |
| `<RUN_ROOT>/Bernard/` | 用户 | SOUL、USER、ENVIRONMENT 与共享记忆根 |
| `$BERNARD_MEM_MEMORY_ROOT/memory.sqlite` | Bernard-mem | 共享记忆唯一运行时真源；不从 knowledge/notebook Markdown 推断 |
| `<RUN_ROOT>/.bernard/` | 启动器 | 可重建的生成状态、运行投影、日志和会话状态 |

运行期手册固定投影到 `<RUN_ROOT>/.bernard/docs/BERNARD.md`，兼容清单位于同目录 `manifest.json`。main 应读取实例事实给出的路径，而不是猜测源码位置。

## 3. 生命周期命令

- `start.sh --init`：创建缺失的用户配置模板和身份文档；不启动服务。
- `start.sh --check`：只读验证配置、依赖、schema，以及已存在的运行投影；不创建运行状态。
- `start.sh --prepare`：验证后原子刷新 `.bernard/` 下的生成配置、Runtime Profile catalog、手册与 manifest；不启动服务。
- `start.sh`：先 prepare，再以前台监管方式启动当前实例；未启用任何 IM 渠道时默认以仅 Webchat 模式运行（启动核心 `broker` 与本机 Webchat，不启动 `pi-connect`，不需要 `BERNARD_WEB_TOKEN`）；启用 IM 时依次启动 `broker` 与 `pi-connect`。自动复用或以 `--branch-only` 拉起 `config/branch-instances.json` 中标记 `autostart: true` 的下级实例（可加 `--no-branches` 跳过）。加 `--with-ui` 同时启动 Observer 和 Webchat。
- `start.sh --branch-only`：仅启动核心 `broker` 供上级 Bernard 实例接入，不要求 IM / Webchat / Observer 配置或启动这些非核心进程。

安装、依赖升级、重启、部署和真实数据迁移是独立操作，不由 Runtime Profile 或只读控制面隐式触发。

## 4. 配置矩阵与生效时机

| 配置 | 真源 | 生成投影 | 生效边界 |
|---|---|---|---|
| 主配置与 Pi 角色模型 | `config/.env` | `.bernard/pi/` 等 | prepare 后的新进程；main 自身通常需正常重启 |
| 实例显示名 | `config/.env` 的 `BERNARD_INSTANCE_NAME` | `.bernard/config/instance.json` 及 UI/main 自举配置 | prepare 后的新进程；通常需正常重启 |
| Pi branch | `config/pi-branch.json` | `.bernard/agent/model-profiles.json` legacy shadow | 新任务；已冻结任务不变 |
| Runtime Profiles | `config/model-profiles.json` | `.bernard/agent/model-profiles.json` | 新 admission / 新任务修订 |
| executor policy | `config/execution-policy.json` | `.bernard/agent/execution-policy.json` | 新 admission；不改写已接纳操作 |
| native executor policy | `config/native-executors.json` | `.bernard/agent/native-executors.json` | 新 admission；权限与 runtime 分离 |
| branch instances | `config/branch-instances.json` | `.bernard/agent/branch-instances.json` | 新 admission；已冻结任务保持原执行器与绑定 |

实例显示名缺失时为 `Hybrid Super Agent`，只用于启动摘要、Webchat／Observer 的独立次要实例标识和 main 的实例事实。产品／助手品牌固定为 `Bernard`，`Webchat`／`Observer` 是模块名；浏览器标题分别为 `Bernard Webchat — <实例显示名>` 与 `Bernard Observer — <实例显示名>`。实例显示名不改变稳定项目／channel、路由、socket、数据与记忆路径、历史会话身份，也不等同于 SOUL 中 main 的身份或自称。修改后先 `--check`，再 `--prepare`；正在运行的进程不热更新。

### main 可见聊天历史

`bernard_chat_history` 是 broker main 的默认只读工具，不需要 `config/main-history.json`、subject/channel binding、`same_source`、feature flag 或独立 capability 投影。它只读取当前实例 `tasks.sqlite/main_turns`：省略 `channels` 时查询全部已入账外部来源，显式 `channels` 仅作普通结果过滤。`internal:`、`a2a:`、`upstream:` route 不进入结果。

此工具不读取 Pi 会话、附件字节、Branch 内部对话、上级/下级 Bernard 或其他实例，也不安装到 Pi/Codex/Claude 普通 Branch 或 `--branch-only` 领域 Bernard。现有账本不新增逐行 subject、不迁移、不回填；产品前提是单用户实例，入口若把其他主体混入同一 external route，查询层无法再按身份拆分。迁移前和未入账历史仍是 coverage 缺口；`incomplete` 或零命中不等于无记录。

代码激活只需按正常维护流程合并，执行既有 `start.sh --check`、必要的 `start.sh --prepare`／生产构建并重启。没有单独的历史配置候选或启用步骤；check/prepare 成功仍不表示当前运行进程已经更新。

## 5. Runtime Profile、Binding 与 Snapshot

`config/model-profiles.json` 版本 1 只有 `version`、`defaults` 和 `profiles`。Profile 不继承、不保存凭据，包含：

- `executor`；
- `connection_ref`；
- `model`；
- executor 明确支持的 `reasoning`。

投影为每个 profile 计算稳定 canonical digest。一次运行时选择可以引用 `profile`，或使用一次性的 `model` + `reasoning_level`；两者不能混用。Admission 在执行前验证 executor、连接、模型和推理组合，并冻结完整 snapshot：请求值、规范化值、原生映射、profile ID/digest、来源链、适配器版本和 snapshot digest。

队列、重启、重试和恢复只读取持久 snapshot，不重读当前 defaults 或同名 profile。采用新配置必须创建新的任务修订/attempt。省略 runtime 的旧工单继续使用原 executor 的 legacy 行为，不会被后台回填或重新解释。

## 6. 选择 branch 与领域 Bernard 实例模型

### Branch

优先级：显式 task runtime → 对应 executor 的默认 profile → 现有 executor/native 默认。Route 只提供兼容性约束；profile 不能切换 executor。冲突在调用适配器前失败，不静默换连接、回退模型或降低推理级别。

### 领域 Bernard 实例（`bernard:<id>`）

每个领域 Bernard 实例是独立的运行目录，由自身 `config/.env`、`config/agents.json`、`config/model-profiles.json` 等独立决定模型、Skills、MCP 与本地 branch 并发上限。上级通过 `config/branch-instances.json` 声明同机 Unix socket、职责摘要和独立令牌环境变量；不覆盖下级模型或读取下级 `.bernard/` 私有状态。

## 7. Secret、脱敏与子进程边界

凭据只存在于用户配置或宿主原生凭据存储中，不得进入 Runtime Profile、snapshot、manifest、日志、错误文本或工具返回。启动器和 Node native-child 环境会清除 main、router、branch、通用 Pi 的模型/API/代理凭据变量，以及 `BERNARD_UPSTREAM_TOKEN` 和 `branch-instances.json` 引用的上游/下游鉴权令牌，再由目标适配器按自身受信配置取得必要凭据。

错误应返回稳定诊断码或脱敏说明。不要把 URL header、token、cookie、私钥、完整原生 stderr 或 provider 响应直接暴露给模型。

## 8. 只读诊断、计划与未来写入协议

第一版 `bernard_config` 仅允许：

- `describe`；
- `get`；
- `list_profiles`；
- `explain`；
- `validate`；
- `plan`。

它不提供 `apply`、`bind`、`rebind`、`rollback` 或任意文件写入。`plan` 只生成确定性、脱敏的 old/new diff、影响范围、激活边界、兼容检查和 plan digest，不产生副作用。

未来若开放写入，必须遵循 Discover → Inspect → Plan → Authorize → Dry-run → Apply → Verify → Report，并使用受信 main capability、expected revision/CAS、幂等 request ID、审计记录和显式用户授权。写配置仍不得自动重启、部署、重放任务或热切 session。

## 9. 激活边界

- 文档与生成投影：下一次 prepare 原子刷新；main 在相关请求中按需读取。
- 新 branch runtime：新的 operation admission 与任务修订。
- 已排队/重试/恢复 branch：继续使用冻结 snapshot。
- 领域 Bernard 实例配置：`config/branch-instances.json` 修改后需 `--check`、`--prepare` 并重启上级实例生效；下级实例独立启停，互不耦合。
- main 自身模型：只能 staging 到新的 main session 或显式正常重启。
- 权限、Skills、MCP、外发能力：不由 Runtime Profile 激活。

## 10. 故障恢复与 last-known-good

- Projection digest 或 manifest 不匹配时，允许只读 `describe/get/explain/validate/plan` 诊断，但任何未来 mutation 路径必须关闭。
- Admission 已持久但执行未确认时，先读取回执和 snapshot；不要通过改 profile 或重发不同正文绕过不确定状态。
- 旧任务与历史执行快照是恢复证据，不自动回填或重建。
- Profile 不可用、连接不兼容或原生恢复线程与冻结 snapshot 不一致时，明确失败；不静默 fallback。
- 人工恢复入口始终独立于 AI main。

## 11. 其他 AI 的结构化请求

其他 AI 可以读取本手册并向唯一 main 提出结构化候选，至少包含：目标对象、当前 ID/revision/digest、候选 profile 或 runtime、理由、影响范围、激活边界和验证建议。其输出只是资料或候选，不证明用户已授权，也不能直接修改配置、数据库、拓扑、运行中 session 或服务状态。

## 12. 兼容性与核验

`manifest.json` 至少记录 Bernard build/version、handbook version/digest、profile schema version、control-plane schema version、兼容范围和生成时间。当前程序、源码手册、schema 与运行投影的 digest/版本必须一致；main 可见历史没有独立配置 schema 或 manifest 版本。

核验顺序：

1. 运行 `start.sh --check`；
2. 需要刷新生成状态时运行 `start.sh --prepare`；
3. 再次运行 `start.sh --check`；
4. 使用只读 `bernard_config describe/validate/explain` 核对实例事实；
5. 对新任务或新 session 做合成验证，不在真实运行库重放历史事项。

任何历史对话、摘要、知识或旧手册与当前 manifest/实例事实冲突时，以经过验证的当前运行事实为准；仍需遵守当前用户指令和权限边界。
