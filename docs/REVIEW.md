# 本地源码复审

## broker main 单用户跨渠道聊天历史（2026-11-29）

本分支保留既有有界 `main_turns` 查询引擎，但撤销 route-bound subject/channel 授权、`same_source`、`config/main-history.json`、schema/template/validator、launcher check/prepare policy、manifest feature version以及 prompt/tool capability gate。唯一 broker main 现在无独立配置默认注册 `bernard_chat_history`；`main_tool_check` 只复核活动 execution。省略 `channels` 查询当前实例全部 external route，显式 `channels` 是普通结果过滤；`internal:`、`a2a:`、`upstream:` 始终排除。

数据边界仍是当前实例 `.bernard/agent/tasks.sqlite` 的 `main_turns`，只投影已入账用户文本和 main 已批准正文；不读取 Pi JSONL、内部 session、附件字节、Bernard-mem、上级/下级或其他实例。工具只安装到 broker main，Pi/Codex/Claude 普通 Branch和 `--branch-only` 领域 Bernard 继续隔离。产品前提是单用户实例；现有账本不新增逐行 subject、不迁移或回填，若入口把其他主体混入 external route，查询层无法再按身份拆分。

专项验证覆盖无配置默认启用、Webchat 回合命中飞书/Connect、可选 `channels` 过滤、roles/sources、`i/m/s/u`、search/next/close、片段与预算、execution 变化/取消/超时/源替换，以及 Branch/实例隔离。最终结果：visible-history 39/39、launcher 105/105、main-service 61/61、agent-interaction/Bernard-as-a-Branch 9/9、Pi guard 6/6、Codex/Claude shared Branch catalog 9/9；`npm run check` 完成 memory build 与 agent TypeScript 检查，`git diff --check` 通过。`GOPROXY=off ./install.sh` 完成 npm、memory、Webchat、原版 pi-connect Web/Go 生产构建；保留既有 npm audit 3 项依赖告警和 Vite 大 chunk/Browserslist 提示。首轮独立审查发现并修复 branch-only main 仍可能注册工具、route 语法与 launcher 接受域不一致两项 Important；按明确产品语义复核后的独立只读审查未发现剩余 change-introduced Critical/Important。部署激活不再写候选历史配置，只需普通合并、check、按需 prepare/build 和正常重启。本轮未 merge、push、prepare、restart 或 deploy 当前实例。

## Observer endpoint authority 与 Safari Origin 兼容（2026-11-25，Asia/Shanghai）

Observer 在监听成功并取得实际端口后生成深度冻结的 endpoint policy，统一监听 authority、advertised origin、generation API base、Cookie Path 和非秘密 bootstrap。CLI 不再独立拼启动 URL，前端不再使用 `location.port`，也不再比较 `location.origin` 与 advertised origin；服务端 Origin 的精确 scheme／hostname／port、缺失、`null` 或 foreign 值只形成脱敏诊断分类，不作为准入条件。Host 仍严格匹配实际监听或显式映射的 authority，静态根及 bootstrap 也先拒绝非法 Host。默认仍只监听并发布 `127.0.0.1`；可选 `BERNARD_OBSERVER_ORIGIN` 只接受显式回环 HTTP authority，端口映射可严格接受保留或改写后的已知 Host，不读取 `Forwarded` / `X-Forwarded-*`，IPv6 仅在实际监听 `::1` 时可发布。

每次启动的新 generation 同时隔离 API 与 SameSite Cookie 路径；旧标签页返回稳定的 `OBSERVER_ENDPOINT_STALE`，不同实例的 Cookie 不互用。浏览器 API 必须带 `X-Bernard-Observer` 非简单请求头，明确的 `Sec-Fetch-Site: cross-site` 被拒绝，服务不返回任何 CORS allow header；独立访问 token、只读路由及回环监听不变。拒绝诊断仅记录随机 request id、endpoint generation、受控 method/stage/reason、Host/Origin 分类、scheme/hostname/port mismatch 位图和受控 Fetch-Site 分类，不记录 URL、Host/Origin 原文、query/fragment、Authorization、Cookie、token、消息、附件或业务正文。Observer 仍无 WebSocket、写接口和任务控制面。

最终非浏览器回归为 `npm run test:observer` 129 项：128 通过，真实 Chromium 项因未显式提供项目隔离浏览器而明确跳过；覆盖精确、不同回环 scheme／hostname／port、missing、`null` 和 foreign Origin 不参与准入，Safari 风格登录可建立 SameSite 会话，同时覆盖 foreign Host/DNS rebinding、明确 cross-site、缺少自定义头、错误 token、无 CORS allow header、旧 generation／错误浏览器 API 路径、多实例 Cookie 隔离、首次登录/刷新/退出、重启、访问码轮换、动态/固定/占用端口、query/fragment、非根配置路径与显式端口映射。Origin 聚焦 Node/HTTP/DOM 回归 36/36 通过；`npm run check`、修改文件语法检查、`git diff --check` 和 launcher 的 Observer origin 聚焦配置测试通过。

在最终浏览器隔离加固前，曾用真实 Google Chrome 157、一次性 `user-data-dir` 和 PTY CLI 实际消费启动输出 URL，完成登录、status、刷新 Cookie 恢复与退出闭环。用户报告 macOS Keychain 提示后，核对确认测试自动选择了系统 Chrome 且缺少 mock keychain 参数；已停止并清理全部当时任务的浏览器/Observer/PTY 进程和两个遗留合成 profile。最终测试不再自动选择系统 Chrome，仅接受显式 `BERNARD_TEST_CHROME` 或源码 `.build/test-browsers/chromium/` 项目浏览器，并增加 basic password store、mock keychain、全新 profile、禁用代理/后台联网、进程组退出后清理。本次 Safari follow-up 明确未启动 Chrome、Chromium、Safari、Playwright 或任何真实浏览器，也未触碰 Keychain；Safari 现场事实由用户提供，源码验证仅使用 Node/HTTP/DOM 合成测试。

原 endpoint 轮次的独立审查处理了无效 origin 在打开数据源后才失败、旧 endpoint 状态码、浏览器清理顺序、系统 Chrome 自动发现及 Webchat 合成 CLI fixture 依赖漂移。本次 follow-up 的独立 diff 审查发现并修正一项仍期待 foreign Origin 返回 403 的旧 HTTP 回归，随后逐项核对监听、Host、Fetch Metadata、自定义头、CORS、token、Cookie、generation、只读路由、转发头和诊断字段，未发现剩余边界退化。本轮仅修改源码、测试与文档，未部署、重启实例、合并或写入远端。

## 仅 main 向调用方交付中间普通正文

`main-parent-commentary.integration.mjs` 使用真实 Pi、broker、WebChat HTTP/ACP 及实际执行的本地 stdio MCP 工具，模型响应由本机脚本控制。工具接到调用后等待门闩：放行前即核对第一段普通文本在原 ACP 连接和 WebChat 全量、增量历史可见，最终段尚不存在；放行后最终段只出现一次。最终批准失败不产生假最终答复，也不撤回已经交付的进展。`8788fbc` 基线在门闩处未交付第一段。此通道不安装到 branch 或 iHub，不更改它们原有的最终文本及显式报告规则。

## 普通最终文本直接返回绑定上级（2026-11-25）

`main-parent-final.integration.mjs` 按真实出现过的动作顺序回放：main 保存并读取合成产物，暂存 `artifact_publications` 和对应真实终态任务的 `result_for`，最后写普通文本。模型端由本地脚本控制，但不调用发布模式或通知工具，若宿主再请求改写则返回可辨别的不同正文。此用例在改造前的主线因 `main_publication_silent_delivery` 失败；新路径中原文（包括首尾空白）经审批后在 WebChat 与 ACP 各出现一次，产物在同一事务中公开。故障注入验证已暂存动作的回合回滚不漏出正文或产物。未运行真实模型、未部署、不补发历史任务。

`ihub-branch-consult.integration.mjs` 和 `ihub-team.test.ts` 另行核对 iHub：已派发下游后的非空正文作为进展返回绑定的上级，事项仍等待；只有实际验收才关闭。咨询意见回到发问节点；同一回合已向该上级报告的同文不再重复，另写的正文不因先前用过报告工具被吞掉。`--stale-branch` 核实 main 推理过程中原任务换版时不交付旧正文。

以下为对应提交当时的历史验收；其中旧 writer、通知工具和等待摘要的规则不代表当前行为。

## Branch 完成消息转为独立 iHub 咨询（2026-11-25，本地修复）

`npm run test:consult-report-origin` 重放另一条路径：WebChat 直接交办 Branch，sRouter 将完成消息转为 iHub 咨询，iHub 向 main 回报。相同的合成用例在修复前缺少 WebChat 来源；修复后通过原消息及任务版本恢复唯一受众，批准前不可见，批准后原 WebChat 收到一条通知。第二个场景在暂存后、批准前让临时任务版本过期，验证旧通知没有获批或送达。只还原收件人，不给 main 新的派发或任务操作权限；不重跑已结束的事项，也不自动补发历史消息。

## Webchat 普通答复与后台主动通知（2026-11-25，本地实现）

`npm run test:agent-interaction` 在隔离实例验证真实 broker、Pi、Webchat HTTP/ACP 和 SQLite；模型由本机脚本提供。普通输入直接答复、先调用只读工具再答复都不需要模式工具。来源版本不匹配的回报不能通知当前受众；仅内部处理的回合不写聊天。主动通知在批准前不可见，批准失败不发布，重投同一事件不产生第二条消息。

组合场景从 Webchat 发起工单。Branch 提问后，其所属根通过 sRouter 咨询另一根，取得普通文本答复，再按原问题回到同一 Branch 会话和版本。SQLite 验证只有一个任务和一条交付回执，没有移交负责人。根显式验收后才上报，唯一 main 在回报触发的回合通知原 Webchat。另用 `ihub-branch-consult.integration.mjs --standalone` 验证 Branch 完成后，协调根仅写普通文本仍处于等待状态，不自动验收或上报。上述结果不代表真实模型决策质量或已部署验收。

## Webchat 固定方案阅读体验（2026-11-22，本地实现）

阅读区沿用既有组件和视觉结构：`ArtifactReader` 常驻 React 树，通过 `hidden` 控制可见性。关闭时客户端使当前正式正文和阅读引用失效；再次打开会按原 `artifact id + revision` 重新请求并核验。页面内滚动位置保存在组件 `Map`，按固定版本隔离，不写 LocalStorage、服务端或额外全局状态。当前正文只有一个滚动面，因此没有虚构独立“章节”身份；实际验证覆盖同版恢复以及方案和版本之间不串位。

焦点修复在 reader/library、方案身份、加载、错误、撤回和认证变化后的 layout 阶段执行；当前焦点被移除、断开或隐藏时回到稳定的「返回对话」按钮。目录打开聚焦搜索、Escape 回到目录按钮、返回对话聚焦顶部方案按钮的原行为保留。下载仍是原生 `<a download>`：点击前用同版 `/access` 提供清晰的 401 登录反馈，实际 `/download` 仍由服务端重新鉴权，预检不是安全边界，也没有改用 Blob。

新增 `connect/webchat/fixtures/artifacts-browser.mjs`，只能经隔离包装器运行，使用合成 Markdown、HTML、ZIP 和固定 UUID；支持发布 v1/v2、撤回当前版、延迟/释放详情、会话过期/恢复以及确定性下载，不读取真实实例或调用真实模型。专项自动回归覆盖迟到响应、明确刷新到 v2、阅读引用启停、下载预检 401，以及 Markdown/HTML/ZIP 的 MIME、文件名和字节。

实际浏览器以真实点击验证桌面、390px、375px 和 375×420 短视口：同版关闭再开恢复 `scrollTop=1800`，第二方案和 v2 均从 0 开始；关闭后释放迟到详情没有重开；发布 v2 后固定 v1 仍显示且下载字节不变，明确点击刷新才切换 v2；异步撤回把焦点移到「返回对话」；会话过期清除正式正文和引用、聚焦登录框并保留草稿，恢复后重新核验固定 v2；阅读引用只在阅读区可见且开关启用时存在。390/375 页面无横向溢出，宽表和长代码只在自身容器滚动；现有 safe-area、`100dvh` 和短屏 composer 行为未复现需改 CSS 的缺陷，因此没有重设计或新增移动组件。未使用带非零 safe-area 的真机或真实 OS 软键盘，只验证了浏览器设备尺寸和缩短视口。

下载浏览器验收使用实际点击：Markdown v1 文件名 `00000000-0000-4000-8000-000000000101-r1.md`，8655 字节，SHA-256 `62bdc1ba08a716d5dab4a794e88d581cbd6d2b540097a4ce11013c7c8c6464cf`；发布 v2 后重下固定 v1 逐字节相同。HTML 使用固定 `.html` 名称并与合成入口精确比对；ZIP 使用固定 `.zip` 名称，条目为 `app.mjs`、`data.json`、`index.html`，自动测试逐件核对包内字节。故障注入证明无预检时浏览器只产生取消的 `download.json`，页面无明确提示；加入预检后成功下载仍触发原生下载事件，401 则进入明确登录状态并清除正式内容。

最终隔离 Webchat 回归 96/96、Webchat 和 Agent TypeScript、Bernard-mem 构建、生产 Vite 构建、夹具语法/全部控制命令 smoke 及差异检查通过；Vite 仅保留既有主包超过 500 kB 提示。fresh-context 分支审查发现目录打开时异步移除焦点项仍会跳过恢复，已以失败用例复现并修复，随后全套 96/96 重跑通过；无剩余 Critical、Important 或 Minor finding。

本轮只修改源码、测试、合成夹具和说明；未访问真实聊天、任务数据库、记忆、模型或浏览器配置，未部署、重启、合入 main 或推送。Ego Lite 0.6.3.14 提示有更新，本轮未擅自升级。

## Webchat 图文统一原生 main（2026-11-22，本地实现）

删除 Webchat 图片的独立视觉 provider、查图工具、私有历史、图片队列和工具/交付限制。附件在 Broker 执行前重新核对 bound manifest 与摘要，图片投影为 Pi 原生 image blocks，文档使用合计 12 KiB 的 UTF-8 前缀；随后与纯文字共用唯一 main 的工具、MCP、记忆、派单、方案、stream、steer、自动重试、取消和批准流程。普通 `tada_tasks` 不自动携带原件；用户主动加入本轮消息的附件自动进入 `webHandoff` 候选，但仍须由 main 按明确委办选择相关子集并核对版本和目的地，才可能转交 iHub/Branch。

最终分支审查补齐了来源和持久化边界：Webchat subject 与其他前端 route 分别使用独立的 Pi 原生会话，同一 subject 的图文追问和进程重启继续沿原会话，主体轮换或其他渠道不会收到旧图；模型 HTTP POST 禁止重定向。即使关闭追加输入，Broker 仍以原始 `payload.message` 建立根授权；附件根和 amendment 的普通派单快照也只含这些本人原文。steer 批次只在内存返回投影内容，SQLite 保存输入 ID、摘要和字节数等证明，并按实际序列化响应体分批；已有外部效果时未追加 amendment 不回退成新轮重放。

main 原生接收证据另存 broker prompt ACK 索引，不再为内部投递扫描可能含多 MiB image block 的整条 JSONL；RPC 按字节 LF 分帧，合法 U+2028/U+2029 不再截断响应。旧 subject 的普通/legacy 行统一从 catalog 隐藏，包含退役私有标记或原生图片的旧会话不自动收养。Pi compaction 仍采用原版普通历史的有损语义：压缩前及同 subject 重启可继续看到前图；图片一旦被原版压缩移出有效上下文，后续视觉核对需要重新附图，不恢复图片专属选择或无限重注入栈。

真实 Broker＋原版 Pi RPC＋本机合成模型已验证：首次 503 由 Pi 原生重试，图像请求可调用普通方案工具并显示真实工具名；其他来源看不到该图，切回同一 Webchat subject 后纯文字追问继续携带前图。Agent 453/453、Webchat 91/91、launcher 91/91、Pi Guard 5/5、模型代理 4/4、原版 Pi Connect 2/2、main service／原生图片／stream-steer 集成 6/6 通过，Agent 与 Webchat TypeScript 检查及 diff 检查通过。附件投影、方案发布、取消、同 ID 幂等、格式与预算、失败回复、subject 轮换、steer 撤稿、旧 pending 转新主链、旧 running 不重放、显式 handoff、附件正文历史投影、跨来源会话隔离、超大原生记录后的内部投递均有回归。未调用真实模型、未部署、重启实例或合入 main。

## Webchat 附件验收与边界确认（2026-11-22，专项复核）

**源码实现。** Webchat 图片已走唯一 main 的 Pi 原生 image blocks。每份文档原件最多 4 MiB，图片原件合计最多 4 MiB，整条附件合计最多 8 MiB；所有文档共同分享 12 KiB 的模型可见前缀预算。原件额度不表示模型读取了完整文档。图文与纯文字共用工具、MCP、记忆、派单、方案、stream、steer、重试、取消和批准。普通 `tada_tasks` 不自动携带原件；本轮主动上传只会自动建立 `webHandoff` 候选，实际转交仍要求 main 明确选择冻结子集、核对相关性与版本，并且实例已配置获准目的地。退役的独立视觉 provider、查图工具、私有历史、图片队列和受保护工具栈保持不存在。

**基线与进程启动证据。** 发布工作树和 2026-11-22 观察到的 launcher、Broker、pi-connect、Observer、Webchat 进程均来自 `main@0de458a5b937e9d4b1165e1f37225e5e883f6200`；专项最初以本机 `main@6c29ab332caff23be6b96e304037a0dc0f3ed181` 完成双基线复核，先重放到 Webchat 产物阅读提交 `9d90b06a21f5281c1a1a488563ac8dd53cdaf5df`，最终再重放到合并提交 `main@e14dc524e66dd0ac1e4850dabf56b18b718928fe`。该最终基底的祖先同时包含产物阅读提交与工具等待协调提交 `837184d411f41dc8191f79a7268d9282aad94d23`；专项未覆盖或回退其 MainPi deadline／settle／retire、Broker client、Webchat 阅读、下载预检或焦点修复。发布／启动基线、专项验证基线和最终集成基底分别记录，不相互替代。进程路径和启动时间只证明启动来源，不证明真实附件、真实模型或业务答案。实例配置未设置 `BERNARD_WEBCHAT_HANDOFF_DESTINATIONS`，因此显式 handoff 状态为 **未启用**，不是功能失败。

**隔离自动验证。** 六个指定附件套件在发布基线 `0de458a5…` 与专项验证基线 `6c29ab33…` 分别通过且零跳过：原生图片 1/1、main service 1/1、文档投影 2/2、Webchat 附件 15/15（当前专项新增 pending 取消及多文档原件预算后为 17/17）、handoff 单测 5/5、原生 handoff 集成 1/1。handoff 集成在 `env -i` 内显式使用隔离的 `codex-cli 0.164.0` 和回环合成 Responses 网关，不调用真实模型；宿主 `codex-cli 0.171.0` 会按设计被版本锁拒绝为 `web_handoff_native_version_unverified`，不是 handoff 功能失败。重放到最终集成基底 `e14dc52…` 后，六套指定回归为 1/1、1/1、2/2、17/17、5/5、1/1，且零跳过；Webchat 全套 103/103、受影响 image-parity／MainPi 组 121/121、验收夹具及退役栈 3/3、两项 TypeScript 检查均通过。Agent 全套使用短临时 HOME／TMPDIR／XDG 根且不覆盖测试自行管理的 `BERNARD_RUN_ROOT` 时为 486/486、零失败、零跳过。通用 streaming wrapper 会覆盖该变量，不用于 Agent 全套。

**compaction 与临时实例测量。** 真实 Broker＋原版 Pi RPC＋回环合成 provider 的同 subject 图片会话证明：压缩前纯文字追问的有效模型请求仍含前图；写入原生格式的隔离 compaction checkpoint、退役并恢复同一 Pi 会话后，请求不再含图片或附件投影，合成回答明确要求重新附图。此时 bound 原件与原生 JSONL 中的历史图片仍在磁盘，证明有效上下文缩减不是物理删除，也没有从 Webchat backing store／JSONL 隐式重装图片或恢复第二套图片链。代表性临时测量在 21 轮控制会话后连续加入 3 批 `3,687,708` bytes、合计 `11,063,124` bytes 的近预算 PNG；每批后的 JSONL 为 `1,806,693 → 3,522,326 → 5,238,347` bytes，bound 目录为 `3,688,577 → 7,376,447 → 11,064,317` bytes。compaction checkpoint 后 JSONL 为 `5,238,679` bytes，首个压缩后 turn 完成后为 `5,284,858` bytes；bound 目录始终为 `11,064,317` bytes。恢复 submit 到首个 provider 请求为 `699.664 ms`，原生对账扫描为 `8.676 ms`／`5,284,858` bytes／64 records。scope 退役前与压缩后 turn 完成后的 Broker RSS 分别为 `429,654,016` 与 `426,360,832` bytes；对应 Pi PID／RSS 分别为 `18109`／`594,477,056` 与 `18352`／`219,512,832` bytes，PID 变化因此不把两点解释为同一进程的增量。RSS 与时延是本机单次诊断值，不是容量承诺。

**待授权真实验收。** 仓库提供 `connect/webchat/tests/fixtures/webchat-acceptance.mjs` 生成无敏感信息的红方块／蓝圆形 PNG、带首尾标记且超过 12 KiB 的 Markdown 和 manifest；README 给出观察点及配置回退步骤。本专项未向 bertest 上传附件、未写真实聊天／任务数据库、未读取真实附件、未调用实配模型、未改生产配置、未部署或重启，也未执行真实图像问答、同 subject 真实模型追问、真实重启恢复、真实文档问答或真实显式 handoff。

## Bernard-mem 子模块整合（2026-11-14，本地实现与验证完成）

新增 `core/bernard-mem/` Git submodule，来源为同级本地 Bernard-mem 仓库；子模块实现固定到 `e2a0f9f`，父仓库整合改动保留未提交。`@bernard/mem` 是独立 Node ≥22.19 库，TS 编译为 ESM 与类型声明。SQLite 是唯一真源，Markdown 仅显式导出；知识、事项记忆和完整工具资产共享同一绝对 root，不按 AI 或私有 HOME 分库。任务台账、模型复盘、原生权限/认证及会话检查点仍在宿主。原 Truman 两份 charter 与打包原文逐字节相同，独立 bindings 映射到公共工具。

独立 CLI/MCP/hooks/Pi 扩展均不启动 broker、不调用内核模型。CLI 支持导出 JSON → GUI 编辑器 → 校验保存，Observer 复用公共只读 catalog，没有新增管理页面。AI 正文成功返回与元数据命中、人类阅读/导出分开统计，事件不含正文；只读或记录失败明确返回观测缺口，不把正文返回称为采纳。Hook 失败输出原生 `continue:false`；exit 0 仅表示停机信封交付。Pi 的失败状态持续拦截输入和工具，并支持修复后恢复。CLI 已验证 npm bin 符号链接与 macOS 路径别名入口，不再静默退出。

本次实际执行结果：

- Agent 全套 424/424、Codex 全套 95/95、launcher 90/90 通过；Claude 桥接 59 通过、1 项既有条件跳过、0 失败。
- Observer 全套 111 通过、1 失败。`router-topology.test.mjs` 期望 disabled 而实际 unavailable，同一失败已在原版 `de9fc1f` 干净 main 复现；本次不改路由语义或弱化断言。记忆 catalog、只读路径及 HTTP 相关测试通过。
- 临时合成 core smoke 16 项、边界 smoke 8 项通过：跨进程/客户端共享、幂等回执、独立事项、多文件 Skill、二进制原样读回、Unicode、路径/符号链接、只读、人类阅读、取消与观测故障。
- 独立适配器 9 组聚焦 smoke 由主会话复跑通过：真实 stdio MCP、40 请求突发、4MiB 输入边界、连接内/跨连接回执；Claude JSON/Codex TOML；SessionStart 四类 source 与 SubagentStart 全文/hash；缺 charter 停机、EPIPE；Pi 1.5.0 的真实公开 loader/runner/工具包装、失败阻断与恢复。此组无模型调用、无真实配置。
- 实际 Codex 与 Claude 原生执行器各 1 项合成模型闭环通过：记忆正文进入后续模型请求，读取统计与提示指纹可查；保留隔离复盘、原生问答/同进程恢复及业务答复。合成模型不能证明真实模型自主记忆质量。
- 公共包与父 TypeScript check、两份父锁文件的离线 npm ci dry-run、diff 检查通过。npm pack 的 33 个文件含运行 JS、声明、完整提示与适配器；在不含 Bernard 宿主/开发依赖的临时目录实际离线安装 tarball，通过真实 npm .bin、init、doctor 与 prompt。

- 从当前父仓库候选 414 个文件与子模块已跟踪 25 个文件构造临时物化源码快照，核对子模块源码/锁文件/提示/适配齐全且不含运行数据；同级独立源仓库可重新 clone 并检出固定提交，两个子模块工作区均干净。

依赖安装曾遇现有私有 registry 下载超时；开发回归复用了本机已安装依赖，未修改全局源，不声称完成父仓库空缓存网络安装。真实供应商/账号、独立客户端 Hook 信任及压缩/子代理全部场景、Windows/Termux 真机未系统验收。普通父仓库 git archive 不包含子模块，本地 source URL 不能供手机 clone；分发必须显式物化子模块，未来远端由使用者配置，不虚构或推送。本次没有迁移工具、旧数据导入/同步、真实记忆读取、手机操作、部署或重启；父 main 与原 charter 未修改。

## main 内部协作新建任务（2026-11-05，Asia/Shanghai）

main 正常结算的批准事务新增 broker 自有 `main_message_authority`，把内部消息绑定到真实 main 回合、根用户输入及任务各版本的受理来源；保留初始原文和本人后续修订，区分用户诉求与 main 后续委派。Router 在该范围内决定新建或续办，普通 branch、自报 main、资料正文及无完整来源的历史不获得新建权限。当前源任务版本、来源与批准关联在准入时复核；默认上游链最多 8 条记录、每个根请求累计最多 32 次内部新建，已受理计划及预算随数据库恢复。具体语义范围仍由 Router 理解，程序不声称字段校验可以覆盖全部语义判断。执行器及 native_options 继续走既有宿主校验、冻结和适配器，不更改宿主授权。

独立静态审查发现原 11 文件、118 项验证遗漏了 `admission-failure` 等 5 个相关文件。隔离复现时该文件 4 项通过、1 项失败：非法 `start.task_id` 先读取 delegation，抛出缺少 `main_turns` 的 SQLite 错误，掩盖原结构错误。现将全部动作的纯结构校验前移至来源/额度读取前，保留准备前及事务内完整校验和原测试断言；结构合法但未批准的 main 消息仍拒绝，没有放宽授权或事务边界。

本轮扩大到 16 文件，最终 177 项回归全部通过、0 失败、0 跳过；Agent TypeScript 及 diff 检查通过。21 项 delegation 专项测试覆盖内部 review 新建、完整来源链及本人修订、假 Claude Code 独立审阅衔接、普通用户入口与既有续办、失败回合不投递、伪造身份和缺失/过期来源拒绝、重复提交回执相等、数据库重开及恢复。新增断言覆盖跨 project/channel、缺失/跨回合投递绑定、批准后根原文变化、执行失败保留额度、多根分别计数及任一根耗尽时整体拒绝，以及真实受理版本记录 8 条通过/9 条拒绝。真实 Router 配本机合成服务，在读取有效输入后推进源版本，确认一次 `ROUTE_REJECTED/effect=none`、拒绝阶段零新建，再改交一次无任务动作的 main 说明计划。没有运行真实模型业务、真实 CC review 或真实投递。

新增回归文件为 `admission-failure`、`branch-notices`、`execution-runtime`、`executors`、`team-receipt-scheduling`；后四个无需修改夹具。已有 Router 测试中两处仅手工声明 user context 的夹具使用实际 main 装配、暂存及正常批准流程，没有放松准入。版本失效、包含任务版本的 8 条记录上限、单 broker/串行 Router 下的预算事务前提均保留，部署说明补充了恢复限制；无主服务错误归一化和缺 revision 的诊断细分后置。

测试在导入模块前用 `env -i` 清除继承环境，隔离 HOME、TMPDIR、运行根、记忆、状态、配置、插件、原生配置和 Socket；预检配置解析结果全部落在独立临时根。初次扩大回归因临时运行根缺少合成 ENVIRONMENT 文档而触发实例上下文拒绝，补齐合成文档后重跑通过。合并回归另修正同毫秒消息按随机 UUID 排序导致的测试顺序假设。启动修复可能同时记录父批次和子操作来源，专项测试确认去重后仍能保留原始授权和后续本人修订。收尾审计将已验证机制及恢复边界维护在本组件源码、测试与部署说明，不另建结果报告或重复知识文件。

本轮仅交付未提交源码，未合并、部署、重启、修改实例配置或触碰真实业务/记忆库；运行实例尚未加载本功能，真实模型语义判断及真实渠道投递不属于本轮隔离验收。

## 独立 assistant-ui Webchat（2026-11-04，Asia/Shanghai）

新增 `connect/webchat/` 独立本机服务与最小聊天页，固定 assistant-ui 0.15.32、React 19.3.1；根安装器构建到 `.build/webchat/`，不会自动启动它。输入使用现有 conversation 接口，独立来源为 `webchat:bernard`；输出只读 Webchat 及现有 Web 历史中的用户输入和 main 已批准正文，不连接 pi-connect Web bridge、不修改原版 Pi 或 Connect。启动器生成 0600 的私有接入投影，浏览器只持独立临时访问会话。

broker 支持可选发送方 `request_id`：UUID 编号去重、原来源校验，重复编号返回原受理号，不比较正文；旧客户端仍由 broker 生成 UUID。故障注入另复现了断开与回复写回并发时未处理的 EPIPE，conversation 读流错误仅关闭断开的连接，保留业务与结果。Webchat 路由由可信启动配置声明 `delivery: catalog`，客户端 hello 不能自行切换。普通回复、后台通知和系统失败说明的批准正文入库即完成本渠道交付，不调用 pcon，也不因其断连产生二次故障播报；该交付状态表示正文可供页面恢复读取，不表示本人已读。未开始的受理请求可恢复，执行中断不重放；输出附件明确拒绝。原版 Web 与 IM 沿用既有路由，没有新增 schema、投递器或任务生命周期。

浏览器短请求同步、草稿和未确认输入的 sessionStorage、同 UUID 恢复，以及绑定实例指纹的登录续传均有回归。只读分页分别跟踪用户入队和 main 批准的双水位，历史逆向消费两条流，覆盖晚批准旧请求与页面窗口淘汰后完整补回 433 条中间历史；失败状态单独读取有界元数据，不复制正文。阅读较早历史时仍轮询健康，连接恢复后按钮重新启用；回到最新会等待健康检查，并丢弃过期历史正文和错误，避免重新退回历史模式。每个消息 ID 对应独立气泡，相邻 AI 消息不合并；AI 正文通过固定 react-markdown 10.1.0 与 remark-gfm 4.0.1 渲染 CommonMark/GFM，用户正文保留字面文本。真实 Chat SSR 覆盖连续 AI 气泡、标题、列表、表格、代码及链接，原生 HTML 保持转义、危险 URL 移除、图片不自动加载；超长与 emoji 边界明确处理。原版 Web 历史的投递故障记录未被自动修复或重试。

启动链接同步读取并清除 `#token`，自动登录后才查询会话；显式登录废弃较早的认证请求，旧 401 和旧请求清理不再覆盖新登录。初次未登录、错误访问码、会话过期和服务不可达分别提示。新增真实 HTTP 启动链路及延迟旧 401 的竞态回归，保持待确认输入的原 UUID 和实例绑定。

52 项 Webchat 测试、283 项 Agent 回归、68 项 launcher 测试、两项 TypeScript 检查、生产前端构建和 diff 检查通过。端到端合成测试覆盖丢受理回包、网关重启、页面离线期间后台批准、多页面读取、相同 UUID 不重跑；另覆盖 broker 重启与令牌轮换、错误帧、Cookie／Origin 隔离和源库替换后禁止提交。实际 React 服务端渲染验证 Provider/Thread/Message 上下文及 Markdown 渲染；另在用户当前的内置浏览器中实际验证启动链接自动登录、地址栏清除访问码及聊天页显示已连接，截图只含合成消息并留在忽略的 `.local/`。气泡与 Markdown 的追加修改通过 SSR、类型检查和生产构建验证，本次未追加浏览器视觉验收。launcher 构建测试使用离线工具 stub，不声称重新构建验收全部上游；真实执行了新前端依赖安装及生产构建。

独立路由与恢复修复通过 292 项 Agent、56 项 Webchat、68 项 launcher，以及两项原版 pcon/main 与 Web 收发合成集成，共 418 项；两项类型检查、生产前端构建和 diff 检查通过。新增回归覆盖无人在线时的后台交付、断连完成、重启恢复、故障回复、可信交付方式、本人原生问答往返及旧来源拒绝。根锁文件另有 97 条新增依赖归档地址改为 npm 公共源，包版本与 integrity 不变，公开锁文件检查通过。

初始合成预览只使用内存消息。修复后的真实本机验收先确认 broker 已运行且加载独立路由，再只重启 Webchat；页面登录、后端连接及输入文字后按钮可用均通过，检查后清空临时草稿。未发送测试聊天、触发真实模型、重试原任务或访问手机；项目源码保留未提交。自迭代审计的唯一归属为本组件契约、上述故障回归及部署入口说明，不另写重复工坊知识。

## Pi 1.5.0 升级与 SDK 兼容（2026-11-04，Asia/Shanghai）

根与 core/agent 的依赖声明及两份锁文件统一升级 Pi 1.5.0，显式固定 typebox 1.3.27，并同步 VERSIONS、启动器精确依赖校验和 broker 健康版本。六处生产代码与五处测试的 Type 改从公开 typebox 导入，直接 Node SDK 入口不再依赖仅由 Pi 扩展加载器提供的 pi-ai 兼容导出。Subagents 0.22.0、Toolkit 0.24.0、A2A 0.8.0 和 loop guard 0.1.2 保持原版固定版本，不修改 Pi 或插件内部实现。

新增八项真实 Router→准入→执行器适配器回归：合法单项 actions 及可选 null 经 Pi 新校验器转换后正常准入并冻结权限；伪造 Codex/Claude 宿主能力、未知权限字段、错误类型以及没有宿主授权的权限扩大均在派发前拒绝，拒绝后没有任务、准入操作或执行器绑定。工具参数转换不替代适配器的权限和来源校验。

正式工作区 283 项 Agent、5 项 guard/插件契约、3 项 HTTP/HTTPS 与 Toolkit WS/WSS 代理、68 项启动器及 43 项 Webchat 回归通过。另通过原版 pcon/main 与 Web 收发两项、A2A/broker/Subagents 一项 Node 集成，以及两项原版 Go 互通，共 405 项 Node/Python 测试和 2 项 Go 测试；Agent 与 Webchat 类型检查、根及核心锁文件 npm ci dry-run、diff 检查通过。集成覆盖唯一 main 重启续办、来源绑定、后台审阅与附件投递、分支问答、steer、四角色循环保护及内部复盘，全部使用本机合成服务和临时运行根。

随后补齐原生适配器的升级遗漏：`src/bernard-mem/index.ts` 的 Type 导入变化使静态后端指纹过期，Codex 与 Claude Code 共用的工具初始化均被拒绝。复核该文件仅有导入变化后，同步 `backend-contract.json` 中这一项 SHA，保留精确校验与漂移拒绝。七项后端指纹、95 项 Codex 与 37 项 Claude 单测、17 项原生 Codex 执行器及 1 项原生 Claude 执行器合成集成通过，覆盖共享记忆工具和隔离复盘。需要监听本机服务的测试首次受沙箱 EPERM 限制，允许本机合成服务后重跑通过；未调用真实模型或重试实际任务。

本轮未部署、重启或重试真实实例，未修改实例配置与授权；源码保持未暂存、未提交。

## Router 派单确定 Codex 分支权限（2026-11-04，Asia/Shanghai）

Router 在每项新任务中选择 executor，并在 start/update/resume 的 native_options 中确定本次权限；工具 schema 与提示不再声称权限只能由实例统一决定。Codex 任务支持 sandbox、approvalPolicy、collaborationMode；broker 调用适配器提供的通用 resolver，校验宿主允许范围后在派发前冻结结果，adapter 按快照调用原生线程。宿主 allowTaskPermissionOverrides 只在授权解析时使用，不能由任务提供，不进入原生 RPC。轻量 metadata 与 lazy 恢复也接入相同 resolver；内部复盘固定 read-only + never。

原版 0.166.0 实测发现：旧线程曾以 danger-full-access 执行后，即便原生配置已经为 read-only，thread/resume 省略 sandbox 仍会保留旧危险权限。新增历史显式字段检查，仅累计同任务、执行器的历史选项键，不合并旧授权值；有原生会话时，新版本缺少此前选过的权限维度即在新准入前拒绝，旧已冻结空快照则在原生启动前拒绝。覆盖旧空快照夹层、暂停和版本间隔，要求 Router 明确重选，避免复制原生默认算法或创建额外探测会话。

270 项 Agent、95 项 Codex、37 项 Claude 回归、17 项原版 Codex 隔离集成、TypeScript 与 diff 检查通过。新增真实 Router 工具闭环给两个分支分别选择只读与 YOLO 并核对独立冻结结果；新增原版场景核对 task 权限确实进入 start/resume、未授权和伪造宿主字段在启动前拒绝、明确重选后在同一线程降权限恢复。全部使用临时实例和本机合成服务，未调用真实模型或 MCP 业务服务。

本轮未修改测试实例授权、重启服务、启动或重试真实任务，项目源码保留未提交。实现以项目适配器契约、测试和部署说明为准；原版恢复行为的版本事实另维护在已有框架 Notebook。

## Claude 任务请求宿主预授权的 bypass 模式（2026-11-04，Asia/Shanghai）

任务级原生选项新增 `permissionMode: "bypassPermissions"`，保留原有 plan 请求。任务不能携带 `allowDangerouslySkipPermissions`；准入仍与实例宿主配置合并，只有宿主能力明确为 true 才通过，并在入队前冻结到操作和任务版本。来源角色或模型说明不构成能力授权，main、Router、A2A 和内部任务均不能凭参数自行打开该开关。已受理版本恢复沿授权快照，新任务和新版本重新检查宿主配置。

SDK host 另外锁存实际启动选项的能力，模式切换不能靠后续控制参数补授权；review 继续固定 default、无 bypass 能力。没有删除提示或审批机制，没有修改实例能力配置、自动重试任务或启动实际分支。

264 项 Agent 回归、37 项 Claude 单测/宿主协议测试、5 项原版 SDK 隔离集成、TypeScript 和 diff 检查通过。新增覆盖无宿主能力时不同来源拒绝、伪造能力字段拒绝、队列重启保留已受理授权、新版本不能借旧授权、实时会话能力不可扩张及 review 隔离。原版 SDK 模式切换测试使用临时私有根及关闭业务请求的本机假服务，验证预授权下 default/bypass/plan 切换，模型请求计数为 0；其余集成也仅使用本机合成服务。

本次未访问真实模型或修改测试实例运行配置；源码保留未提交。实现契约与验证归本项目适配器、测试和部署说明，不另写重复的工坊知识。

## Claude 终态通知来源与未绑定 main 故障（2026-11-04 00:19:01，Asia/Shanghai）

Claude 适配器在 `claude_runs` 持久保存运行来源，绑定任务、版本、原生会话及运行 ID；Controller 释放 worker 后的终态扫描和 broker 冷启动均读取匹配的完成／失败快照。新准入且无较新内部输入时，启动前故障沿已核验的本版本准入来源通知；较新输入先使原来源失效，核对原生完整信封和 ACK 后才采用新来源。来源未知、冲突、会话／版本／运行绑定变化或历史快照缺失时保持隔离，不借用旧任务渠道；快照不保存聊天正文。

可选执行器在待通知扫描中只本地加载适配器并执行延迟恢复，不调用原生 prepare、创建客户端或重跑任务。加载／恢复失败的候选保持待通知，后续扫描可重试，其他执行器不被阻塞。`internal:main` 审阅显式标记不可外发，仍可在原授权内内部协作并用 `NO_REPLY` 静默；企图发送文字或附件仍被拒绝，原失败记录保留，不再派生另一条同样无外部渠道的故障审阅。

Agent 262 项、Claude 34 项回归及 TypeScript、diff 检查通过。Claude 中 10 项生命周期回归使用真实 Controller、ReportHost、Registry 与 MainIngress，原生客户端和 main 推理为合成替身；覆盖成功、原生 start 失败、客户端初始化失败的清理后／冷恢复通知，较新 ACK 来源、未知来源及 lazy 加载后的来源保持，并断言业务不重跑、合法 outbox 只投递一次。另通过官方 Claude SDK 0.3.316 的 4 项隔离合成集成；原生模型和渠道均未连接真实服务。

为核对通用 lazy 恢复改动，另通过原版 Pi/A2A/broker、Codex/broker 隔离合成闭环各 1 项；与上述 Claude SDK 合计 6 项隔离集成通过。Codex/broker 首次运行在等待问题暂停时超时：测试模型的 `nativeTool` 辅助函数只查 `tool_search_output`，漏读当前请求已经声明的 `payload.tools` namespace，触发原版 `unsupported call: tool_search` 和无效搜索循环，未到 main 通知阶段。将该测试辅助函数对齐既有 Codex 适配器集成的目录读取方式后，重跑 1 项通过；此项仅修改测试，未改变 Codex 生产能力或放宽来源校验。

本轮仅修改源码及文档，未部署、重启或重放实际实例任务，未修改第三方原版。已经失败且没有保存决定的历史 main 回合不自动重放；更新源码不等于旧通知已补发或原生认证已恢复。项目变更保留在工作区供审阅，未提交或写入远端 Git。

## 原生执行器扩展与配置管理（2026-11-03，Asia/Shanghai）

Codex 与 Claude Code 业务执行保留各自原生工具、Skills、MCP、插件和原生模型配置，Bernard 追加内部工具、提示与 Hook；Pi 四角色仍由 agents.json 管理。内部复盘继续单独限制工具，不沿用业务的全部能力。实例私有 HOME、CODEX_HOME、CLAUDE_CONFIG_DIR、认证和会话隔离保留，不回退或同步日常客户端配置，也不修改第三方安装。插件及其 Skills 通过实例 --native 入口使用原生命令管理，不新增 Bernard 插件缓存同步器或承诺 SDK 每次启动自动更新插件。

新增 config/native-executors.json，仅保存可选原生运行选择，空对象沿原生配置；初始化只补缺失模板，check 和 prepare 在写状态前校验。通用 broker 保存不透明 JSON，原生字段和模式由各适配器校验；准入及任务版本冻结显式选择，任务级选项只允许计划工作流，不能扩大文件权限或审批能力。Claude 管理入口和 SDK 执行共用所选原版 CLI，可显式配置绝对路径，缺省按 PATH、已安装 SDK 对应平台运行时顺序选择。

原生审批、问答、MCP 表单/URL 与计划实施确认保留活跃回调，经唯一 main 展示并由真实用户在绑定渠道回复。一次性码同时绑定任务版本、执行器、会话与来源；main AI 无代批工具。取消、原生撤销、来源变化、连接断开或 broker 重启使旧请求失效，已失效通知停止审阅及投递。嵌套表单使用固定 Ajv 和格式校验，未知审批决定、不支持的 schema 及异步 schema 拒绝。原生 never 自动拒绝 MCP elicitation 时不强制改为宿主交互。

Codex 五类自有 Hook 包含 SubagentStart，原生子代理按公开 lineage、实际 MCP 调用及参数指纹绑定到原任务，并保留派生时来源；相同父线程冷恢复后重新核验。新增持久映射仅保存关联、来源引用和指纹，不复制子代理聊天或工具正文。原生工具与 Hook 约束仍不等同操作系统网络沙箱。

最终 256 项 Agent、67 项启动器、92 项 Codex 单测、17 项 Claude 单测/宿主协议测试通过；原版 Codex 0.166.0 的 20 项隔离集成及 Claude SDK 0.3.316 的 4 项隔离集成通过，均无失败或跳过。覆盖原生能力发现、Hook、审批同连接恢复、问答标量和表单校验、计划正文确认、子代理工具归属和冷恢复。8 项源码检查工具回归、TypeScript、7 项后端契约指纹及 diff 检查通过。源码与路径检查对 Git 跟踪及未忽略新增文件组成的公开候选集通过；工作目录全量扫描会命中既有忽略的本地日志、备份和缓存，未删除这些本地材料。

经用户授权，对指定的已停止电脑测试实例完成定向配置迁移，并通过 start.sh --check：新增原生运行配置，显式保留 Codex 原有效 workspace-write + never；Claude 保持空选择，管理与 SDK 入口选择同一个已安装原版运行时。备份仅存实例内部；9 项受保护配置/任务文件与 3 个原生会话文件核对未变。执行器允许名单、模型、认证、Git 禁用规则、任务绑定及暂停状态保留，未启用未认证执行器、启动服务或续办真实任务。

全部原生执行测试使用临时私有实例、本机假服务和合成数据，未验证真实供应商、账号或 IM 收发。自迭代归属为适配器契约、回归测试和上述项目部署/组件文档，不另存重复工坊知识；项目源码保留未提交。

## Observer Main 下游图与连续滚动（2026-11-03 11:51:50，Asia/Shanghai）

菜单调整为 Main、Router、Branch、当前记忆，默认 Main。Main 左侧选择轮次，中间按角色泳道展示本轮下游与返回链路，点击节点在右侧复用原详情；后续箭头每次展开三层。新增 Observer 只读图投影及 GET 接口，使用现有任务修订、Router 来源、父上下文和接收回执，不修改 Bernard 本体或账本。历史任务修订、重复 Router 无法归因、多 Main 共用回执及旧结构缺口明确提示；合并审阅按已有 batch_id 继续关联。图在只读快照内构造，响应及整体节点、边、层数均有读取上限。

Main／Router／Branch 右侧取消分页操作，初次定位最新记录，向上滚动接续旧记录并保持位置。5 秒轮询会补齐跨页新增、更新同 ID 工具状态与引用；离开底部时显示向下按钮，一次点击接续到最新。读取失败保留位置与提示，手动读到末尾清除未读状态。展开正文、隐藏视图和取消读取的边界保留。当前记忆正文按阅读顺序连续读取，相邻 10 段构成可向前后滚动的窗口。

`npm run test:observer` 的 94 项测试通过，`git diff --check` 通过。新增回归覆盖精确版本与返回链路、宽图续读与拓扑改变、超长 Main 正文仅投影关联字段、合并审阅、同 ID 工具更新与新引用、30 页新记录接续、迟到响应清理及未读提示清除。

ego-browser 在独立合成端口实际验证三栏布局、Main 内切换 Router／Branch 详情及三层展开；Branch 从 30 条向上读取至 60 条时保留锚点，模拟新增记录出现下箭头并一次点击到达末尾；记忆正文从 16000 字符连续到 32000 字符；390px 窄屏无横向溢出。截图仅含合成数据，位于忽略的 `.local/`。只修改 Observer 代码及相关说明，源码保留在功能分支工作区供审阅；没有访问真实实例、调用真实模型、部署、重启实际服务、提交项目代码或写入远端 Git。

## 移除 Codex 模型 relay 并保留实例隔离（2026-11-03 10:21:12，Asia/Shanghai）

托管 Codex 直接使用实例原生模型连接，删除 request relay、请求统计和模型端点覆盖，以及仅供 relay 使用的代理选择规则和测试；Pi 共用的代理 URL 校验与模型代理扩展保留。公开 config/read 只用于有效集成范围及 provider 的环境变量引用，不再查询账户或推断上游地址。不再提供 Codex 48 MiB 模型请求保护，不迁移或删除既有统计和运行数据。

实例 HOME、CODEX_HOME、XDG、临时目录、环境清理及配置／认证链接拒绝继续保留；托管、配置预读、回执核对、观察台历史读取和 --native codex 均显式使用原生 file 凭据存储。原生命令入口拒绝覆盖存储参数，已有配置文件不因此改写。标准代理只来自实例 config/.env，交 Codex 原生解释；BERNARD_LLM_PROXY 仍仅用于 Pi。模型、provider、密钥、推理和重试没有新增覆盖，项目及机器／组织配置仍遵循原生规则。

244 项 Agent、71 项 Codex、70 项 Observer、62 项启动器及 3 项 Pi 模型代理测试通过，TypeScript、7 项后端契约指纹和 diff 检查通过。原版 Codex 0.150.1 的 6 项原生配置合成集成与 7 项执行器闭环通过：API Key、ChatGPT、自定义 provider 环境密钥和请求头、原生 HTTP 代理与 NO_PROXY、双实例和 foreign HOME 文件哨兵，以及业务工具、ACK 与隔离复盘。另通过真实 broker／Pi／Codex 的报告、提问续办及 main 交付闭环 1 项，以及观察台只读原生历史 1 项。配置为 auto/keyring 的合成实例仍使用本实例 file 认证；无凭据实例不会回退到外部合成认证。真实 Hook 信任可按原版机制追加实例配置，原有模型和认证配置保持。

首轮默认沙箱回归因本机 HTTP／Unix socket 的 listen EPERM 失败，允许临时本机监听后上述完整回归通过。全部使用临时实例、合成凭据和本机假模型，未访问日常配置或真实账号，未修改第三方源码、部署、重启实际实例、提交或写远端。Observer 通知／复盘时序保持本轮既有实现；观察台仅同步原生读取的凭据存储参数。

## Observer 复用 ExecutionContext（2026-11-03 00:30:34，Asia/Shanghai）

执行关联收敛到现有 `ExecutionContexts`，移除独立观测模块及三张观测表的创建、读写与恢复逻辑；此前三表方案由本节替代。只在 `execution_contexts` 追加 `session_file`、`parent_context_id`、`source_route_id`、`source_message_id`、`run_status`、`ended`、`error`。Main 沿用原上下文 ID 和经过验证的原生 session／turn；Router 每次创建内部 `mode=router` 子执行，按真实回执或消息绑定来源，不复制父会话身份。上下文创建时间与结束时间用于展示，不声称独立的模型启动计时。

原始请求授权及消息／任务／报告关联保持原上下文；内部 Router context 不返回请求能力，`forRequest`、受理关联及任务来源查询拒绝或排除内部模式。Main 文件仅在相同非空 session ID 下首次绑定；创建普通 ExecutionContexts 不恢复或中断运行记录，只有唯一 Router／Main owner 启动时恢复本层状态。扩展字段写入失败不改变派单、审批或交付结果。既有旧观测表不读取、不迁移、不删除，不保留回退入口。

Observer 只读现有业务表和 ExecutionContext 的明确字段，缺字段或历史关联时提示缺口。Router 校验尝试改为按原生 `tada_route` 调用 ID 配对工具结果：显式受理才标记 accepted／already_accepted，明确 effect=none 才标记 rejected，未知和未返回保持 unknown／pending。该分区每页20项、正文16000字符；引用和游标同时绑定执行记录与投影类型，不能与普通会话过程或其他 Router 串用。不再写独立尝试记录。

63项 Observer、243项 Agent 回归、TypeScript 及 diff 检查通过。覆盖旧库加字段、三表完全忽略、真实 Router submit→recordAccepted 顺序的父链、TeamRuntime 保留原授权、内部 token 拒绝、重建上下文不误中断、元数据故障不影响业务、Main 原生单轮隔离、原生尝试结果分类与分页／跨引用拒绝。另通过原版 Pi/A2A/broker 合成闭环、唯一 Main 跨入口及 broker 重启恢复、原版 Codex 隔离只读历史集成各1项；全部使用临时实例与本机合成服务。

ego-browser 在独立合成预览中验证原生尝试分区20项分页、正文按需展开／翻页释放、未知结果展示，以及切换 Main 后清除旧尝试正文；截图仅在忽略的 .local。未访问真实实例或修改运行数据库，未部署、重启现有服务或提交源码。自迭代归属为本项目的 ExecutionContext 契约、回归测试及组件／部署文档，不另建重复的工坊知识。

## Observer Broker / Router / Main 只读链路（2026-11-03，Asia/Shanghai）

新增 Broker / Router 和 Main 视图。按真实记录 ID 关联普通请求、内部消息、路由计划、准入操作、内部投递与接收确认、任务和 main 处理轮次；区分路由拒绝／已受理／结果未知、main 处理完成／静默决定／实际交付。列表与分区每页20项、原生过程每页30条、预览600字符、详情按需16000字符；链路视图只保留单项正文、手动刷新，切换时取消读取并释放正文。搜索只匹配 ID、类型和状态等元数据，不检索消息正文。

自有 core 增加三张可选观测元数据表，保存逐次 Router 的原生会话、来源 ID 和工具校验结果，以及 main 的原生 session／turn 引用及处理状态；不重复保存输入和计划正文。写入失败不改变业务结果，启动恢复只将本层遗留观测标记中断，不重跑任务。Observer 使用独立 query_only 连接，不创建、迁移或补写表。Router 只读取该次记录绑定的文件；Main 校验原生会话身份及精确 user entry，截断到下一轮输入前。没有可靠关联的历史只显示现有事实及缺口，不按时间或最新会话猜测。

58项 Observer 测试、239项 Agent 回归及 TypeScript 检查通过。新测试覆盖只读 WAL、缺表与坏结构、跨记录引用、轻量搜索、私有 token／媒体排除、按 accepted operation_refs 关联、处理与投递分离、可选观测故障不影响业务、精确原生单轮及相邻轮次隔离、HTTP 鉴权／分页和前端取消／迟到响应。另1项原版 Codex 隔离合成历史读取集成通过，确认未调用 resume 或增加模型请求。

ego-browser 在独立合成预览端口实际验证：请求到 Router 的精确跳转、校验记录20项分页、过程30条及16000字符正文、翻页与换记录清空正文、main 静默与待交付决定、内部消息受阻原因、390px窄屏无横向溢出。验收发现跨视图残留精确 ID 筛选会导致空列表，已修复并通过浏览器与 DOM 回归。长详情展开时页面约791个DOM元素，分页替换而不追加历史。合成截图仅保存于忽略的 .local。未访问真实实例、调用真实模型、导出运行数据、重启现有服务或部署；源码保留未提交。新 UI 需重启 Observer，新增运行关联须使用者自行更新并重启 Bernard core 后才开始记录，旧历史不回填。

## Observer 当前记忆只读浏览（2026-11-02 23:45:51，Asia/Shanghai）

新增“当前记忆”视图，独立只读查询运行根 `Bernard/memory.sqlite` 的当前 Knowledge、Notebook 与 Topic。文档/Topic 列表每页20项，列表不加载正文，正文每段最多16000个UTF-16单位并以完整Unicode码点推进游标，长文可逐段读全。Topic条件支持 `& | ! ()` 和 `AND OR NOT`，按完整标签精确匹配并编译为参数化SQL；关键词只查询元数据。没有编辑、保存、恢复或删除入口，不实例化可写MemoryStore，不读取聊天来源或历史修订，不扫描Markdown/旧CSV，不初始化或迁移缺失库。

39项Observer测试通过，包含新增9项数据层、3项HTTP和4项合成DOM回归：布尔优先级/括号/否定及注入拒绝、游标绑定、WAL更新、缺库后创建可刷新、无写入/迁移/投影、路径与库替换、中文/emoji完整分段及读取中版本变化、正文按需加载、401/断开和迟到响应清理、Topic截断数量与隐藏视图停止轮询。独立审查发现并修复正文合法 `limit=16000` 被旧三位数字参数检查拒绝的问题；检查了65标签展示和隐藏元数据清理。

ego-browser在新独立端口的合成预览中实际验证：列表20条，16000字符正文翻段替换且不重复追加、组合Topic召回/语法错误提示/按需Topic浏览、原文HTML仅作文字显示、切回分支后记忆正文/标题/列表清空且原分支任务列表正常，390px窄屏无横向溢出。截图仅合成数据且保存在忽略的.local目录。未访问真实记忆或现有Observer实例，未重启Bernard或用户Observer，未部署、提交或写远端Git；新界面需重启Observer并刷新页面。

## Codex 启动配置修复与 Router 逐任务执行器（2026-11-02 23:12:44，Asia/Shanghai）

Codex 禁用原生 MCP/插件的范围改为公开 `config/read` 返回的实际生效名称，生产路径复用原生模型配置预读结果。旧扫描器枚举未生效祖先配置后，仅以 `enabled=false` 新建缺少传输字段的 MCP 条目，曾使正式 App Server 在执行任务前报告 `invalid transport`。当前不再扫描祖先文件生成覆盖，不复制传输参数或凭据；原生配置文件保持原样。

Router 的普通派单与团队计划支持在新任务 `start` 中逐项指定 `executor`，每轮提供当前默认值、允许列表和已有任务绑定。broker 统一校验注册、允许策略及可信来源约束，在持久准入前保存最终选择；任务与执行器绑定在创建事务内提交。排队重启和默认值改变不改选，禁用的待准入项失败而不自动回退；旧任务拒绝携带执行器替换字段，旧回执不重新选型。没有 Registry 的固定 Pi CLI 在落账前拒绝显式执行器。

231 项 Agent、77 项 Codex、7 项 Claude 分支测试和 TypeScript 检查通过。真实 Router 工具使用合成分支适配器验证同批 Pi/Codex/Claude 选择、非法选择修正、旧绑定保护及团队队列重启。原版 Codex 0.150.1 的 2 项配置回归验证未生效祖先不会生成空 MCP、启用的生效 MCP 经覆盖禁用后传输仍保留且凭据不进入覆盖；全程无线程、模型请求或 MCP 启动。

另通过 2 项原版 Codex 能力/批准合成集成，以及原版 Pi/A2A/broker 和 Codex/broker 合成闭环。后者明确将 broker 默认设为 Pi，由 Router 显式选择 Codex，带合成祖先 MCP 完成原生启动、报告、提问、同会话续办、ACK 和唯一 main 审阅交付。仅使用临时实例与本机合成服务，未调用真实模型或账号、修改第三方、启动既有实例、提交或写入远端 Git。

## 侧载只读观察台首版（2026-11-02 21:50:21，Asia/Shanghai）

新增 `connect/observer/` 独立本机服务与无构建 WebUI，显式指定运行根，独立访问码、loopback 监听、只读任务目录和三种 branch 原生历史解析。Pi 按有效 v3 会话链配对工具；Codex 使用公开 thread/read 和分页接口；Claude helper 使用实例隔离的官方 SDK 历史读取。没有修改 broker、原版 Pi、Codex、Claude 或 Connect，也未增加模型调用和任务控制入口。

任务每页20项、过程每页30项、预览600字符、点击详情最多16000字符且同时最多3项；HTTP响应最多512KiB，原生读取全局单并发。文件32MiB、投影50000条及单消息128块等读取上限明确报错，不静默丢掉后半会话。长输出和内联媒体有展示边界。修复独立审查发现的 Claude helper 退出未结算问题，关闭会立即中止并结算读取。

23项观察台测试通过，覆盖WAL持续可见、只读无初始化/迁移、参数与游标、实例路径、工具配对、Claude同消息多块、详情截断及跨任务引用、进程关闭、鉴权和并发；其中实际使用官方Claude SDK读取临时合成JSONL，并通过真实只读账本与Pi解析器的HTTP闭环。另1项原版Codex0.150.1隔离合成集成通过：原执行客户端关闭后，新观察进程仍可读取持久线程和工具结果，不调用resume/start/fork，模型请求数不增，原会话及观察前配置逐字节保持。

ego-browser实际验收合成预览：20项任务与30条过程、16000字符长详情、最多3项展开、第四项打开后释放最早详情、翻页清空详情、两轮跟随刷新不追加DOM、执行器筛选、任务分页和390px窄屏无横向溢出。过程页约640个DOM元素，翻页及刷新后仍保持同一数量级。首版展示已保存历史及可选跟随刷新，不宣称token级实时事件、完整复盘正文或main/broker逐次处理链路。未读取真实运行实例、调用外部模型、导出手机数据、部署重启、提交源码或写入远端Git。

## 退役分支答复链与 Codex exec worker（2026-11-02 21:31:43，Asia/Shanghai）

核对确认旧 `main_branch_replies` 无生产入队，main 的旧投递方法无人调用，broker 未接其 bind/deliver 回调；现行内部答复由 `team_deliveries → acceptDelivery` 处理。删除 `runtime/branch-replies.ts`、专属测试及 main／执行器配套接口。现行已迁移投递仍可按旧原生标记核对接收证据；未删除已有数据库表或运行数据。

`createCodexWorker` 仅被旧测试引用，broker 实际加载 `codex-executor.mjs → createCodexExecutor`。删除旧 `lib/codex-worker.mjs`、`lib/mcp-sync.mjs` 和专属测试，将 HTTP／WebSocket 请求体限额回归移入现行 relay 测试。独立 Pi CLI、普通 Codex 插件、仍有调用的 Python MCP 同步工具与工具配置读取保留；组件索引、部署说明和插件 README 同步。

219 项 Agent、76 项 Codex 测试、1 项原版 Pi/A2A/broker/Subagents 合成集成、TypeScript、7 项后端契约指纹和 diff 检查通过。集成覆盖分支提问经 main 审阅、原任务同版本同会话续办、运行中公开 steer 及来源保留。验证仅使用临时实例和本机合成服务，未调用真实模型或账号、部署、重启实际实例或提交源码。

## 原生分支配置隔离与 Claude Code 接入（2026-11-02 11:46:08，Asia/Shanghai）

Codex 的模型/provider/认证/推理/重试改由实例原生配置管理，不再从 BRANCH 映射；公开 config/read 解析有效配置，仅改本轮传输端点以保留 48 MiB relay。内置 OpenAI 的 API Key 与合成 ChatGPT 认证保持原生。标准代理变量只从实例 .env 显式提供，按协议与 NO_PROXY 分流，失败不绕过；Pi 的 BERNARD_LLM_PROXY 不作用于原生分支。现行 task-interface 的契约指纹同步，硬校验继续保留。

CODEX_HOME 与 CLAUDE_CONFIG_DIR 固定在实例 .bernard/home 内，HOME、XDG 和临时路径同样私有。prepare 仅补缺失原生文件；全局污染哨兵、双实例、原生文件保留、目录/配置/凭据链接拒绝、Claude 配置重定向拒绝均已验证。新增 --native codex|claude -- 参数入口；原生 provider 的环境引用仅从实例显式值供给，不读取机器同名凭据。项目配置与组织/机器策略仍按原版规则生效，不宣称系统沙箱或所有认证方式完全隔离。

Claude Code 以固定官方 Agent SDK 0.3.316 通过独立 helper 接入通用 broker，使用原生模板和实例配置。真实 SDK/CLI 与本机合成 Anthropic 服务验证记忆工具、问题报告、原来源入队、WAITING_FOR_USER、绑定答复后续办同一会话、完整信封/UUID 的持久 ACK、原生 fork 隔离复盘和业务结果保留；原生设置模型/地址/Key、原会话 resume 与未批准业务 MCP 不执行也通过。原生 user 回显不是 ACK；queued 输入由 result 的输入 UUID 和队列计数确认完成。修复轮内历史尚未持久化的初始来源判定、异步启动中取消、后续输入提前结算和跨执行器来源前缀。

221 项 Agent、81 项 Codex、61 项启动器、7 项 Claude 单测、11 项原版 Codex 合成集成、2 项官方 Claude 合成集成通过；共用 branch-tools 8 项回归、TypeScript 与 diff 检查通过。测试均使用合成数据、临时实例和本机服务，未调用真实模型或登录账号，未修改第三方源码、部署、重启实际实例、提交源码或写远端。Claude 未复用 Pi 图片投影和 Codex 请求 relay，平台/真实服务兼容性不由本机合成结果保证。

## 提交前隐私边界与 Termux 目录泛化（2026-11-02 11:24:27，Asia/Shanghai）

核对当前246个跟踪文件及3个新增源码/测试文件，提交候选未包含真实配置凭据、聊天/任务/记忆原文、数据库、备份或构建依赖；本地AGENTS、.local、根tools、实例config/Bernard/.bernard及依赖构建目录忽略有效。凭据字面量候选均为合成测试或环境引用。审查发现两处Termux监督包装仍默认旧实例目录，已统一为显式BERNARD_RUN_ROOT，缺失时取调用目录，并把解析后的绝对路径传入子进程环境，不改变profile或服务管理协议。

218项Agent、52项启动器及TypeScript检查通过；隔离模拟实际运行两个Python包装，验证调用目录、显式绝对目录、显式相对目录共6种cwd与子环境结果，未启动真实服务。Python语法与diff检查通过。本轮未部署或重启实例，未调用真实供应商；Git操作仅限授权的本地提交。

## Router 原话分离及无动作终态（2026-11-02 01:33:46，Asia/Shanghai）

front 的真实原文由程序单独保存在来源 confirmation，Router 将其作为 request，main 的补充说明分离为 handoff_context；仅 front 捕获原文标为 user_original，缺失来源、独立 CLI 和 A2A 提交标为 submitted_request，空原文不回退为 AI 扩写。主提示和工具说明明确旧 ID 只是关联线索，Router 根据真实诉求与当前执行能力选择方案；不自动重绑或转换旧任务，也不放宽来源校验。

普通空计划必须明确 question 或 no_action（not_needed/blocked及原因），不能仅在 summary 写停止。blocked持久为failed/error，其他无动作保留明确原因，不创建空准入批次；重启和重复提交保持终态。无动作、澄清及一般路由失败均通过原来源绑定的内部消息交唯一 main，常规受理仍静默，单操作故障保留原去重；通知持久受理前失败不提前标 notified，丢失受理确认后重试复用原消息。

218 项 Agent 回归、1 项原版 Pi/A2A/broker/Subagents 合成集成、TypeScript 及 diff 检查通过。覆盖旧目标拒绝后改交新任务、仅允许原会话时明确阻塞、空动作原因缺失/互斥/空白拒绝、无空批次和持久恢复、空原文、非front来源及独立CLI缺少broker表。测试使用合成数据与本机模型服务，未调用真实供应商；它验证工具协议、状态和反馈闭环，不保证真实模型每次都作出相同选路。未部署手机、重跑真实查询或提交项目源码。

## 持久分支执行器配置（2026-11-02 00:46:05，Asia/Shanghai）

启动器新增运行根 config/execution-policy.json：首次缺失时补现有 Pi 默认模板，后续读取并投影到生成策略，不再在每次 prepare 时重置用户选择。只接受 default_executor 与 allowed_branch_executors 两字段，校验非空、去重及默认值属于允许列表；不硬编码执行器名称，注册可用性继续由 broker 核对。--check 只读校验，非法配置在生成状态前拒绝。broker、Pi/Codex 源码及原生模板未修改。

52 项启动器测试通过，新增覆盖默认补建、自定义 Codex 策略连续准备保持、通用未来执行器名称、非法字段/数组/默认值拒绝、只读检查无写入及非法准备无状态副作用。部署说明与根 README 同步持久配置路径、默认选择和原生 Codex 前提；未调用真实模型，源码改动未提交。

## Bernard-mem 参考根兼容移除（2026-11-02 00:25:12，Asia/Shanghai）

MemoryStore 只查询实例 memory.sqlite，移除 referenceRoot、旧 Markdown/CSV 工作记录检索、旧 Topic 分类目录补全及专用 CSV 解析模块。Pi、Codex、统一启动器和 Termux 入口不再传递或消费参考根配置；工具状态、说明和实际加载的记忆提示同步更新。Pi 规则加载器统一读取 BERNARD_ENTRY，不再回退到旧四文件全文或旧工坊流程。现行规则目录与已验证复用脚本目录独立保留，Codex 后端契约删除旧模块并刷新指纹。

回归确认旧知识、笔记、Topic 和 CSV 文件不进入查询且字节保持，未自动导入或删除既有数据；当前知识、Topic、来源、修订及 Markdown 投影继续工作。Pi 集成复盘显式调用 save_topic 再 remember，并核验两次真实工具写入成功，不依赖旧目录补全。没有实例工具目录配置时，不提供脚本保存工具。

201 项 Agent、73 项 Codex、48 项启动器测试、8 项原生 Codex 集成及原版 Pi/A2A/Subagents/broker 合成集成通过；TypeScript、Termux 入口语法、7 项后端契约指纹和 diff 检查通过。原生集成使用未修改的 Codex 0.150.1、Pi 及本机合成模型/临时实例，未调用真实供应商或修改第三方，未部署、重启或提交项目源码。旧复审及初始归档清单中的参考层描述仅保留为历史记录。

## Router 工具提交与执行前校验（2026-11-01 23:32:43，Asia/Shanghai）

普通派单和团队路由均通过自有 tada_route 工具提交，最终文字或 JSON 不执行计划。broker 在准入前检查操作、版本、来源、执行器策略和适配器提供的原生会话基本可用性；不可执行的计划以无任务副作用的工具错误反馈，Router 可在同一会话修正。前置检查不补写历史绑定，不迁移旧数据或恢复 Core。暂停／取消和正常容量排队保留，等待操作在真正改账前再检查。受理后重复工具调用只返回原回执；提交结果未知时不再次执行，后续模型失败不撤销已受理结果。

197 项 Agent 测试和 TypeScript 检查通过。新增专项覆盖旧会话拒绝后的当轮改选、整批拒绝不创建任务或改变旧版本、最终 JSON 不触发执行、受理后重复调用、容量排队、排队期间策略变化、团队动作同工具纠正、未知结果不重交、受理后模型失败，以及不透明原生引用和 Pi 会话基本检查。原版 Pi/A2A/Subagents 合成集成与原生 Codex broker 集成通过，覆盖问答续办、公开 steer、来源 ACK、循环保护、main 审阅，以及显式 Codex 派单的默认／项目目录和幂等回执。已禁用执行器的旧断言改为提交时拒绝且无任务落账。

模型和渠道均使用本机合成服务及临时实例；没有向源码复制真实聊天或任务，没有修改第三方、手机、模型重试配置或历史任务，也未部署、重启或提交项目源码。前置校验不等于后续网络或执行结果保证；真实运行失败继续沿原状态及通知流程处理。

## 通用 broker 与 Pi/Codex 分支适配（2026-11-01 09:51:21，Asia/Shanghai）

broker 以执行器注册接口共用任务、报告、来源、消息、等待答复和 ACK 规则，Pi/Codex 原生格式留在各自适配器。报告幂等绑定任务、版本和会话，提问中止在事务提交后执行；显式及隐式答复关联都校验持久问题与来源。异常执行器隔离，无执行器绑定的旧会话不猜测新默认；Claude Code 仅预留适配接口，未实现运行时。

Codex 使用公开 App Server、自有 MCP 前端及 Hook，支持首轮合并输入、运行中 steer、同任务/版本/线程问答续办、取消和已有 CLI 线程原位恢复。回执从公开分页接口核对，clientId 不当作原生幂等键；已收只补 ACK，旧尝试未知不重投。立即报告前先补已证明的输入 ACK，再确定来源，避免 steer 的接收与账本确认窗口误用旧渠道或 final_only 策略。

分支共用实例记忆及 branch Skill/MCP 配置，保留外部工具 annotations 和原生批准；知识/脚本保存复用既有规则，来源只保存指纹与原生引用。业务完成后以相同模型/推理级别在 ephemeral 只读 fork 复盘，宿主限权且不回写业务线程。原生 fork 压缩后的业务历史/文件逐字节保持；复盘重复工具调用只中断复盘，原业务结果仍返回。Hook 仅通过公开接口在实例私有配置登记四个精确 hash，其他 Hook 不被顺带信任；复盘职责由宿主显式指定，不假设 SessionStart.source 为 fork。等待 turn/start 回执期间取消已回归，内部 RPC 故障保留不确定状态。

187 项 Agent、69 项 Codex 单测、32 项 main-service、47 项启动器回归及 TypeScript 检查通过，后端精确指纹 8/8 一致。13 项原版 Codex 集成覆盖协议/压缩隔离、原 CLI 线程恢复、选中 Skill/MCP、原生批准、Hook 实际执行、分支完整生命周期和真实 broker/main 闭环；原版 Pi/A2A/Subagents 合成闭环另行通过。main-service 首次一项子进程启动超时，单项及完整复跑均通过。原版验收版本为 Codex 0.150.1，模型/渠道均为本机合成服务及临时实例；未验证真实供应商兼容或长期复盘质量，未部署、重启、修改账号或提交项目源码。现行配置与入口见 [部署说明](DEPLOYMENT.md) 和 [Codex 接入](../connect/codex/plugins/bernard-codex/README.md)。

## Pi branch 轮末隔离复盘（2026-11-01 00:58:09，Asia/Shanghai）

Bernard-mem 的 worker 角色在正常最终助手 turn_end 等待一次独立复盘，覆盖默认原版 Subagents 与独立 CLI Pi worker。复盘沿用当前分支模型及推理级别，将当前有效投影深复制到新 ID 的内存会话，使用独立模型运行时与设置；复盘职责放入临时系统规则，临时会话可自行原生压缩，不改原分支的最终答复、历史、后续上下文或压缩状态。取消联动；复盘失败留诊断并保留业务结果，进程退出不恢复临时复盘。

复用既有记忆工具保存知识，不重复实现记忆写入规则。文件写工具只可保存已验证脚本和模板到实例规则的 workshop/tools，不从只读 referenceRoot 推导写权限；拒绝项目原件、目录内符号链接及写工具会另行展开的特殊路径。复盘不加载外部 MCP、Skills、Shell、派单或发送工具，拦截记忆 restore 操作；保留原版循环保护和自有请求/图片/代理保护。唯一 main、Router、A2A 入口及 Codex 分支不触发。

168 项 Agent 测试及 TypeScript 检查通过，其中新增 9 项覆盖知识写入、原上下文/会话文件逐字节保持、下一轮隔离、真实原生自动压缩后继续复盘、已有压缩与上下文编辑的投影复制、脚本保存及路径边界、只读参考库、复盘故障、取消和非 worker 角色。独立 CLI 回归确认业务工具执行与复盘分别完成；原版 A2A/Subagents/broker 隔离集成实际验证分支复盘写入知识、原分支日志无复盘消息、同会话续办和公开 steer；3 项四角色模型代理测试通过。全部使用本机合成模型、临时实例与渠道，未调用真实模型或验证长期知识质量，未修改第三方、部署、重启或提交项目源码。

## Pi 临时请求重试次数（2026-10-31 22:30:03，Asia/Shanghai）

自有启动器生成的 main/A2A 设置和 Router/独立 SDK worker 的内存设置均显式使用 maxRetries=19，保留原版 2 秒起步及 60 秒单次上限；19 次累计退避 902 秒，不包含请求耗时。未修改 Pi、第三方插件、工具循环保护或 broker 投递策略。TypeScript、47 项启动器和 4 项原生 SDK 集成通过；合成实例连续两次 prepare 后两个 profile 均保持 19。设置文件写入不代表既有进程已重新加载，运行生效须单独核对。

## broker 会话证据与状态通知内存优化（2026-10-31 20:26:09，Asia/Shanghai）

自有接收适配改为每批共享一次顺序 JSONL 扫描，逐记录解析并只保留身份、parent graph、候选回执与最新 user entry 元数据；不再整文件缓冲并通过 SessionManager.open 再解析。活跃分支沿原生 context 回调批量 ACK，稳定活动会话可复用已有原生条目，校验结果向下传给执行器。精确信封、最终 active leaf、原 target_session 优先于任务状态，以及损坏证据保留 blocked 的语义保持。

inflight 遵守 due；blocked 的任务/执行器/准入/main/文件元数据变化会唤醒，长期不变阻塞停止重复会话解析，临时等待保留 30 秒兜底。通知从最新原生 user entry 确定来源；冷路径仅缓存文件与任务版本及 entry ID，ACK 关联每次读取，防止来源或 final_only 沿用旧绑定。重复事件先核对既有消息，通知抑制在附件准备前完成。

159 项 Agent、41 项定向回归、TypeScript 检查和 3 项原版组件隔离集成通过。覆盖丢 ACK 恢复、取消后补接收、伪造/旁支/损坏/截断/替换及同大小改写、批次共享读取、活跃会话无冷扫描、到期与条件唤醒、临时等待兜底、最新来源与 final_only。扫描期间原生追加单独识别为暂时快照竞争，写入停止后仍可重试，不错误停留在永久证据故障。原版 Pi/Subagents/A2A/pcon 的同会话续办、公开 steer、main 审阅及 Web 附件交付正常。未访问真实账号或部署手机。

独立进程实际验证 190953789 字节合成历史，546 条记录、最大单条 14680064 字节；两条回执共享 1 次扫描及 546 次记录解析。V8 heap_size_limit 为 1088 MiB，低于待验证目标的 1120 MiB 量级；逐记录观测 heap 峰约 134 MiB、进程 RSS 峰约 267 MiB，未发生堆耗尽。另一个独立进程用原版 SDK 单次加载相同历史，GC 后仍持有约 219 MiB heap，最后一次专项的 RSS 峰约 490 MiB；两者衡量内容不同，不作为整体节省比例。未修改 SDK 历史常驻机制、工具结果或内存上限，不承诺所有规模不会再 OOM。脚本为 broker-memory.integration.mjs，仅使用合成材料并清理大临时文件。

2026-10-31 20:44:33 补充相同负载的新旧对照：各进程均先保留同一份原版 SDK 历史（GC 后约 219 MiB heap），实际堆上限均为 1088 MiB，再核对同一 182 MiB 合成文件的两条未接收消息。旧回执路径峰值 RSS 为 1323808 KiB（约 1293 MiB），新批次共享路径为 502480 KiB（约 491 MiB），本次场景降低约 62%。这比较的是相同操作的进程峰值 RSS，不代表手机 broker 全部负载或 V8 heap 的降幅；手机尚未部署验证。

## Router 团队投递示例与依赖协议（2026-10-31 18:38:30，Asia/Shanghai）

Router 旧综合示例将 main/task 目标共用含 depends_on_action=0 的对象，且 task_actions 为空，生成的 main 候选触发 team_invalid_main_target。提示现拆分为 main、无依赖 task 和依赖 update 动作 task 三个合法示例；明确 main 省略依赖及问题答复字段，task 依赖必须是本计划真实存在且目标匹配的 resume/update 原动作下标，0 不是无依赖占位值。运行时校验保留，不静默移除非法字段。

普通任务与团队消息的输出协议现由程序按输入类型选择，分别放入 bernard_router_contract 系统段及固定规则输入块；每次推理只接收本轮协议，避免团队消息误用 actions 顶层格式。公共规则保留，事项目录、可信来源、原文材料四块顺序及每次独立会话保持。

142 项 Agent 回归及 TypeScript 检查通过。新增回归将提示中的全部团队示例交给实际运行时校验，并覆盖 main 带 0/null 依赖或答复字段的拒绝、合法 task 依赖、越界/负数/非整数/字符串/null 下标、错误目标及错误动作类型。消息重试回归保留原 rejected 计划，只重新路由失败消息；两个已完成任务的版本、结果及全部任务字段保持，无新增任务准入操作。原版 Pi 配合本机合成模型的回归实际交替执行团队、任务、团队推理，核对最终请求只带当前协议，未串入另一套格式或前一轮消息，工具只读保护继续有效。

## main 普通文本与启动上下文刷新（2026-10-31 17:59:23，Asia/Shanghai）

main 普通输入和后台审阅改为直接交付最终普通文本，不再解析最终 JSON；整条 NO_REPLY 或空白静默。附件选择及内部协作移至原生 bernard_main_actions 工具，只暂存本轮完整选择，正常结算后同事务批准；失败或中断不执行暂存内容。工具绑定当前已装配轮次，附件快照、Router 选路、来源控制、外发队列及已批准旧决定的恢复结构保持。

启动命令按最新生成配置显式选择 main 模型及推理级别，恢复同一原生会话时覆盖旧推理设置。系统段 bernard_runtime 从实际 Pi 会话注入当前模型、协议、推理级别、窗口与输出上限，声明旧历史模型自述及 JSON 回复规则已失效；实例文档仍逐轮刷新，不追加重复配置消息，不注入原始配置或密钥。

138 项 Agent 回归、47 项启动器测试及 TypeScript 检查通过。合成本机集成实际验证：原版 Pi 恢复同一 main 会话后切换模型、推理级别及窗口/输出配置，旧对话继续接续，新实例文档及唯一运行段生效；原版 pcon Web 普通文本及工具选择的附件交付通过；原版 A2A/Subagents 的 branch 提问、main 工具协作、同版本原会话续办与公开 steer 通过。暂存覆盖、伪造绑定拒绝、失败不批准内部消息、静默及发送恢复由回归覆盖。未使用真实模型或账户，未部署、重启实际实例或提交；工作区原有 DeepSeek 角色兼容修改保留。

## Codex 平台适配与通用实例表述（2026-10-31 15:34:39，Asia/Shanghai）

可选 Codex worker 与 MCP 工具配置读取进程统一使用 native-launch 平台选择：普通宿主保留命令和环境；仅 Android/Termux 使用系统 env 绕开 exec 拦截、清除子进程 LD_PRELOAD，缺少 Shell 时补平台默认值。独立 MCP 配置派生使用实际 Python 及脚本位置，stdio 入口按服务器／实例／调用目录确定 cwd，相对命令和 PATH 项按该目录解析。broker 未配置运行根时使用调用目录，A2A 默认渠道改为 a2a:local；现行提示词、工具描述、错误文案及入口文档按当前实例描述，不预设手机或 Windows 实例关系。

136 项 Agent、29 项 Codex 回归和 TypeScript 检查通过。在 macOS 临时目录实际启动合成 stdio 服务，验证输入输出、字面参数、环境继承、相对可执行文件／PATH 和 cwd；插件复制到主目录以外且路径含空格后，派生配置可以实际启动服务。平台选择通过显式注入 darwin/linux/win32/android 验证，Termux 真机与原生 Windows 部署未验收；独立同步工具仍依赖 POSIX 文件锁。通用运行代码及当前提示词扫描无 phone／手机表述；平台专用路径和历史记录保持其真实含义。未修改第三方源码、实际配置或运行数据，未部署或提交。

## 消息与准入历史转换隔离（2026-10-31 15:27:50，Asia/Shanghai）

消息表、来源表、计数表及旧整批准入记录的转换逻辑和 6 项专用测试移入 `.local/legacy-migrations/`，根 `.gitignore` 显式忽略该目录。正式源码只保留当前表结构初始化和校验，不导入本地转换代码；新任务表直接定义 pause_reason、waiting_message_id。未转换的旧消息或准入库明确报错，不自动重做旧操作。历史转换模块单向复用当前表结构定义，备份、回滚和回执保留逻辑继续留在本地。

136 项 Agent 测试、6 项本地转换测试及 TypeScript 检查通过；专用测试覆盖转换回滚、重复调用、旧主会话绑定、WAL 备份和会话字节复制。新增回归覆盖当前库初始化与重开、未转换消息库及准入库拒绝自动转换。将 src/runtime 单独复制到没有 `.local` 的临时目录后，实际完成初始化和消息保存；临时 Git 仓的 check-ignore 确认转换文件和 AGENTS.md 均被忽略。未处理实际运行数据，未部署或提交。

## 准入故障隔离与 final_only 提问（2026-10-31 14:53:35，Asia/Shanghai）

新建任务字段在普通派单和团队消息入口统一校验，start 不接受 task_id。逐项准入将确定无效且尚无执行回执的操作记为 failed，同批同目标的后续操作不越过失败前提；独立操作继续。未知错误和已有执行回执的收尾错误保留 pending，按稳定回执补齐，不重复创建任务或应用更新。部分失败批次不生成成功父回执，Router 保留失败数与明细；前台来源的操作故障向 main 去重报告，批次不再重复报告同一故障。失败依赖在投递及 worker 初始上下文两个入口均被阻止。

final_only 的附件等待仅用于普通成果／进展。提问和失败等阻塞反馈携带附件时仍交 main，正常成果附件继续等待任务结束。

139 项 Agent 回归、TypeScript 检查通过。新增 6 项测试覆盖入口拒绝、单项错误隔离、部分失败、重启恢复、损坏操作、同目标后续动作、执行回执提交后的收尾故障、失败／待准入依赖禁止注入，以及带附件的提问和故障放行、普通附件延后。既有崩溃窗口测试调整为核对异常被隔离、原回执仍可恢复，保留不重复应用更新的断言。

原版 Pi／A2A／Subagents 与实际 pcon 适配命令的合成集成通过：final_only 分支的普通附件保持 waiting_final_result，携带附件的问题先交 main 发给用户；普通用户答复经 Router 绑定后恢复原版本和会话，第二次提问及最终完成通过。运行中 steer、四角色循环保护和中断后下一轮也通过。全部使用临时实例和合成模型／渠道，未部署、未修改第三方或增加旧数据升级。

## 普通答复关联与投递前完成竞态（2026-10-31 14:31:49，Asia/Shanghai）

Router 的逐目标投递支持 `reply_to_message_id`。broker 校验当前待答问题、branch、版本和来源后随计划保存；普通用户回合即使没有来源问题 ID，也能恢复原 branch。无关补充、错问题／来源／版本、同目标任务动作冲突均不能误唤醒；人工暂停、中断保留，过期问题关联失效。

目标在计划受理后、原生接收前完成时，`requires_task_action` 保留阻塞并向 main 生成一次控制故障。明确续办通过新的请求、任务动作及依赖投递完成；回归确认旧版本投递失效、原计划不变、新投递绑定实际版本并只接收一次，重试和故障自身均不重复生成故障通知。

相关 61 项回归及 TypeScript 检查通过，其中新增 3 项覆盖上述链路与拒绝边界。原版 Pi／A2A／Subagents 与实际 pcon 适配命令的隔离集成通过：branch 问题先经 main 发给用户，新的普通用户答复经 main、Router 绑定问题后，同版本同会话恢复；消息来源关联为空、投递绑定正确，原生会话只保存一次答复。第二次提问仍验证既有内部关联回复；运行中 steer、四角色循环保护和中断后下一轮也通过。

模型与渠道均为合成服务，使用临时实例；未部署或修改第三方。本次未新增旧数据升级／回填，源码修改留在工作区。实现与使用边界见 [部署说明](DEPLOYMENT.md)。

## broker 团队消息与原生接收（2026-10-31 00:57:38，Asia/Shanghai）

活动链路切换为 team_messages、team_route_plans 和 team_deliveries；来源表与计数表一次性更名，旧通知／branch 回复转为禁止写入的快照。稳定来源键与内容摘要防止重复受理或覆盖，branch 序号和消息同事务保存；main 决定与内部消息同事务提交，外部 outbox 保留唯一发送执行者。已受理计划与逐目标投递重试独立，故障反馈绑定 main 并去重，不递归。

Router 每次使用独立原生历史和固定四块输入，目录包含全部活跃任务及默认 24 个最近非活跃任务，约束摘要有界，详情按需查询。实际请求验证无上一轮输入；尝试写记忆时被 router_read_only 拒绝。消息动作通过稳定准入回执执行，依赖投递在操作提交时绑定真实任务版本后才启动 worker；ExecutionContext 使用受信内部关联，不伪造 routes 回执。

Pi 接收使用冻结信封、执行代次、在途去重和单会话归属；确认前核对 JSONL 结构、有效分支、原生用户条目及完整内容。接收后 ACK 丢失只补确认。人工暂停、中断和等待答复分开；无关补充不持有注入锁，关联答复能按原名额恢复同一版本和会话。迁移保留旧 ID、原始正文、旧原生标识及已有决定；sent/submitted 不充当接收证据。旧 main 可通过可信原生轮次和精确保存资料补确认，证据不足仍保留待处理。

130 项 Agent 回归、45 项启动器与 23 项 Codex 既有回归、TypeScript 及源码策略／路径检查通过。专项覆盖双进程来源去重、冲突与计数回滚、两目标独立确认、原生落盘后补 ACK、steer-await 并发窗口、暂停与关联校验、阻塞项让路、实际准入版本、三次过期重判、无效 JSON、5 次失败后继续重试及故障不递归；迁移覆盖事务回滚、重复启动、旧排队 main 复用、旧 submitted 回复待核对，以及 WAL 备份和会话字节复制。

原版 Pi／A2A／Subagents 合成集成通过两次提问及 main 回复再次经 Router 选路，同版本同会话恢复、运行中 steer 和四角色原版循环保护。原版 pcon Go 合成飞书事件和实际适配命令、唯一 main 跨 IM／Web 与 broker 重启续接通过；原版二进制 WebSocket 回复和团队消息附件交付通过。Web 验证发现来源别名需解析到该来源已绑定的实际会话，已修复并重跑通过。

以上均为临时实例、合成模型与渠道。未连接真实账号、部署或迁移运行实例，未修改第三方包，未测量真实缓存命中率。原生 Codex 的团队收件契约仍不支持；保留明确故障／待核对状态，不声称与 Pi 有相同保证。源码目录无 Git 元数据，未提交或推送。

## branch 通知短 ID 与同版本重复提问（2026-10-30 22:54:40，北京时间）

新通知使用任务 UUID 末 12 位加六位独立序号，范围 000001～999999。broker 持久计数，分配与通知创建同事务提交；以任务、版本、事件类型和报告记录 ID 去重，恢复后再次提问不再复用固定 question 通知。新 branch ID 原样传给 main，已有通知 ID、受理状态及下游去重键保留。

11 项通知／branch 专项与 TypeScript 检查通过，覆盖相同文字的二次提问、扫描与重试复用、独立计数、改版及重启续号、双进程并发、插入失败回滚、999999 耗尽和已有通知保留。原版 Pi／A2A／Subagents 隔离集成通过：同一任务版本及会话收到第一条 main 答复后再次提问，两个通知均进入 main，第二次答复到达原 branch 后任务完成。全部使用临时目录及合成模型／渠道；未修改第三方包、部署或重启实际实例。本次没有修改另行审阅中的 branch 投递失败反馈。

## main 提示与交付管理（2026-10-30 22:13:22，北京时间）

唯一 main 使用源码 prompts 命名段统一装配，实例环境/SOUL/USER 每轮快照，固定内容不再来自运行规则副本、VISION 或 voice。保留原版 Pi 基础、docs、安装路径与资源发现。公开 skills 选项取代整段提示清理；Router 选中 Skill 时启用原生 read，使目录与正文可按原版机制使用。共享记忆提示迁到唯一文件，Codex 规则读取与契约指纹同步。mem 撤出来源编号消息，仍在原生持久边界保留来源指纹、角色和真实条目引用，知识、修订与检查点保留。

普通轮与审阅轮共用严格最终 JSON；校验前不转发正文，错误与明确静默分开，失败回合不重跑。决定及内部投递项在同一事务保存，用户/branch 分别记录进度，已保存决定不因后续异常覆盖。内部事件模式来自程序绑定，正文标记不能授予审阅权限。来源 Pi branch 的运行中答复走公开 steer，等待问题的 branch 沿同一任务、版本和会话按名额继续，只追加答复。取消、改版、会话失效和不支持的 Codex 目标各有状态，提交后未知执行不自动重放。

ExecutionContext 持久关联来源、原生会话/轮次、真实受理回执、任务与报告；模型不提供控制字段，不获得通用 ctx 工具。Pi before_agent_start 时本轮用户条目尚未落库，实际条目在首次 context 边界绑定。实例加载失败同时阻止工具和 broker 最终决定；空 SOUL/USER 合法，恢复文件后下一轮工作。

109 项 Agent、45 项启动器、23 项 Codex 回归及严格 TypeScript 通过；最终变更另通过 33 项 main/JSON/branch/context 专项。最终请求捕获确认命名段唯一、普通/审阅固定内容及工具排列稳定、轮内快照不变/轮间刷新、原生工具配对及 docs 保留、来源说明撤出。原版 pcon Go 实际命令与合成飞书事件、原版二进制 Web/附件、broker/Pi 重启续接通过；数据库关联逐条指向本轮原生用户消息。原版 A2A/Subagents 集成通过，包括暂停 branch 同会话恢复、运行中 steer 仅内部回复、四角色 Skill/MCP 与循环保护、后续 main 输入。源码策略、路径及包分发检查通过，六份提示全部纳入包。均为临时合成服务与数据，未部署、重启或修改实际实例；未测量真实缓存命中率。

## config 归拢与 Skill 路径（2026-10-30）

用户维护的运行配置归到 config/.env、config/agents.json、config/mcp.json；默认 Skill 目录为 config/skills。skills 直接填写一个 Skill 目录或 SKILL.md，相对路径按启动运行根解析，也支持绝对路径及显式外部引用，不再按名称映射或限制在默认目录。Pi 四角色沿用原有加载和隔离方式，Codex 能力控制继续暂缓；生成模块配置和私有状态仍归 .bernard，身份与记忆仍归 Bernard。

初始化和普通启动一次迁移旧 .env 与 Bernard 下的 agents/mcp/skills，保留原值并将旧 Skill 名称转为 config/skills 路径；新旧位置冲突时在移动前拒绝覆盖，活动实例阻止迁移。check 保持只读，旧目录需先初始化迁移。IM 向导的读取、临时写入和编辑冲突检查同步到 config/.env，安装清理保留 config 数据；源码忽略规则与本地静态检查同步。

99 项 Agent、44 项启动器、23 项既有 Codex 回归、严格 TypeScript、静态源码/路径检查通过。路径测试覆盖运行根解析、绝对目录/文件、外部符号链接、重复真实路径和缺失引用；迁移测试覆盖原值保留、幂等、冲突无局部改写、活动锁及只读检查。原版 pcon Web 启动集成精确确认旧 .env 移走且新文件字节一致，完成回复及后台附件交付；原版 A2A/broker/Subagents 集成验证实际 branch 目录下的角色 Skill/MCP、MCP 调用、main 审阅及后续输入。所有网络与凭据均为临时合成数据，未操作真实实例、账号、部署或提交。

## Pi 角色 Skill/MCP 配置（2026-10-29）

实例 `Bernard/agents.json` 固定 main/router/branch/a2a 四节，每节只引用 skills/mcp；Skill 与 MCP 定义分别在实例 skills 目录和 mcp.json，不提供 tools 字段、不细分 branch 执行器。初始化及启动只补空模板，保留已编辑配置；启动/只读检查验证引用及基础结构。MCP 所引用的环境变量可来自实例 .env，固定运行路径不被覆盖。

Pi 使用公开 MCP loadConfig、Skill 资源发现和提示钩子，避免全局/项目清单进入角色模型目录；SDK 显式工具范围加入所选 MCP 命名空间，保留原版暴露语义。Pi branch 改为显式核心扩展，保留代理、图片/请求保护、Toolkit WebSocket、规则与原版循环保护。Codex 控制按要求暂缓，无此项适配变更；旧独立 Termux 包装入口不包含在本次验收范围。

新增四项测试覆盖空/局部配置、非法字段/引用/目录逃逸/命名空间冲突，以及四个真实 Pi SDK 会话各自 Skill/MCP 隔离、stdio/HTTP 调用、HTTP 环境凭据和默认 codemode；未选中的全局 Skill 不进入模型技能目录，未选中的全局/项目 MCP 不启动。原版 A2A/broker/Subagents 集成在每次模型请求检查角色目录，实际调用 branch MCP，确认 .env 凭据未进入请求；原有循环中止、名额释放、main 审阅和后续输入仍通过。启动器新增模板保留、只读校验和环境引用测试。98 项 Agent、41 项启动器、23 项既有 Codex 回归、严格 TypeScript 与静态源码/路径检查通过；所有网络及凭据均为本地合成测试数据。未修改实际实例、部署、重启或提交。

## 领域定制与预置批准清理（2026-10-29）

移除默认雪球简报、特定平台采集存档、Codex 冻结输入/覆盖报告验收及其 broker 提交参数，以及预置投资 MCP 自动批准清单与同步读取逻辑。Pi/Codex 来源不再按投资工具名称特判；所有新来源仍由 MemoryStore 统一只存指纹和原生引用，通用凭据过滤和成功状态检查保留。更新 Codex backend-contract 精确指纹，保留契约漂移拒绝。原生执行器、取消、字节限制、只读接口及 main 交付链路继续保留。

94 项 Agent、23 项 Codex、严格 TypeScript 及静态源码/路径检查通过；原版 Pi/broker/A2A/Subagents 隔离集成也通过。隔离同步回归验证旧拥有块里的批准被替换、残留清单文件不再隐式授权、块外配置保留且二次同步无变化；所有配置均为临时合成数据。角色能力统一配置仍是设计讨论，未声称已实现；未修改真实实例、个人 Codex 配置或账户，未部署、重启或提交。

## branch 日期与短 UUID 目录（2026-10-29）

新任务默认目录改为运行根/branch/yyyyMMdd/短UUID，broker、独立 CLI 与 Codex 共用 TaskStore 分配。日期使用实际准入时的实例本地时间，按用户纠正直接截取完整任务 UUID 的最后一组（末 12 位），保留 UUID v4 的 48 位随机量。不另生成随机 ID，不做目录或账本重名查询、不新增专用 cwd 索引，接受极低概率重名。账本仍存完整 ID；显式项目及旧任务续办不迁移。执行器仍在真正启动时创建目录，附件校验根保持实例 cwd，避免把实例内共享成果误限制到 branch 子目录。源码根 branch 加入运行数据忽略，本地源码/路径检查同样跳过该运行目录。

目录测试覆盖本地日期、12位 UUID 末组、相同前缀 UUID 的目录区分、一次生成完整 ID 并复用、跨日新建、旧目录/会话保留、显式共享项目。验收包括 Agent 全套、23项 Codex、严格 TypeScript；原版 Pi/broker/A2A/Subagents 隔离集成验证新默认目录及统一记忆路径、Codex 提交分配和实例根内附件。修正合成模型的循环探针，使其只作用于指定用户回合，避免同时到达的后台审阅被误计数。没有移动实际数据、部署、重启或提交。

## Codex 与 branch 目录统一（2026-10-29）

移除 Codex 存在即追加的固定手机目录 `--add-dir`，命令 `-C` 和进程 cwd 继续由统一任务账本决定。独立 executor_submit 的 cwd 改为可选，并移除固定试跑根限制；未指定使用运行根/任务 ID，显式项目沿用 TaskStore 解析，旧回执身份及来源/确认约束保留。已有目录/会话不移动，记忆与状态路径不变；雪球报告及 MCP 审批配置未改动。

23 项 Codex 回归通过，覆盖默认和显式项目目录、命令参数不附额外目录、原生线程及取消。原版 Pi/broker/A2A 隔离集成验证独立提交的默认目录、显式非试跑根项目、重复回执及未绑定来源拒绝；其中 broker 使用原有 Pi 执行策略验证分配，Codex 命令使用合成原生进程验证，没有接实际账号。严格 TypeScript 通过，未部署、重启、修改实际数据或提交。

## 轻量级 fleet 两项 P2（2026-10-29）

准入改为批次元信息和单操作明细，整批校验后原子持久化；子键保持 receipt:admit:seq，任务变更和回执仍由 TaskStore 原子保存，最后的操作进度与父回执同事务完成。现行旧准入表一次性事务转换并保留原文，按实际旧数组顺序、子回执和 cursor 前结果恢复，保留来源、任务/会话/目录/成果引用；不消费旧表、不恢复 Core/J/C。调度仅查 pending、queued 和占用 ID；完成回执不重复写，Router 无变化不写。占用合并数据库与未释放执行，waiting_new_branches 修正为仅新建，新增所有操作的等待统计。

通过 SQL 故障注入和重开存储验证转换回滚与幂等、计划已保存、操作已生效但状态未推进、末项完成回执前中断、未开始/部分/全部/空批次，以及子回执领先 cursor、来源映射缺失和旧短 ID。容量耗尽时不提前建新任务，相关任务操作不越序，不相关取消可继续；现有项目并发及执行器真实结束后释放名额保持。用 2000 条完成记录和 SQL 行数/执行观测验证 50 次空闲调度不加载完成明细、不重写回执，查询计划确认使用 pending 索引；50 次不变 Router 刷新不写入，状态变化只写一次，不是单纯耗时比较。

固定安装未修改的 pi-death-loop-guard 0.1.2。真实 Pi 1.4.0 会话验证成功/失败都按 3/5/3：实际执行四次，第五次起阻断，累计三次阻断后中止，第三次提醒一次；新请求清零、变参或变结果打断重复、会话隔离通过。原版钩子并行批回放验证同批三结果只推进一次计数。使用公开 resource loader 解决 Node 不能直接导入 node_modules TS 的问题，不打核心或插件补丁；旧两批硬停移除，错误规范化/脱敏及其他保护保留。

实际创建唯一 main、Router、原版 Subagents branch 和原版 A2A 协议会话，四角色均完成七次模型调用、仅四次实际工具执行、单次告警且无重复加载。中止 branch 记失败、result 为空，保存原生会话，另一个 branch 正常完成且名额释放；main 下一条输入可正常回复，A2A 返回 TASK_STATE_FAILED，不经 main；警告与中止前文字未直接外发。全部为隔离实例、合成模型、无业务副作用工具。

实际通过 Agent 92项、main 27项、启动器38项、Codex22项、既有guard5项及代理3项，严格 TypeScript、源码政策/路径检查通过；原版 pcon 的命令启动、飞书合成 hook、实际 Web 收发、后台及附件交付继续通过。npm 锁离线安装预演成功。换参/交替循环、图片内容差异及不经过完整工具事件链的失败仍属原版边界；未新增执行预算或投递严格一次语义。实际运行数据未迁移，未部署、重启实例或提交代码。

## 轻量级 fleet 三项 P1（2026-10-29）

通知提交与 main 事件共用 128000 UTF-16 单元及附件校验；超长最终结果保留全文文件并附有界原文及路径。持久通知逐条处理，坏记录保留原因进入待处理状态，暂时错误最多失败五次并退避；合法来源故障产生有界去重摘要，不复制坏载荷，不递归，修复后尚未发送的旧故障摘要失效。broker 增加持内部 main 凭证的通知/投递状态与显式重试入口，不绕过 main。

main 空闲优先处理用户，连续三轮或后台等待 30 秒让出一次审阅；同任务/版本/来源的待审普通进度原文分批聚合并保留事件 ID，已经审阅的批次不追加。main 在同一次数据库更新中保存批准内容、固定渠道和顺序号；独立投递循环最多并发三个渠道，同来源保序、分项记进度。发送重试不重新调用模型，取消/改版会过滤尚未发送的旧内容。任务未指定 cwd 时使用已有 TaskStore 的 ID 目录；Pi、Codex 都创建并使用它，显式共享项目仍并发，旧目录/会话不迁移。

实际通过 Agent 全套、main 专项、严格 TypeScript、Codex 全套及新增独立目录执行回归。覆盖坏通知后正常记录继续、全文文件读取、有限退避与显式重试、用户优先且后台不饿死、原文分批与来源隔离、慢渠道不阻塞 main/其他渠道、三渠道并发上限、部分附件发送中重启及后续消息保序、取消后剩余附件失效、故障摘要跨队列不递归及恢复后失效。既有取消、更新、名额释放、权限与通用 conversation 行为继续通过。

使用未修改的原版 pcon 验证实际命令启动、飞书合成 hook、Web 输入/回复、后台审阅及附件投递；使用原版 A2A、Pi、Subagents 验证协议回传、独立 cwd、实例知识路径不漂移，以及真实报告工具拒绝超长内容后仍能提问并由 main 审阅。模型、账号与渠道均为本机合成环境。网络 ACK 丢失仍可能重复发送；独立目录不是文件系统沙箱，未声称真实模型首答时限或长期负载达标。未修改上游、既有运行数据，未部署、重启或提交。P2 空闲回执/预算不在本次范围。

## 删除旧 Python Core（2026-10-29）

按用户授权删除 `core/runtime/`、Core 启动/平台入口、旧通知适配器和 npm workspace；统一启动只保留 broker 与原版 pcon。表达与交付规则移入 `core/agent/docs/`，由现有扩展注入。A2A 直接把原生 `session_id`/`turn_id` 记入 broker 现有来源字段，不创建 C/J 或新来源账本；现行来源校验、授权控制、Router、branch 及独立 CLI 保留。内部角色变量统一使用 `BERNARD_ROLE`。已有 `.bernard/core/` 不读取、不迁移、不自动删除。

本机隔离验证通过：原版 A2A 0.8.0 认证、调用 tada_tasks，经 Router 与原版 Subagents 执行并按 A2A 协议回传；该请求未调用唯一 main。另一路本人任务的 branch 提问经唯一 main 审阅，投递原渠道。原版 pcon 的适配命令、飞书合成 hook、实际 Web 输入/回复、后台及附件交付均通过，未生成 Core 目录。使用本机合成模型与渠道，没有访问真实账号或部署实例。

Agent 回归、17 项 main 专项、37 项启动器、22 项 Codex、严格 TypeScript 检查通过；npm 锁的离线安装预演与源码政策/路径检查通过。启动器额外验证已有 Core 数据保留、旧包注册移除。未部署、重启实例或提交代码。

## 移除固定常驻知识特例（2026-10-29）

按用户要求移除bernard-main固定知识逻辑：Pi和Codex均不按特殊ID读取并注入知识，工具提示与模板不再要求维护固定能力总表；去掉该ID专属5000字符及凭据正则校验，停止MAIN.md生成和更新，删除pinned专用查询方法。已有同名知识按普通知识保留，仍可按需检索、读取、更新和恢复；已有MAIN.md不删除或改写。通用知识字段校验、记忆使用规则和会话检查点保持。

Codex上下文指纹只跟随规则与接入说明变化，不跟随某条知识版本；规则更新仍会刷新说明。Pi每轮只追加稳定的记忆使用提示，不读取固定知识正文。后端契约哈希同步，无新增依赖、服务、配置或数据库迁移。

实际验证：Agent 69项、Codex 22项、TypeScript和公共源码政策检查通过。原版Pi配合本机合成模型验证旧ID的知识及其更新不会自动出现在提示中，工具集合和提示前缀保持；Codex启动不注入该知识，显式read仍返回更新内容，规则修改仍触发刷新。写入超过5000字符及合成凭据样式不再被该ID特殊拒绝；存储重开与恢复不改写已有MAIN.md。未修改运行数据、未部署或提交代码。

## 去掉长期知识的来源与版本写入门槛（2026-10-29）

按用户明确要求，remember不再要求source_ids，也不检查来源数量、存在性、有效性或消息角色；source_ids只作为可选备注。移除expected_revision参数及版本匹配拒绝，事务内按当前修订自动递增；同一id后提交的完整内容覆盖当前内容。restore只需目标历史编号，不要求当前版本。旧来源记录和全部修订历史保留，未提供来源时更新保留原备注、显式空数组可清空当前备注；来源备注在Markdown中用JSON数组编码，换行不会破坏Metadata。来源是否可信及支持结论仍由AI审校。

Pi工具、Codex工具及提示词、现行Bernard-mem模板入口同步移除旧要求。Codex显式写入不再使用基于完整内容的长期回执，避免把早前相同内容的写入结果误当作本次保存。后端指纹同步更新；只读接入、字段长度、目录边界、任务账本和检查点自己的状态校验不变。本项更新前述来源及CAS校验的历史说明，未修改外部Truman规则或既有运行数据。

实际验证：Agent 69项、Codex 22项及TypeScript检查通过，公共源码政策检查通过。覆盖无来源保存、缺失及失败/assistant/context来源备注、超过30条备注、从旧快照直接更新、无预期版本恢复、已有历史保留和Codex相同内容再次写入；原版Pi配合本机合成模型实际调用未提供来源或版本的remember成功。未部署或提交代码。

## 唯一 main 薄壳并入 broker（2026-10-28）

默认由 broker 服务中的 main 入口模块托管独立的原版 Pi RPC 子进程。Web/飞书各自的 Connect 代理接入同一真实 main，会话轮次串行，输入来源逐轮校验，普通回复回到原代理；Router、branch 调度和 A2A 接法未改。后台通知在 broker 内持久受理、审阅和逐项交付，不再启动 transport.py。Connect fork 暂时保留为渠道宿主，原有直发阻断仍在，仅允许持内部凭证且路由明确的 broker 审阅后交付。凭证不进入 main 或 branch 子进程。该历史阶段未迁入 Web 全量聚合、原文历史工具及旧集中聊天页；当前 broker `ledger-v1` 状态以上方 2026-11-28 节为准。

隔离验证使用本机合成模型、真实原版 Pi/Core/broker 和模拟渠道：两入口得到同一 main ID，飞书输入后 Web 能接续上下文，后台审阅结果投递原飞书路由且不泄入 Web，broker 重启后恢复原生会话。单独回归覆盖 Web 别名、排队/取消隔离、工具及思考隐藏、附件快照与越界拒绝、已批准交付重试、未知用户执行不重放、旧 owner 会话精确接续、凭证隔离、丢失受理 ACK 后终止旧 Pi 进程，以及输入断线后取消交互并保留普通回复交付。

已执行 Agent 完整回归、main 专项验收、启动器测试、TypeScript 检查及 Connect core 完整回归。Connect 的5项路径/页脚断言最初受 macOS `/var` 与 `/private/var` 临时路径别名影响；改用规范临时目录后完整 core 回归通过，没有改动这些断言或对应运行逻辑。Core Python 回归34通过、11按条件跳过。未接真实模型或飞书账号、未做设备验收、未修改部署、未提交代码；原始快照清单保留历史用途。

## AI工具错误反馈与架构检查（2026-10-28）

审计确认任务客户端收到 null 时会先设置完成标记再访问响应字段，异常路径因此无法结束 Promise；现先校验响应对象，协议错误、超时、断线及服务拒绝分别返回明确错误。任务提交失败携带发送前生成的原回执与 read 恢复示例，避免将结果不确定误判成未受理。记忆写入校验补充具体字段、实际长度、限制、来源ID和冲突版本；聊天历史错误保留HTTP状态与连接/协议类别；检查点后台失败进入可查询状态，非main prepare 明确拒绝。MCP启动器保留安全错误码和失败阶段，不输出配置或凭据。

架构影响限于工具适配层、客户端异常收口和摘要的进程内观察状态。broker/Core仍拥有任务账本、状态机及队列；Bernard-mem仍拥有知识与摘要；main/Connect仍决定并投递用户消息。没有新增服务、表、配置、重试调度或第三方补丁。通过公开 tool_result 钩子识别固定版本插件的已知失败格式，补齐 isError，现有两批失败保护可正常触发。读取业务失败记录仍是正常查询；不把A2A部分成功编排或任意正文中的错误字样转换为调用失败。Codex后端指纹随改动同步，继续拒绝契约漂移。

实际验证：Agent 59项、Codex 22项全部通过；Core Python 45项中34项通过、11项按现有条件跳过，未将跳过项计为通过。TypeScript检查及公共源码政策检查通过。新增测试覆盖异常响应不会悬挂、Pi/Codex丢失提交响应后读取原回执且仅提交一次、记忆错误定位、摘要异步鉴权失败及脱敏、聊天HTTP/协议错误、MCP启动原因保留；原生Pi加本机合成模型验证模型实际收到错误及连续两批保护。未连接真实模型、外部MCP或部署实例，未部署、重启或提交代码；原始快照清单保持历史用途。

## 中文输入法回车误发送修复（2026-10-28）

用户反馈中文输入法选词回车上屏时同时发送消息。共享聊天此前只依赖 nativeEvent.isComposing，普通聊天与命令面板则直接把 Enter 当作发送/执行。现统一使用 useImeGuard 跟踪 composition 生命周期，并结合原生 isComposing、229 键码及组合结束后100ms保护，避免提交候选词的按键触发聊天或命令快捷键；共享聊天表单也拒绝组合输入期间提交。正常 Enter 发送及共享聊天 Shift+Enter 换行保持。未修改用户实例配置；按此前明确要求未运行测试、构建或真实输入法验收，重新构建并启动后生效。

## 隐藏思考与工具调用进度（2026-10-28）

用户截图反馈思考段落仍被展示；此前只隐藏工具结果，未处理思考事件。本次在共享 main/main-only 的 EventThinking、EventToolUse 分支投递前跳过，并禁止初始及队列续轮的 staging 自动时间线，以及初始自动开始提示。后续只读梳理发现：队列续轮的 instantReply 分支仍漏加 main-only 限制；当前启动器未启用该选项，但开启时仍会自动显示“处理中”，尚待补齐，不能声称已全部覆盖。保留工具计数与原生会话记录，main 正常文本和实际授权交互继续处理。既有历史不删除，未修改用户实例配置；遵照用户要求未运行测试或构建。下方此前保留思考和工具进度的记录已由本节取代。

## 隐藏内部工具回执（2026-10-27）

用户看到 Web 自动展示 tada_tasks 原始受理 JSON 后，要求隐藏这类内部回执。共享 main/main-only 的 EventToolResult 在界面投递前跳过，覆盖普通、富卡片与 staging 分支，以及压缩/relay的回复文本兜底；保留模型正常回复和原生工具记录，不删除已显示的历史消息。思考及工具调用进度仍按原设置处理。未改用户实例配置；按用户“改完不用验”的要求，本项未运行测试或构建。下方早期保留工具结果展示的记录已由本节取代。

## 四角色模型与 API 协议配置（2026-10-27）

按用户要求将 main、tada_tasks 智能归属判断、branch、A2A 拆成独立 provider，各自配置 base URL、模型、API Key 和 API 协议；角色字段留空继承公共默认值。A2A 按追加要求使用独立配置及 profile，不再绑定 branch。broker 的宿主上下文使用 branch 模型，路由会话显式选择 ROUTER，避免此前两者随同 main 默认模型；Router 同步使用自己的推理级别与输出上限。A2A 配置准备不自动开启网络服务，Termux 宿主可消费生成的独立 profile。

实际验证发现 Pi 1.4 的 models.json 环境密钥引用必须带 `$`，此前普通变量名会作为字面密钥传输；已修正四组配置，密钥正文不写模型文件。混合协议验收中四个独立本机模拟端点分别收到 main-only、router-only、branch-only、a2a-only 模型请求，ROUTER/A2A 使用 Chat Completions，main/branch 使用 Responses；两个 Chat Completions 端点同时校验各自测试密钥。main 实际派单、branch 用 bash 生成文件，原版 A2A 0.8.0 通过独立 host 和模型处理入站 SendMessage 并回包。测试均为合成输入，未调用真实服务或修改设备部署。

Agent 49、Codex 20、启动器13项及 TypeScript 检查通过。启动器覆盖角色覆盖/默认继承、独立 A2A profile、无明文密钥、无公共地址时全角色配置、非法地址/协议与窗口约束。Codex 参数验证覆盖 branch 模型、provider 与认证变量；原生 Codex 仅允许 Responses，Pi 分支支持两种协议。未改 Pi、Subagents 或 A2A 原版依赖。

## main 消息出口与只读聊天工具（2026-10-27）

后台文字、图片和文件进入 main event，由 main 决定回复和 attachment_ids，再按事件固定渠道交付。附件保存实例内快照、校验哈希并逐项保存投递进度。共享 main 阻止直发 API 和未绑定路由，已绑定 IM 必须提供实际交付观察接口。Pi 自有扩展阻止直接消息发送工具；Codex 保留执行能力，通过每次调用的工具白名单排除发送工具，不再以禁用执行器替代工具约束。未修改 Pi 或原生 Codex。通用 Shell 仍使用宿主权限，不承诺任意脚本的网络隔离。

该历史实现仅 main 安装 legacy `bernard_chat_history`，以 GET 和内存凭证查询 Connect 用户可见日志，使用 search/read/context；不向 Bernard-mem 复制聊天，broker/branch 不获得旧凭证。它已由当前 broker `ledger-v1` 的独立 search/next/close 路径取代为默认说明，不能把旧 reader 的验收当作当前 broker capability 证据。

实际验证：Agent 49、Core Python 45、Codex 20、启动器11项通过；TypeScript 检查通过。Codex 测试检查真实子进程启动参数：保留飞书查询、排除发送工具、仍能执行和取消任务，私有配置不变。Pi 测试实际注册合成发送工具并确认调用在实现执行前被阻断。Connect 的 core、config、agent/pi、platform/feishu 四包通过，覆盖历史只读与权限范围、附件审批、越界拒绝、重试和直发阻断。

另在独立临时目录构建 Web/Connect，使用合成模型和未修改 Pi 验证：当时的 legacy main 实际调用 search/read/context；原版 Subagents 分支未获得历史凭证，实际执行 bash 生成文件；文件经 main 选择后由 Web 下载且字节一致；后台完成结果经 main 回复。首次验收发现 Core 前台工具白名单遗漏历史工具，补齐后重跑通过。测试实例与模拟模型已停止。真实飞书投递、真实模型、设备部署未改动；图片测试限于附件审批与 MIME/快照处理，不冒充真实飞书图片发送验收。

Connect 全包 `go test -tags no_web ./...` 实际运行，除 daemon 包外均通过。daemon 的既有 TestLaunchdStatusUsesUserDomainWhenGUIDomainUnavailable 失败：测试没有创建 plist，而 Status 会在 plist 不存在时直接返回未安装。本轮没有修改该包，保留失败记录，不把全包回归报告为通过。

## 记忆模块正式拼写更正（2026-10-27）

用户明确前次 men 为笔误，正式名称是 Bernard-mem。现行目录、CLI、Pi/Codex工具、配置字段、环境变量、提示词和文档已统一更正。不提供旧名称的兼容入口、别名、配置回退或自动迁移；启动器仅使用当前规则目录，旧文件不删除也不加载。记忆数据根仍是 Bernard/，原文不归档不检索的职责不变。下方 Bernard-men 记录为改名前历史。

实际验证：Agent 46、Core Python 45、Codex 19、启动器11项通过，共121项；TypeScript、路径和源码清单检查通过。负向测试确认旧配置字段拒绝、旧规则目录不加载不迁移。未修改设备或服务器部署。

## Bernard-men 更名与职责收敛（2026-10-27）

项目记忆模块由 Truman 改名 Bernard-men，代码位于 core/agent/src/bernard-men；CLI、启动器、配置变量、规则加载器、工具选择和 Codex 适配同步更新。工具为 bernard_men_memory、bernard_men_context，不再注册原文检索工具；历史文档中的 Truman 名称只表示此前实现或外部工坊。

此前 sources 表会复制用户、助手和工具正文。当前新增来源只记录指纹、角色、有效性、原生会话与条目引用，兼容表的 text 列写空；知识正文、版本校验及真实来源检查继续保留。停止归档助手消息，移除 history/readSource 方法及 Pi/Codex 的对应工具。旧库中的来源正文保留，不执行删除或迁移到另一个原文库。原始聊天与工具记录由原生 Pi/Codex 会话层管理；本轮没有另建聊天检索模块。

实际验证：Agent 46 项、Core Python 45 项、Codex 18 项、启动器 11 项全部通过，共120项；TypeScript 与静态路径检查通过。两项原先因入口路径缺失跳过的测试已显式指向本仓库运行，覆盖四工具前台和跨入口来源冻结；测试输入同步当前 submit 契约。另在隔离运行目录以本机模拟模型验证 Web/main 新记忆工具、知识和笔记写入、原版 Subagents 实际工具执行、后台结果经 main 回传。SQL 确认新来源无正文，来源引用含实际会话与条目定位；原生 main/branch 会话仍包含合成原文。旧数据保留及旧规则目录迁移单独测试通过。真实模型及设备部署未改动，外部 Truman 工坊未更名或修改。

## 实例模板文案精简（2026-10-27）

按用户要求移除身份、环境模板中的填写指南、维护说明和权限解释，只保留实际字段、默认风格与必要检测标记；自动环境内容同样去掉讲解句。启动器 10 项测试通过。已有用户文档仍不自动覆盖，新生成的文档使用精简模板。

## 实例文档生成与角色注入（2026-10-27）

按用户确认的边界，--init 生成 .env、Bernard/IDENTITY.md 和 Bernard/ENVIRONMENT.md，不生成用户维护的 TEAM.md。身份文件合并 main 人设、表达和用户偏好，保留已有内容；环境文件仅描述设备、进程系统和执行方式，脚本刷新自动检测区并保留人工补充，无法检测的宿主标为未知。运行根、知识和笔记目录由代码确定，文档不配置它们。

自有 Pi 扩展通过公开 before_agent_start 钩子加载配置，main 加载身份与环境，router/worker 加载内部职责及环境。每轮重新读取，重复挂载不重复追加；失败时阻止工具执行。未修改 Pi 或第三方插件。默认 Pi 文档段带有安装路径，本实例扩展在提示词中移除此段，不主动注入源码根；进程访问边界仍以原宿主权限为准。

实际验证：启动器 10 项通过；Agent 43 项通过、2 项环境跳过，包含新增的原生 Pi 角色注入、身份下一轮刷新、幂等替换、越界链接拒绝和加载失败恢复；TypeScript 检查通过。在独立临时目录通过实际 Web/main、broker、原版 Subagents 运行链路：main 身份修改后下一轮使用新内容，router 与 branch 未继承 main 人设，分支实际执行 bash 并生成成果，后台结果经 main 审阅后返回 Web。合成模型检查收到的所有请求均无 Bernard 源码根路径；该结论限于本次场景，不是文件系统隐藏或权限隔离承诺。未访问真实模型或修改服务器/设备部署。

## 新运行目录初始化（2026-10-27）

新增 `start.sh --init`，只在调用目录以 0600 权限创建待填写的 `.env`；已有配置不覆盖，不检查 Pi 依赖、不创建运行状态或启动服务。该选项与检查、准备、构建互斥。启动器 8 项测试通过，其中实际脚本测试覆盖模板生成、文件权限、重复执行保留用户修改和不产生额外文件；另验证初始化跳过依赖检查。

## 运行记忆目录改名（2026-10-27）

按用户要求将统一启动器的运行记忆根改为 `Bernard/`，知识和笔记分别保存为 `Bernard/knowledge/`、`Bernard/notebook/`。旧运行目录只有 `truman/` 时直接改名保留数据，两目录并存时拒绝覆盖。启动器 6 项测试通过，覆盖新路径与旧数据迁移；同步忽略规则、项目约定和启动文档。下文此前端到端测试使用的 `truman/` 是改名前路径。

## 目录、依赖与统一启动验收（2026-10-27）

本节为当前版本；下列各节是此前阶段记录，不代表当前仍存在其旧路径或未执行状态。已将自有源码迁入 core、platform/termux、connect，并将现行模块中的 Phoenix 名称改为 Bernard。docs/provenance 保留历史来源名称。Connect 保留自维护 fork；原版 Pi 1.4.0、A2A、Subagents、Toolkit 通过根 package-lock.json 安装，源码分发不包含这些依赖或 Pi 核心补丁。本地历史补丁位于忽略的 tools/legacy，不应用。

统一 start.sh 从调用目录读取 .env，生成 Pi/Core JSON 和 Connect TOML，隔离进程 HOME、profile、状态、缓存、临时目录和日志。在运行目录内构建 Web/Connect；Truman 新知识和笔记归该目录 truman。Termux 特有 broker 守护和 linker64 兼容移入 platform/termux；保留的单组件 Boot 模板需要显式源码路径，不与统一启动器叠加运行。

实际执行：

- 根锁文件安装成功；Agent TypeScript 检查通过，范围包含迁移后的 runtime。
- Agent 回归 40 通过、2 跳过；包括原版 Pi CLI 分支并发/等待、续办、取消、原生工具、会话重开和记忆。
- Core Python 回归 45 通过；Codex 适配 18 通过；Pi Guard/依赖定位 5 通过；启动器 5 通过。
- Connect Go 的 core、config、agent/pi、platform/feishu 四包通过；新增全新 main 身份创建及无 IM 的 Web-only 配置验证。
- 独立临时运行目录完成 Web 实际生产构建与 Go 二进制构建。使用本机模拟 Responses 模型及未修改 Pi：Web 用户输入返回 main 回复；truman_memory 实际写入 knowledge 和 notebook；重启后请求保留前轮原生会话上下文；broker 经原版 Subagents 实际执行 bash、保存成果并完成事项。重复启动拒绝且配置未被重写。
- 本地辅助检查工具 8 项通过；源码政策和相对路径检查通过，当前清单排除 node_modules、tools、IDE 文件与运行数据。

这些结果限于 macOS 本地隔离及合成输入；真实模型、飞书/A2A 收发及 Termux 设备部署仍须后续验收。未修改 Pi 源码、安装包或内部函数，也未执行历史图片核心补丁；独立图片缩放功能不在本轮完成声明内。服务器和设备部署未变更。

## Connect 固定上游差异与外置评估（2026-10-27）

取得公开上游源码归档，固定提交 0b4b34992be71c5bbe34a573198e7e32e78d35a1，与本地 Connect 比较：350 文件完全一致、32 同路径文件不同、28 仅本地、18 仅上游。文件清单与归档哈希见 docs/provenance/pi-connect-audit.json，具体功能及外置方案见 [组件分类](COMPONENTS.md)。这取代此前“未取到上游、尚无逐文件比对”的状态，但原始 fork 基线仍未知，不将当前差异当作完整历史提交归因。

静态核实原版 hooks、可配置 Pi cmd、本地发送 API：通知 hook 无拦截返回值，管理 send 向活跃会话注入文本时按普通用户消息处理；二者均不能直接替代当前带来源契约的内部通知审阅。未替换 Connect、运行服务或验收新架构。

## 组件职责与第三方来源梳理（2026-10-27）

新增 [组件分类与第三方改动](COMPONENTS.md)，细分 Termux 部署、飞书/Web、A2A/MCP、任务与记忆、Core 兼容、Codex，以及原版插件和本地修改的独立程度。本轮未删除、迁移或修改运行代码。

核对 43 个分类表中的明确源码路径及全文文档链接。Pi 1.4.0 的 npm 发布包与宿主图片覆盖文件逐行比对，确认除换行外只有编码候选排序改动；补丁说明补充了 CRLF 覆盖文件与 LF 补丁结果的不同哈希。Connect 只确认上游来源和本地集成点，上游 Git 下载失败且导入快照无原始基线，未冒充完成精确上游差异审计。

## Toolkit 改用原版依赖（2026-10-27）

按用户要求移除 Toolkit 修改版的 58 个源码文件及空 vendor 目录，固定依赖原版 pi-openai-toolkit 0.24.0。注册示例仅加载 WebSocket 扩展，broker 显式加载同一上游入口；缺包、错版本或缺入口会明确失败。图片投影和完整请求预检仍由独立 Pi Guard 提供。

不再携带 Toolkit 内部连接共享、历史比较兼容、实际传输帧检查与连接日志补丁，也不再从源码直接注册 session_shutdown 连接关闭钩子。上游已有增量请求功能保留，连接复用效果和恢复行为尚需运行验收。

实际验证：Toolkit 外部路径校验、图片去重与原始记录不变、旧图退出投影且新图保留、独立钩子及 UTF-8 字节预算、Subagents 定位等 5 项回归测试通过；8 项工具测试、静态仓库路径和只读部署路径规划通过。未在项目或全局安装插件、调用模型或启动服务。下列 Toolkit 保留记录是此前步骤，现已由本节取代。

## 第三方插件外置（2026-10-27）

逐文件比较 npm 对应发布包后，移除无功能修改的 A2A 0.8.0 与 Subagents 0.22.0 源码副本，共 214 文件；Toolkit 0.24.0 因本地修改完整保留。版本、安装、注册和来源完整性记录见 [插件配置](PLUGINS.md)。

注册示例改为固定 npm 版本，路径规划不再生成 Subagents 的 vendor 链接。Bernard 执行器从仓库项目级 Pi 安装目录或显式 BERNARD_SUBAGENTS_ROOT 读取，并验证包名、版本与执行入口；缺失时明确报错，不自动安装。

实际验证：依赖定位回归测试通过，覆盖缺包、错误包名、错误版本、缺失执行入口和正确安装目录；另用发布包实际元数据和执行入口检查默认路径及环境变量覆盖。8 项原有工具测试、静态路径检查及只读路径规划通过。Toolkit 全部 58 文件与本次修改前的哈希一致。未安装插件或启动模型/A2A服务，不将这些离线结果视为分支运行或部署验收。

## Bernard 本地范围裁剪（2026-10-27）

按用户明确授权移除首批九组非核心模块及 WechRss 专属开机入口，更新路径规划、部署说明、版本和当前文件清单。A2A、Codex、手机启动模板等第二批模块及核心内部业务残留保持不变。本次仅本地删除和离线校验；下文是导入快照自带的历史复审记录，不代表裁剪后重新执行了这些应用测试。

本次工具边界测试 8 项通过，静态仓库路径检查通过，Termux 路径规划成功且不再生成已删除模块的安装映射。保留的 apps、vendor、framework 与 patches 文件哈希均与删除前一致。本节仅记录当时的裁剪检查，不作为当前版本的验收结论；被剥离模块不属于现行源码。

## 导入快照的历史复审记录

状态：**已完成本地检查与纠正，尚不具备完整开源发行条件。** 本轮未连接服务器、未改手机、未上传或推送；服务器中的早前快照不会因本地修改自动更新。

## 已纠正

1. 移除私人仓库地址和默认更新来源、个人角色昵称、业务 Topic 分类、旧任务编号迁移以及部署者专属偏好；保留通用行为规则与第三方公开作者署名。
2. 移除私人安装路径、缺少私有收据/助手就无法使用的旧安装和诊断入口；废弃重复充电调度安装器，保留显式 cronie 调用方式。
3. 统一 apps/vendor/integration 的仓库相对路径；注册模板、subagents 根目录、WS 扩展和保护模块按相同布局解析。增加只输出计划的路径工具，不自动覆盖安装。
4. 补齐五份被遗漏的网页翻译源码和调度引用的 Android 环境辅助脚本。修正 ESM Vite 配置对 __dirname 的依赖。翻译文件来自已有本地 checkout，已参与类型检查和实际构建；没有声称与原设备逐字一致。
5. Codex 测试改用仓库内 Bernard 源码。公共源码变化后重新核对 backend-contract 的精确哈希；保留漂移拒绝，不绕过契约。相关适配测试通过。
6. 自更新默认在网络请求前停止；npm 辅助器只执行明确指定的本地二进制，不自动下载上游产品。GoReleaser 默认禁止发布。上游安装说明保留时明确标注其产品边界。
7. 新增内容敏感模式、路径边界、凭据文件、清单安全路径和快照哈希检查；普通政策检查与冻结快照检查分开。源码修改后不再冒充原始上传材料。

## 实际验证

- 公共源码检查工具的 8 项边界测试通过。
- 所选 Bernard branch 名额、授权、固定记忆和前缀测试：12 通过、1 因环境跳过。
- Codex 适配器与 worker 测试：17 通过、1 因缺少对应 ws 依赖跳过；仅使用临时数据和本机回环假服务。
- Web TypeScript 检查和实际生产构建通过。构建在独立临时目录复用已有本地依赖，使用 Vite runner 配置加载；不是按锁文件全新安装的可复现性证明。构建有大分块体积提示。
- Python 源码 AST、JavaScript/MJS/CJS 语法与静态路径检查另有本地检查结果。两个 Pi 覆盖文件的四处相邻依赖归属目标完整包，已作为明确例外记录，不能独立运行。

## 尚未覆盖及发布阻塞

- 许可与来源缺口见 LICENSING.md；没有整体开源许可证，release-ready 保持 false。
- 本机没有可用 Go 工具链，更新器改动尚未编译或运行 Go 回归。
- Windows 不具备 fcntl，内存监测的 Linux/Termux 测试在导入时受阻；这不是已经通过的测试。
- 第三方运行快照不含完整上游开发环境，部分无锁依赖尚未做空环境安装；没有完成全部依赖供应链审计。
- 未做整套 Termux 安装、真实模型调用、A2A/IM/Web 真机收发、重启或完整业务验收。

内容扫描的“未发现”只限本候选与已检查模式，不构成对未知秘密或未来修改的绝对保证。未经这些阻塞项的处理，不把本候选描述成可直接发布或可直接替换运行环境的产品。



## SOUL / USER 自由 Markdown（2026-10-29）

当前初始化入口改为 SOUL.md、USER.md、ENVIRONMENT.md。前两者兼容 Hermes 文档正文格式，仅唯一 main 按轮刷新；空白合法，不要求固定字段。旧 IDENTITY 保留，首次缺少 SOUL 时只复制一次，之后不注入。Web 名称来自 SOUL 可选明确名称行，无字段时不猜测。此项替代上文旧 IDENTITY 注入与固定标题名称读取说明；其他消息路由与角色职责不变。

定向验证：launcher 15 项通过；实例上下文 4 项通过，包含真实 Pi 配合本机合成模型服务的角色隔离与下一轮刷新；Connect `go test ./core` 通过。TypeScript 类型检查、离线源码策略及静态路径检查通过。未部署或重启实际实例。

Agent 回归套件：68 项通过、2 项跳过、0 项失败。

## 依赖与构建归源码目录（2026-10-29）

新增根 `install.sh`，依次安装 npm、Go modules 和 Web 依赖；`start.sh --build` 独立于实例配置，在源码目录生成 Web dist 及 `.build/bin/bernard-connect`。默认启动改为选用该二进制，运行配置、会话、日志及运行工具缓存继续归调用目录；旧运行构建文件保留。安装和构建持有同一源码锁，二进制成功编译后原子替换。

启动器测试 19 项通过，包含从两个空运行目录及带空格源码路径调用安装/构建（离线包管理器替身）、失败中止、保留旧二进制及并发锁。另实际安装 Web 的 249 个依赖和 Go modules，执行 TypeScript/Vite 与 Go 编译成功，生成本机 arm64 Connect 二进制；Go 下载验证显式使用 `GOPROXY=https://goproxy.cn`，脚本不固定镜像。根 npm 安装编排通过替身验证，本轮未重装已有根 node_modules。没有启动或部署实际实例。

实际从一个无 `.env` 的空调用目录执行 `start.sh --build` 成功，结束后该调用目录仍为空。Shell 语法、离线源码策略及静态路径检查通过。

## 原版 pi-connect 与 broker 内适配器（2026-10-29）

此项替代上文继续构建本地 Connect 分叉的默认路线。当前使用 `core/config/pi-connect.json` 固定的原版提交，下载至源码 `.build/dependencies/`，构建 `.build/bin/pi-connect`，检查原始 400 个文件未修改并拒绝额外源码；旧分叉及旧桥文件保留但不参与默认链路。

原版 `projects.agent.options.cmd` 配置 broker 包内 `pi-connect-adapter`。适配器处理 Pi 命令、状态与事件格式，broker 暴露 `conversation` v1 通用会话协议；持久队列、请求编号、取消归属、唯一 main 与后台审阅/交付继续由 broker 管理。新增内部事件适配与来源辅助文件也归 broker 包；Router、branch 和 A2A 不改道。

隔离验证使用原版 Pi 和合成模型，无真实账号：

- 原版 Go Pi adapter 的公开 `New(cmd)`、`StartSession`、`Send` 实际启动项目的 `pi-connect-adapter`；模拟飞书和 Web 两条来源收到相同 native main 会话 ID 及真实 Pi 返回，broker 重启后续接上下文。
- 实际运行原版 Connect 二进制和统一启动器，原版 Web 资源与 WebSocket 输入经适配器到达 broker/native Pi 并回复；人工插入合成内部通知后，main 审阅文字和附件，通过原版 Unix `/send` 返回 Web。飞书插件在本地 webhook 模式下使用合成配置，仅满足原版至少一个平台的启动条件，未接真实飞书服务。
- `npm run test:pi-connect` 两项集成通过；`test:main-service` 12 项通过；launcher 20 项通过；Agent 69 项通过、2 项跳过。TypeScript、Shell 语法及离线源码/路径检查通过。
- 干净临时目录实际执行安装器固定 URL 下载、SHA-256 校验、解压及 400 文件清单校验通过，不依赖开发机此前下载的归档。默认二进制同时记录提交与内容哈希，启动前校验构建来源。

当时验收范围为飞书 + Web；后续全部 IM 的接入向导见下方新记录。当前原版不支持仅 Web 的项目配置。原版 Web/bridge 监听所有接口，不提供旧分叉的 host 绑定、SOUL 名称定制或唯一 main 专页；标准发送 API 也没有旧分叉的私有投递请求头校验。保留内部工具输出过滤、执行器发送工具限制及原版 Web/bridge token，但不将这些描述为系统沙箱。未部署、重启或更改实际账号。

## 删除旧 Connect 实现（2026-10-29）

按用户明确授权删除 `connect/bridge/` 分叉、`connect/pi-rpc/` 旧桥、仅依赖旧分叉的 3 个 Termux 包装入口、旧 workspace 链接及源码构建目录中的过期 `bernard-connect` 二进制。当前 connect 只保留 A2A 与 Codex 适配。broker 的旧 `main_rpc` 兼容入口也已删除；main 单元测试改为实际启动现行 `pi-connect-adapter`，不再直接测试旧线协议。初始归档清单、泛化变换和来源比较记录仅作历史依据，未重写其历史哈希。

删除后重新验证：原版 Connect 集成 2 项、main 服务 12 项、launcher 20 项通过；Agent 69 项通过、2 项跳过；类型、源码策略及静态路径检查通过。实际原版 Web、main 回复、后台审阅文字/附件和重启恢复链路仍通过；旧 RPC 入口明确拒绝。未访问或修改实际运行目录、账号或部署实例。

## 一键安装自动构建（2026-10-29）

`install.sh` 现调用统一 `--install` 流程，依赖安装后立即完成 Web 与原版 pi-connect 构建，只有全部成功才报告安装完成。按用户明确要求移除独立构建参数；用户安装成功后可直接初始化、配置及启动。历史构建命令记录不代表当前仍提供该入口。

实际执行一键安装时发现根锁文件有 139 个公共包仍使用旧私有镜像下载地址并超时；已仅替换为公共 npm 下载地址，版本和 integrity 未变，新增回归防止再次依赖私有镜像。随后实际 `install.sh` 一次完成 npm 安装、Go/Web 依赖同步、TypeScript/Vite 与 Go 编译，生成当前可启动二进制。23 项 launcher 测试通过，覆盖首次安装即有产物、重复安装、构建失败保留旧二进制、旧参数拒绝及公共下载地址约束。

实际 npm 安装自带审计报告 5 项依赖告警（3 moderate、2 high）；本项未验证漏洞可达性，也未自动执行升级或 audit fix。固定版本保持不变，告警不等同于已完成安全评估。未启动或部署真实实例。

实际重装依赖后，原版 Connect 集成 2 项再次通过，覆盖命令启动、跨渠道同 main、恢复，以及实际 Web/后台文字与附件投递。帮助信息中无独立构建参数，源码策略与静态路径检查通过。

## 首次使用指引与飞书路由校对（2026-10-29）

README 补齐一键安装后创建独立运行目录、初始化、模型与飞书必填项、身份偏好文档、Web 登录、停止和更新步骤。模板明确当前必须启用飞书，移除“飞书可选”的过时说明。

核对发现原版飞书默认路由为平台、聊天、用户三级，而 broker 绑定平台和聊天两级；生成配置补充原版支持的 `share_session_in_channel=true` 与 `thread_isolation=false`。新增回归从实际生成的 TOML 读取选项，启动未修改原版飞书插件，用官方 SDK 生成加密签名的本机合成事件，确认回调路由与 broker 绑定一致。该 Go 回归与原版命令启动回归均通过，原版 Web/后台投递两项集成和 launcher 23 项、源码策略与路径检查通过。未连接真实飞书账号或部署实例。

## 安装器显式清理模式（2026-10-29）

新增 `install.sh --clean`（清理后安装构建）与 `--clean-only`（仅清理）。清理使用源码锁，仅移除声明的源码依赖、缓存、临时文件和构建产物；保留下载归档及锁文件，不按调用目录选择删除目标。仅清理无需 Node/Go/pnpm，不调用包管理器。若当前目录位于删除目标内或另一个安装进程持锁，则拒绝删除。

27 项 launcher 测试通过：包含真实临时目录清理、Go 只读目录、损坏上游文件清理重装、根和工作区旧依赖删除、源码及独立运行根配置与记忆保留、锁 inode 不变、Go 镜像环境继承、仅清理不执行安装及缺少工具链场景。Shell 语法、源码策略和路径检查通过。仅在隔离测试目录执行清理，未清理当前源码的真实依赖或任何实际运行数据。

## 安装依赖告警核对（2026-10-29）

只读 `npm audit --json` 核对仍报告 5 个受影响包：直接依赖 ws、间接依赖 undici，以及经依赖链标记的 Pi、Subagents、Toolkit。公开公告确认 ws 的内存耗尽问题和 undici 的 EventSource 内存问题分别涉及当前锁定版本，参见 [ws 公告](https://github.com/advisories/GHSA-96hv-2xvq-fx4p)和 [undici 公告](https://github.com/advisories/GHSA-4qv8-2p9j-2685)；这不是全部公告清单，也未验证 Bernard 中各问题的实际可达性。

安装输出的 deprecated、funding 和正常下载进度不代表失败；安全告警需要项目统一评估修复，不能仅为消除数字执行强制审计修复。当前审计甚至建议将 Subagents 改至 0.13.0，与已锁定并验收的 0.22.0 不同。此次只核对，不更新依赖或锁文件，不将安装完成等同于安全评估通过。

## 全渠道接入向导（2026-10-29）

按用户扩展范围，`--setup-im [渠道]` 覆盖原版注册的 13 种 IM，配置集中在 `.env` 末尾。飞书/Lark、微信复用原版扫码入口，其他类型输入已有凭据；原版同步消息 hook 验证一次性随机码并记录本人、平台及精确会话路由。临时设置过程使用无 AI、无工具的 RPC 应答程序，不启动 broker 或真实 main。正常启动只要求至少一个已配置 IM，不再限定飞书。

实际重新构建全部渠道的原版二进制与原版配置解析辅助程序，上游 400 个源码文件校验未变。35 项 launcher 测试通过，包含模拟扫码、绑定码及元数据校验、多渠道共存、停用保留凭据、连接失败重试、运行锁和并发编辑保护；真实解析辅助程序通过多平台及布尔选项回读。原版 Go 集成以本机合成加密签名飞书事件执行实际消息 hook，验证本人及路由绑定；原版命令启动、Web/后台投递两项集成通过，并从实际注册列表核对全部渠道。源码策略和路径检查通过。

未使用真实平台账号扫码注册或登录，未验收全部平台的公网回调、权限和实际消息收发，未部署或改动已有实例。渠道列入向导表示配置及原版插件可用，不表示全部平台已完成真实账号验收。

## 模型失败提示（2026-10-29）

修正 broker 在模型报错后再次发送“执行未能确认完成”覆盖原错误的问题。超时明确显示“模型请求超时，未能完成回复，请稍后重试。”；没有具体可展示原因时使用中性回复中断提示，不推断发生过任务执行，也不直接展示可能包含内部信息的原始错误。已转发的错误不再补发第二条兜底；用户轮次仍不自动重放。

14 项 main 服务回归与类型检查通过，新增回归验证超时只报告一次、服务不可用及未知错误提示，原有跨渠道上下文、后台审阅交付和恢复集成通过。未重启实际实例，未修改模型地址或验证其网络恢复。

## LLM 专用代理（2026-10-29）

新增 `BERNARD_LLM_PROXY`，由启动器校验并透传至自有扩展，通过 Pi 公开 `registerProvider` 和请求级 `fetch` 覆盖四组模型。模型 WebSocket 在 AsyncLocalStorage 请求上下文中选择专属 agent；未修改全局 fetch/dispatcher，不修改原版 Pi、Toolkit 或 Connect。空配置显式直连，不继承通用环境代理；非空只支持 HTTP/HTTPS 代理，使用 CONNECT，连接失败及 WebSocket 的 HTTP 回退均不绕过。锁定的 undici 8.10.2、https-proxy-agent 9.1.0 从已有间接依赖改为直接声明，不升级 Pi 或插件。

`npm run test:llm-proxy` 三项通过：通过实际 Pi SDK 注册四个 provider，并调用原版 Toolkit 导出的 WebSocket 传输工厂，验证 HTTP/WS 与 HTTPS/WSS 均经本机代理、空值直连、普通 HTTP/WebSocket 不进入模型代理、HTTP 及 WebSocket 故障不直连。TLS 子进程使用临时 CA 且不关闭证书校验。假模型目标使用不可直接解析的域名，由测试代理转发至本机服务。WebSocket 生产启用策略仍由原版 Toolkit 决定，测试显式启用其公开传输工厂以覆盖该路径。

36 项启动器测试、14 项 main 服务回归、5 项 guard/依赖检查、类型检查及源码策略/路径检查通过。仅在隔离本机测试服务验证；未使用真实模型、实际代理账号或重启运行实例，不据此宣称既有 Router 超时已恢复。

## pcon 快速静默收单（2026-10-29）

仅修改 Bernard 的适配器及 broker 运行逻辑。pcon 适配器在握手指定 deferred 投递，broker 保存输入后返回带 request_id 的回执；适配器仅在确认该模式成功受理后生成 `NO_REPLY` 正常完成生命周期，不提前声称业务完成。唯一 main 继续串行执行，回复及模型错误转为持久投递记录，经原版 `/send` 回到本轮来源；发送失败不重跑用户输入。默认通用会话接口保持同步事件与交互能力。

17 项 main 服务回归通过，覆盖 main 忙碌时连续收单、静默结果、错误异步回传、适配器断线投递、确认请求自动取消、投递失败重试，以及重启后仅恢复未开始的 deferred 输入、执行中断不重放。原版 pcon Go 命令启动与合成加密签名飞书事件测试通过；原版二进制 Web 输入、静默回执不显示、异步回复、后台审阅及附件投递两项集成通过。类型、源码策略和路径检查通过，固定上游逐文件校验通过。Go 默认源曾网络超时，改用单次 GOPROXY 镜像后完成验证。

全部使用隔离目录和合成模型/账号，未修改真实实例、部署或重启。Web 和 IM 通过 pcon 均采用该模式；pcon 的收单空闲不等于 main/任务完成，原版仍可能在瞬时并发窗口产生排队回执，不承诺彻底消除。原版当前 Pi RPC 通路本身缓存文本至 settled，且对交互对话自动取消；本次没有宣称完整权限弹窗或逐 token 渠道流式能力。

## 全项目无效代码清理（2026-10-29）

按用户授权检查 core、connect、platform 的源码入口与引用，删除 7 个失效文件：旧 CLI branch 执行器、其扩展及专属测试；无人调用的 legacyTask 操作模块；旧 Core 执行转接专属测试；未被初始化使用的 IDENTITY 模板；引用已删除分叉 transport.py 的测试文件。`core-worker.ts` 只保留现行 PhoneController 和来源表，移除无人生产调用的 Core 执行工厂。旧账本读取、数据迁移保护、独立 CLI、A2A、Codex 和仍在使用的记忆来源策略保留。

删除 pcon 适配器中已退出链路的同步事件转发/交互应答分支、旧 CLI 报告入口、旧分叉投递头，以及原版不识别的 silent_idle_reset/silent_queue_notice 配置。清理各模块和测试未用导入/变量，按修改后的源码同步 Codex 后端精确指纹，未放松契约校验。两个引用外部旧路径而默认跳过的 Pi 测试改为仓库内路径并实际运行；旧分叉专属跳过测试删除，仍有效的 Core 独立运行断言迁入现行生命周期测试。

66 项 Agent、35 项 Core、36 项 launcher、22 项 Codex 测试通过；现行完整 Agent 和 Core 套件均无跳过。模型代理、Guard、等待工具及原版 pcon 命令/Web/附件集成通过。TypeScript 严格未使用项检查通过，30 个 JS 入口静态未使用项检查与 26 个 Python 文件导入候选检查未再发现未使用项，源码策略与路径检查通过。扫描与静态检查不等于证明所有动态入口不可达；仅删除引用关系和现行入口能够确认无效的内容。原版依赖、运行数据和根 tools 未修改，未操作实际实例或提交。

## 移除旧任务账本兼容（2026-10-29）

按用户明确要求，移除 broker 查询中的旧账本合并、J/C 读取转接、提交原话自动补全、phone_links 映射创建与查询，以及旧执行会话恢复；旧会话引用直接拒绝，不猜测迁移。移除 Core 专为旧账本兼容提供的 catalog API 和对应测试，更新工具描述及 main 注入规则，不再注入 Core 旧任务目录或建议旧编号续办。Codex 任务接口精确指纹同步，不放宽校验。

现行任务的来源校验、本人确认关联及 A2A 来源记录保留；Core 的现行 A2A case_receive 仍可创建 C 来源记录，其独立 submit 仍具备创建 J 执行记录的能力，普通 broker 派单不调用该 submit。不能因此声称所有 C/J 都是历史数据，或所有当前派单仍会创建 C/J。独立 bernard CLI 未修改，它仍启动原版 Pi 并加载 src/bernard.ts；不经过 pcon/常驻 broker。Bernard-mem 旧 CSV reference 也未修改。

Agent、17 项 main 服务、32 项 Core、22 项 Codex 回归通过，另实际执行两个独立 Pi 测试确认工具提示与来源上下文正常；严格类型、源码与路径检查通过。真实运行数据未删除或迁移，未部署、重启或提交。
