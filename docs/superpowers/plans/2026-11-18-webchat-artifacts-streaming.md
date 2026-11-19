# Webchat 产物与真实执行过程 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 将已确认 HTML 交互落入自有 webchat，接通真实产物、不可变版本、阅读上下文、main 流式过程与 IM 按需交付。

**Architecture:** 沿用唯一 main、现有 broker/SQLite 账本、自有 Webchat 的认证与 SSE 桥接。产物只在 main 决定公开后可读；branch 可提交候选，不直接外发。文档浏览仅走只读 HTTP，用户发消息时附带经服务端核对的产物版本引用。

**Tech Stack:** TypeScript / Node SQLite / 自有 Pi 扩展、React / assistant-ui / react-markdown / SSE。

**Spec:** `docs/prototypes/webchat-main/README.md` 与 `docs/prototypes/webchat-main/index.html`。用户最新修正：正式 UI 删除演示说明、演示数据、演示按钮和“没有更改当前文档”等解释；全部真实落地，但不部署实际实例，不改原版依赖。

## Global Constraints

- 在当前 `design/webchat-artifact-prototype` worktree 实现；不提交、推送、合并或修改运行实例。
- 不修改 Pi / pi-connect 原版包、源码、dist 或私有配置；不引入另一个 main、另一套任务调度器或重复的业务数据库。
- 遵守用户测试偏好：不新增单元测试/TDD，运行既有测试、类型检查和临时合成端到端验证。
- 只显示面向人的文字、工具名、状态与简短安全进度，不泄漏私有思考、原始工具结果、参数或凭据。
- 一事项可有多文档；每份文档独立产生不可变版本；读者点击刷新前不替换其快照；其他事项更新不切换阅读对象。
- 关闭阅读区后为普通对话；发送后的阅读引用必须冻结，重试不能取后来打开的另一份文档。
- 不引入在线编辑、批注、选区上传、历史版本列表或审批工作流。
- IM 仍由 main 决定内容：长产物短通知，追问后摘要/片段，需要文件时走既有授权附件投递；不把所有产物自动群发。

## Review Focus

- 文档在发送重试、切换、刷新、重新登录过程中发生变化：消息应保持原引用，跨实例不能恢复错误数据。
- 候选版本尚未由 main 公开、版本不存在、请求伪造另一工作项：拒绝读取或发布，不从前端信任标题/正文/路径。
- 多工具同名、多次 assistant 消息、SSE 断开或最终 commit：工具状态不能混淆，不重复或丢失正文。
- 用户在后台回合/另一 IM 回合执行期间点击陈旧“停止”：不得误停不属于请求的工作；失败后重试是新的明确请求而非隐式重做副作用。
- 文档 Markdown 和文件名包含恶意 URL/HTML/路径：不执行脚本、不越权读取任意路径，下载限定公开版本。

---

### Task 1: 产物存储、工具、读取 API 和阅读上下文

**Files:** `core/agent/runtime/` 下独立产物模块及必要 broker/extension 注册；`connect/webchat/lib/catalog.mjs`、`server.mjs`、`broker-client.mjs`；main/branch 既有提示文档。

**Interfaces:**
- `GET /api/artifacts` → `{artifacts: Array<{id,workId,workTitle,title,revision,summary,updatedAt}>}`。
- `GET /api/artifacts/:id?revision=N` → `{artifact: {上述元数据,content}}`；未给 revision 取最新公开版本。
- `GET /api/artifacts/:id/download?revision=N` → 该公开版本的 Markdown 附件。
- 用户消息 `readingContext?: {artifactId:string,revision:number}`，服务端校验并补充 `title`、`workId`；历史消息返回同一引用快照。
- 产物工具返回 `/artifacts/<id>?revision=N` 稳定引用，main 可将其用于面向人的链接；Webchat 将链接打开为右侧文档，而不是新 main 会话。
- 保存候选与公开发布分离；公开文件导出供既有 main 附件机制使用。

- [x] 基于已有 work 归属与权限核对产物创建/更新/发布，使用同一 SQLite 数据库的附加表，避免修改大而无关的数据结构。
- [x] 实现有界列表、版本读取与 main 可用的保存/发布/读取/文件操作，branch 仅操作其所属工作，幂等更新不覆盖既有版本。
- [x] 接入 Webchat 认证、GET 接口、稳定链接、下载；请求和下载都只暴露已公开版本。
- [x] 冻结用户阅读引用，持久化并进入 main 上下文；重复 UUID 必须核对原 text 和引用，不能根据最新文件重算。
- [x] main 使用产物工具简短告知和改动摘要；IM 按需读取/发文件，不额外变更路由职责。
- [x] 运行相关既有测试及类型检查；用临时合成实例验证候选不可见、发布可读、版本不可变、引用冻结和文件路径安全。

### Task 2: 真实流式事件与定向停止

**Files:** `core/agent/runtime/main-stream.ts`、`main-service.ts`、`main-ingress.ts`、`main-pi.ts`、`main-reply-extension.ts`、`conversation-protocol.ts`；必要 broker/client 转发；`connect/webchat/frontend/stream.mjs`。

**Interfaces:** 沿用 `run.state`/`reply.*` 与 epoch/seq/request_id，增加有界、固定白名单的工具过程与公开进度。具体字段由实现者在动手前给控制者，前端只依这些字段展示。定向停止需要 request_id 且核对来源，不能调用共享 socket 的无目标 cancel。

- [x] 将真实 text_delta / 工具开始、完成、失败 / 面向人的进度通过原有公开扩展和 SSE 路径送达；不使用定时伪造。
- [x] 保留私有决策/思考隔离，公开阶段与正文定稿有明确归属；旧回合结束后不污染新回合。
- [x] snapshot 包含可恢复的有界工具状态，重连、丢包、撤稿、提交可收敛。
- [x] 实现已认证且定向的请求停止；拒绝过期或非本渠道请求，不把排队取消当成活动执行取消。
- [x] 执行既有流式/入口测试，合成真实 RPC 事件验证增量到达、失败、重连和取消隔离。

### Task 3: 正式 Webchat 界面

**Files:** `connect/webchat/frontend/ui.tsx`、`style.css`、`markdown.tsx`、`client.mjs`、`client.d.mts`，按职责新增产物阅读组件。

**Interfaces:** 使用 Task 1 的产物 API、冻结阅读引用与稳定链接；使用 Task 2 的真实过程和停止接口。

- [x] 按已确认原型实现大屏左右分栏、拖拽/键盘调宽、独立滚动、收起/打开阅读区、按事项分组搜索。
- [x] 按不可变版本展示 Markdown、复制与下载；仅收到最新元数据时显示刷新按钮，不改变正文或当前事项。
- [x] 历史消息显示发送时的引用；输入框显示当前阅读对象。保留原离线草稿/幂等 outbox/实例隔离/历史分页。
- [x] 渲染可点击产物卡片、真实文字增量和可折叠工具过程；接通定向停止与失败后显式重试。
- [x] 删除所有原型控制与解释性 UI；无产物/读取失败/认证失效有正常产品状态。
- [x] 运行现有前端测试、TypeScript 检查与 Vite 构建，并在浏览器验证完整交互。

### Task 4: 集成验证与文档

**Files:** 相关模块 README、必要部署说明；临时验证只在忽略目录使用合成数据。

- [x] 通过公开 broker/conversation/Webchat 链路验证产物创建、main 发布、目录、版本刷新、复制/下载、阅读引用及流式事件。
- [x] 复核实际 IM 附件格式和渠道能力，使用合成 transport 验证既有 `/send` 请求，不向真实 IM 外发。
- [x] 运行相关回归测试、构建与类型检查，审查全部 diff；修复可复现问题。
- [x] 记录实现范围、运行方式和未验证的真实模型/IM/实例边界；不把合成验证说成线上验证。
