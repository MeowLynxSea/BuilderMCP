/**
 * 界面引导：每一步指向界面上的一块区域，配一段说明。
 *
 * 引导在首次启动时自动出现，也可以在「偏好设置 → 引导」里重看。
 * 步骤里的 target 是 CSS 选择器；留空表示这一步不聚光，卡片居中展示。
 */

/** 卡片相对高亮区域的位置。 */
export type TourPlacement = 'center' | 'right' | 'left' | 'top' | 'bottom';

/** 引导里的一步。 */
export interface TourStep {
  id: string;
  title: string;
  body: string;
  /** 高亮目标的 CSS 选择器；留空表示不聚光。 */
  target?: string;
  placement: TourPlacement;
  /** 要点列表。 */
  items?: string[];
  /** 快捷键标签，渲染成键帽。 */
  keys?: string[];
}

export const TOUR_STEPS: TourStep[] = [
  {
    id: 'welcome',
    title: '欢迎使用方块工坊',
    body: '这是一个面向 Minecraft 的三维建筑编辑器。它在你本机跑着一个 MCP 服务，AI 助手能直接读到这个场景，和你一起搭建。',
    items: ['左边挑方块，中间搭，右边调属性', '全程可撤销，随时能导出成 .nbt 或 .litematic'],
    placement: 'center',
  },
  {
    id: 'menus',
    title: '菜单与项目标签',
    body: '文件、编辑、视图、工具四个菜单放的是全局命令；标签页可以同时开着多个项目，右上角的「导出」直接出成品。',
    target: '.main-menus',
    placement: 'bottom',
    items: ['Ctrl+N 新建 · Ctrl+O 打开 · Ctrl+S 保存', '导出：Java 版结构 / 投影文件 / 透明 PNG'],
  },
  {
    id: 'library',
    title: '方块库',
    body: '搜索或者按分类、模组筛选方块，点一下就把它设成画笔，之后用放置工具直接往场景里刷。星标能把常用方块收进收藏。',
    target: '.library',
    placement: 'right',
    items: ['按 / 快速聚焦搜索框', '勾选「高亮」可以在场景里定位同名方块'],
  },
  {
    id: 'tools',
    title: '工具栏',
    body: '选择、放置、替换、擦除、框选、批量放置、吸取七个工具都在这一排，字母键可以直接切。撤销重做、复制粘贴也在旁边。',
    target: '#tools',
    placement: 'bottom',
    keys: ['V', 'P', 'R', 'E', 'B', 'G', 'I'],
  },
  {
    id: 'viewport',
    title: '三维视图',
    body: '左键按当前工具编辑场景。中键拖动（或双指滑动）旋转视角，滚轮缩放，WASD / 方向键平移，F 键把镜头拉回建筑。右上角的罗盘能切正交投影和轴向视图。',
    target: '#viewport',
    placement: 'right',
    items: ['左键：放置 / 擦除 / 选择', 'Esc：取消当前选择与框选'],
  },
  {
    id: 'inspector',
    title: '检查器',
    body: '选中方块后，这里能改位置、朝向和方块状态，也能编辑方块实体（旗帜图案、箱子物品之类）。再往下是场景统计和项目设置。',
    target: '.inspector',
    placement: 'left',
  },
  {
    id: 'statusbar',
    title: '状态栏',
    body: '左边是当前操作提示，中间是光标坐标、工作层 Y 坐标、版本和帧率。工作层决定你能在哪个高度上放方块。',
    target: '.statusbar',
    placement: 'top',
  },
  {
    id: 'mcp',
    title: '和 AI 助手一起搭',
    body: '状态栏右端是 MCP 服务：亮起就说明可以连接，可以让助手读取场景、放置方块、导出结构。权限级别在「偏好设置 → MCP」里调整。',
    target: '#mcp-statusbar',
    placement: 'top',
  },
  {
    id: 'tools-menu',
    title: '资源包与快捷键',
    body: '工具菜单里可以导入资源包，给方块库补上模组方块；也能随时调出完整的快捷键表。画布右下角的问号按钮同样能打开它。',
    target: '#tools-menu-button',
    placement: 'bottom',
    keys: ['F1'],
  },
  {
    id: 'finish',
    title: '开始搭建吧',
    body: '就这些。随时可以在「偏好设置 → 引导」里重看这一遍，也可以打开启动时自动显示。',
    items: ['先在方块库里选一个方块，按 P 切到放置工具，然后在画布上点一下', '想反悔就按 Ctrl+Z'],
    placement: 'center',
  },
];
