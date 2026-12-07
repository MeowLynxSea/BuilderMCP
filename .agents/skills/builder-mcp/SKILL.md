---
name: builder-mcp
description: 用方块工坊的 Builder MCP 搭建、编辑、检查或导出 Minecraft 建筑。适用于操作编辑器场景、按 Mod ID 选方块、用 build 程序化搭建整座建筑并自检、复制选区，以及交付 .nbt、.litematic 或基岩版 .mcstructure 文件。
---

# Builder MCP

## 连接和项目

- 用 `get_scene {}` 确认活动项目、`dirty`、`minecraftVersion`、场景范围和资源包加载情况。MCP 和桌面用户编辑的是同一个场景，也共用选区、剪贴板和撤销历史。
- 如果工具不可用，启动方块工坊桌面应用，从顶部「MCP」面板取得 Streamable HTTP 地址。默认是 `http://127.0.0.1:38741/mcp`，可用 `BUILDER_MCP_PORT` 修改端口。工具前缀随客户端配置的服务器名变化。编辑器还在加载时，等启动完成再调用 `get_scene`。
- 修改当前建筑时直接在活动项目操作。打开指定结构用 `open_project`，传桌面所在机器的绝对 `path`。从头搭建用 `new_project`，用 `minecraft_version` 指定 Java 正式版，例如 `{"name":"石砖门楼","minecraft_version":"1.21.1"}`。省略版本时沿用当前项目。切换项目遇到未保存修改时保留原项目，只有用户已授权丢弃时才传 `discard_unsaved: true`。

## 选材和搭建

- 用 `search_palette` 查询实际加载的方块。指定模组时传完整命名空间 `mod_id`，例如 `{"mod_id":"create","query":"casing","limit":20}`。省略 `query` 可列出该模组的方块，用 `nextOffset` 翻页。使用结果的资源 ID 和 `state`，按返回的 `properties` 选择朝向、半砖位置等属性。属性值用字符串。
- 资源包提供方块库、模型和纹理。搜索不到需要的模组时检查 `resourcePacks`，可通过桌面「资源包」导入 Minecraft 客户端 JAR、模组 JAR 或 ZIP。紫黑棋盘格表示缺少模型或纹理，使用 `list_blocks` 可核对已放置的方块 ID 和状态。
- 坐标是整数 `[x,y,z]`，+X 朝东、+Y 朝上、+Z 朝南。`fill_box`、`remove_box` 和 `select_box` 的 `from`、`to` 都包含端点。地基、墙和柱子可用 `fill_box`，例如 `{"from":[0,0,0],"to":[6,0,4],"state":"minecraft:stone_bricks"}`。`hollow: true` 填外壳并清空内部。
- 零散细节用 `set_blocks` 批量放置。默认每次最多 100,000 条，实际以客户端读取的工具参数上限为准，`state: null` 可删除对应格。楼梯等有朝向的方块可传 `{"blocks":[{"pos":[3,0,-1],"state":{"name":"minecraft:stone_brick_stairs","properties":{"facing":"south","half":"bottom"}}}]}`。
- 重复构件用 `select_box`、`copy_selection {}`、`paste_selection`。`origin` 是副本包围盒的最小角。粘贴覆盖副本所占的格，副本的空格保留目标内容。用 `transform_selection` 移动、旋转或缩放选区，指定旋转和尺寸时先旋转。误操作可用 `undo_redo {"action":"undo"}` 撤销最近一次编辑。

- 用 `mirror_selection {"axis":"x"}` 围绕选区中心翻转，或用 `{"plane":"yz","at":10.5,"copy":true}` 以指定平面保留原件并复制镜像。`at` 用方块坐标，可取半整数。
- 用 `array_selection {"from":[0,0,0],"to":[12,0,0],"count":4}` 在两端之间放置四件。阵列点是构件包围盒最小角，与原件最小角重合时复用原件。也可用 `spacing` 代替 `count`，按指定间距走到终点前最后一步。镜像和阵列遇到方块重叠会整批拒绝。
- 用 `scatter_on_surface {"from":[0,10,0],"to":[30,20,30],"density":0.15,"seed":42}` 将选区散布到范围内各 X/Z 列最高的支撑方块上方。密度是每列的采样概率，源选区不参与支撑判断。整件碰撞或底层接地比例低于 `min_support`（默认 `0.5`）时跳过，`skippedUnsupported` 报告因接地不足跳过的件数。要求底层全部接地时设为 `1`。可用 `random_rotation: true` 随机做 Y 轴直角旋转。三种操作产生的块编辑均可一次撤销。

## 程序化搭建

- 大型工程可用 `site_plan` 管理总图。`{}` 默认列表，用 `offset`、`limit` 分页。`{"action":"get","id":"road"}` 查单区，`add` / `update` 传完整的 `region`，`remove` 传 `id`，`set` 传 `{ "plan": { "regions": [...] } }` 整体替换，`clear` 清除。区域用 `id`、`from`、`to`、`rule` 定义，可选 `shape`（`box`、`cylinder`、`ellipsoid`）。`reserve` 只允许 `allow_parts` 中的 `build` 步骤 ID，`keep_clear` 保留净空，`preserve` 保护方块，`guide` 仅供参考。覆盖层由编辑器工具栏控制。

- 整座建筑用 `build` 一次提交多步，不要逐块摆放。`list_build_steps {}` 只返回目录，按目录里的 id 逐节读取，如 `{"section":"procedure"}` 读程序语法、`{"section":"steps.walls"}` 读墙的步骤；也可传 `{"op":"walls"}` 查单个步骤的参数。程序是 `{"procedure":{"steps":[…]}}`，每步形如 `{"op":"walls","id":"shell",…}`；`repeat` 循环、`templates` 模板和 `@part.anchor` 引用的写法见 `procedure` 节。先用 `{"procedure":…,"dry_run":true}` 看清将写入的内容。
- 用 `levels` 和 `grid` 命名标高与轴线，后续步骤从它们起算，如 `"y": "@level:ground + 1"`、`"@grid:B"`。楼板铺在标高处，墙从楼板的上一行砌起，门窗才会落在正确的行上。后面的步骤若把门覆盖，`build` 会报错并提示调整。
- 给之后要重建或引用的步骤加 `id`。`get_model {}` 列出部件、完好程度和包围盒，`{"part":"shell"}` 读取它的锚点，如 `min`、`center`、`top_y` 和门所在的 `door`。改动方案后，用相同的步骤加 `{"only":["shell"]}` 只重建该部件；`edit_model {"action":"remove","parts":["shell"]}` 拆除部件并还原它占据之前的方块。
- 屋顶、穹顶、拱、楼梯、`solid` 和 `surface` 由编译器转成楼梯、半砖和整块，不要把曲面体素化。墙、栅栏、玻璃板和楼梯拐角会按原版规则自动连接。
- 材料的 `{ 方块: 权重 }` 混合是逐格随机抽取的：整面墙、整片地面混用几种材料会显得斑斑驳驳、很不干净。要素净的表面就只给一种材料，混合留给点缀，或只混差别明显的两种材料；`floor` 用 `pattern: "planks"` 可以把混合按整条木板分组，而不是逐格抽取。
- 在地形上建造时，先看 `build` 预演返回的 `terrain`。`replaced` 是改写的已有方块数，`unsupported` 是下方未直接接地的点数，`maxGap` 是已测到的最大间隙，`noSupportWithinDepth` 是向下 32 格未找到支撑的点数。默认检查每个 X/Z 列的最低建筑方块，有柱脚或挑檐时用 `support_points` 指定实际接地点。优先挪位或做局部支撑，用 `analyze section` 对照坡地和入口。需要平场时，用 `steps.terrain` 的 `grade_site` 试算 `metrics.cut` / `metrics.fill`。可用 `import_heightmap` 创建场地，也可用 `analyze` 的 `slope` 看坡向、不带 `view` 的 `elevation` 看高程分布。
- 搭建后用 `analyze` 自检：`{"check":"enclosure"}` 看房间是否围合，`{"check":"connected"}` 看结构是否连成一体，`{"check":"clearance","at":65}` 看能否通行，`plan`、`section`、带 `view` 的 `elevation` 以字符视图核对位置，再用 `capture_screenshot` 看效果。

## 检查和交付

- 用 `set_camera` 切到 `isometric`、`front`、`right` 或 `top`，再用 `capture_screenshot` 查看整体或立面。`isometric` 默认使用正交投影。交付透明底建筑图可调用 `capture_screenshot {"transparent":true,"width":1920}`，其中 `width` 是图片最长边。
- 用 `render_block_states` 单独检查方块状态，默认每次最多 64 个。`follow_camera: false` 用默认斜视角，`true` 沿用当前视口方向和投影。精确核对坐标和方块状态时，用带范围的 `list_blocks`。
- 用 `save_project` 保存活动项目。指定 `path` 时用绝对路径，扩展名决定格式。需要替换用户指定的已有文件时传 `overwrite: true`。省略 `path` 会保存至格式匹配的当前文件，或在应用数据目录的 `exports` 生成文件，首次默认 `.litematic`。
- `.litematic` 和 `.mcstructure` 项目保存保留场景坐标，`.nbt` 项目保存会把有负坐标的轴平移至从 0 开始。只需交付独立副本时用 `export_structure`，可选 `litematic`、`nbt` 或 `mcstructure`。副本写入 `exports`，建筑包围盒最小角平移至 `[0,0,0]`。
- 检查保存返回的 `path`、`format` 和 `bytes`，把实际输出路径交给用户。需要确认活动项目已保存时，再读 `get_scene` 的 `dirty`。
