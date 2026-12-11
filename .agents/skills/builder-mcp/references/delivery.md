# 保存、导出与录像

## 保存项目

`save_project` 默认写 `.builder` 原生工程，不弹文件选择框。工程包含设计程序、BIM 部件台账、总图、体素与手工修改，以及已有的撤销/重做历史；用 `open_project` 恢复。

| 参数 | 说明 |
|---|---|
| `path` | 运行 Builder MCP 的机器上的**绝对路径**。默认使用 `.builder`。省略时：回写当前 `.builder` 工程，否则在应用的 `exports` 目录新建 |
| `format` | 省略时按路径扩展名；无路径时为 `builder`。显式指定 `nbt` / `schem` / `litematic` / `mcstructure` 仅写结构副本，不标记工程已保存 |
| `overwrite` | 替换已存在的目标文件。省略 `path` 回写活动文件时默认 `true`；显式给 `path` 时默认 `false` |

返回里有 `path`、`format`、`bytes` 和方块数。**把实际输出的绝对路径交给用户**，不要只说"已保存"。

## 导出独立副本

`export_structure {"format":"schem"}` 将当前项目导出为 WorldEdit 使用的 Sponge v3 原理图。`export_structure` 的各格式都将文件写入应用的 `exports` 目录，并将**包围盒最小角平移到 `[0,0,0]`**。

## `save_project` 写入结构副本时的坐标

| 格式 | 坐标 |
|---|---|
| `.litematic` | 保留场景坐标 |
| `.schem` | 将场景包围盒的最小角写入 `Offset`，方块和方块实体使用包围盒内的局部坐标 |
| `.mcstructure`（基岩版） | 保留场景坐标 |
| `.nbt` | **把有负坐标的轴平移到从 0 开始** |

## 建造过程录像

录制的是**方块编辑**，编辑器和 MCP 的改动都会被录进去；导出时相机保持当前姿态，每一步编辑占 200 毫秒。

```
start_recording {}                          开始录制，返回 initialBlockCount
（这一步里做建造，或让用户在桌面里手改）
stop_recording {}                           停止，看 stopped 和 stepCount
export_replay {"max_edge":1280}             返回 exportId
get_replay_export {"export_id":"…"}          轮询到 completed
```

- `stop_recording` 返回的 `stepCount` 为 0 说明这一段没录到东西——空的录制会保留上一段录像。
- `export_replay` 可选 `path`（绝对路径，`.webm`）和 `overwrite`；省略 `path` 就写到 `exports` 目录。
- `get_replay_export` 的状态是 `rendering` → `saving` → `completed`（给 `path` 和 `bytes`），失败给 `failed` 并带错误信息，也可能是 `cancelled`。**轮询到终态再交付**，别在 `rendering` 时就说做好了。
- 录制只覆盖"方块编辑"，不记录相机移动；想拍好看的角度，先 `set_camera` 定好机位再开始录制。

## 交付清单

1. `get_scene {}` 看 `dirty`：还在 `dirty` 说明有未保存的改动。
2. 保存或导出，确认返回的 `path`、`format`、`bytes`。
3. 把**绝对路径**和格式告诉用户；有截图的话一并给出。
4. 若用户要的是"这一版"，说明是基于哪个项目、哪个坐标范围导出的。
