import { useSyncExternalStore } from 'react';
import { DEFAULT_LOCALE } from '../packs/locales.ts';
import { DEFAULT_BLOCK_LIMIT } from '../core/scene.ts';
import type { BlockEntity, BlockState, Box, BuildScene, Position } from '../core/scene.ts';
import type { BlockEntry } from '../core/blocks.ts';
import type { ArchitecturalAsset, AssetSource, AssetTier, AssetTransform } from '../bim/types.ts';
import type { BlockCatalog, ResourcePack } from '../packs/resource-pack.ts';
import type { ModelPreview } from '../rendering/model-preview.ts';

/** A view store: a snapshot the editor publishes and the components subscribe to. */
export interface ViewStore<T> {
  get(): T;
  set(next: T): void;
  patch(update: Partial<T>): void;
  useValue(): T;
}

/**
 * A snapshot the editor publishes. The value is stored as it is; `patch` merges
 * a partial update into it.
 */
export function viewState<T>(snapshot: T): ViewStore<T>;
export function viewState<T>(snapshot: Partial<T>): ViewStore<T>;
export function viewState<T>(snapshot: T) {
  const listeners = new Set<() => void>();
  const get = () => snapshot;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const set = (next: T) => {
    if (Object.is(snapshot, next)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return { get, set, patch: (update: Partial<T>) => set(Object.assign({}, snapshot, update) as T), useValue: () => useSyncExternalStore(subscribe, get) };
}

export const BLOCK_COUNT_WARNING = 1_000_000;

/** The tools the viewport can be in. */
export type ToolId = 'select' | 'place' | 'replace' | 'erase' | 'box' | 'fill' | 'pick' | 'paste';

export const TOOL_SHORTCUTS: Record<string, ToolId> = { v: 'select', p: 'place', r: 'replace', e: 'erase', b: 'box', g: 'fill', i: 'pick' };
export const BRUSH_TOOLS = new Set<ToolId>(['place', 'replace', 'fill']);

/** Anything the header or the panels can trigger. */
export type EditorAction = (...args: any[]) => void;

/** A project tab in the title bar. */
export interface ProjectTab {
  id: number;
  active: boolean;
  dirty: boolean;
  title: string;
  tooltip: string;
  select: () => void;
  close: () => void;
}

/** The actions the header and the panels can trigger. */
export type ActionsView = Record<string, EditorAction | undefined>;

/** The custom window controls of the title bar. */
export interface WindowView {
  customControls: boolean;
  maximized: boolean;
  fullscreen: boolean;
}

/** The filters the block palette is narrowed by. */
export interface PaletteFiltersView {
  query: string;
  category: string;
  modId: string;
  modIds: string[];
  highlight: boolean;
  favoritesOnly: boolean;
  onQuery: (next: string) => void;
  onHighlight: (next: boolean) => void;
  onCategory: (next: string) => void;
  onModId: (next: string) => void;
  onFavorites: () => void;
}

/** The block palette. */
export interface PaletteView {
  blocks: BlockEntry[];
  count: number;
  catalog: BlockCatalog;
  preview: ModelPreview;
  brush: BlockState | null;
  entity: unknown;
  expanded: string | undefined;
  favorites: Set<string>;
  scroll: number;
  empty: string | null;
  onChoose: (block: BlockEntry, tile: HTMLElement, focusField?: boolean) => void;
  onFavorite: (block: BlockEntry, button: HTMLElement) => void;
  onMore: () => void;
}

/** One property of the block in the brush. */
export interface BrushField {
  key: string;
  current: string;
  options: string[];
}

/** The properties of the block in the brush. */
export interface BrushView {
  fields: BrushField[];
  onChange: (key: string, value: string) => void;
}

/** One language the editor can be shown in. */
export interface LanguageOption {
  value: string;
  text: string;
}

/** The language picker. */
export interface LanguageView {
  locale: string;
  options: LanguageOption[];
  busy: boolean;
}

/** A resource pack the editor knows about. */
export interface PackInfo {
  id: string;
  name: string;
  kind: string;
  path?: string;
  error?: string;
  data?: ResourcePack | null;
}

/** The resource pack manager. */
export interface PacksView {
  packs: PackInfo[];
  busy: boolean;
  open: boolean;
  error: string;
  onOrder: (order: string[], id?: string) => void;
  onReload: (id: string) => void;
  onRemove: (pack: PackInfo) => void;
}

/** How far along a resource pack import is. */
export interface PackProgressView {
  title?: string;
  name?: string;
  stage?: string;
  total?: number;
  completed?: number;
  processed?: number;
  files?: number;
}

/** The scene summary the status bar shows. */
export interface SceneView {
  count: number;
  blockLimit: number;
  bounds: Box | null;
  version: string;
  edition: string;
  canUndo: boolean;
  canRedo: boolean;
  hasClipboard: boolean;
  selectionCount: number;
  selectionBounds: Box | null;
}

/** One property of the selected blocks. */
export interface SelectionProperty {
  key: string;
  value: string | undefined;
  options: string[] | undefined;
}

/** The selection inspector. */
export interface SelectionView {
  count: number;
  state?: BlockState;
  entity?: BlockEntity;
  properties: SelectionProperty[];
  catalog: BlockCatalog;
  preview: ModelPreview;
}

/** The block entity of the selected block. */
export interface EntityView {
  kind: 'banner' | 'chest' | 'jigsaw' | null;
  fields: Record<string, unknown>;
  catalog: BlockCatalog;
  revision: number;
}

/** The block entity options the editor offers. */
export interface EntityOptionsView {
  patterns: string[];
  lootTables: string[];
}

/** The viewport toolbar. */
export interface ViewportView {
  tool: ToolId;
  hasBrush: boolean;
  projection: string;
  grid: boolean;
  hasSitePlan: boolean;
  sitePlan: boolean;
  section: boolean;
  ready: boolean;
  error: string;
}

/** The section plane that cuts the scene in half. */
export interface SectionView {
  enabled: boolean;
  /** The normal's azimuth in degrees, measured around the Y axis from +Z. */
  azimuth: number;
  /** The normal's elevation in degrees: 90 points up, -90 points down. */
  elevation: number;
  /** The distance from the origin along the normal, in blocks. */
  offset: number;
  /** The point the plane pivots around; it always lies on the plane. */
  anchor: [number, number, number];
  /** Whether the half on the normal's side is hidden. */
  hidePositive: boolean;
  /** How opaque the drawn grid is, from 0 to 1. */
  gridOpacity: number;
}

/** The replay controls. */
export interface ReplayView {
  recording: boolean;
  locked: boolean;
  canRecord: boolean;
  canReplay: boolean;
  replayLabel: string;
}

/** The status line. */
export interface StatusView {
  message: string;
  busy: boolean;
}

/** The replay export in progress. */
export interface ReplayProgressView {
  message: string;
  recording: boolean;
}

/** The dialog that asks for the version of a new project. */
export interface ProjectDialogView {
  name: string;
  version: string | null;
  dataVersion: number;
  seed: string;
  revision: number;
}

/** The dialog that asks whether to save before replacing a project. */
export interface UnsavedView {
  message: string;
}

/** The progress of a file operation. */
export interface FileProgressView {
  title: string;
  name?: string;
  stage?: string;
}

/** The preferences dialog. */
export interface PreferencesView {
  open: boolean;
  category: string;
  revision: number;
}

/** The onboarding tour. */
export interface OnboardingView {
  open: boolean;
  step: number;
  auto: boolean;
}

/** The editor settings. */
export interface EditorSettingsView {
  blockLimit: number;
  minecraftVersion: string;
}

/** How much of the editor an MCP client may touch. */
export type McpAccess = 'disabled' | 'read_only' | 'read_write';

/** The state of the MCP server. */
export type McpState = 'connecting' | 'online' | 'offline' | 'unreachable';

/** The MCP settings. */
export interface McpView {
  access: McpAccess;
  accessNote: string;
  allowPackImport: boolean;
  busy: boolean;
  description: string;
  feedback: { message: string; error?: boolean } | null;
  limits: unknown;
  online: boolean;
  port: number | null | undefined;
  revision: number;
  state: McpState;
  statusLabel: string;
  url: string;
}

export const tabsView = viewState<ProjectTab[]>([]);
export const actionsView = viewState<ActionsView>({});
export const windowView = viewState<WindowView>({ customControls: false, maximized: false, fullscreen: false });
export const paletteFiltersView = viewState<PaletteFiltersView>({ query: '', category: 'all', modId: '', modIds: [], highlight: false, favoritesOnly: false });
export const paletteView = viewState<PaletteView>({ blocks: [], count: 0 });
export const brushView = viewState<BrushView>({ fields: [] });
export const languageView = viewState<LanguageView>({ locale: DEFAULT_LOCALE, options: [], busy: false });
export const packsView = viewState<PacksView>({ packs: [], busy: false, open: false, error: '' });
export const packProgressView = viewState<PackProgressView | null>(null);
export const sceneView = viewState<SceneView>({
  count: 0, blockLimit: DEFAULT_BLOCK_LIMIT, bounds: null, version: '—', edition: 'Minecraft Java',
  canUndo: false, canRedo: false, hasClipboard: false, selectionCount: 0, selectionBounds: null,
});
export const selectionView = viewState<SelectionView>({ count: 0, properties: [] });
export const entityView = viewState<EntityView>({ revision: 0 });
export const entityOptionsView = viewState<EntityOptionsView>({ patterns: [], lootTables: [] });
export const viewportView = viewState<ViewportView>({ tool: 'select', hasBrush: false, projection: 'perspective', grid: true, hasSitePlan: false, sitePlan: false, section: false, ready: false, error: '' });
export const sectionView = viewState<SectionView>({ enabled: false, azimuth: 0, elevation: 90, offset: 0, anchor: [0, 0, 0], hidePositive: true, gridOpacity: 1 });
export const replayView = viewState<ReplayView>({ recording: false, locked: false, canRecord: false, canReplay: false, replayLabel: '回放操作' });
export const statusView = viewState<StatusView>({ message: '就绪', busy: false });
export const cursorView = viewState<Position | null>(null);
export const fpsView = viewState<string>('— FPS');
export const replayProgressView = viewState<ReplayProgressView | null>(null);
export const projectDialogView = viewState<ProjectDialogView | null>(null);
export const versionDialogView = viewState<{
  scene: BuildScene;
  revision: number;
  dirty: boolean;
  run: <T>(action: (scene: BuildScene) => T) => Promise<Awaited<T>>;
  save: () => Promise<unknown>;
} | null>(null);
export const unsavedView = viewState<UnsavedView | null>(null);
export const fileProgressView = viewState<FileProgressView | null>(null);
export const fileDropView = viewState<boolean>(false);
export const preferencesView = viewState<PreferencesView>({ open: false, category: 'appearance', revision: 0 });
export const onboardingView = viewState<OnboardingView>({ open: false, step: 0, auto: true });
export const editorSettingsView = viewState<EditorSettingsView>({ blockLimit: DEFAULT_BLOCK_LIMIT, minecraftVersion: '' });
/** One entry in the architectural asset library (built-in, global library or active project). */
export interface AssetListEntry {
  asset: ArchitecturalAsset;
  source: AssetSource;
}

/** The architectural assets available to the editor. */
export interface AssetsView {
  items: AssetListEntry[];
  workLayer: number;
  brushName: string | null;
  revision: number;
}

/** One node in the active scene's hierarchical BIM model tree. */
export interface ModelPartNode {
  id: string;
  op: string;
  tier: AssetTier;
  assetId?: string;
  parent?: string;
  blocks: number;
  intact: number;
  covered: number;
  box: Box | null;
  transform?: AssetTransform;
  params?: Record<string, unknown>;
  materialMap?: Record<string, string>;
  children: ModelPartNode[];
}

/** The active scene's hierarchical BIM model tree. */
export interface ModelTreeView {
  roots: ModelPartNode[];
  totalParts: number;
  levels: number;
  axes: number;
  revision: number;
}

export const mcpView = viewState<McpView>({
  access: 'read_write', accessNote: '', allowPackImport: false, busy: false, description: '',
  feedback: null, limits: null, online: false, port: null, revision: 0, state: 'connecting',
  statusLabel: 'MCP', url: '',
});
export const assetsView = viewState<AssetsView>({ items: [], workLayer: 0, brushName: null, revision: 0 });
export const modelTreeView = viewState<ModelTreeView>({ roots: [], totalParts: 0, levels: 0, axes: 0, revision: 0 });
