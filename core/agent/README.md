# Bernard 0.7.3

Pi 1.5.2 的任务与记忆调度组件。集成入口为 runtime/extension.ts，broker 入口为 runtime/broker.ts，由根目录 start.sh 统一启动；platform/termux 下提供平台专用服务包装。src/bernard.ts 和 bin 下的命令是独立 CLI 入口，不能与同一实例的 broker 叠加启动。

任务读取的 `result` 仅返回真实成果正文，没有成果时保持 `null`；失败诊断在 `error`。分页仅针对成果正文。任务目录的 `summary` 是展示摘要，可能来自错误，不能作为成果或成功凭据。broker 与独立 CLI 使用同一读取规则；调用方应按 `status`、`error` 与 `result` 分别判断，不再依赖错误冒充 `result` 的旧行为。此调整不改写历史任务。

broker 通过 `runtime/executors.ts` 注册执行器，统一管理任务、准入、来源、消息、报告、回执与生命周期规则。当前接入 Pi Subagents、可选原生 Codex 和 Claude Code；`branch-reports.ts`、`branch-delivery.ts` 共用报告与问答规则。原生会话、输入投递及接收证据由适配器处理，公共层只保存不透明引用和已核验回执。未知投递保留待核对，不切换执行器、创建新会话或自动重跑。Pi/Codex/Claude 原生模板、源码与已安装文件均不修改。

新事项经 tada_tasks 关联持久 branch，默认由 pi-subagents 提供原生 Pi 子会话；选择 Codex 时使用公开 App Server 和自有 MCP 工具前端，沿原生线程续办。两者共用分支角色配置、实例记忆、报告出口及同版本问答投递。默认最多三个活跃名额，其余等待。IM/Web 使用唯一 main，后台消息先由 main 审阅；A2A 由协议直接返回。旧 Python Core 已删除；来源、任务和通知统一使用 broker，表达/交付规则由本包扩展注入，不创建 C/J 记录。

Router 通过自有 `tada_route` 工具提交普通派单和团队计划，最终文字不执行任务。broker 在落账前检查版本、来源、执行器与原生会话的基本可用性；无副作用的拒绝作为工具错误返回，Router 可在当轮修正选择。受理回执幂等，容量不足排队，旧会话不猜测绑定或恢复 Core。原生格式校验仍属于适配器。
新任务的 `start.executor` 可逐项选择当前允许的注册执行器，省略使用默认值。Router 读取程序提供的执行器策略，选择在持久准入前保存；创建任务与执行器绑定同事务提交。排队或默认值变化不改变已选值，已有任务动作不接受更换执行器；完整边界见根部署文档。

Bernard-mem 使用 bernard_mem_memory、bernard_mem_context 管理有来源的知识、约定与经验；不归档或检索聊天原文。数据库是记忆修订的权威，Markdown 是投影；不要只改投影冒充工具写入。运行数据、模型和凭据不在源码中。

安装与依赖布局见 [仓库部署指南](../../docs/DEPLOYMENT.md)。理念见 [docs/VISION.md](docs/VISION.md)，上下文机制见 [docs/CONTEXT.md](docs/CONTEXT.md)。示例 .env 仅供独立 CLI，实例模型配置位于运行根 config/.env。选择自己的模型，不要将模板直接视为现成授权。

npm ci 后可运行 npm run check 与 npm test；测试要求对应 Node 和 Pi SDK。验证范围见 [VALIDATION.md](VALIDATION.md)。具体部署环境、账号、历史保护点与原维护笔记不在本公共候选中。

## main 用户可见聊天查询（默认关闭）

broker main 的 `bernard_chat_history` 使用 Pi 公开扩展，私有 watchdog/helper 直接只读实例 `tasks.sqlite/main_turns`。broker 的 `main_tool_check` 只核验活动 execution 和冻结的 history grant，不提供正文查询接口。非 broker 入口仍保留旧 Connect 客户端；仅解除入口禁用不能使旧客户端适配新协议。

宿主正式配置入口为运行根 `config/main-history.json`，由启动器投影进生成的 main 配置；缺文件时不生成授权，主扩展仍被入口策略禁用。下面只使用合成主体和路由，不是生产绑定建议：

```json
{"version":1,"same_source":false,"bindings":[{"subject":"synthetic-owner","channels":["webchat:bernard","feishu:synthetic-owner","bridge:web:bernard","bridge:web-admin:bernard"]}]}
```

宿主必须先核实每条精确来源确属该主体，且该路由的入账文本不会混入其他人；同 main、同库、接线路由和 `allowed_routes` 均不能证明这一点。共享群聊若不能由可信入口限定发送人/收件主体，不能仅凭群 route 赋权。绑定中的来源须存在于宿主 routes；别名 origin 不得跨主体，主体与来源不可重复归属。无绑定来源默认拒绝。可显式设 `same_source:true` 允许可信当前 origin 的精确同源集合，但这不替代全渠道绑定。已有绑定时缺省搜索**完整主体集合**，包括飞书、Connect Web/Web-admin、独立 Webchat；模型 `channels` 只能缩小授权。配置变更须经正常宿主生命周期生效，不在查询时加载任意文件；不自动创建真实身份映射。启用/配置/部署需另获运行授权。

```json
{"op":"search","pattern":"发票|invoice","flags":"i","from":"2026-11-01T00:00:00+08:00","until":"2026-11-08T00:00:00+08:00","roles":["user","main"],"limit":10}
```

`next`/`close` 仅接受 `op` 和返回的 `cursor`，不再接收或更换筛选。协议拒绝身份、路径、SQL、能力参数。首查固定 now；未给双方为 `[now-7×24h,now)`；只给 until 则向前七天，只给 from 则 until=now。时间必须带显式时区，起点含、终点不含；非法、反向、零跨度、未来或超过31×24h范围拒绝。按解析后的实际毫秒判断，严格小于86400000ms才可省 pattern，恰好一天不豁免；这是24小时而非自然日，夏令时可能产生23/25小时。默认七天而省略 pattern 会返回 `pattern_required`。

pattern 是原始正则字符串，不解析 `/pattern/flags`；普通文字可直接写，但 `a.b` 中的点是元字符，字面点需 `a\\.b`（JSON转义后）。引擎固定为 `isolated-js-u-v1`；仅 flags `i/m/s/u`，强制 u，不支持 g/y/v、反向引用、环视、命名组、内联 flags。Unicode、大小写、多行/点跨行遵循当前 Node 的 JS u/i/m/s 语义，不做中文分词或 Unicode 归一化，不是 RE2 或完整 JS 语法等价物。空串、纯空白 pattern 拒绝；大于等于一天时可匹配空串的表达式也拒绝；短范围的 `.*`、非空全量模式仍受扫描预算约束。无效/不支持语法明确报错，不改写、不换引擎。此子集**仍可能灾难性回溯**，安全依赖独立进程强制终止，不是线性时间保证；未来采用 RE2 需要单独批准安装和兼容验证，不能静默替换已有快照引擎。

用户正文只取 `payload.type='prompt'` 的非空字符串 message，并排除 kind=scheduled 或含宿主 schedule 字段的内部工单（新调度写入器也使用 prompt）；main 只取安全正整数 approved、严格 JSON true 的 decision.send 和非空字符串 decision.message，排除协议 NO_REPLY。成功后的 kind 可能为 reply，不能依赖 kind=user；同一物理行可返回 user/main 两条。经 main 批准、面向主体的后台回复作者仍为 main、source/trigger=background_review，定时工单的可见回复 trigger=scheduled；内部 branch 原文、result、notice、工具/思考/系统过程、未经批准材料均不作为正文。仅对单条授权可见**完整正文**匹配，不跨消息；之后生成命中附近片段。返回 id/turn_id、author、channel、source/trigger、time/time_basis/approximate、delivery_status、text/text_truncated/text_offset_utf16/body_bytes。不存在绕过筛选与预算的单条详情入口。

所有时间均为 `time_basis=turn_created`；main 另标 approximate=true。created 是受理/入队时间，approved 是序号，不是批准/投递时间。Webchat 批准后可由目录展示，IM 批准后仍可能投递失败；status 只如实返回入账状态，不证明用户已收到或已读。可恢复的是已受理文本，不保证入口 trim 前所有键入字符。跨渠道共用同一账本不意味着所有历史齐备：未入账、迁移前、附件、退役未授权来源均需另外核查，coverage 明示历史完整性未建立，不从 Pi JSONL 回填。

一次搜索独立 RO 连接、query_only、BEGIN 首读建快照，所有页保留同一事务。SQLite WAL 必需；RO 不执行初始化/迁移，不用 immutable 忽略 WAL。读快照会阻止旧 WAL 页回收，TTL 从建立起固定至多120秒，翻页不续命。顺序明确为 rowid 倒序的入账顺序、行内 user 后 main，非精确发送时间顺序。不透明游标在 main 内存绑定完整起始主体/范围、筛选、epoch/authority、引擎、文件身份和快照；保留行内角色及未装入页的命中。活快照内的非末页游标可重放已缓存结果，末页关闭后游标失效。授权前后均比较起始固定身份，变更丢弃正文并销毁快照；数据库替换、会话关闭、取消、过期同样失效。晚批准/新增/修改不进入既有快照，须新查。

技术初始上限（非用户逐项指定）：每页10条、每条显示2KiB、最终JSON整包32KiB；请求8KiB、pattern1KiB、嵌套12/组32/量词64/有限重复上界1000；单 payload/正文各256KiB，每页1000枚举物理行/原始payload4MiB/正文4MiB，累计10000行/原始16MiB/正文16MiB/32页/处理10秒；启动2秒、编译150ms、单条200ms、整页1.5秒、绝对租期120秒；实例至多2个搜索、不排队，每执行轮最多8次启动（含失败）。最终JSON计入转义、元数据和错误。先仅枚举 rowid/route/created 完成范围/时间过滤，再用 SQLite `octet_length(payload)` 元数据探测大小（EXPLAIN 校验不经 CAST 物化全文），仅限内记录读取 payload；scan 的 probes/reads 分别计长度探测与有界全文读取，raw_bytes 计物化 payload 而非 SQLite 全部磁盘 I/O。累计处理时间区分页内在途与页末结算，当前页只计一次。源/角色正则均在有界候选流内处理；参数化SQL，不用用户正则拼接SQL。预算耗尽可返回少于10条甚至0条和扫描续页，不能为凑页无限扫描；累计耗尽结束并标部分覆盖。统计仅记录行数/字节/时长/原因，不记录正文、pattern或令牌。

SQLite/JSON和表达式构造、编译、匹配均在独立 helper 子进程内的 query Worker 线程；同进程的 watchdog 事件循环保持响应，超时/取消/父进程断开终止并等待线程退出，200ms 后仍未完成则 SIGKILL 整个 helper。监督进程异常退出时查询线程随同 OS 进程消失，不另留孙进程；客户端只通过直接 ChildProcess 句柄终止并确认退出，不按缓存 PID 杀进程。授权等待同样监听取消、会话关闭和重置，并取消 broker socket；迟到授权不能复活查询。最后一次异步等待（含末页清理）后、释放普通或缓存正文前同步复核固定身份与数据源文件身份，变化即丢弃正文；这不宣称消除了所有 OS 文件系统竞态。kill 同时摧毁快照，返回 query_aborted/incomplete、游标失效，不能从新连接伪装续页。Node 64MiB heap 参数和每250ms观察256MiB RSS后终止**不是OS内存硬限额**；监测失败关闭，异常峰值仍可能发生。`/bin/ps` 为当前 macOS/Linux监测前置，其他平台须适配后验收。只读连接、固定入口、最小环境和私有IPC是可信helper接口约束，不能抵御同UID恶意helper读取同库其他表；要求这种威胁隔离需另设OS权限/独立受限数据源。

`incomplete`、coverage.unprocessed、reason、scan 和 next_cursor 区分扫描未结束、预算截断及已处理范围内无匹配；超大/损坏记录有明确缺口计数。source_changed/失效游标需新查，不能用旧rowid重连冒充原快照。回退为撤除宿主history策略并经正常流程重新启动后恢复入口禁用；无schema迁移、双写或历史回填需要回滚。源码开发/合成验证不代表当前运行实例已加载、已授权或已启用。
