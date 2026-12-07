# 图片附件设计

参考 `deepseek-ai/deepseek-harness` 的 `packages/attachment`（版本
`dsh-v0.2.2-rc.1`，MIT）。本项目复制了它的核心约束，未复制 sharp 规范化、
请求图片变体和文件附件。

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

## 4. 格式识别

`detectImage()` 只读文件头，不解码像素：

- PNG：签名 + IHDR
- JPEG：遍历 marker 到 SOF
- WebP：RIFF + VP8/VP8L/VP8X
- GIF：签名 + 逻辑屏幕尺寸

**限制**：不做 EXIF 方向校正，宽高是编码尺寸，可能与查看器显示方向不同。
需要时再引入 sharp。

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

## 7. 暂不做

- 图片输出（模型返回图片）；
- PDF、音频、视频；
- EXIF 方向校正与像素级规范化；
- 请求图片变体（按路由缩放）；
- 文件附件（`FileBlock`）。
