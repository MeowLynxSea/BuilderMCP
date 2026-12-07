# 自检与出图

## analyze

`analyze` 输出纯文本，适合读，也适合直接转述给用户。公共参数：`from`/`to` 限定范围，`part` 只审计某个部件的包围盒，`limit` 控制列出多少条（默认 12）。

| check | 必填 | 干什么 |
|---|---|---|
| `stats` | —— | 范围、总方块数、填充率，以及材料用量排行 |
| `find` | `blocks` | 某种方块或几种方块在哪儿、多少个、包围盒和坐标 |
| `plan` | `at`（Y 行） | 俯视字符图：行是 z，列是 x，`.` 是空气 |
| `section` | `at`（切面坐标）+ `axis`（`x` 或 `z`） | 竖向剖面：行是 y，列是横向轴 |
| `elevation` | —— | 不带 `view` 是地形高程分布；带 `view`（`south`/`north`/`east`/`west`）是立面字符图 |
| `slope` | —— | 坡度分布、下坡方向、最陡的采样点 |
| `enclosure` | —— | 哪些空间是封闭的；带 `at: [x,y,z]` 时只判断那一格是否与外界相通 |
| `connected` | —— | 结构是否连成一体，列出分离出去的块 |
| `elevation`/`plan` 等还有 `height`（`clearance` 用） | | |

具体例子：

```
analyze {"check":"enclosure"}                       列出封闭的房间
analyze {"check":"enclosure","at":[5,65,5]}          这一格在不在封闭空间里
analyze {"check":"connected"}                        有没有掉队的零件
analyze {"check":"clearance","at":65,"height":2}     65 层能不能走人
analyze {"check":"plan","at":65}                     65 层的俯视图
analyze {"check":"section","at":6,"axis":"z"}        z=6 处的剖面
analyze {"check":"elevation","view":"south"}         南立面
analyze {"check":"find","blocks":"oak_door"}         门都在哪
```

要点：

- 字符视图下方有 **Legend**，图例里写明每个字符对应哪种方块；带属性的方块会写成 `{facing=south}` 这样。
- 视图有格数预算（列 × 行）。超了会报错，让你用 `from`/`to` 缩小范围——别硬跑。
- `enclosure` 会把范围外扩一格做洪水填充，所以**房间封没封好**看的是墙有没有真的合上，而不是墙顶。
- `clearance` 的 `at` 是 Y 行，`height` 是需要的净空行数（默认 2，最多 8）。`o` 表示脚下有方块且头顶够高，`.` 是悬空且无阻挡，`#` 是被堵住。

## 截图

- `set_camera {"preset":"isometric"}` —— 预设有 `angled`、`isometric`、`front`、`right`、`top`；`isometric` 默认正交投影，适合看体量关系。也可以 `{"position":[x,y,z],"target":[x,y,z]}` 自己摆，或 `{"projection":"orthographic"}` 只换投影。
- `capture_screenshot {"width":1920}` —— `width` 是最长边（默认 1440，上限按用户设置）。`{"transparent":true}` 出透明底的建筑图，适合放进文档或后期合成。
- 截图用的是当前视口的宽高比；先 `set_camera` 再 `capture_screenshot`，顺序别反。

## 核对单个方块

- `render_block_states {"states":[{"name":"minecraft:stone_bricks"}]}` —— 每个状态出一张 256×256 透明图。默认一次最多 64 个（上限按用户设置）。
- `follow_camera: true` 沿用当前视口方向和投影；`false` 用默认斜视角。
- 缺模型或纹理会显示**紫黑棋盘格**；空气返回空图。
- 旗帜这类方块要带 `blockEntity` 才能看到图案：`{"state":"minecraft:white_banner","blockEntity":{"patterns":[{"pattern":"stripe_bottom","color":"red"}]}}`。
- 要核对**已经放置的**方块坐标和状态，用 `list_blocks`（带 `from`/`to` 限定范围），不要用 `render_block_states`。

## 交付前的检查顺序

1. `analyze {"check":"connected"}` —— 结构完整吗？**建筑和地面连成一体吗**？悬空会在这里现形：建筑变成"另一块"。
2. `analyze {"check":"enclosure"}` —— 房间封好了吗？
3. `analyze {"check":"clearance","at":…}` —— 走得过去吗？
4. `analyze {"check":"section","axis":"x","at":…}` —— 底面和地面的接触关系对吗（落地验收看这条）。
5. `capture_screenshot` —— 看着对吗？
6. 有问题就改，然后重跑这几步——不要凭"应该是对的"就交付。

落地验收的完整判据在 `site-and-terrain.md` 的「建筑落地规范」。
