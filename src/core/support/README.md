# core/support

## 职责

放置 Core 模块依赖、但不单独构成上游 Core 模块的本地支撑代码。当前有
`brand`、`values` 和 `typert-protocol`；它们不是 Cordis 服务，不注册
`ctx.*`，也不参与插件组合（`typert-protocol` 只声明 `ctx.typert` 的类型）。

## 文件

- `brand.ts`：字符串/数字的品牌类型与构造辅助，供 session 等模块在类型层面
  区分 `SessionId`、`ToolCallId`、序号和偏移量。
- `values.ts`：会话事件需要的 JSON 值类型、不可达分支检查、JSON 快照和
  深度冻结辅助。
- `typert-protocol.ts`：session 编译需要的 Typert lookup/resource 类型、
  lookup 注册接口和 `ctx.typert` 类型增强；不包含运行时实现，也没有运行时
  import。

## 对外接口

- `Branded<B>`、`BrandedNumber<B>`：编译期品牌类型。
- `brandString(value)`、`brandNumber(value)`：原样返回并施加品牌。
- `JsonValue`：可无损经过 JSON 往返的值类型。
- `assertNever(value, context?)`：标记闭合联合的不可达分支。
- `snapshotJsonValue(value)`：校验并复制可无损 JSON 的值。
- `deepFreeze(value)`：原地深度冻结对象图，保留 `AbortSignal` 可变。
- `TypertLookup`、`TypertLookupMap`：Host/wire 声明和可合并的 lookup 映射。
- `TypertResource`、`TypertResourceMap`：资源身份声明和可合并的资源映射。
- `TypertLookupProvider`、`TypertLookupRegistry`、`TypertRegistryContract`：
  lookup provider 结构、注册接口和最小 `ctx.typert` 契约。
- `RemoteErrorDetailsMap`：上游通用远程错误码表；session 在其中扩展
  `session/not-found`。

## 依赖状态

- `brand.ts` 无 import、无外部运行时依赖；品牌只存在于类型层。
- `values.ts` 无 import、无外部运行时依赖；仅使用 JavaScript 内置对象。
- `typert-protocol.ts` 无 import、无运行时实现；只使用 TypeScript 类型系统。
- `src/core/session/{index,repair,types}.ts` 已改为 import 本地
  `../support/brand.ts`。
- `src/core/session/{index,repair,tool-history,types}.ts` 已改为 import 本地
  `../support/values.ts`。
- `src/core/session/{index,types}.ts` 仅通过 `declare module` 和内联
  `import(...)` 类型查询引用本文件，没有运行时 import。
- session 直接引用的类型是 `TypertLookup`/`TypertLookupMap`
  （`session/index.ts`）和 `TypertResource`/`TypertResourceMap`/
  `RemoteErrorDetailsMap`（`session/types.ts`）；`ctx.typert` 属性的类型
  `TypertRegistryContract` 由本文件的 `Context` 增强提供。
- `session/index.ts:1096-1105` 的 `ctx.inject(['typert'], ...)` 因项目没有
  `ctx.typert` 服务而保持 PENDING，回调不执行；本文件不注册服务，也不进入
  最小闭环。
- 删除牵连：单独删除本文件会破坏 session 的模块增强和类型检查。需同时移除
  `src/core/session/index.ts:91-95`、`src/core/session/index.ts:1096-1105`、
  `src/core/session/types.ts:562-572`，并更新本文件、
  `src/core/session/README.md`、根 `README.md` 与
  `docs/module-dependencies.md`。
- session 使用的 `dsh-llm` 协议子集已放到 `src/core/llm/`，不在本目录处理。

## 上游对照

- `brand.ts`：来源 `deepseek-ai/deepseek-harness`
  `packages/util/brand/src/index.ts` @ `dsh-v0.2.2-rc.1`，许可证 MIT；按上游
  实现原样复制，未删减，仅文件位置调整为本地。
- `values.ts`：来源 `deepseek-ai/deepseek-harness`
  `packages/util/values/src/index.ts` @ `dsh-v0.2.2-rc.1`，许可证 MIT；只复制
  session 实际使用的 `JsonValue`、`assertNever`、`snapshotJsonValue`、
  `deepFreeze` 及其私有辅助代码，未改动实现。
- `typert-protocol.ts`：来源 `deepseek-ai/deepseek-harness`
  `packages/typert/protocol/src/types.ts` @ `dsh-v0.2.2-rc.1`，许可证 MIT；
  只复制 session 编译所需的类型定义，`TypertRegistryContract` 暂时只保留
  `lookups`，后续模块需要时再补齐。
