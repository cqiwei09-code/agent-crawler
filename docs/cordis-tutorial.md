# 用 Cordis 构建高并发、持续运行的爬虫 Agent

> 这是一篇案例驱动教程。我们从第一个 Cordis 插件开始，逐步做出一个
> **有并发上限、能去重、能定时持续抓取、能优雅停止**的爬虫 Agent。
>
> **状态说明：本教程中的 `CrawlerService`、`FetcherService`、scheduler
> 及相关代码都是教学示例，尚未在本仓库的项目代码中实现。** 仓库当前已包含
> `web_search`、`web_fetch`、`web_fetch_many`、`read_file`、preset 插件管理和
> TUI；这些实现与本教程的并发爬虫示例是两套代码。
>
> 示例基于 `@deepseek-ai/cordis` 4.0.5，需要 Node.js 24.9+（与本仓库
> `engines` 要求一致）。完整示例已在 Node.js 24.9.0 上实际运行通过。
>
> **阅读建议：** 本文是 Cordis 教学示例，不是项目 API 文档。第 1–6 节
> 理解 Context、Service、effect 和并发控制；第 7–10 节看完整爬虫示例；
> 第 12 节看当前仓库对应关系。项目架构请优先阅读
> [module-dependencies.md](module-dependencies.md)、
> [preset.md](preset.md) 和 [websearch.md](websearch.md)。

## 目录

1. [目标与全貌](#1-目标与全貌)
2. [准备环境](#2-准备环境)
3. [第一个插件：Context 与 ctx.plugin](#3-第一个插件context-与-ctxplugin)
4. [用 Service 暴露抓取能力](#4-用-service-暴露抓取能力)
5. [用 effect 管理持续循环](#5-用-effect-管理持续循环)
6. [受控并发：不要 Promise.all 一把梭](#6-受控并发不要-promiseall-一把梭)
7. [CrawlerService：队列、去重、并发和事件](#7-crawlerservice队列去重并发和事件)
8. [Scheduler：持续调度与优雅停止](#8-scheduler持续调度与优雅停止)
9. [Agent 层：消费页面](#9-agent-层消费页面)
10. [组装完整示例](#10-组装完整示例)
11. [换成真实站点前必须知道的事](#11-换成真实站点前必须知道的事)
12. [和本仓库的关系](#12-和本仓库的关系)

<a id="1-目标与全貌"></a>

## 1. 目标与全貌

最终结构如下：

```text
Context（应用容器）
├─ FetcherService      ctx.fetcher    负责一次 HTTP 抓取
├─ CrawlerService      ctx.crawler    负责队列、去重、并发、链接发现
├─ scheduler 插件      每 N 秒触发一轮 crawlBatch
└─ agent 插件          监听 crawl/page，处理页面
```

四个部分通过 Cordis 的几种机制连接：

- `Service`：把能力挂到 `ctx` 上，例如 `ctx.fetcher`、`ctx.crawler`。
- `inject`：声明依赖，Cordis 会等被依赖的服务就绪后再启动插件。
- `ctx.effect()`：管理定时器、`AbortController` 等资源的清理。
- `Events`：爬虫发出页面/错误事件，Agent 订阅，二者不直接依赖。

Cordis 核心是插件生命周期和依赖注入框架，它**不提供**并发控制、任务队列
或调度器。这些是本教程要写的应用代码；Cordis 负责把它们组织成可加载、
可替换、可停止的插件。

先记住这几个概念：

| 概念 | 在这个爬虫里对应什么 |
| --- | --- |
| `Context` | 整个应用的服务容器 |
| `Service` | `FetcherService`、`CrawlerService` |
| `inject` | Crawler 依赖 fetcher；scheduler 依赖 crawler |
| `ctx.effect()` | 定时循环、`AbortController` 的清理 |
| `Events` | `crawl/page`、`crawl/error`，爬虫与 Agent 解耦 |
| `Fiber` | 一个已加载的插件实例；`dispose()` 停止它并清理资源 |

<a id="2-准备环境"></a>

## 2. 准备环境

新建一个练习目录，安装本教程对应的 Cordis 版本：

```sh
mkdir cordis-crawler
cd cordis-crawler
pnpm init
pnpm add @deepseek-ai/cordis@4.0.5
pnpm add -D typescript tsx @types/node
```

在 `pnpm init` 生成的 `package.json` 顶层加入下面的字段（保留已有字段）：

```json
{
  "type": "module"
}
```

它让 Node 以 ES Module 运行示例，顶层 `await` 才能用。也可以运行
`pnpm pkg set type=module`。

本教程用 `tsx` 直接运行 TypeScript，不需要先编译。创建文件后这样运行：

```sh
pnpm exec tsx <文件>
```

如果你在本仓库里练习，依赖已经安装好，可以在仓库根目录下建一个练习
子目录（例如 `.scratch/`），把示例文件放进去，然后在仓库根目录运行
`pnpm exec tsx .scratch/hello.ts`。如果放到仓库外，要先在那个目录按本节
安装依赖；否则 Node 找不到 `@deepseek-ai/cordis`。

> 官方资料：Cordis 源码位于 deepseek-harness 仓库的
> [`vendor/cordis`](https://github.com/deepseek-ai/deepseek-harness/tree/master/vendor/cordis)，
> 配套的[中文教程](https://github.com/deepseek-ai/deepseek-harness/tree/master/docs/cordis-tutorial)
> 和 [Core API](https://github.com/deepseek-ai/deepseek-harness/tree/master/docs/cordis-api)
> 也值得对照阅读。

<a id="3-第一个插件context-与-ctxplugin"></a>

## 3. 第一个插件：Context 与 `ctx.plugin`

创建 `hello.ts`：

```ts
import { Context } from '@deepseek-ai/cordis'

function hello(ctx: Context) {
  console.log('crawler plugin loaded')
}

const ctx = new Context()
await ctx.plugin(hello)
console.log('root context is ready')
await ctx.fiber.dispose()
```

运行：

```sh
pnpm exec tsx hello.ts
```

输出：

```text
crawler plugin loaded
root context is ready
```

逐行理解：

- `new Context()` 创建根容器。Cordis 不依赖全局变量，所有服务都从
  `ctx` 上取。
- `ctx.plugin(hello)` 把一个函数插件挂到当前上下文。`hello` 就是插件
  函数；Cordis 会异步启动它。
- `await ctx.plugin(...)` 等插件加载完成；`ctx.plugin` 返回的是一个
  **Fiber**，即这个插件实例的生命周期句柄。
- `ctx.fiber.dispose()` 卸载根插件及其所有子插件。这里没有资源，所以
  进程直接退出；后面的定时器、`fetch` 都会依赖这个清理动作。

插件有三种常见形态，本教程都会用到：

```ts
import type { Context } from '@deepseek-ai/cordis'

// 1. 函数插件
function fn(ctx: Context) {}

// 2. 对象插件
const obj = {
  name: 'my-plugin',
  apply(ctx: Context) {},
}

// 3. 类插件：继承 Service，见下一节
```

另一种等价的写法是“模块插件”：一个文件分别导出 `name`、`inject` 和
`apply`，使用时 `import * as plugin` 再交给 `ctx.plugin`。它和对象插件
本质相同；`name` 只是 fiber 和日志里的显示名，不要求和文件名一致。
后面的 `scheduler.ts` 和 `agent.ts` 就用这种写法。

<a id="4-用-service-暴露抓取能力"></a>

## 4. 用 Service 暴露抓取能力

爬虫需要 HTTP 抓取。我们把抓取做成一个服务，而不是在每个文件里直接
调用 `fetch`。这样以后要换代理、换 HTTP 客户端或加缓存，只需要替换
一个插件。

创建 `fetcher.ts`：

```ts
import { Service, type Context } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    fetcher: FetcherService
  }
}

export class FetcherService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'fetcher')
  }

  async get(url: string, signal?: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(10_000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

    const response = await fetch(url, {
      signal: combined,
      headers: { 'user-agent': 'CordisCrawlerTutorial/0.1' },
    })

    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)

    const type = (response.headers.get('content-type') ?? '').toLowerCase()
    if (!type.includes('text/html')) throw new Error(`not HTML: ${url}`)

    return await response.text()
  }
}
```

创建 `use-fetcher.ts`（独立文件，不要追加到 `fetcher.ts`）：

```ts
import { Context } from '@deepseek-ai/cordis'
import { FetcherService } from './fetcher.ts'

const ctx = new Context()
await ctx.plugin(FetcherService)

const html = await ctx.fetcher.get('https://example.com/')
console.log(html.length)

await ctx.fiber.dispose()
```

运行：

```sh
pnpm exec tsx use-fetcher.ts
```

这个例子会访问 `https://example.com/`，需要网络。想离线运行，可以直接
跳到第 10 节的本地服务器示例。

关键点：

- `super(ctx, 'fetcher')` 把实例注册为 `ctx.fetcher`。注册本身是 effect，
  提供方插件卸载时服务会自动移除。
- `declare module '@deepseek-ai/cordis'` 是 TypeScript 的声明合并，只影响
  类型，不产生运行时代码。没有它，运行时仍然能拿到 `ctx.fetcher`，但
  TypeScript 不知道这个属性。
- `AbortSignal.any([signal, timeout])` 同时响应两个取消源：调用方主动
  停止，或单次请求超过 10 秒。爬虫必须避免请求无限挂起。
- `content-type` 检查只接受 HTML。真实爬虫还应限制响应体大小，避免下载
  大文件。

Crawler 之后只依赖 `ctx.fetcher.get(...)`，不导入 `FetcherService` 这个
类。这就是服务边界。

`inject` 不是一次性的启动检查：如果提供方服务消失，依赖它的插件也会卸载；
服务恢复后会重新加载。这让热替换和优雅停止更可预测。

<a id="5-用-effect-管理持续循环"></a>

## 5. 用 effect 管理持续循环

定时器、连接、`AbortController` 不属于 Cordis 核心的内置注册 API，必须
放进 `ctx.effect()`，否则插件卸载后它们还会继续运行。

创建 `heartbeat.ts`：

```ts
import type { Context } from '@deepseek-ai/cordis'

export default {
  name: 'heartbeat',
  apply(ctx: Context) {
    ctx.effect(() => {
      const timer = setInterval(() => console.log('tick'), 500)
      return () => clearInterval(timer)
    }, 'heartbeat timer')
  },
}
```

另建 `run-heartbeat.ts`（独立文件）运行它，并在 1.6 秒后停止：

```ts
import { Context } from '@deepseek-ai/cordis'
import heartbeat from './heartbeat.ts'

const ctx = new Context()
await ctx.plugin(heartbeat)

await new Promise((resolve) => setTimeout(resolve, 1600))
await ctx.fiber.dispose()
console.log('stopped')
```

运行：

```sh
pnpm exec tsx run-heartbeat.ts
```

输出类似：

```text
tick
tick
tick
stopped
```

`ctx.effect()` 的规则：

- 传入的函数**立即执行**，用来申请资源。
- 它返回一个 disposer（清理函数）；插件卸载时 Cordis 调用这个 disposer。
- disposer 可以是异步的；`fiber.dispose()` 会等它完成。
- 同一个 fiber 里不同 effect 的 disposer 按注册的逆序启动；不同 effect 的
  异步 disposer 会并发执行；同一个 effect 通过生成器或数组返回的多个
  disposer 会按逆序依次执行。
- 第二个参数是可选的标签，只出现在 `ctx.fiber.getEffects()` 的诊断信息里；
  `'heartbeat timer'` 不是必需的。
- `ctx.on(...)`、`ctx.plugin(...)` 和 Service 注册本身已经是 effect，通常
  不需要你再手动包一层；定时器、`AbortController`、文件句柄这类资源才
  需要。

后面的持续爬虫循环，就是把这个模式换成“循环 + `AbortController`”。

> Cordis 生态里还有可清理的定时器辅助包；本教程使用原生定时器和
> `ctx.effect()`，不额外引入依赖，也更容易看清清理过程。

<a id="6-受控并发不要-promiseall-一把梭"></a>

## 6. 受控并发：不要 `Promise.all` 一把梭

下面这种写法很常见，但很危险：

```ts
const urls = Array.from({ length: 10_000 }, (_, i) => `https://example.com/${i}`)
await Promise.all(urls.map((url) => fetch(url)))
```

它会**同时**发起一万个请求：文件描述符、内存、目标站点都会被压垮，
而且一个请求失败会让整批 `Promise.all` 拒绝。

正确的做法是限制“同时进行中的任务数”。先看一个独立的小例子（保存为
`map-limit.ts`）：

```ts
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0

  async function run() {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await worker(items[index]!)
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, run)
  await Promise.all(runners)
  return results
}

const urls = ['https://example.com/', 'https://example.com/?a=1']
const results = await mapLimit(urls, 4, async (url) => {
  const response = await fetch(url)
  return `${url} -> ${response.status}`
})
console.log(results)

export {}
```

运行：

```sh
pnpm exec tsx map-limit.ts
```

这个例子也会访问 `example.com`，需要网络。

它的行为：

- 最多同时运行 `limit` 个 `worker`。
- 每个 worker 完成一个任务后再取下一个，像固定人数的工人从队列取货。
- `next++` 是同步操作，中间没有 `await`，所以多个 worker 不会拿到同一个
  下标。
- `items[index]!` 末尾的 `!` 是 TypeScript 的非空断言：`index` 已由前面的
  边界检查保证有效；它不会产生运行时检查。
- `results[index]` 保持输入顺序。
- 末尾的 `export {}` 只是把文件标记为 ES Module，让顶层 `await` 能通过
  TypeScript 检查；它没有实际导出。

`mapLimit` 适合“已知一批 URL”的场景。持续爬虫的 URL 是边抓边发现的，
所以下一节改用一个共享队列和 `pump()`，但核心思想相同：**同时最多只有
N 个任务在跑**。

生产代码还要在 worker 内部 `catch` 单条错误，避免一个坏链接让整批失败；
下面的 CrawlerService 会这样做。

<a id="7-crawlerservice队列去重并发和事件"></a>

## 7. CrawlerService：队列、去重、并发和事件

`CrawlerService` 负责四件事：

1. 把种子 URL 放进队列；
2. 用 `seen` 去重，避免同一轮重复抓取；
3. 用 `pump()` 维持最多 `concurrency` 个并发请求；
4. 每抓到一个页面，发出 `crawl/page` 事件，并把页面里的链接继续入队。

### 7.1 类型、解析函数和事件声明

`crawler.ts` 的上半部分：

```ts
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from './fetcher.ts'

export interface Page {
  url: string
  title: string
  text: string
}

export interface CrawlerOptions {
  concurrency?: number
  maxPages?: number
  maxQueue?: number
  sameOrigin?: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    crawler: CrawlerService
  }
  interface Events {
    'crawl/page'(page: Page): void
    'crawl/error'(url: string, error: Error): void
  }
}

function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function extractPage(url: string, html: string): Page {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? url
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
  return { url, title: compact(title), text: compact(text) }
}

function extractLinks(base: string, html: string): string[] {
  const links: string[] = []
  for (const match of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi)) {
    if (links.length >= 500) break
    const href = match[1]
    if (!href) continue
    try {
      const url = new URL(href, base)
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        url.hash = ''
        links.push(url.href)
      }
    } catch {
      // Ignore malformed links.
    }
  }
  return links
}
```

说明：

- `import type {} from './fetcher.ts'` 只加载类型声明，让 TypeScript 知道
  `ctx.fetcher`；它不会在运行时导入模块。
- `Page` 是爬虫交给 Agent 的最小数据结构。
- `declare module` 同时扩展了 `Context`（多出 `ctx.crawler`）和 `Events`
  （多出两个事件）。事件签名会约束 `ctx.on` 和 `ctx.emit`。
- 这里的 HTML 解析故意用最简单的正则，只用于教学。`extractLinks` 还限制
  单页最多收集 500 个链接，避免异常页面撑爆内存。真实项目应使用成熟的
  HTML 解析器，并处理相对链接、重定向、`<base>`、编码等问题。

### 7.2 并发队列实现

`crawler.ts` 的下半部分：

```ts
export class CrawlerService extends Service {
  static readonly inject = ['fetcher']

  private readonly concurrency: number
  private readonly maxPages: number
  private readonly maxQueue: number
  private readonly sameOrigin: boolean

  constructor(ctx: Context, options: CrawlerOptions = {}) {
    super(ctx, 'crawler')
    this.concurrency = Math.max(1, options.concurrency ?? 4)
    this.maxPages = Math.max(1, options.maxPages ?? 20)
    this.maxQueue = Math.max(1, options.maxQueue ?? 200)
    this.sameOrigin = options.sameOrigin ?? true
  }

  async crawlBatch(seeds: string[], signal?: AbortSignal): Promise<Page[]> {
    const queue: string[] = []
    const seen = new Set<string>()
    const origins = new Set<string>()
    const pages: Page[] = []
    let active = 0
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    const add = (urls: Iterable<string>) => {
      for (const raw of urls) {
        if (queue.length >= this.maxQueue) break

        let url: URL
        try {
          url = new URL(raw)
        } catch {
          continue
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') continue

        url.hash = ''
        const key = url.href
        if (seen.has(key)) continue
        if (this.sameOrigin && origins.size > 0 && !origins.has(url.origin)) continue

        seen.add(key)
        queue.push(key)
      }
    }

    for (const seed of seeds) {
      try {
        origins.add(new URL(seed).origin)
      } catch {
        // Ignore malformed seeds.
      }
    }
    add(seeds)

    if (queue.length === 0) return pages

    const pump = () => {
      if (signal?.aborted) queue.length = 0
      if (pages.length >= this.maxPages) queue.length = 0

      if (active === 0 && queue.length === 0) {
        resolveDone()
        return
      }

      while (
        active < this.concurrency &&
        pages.length + active < this.maxPages &&
        queue.length > 0
      ) {
        const url = queue.shift()
        if (!url) break
        active++

        void this.crawlOne(url, signal)
          .then((result) => {
            pages.push(result.page)

            try {
              this.ctx.emit('crawl/page', result.page)
            } catch (error) {
              this.ctx.logger.error(error)
            }

            if (pages.length < this.maxPages) add(result.links)
            else queue.length = 0
          })
          .catch((error: unknown) => {
            if (!signal?.aborted) this.reportError(url, error)
          })
          .finally(() => {
            active--
            if (active === 0 && queue.length === 0) resolveDone()
            else pump()
          })
      }
    }

    pump()
    await done
    return pages
  }

  private reportError(url: string, error: unknown): void {
    const normalized = error instanceof Error ? error : new Error(String(error))
    try {
      this.ctx.emit('crawl/error', url, normalized)
    } catch (listenerError) {
      this.ctx.logger.error(listenerError)
    }
  }

  private async crawlOne(url: string, signal?: AbortSignal): Promise<{ page: Page; links: string[] }> {
    const html = await this.ctx.fetcher.get(url, signal)
    return {
      page: extractPage(url, html),
      links: extractLinks(url, html),
    }
  }
}
```

这一段是整篇教程的核心，慢慢看：

- `static readonly inject = ['fetcher']`：Crawler 是类插件，用静态字段声明
  依赖。Cordis 会等 `ctx.fetcher` 就绪后再构造 Crawler；`crawlOne` 里可以
  放心使用 `this.ctx.fetcher`。如果应用里没有任何插件提供 `fetcher`，
  Crawler 会停在 PENDING（等待依赖的状态）：不报错，也不会运行。排查
  “插件没输出”时，先检查依赖服务是否存在。
- `queue` 存放待抓 URL，`seen` 记录本轮已经入队的 URL。`seen` 在
  `crawlBatch` 内部创建，所以**每一轮都可以重新抓取种子页面**；同一轮内
  不会重复抓同一个 URL。
- `add()` 负责解析 URL、只保留 http/https、去掉 `#fragment`、按 `seen`
  去重，并在 `sameOrigin` 为 true 时只保留种子源链接；`maxQueue` 限制
  队列长度，防止一个页面里的海量链接把内存撑爆。
- `active` 是当前进行中的请求数。`pump()` 只在 `active < concurrency` 时
  从队列取新任务，因此并发上限是硬的。
- `pages.length + active < maxPages` 让 `maxPages` 也成为硬上限：不会因为
  并发数大于剩余页数而多抓。达到上限后清空队列，等已发出的请求结束。
- 每个请求在 `.finally()` 里把 `active` 减一，然后再次调用 `pump()` 补位。
  当 `active === 0` 且队列为空时，`done` 兑现，`crawlBatch` 返回。
- 单个 URL 失败只发 `crawl/error`，不会中断整批，也不会在同一轮自动重试；
  `finally` 仍会释放并发名额。生产环境应另加重试队列或退避策略。
- `this.ctx.logger.error` 使用 Cordis 的日志服务；核心包默认只把日志
  收进内存缓冲区，不打印到控制台。示例中的可见输出仍用 `console`；
  需要控制台日志时，可以注册自己的 `ctx.logger.exporter(...)`。
- `ctx.emit('crawl/page', page)` 是同步广播，异步监听器不会被等待。如果
  Agent 处理页面的速度必须构成背压（backpressure：下游处理不过来时，
  反过来限制上游继续发送的速度），把 `.then` 回调改成 `async`，再用
  `await this.ctx.parallel('crawl/page', page)`；这样所有监听器完成后才会
  继续补位，但一个监听器抛错也会进入 `crawl/error` 路径。
- `AbortSignal` 一旦取消，`pump()` 会清空待抓队列；已经发出的请求会因
  `fetcher` 里的 `AbortSignal.any` 而中止。`crawlBatch` 等这些请求收尾后
  返回。

`maxPages` 是“每轮最多抓多少页”，不是全局总数。持续运行时，每一轮都会
重新抓取种子页；如果你需要跨轮全局去重，应该把 `seen` 换成带 TTL
（time-to-live，过期时间）的持久化存储（见第 11 节）。

<a id="8-scheduler持续调度与优雅停止"></a>

## 8. Scheduler：持续调度与优雅停止

有了 `crawlBatch`，持续爬取只需要一个循环：每一轮结束后等一会儿，再
开始下一轮。关键是这个循环必须能被 `ctx.fiber.dispose()` 停掉。

创建 `scheduler.ts`：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from './crawler.ts'

export const name = 'crawler-scheduler'
export const inject = ['crawler']

export interface SchedulerOptions {
  seeds: string[]
  interval?: number
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }

    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }

    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

export function apply(ctx: Context, options: SchedulerOptions): void {
  if (!options || !Array.isArray(options.seeds) || options.seeds.length === 0) {
    throw new Error('seeds must be a non-empty array')
  }

  ctx.effect(() => {
    const controller = new AbortController()
    const interval = options.interval ?? 3000
    let failures = 0

    const loop = (async () => {
      while (!controller.signal.aborted) {
        const started = Date.now()
        try {
          const pages = await ctx.crawler.crawlBatch(options.seeds, controller.signal)
          if (controller.signal.aborted) break

          failures = 0
          const elapsed = Date.now() - started
          console.log(`[scheduler] round finished: ${pages.length} pages in ${elapsed}ms`)
          await sleep(Math.max(0, interval - elapsed), controller.signal)
        } catch (error) {
          if (controller.signal.aborted) break
          failures++
          console.error(`[scheduler] round failed (${failures}/3):`, error)
          if (failures >= 3) {
            process.exitCode = 1
            break
          }
          await sleep(interval, controller.signal)
        }
      }
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) {
        console.error('[scheduler] fatal:', error)
        process.exitCode = 1
      }
    })

    return async () => {
      controller.abort()
      await loop
    }
  }, 'crawler-scheduler')
}
```

逐段解释：

- `export const inject = ['crawler']`：模块插件用导出的 `inject` 声明依赖。
  Cordis 会等 `ctx.crawler` 就绪后再调用 `apply`，所以循环里可以直接用
  `ctx.crawler`。也可以写成 `ctx.inject(['crawler'], (ctx) => { ... })`，
  它等价于 `ctx.plugin({ inject, apply })`；依赖变化时回调也会重新运行。
- `apply` 先检查 `seeds`：配置为空或类型不对时直接让插件加载失败，比让
  调度器每隔几秒重试一个必然失败的任务更容易发现。
- `ctx.effect(() => { ... })` 包住整个循环。effect 的主体立即执行，返回的
  异步 disposer 在插件卸载时执行。
- `controller` 同时传给 `crawlBatch` 和 `sleep`。卸载时 `controller.abort()`
  会让正在进行的 `fetch` 中止，也会让 `sleep` 立刻结束，不必等完整个
  `interval`。
- `while (!controller.signal.aborted)` + `await crawlBatch(...)` 保证**上一轮
  结束后才开始下一轮**，不会出现两轮同时爬、并发翻倍的情况。
- `elapsed` 是这一轮耗时，日志会打印它；`interval` 减去它才是需要等待的
  时间。如果一轮本身耗时超过 `interval`，`Math.max(0, ...)` 会让下一轮
  立即开始，仍然不重叠。
- `try/catch` 把 `crawlBatch` 的意外错误限制在单轮：记录错误后等待一个
  `interval` 再继续。`failures` 记录连续失败，第三次时设置非零退出码并
  停止，避免无限重试明显的代码错误。外层的 `.catch` 只兜底循环自身的
  致命错误，便于进程管理器（supervisor）发现。
- `return async () => { controller.abort(); await loop }` 是异步 disposer。
  Cordis 的 `fiber.dispose()` 会等它完成，因此进程不会在请求还没结束时
  就退出。

> 这里用普通 TypeScript 接口描述配置。Cordis 还支持导出 Standard Schema
> 作为 `Config`，在 `apply` 之前校验配置；本教程为了保持代码最小，省略了
> schema。

<a id="9-agent-层消费页面"></a>

## 9. Agent 层：消费页面

爬虫只负责把页面抓回来；真正的 Agent 逻辑（筛选、总结、写索引、调用
大模型）应该放在另一个插件里，通过事件消费页面。

创建 `agent.ts`：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from './crawler.ts'

export const name = 'page-agent'
export const inject = ['crawler']

export function apply(ctx: Context): void {
  const seen = new Set<string>()

  ctx.on('crawl/page', (page) => {
    if (seen.has(page.url)) return
    seen.add(page.url)

    // Replace this with your LLM call, index write, or alert.
    console.log(`[agent] ${page.title} <${page.url}> ${page.text.slice(0, 60)}`)
  })

  ctx.on('crawl/error', (url, error) => {
    console.error(`[agent] skipped ${url}: ${error.message}`)
  })
}
```

要点：

- `ctx.on(...)` 注册的监听器会自动随插件卸载，不需要手动 `removeListener`。
- Agent 不导入 CrawlerService 的运行时值；它只依赖 `crawler` 服务名和
  事件契约。以后换一个 Crawler 实现，只要它仍然发出 `crawl/page`，Agent
  就不用改。
- `seen` 在 Agent 层再做一次跨轮去重。因为 Crawler 的 `seen` 是每轮新建
  的，同一 URL 会在每一轮再次到达 Agent；这里可以过滤掉重复展示。
- 当前监听器是同步的，`ctx.emit` 不会等待异步逻辑。如果你把
  `console.log` 换成 `await summarize(page)`，需要把 Crawler 里的
  `ctx.emit` 改成 `await ctx.parallel`，否则异步任务会在页面事件返回后
  继续跑，爬虫无法对 Agent 形成背压。
- 真实 Agent 还要限制并发调用大模型的次数，并处理超时、重试和成本；
  不要让每个页面都无上限地触发一次模型请求。
- Cordis 还提供 `serial`、`bail`、`waterfall` 等事件分发模式；本案例只需要
  `emit` 和 `parallel`，其他模式见官方 Core API。

<a id="10-组装完整示例"></a>

## 10. 组装完整示例

目录结构：

```text
cordis-crawler/
├── fetcher.ts
├── crawler.ts
├── scheduler.ts
├── agent.ts
└── main.ts
```

`main.ts` 用一个本地 HTTP 服务当站点，这样示例不依赖外网，运行结果稳定：

```ts
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { FetcherService } from './fetcher.ts'
import { CrawlerService } from './crawler.ts'
import * as scheduler from './scheduler.ts'
import * as agent from './agent.ts'

const fixtures: Record<string, string> = {
  '/': '<title>Home</title><a href="/a">A</a><a href="/b">B</a>',
  '/a': '<title>Page A</title><a href="/c">C</a>',
  '/b': '<title>Page B</title>',
  '/c': '<title>Page C</title>',
}

const server = createServer((request, response) => {
  const html = fixtures[request.url ?? '/']
  response.setHeader('content-type', 'text/html; charset=utf-8')

  if (!html) {
    response.statusCode = 404
    response.end('<title>Not found</title>')
    return
  }

  // A small delay makes the concurrency visible.
  setTimeout(() => response.end(html), 100)
})

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
if (!address || typeof address === 'string') throw new Error('server has no port')
const base = `http://127.0.0.1:${address.port}/`

const ctx = new Context()
await ctx.plugin(FetcherService)
await ctx.plugin(CrawlerService, { concurrency: 3, maxPages: 10, sameOrigin: true })
await ctx.plugin(agent)
await ctx.plugin(scheduler, { seeds: [base], interval: 1000 })

await new Promise<void>((resolve) => {
  const stop = () => {
    clearTimeout(timer)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    resolve()
  }
  const timer = setTimeout(stop, 3000)
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
})

await ctx.fiber.dispose()
await new Promise<void>((resolve) => server.close(() => resolve()))
console.log('[demo] stopped')
```

运行：

```sh
pnpm exec tsx main.ts
```

输出（页面顺序和耗时数字可能不同，因为并发抓取不保证完成顺序）：

```text
[agent] Home <http://127.0.0.1:.../> Home A B
[agent] Page A <http://127.0.0.1:.../a> Page A C
[agent] Page B <http://127.0.0.1:.../b> Page B
[agent] Page C <http://127.0.0.1:.../c> Page C
[scheduler] round finished: 4 pages in 300ms
[scheduler] round finished: 4 pages in 300ms
[scheduler] round finished: 4 pages in 300ms
[demo] stopped
```

结合代码和输出可以看出：

- 首页里的 `/a`、`/b` 被发现，`/a` 里的 `/c` 也被发现；
- 本地服务每次响应延迟 100ms。首页抓完后才知道 `/a`、`/b`，这两个
  页面重叠抓取，最后再抓 `/c`，所以一轮约 300ms，而不是串行的 400ms；
- 1 秒间隔触发了三轮，但轮与轮之间不重叠；
- 3 秒后 `ctx.fiber.dispose()` 停止调度器，异步 disposer 等当前请求收尾，
  最后关闭本地服务器。

组合顺序的小提醒：`agent` 要在 `scheduler` 之前加载，否则第一轮页面可能
在事件监听器注册之前就发出。`inject` 只保证依赖服务存在，不保证“所有
感兴趣的监听者都已加载”；对启动顺序敏感时，显式安排加载顺序。

<a id="11-换成真实站点前必须知道的事"></a>

## 11. 换成真实站点前必须知道的事

在 `main.ts` 中删掉本地服务器相关代码，保留需要的 `import`，把组合部分
换成下面的配置；这里省略了 `import`：

```ts
const ctx = new Context()
await ctx.plugin(FetcherService)
await ctx.plugin(CrawlerService, {
  concurrency: 8,
  maxPages: 100,
  maxQueue: 500,
  sameOrigin: true,
})
await ctx.plugin(agent)
await ctx.plugin(scheduler, {
  seeds: ['https://example.com/'],
  interval: 60_000,
})
```

停止逻辑不要沿用上一节的三秒演示定时器。把上一节的整个停止块替换成：

```ts
await new Promise<void>((resolve) => {
  process.once('SIGINT', resolve)
  process.once('SIGTERM', resolve)
})
await ctx.fiber.dispose()
```

这会删除 `stop` 函数和 `setTimeout(stop, 3000)`，不会留下未定义的 `timer`。

上线前至少检查这些点：

- **遵守规则与 robots**：阅读**并自动执行**目标站点的 `robots.txt`、服务
  条款和 API 政策，尊重 `Crawl-delay`、`nofollow` 等规则；只抓允许的内容，
  不要绕过登录、验证码或反爬挑战。示例本身不解析 robots.txt，也不检查
  `rel="nofollow"`，上线前要在入队或请求前接入解析与缓存。注意本教程的
  fetcher 只接受 HTML，抓取 `text/plain` 的 robots.txt 需要单独的文本请求
  路径。本仓库的 `web_fetch` 只在非 2xx 响应上识别挑战页，不能保证识别
  所有 200 挑战页。
- **控制并发与速率**：4–16 是常见的起始范围；根据目标站点和自身资源调整。
  并发不是越大越好。`concurrency` 只是全局在途请求上限，不等于每秒请求数；
  即使只抓一个站点，也要按 host 限制 RPS（每秒请求数）和突发，抓多个站点
  时再按 host 分桶。
- **限制规模**：设置 `maxPages`、`maxQueue`、单页最大字节数、单次请求
  超时；不要把整个互联网放进内存。示例的 `FetcherService.get()` 直接调用
  `response.text()`，没有字节上限，生产环境应改成流式读取并在超限时中止
  （可参考本仓库 `web_fetch` 的 `readLimited`）。
- **限制域名**：`sameOrigin` 只跟随种子 URL 所在源的链接；多个种子会形成
  多个允许的源。真实爬虫通常使用 allowlist，而不是允许所有域名。
- **阻止内网地址**：在发起连接前校验目标主机和 DNS 解析结果，拒绝回环、
  链路本地、私有网段和非 http(s) 目标，避免被页面链接诱导去访问内网服务
  （SSRF）。只检查 `response.url` 是事后检查，不能阻止请求已经发出；优先
  使用目标 allowlist（允许列表）。本教程的本地示例特意使用 `127.0.0.1`。
- **处理重定向**：`sameOrigin` 只在链接入队时检查；`fetch` 默认自动跟随
  重定向，可能跳到另一个源。生产环境应使用 `redirect: 'manual'` 逐跳校验
  `Location`（协议、主机、DNS）后再请求，并限制跳转次数；同时让 fetcher
  返回最终 URL，避免用请求 URL 解析相对链接和去重。
- **识别自己**：示例里的 `CordisCrawlerTutorial/0.1` 只是占位；上线前换成
  带联系方式的 User-Agent，不要伪装成浏览器。
- **去重与更新**：跨轮全局去重需要持久化 `seen`，并设置 TTL。对支持的
  站点使用 `ETag` / `If-None-Match` 或 `Last-Modified`，只重新下载变化
  的页面。条件请求需要扩展 fetcher：发送 `If-None-Match` /
  `If-Modified-Since`，暴露响应头，并把 `304` 当作“未修改”而不是错误。
  Agent 的 `seen` 目前只按 URL 去重；若页面内容会变化，应结合内容哈希
  或定期清理去重表。
- **重试**：对 `429`、`5xx` 和网络错误做有上限的指数退避 + 抖动，并遵守
  `Retry-After`；不要对 `4xx` 盲目重试，也不要在用户取消后继续重试。示例
  的 fetcher 只抛出通用 `Error`，生产实现要保留状态码和响应头。
- **内容处理**：检查 `content-type`，限制响应体大小；真实 HTML 用解析器
  处理，正则只适合教学。尊重 `noindex`、`nofollow` 等页面语义。`fetch`
  不会执行 JavaScript，依赖前端渲染的 SPA 需要浏览器引擎；本教程只处理
  静态 HTML。
- **优雅停止**：把 `AbortController` 传给所有网络请求；在 `ctx.effect`
  的 disposer 中取消并等待收尾。不要依赖 `process.exit()` 硬停。
- **可观测性**：记录每轮页数、错误数、队列长度、请求耗时；为 `crawl/error`
  建立分类，而不是只打印一行日志。`crawl/error` 没有默认日志，若没有监听者，
  错误会被静默丢弃。
- **数据量**：`pages` 数组每轮最多保留 `maxPages` 个页面，但单页大小没有
  上限；Agent 的 `seen` 集合会跨轮增长。不要把整页 HTML 长期留在内存；
  处理完就释放或写入外部存储，并给去重表设置 TTL 或容量上限。
- **测试**：用本地 HTTP 服务器做确定性测试；对外网只做少量、低频的冒烟
  测试。

<a id="12-和本仓库的关系"></a>

## 12. 和本仓库的关系

本仓库的 `src/plugins/web-fetch/` 提供单页和有限批量抓取：`service.ts` 负责
provider 选择、显式 provider 和 fallback，`backends/` 负责 HTTP 请求、大小
限制、HTML 转文本、分页链接提取和错误诊断，但不维护队列，也不调度。

本教程的 `FetcherService` 对应它的“发起 HTTP 请求”职责；HTML 解析在
`CrawlerService` 里用正则简化实现，`CrawlerService` 还在此基础上增加队列、
并发、去重和链接发现。这些 crawler 相关代码目前只存在于本教程中，仓库里
没有对应的 `src/crawler` 或调度器实现。如果要把持续爬取接入本仓库，可以
按同样的插件边界新增一个 `crawler` 服务，再让 Agent 通过事件或工具调用
消费页面；不要把这些逻辑塞进 `web_fetch` 工具本身。

本仓库里已有的 Cordis 用法可以对照阅读：

- `src/core/tools/registry.ts`：`ToolRegistry extends Service`，注册为
  `ctx.tools`；
- `src/core/preset/registry.ts`：`PresetRegistry extends Service`，注册为
  `ctx.presets`，按 YAML 声明 mount/unmount 插件；
- `src/app/preset-loader.ts`、`src/app/preset-resolver.ts`：YAML 解析和
  插件模块映射；
- `src/plugins/websearch/service.ts`：`ctx.webSearch` 搜索能力 seam；
- `src/plugins/websearch/tool.ts`、`src/plugins/web-fetch/tool.ts`：模块插件 +
  `inject` + `ctx.effect()` 注册工具；
- `src/core/agent/index.ts`：`AgentService` 用 `static inject = ['agentLoop']`
  依赖 agent loop 服务；
- `src/core/agent-loop/index.ts`：模型/工具 turn loop；
- `src/app/tui.ts`：通过 `AgentService` 和工具事件渲染 TUI；
- `src/main.ts`：加载宿主服务、mount preset，最后 `ctx.fiber.dispose()`。

注意：本教程的 crawler/scheduler 代码仍然不在仓库中；仓库当前实现的是
tool/provider/preset/TUI 这一条链路。项目整体依赖和 preset 机制分别见
[module-dependencies.md](module-dependencies.md) 与 [preset.md](preset.md)。

继续阅读：

- [模块依赖图](module-dependencies.md)
- [Preset 与插件管理](preset.md)
- [Web Search 设计](websearch.md)
- [Web Fetch 设计](web-fetch.md)
- [Cordis 源码](https://github.com/deepseek-ai/deepseek-harness/tree/master/vendor/cordis)
- [Cordis 中文教程](https://github.com/deepseek-ai/deepseek-harness/tree/master/docs/cordis-tutorial)
- [Cordis 核心 API](https://github.com/deepseek-ai/deepseek-harness/tree/master/docs/cordis-api)
- [本仓库 README](../README.md)

---

## 附：示例代码的组装与运行

本教程的四个插件文件和 `main.ts` 就是上面展示的全部代码。注意
`crawler.ts` 由 7.1 和 7.2 两段按顺序拼接而成。把它们保存到同一目录后
运行：

```sh
pnpm exec tsx main.ts
```

如果只想验证并发队列，可以把 `main.ts` 里的本地服务器换成真实种子，
并把停止逻辑改成监听 `SIGINT` / `SIGTERM`：

```ts
await new Promise<void>((resolve) => {
  process.once('SIGINT', resolve)
  process.once('SIGTERM', resolve)
})
await ctx.fiber.dispose()
```

然后按 Ctrl-C 停止。`await` 会触发调度器的异步 disposer，并等待在途请求
结束后退出；同时处理 `SIGTERM` 也能适配容器和进程管理器的停止信号。
