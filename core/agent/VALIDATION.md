# 验证范围

本候选的离线审查覆盖源码隐私、配置边界、仓库路径、语法与可用的本地测试。完整结果以仓库 docs/REVIEW.md 为准。

依赖准备完成后，在此目录执行 npm run check 和 npm test。不要将历史机器的模型调用、账号验收或旧版本测试次数作为此版本的测试证明。

实例 broker、唯一 main、IM/Web、A2A、持久 branch、并发和完整业务链路需要在部署者自己的隔离测试环境分别验收。当前源码审查没有使用真实模型或登录资料。

旧 Python Core 已删除。根目录 `npm run test:a2a-broker` 使用原版 A2A、Pi 与 Subagents 配合本机合成模型验证协议认证、tada_tasks 执行/返回，以及 branch 提问经 main 审阅的链路；不启动 Core、不创建旧 C/J。

## broker main 可见聊天历史

`bernard_chat_history` 的当前实现是 broker-owned `ledger-v1`，直接只读合成实例的 `tasks.sqlite/main_turns`；legacy Connect reader 仍只用于非 broker 兼容入口。相关验证至少运行：

```sh
node --experimental-strip-types --test \
  core/agent/tests/visible-history.test.ts \
  core/agent/tests/visible-history-regressions.test.ts \
  core/agent/tests/visible-history-pi.test.ts
python3 -B -m unittest discover -s core/launcher/tests -p 'test_*.py'
npm run test:main-service
npm run test:agent-interaction
npm run check
```

覆盖包括：无 `main-history` 配置默认启用、broker main prompt/tool 恒定注册、Webchat 回合命中飞书与 Connect、`channels` 省略时全实例来源及显式普通过滤、角色/来源过滤、`i/m/s/u`、正则拒绝、search/next/close、末页游标失效、片段/incomplete、execution 变化/取消/超时/源替换，以及 Pi/Codex/Claude/普通 Branch/`--branch-only` 领域 Bernard 和其他实例隔离。测试只用合成 route 和正文，不访问真实聊天。

此版本不新增 `main_turns` subject 列或回填旧账本；产品前提是单用户实例，external route 的来源正确性由入口保证。未入账、迁移前、混入其他主体的 route、internal/A2A/upstream、附件原件和 Pi 内部会话均不在覆盖范围。测试和构建不表示当前实例已 prepare、重启或更新。
