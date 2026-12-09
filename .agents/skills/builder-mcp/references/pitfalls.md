# 常见报错与对策

| 现象 / 报错 | 原因 | 对策 |
|---|---|---|
| 工具调不通 / 连接失败 | 桌面应用没起，或还没加载完 | 让用户启动应用，从「MCP」面板取地址；端口默认 `38741`，可用 `BUILDER_MCP_PORT` 改 |
| `Unknown tool xxx` | 客户端没拿到工具清单 | 重连一次；工具名前缀取决于客户端里给服务器起的名字 |
| `This tool requires read/write MCP access.` | 编辑器处于只读模式 | `get_scene` 看 `access`；请用户切到读写模式，只读时就只做检查与出图 |
| `MCP access is disabled in the editor's settings.` | MCP 被整体关闭 | 请用户在设置里打开 MCP 访问 |
| `search_palette` 搜不到模组方块 | 资源包没装或没加载 | 先确认 `mod_id` 写的是完整命名空间；再让用户导入资源包（桌面「资源包」或 `import_resource_pack`） |
| 视图里是紫黑棋盘格 | 缺模型或纹理 | 导入对应资源包；`render_block_states` 可单独确认 |
| 墙面地面花成一片 | 混合材料是**逐格**抽样 | 表面只给一种材料；`floor` 用 `pattern: "planks"` 把混合按整条木板分组 |
| `build` 报 `a later step builds over the door` | 后一步盖住了门 | 先铺楼板、墙从楼板**上一行**起砌，或用 `sill` 抬高门；也可缩小那一步的范围 |
| `build` 报 `space plan conflict` | 违反总图约束 | 看报错里的 region 和坐标；缩小范围、给 `reserve` 区域加 `allow_parts`、或改总图 |
| 建筑悬在半空 | 基线高于地面，或底下没做基础 | `dry_run` 看 `unsupported`/`maxGap`；基线取轮廓内地面最高行 + 1，低洼处用 `fill` 做基础 |
| 建筑埋进地里 | 基线低于地面表面 | `dry_run` 的 `replaced` 会出现地表之上的坐标；抬高基线到地面最高行 + 1 |
| 用 `grade_site` 之后地形接缝明显 | 在已有地形上做了局部挖填 | 局部挖填的边界和原地形不连续；撤掉这次 build，改用建筑自己的基础填平轮廓内低洼 |
| 盖到了既有建筑 | 轮廓里本来就有东西 | 建前用 `analyze` 的 `find`/`stats` 或 `list_blocks` 查轮廓；给要保留的部分加 `site_plan` 的 `preserve` |
| `analyze connected` 报建筑和地面是两块 | 建筑没有真正接地 | 看 `dry_run` 的 `unsupported`；补基础或调基线 |
| `build` 报超出步数/写入预算 | 一次展开太大 | 展开步数不够时加 `"max_steps": 5000` 申请更多（上限由用户设置决定）；写入预算只能拆成多次 `build` |
| `build` 报 `Unknown build step` | op 名拼错或不存在 | 用 `list_build_steps {"op":"…"}` 查全名，29 个步骤见 `step-library.md` |
| 变量/模板参数不生效 | 变量要写在表达式里 | 写成 `"= i"` 或 `"{{i}}"`；`@` 开头只给 `@level:`/`@grid:`/`@part.` 用 |
| `surface` 的高度表达式冲到天上（比如坡道到了 Y=33） | 把 `x`、`z` 当成到 `at` 的距离 | `x`、`z` 是采样位置，顶层用世界坐标，构件或装配体内用当前局部坐标。让坡道从 `at` 起坡可用 `"= 6 * u"`。详见 `step-library.md` 的「高度表达式的坐标系」 |
| 建筑悬空 | 没做接地检查 | `build` 加 `dry_run` 看 `terrain.unsupported`/`maxGap`；用 `support_points` 指定真实接地点；或 `grade_site` 整平 |
| `array_selection` / `mirror_selection` 整批被拒 | 与既有方块重叠 | 改 `from`/`to` 或先 `remove_box` 清出位置——**不会部分放置** |
| `scatter_on_surface` 跳过了很多件 | 接地比例不足 | 调小 `min_support`，或先整平地形；看返回里的 `skippedUnsupported` |
| `analyze` 报视图超出格数 | 范围太大 | 用 `from`/`to` 缩小范围 |
| `analyze` 的 `at` 报错 | `at` 的含义随 check 变 | `plan`/`clearance` 要 Y 行；`section` 要切面坐标 + `axis`；`enclosure` 要空气格 `[x,y,z]` |
| `get_replay_export` 一直 `rendering` | 视频还在导出 | 继续轮询到 `completed`/`failed`；视频长度按编辑步数算，每步 200 毫秒 |
| `save_project` 报覆盖冲突 | 目标文件已存在 | 显式传 `overwrite: true`（**先确认用户确实要覆盖**） |
| 导出的 `.nbt` 位置对不上 | `.nbt` 会把负坐标轴平移到 0 起 | 需要保留原坐标就用 `.litematic` 或 `.mcstructure` |
| 撤销撤掉了不止一次的操作 | 撤销是"最近一次编辑"粒度 | 连续多次编辑要撤多次；大段回退用 `build` 的 `only` 或 `edit_model` 拆部件 |
| 桌面里手改的东西不见了 | 那些改动没走过 MCP | 不会丢——MCP 与桌面共用同一场景；用 `get_scene` 的 `dirty` 和 `list_blocks` 核对 |

## 排查顺序

1. `get_scene {}` —— 场景对不对？`access` 是不是只读？`dirty` 是什么状态？
2. 看错误信息里的**具体名字**：是哪个步骤、哪个区域、哪一格。
3. 读对应的参考文件（`references/` 下按任务找）。
4. 用 `dry_run` 或小范围调用复现，不要直接大改。
5. 改动后重跑 `analyze` 与截图，再交付。
