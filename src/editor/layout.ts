import { useSyncExternalStore } from 'react';

/** 两侧边栏的宽度（未缩放的基准值）。 */
export interface PanelWidths {
  left: number;
  right: number;
}

/** 侧栏宽度的取值范围。 */
export const PANEL_MIN = 176;
export const PANEL_MAX = 560;

/** 画布最少要留的宽度：窄窗口下侧栏按比例让位给它。 */
export const VIEWPORT_MIN = 260;

export const DEFAULT_PANEL_WIDTHS: Readonly<PanelWidths> = Object.freeze({ left: 240, right: 272 });

const STORE_KEY = 'buildermcp.panelWidths';
const listeners = new Set<() => void>();

const clamp = (value: unknown, fallback: number) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(PANEL_MAX, Math.max(PANEL_MIN, Math.round(value)));
};

function read(): PanelWidths {
  let saved: Record<string, unknown> = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) as string) ?? {}; }
  catch { /* 读不到就回落到默认值。 */ }
  return {
    left: clamp(saved.left, DEFAULT_PANEL_WIDTHS.left),
    right: clamp(saved.right, DEFAULT_PANEL_WIDTHS.right),
  };
}

let widths = read();

export const getPanelWidths = (): PanelWidths => widths;

export function subscribePanelWidths(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 订阅侧栏宽度。 */
export function usePanelWidths(): PanelWidths {
  return useSyncExternalStore(subscribePanelWidths, getPanelWidths);
}

/**
 * 更新侧栏宽度。拖动过程中传 persist=false 只改内存，
 * 抬手时再落盘，避免每个指针事件都写一次 localStorage。
 */
export function setPanelWidths(next: Partial<PanelWidths>, persist = true) {
  const merged = { ...widths, ...next };
  merged.left = clamp(merged.left, widths.left);
  merged.right = clamp(merged.right, widths.right);
  if (merged.left === widths.left && merged.right === widths.right) return;
  widths = merged;
  if (persist) persistPanelWidths();
  for (const listener of listeners) listener();
}

/** 把当前宽度写进本地存储。 */
export function persistPanelWidths() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(widths)); }
  catch { /* 存不下就算了，下次启动回默认值。 */ }
}

/** 恢复默认宽度。 */
export function resetPanelWidths() {
  widths = { ...DEFAULT_PANEL_WIDTHS };
  persistPanelWidths();
  for (const listener of listeners) listener();
}

/**
 * 窄窗口下的整体缩放：复刻原先的断点宽度（1150 / 780），
 * 但按用户设定的比例缩放，而不是写死像素。
 */
export function breakpointScale(available: number): number {
  if (available <= 780) return 0.7;
  if (available <= 1150) return 0.93;
  return 1;
}

/**
 * 把基准宽度换算成实际渲染宽度：窗口不够宽时整体缩小，
 * 保证画布至少留出 VIEWPORT_MIN。
 */
export function fitPanelWidths(desired: PanelWidths, available: number): { left: number; right: number; scale: number } {
  const total = desired.left + desired.right;
  if (!available || total <= 0) return { ...desired, scale: 1 };
  const room = Math.max(0, available - VIEWPORT_MIN);
  const scale = Math.min(breakpointScale(available), room / total);
  return {
    left: Math.round(desired.left * scale),
    right: Math.round(desired.right * scale),
    scale,
  };
}
