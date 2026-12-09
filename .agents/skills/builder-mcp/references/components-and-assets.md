# 参数化构件、装配体与建筑资产

Builder MCP 的程序化建造按三个层级组织，从底层生成到可复用建筑资源逐级组合：

| 层级 | 英文 | 角色 | 调用方式 |
|---|---|---|---|
| 原语 | `primitive` | 墙体、拱、曲面、屋顶、楼梯、阵列等 30 个基础生成能力 | `{ "op": "walls", … }` |
| 构件 | `component` | 由多个原语（及子构件）组成的参数化建筑对象 | `{ "component": "framed_window", … }` |
| 装配体 | `assembly` | 由多个构件/原语/子装配体组成的房间、建筑或建筑群，或捕获/导入的可复用体素建筑资源 | `{ "assembly": "timber_cottage", … }` |

**严格分层**：构件只能组合原语和子构件，不能包含装配体；装配体可以组合原语、构件和子装配体，也可以直接是捕获或导入的体素资源。

## 查资产与管资产

### 查询：`list_assets`

- 列表：`list_assets {}` 或按条件过滤 `{"kind": "component" | "assembly", "source": "builtin" | "library" | "project", "format": "parametric" | "voxel", "category": "...", "query": "..."}`。
- 详情：`list_assets {"id": "timber_cottage", "include_definition": true}` 返回完整参数 schema、默认朝向、局部锚点，以及参数化步骤或体素包围盒信息。

### 管理：`manage_assets`

| `action` | 作用 | 常用参数 |
|---|---|---|
| `define` | 定义参数化构件或装配体并存入项目或全局库 | `asset`, `scope` (`"project"` / `"library"`), `overwrite` |
| `capture` | 从场景选区、包围盒、模型部件或整座场景捕获可复用体素装配体（保留旗帜/箱子/拼图等方块实体） | `id`, `source` (`"selection"` / `"box"` / `"parts"` / `"scene"`), `from`/`to` 或 `parts`, `scope`, `anchor_mode` (`"min"` / `"center_bottom"`), `default_facing` |
| `copy` | 在 `builtin` / `library` / `project` 之间复制或重命名资产 | `source_ref`, `scope`, `id`, `overwrite` |
| `import` | 从 JSON 对象或本机 `.json` / `.nbt` / `.litematic` / `.mcstructure` / `.builder` 导入资产 | `asset` 或 `path`, `scope`, `id`, `anchor_mode`, `overwrite` |
| `export` | 返回资产 JSON 或写入本机文件 | `id` 或 `source_ref`, `path`, `overwrite` |
| `delete` | 从 `project` 或 `library` 删除资产（内置资产不可删） | `id`, `scope` |

## 资产作用域与解析顺序

引用资产时可以直接写裸 ID（如 `"porch"`），也可以带作用域前缀明确指定（`"builtin:porch"`、`"library:my_house"`、`"project:facade_bay"`）。裸 ID 按以下优先级解析：

1. **inline**：当前 `build` 程序内的 `components` / `assemblies` 临时定义。
2. **project**：当前 `.builder` 工程内保存的资产（随 `.builder` 保存并纳入版本对比与合并）。
3. **library**：全局本机资产库（跨项目持久化在应用数据目录 `architectural-assets/`）。
4. **builtin**：随应用内置的参数化构件与装配体。

## 局部坐标、朝向、镜像与材质映射

所有构件与装配体都在**标准局部坐标系**下定义：局部原点 `[0, 0, 0]`，默认正立面朝南（`defaultFacing: "south"`，即 `+Z` 朝外、`+Y` 朝上）。

放置实例时：

```json
{
  "assembly": "timber_cottage",
  "id": "cottage_east",
  "at": [20, 64, 10],
  "facing": "east",
  "mirror": "x",
  "params": { "width": 11, "depth": 9, "wall_height": 5, "has_porch": true, "has_chimney": true },
  "material_map": {
    "oak_planks": "spruce_planks",
    "cobblestone": "stone_bricks"
  }
}
```

- `at`：局部 `[0, 0, 0]` 落到世界坐标的位置（支持 `@part.anchor`、`@level:`、`@grid:` 与表达式）。
- `facing` / `rotation`：把资产从 `defaultFacing` 转到目标朝向（`south` / `west` / `north` / `east`），或顺时针绕 Y 轴旋转 `0` / `90` / `180` / `270` 度。所有坐标、朝向方块状态（楼梯、门、活板门、墙、栅栏等）与局部锚点都会自动变换。
- `mirror`：`"none"` | `"x"` | `"z"`，在旋转前按局部 X 或 Z 轴翻转。
- `material_map`：按方块 ID 或材质族覆写整棵子树的材质。例如把 `"oak_planks"` 映射到 `"spruce_planks"` 时，构件内部的 `oak_stairs`、`oak_slab`、`oak_fence`、`oak_door`、`oak_trapdoor`、`oak_log` 也会自动同步换族。

## 定义自定义参数化构件与装配体

在 `build` 程序内联定义，或用 `manage_assets {"action": "define"}` 保存：

```json
{
  "components": {
    "stone_pilaster": {
      "name": "石柱壁柱",
      "category": "structure",
      "defaultFacing": "south",
      "params": {
        "height": { "type": "integer", "default": 5, "min": 2, "max": 20 },
        "material": { "type": "material", "default": "stone_bricks" },
        "with_cap": { "type": "boolean", "default": true }
      },
      "steps": [
        { "op": "columns", "id": "shaft", "at": [[0, 0]], "y": 0, "height": "= height", "material": "{{material}}", "base": "{{material}}", "capital": "{{material}}" },
        { "op": "band", "id": "cap", "when": "with_cap", "from": [-1, 0], "to": [1, 0], "y": "= height", "material": "{{material}}" }
      ],
      "anchors": {
        "top": [0, "= height", 0]
      }
    }
  },
  "steps": [
    { "component": "stone_pilaster", "id": "pilaster_1", "at": [4, 64, 0], "params": { "height": 6 } }
  ]
}
```

- 参数类型支持：`integer`、`scalar`、`boolean`、`string`、`material`、`enum`、`position`、`plan2`。
- `when` 条件：任意步骤可带 `when` 布尔表达式（支持 `==`、`!=`、`<`、`<=`、`>`、`>=`、`&&`、`||`、`!` 和字符串/布尔字面量），条件为假时跳过该步。
- 局部锚点：容器实例自动把自定义 `anchors` 与包围盒锚点变换到世界坐标，后续步骤可直接引用 `@cottage_east.top_y`、`@pilaster_1.top` 等。

## 层级模型台账与参数实时更新

- 放置带 `id` 的构件或装配体后，其子步骤会以 `父ID__子ID` 记录在模型台账中。
- `get_model {"tree": true}` 按三层树状结构返回模型；`get_model {"tier": "assembly"}` 可按层级筛选。
- **实时改参 / 改位置 / 改朝向**：不用手拆重画，直接调 `edit_model` 的 `update`：

```json
{
  "action": "update",
  "part": "cottage_east",
  "facing": "north",
  "params": { "width": 13, "roof_material": "deepslate_tile_stairs" },
  "dry_run": true
}
```

确认演算结果后再把 `dry_run` 设为 `false` 写入。拆除父节点（`edit_model {"action": "remove", "parts": ["cottage_east"]}`）会递归拆掉整棵子树并准确还原被覆盖前的旧方块。

## 阵列原语（`array`）

当需要把已生成的单个部件或局部盒子按直线、网格或环形复制时，使用 Tier 1 的 `array` 步骤：

- `mode: "linear"`：`count` + `step: [dx, dy, dz]`（或 `target: [x, y, z]` 均匀插值），可选 `step_rotation`（0/90/180/270）与 `mirror_alternate: true`。
- `mode: "grid"`：`counts: [nx, ny, nz]` + `spacing: [sx, sy, sz]`。
- `mode: "radial"`：`count` + `center: [x, y, z]` + `radius` + `start_angle` / `sweep`，`rotate_instances: true` 让每个副本绕圆心自动旋转。
- `mode: "radial"` + `preserve_phase: true`：沿用源块相对于 `center` 的角度与半径。以 `sweep` 的正负决定旋转方向，`abs(sweep) >= 360` 时步长为 `sweep / count`，其余角度用 `sweep / (count - 1)`。步长须为 90° 的整数倍。省略 `radius` 和 `start_angle`。
- `mode: "symmetry"`：`center` + `folds: 4`（四向旋转对称）或 `folds: 8`（再加四份镜像副本），源块本身即其中一份，适合建对称地标。
- 对称与保相位环形阵列的副本重叠时，实块优先于空气。`include_source` 默认保留源实块。设置 `skip_air: false` 时，清除仅被空格覆盖的位置。

## 内置构件与装配体一览

### 内置构件（10 个 `component`）

| ID | 名称 | 关键参数 |
|---|---|---|
| `framed_window` | 带框窗户 | `width`, `height`, `depth`, `arch`, `material`, `glass`, `sill`, `lintel` |
| `arched_doorway` | 拱形门入口 | `span`, `legs`, `depth`, `arch_kind`, `material`, `door`, `threshold_material`, `has_threshold` |
| `porch` | 入口门廊 | `width`, `depth`, `height`, `roof_kind`, `floor_material`, `post_material`, `roof_material`, `railing_material`, `has_railing`, `has_steps` |
| `balcony` | 悬挑阳台 | `width`, `depth`, `floor_material`, `trim_material`, `railing_material`, `railing_height`, `has_corbels` |
| `dormer` | 老虎窗 | `width`, `depth`, `height`, `roof_kind`, `wall_material`, `roof_material`, `glass` |
| `chimney` | 砌体烟囱 | `height`, `base_width`, `material`, `trim_material`, `has_crown` |
| `arch_bay` | 连拱开间单元 | `span`, `pier_height`, `depth`, `arch_kind`, `material`, `trim_material`, `has_cornice` |
| `buttress` | 阶梯扶壁 | `height`, `depth`, `width`, `material`, `cap_material` |
| `stair_module` | 楼梯构件 | `rise`, `width`, `support`, `material`, `railing_material`, `has_railing` |
| `lamp_post` | 庭院灯柱 | `height`, `base_material`, `post_material`, `light_material` |

### 内置装配体（5 个 `assembly`）

| ID | 名称 | 关键参数 |
|---|---|---|
| `vaulted_room` | 拱顶房间 | `width`, `depth`, `wall_height`, `vault_kind`, `wall_material`, `floor_material`, `trim_material`, `glass` |
| `timber_cottage` | 木构小屋 | `width`, `depth`, `wall_height`, `wall_material`, `base_material`, `post_material`, `roof_material`, `has_porch`, `has_chimney`, `has_dormer` |
| `watchtower` | 石砌瞭望塔 | `radius`, `height`, `shape`, `cap`, `material`, `trim_material`, `roof_material`, `has_buttresses` |
| `courtyard_pavilion` | 庭院凉亭 | `width`, `depth`, `height`, `floor_material`, `column_material`, `roof_material`, `railing_material` |
| `street_block` | 街区建筑群 | `count`, `spacing`, `street_width`, `road_material`, `wall_material`, `roof_material` |
