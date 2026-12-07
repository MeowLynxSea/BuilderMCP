import { Effect, getCurrentWindow } from '@tauri-apps/api/window';
import { desktop } from './desktop.ts';

/** 内置主题。视口实色与 styles.css 的 --vp-* 主题块一一对应。 */
export const THEMES = [
  { id: 'dark', label: '暗色', dark: true },
  { id: 'light', label: '亮色', dark: false },
  { id: 'midnight', label: '午夜黑', dark: true },
  { id: 'sepia', label: '暖纸', dark: false },
];

/** 强调色预设；`theme` 表示跟随主题。 */
export const ACCENTS = [
  { id: 'theme', color: null },
  { id: 'blue', color: '#4c8dff' },
  { id: 'purple', color: '#9a6bff' },
  { id: 'pink', color: '#f26d9e' },
  { id: 'red', color: '#e5534b' },
  { id: 'orange', color: '#f08c2e' },
  { id: 'yellow', color: '#d9a13b' },
  { id: 'green', color: '#3fb27f' },
  { id: 'teal', color: '#2bb3a8' },
];

export const BACKGROUND_MODES = ['none', 'live'];

/** The settings the editor keeps for its look. */
export interface Appearance {
  theme: string;
  accent: string;
  fontSize: number;
  backgroundMode: string;
  liveIntensity: number;
  material: string;
}

export const DEFAULT_APPEARANCE: Readonly<Appearance> = Object.freeze({
  theme: 'dark',
  accent: 'theme',
  fontSize: 14,
  backgroundMode: 'none',
  liveIntensity: 72,
  material: 'none',
});
const STORE_KEY = 'buildermcp.appearance';
const FONT_MIN = 12;
const FONT_MAX = 20;
const EVENT = 'builder-appearance-change';

const root = document.documentElement;
const listeners = new Set<(value: Appearance) => void>();
const clamp = (value: unknown, min: number, max: number, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

function read(): Appearance {
  let saved: Record<string, unknown> = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) as string) ?? {}; }
  catch { /* 无法读取的设置回落到默认值。 */ }
  const theme = THEMES.some(item => item.id === saved.theme) ? saved.theme as string : DEFAULT_APPEARANCE.theme;
  return {
    theme,
    accent: accentHex(saved.accent) ? saved.accent as string : DEFAULT_APPEARANCE.accent,
    fontSize: Math.round(clamp(saved.fontSize, FONT_MIN, FONT_MAX, DEFAULT_APPEARANCE.fontSize)),
    backgroundMode: BACKGROUND_MODES.includes(saved.backgroundMode as string) ? saved.backgroundMode as string : DEFAULT_APPEARANCE.backgroundMode,
    liveIntensity: Math.round(clamp(saved.liveIntensity, 30, 100, DEFAULT_APPEARANCE.liveIntensity)),
    material: saved.material === 'frosted' ? 'frosted' : 'none',
  };
}

/** 预设 id 或 #rgb / #rrggbb 自定义色；其余视为非法。 */
export function accentHex(value: unknown): boolean {
  if (value === 'theme') return true;
  return typeof value === 'string' && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value);
}

export function resolveAccent(accent: string): string | null {
  const preset = ACCENTS.find(item => item.id === accent);
  if (preset) return preset.color; // 「跟随主题」为 null：清掉内联覆盖，用主题自己的 --accent
  return accentHex(accent) ? accent : null;
}

export function isDark(theme = appearance.theme): boolean {
  return THEMES.find(item => item.id === theme)?.dark ?? true;
}

export let appearance = read();
export const getAppearance = () => appearance;

export function subscribe(listener: (value: Appearance) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 合并并应用外观设置；存储失败时抛出，调用方负责提示。 */
export function setAppearance(patch: Partial<Appearance>) {
  const next = { ...appearance };
  if (patch.theme !== undefined && THEMES.some(item => item.id === patch.theme)) next.theme = patch.theme;
  if (patch.accent !== undefined && accentHex(patch.accent)) next.accent = patch.accent as string;
  if (patch.fontSize !== undefined) next.fontSize = Math.round(clamp(patch.fontSize, FONT_MIN, FONT_MAX, appearance.fontSize));
  if (patch.backgroundMode !== undefined && BACKGROUND_MODES.includes(patch.backgroundMode)) next.backgroundMode = patch.backgroundMode;
  if (patch.liveIntensity !== undefined) next.liveIntensity = Math.round(clamp(patch.liveIntensity, 30, 100, appearance.liveIntensity));
  if (patch.material !== undefined) next.material = patch.material === 'frosted' ? 'frosted' : 'none';
  localStorage.setItem(STORE_KEY, JSON.stringify(next));
  appearance = next;
  apply();
}

export function apply() {
  root.dataset.theme = appearance.theme;
  root.style.setProperty('--font-size', `${appearance.fontSize}px`);
  const accent = resolveAccent(appearance.accent);
  if (accent) root.style.setProperty('--accent', accent);
  else root.style.removeProperty('--accent');

  if (appearance.material === 'frosted') root.dataset.material = 'frosted';
  else delete root.dataset.material;

  // 面层要等系统材质真的生效后才变半透明（data-glass）。
  root.style.setProperty('--live-tint', String(appearance.liveIntensity / 100));
  void syncSystemMaterial(wantsSystemMaterial());
  for (const listener of listeners) listener(appearance);
}

/* ============ 系统级材质 ============
 * 磨砂与实时背景都要系统合成器来模糊窗口后面的内容（macOS
 * NSVisualEffectView / Windows Acrylic）。窗口必须以 transparent 创建。
 * 磨砂档：整窗一圈玻璃面；实时档：面层更透，桌面更明显。 */
let detected: string | null | undefined;
let pending: Promise<void> = Promise.resolve();
let latest = 0;

/** 需要系统材质吗：磨砂档或实时背景档，且必须是桌面端（托管模式没有窗口特效）。 */
function wantsSystemMaterial() {
  if (!desktop) return false;
  return appearance.material === 'frosted' || appearance.backgroundMode === 'live';
}

/** 切换系统材质：成功后才挂 data-glass，不支持的平台保持纯色观感。 */
function syncSystemMaterial(active: boolean): Promise<void> {
  const current = ++latest;
  pending = pending.then(async () => {
    if (current !== latest) return;
    if (!active) {
      // 等面层过渡画完再撤掉系统特效，避免闪出未模糊的桌面。
      await new Promise(resolve => setTimeout(resolve, 220));
      if (current !== latest) return;
      delete root.dataset.glass;
      try { await getCurrentWindow().clearEffects(); }
      catch { /* 平台不支持 clearEffects：本来就无特效。 */ }
      return;
    }
    try {
      if (detected === undefined) detected = await detect();
      else if (detected) await applyEffects(detected);
      if (current !== latest) return;
      // 实时档优先决定窗口框的透出度；磨砂档的浮层另按 data-material 生效。
      if (detected) root.dataset.glass = appearance.backgroundMode === 'live' ? 'live' : 'frosted';
      else delete root.dataset.glass;
    } catch (error) {
      console.error('应用系统材质失败:', error);
      if (current === latest) delete root.dataset.glass;
    }
  });
  return pending;
}

/** 探测本机的实时模糊实现：macOS 用窗口后景材质，Windows 11 用 Acrylic，旧版回落到 DWM 模糊。 */
async function detect(): Promise<string | null> {
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform;
  const candidates = platform.startsWith('Mac') ? ['vibrancy'] : platform.startsWith('Win') ? ['acrylic', 'blur'] : [];
  for (const kind of candidates) {
    try {
      await applyEffects(kind);
      return kind;
    } catch { /* 试下一个候选；全部失败则保持纯色。 */ }
  }
  return null;
}

async function applyEffects(kind: string) {
  if (kind === 'vibrancy') {
    // 圆角对齐系统窗口，失焦时由系统自动变暗。
    await getCurrentWindow().setEffects({ effects: [Effect.UnderWindowBackground], radius: 10 });
  } else {
    await getCurrentWindow().setEffects({ effects: [kind === 'acrylic' ? Effect.Acrylic : Effect.Blur] });
  }
}
