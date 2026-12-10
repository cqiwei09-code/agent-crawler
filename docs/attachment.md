# 图片附件设计

## 0. 代码位置

附件能力**全部在 plugins 下**，Core 只保留消息词汇需要的引用类型：

```text
src/plugins/attachment/
├── seam.ts            AttachmentStore 抽象类、admitEncodedImages、批量校验
├── store.ts           LocalAttachmentStore（内容寻址本地存储）
├── image.ts           sharp 完整解码、EXIF 感知的宽高
├── normalization.ts   规范化（旋转、sRGB、缩放、质量阶梯）
├── types.ts           限额、保存/读取输入类型
├── error.ts           错误码
├── brand.ts           AttachmentId 品牌类型
└── index.ts           公共导出

src/core/llm/types.ts  只定义 ImageBlock 和 ImageAttachmentRef 两个类型
```

这样 Core 不 import 任何 plugins，符合项目的分层约定；`ImageBlock` 作为
消息词汇的一部分，引用类型放在 core/llm 里是必要的。

参考 `deepseek-ai/deepseek-harness` 的 `packages/attachment`（版本
`dsh-v0.2.2-rc.1`，MIT）。本项目复制了它的核心约束、sharp 规范化和本地
内容寻址存储；未复制请求图片变体、文件附件和图片卸载。

## 1. 核心约束

会话事件里**绝不放**图片字节、本地路径或浏览器 URL。图片由附件服务保存，
会话只存一个内容寻址的引用：

```ts
interface ImageBlock {
  type: 'image'
  attachment: ImageAttachmentRef   // 引用，不是 base64
}

interface ImageAttachmentRef {
  attachmentId: AttachmentId       // sha256:... 不透明 ID
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  bytes: number
  width: number
  height: number
  name?: string                    // 只保留文件名，去掉路径
}
```

这样会话日志可回放、可迁移，不依赖任何一台机器的本地状态。

## 2. 存储

`.agent-crawler/attachments/objects/<ab>/<sha256>`，内容寻址：同样的字节永远
得到同样的 ID，重复保存是幂等的。读取时重新校验 sha256 和字节数，不匹配就
报 `ATTACHMENT_CORRUPTED`，绝不返回错误字节。

## 3. 准入校验

`ctx.attachments.saveImages()` 在保存前逐张检查：

| 检查 | 错误码 |
| --- | --- |
| 空字节 | `INVALID_IMAGE` |
| 超过单图字节上限 | `IMAGE_TOO_LARGE` |
| 格式无法识别 | `UNSUPPORTED_IMAGE_TYPE` |
| 声明的 mediaType 与字节不符 | `INVALID_IMAGE` |
| 宽高为 0 / 超尺寸 / 超像素 | `INVALID_IMAGE` / `IMAGE_TOO_LARGE` |
| 批量张数或总字节超限 | `TOO_MANY_IMAGES` / `IMAGES_TOO_LARGE` |
| base64 不规范 | `INVALID_IMAGE_BASE64` |

默认限额与上游一致：单图 50 MiB、单消息 20 张、总 200 MiB、6400 万像素。

## 4. 格式识别与规范化

与上游一致，使用 `sharp` 0.35.5（同版本）：

- `detectImage()` **完整解码**，坏图在准入阶段被拒；
- 宽高按 **EXIF orientation** 报告（5–8 会交换宽高）；
- 检测动画帧、是否携带元数据、位深、色彩空间、alpha。

`normalizeImage()` 按上游策略产出规范化版本：

| 步骤 | 做法 |
| --- | --- |
| 方向 | `.rotate()` 按 EXIF 旋转 |
| 色彩 | `.toColourspace('srgb')` |
| 缩放 | 超像素预算按比例缩小，再按长边上限 |
| 重编码 | 质量阶梯 85/75/60，取第一个在字节目标内的 |
| 编码选择 | 有 alpha 用 WebP，否则 JPEG |
| 校验 | 重新解码，确认单帧、8-bit sRGB、元数据已剥离 |

已经是干净的 8-bit sRGB 单帧图且在限额内时**原样通过**，不重编码。

**存储的是规范化后的字节**，引用里的 `bytes/width/height` 也是规范化后的值。

## 5. 工具

`read_image({ path })` 接受工作区相对路径或 http(s) URL，读取后交给附件服务，
**返回内容块**（一个 text + 一个 image），模型在同一轮就能看到图片。

工具返回非文本内容是 agent-loop 支持的能力：`ToolOutput` 是
`string | ContentBlock[]`。

## 6. 协议序列化

OpenAI 兼容协议把图片转成 content part：

```json
{ "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } }
```

adapter 通过 `attachmentImageResolver(ctx)` 从 `ctx.attachments` 读字节并编码，
所以 `ImageBlock` 本身始终只有引用。

**工具返回的图片**：OpenAI 的 tool 消息只接受文本，所以 adapter 把工具的文本
作为 tool 内容发送，图片另起一条 user 消息附在后面。这是纯 adapter 层的处理，
agent-loop 不感知。

顺序必须按整轮 tool 结果聚合：同一轮里模型可能并行调用多个 `read_image`，
而 `assistant.tool_calls` 后必须紧跟每个 call 的 tool 消息。因此 adapter 先发完
这一轮所有 tool 消息，再补一条 user 消息，一次带上这些 tool 返回的全部图片；
逐条 tool 结果后插 user 消息会被 DeepSeek 以
`tool_calls must be followed by tool messages` 拒绝。

## 7. 暂不做

- 图片输出（模型返回图片）；
- PDF、音频、视频；
- 请求图片变体（按路由二次缩放，上游的 `request-image.ts`）；
- 文件附件（`FileBlock`）；
- 图片数量/字节预算的自动卸载（上游的 offload）。
