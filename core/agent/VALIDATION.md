# 验证范围

本候选的离线审查覆盖源码隐私、配置边界、仓库路径、语法与可用的本地测试。完整结果以仓库 docs/REVIEW.md 为准。

依赖准备完成后，在此目录执行 npm run check 和 npm test。不要将历史机器的模型调用、账号验收或旧版本测试次数作为此版本的测试证明。

实例 broker、唯一 main、IM/Web、A2A、持久 branch、并发和完整业务链路需要在部署者自己的隔离测试环境分别验收。当前源码审查没有使用真实模型或登录资料。

旧 Python Core 已删除。根目录 `npm run test:a2a-broker` 使用原版 A2A、Pi 与 Subagents 配合本机合成模型验证协议认证、tada_tasks 执行/返回，以及 branch 提问经 main 审阅的链路；不启动 Core、不创建旧 C/J。
