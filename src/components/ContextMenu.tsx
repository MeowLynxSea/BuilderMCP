import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AnimationEvent, KeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.tsx';

/** 菜单里的一行可点动作。 */
export interface ContextMenuAction {
  key: string;
  label: ReactNode;
  /** 16px 槽位的前置图标。 */
  icon?: ReactNode;
  /** 右侧快捷键提示。 */
  shortcut?: ReactNode;
  /** 右侧补充说明（文件格式、方块 ID 之类）。 */
  detail?: ReactNode;
  /** 勾选态：工具当前状态、开关是否打开。 */
  checked?: boolean;
  /** 危险操作（删除类），用红色。 */
  danger?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
}

/** 菜单条目：动作、分隔线或分组标题。 */
export type ContextMenuEntry =
  | { key: string; separator: true }
  | { key: string; header: true; label: ReactNode }
  | ContextMenuAction;

/** 菜单离屏幕边缘的最小留白（px）。 */
const MENU_MARGIN = 8;
/** 退出动画的兜底时长（ms）：动画事件没来也得把菜单收掉。 */
const EXIT_FALLBACK = 200;
/** 右键拖动的位移阈值（px）：超过就当成拖拽（相机平移），不弹菜单。 */
const DRAG_TOLERANCE = 5;

interface ContextMenuProps {
  /** 弹出位置（视口坐标，CSS 像素）。 */
  x: number;
  y: number;
  items: ContextMenuEntry[];
  /** 菜单真正卸载时回调（退出动画播完之后）。 */
  onClose: () => void;
}

/**
 * 浮层菜单本体——视觉走 design-system.css 的 .ctx-menu 规格：
 *  - 贴着鼠标弹出，靠近右/下边缘时翻到另一侧；
 *  - 菜单是系统：↑/↓/Home/End 在可用项间移动，Enter/Space 触发，Esc 关闭；
 *  - 外部按下、滚轮、窗口缩放都关闭；
 *  - 「退出也要运动」：关闭时保挂载播 data-state="closing"，动画结束才卸载。
 *
 * 渲染进 document.body：菜单是 fixed 定位，放在被 transform 的祖先里会
 * 跟着一起偏移（方块库的滚动容器就有 transform）。
 */
export function ContextMenu({ x, y, items, onClose }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const [pos, setPos] = useState({ left: x, top: y });
  const closingRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);

  // 贴边翻面：自身尺寸用 offsetWidth/offsetHeight 量，入场动画的
  // transform 不污染读数（getBoundingClientRect 会被缩放带偏）。
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    let left = x;
    let top = y;
    if (left + width > window.innerWidth - MENU_MARGIN) left = Math.max(MENU_MARGIN, x - width);
    if (top + height > window.innerHeight - MENU_MARGIN) top = Math.max(MENU_MARGIN, y - height);
    setPos(current => (current.left === left && current.top === top ? current : { left, top }));
  }, [x, y, items]);

  const close = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    // 动画事件没来时的兜底：菜单不能留在屏幕上不走。
    timerRef.current = window.setTimeout(() => onClose(), EXIT_FALLBACK);
  }, [onClose]);

  const onAnimationEnd = (event: AnimationEvent<HTMLDivElement>) => {
    if (!closingRef.current) return;
    if (!event.animationName.endsWith('context-menu-out')) return;
    window.clearTimeout(timerRef.current);
    onClose();
  };

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  // 外部按下、滚轮、缩放都收起菜单。
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) close();
    };
    const onScroll = () => close();
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [close]);

  // 打开就把焦点交给第一项，键盘导航随即可用。
  useEffect(() => {
    const first = ref.current?.querySelector<HTMLButtonElement>('.ctx-item:not(:disabled)');
    first?.focus({ preventScroll: true });
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>('.ctx-item:not(:disabled)') ?? [])];
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (!buttons.length) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    switch (event.key) {
      case 'ArrowDown': next = index < 0 ? 0 : (index + 1) % buttons.length; break;
      case 'ArrowUp': next = index < 0 ? buttons.length - 1 : (index - 1 + buttons.length) % buttons.length; break;
      case 'Home': next = 0; break;
      case 'End': next = buttons.length - 1; break;
      default: return;
    }
    event.preventDefault();
    buttons[next]?.focus({ preventScroll: true });
  };

  return createPortal(
    <div ref={ref} className="ctx-menu menu" role="menu" data-state={closing ? 'closing' : undefined}
      style={{ left: pos.left, top: pos.top }} onKeyDown={onKeyDown} onAnimationEnd={onAnimationEnd}>
      {items.map(item => {
        if ('separator' in item) return <div key={item.key} className="ctx-sep" role="separator" />;
        if ('header' in item) return <div key={item.key} className="ctx-header">{item.label}</div>;
        return (
          <button key={item.key} type="button" role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={item.checked} disabled={item.disabled}
            className={`ctx-item${item.danger ? ' danger' : ''}`}
            onClick={() => {
              if (item.disabled) return;
              item.onSelect?.();
              close();
            }}>
            {item.icon !== undefined && <span className="ctx-icon" aria-hidden="true">{item.icon}</span>}
            <span className="ctx-label">{item.label}</span>
            {item.shortcut != null && <span className="ctx-shortcut">{item.shortcut}</span>}
            {item.detail != null && <span className="ctx-detail">{item.detail}</span>}
            {item.checked !== undefined && <span className="ctx-check" aria-hidden="true"><Icon name="check" /></span>}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

/** 右键菜单的控制器：组件用 useContextMenu() 拿到 open 与 menu。 */
export interface ContextMenuController {
  /** 在鼠标位置弹出菜单。 */
  open(event: ReactMouseEvent, items: ContextMenuEntry[]): void;
  /**
   * 等右键松开再弹：右键同时是拖拽手势时（相机平移）不该弹菜单，
   * 指针位移超过阈值就当作拖拽取消。
   */
  openOnRelease(event: ReactMouseEvent, items: ContextMenuEntry[]): void;
  /** 立刻收起菜单。 */
  close(): void;
  /** 挂到组件渲染树里的菜单节点。 */
  menu: ReactNode;
}

interface MenuState {
  id: number;
  x: number;
  y: number;
  items: ContextMenuEntry[];
}

/**
 * 右键菜单的挂载点。菜单节点渲染进 document.body，组件本身不受
 * 父级布局影响；连续右键会换 key 重挂，菜单重新入场而不是留在旧位置。
 */
export function useContextMenu(): ContextMenuController {
  const [state, setState] = useState<MenuState | null>(null);
  const counter = useRef(0);
  const pending = useRef<{ x: number; y: number; items: ContextMenuEntry[] } | null>(null);

  const show = useCallback((x: number, y: number, items: ContextMenuEntry[]) => {
    counter.current += 1;
    setState({ id: counter.current, x, y, items });
  }, []);

  const open = useCallback((event: ReactMouseEvent, items: ContextMenuEntry[]) => {
    event.preventDefault();
    event.stopPropagation();
    show(event.clientX, event.clientY, items);
  }, [show]);

  const openOnRelease = useCallback((event: ReactMouseEvent, items: ContextMenuEntry[]) => {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    pending.current = { x: startX, y: startY, items };
    const onMove = (move: PointerEvent) => {
      if (Math.hypot(move.clientX - startX, move.clientY - startY) > DRAG_TOLERANCE) pending.current = null;
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      const target = pending.current;
      pending.current = null;
      if (target) show(target.x, target.y, target.items);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, [show]);

  const close = useCallback(() => setState(null), []);

  const menu = state
    ? createPortal(<ContextMenu key={state.id} x={state.x} y={state.y} items={state.items} onClose={close} />, document.body)
    : null;

  return { open, openOnRelease, close, menu };
}
