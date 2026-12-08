import { useRef } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  DEFAULT_PANEL_WIDTHS,
  fitPanelWidths,
  getPanelWidths,
  PANEL_MAX,
  PANEL_MIN,
  persistPanelWidths,
  setPanelWidths,
  usePanelWidths,
} from '../editor/layout.ts';

/** 键盘微调的步长（屏幕像素）。 */
const STEP = 16;
/** 两次点击间隔超过这个时间就算两次独立操作。 */
const DOUBLE_CLICK_MS = 500;
/** 两次点击的落点相差超过这个距离就算两次独立操作。 */
const DOUBLE_CLICK_SLOP = 4;

interface PanelResizerProps {
  /** left：左侧栏（拖右边缘变宽）；right：右侧栏（拖左边缘变宽）。 */
  side: 'left' | 'right';
  /** 当前实际渲染宽度，用于读屏播报。 */
  width: number;
}

/** 侧栏与画布之间的拖拽分隔条。 */
export function PanelResizer({ side, width }: PanelResizerProps) {
  const widths = usePanelWidths();
  const label = side === 'left' ? '调整左侧栏宽度' : '调整右侧栏宽度';
  /** 上一次「没有拖动」的点击：用来自己判断双击，不依赖浏览器合成的 dblclick。 */
  const lastClick = useRef<{ x: number; y: number; time: number } | null>(null);

  /** 当前缩放系数：窄窗口下侧栏会整体缩小，拖拽要按比例还原成基准宽度。 */
  function currentScale(): number {
    const host = document.querySelector<HTMLElement>('.workspace');
    const available = host?.getBoundingClientRect().width ?? window.innerWidth;
    return fitPanelWidths(getPanelWidths(), available).scale || 1;
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    // 不能 preventDefault：否则兼容性鼠标事件被吞掉，焦点会失效。
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = getPanelWidths()[side];
    const scale = currentScale();
    const body = document.body;
    const previousCursor = body.style.cursor;
    const previousSelect = body.style.userSelect;
    body.style.cursor = 'col-resize';
    body.style.userSelect = 'none';

    // 上一次点击就在附近且够快：这一下是双击的第二下，直接复位。
    const previous = lastClick.current;
    if (previous && performance.now() - previous.time < DOUBLE_CLICK_MS
      && Math.abs(previous.x - startX) <= DOUBLE_CLICK_SLOP
      && Math.abs(previous.y - startY) <= DOUBLE_CLICK_SLOP) {
      lastClick.current = null;
      setPanelWidths({ [side]: DEFAULT_PANEL_WIDTHS[side] });
      return;
    }

    let moved = false;
    const onMove = (move: PointerEvent) => {
      const delta = side === 'left' ? move.clientX - startX : startX - move.clientX;
      if (Math.abs(move.clientX - startX) > DOUBLE_CLICK_SLOP) moved = true;
      setPanelWidths({ [side]: startWidth + delta / scale } as Partial<typeof widths>, false);
    };
    const onUp = (up: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      body.style.cursor = previousCursor;
      body.style.userSelect = previousSelect;
      persistPanelWidths();
      // 没拖动过才算一次「点击」，拖动结束不参与双击判断。
      lastClick.current = moved ? null : { x: startX, y: startY, time: performance.now() };
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  /** 浏览器自己合成的双击事件：和上面的自判定互为兜底，两者都是幂等的。 */
  function onDoubleClick() {
    lastClick.current = null;
    setPanelWidths({ [side]: DEFAULT_PANEL_WIDTHS[side] });
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {    const grow = side === 'left' ? 'ArrowRight' : 'ArrowLeft';
    const shrink = side === 'left' ? 'ArrowLeft' : 'ArrowRight';
    if (event.key !== grow && event.key !== shrink) return;
    event.preventDefault();
    const scale = currentScale();
    const delta = (event.key === grow ? STEP : -STEP) / scale;
    setPanelWidths({ [side]: getPanelWidths()[side] + delta });
  }

  return (
    <div
      className={`panel-resizer panel-resizer-${side}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={PANEL_MIN}
      aria-valuemax={PANEL_MAX}
      tabIndex={0}
      title="拖动调整宽度，双击复位"
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    />
  );
}
