# 方块工坊 · Builder MCP

用 Tauri 2 和 Three.js 搭建 Minecraft 建筑。桌面应用提供 3D 编辑器和本机 MCP 服务，两者编辑同一个场景并共享撤销历史。

## 启动

Windows 开发环境需要 Node.js、Rust 的 MSVC 工具链和 WebView2。当前项目使用 Node.js 24 和 Rust 1.95 验证。

```powershell
npm ci
npm run tauri dev
```

用 `npm run tauri build` 构建桌面程序和安装包。只构建可执行文件时，运行 `npm run tauri build -- --no-bundle`。

## 发布

发版前提高 `src-tauri/Cargo.toml` 中的版本，连同更新后的 `src-tauri/Cargo.lock` 一起提交。推送到 `main` 时，如果最新提交的标题以 `release:` 开头，构建成功后会按 Cargo 版本发布到 `v<版本号>` 并生成 Release 说明。Windows x64 提供 `.exe`，Linux x64、macOS Intel 和 Apple Silicon 各自的 `.tar.gz` 内含可执行文件并保留执行权限。

## 编辑建筑

- 启动时画布为空，导入的全局资源包会自动加载到方块库。点「新建」可开始另一座建筑。
- 「文件 → 打开文件」可恢复 `.builder` 原生工程，也可导入 Java 版结构 `.nbt` 和 Litematica 投影 `.litematic`，保留方块状态和 Java DataVersion。Litematica 的多个区域会合并到同一场景。桌面版和 MCP 还支持基岩版结构 `.mcstructure`。「文件 → 保存」默认写入 `.builder`，一起保存设计程序、BIM 部件台账、总图、体素及手工修改、选区和已有的撤销/重做历史。右上角「导出」只写结构副本，不会覆盖工程保存状态。
- 「文件 → 另存为…」会把当前工程另存一份 `.builder` 副本到指定位置，当前标签页仍指向原来的文件，保存状态和修改标记都不变；项目标签上右键也有同一项。选回工程自己的文件时等同于普通保存。
- 导出结构副本时，项目还没有配置名称就用已保存的 `.builder` 文件名，配置了项目名称则用项目名称。
- 「导出 → WorldEdit 原理图」生成 Java 版 Sponge v3 `.schem`，保留方块状态和编辑器支持的方块实体。MCP 可用 `export_structure {"format":"schem"}` 生成以包围盒最小角为原点的副本，也可用 `save_project` 写到指定的 `.schem` 路径。[Sponge v3 规范](https://github.com/SpongePowered/Schematic-Specification/blob/master/versions/schematic-3.md)
- 当前项目有修改时，新建、打开或关闭窗口前会提示保存。可选择「保存」「不保存」或「取消」。首次保存默认写入 `.builder` 原生工程；结构格式通过右上角「导出」菜单选择。
- 顶部菜单会标出快捷键。`Ctrl+N` 新建，`Ctrl+O` 打开，`Ctrl+S` 保存，`Ctrl+W` 关闭当前标签页，`Ctrl+Shift+E` 打开导出菜单。按 `F1` 可查看其他快捷键。
- 应用内屏蔽了浏览器自带的右键菜单，改用自定义菜单：三维视图里右键可撤销/重做、复制粘贴选区、切换工具、开关网格与剖切平面、导出透明图片（右键拖动仍是平移相机，不会弹菜单）；方块库方块上右键可设为画笔、收藏、复制方块 ID；资源包条目上右键可上移下移、重新加载、复制路径、移除；项目标签上右键可保存或关闭项目；输入框右键是剪切、复制、粘贴、全选。菜单支持 `↑` `↓` 移动、`Enter` 触发、`Esc` 关闭，点击别处也会收起。
- 在三维视图工具栏点击「录制操作」开始记录编辑，再点一次结束。点击「回放操作」后，从录制时的建筑开始，每 0.2 秒重现一次方块编辑，并固定在开始回放时的相机视角。可用 `Esc` 停止回放。当前项目会话可重复播放最近一段录制。
- 在方块库用 Mod ID 下拉框按方块 ID 的命名空间筛选，也可以同时搜索名称或资源 ID、选择类别。点击方块可切换画笔，有可调属性的方块会同时打开设置浮层。
- 点击方块卡片上的星标收藏或取消收藏。方块库顶部的「收藏」可以和搜索、Mod ID、类别一起筛选。收藏按方块 ID 保存，可跨项目和重启使用。
- 左键使用当前工具；视口获得焦点后，`WASD` 或方向键会像 Minecraft 一样在三维空间里移动镜头，`空格` 上升、`Shift` 下降，移动时视线方向保持不变。触控板双指滑动旋转，张开两指拉近、合拢拉远；也可以按住 `Alt` / `Option` 用左键拖动旋转。中键单击吸取方块、拖动旋转，右键拖动平移，鼠标滚轮缩放。底部可输入工作层 Y 坐标。
- 工具栏的「斜视」和「等轴」会绕当前取景中心旋转相机，保留缩放和投影。视口右上角可切换「透视」和「正交」。「导出 → 透明图片」按当前取景渲染建筑，PNG 最长边为 1920 像素。
- 方块纹理按同名 `.png.mcmeta` 中的 `animation` 设置循环播放。视口截图、透明 PNG 和 MCP 的方块渲染使用当前动画帧。方块库和画笔缩略图使用首个有效帧。
- 用选取工具点击方块，按住 Shift 多选。检查器顶部可修改选中方块的朝向、轴向等状态，多选时可批量修改共有属性。用区域选取或填充工具标记两个角点。检查器可移动选区原点、绕 Y 轴旋转 90°，或把选区缩放到三个轴的整数尺寸。
- 选好画笔后，在三维视图工具栏点「替换方块」或按 `R`。点击已有方块可替换单块，点击选区内的方块可替换整个选区。
- 选中方块后用 `Ctrl+C` 复制，按 `Ctrl+V` 显示粘贴预览，再点击视口放置。`Esc` 取消预览。粘贴以选区包围盒的最小角为原点，复制的方块会覆盖对应位置，空格会保留目标方块。整次粘贴可以撤销，剪贴板可在同一窗口内重复使用或跨项目使用。
- 通过编辑器导出 `.litematic`、`.schem` 和 `.mcstructure` 时保留场景坐标，`.schem` 将包围盒最小角写入 `Offset`。导入游戏导出的 `.mcstructure` 时使用局部坐标。导出 `.nbt` 时，有负坐标的轴会平移到从 0 开始。
- 箱子、陷阱箱、末影箱、铜箱子和潜影盒使用导入资源里的实体贴图显示闭合模型。铜箱子支持各氧化阶段、涂蜡变体和双箱左右半部。屏障、光源和结构空位在视口中显示可选取的图标，导出透明建筑图时隐藏。
- 单选旗帜或拼图方块后，可在检查器编辑图案或拼接参数。复制、移动和保存 Java `.nbt`、`.litematic` 时会保留这些数据。基岩版 `.mcstructure` 读写仍限于方块及其状态。
- 基岩版结构可读取 v1、v2 及 zlib 压缩的 v2，保存为小端 NBT v1。Java 与基岩版的方块及状态通过 Nucleation 的映射转换，基岩版附加包方块在目标游戏中需要相应的附加包。
- 结构文件的根级 `BuilderMCP` 标签记录导出软件版本 `SoftwareVersion`，以及实际放置的非空气方块所用的命名空间 `BlockNamespaces`。
- 项目设置中的 Minecraft 版本用于 Java 版导出，默认使用 1.21.1。导入的 Java 文件版本如果未收录，可在设置中选择「保留原版本」。[Minecraft Wiki 数据版本表](https://zh.minecraft.wiki/w/数据版本)
- 从「文件 → 应用设置」或按 `Ctrl+,` 可设置方块语言、新建项目的默认 Java 版版本和场景方块上限，也可打开 MCP 设置。方块上限默认 2,147,483,648（2³¹），重启后保留。超过 100 万个方块可能造成编辑和渲染卡顿。已有建筑超过新上限时，仍可打开、保存和删减方块，会增加方块总数的编辑将被拒绝。

## 全局资源包

在左下角「资源包」点「导入 ZIP / JAR」可同时选择多个 `.zip` 资源包、Minecraft 客户端或模组的 `.jar`。「批量导入目录」会按文件名顺序导入所选目录直接包含的 ZIP 和 JAR。「导入解包资源包」接受带有 `assets` 的资源根目录，例如模组的 `src/main/resources` 或 `src/generated/resources`。

桌面版在应用数据目录保存资源包的路径和顺序，所有项目共享这些记录。管理界面会显示每个包的来源路径。启动时从原路径读取最新内容，缺失或损坏的包会保留条目并显示失败原因，其余包继续加载。移除条目只删除路径记录。旧版导入的资源包使用当时保存在应用数据目录中的文件，因为旧记录没有原始路径。

「文件 → 打开文件」可多选文件，也可以一次将多个文件拖进窗口。`.builder`、`.nbt`、`.litematic` 和桌面版支持的 `.mcstructure` 各自在菜单下方打开为项目标签，`.zip` 和 `.jar` 导入全局资源包。各标签共用方块库、搜索筛选、画笔、剪贴板和视图设置。切换时沿用当前相机方向和投影方式，自动对准当前结构。每个项目各自保留结构、选区和撤销记录，关闭有修改的标签或窗口时会提示保存。

拖动资源包左侧的把手调整顺序。也可选中把手后使用 ↑ 和 ↓。应用从下往上加载，上层的同名资源优先，顺序修改后立即应用并在下次启动时恢复。新导入的包放在最上方。

桌面版可点击资源包右侧的「重新加载」，从原路径刷新方块库和场景中的资源。重载失败时，条目会显示原因，编辑器继续使用上次成功加载的资源（如有）。启动、导入或重载时，方块库和资源包管理窗口会显示加载进度。

方块库、视口和画笔使用全局资源包提供的方块定义、模型和纹理。缺少模型时显示紫黑棋盘格方块，缺少纹理时在模型对应表面显示棋盘格。视口支持 `variants`、`multipart`、模型继承、元素旋转、UV 和半透明材质。方块库优先用 `items` 指定的库存模型，兼容旧版 `models/item`，并应用 GUI 变换和染色。动画纹理使用首帧。需要原版模型和纹理的第三方资源包可放在对应版本的 Minecraft 客户端 JAR 上方。

视口根据模型 JSON 和 Create 风格的 `*_connected.png` 图集渲染连接纹理。相邻同类方块会按面方向、模型 UV 和可见边角选取图块，编辑、回放和场景截图会应用这一效果。依赖模组运行时数据的连通规则仍按编辑器可读取的模型和方块状态预览。[Create 图集布局](https://github.com/Creators-of-Create/Create/blob/mc1.21.1-6.0.10/src/main/java/com/simibubi/create/foundation/block/connected/AllCTTypes.java)

方块库上方可以切换方块语言，默认简体中文，选择会随应用保存。ZIP、JAR 和文件夹里的 `assets/<namespace>/lang` 会自动提供语言选项，支持 JSON 和旧版 `.lang`。导入原版客户端 JAR 后，编辑器也会按对应版本读取 Minecraft 或 Gradle 的语言缓存，必要时从 Mojang 获取语言文件并保存到 AppData。

方块名称先查所选语言，缺失时逐条回退到美式英语。每种语言依次查找 `block.<namespace>.<path>` 和 `item.<namespace>.<path>`，同名翻译键优先用导入资源包的值。两种语言都缺失时显示 `block.<namespace>.<path>` 原文。资源 ID 中的 `/` 会按 Minecraft 译名规则转换成 `.`。

## MCP 接入

在此项目的 Codex 会话中可用 `$builder-mcp` 引导 AI 选材、搭建、截图和保存。技能入口是 [Builder MCP 技能](.agents/skills/builder-mcp/SKILL.md)，它只放工作流与路由：连接与权限、图元与选区、程序化搭建、步骤库、总图与地形、自检出图、交付录像和常见坑分别在 `references/` 下按需读取，`scripts/mcp_probe.py` 可探测本机 MCP 的当前状态与限额。

这份技能随应用一起打包：构建时写进二进制，启动时解压到临时目录，退出时清理。`list_build_steps` 的每次回答都带 `skill` 字段，给出该目录的位置和一句要求先读技能的提示，智能体据此在动手前读 `SKILL.md` 与 `references/`。目录每次启动都会变，以工具返回的路径为准。

启动桌面应用后，从「工具 → MCP 设置」复制地址。客户端选用 **Streamable HTTP**。可用以下配置的客户端将这段内容加入 MCP 配置。

```json
{
  "mcpServers": {
    "buildermcp": {
      "url": "http://127.0.0.1:38741/mcp"
    }
  }
}
```

服务监听本机回环地址。桌面版可在「MCP 设置」中应用新端口并复制新地址。端口被占用时，现有地址继续可用。首次启动使用 `BUILDER_MCP_PORT` 或默认端口 `38741`，之后优先使用保存的端口。

访问权限可选「不允许」「只读」「读写」，默认读写并记住选择。只读可查询场景、方块和工程版本，比较差异、审查合并，获取截图、模型预览和回放导出进度，也可选取区、复制选区和调整相机。读写可编辑场景、操作文件、创建快照和分支、切换分支及执行合并，导入资源包另需临时授权。

每个工具都声明完整的 MCP 注解：只读工具标 `readOnlyHint: true`（查询、选取区、复制选区、相机、截图、预览等不改动工程的调用），会覆盖或删除数据的工具标 `destructiveHint: true`，重复调用结果一致的标 `idempotentHint: true`，所有工具的 `openWorldHint` 均为 `false`。客户端可据此决定是否需要确认；应用的「只读」模式也按 `readOnlyHint` 放行工具。

「偏好设置 → MCP → 调用超时与上限」可修改并保存超时、请求体大小、等待请求数及各工具的批量、分页和图片尺寸上限。普通调用默认等待 120 秒，导入资源包默认等待 300 秒。排队时间计入超时，超时后操作仍可能完成。大批量写入默认每次最多 10 万条，填充包围盒最多 400 万格，两种操作也受场景方块上限约束。设置应用后对新请求立即生效。若客户端缓存了工具参数，重新连接即可获取新的参数范围。

| 操作 | MCP 工具 |
| --- | --- |
| 新建、打开和保存工程 | `new_project`、`open_project`、`save_project` |
| 查询版本历史与差异 | `list_project_versions`、`compare_project_versions` |
| 建立快照、创建和切换分支 | `create_project_snapshot`、`create_project_branch`、`checkout_project_branch` |
| 审查、逐项审批和合并分支 | `review_project_merge`、`merge_project_branch` |
| 读取场景、方块及状态 | `get_scene`、`list_blocks`、`search_palette` |
| 导入全局资源包 | `import_resource_pack` |
| 放置、替换、填充、删除 | `set_blocks`、`fill_box`、`remove_box` |
| 选区、移动、旋转、缩放和撤销 | `select_box`、`transform_selection`、`undo_redo` |
| 复制、粘贴、镜像、阵列和曲面撒件 | `copy_selection`、`paste_selection`、`mirror_selection`、`array_selection`、`scatter_on_surface` |
| 相机和截图 | `set_camera`、`capture_screenshot` |
| 录制操作和导出回放 | `start_recording`、`stop_recording`、`export_replay`、`get_replay_export` |
| 预览方块状态 | `render_block_states` |
| 导出建筑 | `export_structure` |
| 查询构建步骤与程序语法 | `list_build_steps` |
| 查询内置/全局/项目构件与建筑资产 | `list_assets` |
| 定义、捕获、复制、导入、导出或删除资产 | `manage_assets` |
| 程序化搭建（原语 / 构件 / 装配体） | `build` |
| 审计建筑：统计、定位、视图、围合、连通、净空 | `analyze` |
| 读取三层部件台账与层级树，导出模型 | `get_model` |
| 实时更新构件参数/位姿或原语参数，拆除部件，导入或清空模型 | `edit_model` |

`search_palette` 可传 `"mod_id": "minecraft"` 只查原版方块，也可以同时传 `query` 搜索名称。

`import_resource_pack` 接受运行编辑器的机器上的绝对 `path`。编辑器按原路径链接 ZIP、JAR 和包含 `assets` 的解包资源包目录。用户需要先在「工具 → MCP 设置」勾选「允许 MCP 导入资源包」。权限仅在本次编辑器会话有效。导入成功后，新包位于全局资源包列表顶部，可用 `search_palette` 查询方块。

调用 `select_box` 和 `copy_selection` 后，向 `paste_selection` 传入目标 `origin` 即可放置副本。MCP 和编辑器共用剪贴板。

流水化制作可以依次调用 `new_project`、放置方块和 `save_project`，再用 `open_project` 打开返回的路径。`open_project` 和 `save_project` 接受运行编辑器的机器上的绝对路径。省略保存路径时会更新当前 `.builder` 文件，首次保存则在应用数据目录的 `exports` 下生成 `.builder`。结构交付使用 `export_structure`；也可以给 `save_project` 指定结构扩展名，将副本写到指定路径，不改变项目的保存状态。

`new_project` 可传 `"minecraft_version": "1.21.1"` 指定 Java 版导出版本。`get_scene`、`new_project` 和 `open_project` 返回可识别的 `minecraftVersion`。

`open_project` 也可传入 `paths` 批量打开标签，并返回每个打开失败的文件及原因。传入已打开的 `path` 可切换到对应标签，`get_scene` 的 `openProjects` 列出当前标签。调用方可传 `discard_unsaved: true` 明确允许替换有未保存改动的当前项目。向指定的已有路径保存时可传 `overwrite: true` 覆盖文件。`export_structure` 会在 `exports` 生成独立副本，并以建筑包围盒的最小坐标为局部原点。

工具使用 `[x, y, z]` 坐标，+X 朝东、+Y 朝上、+Z 朝南。例如用 `fill_box` 创建石砖地基，然后调用 `capture_screenshot` 查看视口。

```json
{
  "from": [0, 0, 0],
  "to": [10, 0, 8],
  "state": "minecraft:stone_bricks"
}
```

`set_camera` 可传 `{"projection":"orthographic"}` 切换正交投影，或传 `{"preset":"isometric"}` 直接取等轴视角。

`capture_screenshot` 返回 PNG 图像内容。传入 `{"transparent":true,"width":1600}` 可按当前取景渲染透明底建筑图，最长边为 1600 像素。默认截图模式下，`width` 限制截图宽度。

先调用 `start_recording`，再执行搭建操作，最后用 `stop_recording` 结束录制。`export_replay` 使用调用时的相机导出 WebM，按每步 0.2 秒播放。可传入绝对 `.webm` 路径，或省略 `path` 让应用在 `exports` 目录生成文件。向 `get_replay_export` 传入 `{"export_id":"上一步返回的 exportId"}` 查询，`status` 为 `completed` 时会返回 `path` 和 `bytes`。

`render_block_states` 使用已导入的资源包渲染 1 至 32 个方块状态，按输入顺序返回 256×256 的透明背景 PNG。缺少模型或纹理时使用紫黑棋盘格，空气返回空白图。`follow_camera` 默认为 `false`，使用默认斜视角。设为 `true` 时，预览沿用当前视口的相机方向和投影方式，并将对应方块居中。

MCP 写入或预览旗帜时可传入 `blockEntity` 和旗帜状态。拼图方块的 `blockEntity` 可设置 `name`、`target`、`pool`、`final_state`、`joint` 和两个优先级。

```json
{
  "states": [
    "minecraft:stone_bricks",
    { "name": "minecraft:spruce_stairs", "properties": { "facing": "east", "half": "top" } }
  ],
  "follow_camera": true
}
```

普通箱子、陷阱箱和铜箱子可在右侧设置战利品表，数据随 Java `.nbt` 和 `.litematic` 保存。MCP 的 `set_blocks` 可传入 `blockEntity: {"lootTable":"minecraft:chests/simple_dungeon","lootTableSeed":"9223372036854775807"}`。种子用有符号 64 位十进制字符串表示，省略或设为 `"0"` 时由游戏随机生成。

### 程序化搭建与三层建筑体系

Builder MCP 的程序化建造形成清晰的三层架构：

- **Primitive（原语）**：墙体、楼板、屋顶、拱、穹顶、曲面、楼梯、地形、阵列（`array`）等 30 个基础生成步骤。
- **Component（构件）**：由多个原语（及子构件）组成的参数化建筑对象，自带类型化参数 schema、标准局部坐标系（原点 `[0, 0, 0]`、默认朝南）、`when` 条件分支、朝向/镜像/材质族替换与局部锚点。应用内置 10 个常用构件（带框窗、拱券门洞、门廊、挑台阳台、老虎窗、壁炉烟囱、拱券开间、扶壁墩、标准楼梯间、路灯柱）。
- **Assembly（装配体）**：由多个构件/原语/子装配体组成的房间、单体建筑乃至建筑群，或从场景选区/包围盒/部件以及 `.nbt` / `.litematic` / `.mcstructure` / `.builder` 捕获导入的可复用体素建筑资产（保留旗帜、箱子、拼图方块等方块实体）。应用内置 5 个参数化装配体（拱顶厅室、木构农舍、瞭望塔、庭院亭阁、街区组合）。

在桌面编辑器中，左侧栏可切换「方块」与「构件与资产」面板，浏览内置、全局资产库（跨项目保存在应用数据目录 `architectural-assets/`）与当前项目的资产，直接配置坐标、朝向、镜像与参数放置到场景，或一键捕获、导入、导出资产；右侧检查器的「模型层级」展示场景中三层 BIM 部件树，支持选中高亮、原地调整参数/朝向实时重建、存为资产和递归拆除。项目级资产与三层模型层级一并保存在 `.builder` 原生工程中，并支持项目版本对比与合并。

`list_build_steps` 分节说明 30 个原语步骤与程序/三层组合语法，`list_assets` 与 `manage_assets` 用于查询和管理构件及建筑资产。`build` 用一次调用提交一段程序：`steps` 支持原语 `{ "op": ... }`、构件 `{ "component": ... }`、装配体 `{ "assembly": ... }` 和模板 `{ "use": ... }`，并支持 `repeat` 循环与 `when` 条件。全部步骤通过检查后才作为一次修改写入，任何一步出错都不会留下半成品；`dry_run: true` 只返回将要写入的内容，并把整段程序里当前资源包中不存在的方块一次列全，附上最接近的名字，免得一个一个试。

```json
{
  "procedure": {
    "steps": [
      { "op": "levels", "levels": { "ground": 64 } },
      { "op": "floor", "id": "floor", "from": [0, 0], "to": [8, 6], "y": "@level:ground", "material": "oak_planks" },
      { "op": "walls", "id": "shell", "from": "@floor.min_xz", "to": "@floor.max_xz", "y": "@level:ground + 1", "height": 4, "material": "cobblestone", "openings": [{ "side": "south", "at": 4 }] },
      { "op": "roof", "id": "roof", "from": "@shell.min_xz", "to": "@shell.max_xz", "y": "@shell.top_y + 1", "material": "oak_planks" }
    ]
  }
}
```

楼板铺在楼层标高处，墙从楼板的上一行砌起，门窗才会落在正确的行上。后面的步骤若把门覆盖，`build` 会报错并提示调整顺序。

带 `id` 的步骤成为模型中的部件。`get_model` 列出各部件及其完好程度：`intact` 是仍按原样站立的格数，`covered` 是被后续部件覆盖的格数，其余是此后被改过的格数。传 `part` 读取部件的锚点，例如门所在的 `door`；传 `export` 得到可保存的模型文档。修改方案后，用相同的步骤加 `only` 重建指定部件，其余部分和手工修改保持不变。`edit_model` 的 `update` 原地改一个部件：构件或装配体改 `params`、`at`、`facing`、`rotation`、`mirror`、`material_map`，原语改 `args` 里的步骤参数（例如 `{"args":{"facing":"north"}}`），部件没写的参数保持原样。`remove` 拆除部件并还原它占据之前的方块，`import` 载入导出的文档，`clear` 清空台账。打开或新建项目会清空台账。

屋顶、穹顶、拱、楼梯和 `surface` 等曲面由编译器按每个半块的体积拟合为楼梯、半砖和整块。45° 屋面是连续的楼梯，较缓的坡由半砖和楼梯交替。墙、栅栏、玻璃板和楼梯拐角按原版方块更新的规则自动连接。

`analyze` 以文本报告整个场景、某个部件或一个范围。`stats` 统计材料，`find` 定位方块，`plan`、`section`、带 `view` 的 `elevation` 画出字符视图，`enclosure` 检查房间是否围合，`connected` 检查结构是否连成一体，`clearance` 检查通行净空。

场地准备步骤可在 `list_build_steps` 的 `steps.terrain` 中查询：

- `grade_site`：例如 `{"op":"grade_site","from":[0,0],"to":[8,6],"y":63}`。角点也可传建筑包围盒的 `[x,y,z]` 坐标，角点的 Y 不参与计算。占地内挖掉目标 Y 以上的方块，在低处填到目标 Y；不填地表以下的既有空洞。空柱默认只填最上面一格，可用 `base` 指定填筑底标高。先用 `dry_run: true` 查看各步的 `metrics.cut`、`metrics.fill`，确认后再写入。
- `import_heightmap`：例如 `{"op":"import_heightmap","from":[0,0],"heights":[[62,63],[63,64]],"thickness":3}`。也可用 `dem` 传 ESRI ASCII 栅格文本，或用 `contours` 传局部 `[x,z]` 等高线及 `width`、`depth`。每个栅格样本对应一列方块，行内向东、行间向南；缺失值不写入。可用 `offset` 和 `scale` 转换标高，不支持直接读取 GeoTIFF、Minecraft 存档或图片。
- `analyze` 用 `{"check":"slope"}` 查看坡角与下坡坡向（北为 0°，顺时针），用 `{"check":"elevation"}` 查看最低、最高、平均高程及分布。两者取范围内每列最高的非通行方块；建议在搭建筑前分析，或用 `from` / `to` 限定场地。

`build` 默认每次最多展开 2000 步、写入 300 万个方块，`analyze` 默认每次检查 50 万格、视图输出 12,000 格，均可在「偏好设置 → MCP → 调用超时与上限」调整。展开的步数不够时（模板与 `repeat` 循环会展开成一步一步），可以在同一次调用里加 `"max_steps": 5000` 申请更多，上限由同一处的「步骤硬上限」决定；超出仍然报错，那就拆成多次调用。
