# 连接、项目与权限

## 传输与地址

- 传输方式是 **Streamable HTTP**，路径 `/mcp`。默认地址 `http://127.0.0.1:38741/mcp`，端口可用环境变量 `BUILDER_MCP_PORT` 改（桌面应用的「MCP」面板里也能改）。
- 工具名前缀由客户端配置决定：同一个工具在不同客户端里可能叫 `mcp__buildermcp__get_scene` 或别的形式。以客户端实际列出的名字为准。
- 客户端配置示例：

```json
{
  "mcpServers": {
    "buildermcp": {
      "type": "http",
      "url": "http://127.0.0.1:38741/mcp"
    }
  }
}
```

- 桌面应用还在加载时，先等它启动完成再调 `get_scene`，否则连接会失败。工具报 `Unknown tool` 说明客户端没拿到工具清单，重连一次。

## 权限模式

`get_scene` 返回的 `access` 字段是当前模式：

| 模式 | 行为 |
|---|---|
| `read_write` | 正常 |
| `read_only` | 所有写工具报 `This tool requires read/write MCP access.` |
| `disabled` | 所有工具都报 `MCP access is disabled in the editor's settings.` |

`read_only` 下**可以**用：`get_scene`、`search_palette`、`list_blocks`、`list_build_steps`、`analyze`、`get_model`、`capture_screenshot`、`render_block_states`、`get_replay_export`、`select_box`、`copy_selection`、`set_camera`。

`read_only` 下**不能**用：`set_blocks`、`fill_box`、`remove_box`、`paste_selection`、`transform_selection`、`mirror_selection`、`array_selection`、`scatter_on_surface`、`build`、`edit_model`、`site_plan`（连只读的 `list`/`get` 也会被拒）、`save_project`、`export_structure`、`new_project`、`open_project`、`import_resource_pack`、`undo_redo`、录制与回放导出。

哪些工具归入「只读」由工具声明的 MCP 注解 `readOnlyHint` 决定：只读工具同时声明 `destructiveHint: false` 与 `idempotentHint: true`。取选区、复制选区和移动相机都算只读，因为它们只动视图和剪贴板，不改工程数据。

遇到只读模式：先把能做的检查和截图做完，告诉用户需要切到读写模式，而不是反复重试写工具。

## 场景与项目

- `get_scene {}` 返回：项目名与路径、`dirty`、Minecraft Java 正式版与 DataVersion、`blockLimit`、`language`、`bounds`、方块数、选区数量与范围、相机、已装资源包、打开的项目标签页、`sitePlan` 摘要、`access`。
- MCP 和用户桌面编辑的是同一个场景。用户在桌面里手动改了什么，`get_scene` 立刻能看出来。
- 打开指定结构：`open_project {"path":"/绝对/路径"}`；批量开标签页用 `paths` 数组。路径必须是**运行 Builder MCP 的那台机器**上的绝对路径。已打开的路径会切到那个标签页。
- 从头开新项目：`new_project {"name":"石砖门楼","minecraft_version":"1.21.1"}`。`minecraft_version` 是 Java 正式版；省略时沿用当前项目。
- 切换项目时若当前项目有未保存修改，默认**保留**原项目不动。只有用户明确授权丢弃时才传 `discard_unsaved: true`。

## 资源包与方块

- `search_palette` 搜的是**实际加载进编辑器的**方块库。查不到某个模组的方块时：
  1. 先确认模组 ID 写对了：`mod_id` 要完整命名空间，如 `create`、`minecraft`；
  2. 再让用户导入资源包：桌面「资源包」可导入 Minecraft 客户端 JAR、模组 JAR 或 ZIP；也可以调 `import_resource_pack {"path":"/绝对/路径"}`，但需要用户先在 MCP 设置里允许导入。
- 资源包提供方块库、模型和纹理。缺模型或纹理的方块在视图里显示**紫黑棋盘格**；用 `render_block_states` 可以单独确认某个方块长什么样。
- `list_blocks` 用来核对已经放下的方块 ID 与状态（也包含旗帜图案、拼图设置、箱子战利品表）。

## 限额

限额写在应用设置里（`src/mcp-limits.json` 的默认值是出厂值，用户可改），会影响：单批 `set_blocks` 条数、单次 `fill_box` 体积、`build` 展开的步数与写入次数、`analyze` 的检查格数与视图格数、`capture_screenshot` 的最长边、`render_block_states` 的状态数、翻页上限。

`build` 的展开步数分两层：每次调用默认用「步骤预算」，一次调用可以用 `"max_steps"` 申请到「步骤硬上限」为止；两个数都由用户设置。

需要当前值时跑 `scripts/mcp_probe.py`，别猜也别在结论里写死。
