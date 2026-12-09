# 程序化搭建（build）

整座建筑用 `build` 一次提交多步，**不要逐块摆放**。所有步骤先整体演算、检查通过，再一次写入场景，作为**一次撤销**。演算中途出错，场景原样不动。

## 程序长什么样

```json
{
  "seed": 7,
  "templates": {
    "bay": {
      "params": ["x"],
      "steps": [ { "op": "fill", "from": ["= x", 0, 0], "to": ["= x + 3", 3, 4], "material": "stone_bricks" } ]
    }
  },
  "steps": [
    { "op": "levels", "levels": { "GF": 64, "L2": "= @level:GF + 4" } },
    { "op": "floor", "id": "ground", "from": [0, 0], "to": [12, 12], "y": "@level:GF", "material": "cobblestone" },
    { "op": "walls", "id": "shell", "from": [0, 0], "to": [12, 12], "y": "= @level:GF + 1", "height": 4, "material": "stone_bricks" },
    { "op": "roof", "id": "top", "from": [0, 0], "to": [12, 12], "y": "= @level:GF + 5", "kind": "gable", "material": "oak_planks" }
  ]
}
```

也可以直接给步骤数组 `[{…},{…}]`。步骤有四种形态：
- **原语（Primitive）**：`{ "op": "walls", "id": "shell", … }`
- **构件（Component）**：`{ "component": "framed_window", "id": "win_1", "at": [4, 66, 0], "facing": "south", "params": { … } }`
- **装配体（Assembly）**：`{ "assembly": "timber_cottage", "id": "house_1", "at": [0, 64, 0], "facing": "east", "mirror": "none", "material_map": { … }, "params": { … } }`
- **模板调用**：`{ "use": "bay", "args": { "x": 3 } }`

程序顶层还支持内联定义 `components` 与 `assemblies`（局部标准坐标系，支持带类型 `params` schema、`when` 条件与局部 `anchors`）；跨调用或跨项目复用请看 `references/components-and-assets.md`。

**变量怎么引用**：循环变量、模板参数和构件参数是**普通名字**，只能出现在表达式或 `{{param}}` 插值里。表达式要写 `= x` 或 `{{x}}` 这种形式；光写 `"x"` 会被当成字符串。同理 `@` 开头只用于 `@level:`、`@grid:`、`@part.` 这三类引用，不能拿来引变量。

## 标高与轴线（datums）

- `levels` 命名标高：`{ "op": "levels", "levels": { "GF": 64, "L2": "= @level:GF + 4" } }`。后面用 `"y": "@level:L2"` 取用。
- `grid` 命名轴线：`{ "op": "grid", "x": [ { "label": "A", "at": 0 }, { "label": "B", "at": 12 } ] }`，用 `"@grid:B"` 取坐标。x 轴默认按数字 1、2… 编号，z 轴按字母 A、B… 编号；直接给坐标数组 `["x": [0, 12]]` 时就按这个默认规则编号。
- 标高和轴线**跨调用留存**，后续 `build` 可以继续引用，也可以继续用 `get_model` 读出来。
- **楼板铺在标高处，墙从楼板的上一行砌起**，门和窗才会落在正确的行上。

## 循环与模板

- `repeat` 可以是：`3`（`i` 从 0 到 2）、`[1,2,5]`（`i` 取这些值）、`{ "var": "i", "from": 0, "to": 4, "step": 2 }`、`{ "var": "i", "in": [1,2,5] }`，或这些的数组（第一个是最外层）。
- 循环变量在步骤参数和 `id` 里都可用（写成 `"= i"` 或 `"{{i}}"`），另有一个 `round`（当前轮次序号，从 0 开始）。
- `id` 里必须体现变量，否则重复的步骤会互相覆盖：`"id": "floor_{{i}}"`。
- 模板：`templates: { "NAME": { "params": ["x"], "steps": [...] } }`，调用时 `{ "use": "NAME", "args": { "x": 3 } }`。模板里用 `"= x"` 或 `"{{x}}"` 引用参数。模板嵌套最多 8 层。

## 表达式、条件与锚点

- 表达式：以 `=` 或 `@` 开头的字符串，或填完 `{{ … }}` 后只剩算术的字符串。支持 `+ - * / % ^`、比较与逻辑运算（`< <= > >= == != && || !`）、布尔与字符串字面量（`true`/`false`/`"gable"`）、括号、`min max abs round floor ceil sqrt sign clamp sin cos atan2 hypot pi`，以及 `@part.anchor`、`@level:NAME`、`@grid:LABEL`。
- `when` 条件：任意步骤可带 `when` 布尔表达式（如 `"when": "stories >= 2 && has_porch"`），求值为假时跳过该步。
- `{{ 表达式 }}` 可以嵌在文本、ID 或材质名（如 `"{{wood}}_planks"`）里替换。
- **曲面步骤的 `height` 表达式另有一套变量**：`terrain` 和 `surface` 的 `x`, `z` 是**世界坐标**，`u`, `v` 是从 0 归一化到 1 的相对坐标。要跟某处对齐就用 `u`, `v`，别用 `x`, `z`——详见 `step-library.md` 的「高度表达式的坐标系」。
- 每个部件自带锚点：`min` `max` `size` `center` `mid` `top_center` `min_xz` `max_xz` `center_xz`（点）、`bottom_y` `top_y`（数）、`width` `height` `depth`（数）。取点的某个分量用 `center_x`、`top_center_z` 这种写法。`walls` 步骤还会给出 `door` 锚点，指向门所在的那一格；构件/装配体还可以额外暴露变换后的自定义 `anchors`。

## 材料

- 材料可以是：方块 ID（`"oak_planks"`）、带属性的状态串、状态对象、它们的列表，或 `{ "方块": 权重 }` 混合。属性值是字符串。
- **混合是逐格抽样的**：整面墙、整片地面混用几种材料会斑斑驳驳。要素净的表面只给一种材料；混合留给点缀，或只混差别明显的两种。`floor` 可以用 `pattern: "planks"` 把混合按整条木板分组。
- 造型类步骤（屋顶、穹顶、拱、楼梯）接受"族"：给 `oak_planks` 会自动用上 `oak_stairs`、`oak_slab`。曲面不要自己体素化，交给编译器转成楼梯、半砖和整块。

## 部件、层级模型、实时改参与拆除

- 给步骤加 `id`，它就成为建筑模型里的一个**部件**；构件/装配体实例的子步骤会自动挂在父节点之下（`parent__child`）。
- `get_model {}` 列出所有部件、完好程度和包围盒；传 `{"tree": true}` 返回三层嵌套树，传 `{"tier": "component" | "assembly" | "primitive"}` 按层级筛选；`get_model {"part":"shell"}` 读它的锚点、变换、参数、`input` 和 `variables`。
- **修改已放置构件/装配体**：用 `edit_model {"action": "update", "part": "cottage_1", "at": ..., "facing": ..., "mirror": ..., "params": { ... }, "material_map": { ... }, "dry_run": true}` 原地实时重算并替换整棵子树，无需手拆重画。
- **修改已放置原语部件**：用 `edit_model {"action": "update", "part": "wedge_1", "args": { "facing": "north" }}` 原地重算这一个部件，它原来占的方块会还原回去。`args` 里写该步骤自己声明的参数（`list_build_steps {"op":"solid"}` 查），没写的保持原样；`at`、`facing` 也可以直接写在顶层当简写。材质用 `args {"material":"stone"}` 改；原语没有 `params`/`rotation`/`mirror`/`material_map`，那些是构件/装配体专用的。
- 构件内部的原语是按构件的局部坐标写的，只有当那个构件就放在世界原点、也没转向时才能单独改，否则请改那个构件本身。
- 改原语步骤方案后，用**同样的步骤**加 `{"only":["shell"]}` 只重建那一个部件；`levels` 和 `grid` 仍然生效。
- `edit_model {"action":"remove","parts":["shell"]}` 拆掉部件（若为构件/装配体则递归拆除整个子树），并把它占据之前的方块还原回去。
- `edit_model {"action":"clear"}` 只清空模型账本，**方块留在场景里**；`{"action":"import","model":…}` 用 `get_model {"export":true}` 导出的文档替换模型。

## 演算与预算

- `build {"procedure":…,"dry_run":true}` 只演算不写入。返回里：
  - `terrain`：改写的既有方块数 `replaced`、未直接接地的点数 `unsupported`、已测到的最大间隙 `maxGap`、向下 32 格仍未找到支撑的点数 `noSupportWithinDepth`，以及示例坐标。
  - `space`：总图约束的冲突数与示例。
  - `steps`：每步写了多少方块；`parts`：每个部件的格数与包围盒。
- 默认按每个 X/Z 列**最低的建筑方块**做接地检查。有柱脚、挑檐时用 `support_points` 指定真正的接地点（只在 `dry_run` 下可用）。
- `dry_run` 会把整段程序读一遍，把**当前目录里不存在的方块一次列全**（每条都写明是哪一步、做什么用的），并顺带给出目录里最接近的几个名字（`Did you mean …`）。按这份清单一次改完，别一个一个试。真正写入时仍会在第一个不存在的方块上停下。
- 预算：单次调用展开的步数上限和写入次数上限（含重复写同一格）都由用户设置限定，默认值见 `src/mcp-limits.json`。模板与 `repeat` 循环会展开成一步一步，展开步数不够时在同一次调用里加 `"max_steps": 5000` 申请更多（在用户设的硬上限之内）；连硬上限都不够才报错让你拆成多次调用——照做，别硬塞。
