# Bernard 的 Pi 插件配置

Bernard 目标宿主为 Pi 1.10.0。三个第三方插件均通过固定版本安装，不在仓库中保留源码（原 `@bacnh85/pi-a2a` 已退役下线，当前版本不内置 A2A 支持）。图片上下文和完整请求预检由 Bernard 自己的 Pi Guard 扩展负责。不要把全局 Pi 的版本或配置视为本工程的已验收环境。

工具参数结构显式使用 `typebox@1.3.27`，不依赖 Pi 扩展加载器对 `pi-ai` 的兼容导出，使 broker 和独立 SDK 入口使用相同的公开导入。Pi 1.5 使用 `pi-schema` 验证工具参数；普通 JSON Schema/MCP 参数也会做类型转换，原生执行权限及宿主能力仍由 Bernard 适配器在准入前严格校验。

项目原则是原版 Pi 加插件：通过扩展事件、工具、公开 SDK/RPC 开发，不修改 Pi 核心源码或安装产物，不动态替换内部实现。仓库不保留 Pi 核心源码或补丁。历史图片缩放修改已移到本地忽略的 tools/legacy，不参与安装，独立图片缩放插件仍待验证。

Termux、飞书/Web、A2A、核心与消息桥 fork 的详细职责和改动边界见 [组件分类与第三方改动](COMPONENTS.md)。

Connect 已按用户 2026-10-29 最新要求改用未修改的原版。固定提交及 SHA-256 记录在 `core/config/pi-connect.json`，由 `install.sh` 下载至源码 `.build/dependencies/`、安装 Go/Web 依赖并自动构建 `.build/bin/pi-connect`。原版通过 `projects.agent.options.cmd` 启动 broker 包中的 `pi-connect-adapter`，适配器转换 Pi RPC 与 broker 通用会话协议。构建保留全部原版 IM，`start.sh --setup-im` 引导配置并绑定本人和会话；`im-config` 辅助程序只调用原版公开配置解析器读取扫码结果，不修改上游源码。旧 `connect/bridge/` 分叉与 `connect/pi-rpc/` 桥已按用户明确授权删除。

## 插件与版本

| 插件 | 固定版本 | 用途 | 源码管理 |
| --- | --- | --- | --- |
| `@tintinweb/pi-subagents` | `0.26.3` | Bernard 持久执行分支，直接调用 AgentManager | npm 安装，移除 vendor 副本 |
| `pi-openai-toolkit` | `0.25.2` 原版 | 仅加载 Responses WebSocket 模块 | npm 安装，移除 vendor 修改版 |
| `pi-death-loop-guard` | `0.1.2` 原版 | Pi 角色的连续重复调用保护 | npm 安装，无本地补丁 |

2026-10-27 通过 `npm pack --ignore-scripts` 获取对应发布包比对：A2A 的 20 个文件字节一致，README 仅 CRLF 换行差异；Subagents 的 193 个文件全部字节一致。Toolkit 的 55 个文件一致，`src/responses-websocket/transport.ts` 与 `docs/internals.md` 有修改，另有本地新增的 `src/responses-websocket/transport.upstream.ts`。发布包 SHA-256、npm integrity 和差异文件清单见 [比对记录](../docs/provenance/pi-plugin-audit.json)。

导入时 Toolkit 本地传输修改包括请求体大小保护、运行元数据日志、跨扩展加载器共享连接缓存及增量请求前缀比较兼容处理。按用户要求移除修改版后，不再保留这些 Toolkit 内部补丁；比对记录仅用于说明导入版本的来源差异。

这里的增量请求是沿用同一模型会话的 `previous_response_id`，在历史匹配时只发送新增输入；原版已经支持。Toolkit 0.25.2 已在上游提供跨扩展实例共享连接、最后 owner 退出清理及增量前缀比较修复；实际帧达到 15MiB 时转完整 HTTP/SSE。Bernard 继续只加载原版 WebSocket 扩展，不恢复本地补丁或放宽 Pi Guard 的预算；这些传输行为不改变事项续办和记忆机制。

## 安装和注册

统一安装入口为源码根 `install.sh`；先确认 `core/bernard-mem/` 子模块源码已物化，其中 `npm ci` 按根锁文件安装原版 Pi 与固定插件版本，执行 `build:memory` 编译独立 `@bernard/mem` 的 JavaScript 与声明，另按固定归档安装 pi-connect。依赖目录均被忽略，随后在运行目录调用 `start.sh` 生成模块配置。见 [启动说明](DEPLOYMENT.md)。

需要独立使用 Pi 原生包管理器时，也可使用 `pi install npm:<包名>@<版本> -l`；其安装位置为项目 `.pi/npm/node_modules`。这种方式须显式设置下面的插件根路径，不是统一启动器的默认安装方式。

完整注册示例见 [pi-packages.example.json](../core/config/pi-packages.example.json)，只合并所需字段，不覆盖已有设置。Toolkit 安装后、首次启动前按示例将其 extensions 限定为 `src/responses-websocket/extension.ts`，避免默认全包加载搜索、生图、远程压缩及模型选项。示例使用仓库源码路径的部分需按实际 checkout 调整。

Bernard broker 的执行器默认从本仓库 `node_modules/@tintinweb/pi-subagents` 读取，并检查包名、精确版本和两个执行入口。若采用个人级安装或其他安装位置，启动 broker 前显式设置安装根：

```sh
export BERNARD_SUBAGENTS_ROOT="/absolute/plugin-root/@tintinweb/pi-subagents"
```

该变量必须指向包含 `package.json` 与 `dist` 的实际包目录，并由启动 broker 的进程继承；不能只设置给交互式 main。缺失或版本不匹配时明确失败，不自动下载或静默使用其他版本。

Toolkit 的 broker 加载路径默认是本仓库 `node_modules/pi-openai-toolkit`，由 `core/dependencies/toolkit-package.ts` 校验包名、版本和扩展入口。安装在其他位置时，启动 broker 前设置 `BERNARD_TOOLKIT_ROOT` 为实际包目录。broker 显式加载原版 WebSocket 扩展；main 与普通 branch 通过注册示例的资源筛选加载它。

`platform/termux/extensions/websocket.ts` 现在只配置 Termux 所需的带请求头 WebSocket 实现；统一启动器通过 core/extensions/pi-guard.ts 注册独立 Pi Guard，不再导入或修改 Toolkit。继续按路径规划将该适配入口注册为扩展。Pi Guard 保留图片去重、旧工具图片的本轮投影处理、计划完整请求的 48MiB 预检及对应日志；它不再检查 Toolkit 内实际 WebSocket 帧或记录内部连接事件，也不保证自动拆分任意大输入。

原来的 session_shutdown 主动关闭 Toolkit 连接钩子随直接源码引用移除；连接缓存与清理由原版实现管理。需要升级连接行为时先按原版的公开能力验证，不重新复制第三方源码或通过字符串替换打补丁。

## Bernard-mem 公共库与接入

`core/bernard-mem/` 是来自同级本地 Bernard-mem 的 Git submodule，包名为 `@bernard/mem`，要求 Node ≥22.19，TypeScript 编译至 dist JavaScript 和声明；不是另一个常驻 broker，也不修改 Pi/Codex/Claude Code 内核或新增内核 LLM。当前父仓库整合改动尚未提交，本地 source URL 不供手机直接 clone；普通父仓库 `git archive` 不含子模块源码，安装与分发必须保证源码已物化。未来远端由使用者自行配置，不自动推送。

独立 CLI 为 `core/bernard-mem/bin/bernard-mem.mjs`，提供 init/call/export/save/stats/events/doctor/prompt/config/mcp/hook，不启动 broker。旧 Pi launcher 为 `core/agent/bin/bernard-mem-pi.mjs`。Pi 公共适配器走扩展接口，Bernard 宿主保留自己的角色/复盘组装；Codex、Claude Code 与 Antigravity 的独立接入按 harness 垂直切分在 `core/bernard-mem/adapters/harnesses/`，共享通用 stdio MCP 与各自原生 Hook。各端必须显式选相同绝对 root，可用 `BERNARD_MEM_MEMORY_ROOT`；不随 AI、HOME 或任务 cwd 自动分库，launcher 缺省才选实例 `Bernard/`。共享记忆不共享登录、权限和会话。

随包 `prompts/charter/` 的原则与 evolution-policy 完整原文和 `prompts/bindings.md` 的公共 API 映射分离，由公共装配 API 一起提供。`config --output PATH` 仅导出显式文件或原生插件目录，不修改全局配置或登记 Hook 信任；Claude 的 MCP JSON 与 hooks settings JSON 用 `--section mcp`、`--section hooks` 分别生成，Codex 生成 TOML，Antigravity 导出原生插件目录（`plugin.json`、`mcp_config.json`、`hooks.json`，覆盖桌面版、IDE 与 CLI），命令使用 POSIX shell 引用。Hook 失败时 Codex/Claude 输出 `continue:false`、Antigravity 在 `PreInvocation` 输出 `terminationBehavior: "terminate"`，exit 0 仅表示原生停机信封成功交付，不表示加载成功。MCP 连通不等于 Hook 执行、上下文已注入或模型已遵守；必须分别核验原生宿主加载与观测证据。纯只读不能写观测，应展示 `recorded:false` 缺口；AI 的 `body_returned` 统计只表示正文被工具返回，不表示采纳，与元数据命中和人类读取/导出分开。完整管理与部署边界见 [部署说明](DEPLOYMENT.md#bernard-mem-公共库与独立管理)。

## 更新与验证

更新前核对 Pi 宿主兼容性、插件版本和接口，尤其是 Bernard 直接使用的 `dist/agent-manager.js` 与 `dist/agent-types.js`、Toolkit 的 WebSocket 扩展路径。发布或部署还需验收分支执行、会话恢复、增量请求和 A2A 收发，不能以源码比对代替运行验证。

### 2026-11-16 升级的已知限制

本轮继续升级 Pi 1.5.2、A2A 0.9.0、Subagents 0.25.0 和 Toolkit 0.25.2；不修改第三方源码，不关闭循环保护，也不将下列限制视为已修复：

- Pi 1.5.2 下，A2A 入站任务被内部循环保护中止后，可能返回 `TASK_STATE_COMPLETED` 和 `(no reply)`，而非 `TASK_STATE_FAILED`。旧 Pi 1.5.0 基线及仅升级 A2A 0.9.0 的交叉实验通过，仅升级 Pi 1.5.2 即可复现。用户已明确接受此已知错误继续升级；`a2a-broker.integration.mjs` 的失败状态断言保留，不据此声称 A2A 全量验收通过。未测定实际触发概率。
- A2A 0.9.0 在内存中保留原始入站消息历史，最多 500 个任务的数量限制不等于总字节预算；大附件或长历史可能增加常驻内存，尚未验收手机峰值内存。
- Pi 1.5.2 对无活动工具但包含工具历史的 OpenAI-compatible 请求默认省略 `tools` 字段；依赖旧行为的网关可能需要 `compat.requiresToolsWithToolHistory`。启动器目前不提供此字段的配置投影，未做受影响真实网关验收。

迁移验收已通过根目录 npm 依赖安装，并在独立临时运行目录启动本机测试实例；未改个人 Pi 配置或现有部署。离线校验见 [本地复审](REVIEW.md)。

参考：[Pi 1.5.0 插件包文档](https://github.com/earendil-works/pi/blob/v1.5.0/packages/coding-agent/docs/packages.md)；[Pi 1.5.0 包安装路径实现](https://github.com/earendil-works/pi/blob/v1.5.0/packages/coding-agent/src/core/package-manager.ts)。
