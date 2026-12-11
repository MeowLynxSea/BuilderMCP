---
name: builder-mcp
description: 用方块工坊的 Builder MCP 搭建、编辑、检查或导出 Minecraft 建筑。用于在编辑器里选材、按 Mod ID 查方块、用 build 程序化搭出整座建筑、整平地形、撒件、复检围合与连通性、截图出图，并交付 .nbt、.schem、.litematic、基岩版 .mcstructure 或建造过程视频。只要用户提到 Minecraft 建筑、方块搭建、模组方块、结构导出、litematic、建筑截图或建造录像，就使用本技能。
---

# Builder MCP

技能入口。这里只放**工作流和路由**；具体工具的参数、字段和坑都在 `references/` 下，按任务读那一份，不要凭记忆猜参数。

## 前提

- 所有操作都发生在用户本机的「方块工坊」桌面应用里。MCP 与用户的桌面编辑共用同一个场景、选区、剪贴板和撤销历史，所以 MCP 的每一步用户都看得见。
- 动手前先调 `get_scene {}`：它给出活动项目、`dirty`、`minecraftVersion`、场景 `bounds`、资源包、选区，以及 `access` 权限模式。
- 工具不可用时，让用户启动桌面应用，从顶部「MCP」面板取 Streamable HTTP 地址（默认 `http://127.0.0.1:38741/mcp`，端口可由 `BUILDER_MCP_PORT` 改）。工具名前缀取决于客户端里给这台服务器起的名字。
- 限额由用户在编辑器里调整，会变。**不要把限额数字写进给用户的结论**；需要当前值就跑 `scripts/mcp_probe.py`。

## 标准工作流

顺序是有意的：跳过第 1 步就会在错误的场景里建造，跳过第 3 步就会把建筑盖在别的东西上，跳过第 5 步就会把悬空和覆盖埋进方块里。

| # | 做什么 | 工具 | 停下来的信号 |
|---|---|---|---|
| 1 | 看清现状 | `get_scene {}` | 确认了项目、版本、坐标范围、`dirty` |
| 2 | 确认方块真实存在 | `search_palette`（按 `mod_id` 过滤） | 拿到资源 ID 与 `state`/`properties` |
| 3 | 查场地：地面多高、里面有没有东西 | `analyze`（`slope`/`elevation`/`find`/`stats`）、`list_blocks` | 知道每列地面高度，轮廓里没有要保留的既有建筑 |
| 4 | 划定空间约束 | `site_plan` | 有保留区、净空区、要保护的既有方块 |
| 5 | 复用或先演算 | `list_assets`（查看内置/全局/项目构件与装配体），`build` 带 `dry_run: true` | `replaced` 为 0（没压到既有方块）、`unsupported` 为 0 且 `maxGap` 为 0（每列都坐在地上） |
| 6 | 真正落地 | `build` | 一次写入，一次撤销 |
| 7 | 自检 | `analyze`（`connected`/`enclosure`/`clearance`/字符视图） | 结构与地面连成一体、房间封闭、走得过去 |
| 8 | 出图核对 | `set_camera` + `capture_screenshot`，必要时 `render_block_states` | 外观与坐标对得上 |
| 9 | 沉淀与交付 | `manage_assets`（需要复用时捕获/保存资产）、`save_project` / `export_structure` | 把真实绝对路径告诉用户 |

改动既有建筑时，在第 6 步之前先 `get_model {"tree": true}` 看清三层部件；修改已放置构件/装配体的参数、位置、朝向或材质直接用 `edit_model {"action":"update", ...}`；改一个原语部件的参数用 `edit_model {"action":"update","part":"...","args":{...}}`，要整体重跑某个原语部件用 `build` 的 `only`。做错了用 `undo_redo {"action":"undo"}` 回退最近一次编辑。

## 按任务读参考文件

| 任务 | 读这份 |
|---|---|
| 连接、地址、项目切换、只读模式、资源包导入 | `references/connection.md` |
| 摆方块、填充、选区复制/镜像/阵列/撒件 | `references/primitives.md` |
| 写 build 程序、levels/grid、模板、部件 id、局部重建 | `references/procedural-build.md` |
| **三层架构（原语 / 构件 / 装配体）、参数化构件、体素资产捕获与复用、实时改参** | `references/components-and-assets.md` |
| 查某个 build 步骤到底有哪些参数 | `references/step-library.md`，再用 `list_build_steps` 取精确参数 |
| 总图规划、建筑落地与接地、场地整平、高程导入 | `references/site-and-terrain.md` |
| 围合/连通/净空自检、字符视图、截图 | `references/inspection.md` |
| 保存、导出格式、录制建造视频 | `references/delivery.md` |
| 报错看不懂、或结果不对劲 | `references/pitfalls.md` |

模板：`assets/procedure.template.json`（build 程序骨架）、`assets/site-plan.template.json`（总图骨架）。复制后按场地改，不要原样提交。

## 红线

- **建筑要落到地形上**：基线取建筑轮廓内**地面最高那一行的 +1**——这样任何一个角落都不会被埋进土里。轮廓内低洼的地方用**建筑自己的基础**填平（`fill` 填在轮廓内），而不是去改地形。
- **不悬空、不垫高**：不允许把建筑架在柱子上悬在半空，也不允许用一圈台基把它垫离地面。落地后每列都应紧贴地面。
- **不重生成局部地形**：已有地形上**不要**用 `grade_site`、`terrain`、`import_heightmap` 去改脚下的地——挖填会在边界留下接缝，地表高度和材质都接不上。这些步骤只用于**从零新建整片地形**。真要给已建好的基地补外围地形，用 `terrain` 的挖空参数（`exclude` / `exclude_plan` / `exclude_regions`）把基地让开，详见 `references/site-and-terrain.md` 的「地形挖空」。
- **先演算，看三个数**：`build` 的 `dry_run` 里，`replaced` 是压到的既有方块数（要确认它在轮廓内且是地下），`unsupported` 是没有贴地的列数（必须为 0），`maxGap` 是最大空隙（必须为 0）。
- **建前先查覆盖**：动土之前先看轮廓里有什么（`analyze` 的 `find`/`stats`、`list_blocks`），既有建筑用 `site_plan` 的 `preserve` 保护起来。
- **先演算**：任何 `build` 先跑 `dry_run`。`dry_run` 不写方块，能看见悬空点、改写的既有方块和空间冲突；真正写入前不看等于盲改。
- **方块名一次查全**：`dry_run` 会一次列出当前资源包里**所有不存在的方块**（写明是哪一步、做什么用的，还给出最接近的几个名字）。照着清单一次改完，别一个一个试。
- **混合材质会花**：材料的 `{ 方块: 权重 }` 是**逐格**抽样的。整面墙、整片地面混用几种材料会斑斑驳驳。要素净的表面就只给一种材料，混合留给点缀；`floor` 可以用 `pattern: "planks"` 把混合按整条木板分组。
- **别硬编码限额**：限额随用户设置变化。以工具报错或 `scripts/mcp_probe.py` 的输出为准。
- **只读模式别硬撞**：`access` 为 `read_only` 时写工具一律报错。改成只做检查、截图与交付，并向用户说明需要切到读写模式。
- **门是敏感点**：后写的步骤盖住门会让 `build` 报错（`a later step builds over the door`）。先铺楼板、墙从楼板上一行起砌，或用 `sill` 抬高门——不要删门。

## 探针

需要当前的限额、可用工具清单或场景状态时，跑技能目录里的探针脚本（路径相对本 SKILL.md 所在目录）：

```bash
python3 <技能目录>/scripts/mcp_probe.py                        # 默认本机 38741
python3 <技能目录>/scripts/mcp_probe.py --url http://127.0.0.1:38741/mcp
python3 <技能目录>/scripts/mcp_probe.py --raw                   # 打印完整 get_scene
```

它做一次 MCP 握手，打印 `get_scene` 的摘要、工具清单和当前生效的限额。探针失败说明桌面应用没起或地址不对。
