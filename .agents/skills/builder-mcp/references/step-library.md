# build 步骤库速查

`build` 能用的原语步骤（Tier 1 `primitive`）一共 30 个，分成 14 个小节；构件（Tier 2 `component`）与装配体（Tier 3 `assembly`）通过 `list_assets` 查询，用法见 `references/components-and-assets.md`。**不要凭印象写参数**——每个步骤的参数名、类型和默认值以 `list_build_steps` 返回的内容为准。

## 怎么取参数

| 想要什么 | 调用 |
|---|---|
| 目录（三层总览 + 有哪些小节） | `list_build_steps {}` |
| 某个小节的全部步骤 | `list_build_steps {"section":"steps.walls"}` |
| 单个步骤的完整参数 | `list_build_steps {"op":"walls"}` |
| 程序语法 / 三层组合语法 | `list_build_steps {"section":"procedure"}` / `list_build_steps {"section":"hierarchy"}` |
| 构件与装配体资产目录 | `list_assets {}` / `list_assets {"id":"timber_cottage","include_definition":true}` |

小节 id 见下表。**第一次 build 之前先读 `procedure`、`hierarchy` 和要用的那一节**，不要一次把所有小节读完。

## 语法五节

| 小节 | 内容 |
|---|---|
| `procedure` | 程序结构、步骤形状、模板 |
| `hierarchy` | 三层架构（原语 / 构件 / 装配体）、`components`/`assemblies` 定义、坐标变换、`material_map` 与 `when` 条件 |
| `loops` | `repeat` 的各种写法、部件 `id` 规则 |
| `expressions` | 表达式、比较与逻辑运算、锚点 |
| `materials` | 材料写法、混合的坑、`levels`/`grid` 两个基准 |

## 步骤九节

| 小节 | 步骤 | 一句话作用 |
|---|---|---|
| `steps.datums` | `levels` | 命名标高，如 `"@level:L2 + 1"` |
| | `grid` | 命名轴线，如 `"@grid:B"` |
| `steps.terrain` | `terrain` | 一片地面：噪声高度场加分层地貌，带水和岸；可挖空、可用几个矩形 |
| | `grade_site` | 把一块 XZ 足迹挖填成水平面，报告实际挖填方块数 |
| | `import_heightmap` | 由高度矩阵、ESRI ASCII DEM 或等高线生成分层地面 |
| | `fill` | 一个盒子：实心、中空（房间）或只留十二条棱 |
| | `clear` | 删掉一个盒子里的方块，或只删指定材料的 |
| `steps.editing` | `replace` | 换材质：全换、只换露在外面的、只换被埋的，或换一部分 |
| | `set` | 把一种材料写进列出的格子 |
| | `scatter` | 在地面撒植被或杂物，成片分布 |
| | `tree` | 一棵树：树干加树叶，站在地面上或从指定的一排长出 |
| | `resolve` | 按游戏里的方块更新规则，理顺楼梯转角和墙、栅栏、玻璃板的连接 |
| | `array` | 按直线、网格或环形阵列复制部件或包围盒，支持步进旋转与交替镜像；也可绕中心点做四向或八向对称 |
| `steps.walls` | `wall` | 两点之间的一段直墙，可带勒脚、压顶和洞口 |
| | `walls` | 绕一圈的闭合墙：矩形或按平面多边形 |
| `steps.openings` | `opening` | 在已有方块上挖出门、窗或拱洞，可加框 |
| | `railing` | 沿一条线或一圈的栏杆：栅栏、墙或玻璃板，可加柱子 |
| | `band` | 腰线或檐口，可出挑 |
| `steps.floors` | `floor` | 一块楼板，可多厚、带花纹和边框 |
| | `columns` | 一根柱子或一片柱网，可带柱础和柱头 |
| | `colonnade` | 两点之间的一列柱子，可带额枋和连拱 |
| `steps.roofs` | `roof` | 坡屋顶：gable、hip、pyramid、shed、mansard、gambrel |
| | `dome` | 穹顶或锥形屋顶，圆形或多边形，中空或实心 |
| | `vault` | 一个开间的筒拱或交叉拱，可填实到上层楼板 |
| `steps.arches` | `arch` | 拱圈，可带门柱和拱肩，独立或嵌进墙里 |
| | `stairs` | 可走的楼梯：踏步、平台、栏杆，可选梯底样式 |
| | `tower` | 圆形或方形塔身：收分墙、楼板、垛口，可加锥顶或穹顶 |
| `steps.solids` | `solid` | 几何体：盒、柱、球、椭球、锥、棱锥、环、楔 |
| | `surface` | 自定义曲面：高度图、x/z 高度表达式、三角网格 |
| | `curve` | 沿折线、贝塞尔、样条或悬链线铺一排方块，可加粗；控制点可带小数（如 1.5 表示两格中间），铺块时再取整 |

## 挑步骤的经验

- **房间**：用 `walls`（带 `openings` 出门窗）+ `floor`，别用 `fill` 硬挖。`walls` 的 `height` 是墙的行数，`y` 是墙脚那一行。
- **多层楼**：`levels` 命名标高，`floor` 铺在标高处，墙从楼板**上一行**起砌（`"y": "= @level:L2 + 1"`），这样门窗才落在对的行上。
- **曲面**（穹顶、拱、楼梯、屋顶）交给编译器转楼梯和半砖，不要自己一圈圈摆方块。
- **柱子**：先 `columns` 定位，再用 `build` 的 `only` 单独重建这一根，方便反复调。
- **门被盖住**：`build` 会报错。让出这一步的范围，或把墙的 `openings` 放在这一步之后。
- **`grade_site` / `terrain` / `import_heightmap` 只在新建整片地形时用**：已有地形上局部挖填会留下接缝。建筑要落地，用建筑自己的基础填平轮廓内的低洼，不要改地——详见 `site-and-terrain.md` 的「建筑落地规范」。
- **给已建好的基地补外围地形**：用 `terrain` 的挖空参数（`exclude` / `exclude_plan` / `exclude_regions`），一次画整片、把基地让开，高度场连成一片，不用拆四条带子——详见 `site-and-terrain.md` 的「地形挖空」。

## 高度表达式的坐标系

`terrain` 和 `surface` 都在当前坐标系里计算 `height`。顶层步骤使用世界坐标，构件或装配体内的步骤使用当前局部坐标。

| | `terrain` 的 `height` | `surface` 的 `height` |
|---|---|---|
| `x`, `z` | 当前坐标系中的列坐标 | 当前坐标系中的采样坐标，起点为 `at` 的 X、Z |
| `u`, `v` | 按 `from`/`to` 或 `regions` 并集的包围盒归一化 | 从 `at` 开始，按 `size` 把距离换算为 0..1 |
| `y` | 有，等于地形的基准 Y | 无此内置变量 |
| 结果含义 | 当前坐标系中的地表 Y | 相对 `at` 的高度差，自动加上 `at` 的 Y |

- 想让坡道只跟 `at` 有关，就用 `u`/`v` 而不是 `x`/`z`：`"= 6 * u"` 是沿 +x 方向的坡，`"= 4 * v"` 是沿 +z 方向的坡。
- `surface` 的 `size` 是 `[x, z]` 尺寸（格数），`u` 从 `at` 的 x 起算、`v` 从 `at` 的 z 起算，都从 0 走到 1。
- `surface` 的 `base` 表达式和 `height` 用同一套变量，同样是相对 `at` 的高度差。
- 第一次写曲面建议先 `dry_run` 看 `steps` 里的高度范围，确认没跑飞再落地。
