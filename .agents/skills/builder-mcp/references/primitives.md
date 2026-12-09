# 图元与选区操作

坐标是整数格：`[x, y, z]`，**+X 朝东、+Y 朝上、+Z 朝南**。所有 `from`/`to` 都**包含端点**。

## 方块状态怎么写

三种等价写法，属性值一律用字符串：

```json
"minecraft:stone_bricks"
"minecraft:dark_oak_leaves[persistent=true]"
{ "name": "minecraft:oak_stairs", "properties": { "facing": "south", "half": "bottom" } }
```

- 省略命名空间时按 `minecraft:` 处理。
- 属性名和取值必须来自 `search_palette` 返回的 `properties`；写错会在放置时报错。

## 放置与清除

- `set_blocks {"blocks":[{"pos":[3,0,-1],"state":{"name":"minecraft:stone_brick_stairs","properties":{"facing":"south","half":"bottom"}}}]}` —— 一次调用里所有格子算**一次撤销**。`state: null` 删除该格。
- `set_blocks` 还可带 `blockEntity`：旗帜的 `patterns`、Java 拼图的 `name/target/pool/final_state/joint/selection_priority/placement_priority`、箱子的 `lootTable`（可带 `lootTableSeed`）。省略 `blockEntity` 表示保留同类方块上已有的数据。
- `fill_box {"from":[0,0,0],"to":[6,0,4],"state":"minecraft:stone_bricks"}` —— 填实心。`hollow: true` 填外壳并清空内部，适合做房间。
- `remove_box {"from":[0,0,0],"to":[6,3,4]}` —— 删掉盒内方块。

## 选区

- `select_box {"from":…,"to":…}` 选中盒内**已有**的方块。
- `copy_selection {}` 复制当前选区，返回复制数量与包围盒尺寸 `[宽, 高, 深]`。
- `paste_selection {"origin":[x,y,z]}` —— `origin` 是副本**包围盒最小角**。副本占据的格子覆盖目标内容，副本的空格保留目标内容。粘贴后副本被选中。

## 变换

- `transform_selection {"origin":[x,y,z],"rotation":90,"size":[w,h,d]}` —— 移动、绕 Y 轴**俯视顺时针**旋转、缩放。**先旋转后缩放**。不传 `origin` 时最小角保持不动；选区外的格子不受影响。
- `mirror_selection {"axis":"x"}` —— 绕选区中心镜像，`axis` 取 `x`/`y`/`z`。或 `{"plane":"yz","at":10.5,"copy":true}` 以指定平面镜像：`plane` 取 `xy`/`xz`/`yz`，`at` 是平面沿法线的坐标，可取半整数。默认**替换**选区，`copy: true` 保留原件另造镜像。可镜像的朝向属性会一起翻转。与既有方块重叠会报错。
- `array_selection {"from":[0,0,0],"to":[12,0,0],"count":4}` —— 在两端之间放四件，`count` **包含两端**。用 `spacing` 代替 `count` 时按指定间距沿线走，走不满一步就不补最后一件。阵列点取构件包围盒最小角；原件最小角与某个阵列点重合时原件算其中一个实例。**任何重叠都会整批拒绝**，不会部分放置。
- `scatter_on_surface {"from":[0,10,0],"to":[30,20,30],"density":0.15,"seed":42}` —— 把当前选区当作一个**刚体**，放到范围内每个 X/Z 列**最高的支撑方块**上方。
  - `density` 是每列的采样概率（0–1），`seed` 让结果可复现。
  - `random_rotation: true` 让每件随机做 Y 轴直角旋转。
  - `min_support`（默认 0.5）是最低层方块里必须有正下方支撑的比例；低于这个比例整件跳过，计入 `skippedUnsupported`。要求全部接地就设 `1`；允许悬空不检查就设 `0`。
  - 源选区本身不参与支撑判断。

## 改一个已放置的原语部件

- `edit_model {"action":"update","part":"wedge_1","args":{"facing":"north"}}` —— 按 id 原地改这一个部件的参数并重算，方块一次性写入，它原来占的格子会还原。
- `args` 里只写要改的参数，键名是该步骤声明的参数名（`list_build_steps {"op":"solid"}` 可查）；写错会报错并列出该步骤接受哪些参数。没写的参数保持部件原来的值。
- `at`、`facing` 也可以直接写在顶层当简写：`edit_model {"action":"update","part":"wedge_1","facing":"north"}`。对构件/装配体来说它们是摆放位置和朝向，对原语来说是该步骤自己的 `at`、`facing` 参数。
- 原语没有 `params`、`rotation`、`mirror`、`material_map`；材质用 `args {"material":"stone"}` 改。
- 构件内部的原语按构件的局部坐标写成，除非那个构件就放在世界原点、也没转向，否则请改那个构件本身。

## 撤销

- `undo_redo {"action":"undo"}` / `{"action":"redo"}` —— 回退最近一次项目编辑，**用户在桌面里手改的也算**。
- `fill_box`、`set_blocks`、`build`、镜像、阵列、撒件各自算**一次**撤销。
- 撤销是"最近一次编辑"粒度：连续做了五次 `fill_box`，要撤五次才回到原状。想整体回退一大段，改用 `build` 的 `only` 或 `edit_model` 拆部件。

## 分页

`list_blocks`、`search_palette`、`site_plan` 都分页，返回里有 `total`、`offset`、`nextOffset`。`nextOffset` 不为 null 时把它作为下一次的 `offset` 继续取。**不要一次请求超大 limit**，超上限会直接报错。
