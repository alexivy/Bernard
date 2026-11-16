# 事项流水账协议

`worklog.csv` 记录 Truman 跟进过的全部事项。它是可查询的流水账和当前状态索引，不是任务全文、聊天记录或知识库。

## 文件约束

表头及字段顺序固定为：

```text
uuid,time,status,topics,task
```

为保证现有 Bash 工具能够直接、可靠地按列处理，采用受限 CSV：

- 一条记录只占一个物理行，且必须恰好有五列；
- 字段内不得出现 ASCII 逗号 `,`、换行、英文双引号 `"` 或反斜杠 `\`，需要停顿时使用中文标点；
- 文件使用 UTF-8 和 LF 换行；
- 不得将整个文件读入 Agent 上下文，只查询当前任务所需的有限记录；
- 不得直接编辑或自行拼接文件，所有写入统一通过 `tools/worklog.sh` 完成。

## 字段语义

| 字段 | 规则 |
| --- | --- |
| `uuid` | UUID v4，小写；由写入工具生成，创建后永不改变，用于精确定位和更新事项。 |
| `time` | `yyyyMMdd HHmmss`，由写入工具设置，表示该事项最近一次有效更新的本地时间；固定宽度使字符串顺序等于时间顺序。 |
| `status` | 只能使用下方枚举值。 |
| `topics` | 一个或多个已登记的 Topic，以 `\|` 分隔；不加空格、不重复。 |
| `task` | 简短说明事项要做什么、当前进展和重要关联内容；只保留理解与继续跟进所需的信息。 |

`task` 是当前摘要，不承担完整历史。重要过程证据应留在相应项目、知识、笔记或工具文件中，并在摘要中写明可定位的名称或路径。

## 状态枚举

| 状态 | 含义 |
| --- | --- |
| `pending` | 已记录，尚未开始处理。 |
| `processing` | 正在主动处理。 |
| `paused` | 主动暂停，条件允许时预计继续。 |
| `blocked` | 受外部输入、权限或条件阻塞，当前无法继续。 |
| `completed` | 目标已经达成，并完成与风险相称的验证。 |
| `cancelled` | 已明确终止，不再要求完成。 |
| `failed` | 未达成目标便结束，且当前不再继续处理。 |

状态反映当前事实，不为形式完整强制走固定流转路径。

## 写入工具

工具位置：`tools/worklog.sh`。从工坊仓库根目录执行。完整校验依赖 Python 3 标准库及同目录的内部校验器 `worklog_validate.py`；复制工具时需同时保留这两个文件。

新增事项：

```bash
tools/worklog.sh add \
  --status processing \
  --topics 'truman#workshop' \
  --task '为事项流水账实现专用写入工具；正在开发和验证'
```

工具自动生成 UUID 和当前时间，成功后只把新 UUID 输出到标准输出。后续更新必须保存并使用这个 UUID。

按 UUID 更新一个或多个字段：

```bash
tools/worklog.sh update \
  --uuid '<uuid>' \
  --status completed \
  --task '事项流水账专用写入工具已经完成并通过验证'
```

没有传入的字段保持不变；每次成功更新都会自动刷新 `time`。Topic 发生变化时使用 `--topics 'work#implementation|system#local-agent|scenario#agent-bootstrap'` 传入完整的新值。

完整校验：

```bash
tools/worklog.sh validate
```

查看完整帮助：

```bash
tools/worklog.sh --help
```

脚本在写入前后都会校验完整文件。参数无效、UUID 不存在、Topic 未登记、文件已有损坏或其他进程正在写入时，脚本以非零状态退出且不替换原文件。`update` 中的 `--uuid` 只用于定位记录，工具不提供修改 UUID 的能力。

前置全量校验用于在已有流水账损坏时拒绝继续加工；后置全量校验用于在原子替换前确认包含本次变更的临时文件仍满足全部约束。两次完整校验均保留，每次由单个 Python 进程完成，每个引用到的 Topic 分类 Metadata 在该遍内只读取一次，不持久缓存注册表。参数校验、写锁、临时文件清理与原子替换仍由原 Shell 入口负责。校验也覆盖没有末尾换行符的最后一条记录。

## 记录维护

1. 接受一个需要跟进的新事项时，用 `add` 创建记录；尚未实质开始用 `pending`，已经开始用 `processing`。
2. 继续已有事项时，先按 UUID 定位原记录，再用 `update` 修改，不得创建语义重复的新记录。
3. 只有在状态、进展或关联内容发生有效变化时才更新；工具自动刷新时间，UUID 保持不变。
4. 一个对话包含彼此独立、可分别完成或暂停的目标时，分别记录；同一目标的连续步骤只保留一条记录。

## 按需查询

读取不绑定具体工具；应按查询目的选择最简单可靠的现有 Bash 工具，并限制输出行数。

精确查 UUID：

```bash
rg '^<uuid>,' worklog.csv
```

查状态：

```bash
awk -F',' -v status='processing' 'NR == 1 || $3 == status' worklog.csv
```

查时间范围：

```bash
awk -F',' -v start='20260801 000000' -v end='20260831 235959' 'NR == 1 || ($2 >= start && $2 <= end)' worklog.csv
```

查某个 Topic：

```bash
awk -F',' -v topic='work#debugging' 'NR == 1 || index("|" $4 "|", "|" topic "|")' worklog.csv
```

按前缀查同一系统族：

```bash
awk -F',' -v prefix='system#local-' 'NR == 1 || index("|" $4 "|", "|" prefix)' worklog.csv
```

查看最近写入的少量记录：

```bash
tail -n 20 worklog.csv
```
