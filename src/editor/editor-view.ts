import { useSyncExternalStore } from 'react';
import { DEFAULT_LOCALE } from '../packs/locales.ts';
import { DEFAULT_BLOCK_LIMIT } from '../core/scene.ts';

export function viewState(snapshot) {
  const listeners = new Set();
  const get = () => snapshot;
  const subscribe = listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const set = next => {
    if (Object.is(snapshot, next)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return { get, set, patch: update => set({ ...snapshot, ...update }), useValue: () => useSyncExternalStore(subscribe, get) };
}

export const BLOCK_COUNT_WARNING = 1_000_000;
export const TOOL_SHORTCUTS = { v: 'select', p: 'place', r: 'replace', e: 'erase', b: 'box', g: 'fill', i: 'pick' };
export const BRUSH_TOOLS = new Set(['place', 'replace', 'fill']);

export const tabsView = viewState([]);
export const actionsView = viewState({});
export const windowView = viewState({ customControls: false, maximized: false, fullscreen: false });
export const paletteFiltersView = viewState({ query: '', category: 'all', modId: '', modIds: [], highlight: false, favoritesOnly: false });
export const paletteView = viewState({ blocks: [], count: 0 });
export const brushView = viewState({ fields: [] });
export const languageView = viewState({ locale: DEFAULT_LOCALE, options: [], busy: false });
export const packsView = viewState({ packs: [], busy: false, open: false, error: '' });
export const packProgressView = viewState(null);
export const sceneView = viewState({
  count: 0, blockLimit: DEFAULT_BLOCK_LIMIT, bounds: null, version: '—', edition: 'Minecraft Java',
  canUndo: false, canRedo: false, hasClipboard: false, selectionCount: 0, selectionBounds: null,
});
export const selectionView = viewState({ selected: [], properties: [] });
export const entityView = viewState({ revision: 0 });
export const entityOptionsView = viewState({ patterns: [], lootTables: [] });
export const viewportView = viewState({ tool: 'select', hasBrush: false, projection: 'perspective', grid: true, ready: false, error: '' });
export const replayView = viewState({ recording: false, locked: false, canRecord: false, canReplay: false, replayLabel: '回放操作' });
export const statusView = viewState({ message: '就绪', busy: false });
export const cursorView = viewState(null);
export const fpsView = viewState('— FPS');
export const replayProgressView = viewState(null);
export const projectDialogView = viewState(null);
export const unsavedView = viewState(null);
export const fileProgressView = viewState(null);
export const fileDropView = viewState(false);
export const preferencesView = viewState({ open: false, category: 'appearance', revision: 0 });
export const editorSettingsView = viewState({ blockLimit: DEFAULT_BLOCK_LIMIT, minecraftVersion: '' });
export const mcpView = viewState({
  access: 'read_write', accessNote: '', allowPackImport: false, busy: false, description: '',
  feedback: null, limits: null, online: false, port: null, revision: 0, state: 'connecting',
  statusLabel: 'MCP', url: '',
});
