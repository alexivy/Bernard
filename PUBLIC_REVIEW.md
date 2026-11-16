# 公共候选边界

此目录经本地源码清理，不含原部署的聊天/任务/业务数据库、Truman 记忆、浏览器资料、模型和鉴权配置、个人 Git 历史。本地审查额外清理了角色设定、运行时 Topic、个人仓库更新源、私人安装路径和旧任务迁移脚本。

这不等于开源许可、可重复构建和真机验收均已完成。当前阻塞与验证范围见 docs/LICENSING.md、docs/REVIEW.md。上游公开作者信息、现有许可证与通用示例按原样保留。未来提交和运行环境需要重新检查。

2026-10-29 原版接入完成后，已按用户明确授权删除旧 Connect 分叉及旧 RPC 桥。docs/provenance/ 保留第三方来源核对记录，其中旧路径不表示文件仍存在；当前依赖以 VERSIONS.json、package-lock.json 和 core/config/pi-connect.json 为准。
