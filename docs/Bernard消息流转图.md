# Bernard消息流转图

```mermaid
flowchart TD
  U(["开始：你从飞书或 Web 发消息"]):::start --> PC[pcon → 适配器快速静默收单]
  PC --> I[持久 main 输入队列：用户优先，后台公平调度]
  I --> M[唯一 main 串行处理用户输入或内部审阅]
  M -->|普通回复或批准通知| D[(持久保存批准内容、快照及固定渠道)]
  M -->|需要办理或调整事项| T[tada_tasks 智能判断归属]
  T -->|关联已有／续办／新建| B[broker 保存状态并调度]
  T -->|无需执行或需要澄清| M

  A(["开始：其他 Agent 发来 A2A 请求"]):::start --> AS[A2A 会话处理]
  AS -->|需要执行| T
  AS -->|协议回复| AR([结束：发起请求的 Agent]):::output
  B --> E[branch 执行]
  E -->|执行状态与结果| B
  B -->|供 A2A 查询或等待结果| AS

  E -.本人事项需要汇报或询问时.-> N[持久通知：逐条隔离失败]
  N -->|同任务、版本、来源的普通进度原文聚合| I
  N -->|永久错误或重试耗尽| F[(待处理：保留原记录与原因)]
  M -->|审阅后无需通知| QUIET([结束：保持安静]):::output
  D --> L[broker 独立投递：同渠道保序，跨渠道最多 3 路]
  L -->|原版 pcon 实际发送| SEND([结束：飞书或 Web 收到消息]):::output
  L -->|暂时错误：有限退避| D
  L -->|永久错误或重试耗尽| F

  SEND -.你之后可能发来任何新消息.-> U

  classDef start fill:#bbf7d0,stroke:#15803d,stroke-width:4px,color:#14532d,font-weight:bold
  classDef output fill:#ffedd5,stroke:#c2410c
```
