# main 上下文管理

broker 唯一 main 的 Bernard 系统提示由 `src/main-prompt.ts` 统一装配：`main/role.md`、`main/tasks.md`、`common/delivery.md`、`main/reply.md`、`main/review.md` 按固定顺序放入 `bernard_main`，运行环境、SOUL、USER 的每轮快照放入 `bernard_instance`。这些宿主提示位于 Agent 包内 `prompts/`；固定文件在启动时读取（跨用户轮与审阅轮保持前缀稳定），实例内容在每轮开始读取，工具循环沿用同一快照，下一轮刷新。后台审阅回合的输入消息仅携带 `[BERNARD_MAIN_EVENT]` 标记、必要渠道说明与结构化事件事实，不再每轮重复拷贝 `main/review.md` 正文。记忆方法论不再复用宿主 `common/memory.md`：独立 `@bernard/mem` 的 `assemblePrompt({root})` 将随包 charter 原则、evolution-policy 完整原文及独立公共 API bindings 放入 `bernard_memory`，每轮按实际记忆根装配。

正常启动先按运行根 `config/.env` 重新生成 Pi 四角色模型配置；main 启动命令显式指定模型和推理级别，恢复原会话时不沿用历史推理设置。`bernard_runtime` 每轮从实际 Pi 会话提取 provider/model、API、推理级别、上下文窗口和最大输出，不注入密钥或原始配置。旧对话和摘要继续保留，但其中的模型自述与旧回复协议不能覆盖当前运行事实。命名段替换而不追加历史消息，内容不变时保持稳定。

`--prepare` 还会把源码 `docs/BERNARD.md`、版本化兼容清单和规范化实例显示名原子投影到实例 `.bernard/`。`bernard_instance` 每轮注入清晰的实例显示名事实，并明确它不等同于 SOUL 身份或内部稳定 ID；同时只注入固定路径、版本、digest、schema 版本、只读控制面状态和兼容门禁，不注入完整手册正文。main 在用户询问安装、配置、维护、模型选择或排障时再按需读取匹配版本的手册。投影不匹配仍允许只读诊断，但 `mutation_allowed` 固定为 false；本版 `bernard_config` 仅向唯一 main 暴露 describe/get/list_profiles/explain/validate/plan，不提供配置写入、绑定、回滚、热切或重启。Runtime Profile 只决定模型与推理，始终与权限承载的 `native_options` 分离。

使用 Pi 1.10.0 公开 `systemPromptOptions.customPrompt`、`sections` 和 `skills`，以简洁的 Bernard main 开场白替换 Pi 原生 coding assistant preamble 并省略原生 `<tools>`/`<rules>`/`<docs>` 段，同时保留结构化命名段、`<cwd>` 和角色技能目录；不再用正则裁剪原生段或 `forceSystemPrompt` 整段覆盖 main 系统提示。角色 Skill 目录按配置选择，正文按需读取；Router 配置了 Skill 时提供原生 read，避免 Pi 因缺少读取工具而省略目录。VISION 保留为设计文档，main 不再加载 voice 或运行副本 BERNARD_ENTRY，风格由 SOUL 承载。记忆规则由公共包提供完整 charter 原则、evolution-policy 原文和独立 bindings 映射，不再加载或校验实例的旧 AGENTS/charter/WORKSHOP/BERNARD_ENTRY；旧文件保留但不作为本轮规则下发证据。Codex 和 Claude Code 通过适配器附加同一公共规则，不因 MCP 连通就推定 Hook 已注入或模型已遵守。

装配失败会阻止工具。broker 另核对本轮来源与装配回执，成功写入原生会话/轮次关联后才允许受信工具操作；无工具调用的回合也必须通过同样校验才能保存最终决定。实例文件恢复后下一轮可恢复。空 SOUL/USER 合法，现有路径、32KiB 和环境非空约束保持。

main 普通轮与审阅轮使用同一个原生最终文本边界；有绑定上级时，最后成功停止的助手正文直接作为答复，空白不发送文字。`NO_REPLY`、Markdown 和 JSON 示例均按普通正文处理，不是控制指令。附件及内部协作由 `bernard_main_actions` 暂存，每轮最后一次完整选择生效；正常结算及装配校验后，与正文同事务批准，失败或中断不执行暂存选择。main 的中途普通正文按消息发给绑定的调用方；它不是最终批准，取消也不撤回已交付的文字。工具结果和思考不展示。普通 branch 不接入该中间正文通道，仍沿用最终正文和原有显式工具。内部协作仍由 Router 选路，原生接收和业务完成分开记录。A2A 沿原协议返回。完整字段及恢复规则见根目录 `docs/DEPLOYMENT.md`。

程序侧 ExecutionContext 保存来源、模式、原生会话/轮次、受理回执、任务/操作关联和真实报告关联，存在 broker 数据库，控制字段不进入模型输入。工具通过内部绑定读取并记录程序已核实的事实，不注册通用 ctx 工具，也不接受模型传入控制字段。近期 Router 对话仍存 routes.context，不与此对象混用。

Bernard-mem 不再在每次模型请求末尾追加来源编号消息。message_end 的指纹、角色和原生引用记录、可选 source_ids 与知识修订仍由公共记忆库处理；main 检查点在 `.bernard/agent/main-context.sqlite` 独立管理，不属于记忆库。原生工具调用和结果配对由 Pi 管理。最终请求回归只核对固定段、工具排列、动态输入与原生配对，不代表真实服务缓存命中率。

模型接收稳定原则和工具、本阶段检查点、近期原始往返和必要的最新信息。知识检索由 AI 按需调用，返回内容作为工具结果追加，不逐轮换一份正文列表。阶段检查点关注当前焦点、用户目标与约束、已确认约定及理由、未决问题、未完成承诺与恢复线索。

本版 main 的上下文治理分为当轮尾部折叠（`src/main-context/fold.ts`）与后台全局检查点（`src/main-context/checkpoint.ts` + `summarizer.ts`）两层，均通过 Pi 公开边界接口实现、不修改原始 JSONL：
- **当轮尾部折叠**：仅在回合正常完成（`outcome === 'completed'`）时的 `agent_before_settle` 编辑本轮新产生的尾部条目，不触碰此前已缓存的历史前缀。纯静默且无写操作/协调工具调用的 `[BERNARD_MAIN_EVENT]` 审阅轮整轮折为单行事件存根与简短静默应答；有对外发言或写操作的审阅轮仅精简冗长事件头并折叠超过 1,200 字的成功只读抽检返回；普通用户对话轮仅折叠超过 3,000 字的成功只读工具返回（`read`、`bernard_artifacts`、`bernard_documents`、`bernard_chat_history`、`bernard_mem_memory` 只读操作、`tada_tasks` 只读操作、`bernard_config`），保留工具名、关键参数与简短预览，报错、图片及写操作结果不折叠。
- **后台全局检查点**：使用面向 Bernard 长期私人助理的独立中文摘要器与消息序列化（直接通过 `@earendil-works/pi-ai` 公开接口调用当前 main 模型，不再委托 Pi 原生面向编程任务的 `SUMMARIZATION_PROMPT`）。预算按 main 模型窗口比例计算，默认 compact/keep/summary 比例为 0.48/0.12/0.037，并受可用输入与最大输出限制；软阈值触发结合 provider 真实 `ctx.getContextUsage()` 与中文感知估算，修正纯 `chars / 4` 对中文的低估；使用 `BERNARD_MAIN_*` 配置，不由独立记忆 CLI 或公共 Pi 记忆适配器接管。Bernard-mem 不负责自动压缩或启动摘要模型。

候选记录已摘要原始前缀的哈希、作用于该前缀的编辑/压缩指纹与 firstKeptEntryId（切点之后的尾部折叠不使已就绪候选失效）；二次及以上压缩显式抽取前序检查点并与增量对话合并淘汰过时支线，同时在序列化时剥离后台审阅固定规则样板并区分用户发言与后台事件。新消息追加在边界后不使候选失效；切点前旧记录、作用于前缀的上下文编辑或新压缩发生变化则拒用。候选就绪后，在下一次 agent_before_settle 安全边界提交 Pi 原生 compaction draft，不再调用模型，也不打断当前回复；因此可能多保留一轮原上下文。切换保留边界之后的所有消息，原始会话条目不删除。失败时保留原文，短时间内不反复重试。退出时中止摘要；完整生成的候选持久保存，恢复后校验来源才能复用。

Pi 1.3.0 的手动 compact 入口先中断当前操作，且在自定义摘要钩子之前受原生 keepRecentTokens 准备条件限制；本版使用官方会话边界 draft 接口，避免为插件改写用户的全局 Pi 设置。更多高并发消息源下的极端竞态仍需后续验证。`session_before_compact` 优先交出已就绪候选；若触发手动 `/compact`、窗口阈值或溢出恢复时暂无就绪候选，则在同一钩子内同步使用上述 main 专属中文摘要器生成检查点并接管，不再回退到 Pi 原生 Coding 摘要模板，失败或中止时取消该次压缩并保留原文。

检查点与长期知识分开。本版主模型或任务模型自主调用 remember 审校并沉淀知识；压缩作业本身不把摘要直接写入 Knowledge。原始对话保留在原生会话层；Bernard-mem不提供聊天原文检索。知识写入不要求来源ID或预期版本：来源可选且不校验数量、存在性、有效性或角色，事实依据由AI审校；同一id后提交的完整内容覆盖当前内容。修订编号在事务内自动递增，历史仍可查询和恢复，恢复不要求匹配当前版本。

记忆工具查询公共库所选绝对 root 下的 `memory.sqlite`，不按 AI 或私有 HOME 分库；Pi、Codex、Claude Code 需要共享时必须显式指向同一 root，可通过 `BERNARD_MEM_MEMORY_ROOT` 设置，launcher 缺省才使用实例 `Bernard/`。共享不合并原生会话、认证或权限，任务 cwd 改变也不切换记忆根。SQLite 是记忆和索引的唯一真源，不自动生成 Markdown；Markdown 仅显式导出。工具不扫描旧 Markdown、CSV 或外部资料目录，也不检索 broker `tasks.sqlite`。公共 `entity: "matter"` 保存事项记忆而非任务调度，`entity: "tool"` 保存工具/模板/Skill 的实际 files（含必要辅文件）及 DB 索引，资产不会自动执行。main 可另用 tada_tasks 的 query/read 查询任务目录、当前状态及结果；该接口不等于完整工作过程索引。托管 Codex 分支排除了整个 tada_tasks，Pi/Codex 隔离复盘也没有正式任务查询或 catalog 工具；它们可利用已有上下文和记忆，但目前没有主动检索历史任务账本的正式入口。

Topic 的含义与适用范围由独立介绍管理。`bernard_mem_memory` 的 `topics` 返回 `{name,introduction}` 条目，包括已登记但尚未用于知识的 Topic；模型先阅读介绍并优先复用，再以名称调用 `search` 检索 Metadata、`read` 读取正文。`search` 对标签名称精确匹配，多个标签须全部满足；关键词仅匹配 ID、标题、简介与标签名称，不搜索正文，也不做语义检索。

创建或修订 Topic 使用 `save_topic`，必须提供 `topic` 和非空单行 `introduction`（最多600字符），说明含义及适用范围。定义保存在所选记忆根 `memory.sqlite` 的 `memory_topics` 表，Pi、Codex、Claude Code 在选同一根时共用；`remember` 遇到未填写介绍的 Topic 会返回可恢复错误，补齐后可重试。实际加载的普通记忆提示及隔离复盘提示均要求先阅读 Topic 介绍。Router 只可查询，Codex 的只读模式也拒绝 `save_topic`。

Topic 介绍只从所选公共记忆库的 memory_topics 读取，不从旧 Topic 分类 Markdown 补全。已有知识中无介绍的标签仍列出且 `introduction=null`，不得根据名字自动编造说明；模型应核对资料并补充后再写知识。已有库读查询不要求先建新表，首次可写打开仅补建表；原有知识、修订与来源保留，读取和恢复历史修订不受缺失 Topic 介绍阻断。

Pi branch 在末个正常助手 `turn_end` 执行记忆复盘：该轮已完成、没有工具调用、后续续轮或待处理输入时，每次外部运行最多触发一次，并等待复盘结束才交回分支结果。默认原版 Subagents 与独立 Pi worker 共用此逻辑；唯一 main、Router、A2A 入口会话不触发。复盘使用分支当前模型和推理级别，不新增模型组。

复盘把当前有效上下文投影（含已有压缩与上下文编辑）深复制到新 ID 的内存会话，使用独立模型运行时和内存设置，允许该临时会话自行触发原生自动压缩；复盘职责附加在临时系统规则中，压缩后仍生效。不会重新加入已被投影省略的原始历史，不回写原分支的消息、压缩、设置或最后答复。原分支取消会中止复盘；复盘失败保留已完成业务结果，已提交的知识和工具文件不回滚。临时复盘消息不持久化，进程退出不会自动重做；本机制不是定时或空闲后台整理。

复盘仅加载记忆工具、文件读取工具及受限 write/edit，不加载 MCP、Skill、Shell、派单或渠道投递工具。优先检索已有知识，按事实证据和适用范围调用 remember；已验证的脚本、模板和 Skill 应通过公共 `entity:"tool"` 保存实际文件和说明，索引与本体共用所选记忆根。受限 write/edit 缺省只写记忆根 `tools/`（宿主可显式指定 toolsRoot）；单独复制文件不代表已登记共享索引。未启用文件写入能力时不提供 write/edit，公共工具资产保存仍可用。原版循环保护及自有 Pi 请求、图片与代理保护仍加载。内部状态可从 `bernard_mem_context status` 的 review 字段查询，memory.sqlite 的 metrics 只记录复盘状态和调用、压缩次数，不保存复盘正文。

broker 托管的 Codex branch 在正常业务轮完成后，通过公开 `thread/fork` 创建 ephemeral 原生线程复盘，并等待结束后交回已完成的业务答复。复盘使用相同模型与推理级别，原生 sandbox 为只读且关闭 Shell、Web；自有 MCP 后端只接受记忆检索与保存、受限读取和已核验脚本/模板保存，不提供业务 MCP、报告或修订恢复。原线程的消息、压缩和业务答复不回写；复盘线程自身压缩也独立。父任务取消会中止复盘，复盘失败保留业务结果，指标只保存状态；不启动定时整理，也不把内部复盘答复写入主线程。普通 Codex 前台插件及保留的独立 CLI 包装不因此自动获得该流程。

Codex 自有公开 Hook 在实例私有配置中按精确 hash 信任，不跳过原生信任检查。宿主在 fork 前指定复盘职责，Hook 按线程保存该职责并在 SessionStart/UserPromptSubmit 附加规则，压缩不改回业务职责；不假定原生 SessionStart.source 会返回 fork。复盘循环保护只中断复盘，业务分支循环保护中止业务。MCP 后端另按真实线程与阶段限权，模型不能自行切换模式。

公共观测把 AI 正文读取 `body_returned` 与元数据查询 `metadata_hit`、人类查看/导出分开。`bernard_mem_context stats` 的 AI 计数只证明工具返回过正文，不证明模型理解或采纳；events 只存操作、对象、版本、范围、耗时、结果及客户端等元数据，不存正文。纯 readonly 无法写事件，`observation.recorded:false` / `reason:read_only` 必须展示；未观测不能当作未读取。独立 CLI 的 prompt/doctor/config、MCP 连接与 Hook 输出也不是模型效果证明，真实宿主注入仍须单独核验。

知识统一按需检索，不设置固定常驻条目，也不在每轮提示中自动加载知识正文。旧id bernard-main按普通知识处理，沿用通用字段校验；不再生成或维护MAIN.md。既有知识、修订和MAIN.md文件保留，后者不再由记忆模块读取或改写。Pi与Codex启动只加载规则与使用方法，知识更新不会触发固定知识重新注入。

切换检查点会改变部分请求前缀，不能承诺完整复用切换前的缓存；恢复一个月前的会话依靠持久存储，也不能承诺缓存跨月有效。验收应合计摘要调用、首次切换请求、后续调用，并测续聊质量、纠正生效和有效首答延迟。
