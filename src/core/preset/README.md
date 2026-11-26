# preset

## 职责

`ctx.presets` 是一个通用插件组合注册表：

- 接收 `PresetDefinition`；
- 通过外部传入的 `PresetResolver` 把名字解析成 Cordis 插件；
- 用 `ctx.root.plugin()` 创建 fiber；
- 保存 generation；
- `unmount()` 按逆序执行 `fiber.dispose()`。

它不认识任何具体工具、模型 provider 或搜索服务商。

## 文件

- `standard.yml`：当前标准 preset 的插件组合声明。
- `types.ts`：`PluginRef`、`PresetDefinition`、`PresetGeneration`、`PresetResolver`。
- `registry.ts`：`PresetRegistry` / `ctx.presets`。
- `index.ts`：模块导出。

## 边界

- 不 import `src/plugins` 或 `src/tools`；
- 不读取 YAML；
- 不执行插件逻辑；
- 具体模块映射由 `src/app/preset-resolver.ts` 提供；
- YAML 解析由 `src/app/preset-loader.ts` 提供。

当前 `mount()` 使用 `ctx.root.plugin()`，还没有实现 per-agent scope 和运行时代际。
