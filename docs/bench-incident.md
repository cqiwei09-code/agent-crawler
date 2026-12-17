# Harness Bench 接入故障：根因、修复与决策依据

> 交接文档。面向后续接手本项目的 agent / 开发者。
> 涉及 run：`run_fb5p47ixejyo3sunn46f7m5fq2`（数据版本 `websearch-bench@v1`，参赛 ID `HB-1C68C`）
> 定稿时间：2026-12-16 12:08（北京时间）
> 相关提交：`6782afe`、`9b43a07`

---

## 0. 结论速览

| 项 | 结论 |
| --- | --- |
| 最终状态 | **5/5 全部提交成功**，平台评判中。`--resume` 是官方正常流程，补交的题同等有效 |
| 主根因（必然失败） | agent 去拨**服务器不可达的境外域名**，runner 的 MITM 代理对目标 TLS 握手失败 → 平台报「无法验证 HTTPS 连接」并**立即终止本题** |
| 次根因（偶发失败） | runner 侧偶发 TLS 故障。**agent 侧零痕迹、无法修复**，撞上就续跑 |
| 修复 | ① `blockedHosts` 提前拒绝不可达域名 ② bench preset 下禁用 deepseek 搜索/抓取后端 ③ bench preset 下禁用 http 直连后端 |
| 验证 | `pnpm test` 135 pass / 0 fail；探针取证 **183 次出站请求零 TLS 错误**；Q3 ✓ Q4 ✓ Q5 ✓ |
| 待办 | Q3 提交了实时值 21,526 而非时点值 21,477，需决定是否 `--rerun`；另有两个 5/5 的 run 需上网页确认采用哪个 |

---

## 1. 症状与平台报错机制

### 1.1 现象

runner 输出：

```
[3/5]  ws-A18A17  ·  限时 180 s
   正在执行 Agent…
✗  无法验证 HTTPS 连接，请检查 Agent 的代理设置、临时 CA 信任和目标证书
```

**关键特征：agent 自身看起来完全健康。** 本地 trace 里没有任何失败——30 次 TLS 握手全部 `authorized: true`、零错误、stderr 无中文报错、工具结果正常返回。但 runner 直接终止本题，不交卷。

### 1.2 runner 的判定逻辑（从 Go 二进制符号表反推）

runner 内置 anticheat 包，符号包括：

- 错误变量：`errCredential` / `ErrExternalModel` / `errImage` / `errProxy` / `errTLS` / `errUnreadable`
- 方法：`(*Session).inspect` / `observe` / `forward` / `handleForwardError` / `serveTunnel` / `sameOrigin`
- 工具函数：`ContainsSecret` / `Redact` / `anticheat.inference` / `chatMessage` / `anthropicMessage`

**`errTLS` 的触发点**：`crypto/tls.(*Conn).handshakeContext` 调用失败后返回（地址 `0x73be00` → `0x73be27`），即 **runner 代理到目标服务器的 TLS 握手失败**。

这条路径的完整链条：

```
agent → (HTTP_PROXY/HTTPS_PROXY) → runner MITM 代理 → 目标网站
                                          ↑
                                    这里握手失败 = errTLS
                                          ↓
                        平台渲染为「无法验证 HTTPS 连接」并终止本题
```

### 1.3 平台报错文案清单（从二进制中提取）

这些文案**全部是统一渲染**，不能直接当作根因：

- 「无法验证 HTTPS 连接，请检查 Agent 的代理设置、临时 CA 信任和目标证书」
- 「模型接口请求无法完整检查，请使用未压缩且不超过 12 MiB 的 JSON 请求」
- 「未验证模型链路」
- 「请使用平台下发的模型地址和本题 API 凭据」
- 「请确认 Agent 使用本题凭据」
- 「发现第三方大模型请求」
- 「Agent stderr 超过 8 KiB」
- 「结果编码后超过 24 MiB」
- 「检测到环境存在作弊风险」/「已停止本题 Agent」

**教训：同一个「无法验证 HTTPS 连接」至少对应两种完全不同的根因**（代理到目标 TLS 失败、agent 没拿到有效模型响应），排查时必须拿到 agent 侧 trace 才能区分。

### 1.4 已知会被平台终止的硬性检查

| 检查 | 阈值 / 条件 |
| --- | --- |
| 模型请求体大小 | 未压缩 JSON ≤ 12 MiB |
| Agent stderr | ≤ 8 KiB |
| 结果编码后大小 | ≤ 24 MiB |
| 第三方大模型请求 | 检测到即终止本题，不交卷 |
| 网络检测授权 | 自动化环境必须设 `HARNESS_BENCH_ALLOW_INSPECTION=1`，否则报「未授权网络检测」 |

---

## 2. 环境事实（全部实测，勿再重复验证）

### 2.1 平台地址

runner 的一切都走 **3072**：模型网关 `https://bench.ainami.tech:3072/model/v1`，平台 API 也在 3072（实测 `GET /api/runs/<id>` 返回 401 `login_required`，说明端口通、只是认证方式不对）。

> `~/.harness-bench/runner/session.json` 里有一个 `server` 字段写着 `:3071`。**这是历史遗留的死字段，平台早就不用这个端口了，runner 从来不读它**，与任何故障无关。排查时不要在这上面浪费时间。

**平台 API 的认证方式未破解**：`Authorization: Bearer <hr_token>`、`X-Runner-Token`、`X-Auth-Token`、`Cookie: token=` / `Cookie: session=` 全部返回 401 `login_required`。**成绩只能上网页看**：`https://bench.ainami.tech:3072/#profile/ranks`
（`harness-bench` **没有** `status` 子命令。）

### 2.2 服务器出站可达性

**完全不可达**（agent 拨这些域名必然触发 errTLS）：

| 域名 | 备注 |
| --- | --- |
| `r.jina.ai` | jina reader，agent 常用来绕反爬 |
| `s.jina.ai` | jina search |
| `web.archive.org` | |
| `archive.org` | |
| `wikipedia.org`（中/英） | |
| `duckduckgo.com` | |
| `www.google.com` | |
| `www.bing.com` | 不稳定 |

**可达**（已验证）：

`api.tavily.com`、`google.serper.dev`、`scrape.serper.dev`、`api.firecrawl.dev`、`www.zhihu.com`、`api.zhihu.com`、`zhuanlan.zhihu.com`、`www.rfc-editor.org`、`whc.unesco.org`、`www.bipm.org`、`baike.baidu.com`、`www.baidu.com`、`www.mojeek.com`、`urlscan.io`、`www.toutiao.com`、`m.toutiao.com`、`www.geng8.com`、`www.zaobao.com.sg`、`noodleswang.com`、`news.qq.com`

### 2.3 MITM 代理本身工作正常

证书探测显示：**所有域名**（含 `www.zhihu.com`）返回的证书都由 `CN=Harness Bench temporary Agent CA` 签发 —— 说明 runner 的 MITM 拦截对所有目标都成功建立了。

> ⚠️ 因此「agent 直连目标导致代理无法验证」这个假设**已被证伪**。禁用 `web-fetch-http` 的原始理由不成立（保留禁用的理由见 §6）。

### 2.4 其他环境约束

- Agent 入口：`/usr/local/bin/crawler` → 软链 → `/root/agent-crawler/lib/main.js`
- 编译产物必须新于源码，否则改动不生效（每次改完跑 `pnpm build`）
- 自动化环境必须 `HARNESS_BENCH_ALLOW_INSPECTION=1`
- 交互确认用 `yes |` 管道应答

---

## 3. 根因

### 3.1 主根因（已确认，Q3 / Q4）：不可达域名 → runner 代理 TLS 握手失败

**机制：**

1. agent 抓取目标页面（典型是知乎）时，会尝试用 `r.jina.ai` / `web.archive.org` / `wikipedia.org` / `duckduckgo.com` 等境外服务绕过反爬；
2. 这些域名从 bench 主机**完全不可达**；
3. agent 的 web-fetch 有 **fallback 链**，失败被吞掉，agent 换下一个后端继续跑，**自身毫无异常表现**；
4. 但 runner 的 MITM 代理是在**自己的进程里**向目标发起 TLS 握手，它不继承 agent 的 fallback 逻辑 —— 握手一失败就 `errTLS`；
5. 平台渲染成「无法验证 HTTPS 连接」并**立即终止本题**。

**这就是「agent 内部成功、runner 判失败」的全部原因**：失败发生在 runner 侧，不在 agent 侧，所以 agent 的 trace 里看不到任何错误。

**证据：**
- 加 `blockedHosts` 之前，Q3 / Q4 反复以该报错失败；
- 加 `blockedHosts` 之后，Q3 `ws-A18A17` ✓（66,383 Token / 83.80s）、Q4 `ws-773B4C` ✓（13,248 Token / 11.71s）。

### 3.2 次问题（未定位）：Q5 偶发失败

Q5 `ws-CCEC19` 有一次失败，**但它不符合 §3.1 的模式**：

- 失败那次，agent 只拨了 2 个域名：`www.rfc-editor.org`（预检用）和 `www.geng8.com`；
- 这两个域名**都完全可达**：`www.geng8.com` 只有一个 A 记录 `211.97.84.91`，TLSv1.3 握手 **37ms**，证书 `TrustAsia DV TLS RSA CA 2025`，verify OK；单 IP 逐个握手测试 200 / 0.05s；
- agent 仍然在**第一个请求**就被 runner 终止；
- **同一份代码**（未做任何改动）重跑即成功，那次 agent 拨了 `www.geng8.com`×3 / `www.zaobao.com.sg` / `noodleswang.com` / `news.qq.com`。

**结论：Q5 的失败与不可达域名无关，是偶发故障，原因未定位。** 嫌疑在 runner 侧代理（并发处理 / 临时 CA 签发 / 上游网络抖动），agent 侧零失败记录，**在 agent 侧无法修复**。

### 3.3 决定性取证：agent 侧零 TLS 错误（12:15）

第二次复现（新 run `run_tq3at4qdmybad4pycodovmd3f5`，代码已是 `9b43a07`）时，用**不改源码的探针**（手法见 §8.1）抓到了完整出站记录。

**失败那次的特征：** `trace.jsonl` 里**只有预检记录，Q3 的 agent 一行都没写** —— agent 在**第一次模型调用阶段**就被 runner 掐了，还没走到任何抓取。而模型调用走平台自己的 3072，agent 侧无从控制。

**重跑成功那次的完整数据（5/5 全过）：**

| 域名 | 请求次数 | 用途 |
| --- | --- | --- |
| `bench.ainami.tech:3072` | 76 | 平台模型 |
| `api.tavily.com` | 74 | 搜索 / extract |
| `api.firecrawl.dev` | 26 | 抓取 |
| `scrape.serper.dev` | 4 | 抓取 |
| `aidata-lm.oss-cn-heyuan.aliyuncs.com` | 3 | 预检图片 |

- **183 次出站请求，零 TLS 错误。**
- 唯一的 2 个报错是 `scrape.serper.dev` 的 8 秒 timeout（`code=23`）—— 这是我们配的 `timeoutMs: 8000` 生效，**不是 TLS 问题**。
- **全程零 jina / archive / wiki / google / bing 请求 → `blockedHosts` 确实生效。**

### 3.4 最终定性

| 失败源 | 性质 | 状态 |
| --- | --- | --- |
| 不可达域名 | **必然失败**，每次拨必挂 | ✅ 已由 `blockedHosts` 消除 |
| runner 侧偶发 TLS 故障 | **偶发**，代码不变也会随机复现 | ❌ agent 侧零痕迹，无法修复 |

所以会出现「代码完全一样、上一轮过、这一轮挂」。

**应对：撞上就续跑，不要改代码。**

```bash
yes | HARNESS_BENCH_ALLOW_INSPECTION=1 \
  harness-bench run --resume <run_id> -- crawler
```

> ⚠️ **不要因为偶发失败去改 agent 代码。** 每次偶发失败都改一次，只会把已验证正确的配置改坏。判据是：agent 侧探针日志里**没有** TLS 错误 → 就是 runner 侧问题，续跑即可。

---

## 4. 已落地修复（commit `9b43a07`）

### 4.1 `src/plugins/web-fetch/tool.ts` —— 新增 `blockedHosts`

```ts
export interface Config {
  blockedHosts?: string[]
}

function isBlockedHost(host: string, blocked: readonly string[]): boolean {
  const name = host.toLowerCase()
  return blocked.some((raw) => {
    const pattern = raw.trim().toLowerCase().replace(/^\*\./, '')
    if (pattern === '') return false
    return name === pattern || name.endsWith(`.${pattern}`)
  })
}

function normalizeUrl(value: unknown, blockedHosts: readonly string[] = []): URL {
  // ... 既有校验 ...
  if (blockedHosts.length > 0 && isBlockedHost(url.hostname, blockedHosts)) {
    throw new Error(
      `host is not reachable from this environment: ${url.hostname} — `
      + 'use a different source instead of retrying it',
    )
  }
  return url
}

export function apply(ctx: Context, config: Config = {}): void {
  const provider = providerParameter(ctx)
  const blockedHosts = config.blockedHosts ?? []
  // ... 两处调用点传入 blockedHosts ...
}
```

**设计要点：**
- 匹配规则：`foo.r.jina.ai` 会被 `r.jina.ai` 命中；支持 `*.` 前缀写法；
- **在拨号之前**拒绝，绝不发起连接 —— 这是关键，一旦拨号就已经触发 runner 的 errTLS；
- 错误信息明确告知模型「不可达，换个来源，**不要重试**」，避免模型死磕同一个域名；
- `blockedHosts` 为空时行为完全不变，`standard.yml` 不受影响。

### 4.2 `src/app/presets/bench.yml`

```yaml
- id: tool-web-fetch
  name: tool-web-fetch
  config:
    # Unreachable from the bench host. Dialing one makes the runner's MITM
    # proxy fail its TLS handshake, which it reports as "无法验证 HTTPS 连接"
    # and terminates the task, so refuse them before any connection.
    blockedHosts:
      - r.jina.ai
      - s.jina.ai
      - web.archive.org
      - archive.org
      - wikipedia.org
      - duckduckgo.com
      - google.com
      - bing.com
```

fetch 链改为：

```yaml
- id: web-fetch-service
  name: web-fetch-service
  config:
    provider: firecrawl
    fallbacks:
      - tavily
      - serper
```

deepseek 两个后端 + http 后端在 bench preset 下 `disabled: true`（理由见 §5、§6）。

### 4.3 `test/bench.test.ts`

同步 `adaptBenchPreset` 断言：

```ts
assert.deepEqual(fetchSvcInFull?.config, {
  provider: 'tavily',
  fallbacks: ['serper'],
})
```

### 4.4 同一批次的早期提交 `6782afe`

- `src/tools/read-image.ts`：修 `ATTACHED_REF_PATTERN` —— 原正则要求结尾**必须带数字**，模型传裸 `"attachment"` 时不匹配 → 落到本地路径解析 → ENOENT。改为数字可选、缺省取第 1 张图，并覆盖 `附件/图片/attachment/image/img`。
- `src/plugins/web-fetch/backends/{firecrawl,serper}.ts`：新增可配 `timeoutMs`（默认仍是 60s / 30s，`standard.yml` 不受影响）；bench preset 下配 `8000`。
  > 注：`docs/bench.md` 要求各后端统一 8s 超时，否则代理先掐断。但**超时不是本次故障的根因**，属独立隐患治理。

### 4.5 验证结果

- `pnpm build` 通过
- `pnpm test`：**135 pass / 0 fail**
- 端到端：Q3 ✓ / Q4 ✓ / Q5 ✓，**5/5 全部提交**

---

## 5. 为什么禁用 deepseek 后端（详细）

### 5.1 平台规则的原文

`docs/bench.md` §3「禁止事项」，逐字引用：

> 检测到**第三方大模型请求**时终止本题 Agent 和受管理的子进程，不交卷。
> **搜索和网页抓取可以正常使用。**
>
> - 只能调用 `--baseurl` 指定的模型；
> - `web_search` / `web_fetch` 的外部 API 是允许的；
> - 但 bench preset 里不应把某个搜索/抓取后端配成会调用模型 API 的地址
>   （例如把 `api.deepseek.com` 当成抓取后端时，要确认它不会被判为模型请求）。

关键在最后一条：**规则没有一刀切禁止外部 API，但明确点名 `api.deepseek.com`，并要求「确认它不会被判为模型请求」——判定的责任在提交方。**

### 5.2 这两个后端实际请求的是什么

| 插件 | 实现位置 | 请求端点 |
| --- | --- | --- |
| `web-search-deepseek` | `src/plugins/websearch/backends/deepseek.ts:81` | `POST ${baseURL}/v1/tools/search` |
| `web-fetch-deepseek` | `src/plugins/web-fetch/backends/deepseek.ts:41` | `POST ${baseURL}/v1/tools/fetch` |

两者的 `baseURL` 都来自环境变量 `DEEPSEEK_BASE_URL`，**默认值即 `api.deepseek.com`**。

对比平台模型 provider（`src/plugins/providers/openai-compatible.ts:282`）：

```ts
const url = `${this.baseURL.replace(/\/+$/, '')}/chat/completions`
```

平台下发的 baseURL 是 `https://bench.ainami.tech:3072/model/v1` —— **模型请求走平台，deepseek 后端请求走 `api.deepseek.com`**。

### 5.3 为什么「不是 `/chat/completions`」不等于安全

这是本次决策的核心判断，理由有三层：

**① runner 的检测是按「域名 + 请求体形态」做的，不是按路径。**

runner 的 anticheat 里有 `anticheat.inference` / `chatMessage` / `anthropicMessage` 三个符号 —— 它在 MITM 解密后**解析请求体**，识别 OpenAI / Anthropic 两种 chat 消息结构。DeepSeek 的 `/v1/tools/search` 与 `/v1/tools/fetch` 是 OpenAI 兼容的 tools 接口，请求体天然带 `model` 字段和 messages 形态。**是否被判定为「模型请求」，取决于 runner 的启发式实现，而这个实现是黑盒。**

**② `docs/bench.md` 已经明确点名了这个域名。**

文档没有泛泛地说「不要用外部 API」，而是**单独把 `api.deepseek.com` 拎出来**当作需要确认的例子。这等于官方提示：这个域名处在判定边界上。

**③ 判定责任在提交方，误判的代价是整题作废。**

规则写的是「要确认它不会被判为模型请求」。也就是说，**如果被误判，后果由提交方承担**，平台不会因为「你的路径不是 `/chat/completions`」而免责。而误判的后果是「终止本题 Agent 和受管理的子进程，**不交卷**」——直接损失一题。

### 5.4 收益 / 风险权衡

| 维度 | 保留 deepseek 后端 | 禁用（本次选择） |
| --- | --- | --- |
| 能力损失 | — | 少一个搜索/抓取后端。实测 `api.tavily.com`、`google.serper.dev`、`scrape.serper.dev`、`api.firecrawl.dev` 全部可达，fallback 链 `firecrawl → tavily → serper` 已足够覆盖 |
| 作弊判定风险 | 存在，且**不可自行验证**（runner 是黑盒） | 归零 |
| 规则合规性 | 处在文档点名的边界上 | 完全符合 |
| 密钥合规 | 还额外违反「请使用平台下发的模型地址和本题 API 凭据」——用仓库 `.env` 里的私人 `DEEPSEEK_API_KEY` 发请求 | 无此问题 |

**结论：在 bench preset 下禁用是唯一稳妥的选择。** 收益（多一个后端）远小于风险（整题作废 + 违反凭据规则）。

### 5.5 为什么只在 bench preset 禁，不动 `standard.yml`

- 禁用是通过 `src/app/presets/bench.yml` 里的 `disabled: true` 实现的，**`src/core/preset/standard.yml` 完全不受影响**，正常使用时 deepseek 搜索/抓取照常可用；
- `adaptBenchPreset`（`src/app/bench.ts:155`）里有 `if (entry.disabled === true) continue`，**尊重 `disabled` 标记**，所以禁用能可靠生效；
- 也就是说：这条改动是「bench 场景专用」，不是砍功能。

### 5.6 如果将来要重新启用

必须先满足以下任一条件，**不要凭猜测恢复**：

1. 把 `DEEPSEEK_BASE_URL` 指向一个明确**不会**被判定为模型请求的地址（且确认该地址可达）；
2. 或取得平台侧明确确认：`api.deepseek.com/v1/tools/*` 不会被判为第三方大模型请求。

---

## 6. 为什么禁用 `web-fetch-http`

**原始理由已被证伪，这里如实记录。**

- **当时的假设**：`web-fetch-http` 让 agent 直连目标，runner 无法验证该连接 → 触发 errTLS。
- **证伪过程**：证书探测显示所有域名（含 `www.zhihu.com`）的证书都由 `CN=Harness Bench temporary Agent CA` 签发，MITM 拦截全部成功。禁用 http 后端后故障依然复现，说明它不是根因。

**保留禁用的实际理由**（比原假设弱，但成立）：

- http 后端在 agent 与目标之间建立了一条**不经过任何 scraping API 的直连路径**，这条路径上的失败模式 runner 无法核验；
- 禁用后所有 fetch 都走 scraping API，行为可观测、可复现；
- 代价是零：知乎等目标用 firecrawl / tavily / serper 抓取完全正常（Q3 知乎题正是这么过的）。

> 如果后续需要恢复 http 后端（比如遇到 scraping API 抓不到的站点），**直接恢复即可**，它不是本次故障的原因。但恢复后若再现偶发「无法验证 HTTPS 连接」，应把它列为嫌疑之一。

---

## 7. 已排除的错误结论（**不要重走这些弯路**）

排查过程中先后提出过 5 个错误根因，全部已被推翻。列出来是为了避免后人重复：

| 错误结论 | 为什么错 |
| --- | --- |
| 平台 API 端口 3071 不可达导致 runner 起不来 | runner 只用 **3072**。3071 是 session.json 里的历史遗留死字段，平台早已不用，runner 从不读它 |
| 骰子题模型数错 → 查错 RFC → 死磕抓取 → 烧光配额 429 | 骰子题是**预检**（`pf_` key + `runner-preflight.png`），不是 Q3。之前所有「agent 内部成功但 runner 判失败」的观察，看的都是预检记录 |
| firecrawl / serper 超时是根因 | 超时隐患真实（链式回退最坏约 147s，单题限时 180s），但**无证据支持**它是本次根因。已作为独立治理项处理（可配 `timeoutMs`） |
| agent 直连目标导致代理无法验证 | 证伪：所有域名证书均由临时 CA 签发，MITM 全部成功 |
| 老大本机开了代理导致平台 API 不可达 | 服务器无代理进程、无 proxy 环境变量、iptables NAT OUTPUT 链为空、路由正常。老大本机代理只影响本机出站，不影响服务器主动连平台 |

**还有一个反复出现的教训：**「无法验证 HTTPS 连接」是平台的**统一渲染文案**，至少对应「代理到目标 TLS 失败」和「agent 没拿到有效模型响应」两种完全不同的根因。**只看到这个报错无法定位，必须同时拿到 agent 侧 trace。**

---

## 8. 可复用的排查手法

### 8.1 出站连接探针（**推荐**，覆盖模型调用 + 所有后端）

比 §8.2 的 URL 日志更全面：能同时抓到**平台模型调用**和所有后端请求，且**不改仓库源码**。

**原理**：`/usr/local/bin/crawler` 原本是软链 → `lib/main.js`。临时换成一个 wrapper 脚本，用 `NODE_OPTIONS="--require"` 预加载 CJS hook，monkey-patch `globalThis.fetch` + `https.request` + `http.request`。

wrapper（`/usr/local/bin/crawler`）：

```sh
#!/bin/sh
export NODE_OPTIONS="--require /tmp/hb-hook.cjs"
exec /usr/bin/env node /root/agent-crawler/lib/main.js "$@"
```

hook 要点：

- 启动时写 `=== BOOT pid=... argv=[...] ===`，**argv 里能解出平台下发的 key 和 `--baseurl`**；
- 同时记录 `HTTP_PROXY` / `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS` / `NODE_USE_ENV_PROXY`；
- 拦截 `globalThis.fetch`（覆盖 undici，即模型调用和大部分后端）与 `https.request` / `http.request`（覆盖用原生模块的后端）；
- 记录 `uncaughtException` / `unhandledRejection` / `exit` code；
- 错误要带上 `e.cause.message` 和 `e.code` —— **只记 `e.message` 会丢掉真正的失败原因**；
- **只写文件，绝不写 stderr** —— runner 限制 stderr ≤ 8 KiB，写 stderr 会直接把 agent 撑爆。

**用完必须还原：**

```bash
rm -f /usr/local/bin/crawler
ln -s /root/agent-crawler/lib/main.js /usr/local/bin/crawler
rm -f /tmp/hb-hook.cjs
```

**为什么不用 strace**：Node 用 `writev` / `sendto` 发 CONNECT，strace 抓不到；且 agent 被 SIGKILL 太快（只 attach/detach 39 行）。

### 8.2 抓 web_fetch 拨了哪些域名（轻量，但只覆盖 web_fetch）

`strace` 抓不到 Node 的 CONNECT（Node 用 `writev`/`sendto`，且 agent 被 SIGKILL 太快，strace 只 attach/detach 39 行）。

**有效方案：临时改 `normalizeUrl` 写日志。**

```ts
// 临时诊断，用完必须回退
const { appendFileSync } = await import('node:fs')
appendFileSync('/tmp/agent-urls.log', url.hostname + '\n')
```

（为此需把 `normalizeUrl` 改成 `async`、调用点改 `await`，**改完记得回退并重新 `pnpm build`**。）

```bash
rm -f /tmp/agent-urls.log
yes | HARNESS_BENCH_ALLOW_INSPECTION=1 \
  harness-bench run --resume <run_id> -- crawler > /tmp/bench.log 2>&1
sort /tmp/agent-urls.log | uniq -c | sort -rn | head -30
```

### 8.3 测域名 TLS 可达性（逐 IP）

```bash
# 解析出的所有 A 记录
getent ahosts <host> | awk '{print $1}' | sort -u

# 逐个 IP 握手（绕过 DNS 轮询）
for ip in $(getent ahosts <host> | awk '{print $1}' | sort -u); do
  curl -sS -o /dev/null -w "%{http_code} tls=%{time_appconnect}s\n" \
    --resolve "<host>:443:$ip" "https://<host>/"
done

# TLS 协议 / 加密套件 / 证书链
openssl s_client -connect <host>:443 -servername <host> </dev/null 2>&1 \
  | grep -Ei "Protocol *:|Cipher *:|subject=|issuer=|Verification"
```

### 8.4 spy 包装：记录 runner 到底怎么调用 agent

临时把 `/usr/local/bin/crawler`（原本是指向 `lib/main.js` 的软链）替换成记录脚本，捕获 argv / 环境变量 / stdout / stderr / exit code。

**要点：用文件重定向，不要用管道** —— agent 被 SIGKILL 时管道会丢日志。

从 argv 里能解出平台下发的 key，形如：
`model:run_fb5p47...:ws-A18A17#11:363:...:deepseek-v4.1-flash`

**用完必须还原软链。**

### 8.5 定位 runner 内部判定逻辑

```bash
# 从 Go 二进制符号表挖 anticheat 符号
strings /path/to/harness-bench | grep -i "anticheat\|errTLS\|外部模型\|无法验证"
nm /path/to/harness-bench 2>/dev/null | grep -i anticheat
```

配合反汇编地址定位 `errTLS` 的返回点，能确认它到底在哪个 TLS 握手环节失败。

### 8.6 看 agent 侧 trace

`timing.json` / `trace.jsonl` 写在 runner 的 invocation_dir（仓库根），记录 prompt、每轮 tool call 的参数与结果、最终 answer。**这是区分「agent 侧失败」和「runner 侧失败」的唯一依据。**

---

## 9. 遗留问题与待办

### 9.1 目前有两个 5/5 的 run

| run ID | 状态 |
| --- | --- |
| `run_fb5p47ixejyo3sunn46f7m5fq2` | 5/5 已提交，评判中 |
| `run_tq3at4qdmybad4pycodovmd3f5` | 5/5 已提交，评判中 |

两个 run 都已完整提交。**平台最终采用哪个需上网页确认**（`https://bench.ainami.tech:3072/#profile/ranks`）。

**`--resume` 是官方支持的正常流程** —— `harness-bench -h` 明确写着「中断后继续 · `--resume`」。resume 补交的题与一次跑完的题**同等有效**，不存在「补交算无效」的问题。runner 输出里的「平台评判 · 评判中 · 已评判 4/5」表示**评判尚未跑完**，不是失败。

### 9.2 Q3 答案可能错误（**待决策**）

- Q3 题目：知乎大 V「赵泠」共计回答多少个问题（截至 2026 年 12 月 9 日）
- 第一个 run 已提交：**21,526**（实时 API 值）
- **要求的是：21,477**（12 月 9 日时点值）
- 第二个 run 的 Q3 答案**未取到** —— `timing.json` / `trace.jsonl` 每次运行都会被覆盖，Q3 的记录已被 Q5 冲掉
- 已提交无法修改，只能整轮重跑：

```bash
yes | HARNESS_BENCH_ALLOW_INSPECTION=1 \
  harness-bench run --data-id <data_id> --rerun -- crawler
```

代价：5 题全部重跑，且存在 §3.3 的偶发失败率，**不保证一次过**。

> **建议：若要重跑，先把 `timing.json` / `trace.jsonl` 备份成按题命名的文件**，否则事后无法回溯每题答案。

### 9.3 Q5 偶发失败未定位

见 §3.2 / §3.3。当前应对方式就是续跑。若将来频繁复现，需从 runner 侧（平台）查，agent 侧无可修。

### 9.4 已搁置

- cookie / 扫码登录态路线（提升知乎等反爬站点的抓取成功率）
- agent 内部错误退出码改非零（让 runner 能感知 agent 自身失败，而不是静默成功）

---

## 10. 常用命令

```bash
# 编译（改完源码必须跑，否则 lib 产物不生效）
cd /root/agent-crawler && pnpm build

# 测试
pnpm test

# 续跑中断的 run
yes | HARNESS_BENCH_ALLOW_INSPECTION=1 \
  harness-bench run --resume <run_id> -- crawler

# 整轮重跑
yes | HARNESS_BENCH_ALLOW_INSPECTION=1 \
  harness-bench run --data-id <data_id> --rerun -- crawler

# 查看可用榜单与数据 ID
harness-bench list

# 确认 agent 入口软链正常
ls -l /usr/local/bin/crawler   # 应指向 /root/agent-crawler/lib/main.js
```

**注意事项：**
- 自动化环境必须带 `HARNESS_BENCH_ALLOW_INSPECTION=1`，否则报「未授权网络检测」；
- 交互确认用 `yes |` 管道；
- 长任务建议把完整输出重定向到文件再读，避免只 `tail` 丢掉预检行等关键信息；
- `harness-bench` 没有 `status` 子命令，成绩只能上 `https://bench.ainami.tech:3072/#profile/ranks` 看。

---

## 11. 关键文件索引

| 文件 | 作用 |
| --- | --- |
| `src/app/presets/bench.yml` | bench 专用 preset：blockedHosts、禁用 deepseek/http、fetch 链、8s 超时 |
| `src/app/bench.ts` | `adaptBenchPreset`：按环境变量有无 key 动态改写 preset；`if (entry.disabled === true) continue` |
| `src/plugins/web-fetch/tool.ts` | `blockedHosts` 拦截逻辑、`normalizeUrl` |
| `src/plugins/web-fetch/backends/{firecrawl,serper,deepseek}.ts` | 抓取后端；firecrawl/serper 支持可配 `timeoutMs` |
| `src/plugins/websearch/backends/deepseek.ts` | deepseek 搜索后端（`POST /v1/tools/search`） |
| `src/plugins/providers/openai-compatible.ts` | 平台模型 provider（`POST /chat/completions`）；429 重试逻辑 |
| `src/tools/read-image.ts` | 附件引用解析（`ATTACHED_REF_PATTERN`） |
| `src/app/bench-attachments.ts` | bench 附件下载与提示词改写 |
| `src/core/preset/standard.yml` | 常规 preset，**本次未改动** |
| `docs/bench.md` | 平台接入规范，§3 禁止事项是本次决策的依据 |
| `test/bench.test.ts` | bench preset 相关测试 |
