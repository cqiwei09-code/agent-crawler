# Tool-memory：工具经验沉淀与复用

`tool-memory` 让工具把使用经验记下来，下次调用时用上。经验存在项目里的
`.agent-crawler/tool-memory.json`，跟着项目走。

当前接入 `web_search` 和 `web_fetch`，`read_file` 还没接。

## 1. 要解决什么

同一个任务，不同的 provider 表现可能不一样。比如学术检索，某家后端更容易
找到有效来源；换到新闻检索，顺序可能反过来。

`tool-memory` 负责记录、读取和排序，**有效与否由工具自己判断**。这一点很
重要：HTTP 200 不等于任务成功，调用次数少也不等于准确率高。

## 2. 各模块分工

| 模块 | 做什么 |
| --- | --- |
| `tool-memory` 插件 | 持久化、计数、类别过滤、排序、版本管理 |
| 具体工具 | 定义"有效"、上报结果、用 `rank()` 调整顺序 |
| Agent | 不感知 memory |
| preset | 声明插件和文件位置 |
| Core | 不改动 |

工具通过 `ctx.reflect.get('toolMemory')` 可选获取。preset 没挂这个插件时，
工具照常工作，只是不学习。

## 3. 存在哪里

```text
<项目根>/.agent-crawler/tool-memory.json
```

目录解析只有两层：

```text
CRAWLER_MEMORY_DIR 环境变量  >  <cwd>/.agent-crawler
```

选项目级而不是用户级，是为了让经验跟着项目走：复制、搬迁、换机器都不会丢，
不同项目之间也不会互相污染。

代价是依赖 cwd，和 `.env` 一样。`.agent-crawler/` 已加入 `.gitignore`，
不会进版本库。

### 3.1 文件格式

按 `工具 → 选项 → 类别` 三层：

```json
{
  "version": 2,
  "tools": {
    "web_search": {
      "deepseek": {
        "academic": { "calls": 12, "useful": 9, "retried": 1, "failures": 1, "totalLatencyMs": 5400 }
      }
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `calls` | 调用次数，含失败 |
| `useful` | 工具判定为有效的次数 |
| `retried` | 之后被相似输入重复调用的次数 |
| `failures` | 抛错的次数 |
| `totalLatencyMs` | 累计耗时，只用于诊断 |

### 3.2 可迁移性

- 有 `version` 字段，格式能演进；
- 读取时只保留已知字段，旧版本读到新文件不会崩；
- 文件缺失或 JSON 损坏，从空开始；
- 只存计数，不存查询原文、URL 和密钥，可以放心复制；
- 写入用 `tmp + rename`，不会留下半截文件。

多进程同时跑会 last-write-wins，个人工具场景接受这一点。

### 3.3 旧格式迁移

`version: 1` 是早期 `provider-stats.json` 的格式，字段叫 `successful`。
读取时自动转成 `version: 2` 的 `tools.web_search.*`（字段改叫 `useful`），
下次写盘就是新格式。旧文件不动。

## 4. 服务接口

```ts
record(tool, option, category, { useful, latencyMs }): Promise<void>
recordFailure(tool, option, category, latencyMs): Promise<void>
markRetry(tool, input): void
remember(tool, input, option, category): void
score(tool, option, category): number | undefined
rank(tool, category, options): string[]
rows(tool, category): MemoryRow[]
```

有效率：

```text
effectiveRate = max(0, useful - retried) / calls
```

`retried` 是"上次结果不够用"的代理信号：5 次输入窗口内，新旧输入词元的
Jaccard 相似度 ≥ 0.6，就把旧调用标记为被重试。它只是代理，模型换关键词重搜
也会被算进去。

`retried` 由工具主动调用 `markRetry` 触发，目前只有 `web_search` 接入；
`web_fetch` 不判断重复抓取。

排序用的分数：

```text
score = (rate * calls + 0.5 * 2) / (calls + 2)
```

累计少于 3 次调用时不参与学习，工具回退到自己的进程内逻辑。

## 5. web_search 怎么用

- `option` = provider；
- `category` = `academic` / `news` / `code` / `product` / `general`，
  用关键词猜，`category` 参数可以覆盖；
- `useful` = 单次结果质量分 ≥ 0.75（算法见 [websearch.md](websearch.md)）；
- 排序时学习分数优先，没有就退回进程内平均分；
- 返回文本末尾附 `[stats: <category>]`。

## 5.1 web_fetch 怎么用

口径更保守，只回答"这家在这个站点类型上读不读得到页面"：

- `option` = provider；
- `category` = `wiki` / `code` / `news` / `docs` / `general`，按域名判断；
- `useful` = 正文不少于 200 字符且未命中挑战页关键词（`isUsefulContent()`）；
- 抛错 = `recordFailure`；
- 链顺序按学习分数重排，没证据时保持配置顺序。

明确不做的事：

- 不比较正文长度；
- 不判断是否含关键词；
- 不因为走了 fallback 额外扣分；
- 不对内容打分。

这样不会把内容质量噪声写进经验。

## 6. 新工具怎么接

1. 定义自己的 option（provider、后端或策略）；
2. 定义自己的 category；
3. 定义自己的 useful（必须是任务语义上的有效，HTTP 成功不算）；
4. 调用 `record` / `recordFailure`，可选 `markRetry`；
5. 用 `rank()` 调整顺序。

`read_file` 还没接：它没有可选后端，也没有需要调整的顺序。

## 7. 配置

```yaml
- id: tool-memory
  name: tool-memory
  config:
    file: default
```

| `file` 值 | 行为 |
| --- | --- |
| `default` | `<cwd>/.agent-crawler/tool-memory.json` |
| 省略 | 只在内存里学习 |
| `none` | 关闭学习 |
| 绝对路径 | 用指定文件 |

`CRAWLER_MEMORY_DIR` 可以覆盖 `default` 的目录。

## 8. 测试

`test/tool-memory.test.ts`：

- 文件读写、损坏文件回退为空、未知字段丢弃；
- 计数和有效率；
- 证据不足时不参与学习；
- `markRetry` 的相似输入检测；
- `rank` 按分数排序，没证据时保持原顺序；
- v1 旧格式迁移。

`test/web-fetch.test.ts`：

- 成功记为 useful，失败记为 failure；
- 常失败的后端会被排到链尾；
- 空正文、导航空壳页和挑战页记为 not useful，但仍原样返回。

## 9. 暂不做

- 命令行查看或清理；
- Agent 可调用的保存工具；
- 语义评分或模型判断"有效"；
- 多进程文件锁；
- 时间衰减或计数上限；
- 跨项目共享。
