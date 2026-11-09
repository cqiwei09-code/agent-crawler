# core/support

## 职责

放置 Core 模块依赖、但不单独构成上游 Core 模块的本地支撑代码。当前只有
`brand`；它不是 Cordis 服务，不注册 `ctx.*`，也不参与插件组合。

## 文件

- `brand.ts`：字符串/数字的品牌类型与构造辅助，供 session 等模块在类型层面
  区分 `SessionId`、`ToolCallId`、序号和偏移量。

## 对外接口

- `Branded<B>`、`BrandedNumber<B>`：编译期品牌类型。
- `brandString(value)`、`brandNumber(value)`：原样返回并施加品牌。

## 依赖状态

- 无 import、无外部运行时依赖；`brandString`、`brandNumber` 是原样返回的
  轻量函数，品牌只存在于类型层。
- `src/core/session/{index,repair,types}.ts` 已改为 import 本地
  `../support/brand.ts`。
- 其他支撑依赖（`dsh-llm`、`dsh-util-values`、`dsh-typert-protocol`）尚未
  搭建，当前不在本目录处理。

## 上游对照

- 来源：`deepseek-ai/deepseek-harness` `packages/util/brand/src/index.ts`
  @ `dsh-v0.2.2-rc.1`，许可证 MIT。
- 按上游实现原样复制，未删减；仅文件位置调整为本地 `src/core/support/`。
