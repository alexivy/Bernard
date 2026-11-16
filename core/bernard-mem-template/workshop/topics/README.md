# Topic 分类索引

Topic 是事项与工坊内容之间的稳定语义标签，用于缩小检索范围，不用于复述任务详情。

## 分类

| Category | 文件 | 用途 |
| --- | --- | --- |
| `work` | [topic_category_work.md](./topic_category_work.md) | 开发、调查、排障、数据、配置和其他工作事项。 |
| `system` | [topic_category_system.md](./topic_category_system.md) | 工作事项所涉及的稳定系统或独立运行单元。 |
| `scenario` | [topic_category_scenario.md](./topic_category_scenario.md) | 跨代码、数据和运行单元复用的稳定业务场景。 |
| `truman` | [topic_category_truman.md](./topic_category_truman.md) | Truman 自身的结构、运行和演进。 |

## 命名规则

- Category 使用稳定、宽泛的语义域，名称匹配 `[a-z][a-z0-9_-]*`；文件名固定为 `topic_category_<category>.md`。
- Topic 固定为 `<category>#<term>`，其中 `<term>` 匹配 `[a-z0-9][a-z0-9_-]*`。
- 分类文件中的每个 Topic 必须以前缀 `<category>#` 开头。例如 `topic_category_work.md` 中只能出现 `work#` 开头的词条。
- 名称使用简短稳定的英文标识，解释使用简洁中文。名称不得包含时间、状态、UUID、项目流水号或一次性参数。

## 分类文件注册表

每个 `topic_category_<category>.md` 必须以以下固定 Metadata 开头，作为 Topic 是否已登记的唯一机器可读来源：

```text
---
category: work
topics:
  - name: work#implementation
    introduction: 实际编写、修改或重构代码，并完成直接服务于改动的验证。
---
```

- `category` 必须与文件名中的 Category 完全一致；
- 每个 Topic 固定使用相邻的 `name` 和 `introduction` 两行，缩进和字段名不得变化；
- `name` 必须属于当前 Category、全局唯一且符合 Topic 命名规则，`introduction` 必须为非空单行解释；
- 查询工具和 Worklog 写入工具只把这块 Metadata 中的 `name` 视为已登记 Topic；
- 正文只写分类边界和补充说明，不再维护一份重复的 Topic 表格。

## 自主维护规则

选择 Topic 时：

1. 根据事项语义从本索引选择最相关的分类，只读取对应分类文件。
2. 优先复用含义足够匹配的已有 Topic，不因措辞不同创建同义词。
3. 没有合适 Topic，且该概念能改善未来同类任务的归类或检索时，可在对应分类中自主新增；一次性细节只写入 `task`，不创建 Topic。
4. 只有现有分类无法自然容纳一个预期复用的独立语义域时，才新增 Category；同时创建分类文件并更新本索引。
5. 新增或调整前检查重复、包含和边界关系；优先使用较少、边界清楚、能长期复用的词条。
6. 删除、重命名或合并 Topic 前，必须先查询 `worklog.csv` 及工坊中的引用，并同步迁移全部引用。

事项的 Topics 只描述该事项实际执行和影响的范围，不描述文档中提到的例子，也不因为本次创建、修改或讨论了某个 Topic 就把它用于当前事项。维护 Topic 体系本身属于 `truman#workshop`；只有事项同时实际处理了对应系统或业务场景时，才添加相关的 `system#*` 或 `scenario#*` Topic。

### 选择前的语义下钻

确定 Topics 前，必须先在语义上至少下钻三层；这是选择过程，不改变 `<category>#<term>` 的存储格式：

1. **大类**：事项属于工作、Truman 自身维护或其他哪个稳定语义域；
2. **稳定类型**：在大类内属于哪种可复用事项类型，例如已有接口功能改造；
3. **具体主题**：本次真正要解决且未来值得单独检索的主题，例如移除 P2P 直接数据源依赖。

下钻完成后，再分别选择能够保留实际活动、稳定类型、具体主题和已确认系统范围的 Topics；缺少能表达第二层或第三层的既有 Topic 时，按维护规则登记小范围 Topic。层级不要求与 Topic 数量一一对应，但最终 Topics 不得丢失已经明确的具体主题。

选择完成后做一次范围自检：如果单看某个 Topic 会命中大量彼此无关的事项，而当前目标、改造对象或业务语义已经足以继续区分，就说明该 Topic 范围过大，必须继续下钻或补充更具体的 Topic。不得只因为 `work#research`、`work#implementation` 等宽泛活动 Topic 已经合法，就停止分类。

例如研究 Agent 配置可组合 work#research 与 work#agent-configuration；没有已确认的系统或业务场景时，不添加占位 Topic。

分类和词条可以由 Agent 自主维护，但必须修改固定 Metadata，并与使用它们的流水账修改一同通过校验和查询工具检查后保存。
