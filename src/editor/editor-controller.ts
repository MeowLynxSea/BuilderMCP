import { flushSync } from 'react-dom';
import {
  brushView, paletteView, tabsView, packsView, packProgressView, selectionView,
  entityView, entityOptionsView, statusView, cursorView, fpsView, replayProgressView,
  paletteFiltersView, sceneView, viewportView, replayView, languageView, actionsView, preferencesView, editorSettingsView, mcpView,
  projectDialogView, versionDialogView, unsavedView, fileProgressView, windowView, onboardingView, sectionView,
  assetsView, modelTreeView,
} from './editor-view.ts';
import type { McpAccess, ModelPartNode, PackInfo, PackProgressView, SectionView, ToolId } from './editor-view.ts';
import { isAbsolute } from '@tauri-apps/api/path';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { revealWhenReady } from '../core/boot.ts';
import { apply as applyAppearance, subscribe as subscribeAppearance } from './appearance.ts';
import { bindDialogs, closeDialog, openDialog, runningTask, toast } from '../ui/ui.ts';
import { blockEntityKind, defaultJigsaw } from '../core/block-entities.ts';
import {
  assetsOnDisk, chooseStructureFiles, chooseStructureSavePath, chooseProjectSavePath, configureMcp, connectMcp, decodeBase64, desktop, fileInfo,
  minecraftTranslations, mcpSkillDir, PACK_ARCHIVE_FORMATS, packsOnDisk, readBrowserProjectFile, readProjectFile, safeFilename,
  saveFile, saveNativeProject, saveReplayFile, saveStructureFile, projectFileInfo, PROJECT_FORMATS,
} from './desktop.ts';
import type { McpStatus } from './desktop.ts';
import { editorMcp } from './editor-mcp.ts';
import type { EditorApi } from './editor-mcp.ts';
import { bindHeaderMenus } from './header-menus.ts';
import { DEFAULT_LOCALE, ENGLISH_LOCALE, LOCALE_KEY, localeName, normalizeLocale } from '../packs/locales.ts';
import { dataVersionFor, minecraftVersionFor } from '../core/minecraft-versions.ts';
import { ModelPreview } from '../rendering/model-preview.ts';
import { BlockCatalog, loadArchive } from '../packs/resource-pack.ts';
import type { ResourcePack } from '../packs/resource-pack.ts';
import { BuildScene, boundsOf, cellKey, DEFAULT_BLOCK_LIMIT, emptyProject, exportBaseName, MAX_COORDINATE, samePoint, sameState } from '../core/scene.ts';
import { sitePlanOf } from '../bim/site-plan.ts';
import type { SitePlan } from '../bim/site-plan.ts';
import {
  captureVoxelAsset, createAssetRegistry, deleteProjectAsset, parseAsset, projectAssetsOf, saveProjectAsset, voxelAssetFromProject,
} from '../bim/assets.ts';
import { BUILTIN_ASSETS } from '../bim/library/builtins.ts';
import { BimModel, modelOf } from '../bim/model.ts';
import { planPartUpdate, planProcedure } from '../bim/procedure.ts';
import type { ArchitecturalAsset, AssetSource, Facing, MirrorMode, Part } from '../bim/types.ts';
import type { Block, BlockEntity, BlockState, Clipboard, Position, Project, SceneChange } from '../core/scene.ts';
import type { BlockEntry } from '../core/blocks.ts';
import { DEFAULT_CAMERA_PRESET, drawCompass, Viewport } from '../rendering/viewport.ts';
import type { ViewportHit } from '../rendering/viewport.ts';
import { sectionDirection } from '../rendering/section-plane.ts';
import type { Quaternion } from 'three';

/** A popover the editor opens over the palette or the status bar. */
interface PopoverElement extends HTMLElement {
  showPopover(options?: { source?: Element }): void;
}

/** The file a project was loaded from or saved to. */
interface ProjectFile {
  path: string | null;
  format: string;
  /** File name without extension; kept in browser mode where there is no path. */
  name?: string;
}

/** One project tab: its scene, the file it came from and what is still unsaved. */
interface ProjectTab {
  scene: BuildScene;
  file: ProjectFile | null;
  placeholder: boolean;
  savedRevision: number;
  savedVersionGeneration?: number;
  recording?: Recording | null;
  lastRecording?: Recording | null;
}

/** A recorded run of block edits. */
interface Recording {
  blocks: BuildScene['blocks'];
  steps: SceneChange[];
}

/** The replay that is playing back right now. */
interface Playback {
  index: number;
  timer: number | null;
}

/** How far along a replay export is. */
interface ReplayExportInfo {
  exportId: string;
  status: 'rendering' | 'saving' | 'completed' | 'failed' | 'cancelled';
  format: string;
  stepCount: number;
  framesRendered: number;
  frameCount: number;
  durationMs: number;
  width: number;
  height: number;
  error?: string;
}

/** A replay export in progress. */
interface ReplayExportJob {
  info: ReplayExportInfo;
  controller: AbortController;
}

/** The state of the MCP server the editor talks to. */
interface McpServerState {
  url: string;
  error?: string | null;
  port?: number | null;
  limits?: unknown;
  access?: McpAccess | null;
  allowPackImport?: boolean | null;
}

/** The preferences the editor keeps in local storage. */
interface AppSettings {
  locale: string;
  blockLimit: number;
  minecraftVersion: string;
}

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const headerMenus = bindHeaderMenus(byId('topbar'));
const paletteSearch = byId<HTMLInputElement>('palette-search');
const paletteFavorites = byId('palette-favorites');
const brushPopover = byId<PopoverElement>('brush-popover');
const brushFields = byId('brush-properties');
const paletteScroll = byId('palette-scroll');
const packList = byId('pack-list');
const unsavedDialog = byId<HTMLDialogElement>('unsaved-dialog');
const fileProgress = byId<PopoverElement>('file-progress');
const compass = byId<HTMLCanvasElement>('compass');
const compassEndpoints = new Map<string, HTMLElement>([...document.querySelectorAll<HTMLElement>('[data-axis-view]')]
  .map(button => [button.dataset.axisView as string, button]));
const brushTools = new Set<ToolId>(['place', 'replace', 'fill']);
const PALETTE_PAGE_SIZE = 120;
const APP_SETTINGS_KEY = 'buildermcp.appSettings';
const FAVORITES_KEY = 'buildermcp.blockFavorites';
const MCP_ACCESS_KEY = 'buildermcp.mcpAccess';
const ONBOARDING_KEY = 'buildermcp.onboarding';
const REPLAY_STEP_MS = 200;
const modelPreview = new ModelPreview();
const projectClipboard: Clipboard = { selection: null };
let appSettings = readAppSettings();
let onboarding = readOnboarding();
onboardingView.set({ open: false, step: 0, auto: onboarding.auto });
let activeProject = createProjectTab(emptyProject(dataVersionFor(appSettings.minecraftVersion)!), null, true);
const projectTabs: ProjectTab[] = [activeProject];
let build = activeProject.scene;
let unobserveScene: (() => void) | undefined;
let catalog = new BlockCatalog([], appSettings.locale);
let officialVersion: string | null = null;
let officialLocales: string[] = [];
let officialLanguages = new Map<string, Map<string, string>>();
const languageRequests = new Set<string>();
let brush: BlockState | null = null;
let brushEntity: BlockEntity | undefined;
let brushPopoverTile: HTMLElement | undefined;
let tool: ToolId = 'select';
let favoriteBlocks = readBlockFavorites();
let firstCorner: Position | null = null;
let focusPreset = DEFAULT_CAMERA_PRESET;
let paletteLimit = PALETTE_PAGE_SIZE;
let packs = new Map<string, PackInfo>();
let libraryAssets: ArchitecturalAsset[] = [];
let packBusy = false;
let packQueue: Promise<unknown> = Promise.resolve();
let projectBusy = false;
let recording: Recording | null = null;
let lastRecording: Recording | null = null;
let playback: Playback | null = null;
let activeReplayExport: ReplayExportJob | null = null;
const replayExports = new Map<string, ReplayExportInfo>();
let mcp: McpServerState = { url: '', error: desktop ? '' : '请使用桌面应用启动 MCP 服务。' };
let viewport: Viewport | undefined;
const mcpAccessModes: Record<McpAccess, { label: string; note: string }> = {
  disabled: { label: '已禁用', note: '拒绝所有 MCP 工具调用。' },
  read_only: { label: '只读', note: '可查看项目、方块、截图、模型预览和回放导出进度。' },
  read_write: { label: '读写', note: '可编辑场景、操作视图并打开、保存或导出文件。' },
};
const storedMcpAccess = localStorage.getItem(MCP_ACCESS_KEY);
let mcpAccess: McpAccess = storedMcpAccess !== null && Object.hasOwn(mcpAccessModes, storedMcpAccess)
  ? storedMcpAccess as McpAccess : 'read_write';
let mcpSettingsBusy = false;
let allowMcpPackImport = false;

const tools: Record<ToolId, string> = {
  select: '点击选择，Shift + 点击多选',
  place: '点击放置方块',
  replace: '点击已有方块替换，点击选区内的方块可替换整个选区',
  erase: '点击擦除方块',
  box: '点击框选区域的第一个角点',
  fill: '点击填充区域的第一个角点',
  pick: '点击吸取方块及其状态',
  paste: '左键确认粘贴，Esc 取消',
};

function status(message: string) {
  statusView.patch({ message });
}

// 长任务进行中状态灯转为琥珀色呼吸，任务可以嵌套。
let busyCount = 0;
function setBusy(active: boolean) {
  busyCount = Math.max(0, busyCount + (active ? 1 : -1));
  statusView.patch({ busy: busyCount > 0 });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function handleError(error: unknown) {
  toast(errorMessage(error), true);
}

function setAction(id: string, action: (...args: any[]) => unknown) {
  actionsView.patch({ [id]: async (...args: any[]) => {
    try { await action(...args); }
    catch (error) { handleError(error); }
  } });
}

function isProjectDirty(project: ProjectTab = activeProject) {
  return project.scene.revision !== project.savedRevision ||
    project.scene.versions?.generation !== project.savedVersionGeneration;
}

function requireSavedProject(discardUnsaved: unknown = false) {
  if (typeof discardUnsaved !== 'boolean') throw new Error('discard_unsaved must be a boolean.');
  if (!discardUnsaved && isProjectDirty()) {
    throw new Error('Save the current project or set discard_unsaved to true to replace it.');
  }
}

function toggleTool(next: ToolId) {
  if (!brush && brushTools.has(next)) {
    status('请先在方块库选择方块');
    return;
  }
  tool = next;
  firstCorner = null;
  viewportView.patch({ tool });
  status(tools[tool]);
  viewport?.setHover(null);
  viewport?.invalidate();
}

function chooseBrush(state: BlockState | null, switchTool = false, entity?: BlockEntity) {
  brushPopover.hidePopover();
  brush = state ? catalog.state(state) : null;
  brushEntity = brush ? entity : undefined;
  if (!brush && brushTools.has(tool)) toggleTool('select');
  if (brush && switchTool && !brushTools.has(tool)) toggleTool('place');
  viewportView.patch({ hasBrush: Boolean(brush) });
  refreshPaletteBrush();
  renderAssets();
}

function refreshPaletteBrush() {
  paletteView.set({ ...paletteView.get(), brush, entity: brushEntity, expanded: brushPopoverTile?.dataset.block });
}

function brushPropertyOptions(block: BlockEntry, state: BlockState) {
  return Object.entries(block.properties).filter(([key, values]) => {
    const current = state.properties?.[key] ?? values[0];
    return values.some(value => value !== current);
  });
}

function resetPalette() {
  paletteLimit = PALETTE_PAGE_SIZE;
  renderPalette();
}

function readBlockFavorites(): Set<string> {
  try {
    const names: unknown = JSON.parse(localStorage.getItem(FAVORITES_KEY)!);
    if (Array.isArray(names)) return new Set(names.filter((name): name is string => typeof name === 'string'));
  } catch (error) {
    console.warn('Could not read block favorites', error);
  }
  return new Set();
}

function updateSearchHighlight() {
  if (!viewport) return;
  const { query, highlight, modId, category, favoritesOnly } = paletteFiltersView.get();
  const match = highlight && query.trim() ? catalog.searchMatcher(query, category, modId) : null;
  viewport.setSearchHighlight(match && favoritesOnly ? name => favoriteBlocks.has(name) && match(name) : match);
}

let paletteScrollRevision = 0;

function renderPalette(resetScroll = true) {
  if (paletteView.get().catalog !== catalog) brushPopover.hidePopover();
  updateSearchHighlight();
  const { query, category, modId, favoritesOnly } = paletteFiltersView.get();
  const found = catalog.find(query, category, modId);
  const matches = favoritesOnly ? found.filter(block => favoriteBlocks.has(block.name)) : found;
  paletteFiltersView.patch({
    category, favoritesOnly,
    onQuery: next => { paletteFiltersView.patch({ query: next }); resetPalette(); },
    onHighlight: next => { paletteFiltersView.patch({ highlight: next }); updateSearchHighlight(); },
    onCategory: next => { paletteFiltersView.patch({ category: next }); resetPalette(); },
    onModId: next => { paletteFiltersView.patch({ modId: next }); resetPalette(); },
    onFavorites: () => { paletteFiltersView.patch({ favoritesOnly: !paletteFiltersView.get().favoritesOnly }); resetPalette(); },
  });
  const blocks = matches.slice(0, paletteLimit);
  if (brushPopoverTile && !blocks.some(block => block.name === brushPopoverTile!.dataset.block)) brushPopover.hidePopover();
  if (resetScroll) paletteScrollRevision++;
  paletteView.set({
    blocks, count: matches.length, catalog, preview: modelPreview, brush, entity: brushEntity,
    expanded: brushPopoverTile?.dataset.block, favorites: favoriteBlocks, scroll: paletteScrollRevision,
    empty: matches.length ? null : !catalog.blocks.size ? '导入资源包以加载方块' : !favoritesOnly
      ? '没有匹配的方块' : favoriteBlocks.size ? '没有匹配的收藏方块' : '暂无收藏方块',
    onChoose: selectPaletteBlock, onFavorite: toggleFavorite, onMore: showMoreBlocks,
  });
  requestAnimationFrame(positionBrushPopover);
}

function showMoreBlocks() {
  paletteLimit += PALETTE_PAGE_SIZE;
  renderPalette(false);
}

function selectPaletteBlock(block: BlockEntry, tile: HTMLElement, focusField?: boolean) {
  if (brush?.name !== block.name) chooseBrush(block.state, true);
  if (brushPopoverTile === tile) brushPopover.hidePopover();
  else showBrushPopover(tile, block, focusField);
}

function toggleFavorite(block: BlockEntry, button: HTMLElement) {
  const updated = new Set(favoriteBlocks);
  if (!updated.delete(block.name)) updated.add(block.name);
  try { localStorage.setItem(FAVORITES_KEY, JSON.stringify([...updated])); }
  catch (error) { handleError(new Error('无法保存方块收藏。' + errorMessage(error))); return; }
  favoriteBlocks = updated;
  if (!paletteFiltersView.get().favoritesOnly) {
    paletteView.set({ ...paletteView.get(), favorites: updated });
    return;
  }
  const focused = document.activeElement === button;
  flushSync(() => renderPalette(false));
  if (focused && !button.isConnected) paletteFavorites.focus({ preventScroll: true });
}

function showBrushPopover(tile: HTMLElement, block: BlockEntry, focusField?: boolean) {
  if (!brushPropertyOptions(block, brush!).length) return;
  brushPopoverTile = tile;
  flushSync(() => {
    refreshBrushProperties(block);
    refreshPaletteBrush();
  });
  brushPopover.showPopover({ source: tile });
  positionBrushPopover();
  if (focusField) brushFields.querySelector('select')?.focus({ preventScroll: true });
}

function refreshBrushProperties(block: BlockEntry) {
  brushView.set({
    fields: brushPropertyOptions(block, brush!).map(([key, options]) => {
      const current = brush!.properties?.[key] ?? options[0];
      return { key, current, options: [...new Set([...options, current])] };
    }),
    onChange(key: string, value: string) {
      brush = catalog.state({ name: brush!.name, properties: { ...brush!.properties, [key]: value } });
      refreshPaletteBrush();
      refreshBrushProperties(block);
    },
  });
}

function positionBrushPopover() {
  if (!brushPopoverTile) return;
  const rect = brushPopoverTile.getBoundingClientRect();
  const clip = paletteScroll.getBoundingClientRect();
  if (rect.bottom <= clip.top || rect.top >= clip.bottom) {
    brushPopover.hidePopover();
    return;
  }
  const gap = 8;
  const width = brushPopover.offsetWidth;
  const left = rect.right + width + 2 * gap <= window.innerWidth ? rect.right + gap : rect.left - width - gap;
  brushPopover.style.left = `${Math.max(gap, left)}px`;
  brushPopover.style.top = `${Math.max(gap, Math.min(rect.top, window.innerHeight - brushPopover.offsetHeight - gap))}px`;
}

let inspectedBlock: Block | null | undefined;
let inspectedSelection: Block[] = [];

const selectionStateFields = byId('selection-state-fields');

function renderSelectedBlock(selected: Block[]) {
  selectionView.set({ selected, properties: catalog.selectionProperties(selected), catalog, preview: modelPreview });
}

function renderSelectionState(selected: Block[], force = false) {
  if (!force && selected.length === inspectedSelection.length && selected.every((block, i) => block === inspectedSelection[i])) return;
  inspectedSelection = selected;
  renderSelectedBlock(selected);
}

selectionStateFields.addEventListener('change', async ({ target: field }) => {
  const input = field as HTMLInputElement;
  const key = input.name;
  const value = input.value.trim();
  if (!value) {
    renderSelectionState(inspectedSelection, true);
    return;
  }
  try {
    const selection = inspectedSelection;
    const resourceCatalog = catalog;
    const changes = await editScene(scene => scene.setBlocks((function* () {
      for (const { pos, state } of selection) {
        const properties = state.properties ?? {};
        const current = Object.hasOwn(properties, key) ? properties[key] : resourceCatalog.stateProperties(state.name)![key]?.[0];
        yield current === value ? null : { pos, state: { ...state, properties: { ...properties, [key]: value } } };
      }
    })()));
    if (changes) status(`已修改 ${changes.toLocaleString()} 个方块的状态`);
    else input.value = value;
  } catch (error) {
    renderSelectionState(inspectedSelection, true);
    handleError(error);
  }
});

selectionStateFields.addEventListener('keydown', event => {
  const target = event.target as Element;
  if (event.key === 'Enter' && !event.isComposing && target.matches('input')) {
    event.preventDefault();
    (target as HTMLInputElement).blur();
  }
});

const entityForm = byId<HTMLFormElement>('block-entity-form');
function renderBlockEntity(block: Block | null) {
  if (inspectedBlock === block) return;
  const previous = inspectedBlock;
  inspectedBlock = block;
  const kind = block ? blockEntityKind(block.state.name) : null;
  if (kind && previous?.state.name === block!.state.name && samePoint(previous.pos, block!.pos) && previous.blockEntity === block!.blockEntity) {
    const joint = entityForm.elements.namedItem('joint') as HTMLInputElement | null;
    if (joint && !block!.blockEntity && joint.value === defaultJigsaw(previous.state).joint) joint.value = defaultJigsaw(block!.state).joint;
    return;
  }
  const fields = kind === 'banner' ? { patterns: (block!.blockEntity as { patterns?: unknown } | undefined)?.patterns ?? [] }
    : kind === 'chest' ? { lootTable: '', lootTableSeed: '', ...block!.blockEntity }
    : kind ? block!.blockEntity ?? defaultJigsaw(block!.state) : {};
  entityView.set({ kind, fields, catalog, revision: entityView.get().revision + 1 });
}

function updateBlockEntityOptions() {
  entityOptionsView.set({ patterns: catalog.bannerPatternIds(), lootTables: catalog.chestLootTableIds() });
}

entityForm.addEventListener('submit', event => {
  event.preventDefault();
  const block = inspectedBlock;
  const entityFields = byId('block-entity-fields');
  if (!block) return;
  try {
    const kind = blockEntityKind(block.state.name);
    let entity: BlockEntity | null = kind === 'banner'
      ? { patterns: [...entityFields.children].map(row => ({
        pattern: (row.querySelector('input') as HTMLInputElement).value,
        color: (row.querySelector('select') as HTMLSelectElement).value,
      })) }
      : Object.fromEntries([...entityFields.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')].map(field =>
        [field.name, field.type === 'number' ? field.valueAsNumber : field.value])) as unknown as BlockEntity;
    if (kind === 'chest') {
      const chest = entity as { lootTable: string; lootTableSeed: string };
      if (!chest.lootTableSeed.trim()) delete (chest as { lootTableSeed?: string }).lootTableSeed;
      if (!chest.lootTable.trim()) entity = null;
    }
    if (build.setBlock({ pos: block.pos, state: block.state, blockEntity: entity })) status('已更新方块实体数据');
  } catch (error) { handleError(error); }
});

function updateSceneLimit() {
  sceneView.patch({ blockLimit: build.blockLimit });
}

function assetRegistry(scene = build) {
  return createAssetRegistry({
    projectAssets: projectAssetsOf(scene),
    libraryAssets,
    builtins: BUILTIN_ASSETS,
  });
}

function renderAssets() {
  const items = assetRegistry().list().filter((entry): entry is { asset: ArchitecturalAsset; source: AssetSource } => entry.source !== 'inline');
  assetsView.set({
    items,
    workLayer: build.bounds ? build.bounds.min[1] : 0,
    brushName: brush?.name ?? null,
    revision: assetsView.get().revision + 1,
  });
}

function renderModelTree() {
  const model = modelOf(build);
  const buildNode = (part: Part): ModelPartNode => {
    const standing = model.standing(part, build);
    return {
      id: part.id,
      op: part.op,
      tier: part.tier ?? 'primitive',
      assetId: part.assetId,
      parent: part.parent,
      blocks: model.totalBlocks(part),
      intact: standing.intact,
      covered: standing.covered,
      box: part.box,
      transform: part.transform,
      params: part.params,
      materialMap: part.materialMap,
      children: (part.children ?? [])
        .map(id => model.parts.get(id))
        .filter((child): child is Part => Boolean(child))
        .map(buildNode),
    };
  };
  const roots = [...model.parts.values()]
    .filter(part => !part.parent || !model.parts.has(part.parent))
    .map(buildNode);
  modelTreeView.set({
    roots,
    totalParts: model.parts.size,
    levels: model.levels.size,
    axes: model.axes.size,
    revision: modelTreeView.get().revision + 1,
  });
}

function updateScene(change: SceneChange = {}) {
  if (!change.selection) {
    if (versionDialogView.get()?.scene === build) versionDialogView.patch({ revision: build.revision, dirty: isProjectDirty() });
    renderProjectTabs();
    sceneView.patch({
      count: build.blocks.size, blockLimit: build.blockLimit, bounds: build.bounds,
      version: minecraftVersionFor(build.dataVersion) ?? '未知版本',
      edition: activeProject.file?.format === 'mcstructure' ? 'Minecraft Bedrock' : 'Minecraft Java',
      canUndo: Boolean(build.history.length), canRedo: Boolean(build.future.length),
    });
    renderAssets();
    renderModelTree();
  }
  const selected = build.selected;
  sceneView.patch({ selectionCount: build.selection.size, selectionBounds: boundsOf(selected) });
  renderSelectionState(selected);
  renderBlockEntity(selected.length === 1 ? selected[0] : null);
}

function updateSitePlanOverlay(plan: SitePlan | undefined) {
  viewport?.setSitePlan(plan);
  viewportView.patch({ hasSitePlan: Boolean(plan), sitePlan: Boolean(plan && viewport?.sitePlanVisible) });
}

/** 建筑中心：剖切平面绕着它转，切口始终留在建筑里。 */
function sectionCenter(): [number, number, number] {
  const bounds = build.bounds;
  if (!bounds) return [0, 0, 0];
  return bounds.min.map((n, i) => n + bounds.size[i] / 2) as [number, number, number];
}

/** 当前被藏起来的是哪一侧：法线方向或它的反面。 */
function sectionHiddenSide(state: SectionView) {
  return state.hidePositive
    ? sectionDirection(state.azimuth, state.elevation)
    : sectionDirection((state.azimuth + 180) % 360, -state.elevation);
}

function updateProjectionButtons() {
  if (viewport) viewportView.patch({ projection: viewport.projection });
}

function frame(preset?: string, projection?: string) {
  if (preset === undefined) {
    preset = focusPreset;
    projection = viewport?.projection;
  }
  viewport?.frame(preset, projection);
  focusPreset = preset;
  updateProjectionButtons();
}

function setProjection(projection: string) {
  viewport?.setProjection(projection);
  updateProjectionButtons();
}

async function saveViewportImage() {
  if (!viewport) throw new Error('三维视图不可用。');
  const filename = `${safeFilename(projectExportName())}-透明渲染`;
  const { data } = await viewport.capture(1920, { transparent: true });
  if (await saveFile(decodeBase64(data), filename, 'png')) toast('已导出透明 PNG');
}

function hover(hit: ViewportHit | null) {
  const placing = tool === 'place' || tool === 'paste';
  const region = tool === 'box' || tool === 'fill';
  const pos = placing ? hit?.place : region ? hit?.cell ?? hit?.place : hit?.cell;
  const lastPosition = cursorView.get();
  if (pos ? !lastPosition || !samePoint(lastPosition, pos) : lastPosition) cursorView.set(pos ?? null);
  if (tool === 'paste' && pos) {
    const size = build.clipboardSize;
    const end = pos.map((n, axis) => n + size![axis] - 1);
    const fits = [pos, end].every(corner => corner.every(n => Math.abs(n) <= MAX_COORDINATE));
    viewport!.setHover(pos, end, fits ? '#3fb27f' : '#e5534b');
    return;
  }
  viewport!.setHover(firstCorner ?? pos, pos, tool === 'erase' ? '#e5534b' : '#d9a13b');
}

function copySelection() {
  const copied = build.copySelection();
  sceneView.patch({ hasClipboard: true });
  viewport?.invalidate();
  toast(`已复制 ${copied.count.toLocaleString()} 个方块`);
  return copied;
}

async function editScene<T>(action: (scene: BuildScene) => T): Promise<Awaited<T>> {
  if (projectBusy) throw new Error('另一个项目文件操作正在进行。');
  const scene = build;
  scene.assertIdle();
  setBusy(true);
  try { return await action(scene); }
  finally { setBusy(false); }
}

async function clickScene(hit: ViewportHit | null, event: PointerEvent) {
  if (build.editing) return;
  try {
    if (event.button === 1 || tool === 'pick') {
      const block = hit?.cell && build.blocks.get(cellKey(hit.cell));
      if (block) {
        chooseBrush(block.state, true, block.blockEntity);
        status(`已吸取 ${brush!.name}`);
      }
      return;
    }
    if (tool === 'select') {
      const keys = event.shiftKey ? new Set(build.selection) : new Set<string>();
      if (hit?.cell) {
        const key = cellKey(hit.cell);
        if (keys.has(key)) keys.delete(key);
        else keys.add(key);
      }
      build.select(keys);
      status(keys.size ? `已选中 ${keys.size.toLocaleString()} 个方块` : tools[tool]);
      return;
    }
    if (!hit) return;
    if (tool === 'paste') {
      const changes = await editScene(scene => scene.pasteSelection(hit.place));
      toggleTool('select');
      status(changes ? `粘贴更新了 ${changes.toLocaleString()} 个方块` : '目标位置已有相同方块');
      return;
    }
    const blockEntity = brushEntity ?? null;
    if (tool === 'place') build.setBlock({ pos: hit.place, state: brush, blockEntity });
    if (tool === 'replace' && hit.cell) {
      const changes = build.selection.has(cellKey(hit.cell))
        ? await editScene(scene => scene.paintSelection(brush, blockEntity))
        : build.setBlock({ pos: hit.cell, state: brush, blockEntity });
      status(changes ? `已替换 ${changes.toLocaleString()} 个方块` : '目标已是当前画笔状态');
    }
    if (tool === 'erase' && hit.cell) build.setBlock({ pos: hit.cell, state: null });
    if (tool === 'box' || tool === 'fill') {
      const pos = hit.cell ?? hit.place;
      if (!firstCorner) {
        firstCorner = pos;
        status(`起点 (${pos.join(', ')})，点击区域的另一角`);
        return;
      }
      if (tool === 'box') {
        const count = build.selectBox(firstCorner, pos);
        status(`已选中 ${count.toLocaleString()} 个方块`);
      } else {
        const count = await editScene(scene => scene.fillBox(firstCorner, pos, brush, false, blockEntity));
        status(`填充更新了 ${count.toLocaleString()} 个方块`);
      }
      firstCorner = null;
      viewport!.invalidate();
    }
  } catch (error) { handleError(error); }
}

async function applyHistory(action: 'undo' | 'redo') {
  if (!await editScene(scene => scene[action]())) return false;
  firstCorner = null;
  viewport?.setHover(null);
  status(action === 'undo' ? '已撤销' : '已重做');
  return true;
}

function updateReplayProgress() {
  let message: string | null = null;
  if (recording) message = `录制中 · ${recording.steps.length.toLocaleString()} 步`;
  if (playback) message = `回放 · ${playback.index.toLocaleString()} / ${lastRecording!.steps.length.toLocaleString()}`;
  if (activeReplayExport) {
    const { status, framesRendered, frameCount } = activeReplayExport.info;
    message = status === 'saving' ? '正在保存回放视频' : `导出回放 · ${framesRendered.toLocaleString()} / ${frameCount.toLocaleString()}`;
  }
  replayProgressView.set(message ? { message, recording: Boolean(recording) } : null);
}

function replayViewLocked() {
  return Boolean(playback || activeReplayExport?.info.status === 'rendering');
}

function updateReplayControls() {
  const exporting = activeReplayExport?.info.status === 'rendering';
  replayView.set({
    recording: Boolean(recording), locked: replayViewLocked(),
    canRecord: Boolean(viewport && !playback && !activeReplayExport),
    canReplay: Boolean(viewport && !recording && lastRecording && (!activeReplayExport || exporting)),
    replayLabel: exporting ? '取消回放导出' : playback ? '停止回放' : '回放操作',
  });
  updateReplayProgress();
}

function startRecording() {
  build.assertIdle();
  if (!viewport) throw new Error('三维视图不可用。');
  if (playback || activeReplayExport) throw new Error('请等回放或导出结束后再录制。');
  if (!recording) {
    recording = { blocks: build.blocks.copy(), steps: [] };
    status('已开始录制方块编辑');
    updateReplayControls();
  }
  return { recording: true, initialBlockCount: recording!.blocks.size, stepCount: recording!.steps.length };
}

function stopRecording() {
  build.assertIdle();
  if (!recording) return { recording: false, stopped: false, stepCount: 0, hasReplay: Boolean(lastRecording) };
  const stepCount = recording.steps.length;
  if (stepCount) lastRecording = recording;
  recording = null;
  status(stepCount ? `已录制 ${stepCount.toLocaleString()} 步操作` : '这次录制没有方块编辑');
  updateReplayControls();
  return { recording: false, stopped: true, stepCount, hasReplay: Boolean(lastRecording) };
}

function enterReplayView(blocks: BuildScene['blocks']) {
  brushPopover.hidePopover();
  viewport!.startReplay(blocks);
}

function leaveReplayView() {
  viewport!.stopReplay();
}

function stopPlayback(message?: string) {
  if (!playback) return;
  clearInterval(playback.timer ?? undefined);
  playback = null;
  try { leaveReplayView(); }
  finally { updateReplayControls(); }
  if (message) status(message);
}

function advancePlayback() {
  try {
    if (playback!.index === lastRecording!.steps.length) {
      stopPlayback('回放完成');
      return;
    }
    viewport!.replayStep(lastRecording!.steps[playback!.index]);
    playback!.index++;
    updateReplayProgress();
  } catch (error) {
    stopPlayback();
    handleError(error);
  }
}

function togglePlayback() {
  if (build.editing) return;
  if (activeReplayExport) {
    cancelReplayExport('已取消回放导出');
    return;
  }
  if (playback) {
    stopPlayback('已停止回放');
    return;
  }
  playback = { index: 0, timer: null };
  try {
    enterReplayView(lastRecording!.blocks);
    playback.timer = setInterval(advancePlayback, REPLAY_STEP_MS);
    updateReplayControls();
    status('正在回放操作，可按 Esc 停止');
  } catch (error) {
    stopPlayback();
    throw error;
  }
}

function cancelReplayExport(message?: string) {
  const job = activeReplayExport;
  if (job?.info.status !== 'rendering') return;
  job.controller.abort();
  job.info.status = 'cancelled';
  activeReplayExport = null;
  try { leaveReplayView(); }
  finally { updateReplayControls(); }
  if (message) status(message);
}

async function runReplayExport(job: ReplayExportJob, take: Recording, { canvas, draw }: { canvas: HTMLCanvasElement; draw: (elapsed: number, signal: AbortSignal) => Promise<void> }, path: string | null, overwrite: boolean) {
  const { info, controller: { signal } } = job;
  try {
    let video: ArrayBuffer | null;
    try {
      enterReplayView(take.blocks);
      const { encodeReplayVideo } = await import('./replay-video.ts');
      signal.throwIfAborted();
      video = await encodeReplayVideo(canvas, {
        frameCount: info.frameCount, frameDuration: REPLAY_STEP_MS / 1000, signal,
        drawFrame: index => {
          if (index) viewport!.replayStep(take.steps[index - 1]);
          return draw(index * REPLAY_STEP_MS, signal);
        },
        onFrame: index => {
          if (signal.aborted) return;
          info.framesRendered = index + 1;
          updateReplayProgress();
        },
      });
    } finally {
      if (!signal.aborted) leaveReplayView();
    }
    signal.throwIfAborted();
    info.status = 'saving';
    updateReplayControls();
    const saved = await saveReplayFile(video!, path!, overwrite);
    Object.assign(info, saved, { status: 'completed' });
    status('已导出回放视频');
  } catch (error) {
    if (!signal.aborted) {
      Object.assign(info, { status: 'failed', error: errorMessage(error) });
      handleError(error);
    }
  } finally {
    if (activeReplayExport === job) {
      activeReplayExport = null;
      updateReplayControls();
    }
  }
}

async function exportReplay({ path, overwrite = false, max_edge }: { path?: string; overwrite?: boolean; max_edge?: number }) {
  if (path !== undefined && (typeof path !== 'string' || !/\.webm$/i.test(path) || !await isAbsolute(path))) {
    throw new Error('请提供 .webm 文件的绝对路径。');
  }
  if (!viewport) throw new Error('三维视图不可用。');
  if (recording || playback || activeReplayExport) throw new Error('请等录制、回放或导出结束后再导出。');
  if (!lastRecording) throw new Error('请先完成一段包含方块编辑的录制。');
  if (typeof overwrite !== 'boolean') throw new Error('overwrite must be a boolean.');

  const take = lastRecording;
  const capture = viewport.createReplayCapture(max_edge!);
  const exportId = crypto.randomUUID();
  const frameCount = take.steps.length + 1;
  const info: ReplayExportInfo = {
    exportId, status: 'rendering', format: 'webm', stepCount: take.steps.length,
    framesRendered: 0, frameCount, durationMs: frameCount * REPLAY_STEP_MS,
    width: capture.canvas.width, height: capture.canvas.height,
  };
  const job: ReplayExportJob = { info, controller: new AbortController() };
  activeReplayExport = job;
  replayExports.set(exportId, info);
  updateReplayControls();
  status('正在导出回放视频，可按 Esc 取消');
  void runReplayExport(job, take, capture, path ?? null, overwrite);
  return { ...info };
}

function getReplayExport({ export_id }: { export_id: string }) {
  const info = replayExports.get(export_id);
  if (!info) throw new Error('找不到该回放导出任务。');
  return { ...info };
}

function recordSceneChange({ reset, changes, sections }: SceneChange) {
  if (reset) {
    cancelReplayExport();
    recording = lastRecording = null;
    if (playback) stopPlayback();
    else updateReplayControls();
  } else if (recording && (changes?.size || sections?.size)) {
    recording.steps.push({ changes, sections });
    updateReplayProgress();
  }
}

async function projectAction<T>(action: () => T): Promise<Awaited<T>> {
  build.assertIdle();
  if (projectBusy) throw new Error('另一个项目文件操作正在进行。');
  projectBusy = true;
  setBusy(true);
  try { return await action(); }
  finally {
    projectBusy = false;
    setBusy(false);
  }
}

async function withFileProgress<T>(title: string, action: (report: (name: string, stage: string) => Promise<void>) => T): Promise<Awaited<T>> {
  flushSync(() => fileProgressView.set({ title }));
  const report = async (name: string, stage: string) => {
    fileProgressView.set({ title, name, stage });
    if (!fileProgress.matches(':popover-open')) fileProgress.showPopover();
    if (document.hidden) return;
    // Give the browser a paint before synchronous IPC or scene preparation.
    await new Promise<void>(resolve => {
      const frame = requestAnimationFrame(() => {
        clearTimeout(timeout);
        setTimeout(resolve, 0);
      });
      const timeout = setTimeout(() => {
        cancelAnimationFrame(frame);
        resolve();
      }, 100);
    });
  };
  setBusy(true);
  try { return await action(report); }
  finally {
    fileProgress.hidePopover();
    setBusy(false);
  }
}

function chooseUnsavedAction(operation: string, project: ProjectTab) {
  headerMenus.close();
  flushSync(() => unsavedView.set({ message: `在${operation}前保存「${project.scene.name}」的修改？` }));
  unsavedDialog.returnValue = 'cancel';
  openDialog(unsavedDialog);
  return new Promise<string>(resolve => {
    unsavedDialog.addEventListener('close', () => resolve(unsavedDialog.returnValue), { once: true });
  });
}

async function confirmProjectClose(operation: string, project: ProjectTab) {
  if (!isProjectDirty(project)) return true;
  const choice = await chooseUnsavedAction(operation, project);
  if (choice !== 'save') return choice === 'discard';
  if (!await saveCurrentProject(project)) return false;
  if (isProjectDirty(project)) throw new Error('保存期间又有修改，请再保存一次。');
  return true;
}

async function guardWindowClose() {
  if (!desktop) {
    window.addEventListener('beforeunload', event => {
      if (!projectTabs.some(isProjectDirty)) return;
      event.preventDefault();
      event.returnValue = true;
    });
    return;
  }
  const appWindow = getCurrentWindow();
  await appWindow.onCloseRequested(async event => {
    event.preventDefault();
    if (projectBusy || build.editing) return;
    try {
      await projectAction(async () => {
        const checked = new Map<ProjectTab, number>();
        for (const project of projectTabs) {
          if (!await confirmProjectClose('关闭窗口', project)) return;
          checked.set(project, project.scene.revision);
        }
        if (projectTabs.some(project => checked.get(project) !== project.scene.revision)) {
          throw new Error('确认关闭期间有新的修改，请重新关闭窗口。');
        }
        await appWindow.destroy();
      });
    } catch (error) { handleError(error); }
  });
}

function projectInfo(project: ProjectTab = activeProject) {
  const { scene, file } = project;
  return {
    name: scene.name, minecraftVersion: minecraftVersionFor(scene.dataVersion),
    dataVersion: scene.dataVersion, seed: scene.seed, blockCount: scene.blocks.size,
    path: file?.path ?? null, format: file?.format ?? null, dirty: isProjectDirty(project),
  };
}

function createProjectTab(project: Project, file: ProjectFile | null = null, placeholder = false): ProjectTab {
  const scene = new BuildScene(project, projectClipboard, appSettings.blockLimit);
  return { scene, file, placeholder, savedRevision: scene.revision };
}

function filePathKey(path: string) {
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(path) ? path.replaceAll('\\', '/').toLowerCase() : path;
}

function findOpenProject(path: string | null, projects: ProjectTab[] = projectTabs) {
  if (!path) return null;
  const key = filePathKey(path);
  return projects.find(project => project.file?.path && filePathKey(project.file.path) === key);
}

const tabIds = new WeakMap<ProjectTab, number>();
let nextTabId = 0;

function renderProjectTabs() {
  tabsView.set(projectTabs.map(project => {
    if (!tabIds.has(project)) tabIds.set(project, nextTabId++);
    const { name, path, dirty } = projectInfo(project);
    return {
      id: tabIds.get(project)!, active: project === activeProject, dirty,
      title: path ? fileInfo(path).filename : name,
      tooltip: path ? `${name}\n${path}` : name,
      select: () => { if (!projectBusy && !build.editing) activateProject(project); },
      close: () => closeProjectTab(project).catch(handleError),
    };
  }));
}

// 三个平台的工具栏都是标题行：macOS 保留系统红绿灯，Windows 与 Linux 去掉边框后自绘窗口控制按钮。
const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform;
const isMac = desktop && /mac/i.test(platform);
if (isMac) document.documentElement.classList.add('mac');

const appWindow = desktop ? getCurrentWindow() : null;

// 自绘最小化、最大化和关闭（Windows / Linux 无边框窗口）。
if (desktop && !isMac) {
  const root = document.documentElement;
  windowView.patch({ customControls: true });
  setAction('window-minimize', () => appWindow!.minimize());
  setAction('window-maximize', () => appWindow!.toggleMaximize());
  setAction('window-close', () => appWindow!.close());
  // 最大化 / 还原态同步：图标与气泡文案一起换（与 termii 同）。
  const syncMaximized = async () => {
    try {
      const maximized = await appWindow!.isMaximized();
      root.classList.toggle('maximized', maximized);
      windowView.patch({ maximized });
    } catch { /* is-maximized 不可用：保持当前图标即可 */ }
  };
  void appWindow!.onResized(() => void syncMaximized());
  void syncMaximized();
}

// 原生全屏时标题栏拖拽带整体让位，工作区面板顶到窗口上沿。
if (desktop) {
  const syncFullscreen = async () => {
    try { windowView.patch({ fullscreen: await appWindow!.isFullscreen() }); }
    catch { /* is-fullscreen 不可用：保持窗口态。 */ }
  };
  void appWindow!.onResized(() => void syncFullscreen());
  void syncFullscreen();
}

function observeScene() {
  unobserveScene?.();
  let plan = sitePlanOf(build);
  unobserveScene = build.onChange(change => {
    const nextPlan = sitePlanOf(build);
    if (plan !== nextPlan) updateSitePlanOverlay(plan = nextPlan);
    recordSceneChange(change);
    updateScene(change);
  });
}

function activateProject(project: ProjectTab) {
  if (project === activeProject) return;
  cancelReplayExport('切换项目已取消回放导出');
  stopPlayback();
  activeProject.recording = recording;
  activeProject.lastRecording = lastRecording;
  activeProject = project;
  build = project.scene;
  recording = project.recording ?? null;
  lastRecording = project.lastRecording ?? null;
  viewport?.setBuild(build);
  updateSitePlanOverlay(sitePlanOf(build));
  viewport?.frame();
  observeScene();
  brushPopover.hidePopover();
  closeDialog(byId<HTMLDialogElement>('project-dialog'));
  closeDialog(byId<HTMLDialogElement>('versions-dialog'));
  headerMenus.close();
  firstCorner = null;
  inspectedBlock = undefined;
  renderProjectTabs();
  updateScene();
  updateReplayControls();
  status(tools[tool]);
}

function replacePlaceholder() {
  const { placeholder, scene, file } = activeProject;
  return projectTabs.length === 1 && placeholder && !file && scene.lastRevision === 1;
}

function appendProject(project: ProjectTab, replace = false) {
  if (replace || replacePlaceholder()) projectTabs.splice(projectTabs.indexOf(activeProject), 1, project);
  else projectTabs.push(project);
  activateProject(project);
}

function closeProjectTab(project: ProjectTab) {
  return projectAction(async () => {
    if (!await confirmProjectClose('关闭项目', project)) return;
    const index = projectTabs.indexOf(project);
    projectTabs.splice(index, 1);
    if (project === activeProject) {
      if (!projectTabs.length) projectTabs.push(createProjectTab(emptyProject(newProjectDataVersion()), null, true));
      activateProject(projectTabs[Math.min(index, projectTabs.length - 1)]);
    } else renderProjectTabs();
  });
}

function newProjectDataVersion() {
  return dataVersionFor(appSettings.minecraftVersion) ?? build.dataVersion;
}

function newProject(name?: string, dataVersion = newProjectDataVersion(), replace = false, seed?: number | bigint | string) {
  const project = emptyProject(dataVersion, seed);
  if (name !== undefined) project.name = name;
  appendProject(createProjectTab(project), replace);
  status('已新建项目');
  return projectInfo();
}

async function readProjectTab(source: string | File, report: (name: string, stage: string) => Promise<void>, position = '') {
  const path = typeof source === 'string' ? source : null;
  const filename = path === null ? (source as File).name : fileInfo(path).filename;
  await report(filename, `读取工程${position}`);
  const file = await (path === null ? readBrowserProjectFile(source as File, projectClipboard, appSettings.blockLimit) : readProjectFile(path, projectClipboard, appSettings.blockLimit));
  await report(filename, `载入方块${position}`);
  return { scene: file.scene, file: { path: file.path, format: file.format, name: fileInfo(filename).name }, placeholder: false,
    savedRevision: file.scene.revision, savedVersionGeneration: file.scene.versions?.generation };
}

function openProjectTabs(sources: (string | File)[]) {
  return withFileProgress('正在打开项目', async report => {
    const opened = new Set<ProjectTab>();
    const added: ProjectTab[] = [];
    const failed: { file: string; error: string }[] = [];
    for (const [index, source] of sources.entries()) {
      const path = typeof source === 'string' ? source : null;
      try {
        const existing = findOpenProject(path) ?? findOpenProject(path, added);
        if (existing) { opened.add(existing); continue; }
        const position = sources.length > 1 ? ` · ${index + 1} / ${sources.length}` : '';
        const project = await readProjectTab(source, report, position);
        added.push(project);
        opened.add(project);
      } catch (error) {
        failed.push({ file: path ?? (source as File).name, error: errorMessage(error) });
      }
    }
    if (opened.size) {
      const first = opened.values().next().value as ProjectTab;
      if (first !== activeProject) {
        await report(first.file!.path ? fileInfo(first.file!.path).filename : first.scene.name, '构建三维视图');
      }
      if (replacePlaceholder()) projectTabs.pop();
      for (const project of added) projectTabs.push(project);
      if (first === activeProject) renderProjectTabs();
      else activateProject(first);
      status(`已打开 ${opened.size} 个项目${failed.length ? ` · ${failed.length} 个失败` : ''}`);
    }
    return { projects: [...opened].map(projectInfo), failed, active: projectInfo() };
  });
}

function openEditorProjects(choose: () => (string | File)[] | Promise<(string | File)[]>) {
  return projectAction(async () => {
    const result = await openProjectTabs(await choose());
    if (result.failed.length) handleError(result.failed.map(({ file, error }) => `${fileInfo(file).filename} · ${error}`).join('\n'));
    return result.projects.length;
  });
}

function openMcpProject({ path, paths, discard_unsaved }: { path?: string; paths?: string[]; discard_unsaved?: unknown }) {
  return projectAction(async () => {
    if (paths !== undefined) return openProjectTabs(paths);
    projectFileInfo(path!);
    if (discard_unsaved !== undefined && typeof discard_unsaved !== 'boolean') throw new Error('discard_unsaved must be a boolean.');
    return withFileProgress('正在打开项目', async report => {
      const filename = fileInfo(path!).filename;
      const existing = findOpenProject(path!);
      if (existing && (existing !== activeProject || !discard_unsaved)) {
        if (existing !== activeProject) await report(filename, '构建三维视图');
        activateProject(existing);
        return projectInfo();
      }
      requireSavedProject(discard_unsaved);
      const project = await readProjectTab(path!, report);
      await report(filename, '构建三维视图');
      requireSavedProject(discard_unsaved);
      appendProject(project, true);
      status('已打开 .' + project.file!.format + ' · ' + build.blocks.size.toLocaleString() + ' 个方块');
      return projectInfo();
    });
  });
}

function requireUnusedSavePath(path: string | null, project: ProjectTab) {
  const owner = findOpenProject(path);
  if (owner && owner !== project) throw new Error('目标文件已经在另一个项目标签中打开。');
}

/** 导出文件名基准：项目没有配置名称时沿用已保存的 .builder 文件名。 */
function projectExportName(project: ProjectTab = activeProject): string {
  const saved = project.file?.format === 'builder' ? project.file.name : null;
  return exportBaseName(project.scene.name, saved);
}

function writeStructure(scene: BuildScene, path: string | null, format: string, overwrite: boolean, { preserveOrigin = true, fileName }: { preserveOrigin?: boolean; fileName?: string } = {}) {
  return withFileProgress('正在导出结构', async report => {
    const filename = path ? fileInfo(path).filename : `${safeFilename(fileName ?? scene.name)}.${format}`;
    await report(filename, '编码并写入文件');
    if (!preserveOrigin && !scene.blocks.size) throw new Error('Place blocks in the scene before exporting.');
    const revision = scene.revision;
    const blockCount = scene.blocks.size;
    const saved = await saveStructureFile(scene, path, format, overwrite, { preserveOrigin, fileName });
    return { saved, revision, blockCount };
  });
}

function writeProject(project: ProjectTab, path: string | null, overwrite: boolean) {
  return withFileProgress('正在保存项目', async report => {
    const { scene } = project;
    const fileName = projectExportName(project);
    await report(path ? fileInfo(path).filename : `${safeFilename(fileName)}.builder`, '编码并写入文件');
    const revision = scene.revision;
    const versionGeneration = scene.versions?.generation;
    const blockCount = scene.blocks.size;
    const saved = await saveNativeProject(scene, path, overwrite, fileName);
    // 桌面端由 MCP 自动生成的文件名带随机后缀，不作为命名基准。
    const savedName = path ? fileInfo(path).name : desktop ? undefined : fileInfo(saved.path).name;
    project.file = { path: desktop ? saved.path : null, format: saved.format, name: savedName };
    project.savedRevision = revision;
    project.savedVersionGeneration = versionGeneration;
    if (project === activeProject) updateScene();
    else renderProjectTabs();
    toast('已保存 .builder');
    return { ...saved, blockCount };
  });
}

/** 另存为：把当前工程另存一份到选定位置，当前标签页仍指向原来的文件。 */
function writeProjectCopy(project: ProjectTab, path: string | null) {
  return withFileProgress('正在另存工程', async report => {
    const { scene } = project;
    const filename = path ? fileInfo(path).filename : `${safeFilename(scene.name)}.builder`;
    await report(filename, '编码并写入文件');
    const revision = scene.revision;
    const blockCount = scene.blocks.size;
    const saved = await saveNativeProject(scene, path, true);
    toast('已另存为 ' + filename);
    status(path ? '另存到 ' + path : '另存为 .builder');
    return { ...saved, revision, blockCount };
  });
}

async function saveCurrentProject(project: ProjectTab = activeProject) {
  headerMenus.close();
  let path = project.file?.format === 'builder' ? project.file.path : null;
  if (desktop && !path) {
    path = await chooseProjectSavePath(project.scene.name, 'builder');
    if (!path) return null;
  }
  requireUnusedSavePath(path, project);
  return writeProject(project, path, true);
}

/** 另存为：另存一份 .builder 副本，不改变当前打开项目的位置与保存状态。 */
async function saveCurrentProjectAs(project: ProjectTab = activeProject) {
  headerMenus.close();
  // 副本另起文件名，避免默认落回当前工程文件。
  const path = desktop ? await chooseProjectSavePath(project.scene.name, 'builder') : null;
  if (desktop && !path) return null;
  requireUnusedSavePath(path, project);
  // 选回当前工程自己的文件时等价于保存，标记为已保存状态。
  if (path && project.file?.path && filePathKey(path) === filePathKey(project.file.path)) {
    return writeProject(project, path, true);
  }
  return writeProjectCopy(project, path);
}

function exportCurrentStructure(format: string) {
  return projectAction(async () => {
    headerMenus.close();
    const fileName = projectExportName();
    const path = desktop ? await chooseStructureSavePath(fileName, format) : null;
    if (desktop && !path) return;
    requireUnusedSavePath(path, activeProject);
    await writeStructure(build, path, format, true, { fileName });
    toast('已导出 .' + format);
  });
}

function saveMcpProject({ path, format, overwrite }: { path?: string; format?: string; overwrite?: unknown }) {
  return projectAction(async () => {
    const { file } = activeProject;
    const explicitFile = path === undefined ? null : projectFileInfo(path);
    if (format !== undefined && !PROJECT_FORMATS.includes(format)) throw new Error(`Choose a format from ${PROJECT_FORMATS.join(', ')}.`);
    if (overwrite !== undefined && typeof overwrite !== 'boolean') throw new Error('overwrite must be a boolean.');
    const selectedFormat = format ?? explicitFile?.format ?? 'builder';
    if (explicitFile && explicitFile.format !== selectedFormat) {
      throw new Error('The file extension must match the selected project format.');
    }
    const currentPath = selectedFormat === 'builder' && file?.format === 'builder' ? file.path : null;
    const target = path ?? currentPath;
    const replace = overwrite ?? (path === undefined && Boolean(target));
    requireUnusedSavePath(target, activeProject);
    if (selectedFormat === 'builder') return writeProject(activeProject, target, replace);
    const { saved, blockCount } = await writeStructure(build, path ?? null, selectedFormat, overwrite ?? false, { fileName: projectExportName() });
    return { ...saved, blockCount };
  });
}

function updateCatalog() {
  const active = [...packs.values()].filter(pack => pack.data).map(pack => pack.data!);
  const version = [...packs.values()].findLast(pack => pack.kind === 'jar' && pack.data?.minecraftVersion)?.data?.minecraftVersion ?? null;
  if (version !== officialVersion) {
    officialVersion = version;
    officialLocales = [];
    officialLanguages = new Map();
  }
  catalog = new BlockCatalog(active, appSettings.locale, officialLanguages);
  modelPreview.setCatalog();
  chooseBrush(brush && catalog.blocks.has(brush.name) ? brush : null, false, brushEntity);
  renderSelectionState(build.selected, true);
  updateBlockEntityOptions();
  viewport?.setCatalog(catalog);
  const selectedModId = paletteFiltersView.get().modId;
  renderModIds();
  if (paletteFiltersView.get().modId !== selectedModId) resetPalette();
  else renderPalette(false);
  renderLanguages();
  void loadOfficialLanguage();
}

function renderModIds() {
  const selected = paletteFiltersView.get().modId;
  const ids = catalog.namespaces;
  const modId = ids.includes(selected) ? selected : '';
  paletteFiltersView.patch({ modIds: ids, modId });
}

function renderLanguages() {
  const { locale } = appSettings;
  const preferred = [DEFAULT_LOCALE, ENGLISH_LOCALE];
  const others = [...new Set([...officialLocales, ...catalog.languages.keys(), locale])]
    .filter(code => !preferred.includes(code))
    .map(code => ({ value: code, text: localeName(code) }))
    .sort((a, b) => a.text.localeCompare(b.text));
  const options = [...preferred.map(code => ({ value: code, text: localeName(code) })), ...others];
  languageView.set({ locale, options, busy: languageRequests.has(`${officialVersion}/${locale}`) });

}

function updateNames() {
  catalog.setLocale(appSettings.locale);
  renderSelectedBlock(inspectedSelection);
  renderPalette(false);
  renderLanguages();
}

async function loadOfficialLanguage() {
  if (!desktop || !officialVersion) return;
  const version = officialVersion;
  const code = appSettings.locale;
  if (officialLanguages.has(code)) return;
  const key = `${version}/${code}`;
  if (languageRequests.has(key)) return;
  languageRequests.add(key);
  languageView.patch({ busy: true });
  try {
    const result = await minecraftTranslations(version, code);
    if (version !== officialVersion) return;
    if (result.locales.length) officialLocales = result.locales;
    if (!result.unavailable) officialLanguages.set(code, new Map(Object.entries(result.labels)));
    if (code === appSettings.locale) updateNames();
    else renderLanguages();
  } catch (error) {
    console.warn('Minecraft translations unavailable', error);
  } finally {
    languageRequests.delete(key);
    languageView.patch({ busy: languageRequests.has(`${officialVersion}/${appSettings.locale}`) });
  }
}

function renderPacks() {
  packsView.patch({ packs: [...packs.values()].reverse(), busy: packBusy, onOrder: savePackOrder, onReload: reloadPack, onRemove: removePack });
}

function removePack(pack: PackInfo) {
  return packAction(async () => {
    await packsOnDisk.remove(pack.id);
    packs.delete(pack.id);
    updateCatalog();
    status(`已移除 ${pack.name}`);
  });
}

let packToast: ReturnType<typeof runningTask> | null = null;

function showPackProgress(progress: PackProgressView | null) {
  packProgressView.set(progress ? { ...progress } : null);
  // 右下角的持续任务通知与面板内进度同步，主窗口被遮挡时也能看到进展。
  if (progress) {
    packToast ??= runningTask('正在处理资源包');
    packToast.update({ stage: progress.stage, name: progress.name || '资源包', ratio: progress.total ? (progress.completed! + (progress.files ? progress.processed! / progress.files : 0)) / progress.total : null });
  } else {
    packToast?.close();
    packToast = null;
  }
}

async function loadPack(pack: PackInfo, total: number, completed: number) {
  const progress = { total, completed, name: pack.name };
  showPackProgress({ ...progress, stage: '读取文件' });
  try {
    pack.data = await loadArchive(await packsOnDisk.read(pack.id), ({ stage, processed, total: files }) => {
      showPackProgress({ ...progress, stage: stage === 'unpack' ? '解压资源' : '索引文件', processed, files });
    });
    delete pack.error;
  } catch (error) {
    pack.error = errorMessage(error);
  }
}

function packAction<T>(action: () => T, { refreshList = renderPacks, propagateError = false }: { refreshList?: () => void; propagateError?: boolean } = {}): Promise<Awaited<T> | undefined> {
  const pending = packQueue.then(() => runPackAction(action, refreshList, propagateError));
  packQueue = pending.catch(error => {
    if (!propagateError) handleError(error);
  });
  return pending;
}

async function runPackAction<T>(action: () => T, refreshList: () => void, propagateError: boolean): Promise<Awaited<T> | undefined> {
  packBusy = true;
  setBusy(true);
  packsView.patch({ error: '' });
  renderPacks();
  try { return await action(); }
  catch (error) {
    if (propagateError) throw error;
    packsView.patch({ error: errorMessage(error) });
    if (!byId<HTMLDialogElement>('pack-dialog').open) handleError(error);
  } finally {
    packBusy = false;
    setBusy(false);
    showPackProgress(null);
    refreshList();
  }
}

function reloadPack(id: string) {
  return packAction(async () => {
    const pack = packs.get(id);
    if (!pack) return;
    await loadPack(pack, 1, 0);
    if (pack.error) {
      status(`重新加载 ${pack.name} 失败`);
      return;
    }
    showPackProgress({ total: 1, completed: 1, name: pack.name, stage: '更新方块库' });
    updateCatalog();
    status(`已重新加载 ${pack.name}`);
  }, { refreshList: () => {
    flushSync(renderPacks);
    if (byId<HTMLDialogElement>('pack-dialog').open) {
      packList.querySelector<HTMLElement>(`[data-pack-id="${CSS.escape(id)}"] .pack-reload`)?.focus({ preventScroll: true });
    }
  } });
}

function savePackOrder(displayOrder: string[], movedId?: string) {
  return packAction(async () => {
    if (displayOrder.length !== packs.size || displayOrder.some(id => !packs.has(id))) return;
    const ids = [...displayOrder].reverse();
    await packsOnDisk.setOrder(ids);
    packs = new Map(ids.map(id => [id, packs.get(id)!]));
    updateCatalog();
    status(`已调整 ${packs.get(movedId!)!.name} 的加载顺序`);
  }, { refreshList: () => {
    flushSync(renderPacks);
    if (byId<HTMLDialogElement>('pack-dialog').open) {
      packList.querySelector<HTMLElement>(`[data-pack-id="${CSS.escape(movedId!)}"] .pack-handle`)?.focus({ preventScroll: true });
    }
  } });
}

async function importPack(path: string | File, total: number, completed: number, name: string) {
  showPackProgress({ total, completed, name, stage: '添加资源包' });
  const pack = await packsOnDisk.import(path as string) as PackInfo;
  packs.set(pack.id, pack);
  await loadPack(pack, total, completed);
  if (pack.error) throw new Error(pack.error);
  return pack;
}

async function importPacks(paths: (string | File)[]) {
  if (!paths.length) return [];
  const failures: string[] = [];
  const total = paths.length;
  const imported: PackInfo[] = [];
  const previousPackCount = packs.size;
  for (const [completed, path] of paths.entries()) {
    const filename = typeof path === 'string' ? fileInfo(path).filename : path.name;
    try {
      imported.push(await importPack(path, total, completed, filename));
    } catch (error) {
      failures.push(`${filename} · ${errorMessage(error)}`);
    }
  }
  if (packs.size !== previousPackCount) {
    showPackProgress({ total, completed: total, stage: '更新方块库' });
    try {
      await packsOnDisk.setOrder([...packs.keys()]);
    } catch (error) {
      failures.push('保存资源包顺序失败。' + errorMessage(error));
    }
    if (imported.length) updateCatalog();
  }
  status(`已加载 ${imported.length} / ${total} 个资源包`);
  if (failures.length) throw new Error(failures.join('\n'));
  return imported;
}

function requireMcpPackImport() {
  if (mcpAccess !== 'read_write' || !allowMcpPackImport) {
    throw new Error('Resource pack import is disabled. Enable it in the editor’s MCP settings.');
  }
}

function importMcpResourcePack({ path }: { path: string }) {
  requireMcpPackImport();
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) {
    throw new Error('Provide an absolute resource pack path.');
  }
  return packAction(async () => {
    requireMcpPackImport();
    showPackProgress({ total: 1, name: fileInfo(path).filename, stage: '读取文件' });
    requireMcpPackImport();
    const [{ id, name, kind, data }] = await importPacks([path]);
    return { id, name, kind, blockStateCount: data!.states.size };
  }, { propagateError: true });
}

async function loadPacks() {
  if (!desktop) return;
  await packAction(async () => {
    showPackProgress({ stage: '查找资源包' });
    for (const pack of await packsOnDisk.list()) packs.set(pack.id, pack);
    renderPacks();
    let completed = 0;
    for (const pack of packs.values()) {
      await loadPack(pack, packs.size, completed++);
    }
    if (packs.size) showPackProgress({ total: packs.size, completed, stage: '更新方块库' });
    updateCatalog();
    const failed = [...packs.values()].filter(pack => pack.error).length;
    if (failed) status(`${failed} 个资源包未能加载`);
  });
}

function readAppSettings(): AppSettings {
  let saved: { locale?: unknown; blockLimit?: unknown; minecraftVersion?: unknown } | undefined;
  try { saved = JSON.parse(localStorage.getItem(APP_SETTINGS_KEY)!); }
  catch { /* Invalid saved preferences fall back to their defaults. */ }
  const locale = normalizeLocale(saved?.locale) ?? normalizeLocale(localStorage.getItem(LOCALE_KEY)) ?? DEFAULT_LOCALE;
  const limit = saved?.blockLimit;
  const blockLimit = typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0 ? limit : DEFAULT_BLOCK_LIMIT;
  const version = saved?.minecraftVersion;
  const minecraftVersion = dataVersionFor(typeof version === 'string' ? version : '') === undefined ? '' : String(version);
  return { locale, blockLimit, minecraftVersion };
}

function saveAppSettings(next: AppSettings) {
  localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(next));
  const previous = appSettings;
  appSettings = next;
  if (next.blockLimit !== previous.blockLimit) {
    for (const { scene } of projectTabs) scene.blockLimit = next.blockLimit;
    updateSceneLimit();
  }
  if (next.locale !== previous.locale) {
    updateNames();
    void loadOfficialLanguage();
  }
}

/** 引导的本地状态：看过没有、要不要每次启动都自动弹。 */
function readOnboarding(): { seen: boolean; auto: boolean } {
  try {
    const saved = JSON.parse(localStorage.getItem(ONBOARDING_KEY)!) as { seen?: unknown; auto?: unknown } | null;
    return { seen: saved?.seen === true, auto: saved?.auto === true };
  } catch {
    return { seen: false, auto: false };
  }
}

function saveOnboarding(next: { seen: boolean; auto: boolean }) {
  onboarding = next;
  try { localStorage.setItem(ONBOARDING_KEY, JSON.stringify(next)); }
  catch (error) { handleError(error); }
}

/** 开始引导；从偏好设置进来时先把设置对话框让开。 */
function startOnboarding() {
  const open = () => onboardingView.set({ ...onboardingView.get(), open: true, step: 0 });
  const dialog = byId<HTMLDialogElement>('app-settings-dialog');
  if (!dialog.open) { open(); return; }
  // 原生对话框在顶层，退出动画没播完之前引导会被压住，等它真正关掉再开始。
  closeDialog(dialog);
  dialog.addEventListener('close', open, { once: true });
}

/** 编辑器设置改动即时生效；保存失败时提示并把面板刷新回真实值。 */
function commitAppSettings(patch: Partial<AppSettings>) {
  try {
    saveAppSettings({ ...appSettings, ...patch });
    status('已应用设置');
  } catch (error) {
    handleError(error);
  } finally { editorSettingsView.set({ ...appSettings }); }
}

function projectSettings() {
  const version = minecraftVersionFor(build.dataVersion);
  flushSync(() => projectDialogView.set({ name: build.name, version, dataVersion: build.dataVersion, seed: build.seed, revision: (projectDialogView.get()?.revision ?? 0) + 1 }));
  openDialog(byId<HTMLDialogElement>('project-dialog'));
}

async function openDroppedFiles(files: (string | File)[]) {
  const archives: (string | File)[] = [];
  const structures: (string | File)[] = [];
  const unsupported: string[] = [];
  for (const file of files) {
    const { filename, extension } = fileInfo(desktop ? file as string : (file as File).name);
    if (PROJECT_FORMATS.includes(extension)) structures.push(file);
    else if (desktop && PACK_ARCHIVE_FORMATS.includes(extension)) archives.push(file);
    else unsupported.push(filename);
  }
  if (archives.length) await packAction(() => importPacks(archives));
  if (structures.length && await openEditorProjects(() => structures)) {
    closeDialog(byId<HTMLDialogElement>('pack-dialog'));
    closeDialog(byId<HTMLDialogElement>('project-dialog'));
  }
  if (unsupported.length) {
    const formats = desktop ? '支持 Builder 工程、ZIP、JAR、NBT、Litematic 和 MCStructure。' : '支持 Builder 工程、NBT 和 Litematic。';
    handleError(new Error(`无法处理 ${unsupported.join('、')}。${formats}`));
  }
}

async function registerFileDrop() {
  const hint = byId<PopoverElement>('file-drop-hint');
  const formats = PROJECT_FORMATS.map(format => '.' + format).join(' / ');
  byId('file-drop-formats').textContent = desktop ? '.zip / .jar · ' + formats : formats;
  let queue: Promise<unknown> = Promise.resolve();
  const drop = (files: (string | File)[]) => {
    hint.hidePopover();
    if (files.length) queue = queue.then(() => openDroppedFiles(files)).catch(handleError);
  };
  if (desktop) {
    await getCurrentWindow().onDragDropEvent(({ payload }) => {
      if (payload.type === 'enter') hint.showPopover();
      if (payload.type === 'leave') hint.hidePopover();
      if (payload.type === 'drop') drop(payload.paths);
    });
    return;
  }
  window.addEventListener('dragover', event => {
    if (!event.dataTransfer!.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer!.dropEffect = 'copy';
    hint.showPopover();
  });
  window.addEventListener('dragleave', event => {
    if (!event.relatedTarget) hint.hidePopover();
  });
  window.addEventListener('drop', event => {
    if (!event.dataTransfer!.types.includes('Files')) return;
    event.preventDefault();
    drop([...event.dataTransfer!.files]);
  });
}

brushPopover.addEventListener('beforetoggle', event => {
  if (event.newState !== 'closed') return;
  brushPopoverTile = undefined;
  refreshPaletteBrush();
});
byId('close-brush-popover').addEventListener('click', () => brushPopover.hidePopover());
paletteScroll.addEventListener('scroll', positionBrushPopover);
window.addEventListener('resize', positionBrushPopover);

byId<HTMLInputElement>('work-layer').addEventListener('change', event => {
  const input = event.target as HTMLInputElement;
  if (!input.checkValidity() || !Number.isInteger(input.valueAsNumber)) {
    input.value = String(viewport?.layer ?? 0);
    handleError(new Error('工作层需要整数 Y 坐标。'));
    return;
  }
  viewport?.setLayer(input.valueAsNumber);
});
setAction('project-update', (name, version, seed) => {
  try {
    build.setMetadata(name, dataVersionFor(version) ?? Number(version), seed);
    closeDialog(byId<HTMLDialogElement>('project-dialog'));
  } catch (error) {
    handleError(error);
  }
});
editorSettingsView.set({ ...appSettings });
setAction('editor-settings', commitAppSettings);
function showPreferences(category = preferencesView.get().category) {
  openDialog(byId<HTMLDialogElement>('app-settings-dialog'));
  preferencesView.patch({ category, open: true, revision: (preferencesView.get().revision ?? 0) + 1 });
}
bindDialogs();

setAction('project-new', () => projectAction(() => newProject()));
setAction('project-open', () => openEditorProjects(chooseStructureFiles));
setAction('project-save', () => projectAction(() => saveCurrentProject()));
setAction('project-save-as', () => projectAction(() => saveCurrentProjectAs()));
setAction('project-close', () => closeProjectTab(activeProject));
setAction('project-settings', projectSettings);
function editVersions<T>(scene: BuildScene, action: (scene: BuildScene) => T) {
  return projectAction(async () => {
    if (scene !== build) throw new Error('当前项目已切换，请重新打开版本管理。');
    if (recording || replayView.get().locked) throw new Error('请先结束录制或回放。');
    const result = await action(scene);
    updateScene();
    return result;
  });
}

setAction('project-versions', () => {
  build.assertIdle();
  const project = activeProject;
  const scene = project.scene;
  flushSync(() => versionDialogView.set({
    scene, revision: scene.revision, dirty: isProjectDirty(project),
    run: action => editVersions(scene, action),
    save: () => projectAction(() => saveCurrentProject(project)),
  }));
  openDialog(byId<HTMLDialogElement>('versions-dialog'));
});
setAction('app-settings', category => showPreferences(category));
setAction('scene-settings', projectSettings);
setAction('search-blocks', () => paletteSearch.focus());
setAction('export', exportCurrentStructure);
setAction('paste-selection', () => toggleTool('paste'));
document.addEventListener('click', event => {
  const target = event.target as Node;
  if (brushPopoverTile && !brushPopover.contains(target) && !brushPopoverTile.contains(target)) {
    brushPopover.hidePopover();
  }
});
setAction('undo', () => applyHistory('undo'));
setAction('redo', () => applyHistory('redo'));
setAction('record-edits', () => recording ? stopRecording() : startRecording());
setAction('replay-edits', togglePlayback);
setAction('copy-selection', copySelection);
setAction('frame', () => frame());
setAction('export-image', saveViewportImage);
setAction('select-all', () => { toggleTool('select'); build.select(build.blocks.keys()); });
setAction('delete-selection', async () => { if (await editScene(scene => scene.removeSelection())) status('已删除选区'); });
setAction('pack-manager', () => { renderPacks(); openDialog(byId<HTMLDialogElement>('pack-dialog')); });
setAction('pack-import', type => packAction(async () => {
  await importPacks(await packsOnDisk.choose(type));
}));
setAction('help', () => showPreferences('shortcuts'));
setAction('onboarding-start', startOnboarding);
setAction('onboarding-finish', () => {
  saveOnboarding({ ...onboarding, seen: true });
  onboardingView.set({ ...onboardingView.get(), open: false, step: 0 });
});
setAction('onboarding-auto', (auto: boolean) => {
  saveOnboarding({ ...onboarding, auto });
  onboardingView.set({ ...onboardingView.get(), auto });
  status(auto ? '下次启动时会显示引导。' : '下次启动时不再显示引导。');
});
setAction('block-language', locale => commitAppSettings({ locale }));
setAction('transform', transform => editScene(scene => scene.transform(transform)));
setAction('tool', toggleTool);
setAction('preset', preset => { viewport?.rotateToPreset(preset); focusPreset = preset; });
setAction('projection', setProjection);
setAction('axis-view', view => frame(view, viewport?.projection));
setAction('grid-toggle', () => viewportView.patch({ grid: viewport?.toggleGrid() ?? false }));
setAction('site-plan-toggle', () => viewportView.patch({ sitePlan: viewport?.toggleSitePlan() ?? false }));
setAction('section-toggle', () => {
  if (!viewport) throw new Error('三维视图不可用。');
  const state = viewport.sectionState();
  if (state.enabled) {
    viewport.setSection({ enabled: false });
    status('已关闭剖切平面');
    return;
  }
  // 打开时先把剖面落在建筑中心，一打开就能看见内部。
  viewport.setSection({ enabled: true, anchor: sectionCenter() });
  status('剖切平面已开启 · 拖动箭头移动剖面，拖动圆球旋转');
});
setAction('section-set', patch => {
  if (!viewport) throw new Error('三维视图不可用。');
  viewport.setSection(patch);
});
setAction('section-flip', () => {
  if (!viewport) throw new Error('三维视图不可用。');
  const state = viewport.sectionState();
  const hidePositive = !state.hidePositive;
  viewport.setSection({ hidePositive });
  status(`已改为隐藏${sectionHiddenSide({ ...state, hidePositive })}一侧`);
});
setAction('section-preset', preset => {
  if (!viewport) throw new Error('三维视图不可用。');
  const angles: Record<string, [number, number]> = { horizontal: [0, 90], x: [90, 0], z: [0, 0] };
  const angle = angles[preset];
  if (!angle) throw new Error('未知的剖切朝向。');
  // 只改朝向，剖面仍绕着锚点转，切口留在建筑里。
  viewport.setSection({ azimuth: angle[0], elevation: angle[1] });
});
setAction('section-center', () => {
  if (!viewport) throw new Error('三维视图不可用。');
  viewport.setSection({ anchor: sectionCenter() });
  status('剖面已移到建筑中心');
});

function renderMcp() {
  const online = Boolean(mcp.url && !mcp.error);
  const accessMode = mcpAccessModes[mcpAccess];
  const stateLabel = online ? accessMode.label : mcp.error ? '不可用' : '启动中';
  const description = mcp.error || (online ? 'MCP 服务正在监听本机连接。' : '正在启动 MCP 服务…');
  const state = online && mcpAccess === 'disabled' ? 'offline' : mcp.error ? 'unreachable' : online ? 'online' : 'connecting';
  mcpView.patch({
    url: mcp.url, port: mcp.port, limits: mcp.limits, access: mcpAccess, accessNote: accessMode.note,
    online, state, description, statusLabel: `MCP ${stateLabel}`, allowPackImport: allowMcpPackImport, busy: mcpSettingsBusy,
  });
}

function receiveMcpStatus(current: McpStatus) {
  mcp = current;
  mcpAccess = current.access ?? mcpAccess;
  allowMcpPackImport = current.allowPackImport ?? allowMcpPackImport;
}

async function applyMcpSettings(update: { port?: number; access?: McpAccess; allowPackImport?: boolean; limits?: unknown }) {
  if (mcpSettingsBusy) return;
  const previousPort = mcp.port;
  mcpSettingsBusy = true;
  mcpView.patch({ feedback: null, revision: mcpView.get().revision + 1 });
  renderMcp();
  let feedback: { message: string; error?: boolean } | undefined;
  try {
    if (desktop) receiveMcpStatus(await configureMcp(update));
    else {
      if (update.access !== undefined) {
        localStorage.setItem(MCP_ACCESS_KEY, update.access);
        mcpAccess = update.access;
      }
      allowMcpPackImport = mcpAccess === 'read_write' && (update.allowPackImport ?? allowMcpPackImport);
    }
    if (update.port !== undefined) feedback = { message: previousPort === mcp.port ? '端口已应用。' : '端口已切换，请用新地址重新连接 MCP 客户端。' };
    if (update.limits !== undefined) feedback = { message: 'MCP 调用限制已应用。' };
  } catch (error) {
    feedback = { message: errorMessage(error), error: true };
  } finally {
    mcpSettingsBusy = false;
    mcpView.patch({ feedback });
    renderMcp();
  }
}

setAction('mcp-settings', applyMcpSettings);
setAction('mcp-statusbar', () => showPreferences('mcp'));

async function loadLibraryAssets() {
  try {
    libraryAssets = await assetsOnDisk.list();
  } catch (error) {
    console.error('加载全局建筑资产库失败', error);
    libraryAssets = [];
  }
  renderAssets();
}

async function saveLibraryAssetEntry(asset: ArchitecturalAsset, overwrite: boolean): Promise<string> {
  const stored = parseAsset(asset);
  const savedPath = await assetsOnDisk.save(stored, overwrite);
  const idx = libraryAssets.findIndex(item => item.id === stored.id);
  if (idx >= 0) libraryAssets = [...libraryAssets.slice(0, idx), stored, ...libraryAssets.slice(idx + 1)];
  else libraryAssets = [...libraryAssets, stored];
  renderAssets();
  return savedPath;
}

async function deleteLibraryAssetEntry(id: string): Promise<boolean> {
  const deleted = await assetsOnDisk.remove(id);
  if (deleted) {
    libraryAssets = libraryAssets.filter(item => item.id !== id);
    renderAssets();
  }
  return deleted;
}

async function importAssetFromPath(path: string): Promise<{ kind: 'asset'; asset: ArchitecturalAsset } | { kind: 'structure'; project: Project }> {
  const { extension } = fileInfo(path);
  if (extension === 'json') {
    const raw = JSON.parse(await assetsOnDisk.readFile(path));
    return { kind: 'asset', asset: parseAsset(raw) };
  }
  if (PROJECT_FORMATS.includes(extension)) {
    const opened = await readProjectFile(path, undefined, appSettings.blockLimit);
    return {
      kind: 'structure',
      project: {
        version: 1,
        name: opened.scene.name,
        dataVersion: opened.scene.dataVersion,
        seed: opened.scene.seed,
        blocks: [...opened.scene.blocks.values()],
      },
    };
  }
  throw new Error(`不支持的资产文件格式 .${extension || '未知'}。支持 .json、.nbt、.litematic、.mcstructure 和 .builder。`);
}

function uniquePartId(model: BimModel, base: string | undefined): string | undefined {
  if (!base) return undefined;
  if (!model.parts.has(base)) return base;
  const stem = base.replace(/_\d+$/, '');
  let n = 2;
  while (model.parts.has(`${stem}_${n}`)) n++;
  return `${stem}_${n}`;
}

async function applyBimPlan(scene: BuildScene, plan: ReturnType<typeof planProcedure>, nextDesign: BuildScene['design']) {
  if (plan.blockEntities.size > 0) {
    return scene.setBlocks(
      plan.entries.map(([x, y, z, state]) => {
        const entity = plan.blockEntities.get(`${x},${y},${z}`);
        return entity !== undefined ? { pos: [x, y, z], state, blockEntity: entity } : { pos: [x, y, z], state };
      }),
      state => catalog.state(state as BlockState),
      nextDesign,
    );
  }
  return scene.setBlockTuples(plan.entries, state => catalog.state(state), nextDesign);
}

setAction('asset-place', async (payload: {
  ref: string;
  kind: 'component' | 'assembly';
  id?: string;
  at?: [number, number, number];
  facing?: Facing;
  mirror?: MirrorMode;
  params?: Record<string, unknown>;
  materialMap?: Record<string, string>;
}) => {
  try {
    await editScene(async scene => {
      const workingModel = modelOf(scene).copy();
      const id = uniquePartId(workingModel, payload.id);
      const step: Record<string, unknown> = {
        [payload.kind]: payload.ref,
        ...(id ? { id } : {}),
        ...(payload.at ? { at: payload.at } : {}),
        ...(payload.facing ? { facing: payload.facing } : {}),
        ...(payload.mirror && payload.mirror !== 'none' ? { mirror: payload.mirror } : {}),
        ...(payload.params && Object.keys(payload.params).length ? { params: payload.params } : {}),
        ...(payload.materialMap && Object.keys(payload.materialMap).length ? { material_map: payload.materialMap } : {}),
      };
      const procedure = { steps: [step] };
      const plan = planProcedure(procedure, {
        model: workingModel,
        scene,
        catalog,
        sitePlan: sitePlanOf(scene),
        assets: assetRegistry(scene),
      });
      plan.commit();
      const procedures = [...(scene.design.procedures ?? []), structuredClone({ procedure })];
      const changes = await applyBimPlan(scene, plan, { ...scene.design, model: workingModel, procedures });
      status(`已放置 ${id ?? payload.ref}（更新 ${changes.toLocaleString()} 个方块）`);
    });
  } catch (error) { handleError(error); }
});

setAction('asset-capture', async (payload: {
  id: string;
  name?: string;
  description?: string;
  source: 'selection' | 'scene' | 'parts';
  parts?: string[];
  scope: 'library' | 'project';
  anchorMode?: 'min' | 'center_bottom';
}) => {
  try {
    const asset = captureVoxelAsset(build, {
      id: payload.id,
      name: payload.name,
      description: payload.description,
      source: payload.source,
      parts: payload.parts,
      anchorMode: payload.anchorMode,
    });
    if (payload.scope === 'project') {
      await editScene(scene => saveProjectAsset(scene, asset, true));
      status(`已将资产「${asset.name}」保存到当前项目`);
    } else {
      await saveLibraryAssetEntry(asset, true);
      status(`已将资产「${asset.name}」保存到全局资产库`);
    }
  } catch (error) { handleError(error); }
});

setAction('asset-copy', async (payload: { sourceRef: string; scope: 'library' | 'project'; id?: string }) => {
  try {
    const found = assetRegistry().get(payload.sourceRef);
    if (!found) throw new Error(`找不到资产「${payload.sourceRef}」。`);
    const cloned = parseAsset({ ...structuredClone(found.asset), id: payload.id ?? found.asset.id });
    if (payload.scope === 'project') {
      await editScene(scene => saveProjectAsset(scene, cloned, true));
      status(`已复制到当前项目：${cloned.name}`);
    } else {
      await saveLibraryAssetEntry(cloned, true);
      status(`已保存到全局资产库：${cloned.name}`);
    }
  } catch (error) { handleError(error); }
});

setAction('asset-delete', async (payload: { id: string; scope: AssetSource }) => {
  try {
    if (payload.scope === 'project') {
      await editScene(scene => deleteProjectAsset(scene, payload.id));
      status(`已从当前项目删除资产「${payload.id}」`);
    } else if (payload.scope === 'library') {
      await deleteLibraryAssetEntry(payload.id);
      status(`已从全局资产库删除资产「${payload.id}」`);
    }
  } catch (error) { handleError(error); }
});

setAction('asset-import', async () => {
  try {
    const files = await assetsOnDisk.chooseImportFiles();
    if (!files.length) return;
    let importedCount = 0;
    for (const file of files) {
      let asset: ArchitecturalAsset;
      if (typeof file === 'string') {
        const loaded = await importAssetFromPath(file);
        if (loaded.kind === 'asset') asset = loaded.asset;
        else {
          const fallbackId = loaded.project.name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'imported_asset';
          asset = voxelAssetFromProject(loaded.project, { id: fallbackId, name: loaded.project.name });
        }
      } else {
        const { extension } = fileInfo(file.name);
        if (extension === 'json') {
          asset = parseAsset(JSON.parse(await file.text()));
        } else if (PROJECT_FORMATS.includes(extension)) {
          const opened = await readBrowserProjectFile(file, undefined, appSettings.blockLimit);
          const fallbackId = opened.scene.name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'imported_asset';
          asset = voxelAssetFromProject({
            version: 1,
            name: opened.scene.name,
            dataVersion: opened.scene.dataVersion,
            seed: opened.scene.seed,
            blocks: [...opened.scene.blocks.values()],
          }, { id: fallbackId, name: opened.scene.name });
        } else {
          throw new Error(`不支持的资产文件格式：${file.name}`);
        }
      }
      await saveLibraryAssetEntry(asset, true);
      importedCount++;
    }
    status(`已导入 ${importedCount} 个建筑资产到全局资产库`);
  } catch (error) { handleError(error); }
});

setAction('asset-export', async (ref: string) => {
  try {
    const found = assetRegistry().get(ref);
    if (!found) throw new Error(`找不到资产「${ref}」。`);
    const path = await assetsOnDisk.chooseExportPath(found.asset.id);
    if (desktop && !path) return;
    const saved = await assetsOnDisk.writeFile(found.asset, path, true);
    status(`已导出资产：${saved.path}`);
  } catch (error) { handleError(error); }
});

setAction('model-select-part', (partId: string) => {
  const model = modelOf(build);
  if (!model.parts.has(partId)) return;
  const keys: string[] = [];
  for (const id of model.descendantIds(partId)) {
    const part = model.parts.get(id);
    if (!part) continue;
    for (const key of part.at.keys()) {
      const first = key.indexOf(',');
      const second = key.indexOf(',', first + 1);
      const x = Number(key.slice(0, first)), y = Number(key.slice(first + 1, second)), z = Number(key.slice(second + 1));
      if (build.blocks.stateAt(x, y, z)) keys.push(key);
    }
  }
  build.select(keys);
  status(`已选中模型部件「${partId}」（${keys.length.toLocaleString()} 个方块）`);
});

setAction('model-update-part', async (payload: {
  part: string;
  at?: [number, number, number];
  facing?: Facing;
  mirror?: MirrorMode;
  params?: Record<string, unknown>;
  materialMap?: Record<string, string>;
}) => {
  try {
    await editScene(async scene => {
      const workingModel = modelOf(scene).copy();
      const plan = planPartUpdate(
        payload.part,
        {
          at: payload.at,
          facing: payload.facing,
          mirror: payload.mirror,
          params: payload.params,
          material_map: payload.materialMap,
        },
        {
          model: workingModel,
          scene,
          catalog,
          sitePlan: sitePlanOf(scene),
          assets: assetRegistry(scene),
        },
      );
      plan.commit();
      const changes = await applyBimPlan(scene, plan, { ...scene.design, model: workingModel });
      status(`已更新构件「${payload.part}」（变更 ${changes.toLocaleString()} 个方块）`);
    });
  } catch (error) { handleError(error); }
});

setAction('model-remove-part', async (partId: string) => {
  try {
    await editScene(async scene => {
      const model = modelOf(scene);
      if (!model.parts.has(partId)) return;
      const expanded = new Set(model.descendantIds(partId));
      const entries: [number, number, number, BlockState | null][] = [];
      for (const [key, state] of model.restoresFor([partId])) {
        const first = key.indexOf(',');
        const second = key.indexOf(',', first + 1);
        const x = Number(key.slice(0, first)), y = Number(key.slice(first + 1, second)), z = Number(key.slice(second + 1));
        const current = scene.blocks.stateAt(x, y, z) ?? null;
        if (!sameState(current, state)) entries.push([x, y, z, state]);
      }
      let updated: BimModel;
      if (expanded.size === model.parts.size) {
        updated = new BimModel();
        updated.levels = new Map(model.levels);
        updated.axes = new Map(model.axes);
      } else {
        updated = model.copy();
        updated.release(partId);
      }
      const changes = await scene.setBlockTuples(entries, state => catalog.state(state), { ...scene.design, model: updated });
      status(`已拆除「${partId}」（恢复 ${changes.toLocaleString()} 个方块）`);
    });
  } catch (error) { handleError(error); }
});

const menuShortcuts: Record<string, string> = {
  n: 'project-new', o: 'project-open', s: 'project-save', w: 'project-close', ',': 'app-settings',
  'shift+e': 'export-menu-button', 'shift+s': 'export-menu-button', 'shift+m': 'mcp-statusbar', 'shift+p': 'pack-manager',
};
const clipboardShortcuts: Record<string, string> = { c: 'copy-selection', v: 'paste-selection' };

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return;
  // 引导期间按键归引导自己管，别顺手切工具或撤销。
  if (onboardingView.get().open) return;
  const target = event.target as HTMLElement | null;
  const editing = target!.isContentEditable || target!.matches?.('input, select, textarea');
  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && !event.altKey) {
    const chord = event.shiftKey ? 'shift+' + key : key;
    if (Object.hasOwn(menuShortcuts, chord)) {
      const command = menuShortcuts[chord];
      event.preventDefault();
      if (!event.repeat) {
        if (command !== 'export-menu-button') headerMenus.close(true);
        if (command === 'export-menu-button') byId(command).click();
        else actionsView.get()[command]?.();
      }
      return;
    }
    if (replayViewLocked()) return;
    if (!editing && Object.hasOwn(clipboardShortcuts, chord)) {
      const scene = sceneView.get();
      if ((chord === 'c' ? !scene.selectionCount : !viewport || !scene.hasClipboard) || (chord === 'c' && window.getSelection()?.isCollapsed === false)) return;
      event.preventDefault();
      headerMenus.close(true);
      if (!event.repeat) actionsView.get()[clipboardShortcuts[chord]]?.();
    } else if ((!editing || target!.matches?.('#selection-state-fields select')) && ['z', 'shift+z', 'y'].includes(chord)) {
      event.preventDefault();
      headerMenus.close(true);
      if (chord === 'z' ? sceneView.get().canUndo : sceneView.get().canRedo) actionsView.get()[chord === 'z' ? 'undo' : 'redo']?.();
    } else if (!editing && chord === 'a') {
      event.preventDefault();
      headerMenus.close(true);
      actionsView.get()['select-all']?.();
    }
    return;
  }
  if (key === 'f1' && !event.altKey) {
    event.preventDefault();
    headerMenus.close(true);
    if (!event.repeat) actionsView.get()['help']?.();
    return;
  }
  if (key === 'escape' && !event.altKey && !event.repeat) {
    if (headerMenus.close(true)) {
      event.preventDefault();
    } else if (replayViewLocked()) {
      event.preventDefault();
      togglePlayback();
    } else if (brushPopover.matches(':popover-open')) {
      event.preventDefault();
      brushPopover.hidePopover();
    } else if (tool === 'paste') {
      toggleTool('select');
    } else if (!editing && !build.editing) {
      firstCorner = null;
      build.select([]);
      status(tools[tool]);
    }
    return;
  }
  if (replayViewLocked() || editing || event.altKey) return;
  const shortcut: Record<string, ToolId> = { v: 'select', p: 'place', r: 'replace', e: 'erase', b: 'box', g: 'fill', i: 'pick' };
  if (Object.hasOwn(shortcut, key) || ['f', 'x', 'delete', '/'].includes(key)) headerMenus.close(true);
  if (shortcut[key]) toggleTool(shortcut[key]);
  if (key === 'f') frame();
  if (key === 'x') actionsView.get()['section-toggle']?.();
  if (key === 'delete' && !build.editing && build.selection.size) actionsView.get()['delete-selection']?.();
  if (key === '/') { event.preventDefault(); actionsView.get()['search-blocks']?.(); }
});

let compassOrientation: Quaternion | undefined;
try {
  viewport = new Viewport(byId('viewport'), build, catalog, {
    click: clickScene,
    hover,
    fps: rate => {
      const label = `${rate} FPS`;
      fpsView.set(label);
    },
    orientation: quaternion => {
      if (compassOrientation?.equals(quaternion)) return;
      compassOrientation = quaternion.clone();
      drawCompass(compass, quaternion, compassEndpoints);
    },
    section: state => {
      sectionView.set(state);
      viewportView.patch({ section: state.enabled });
    },
  });
  viewportView.patch({ ready: true });
} catch (error) {
  viewportView.patch({ error: `无法启动 WebGL 2。${errorMessage(error)}` });
  console.error(error);
}
applyAppearance();
subscribeAppearance(() => viewport?.setTheme());
observeScene();
renderProjectTabs();
updateReplayControls();
updateScene();
renderPalette();
renderLanguages();
renderPacks();
renderMcp();

// 首帧界面已排版完成，撤掉加载层（字体就位后再揭幕，避免字重跳动）。
void revealWhenReady().then(() => {
  // 首次启动：走一遍界面引导，把编辑器与 MCP 的用法讲清楚。
  if (!onboarding.seen || onboarding.auto) {
    setTimeout(startOnboarding, 420);
  }
});

await guardWindowClose().catch(handleError);
const restoringPacks = loadPacks();
const restoringAssets = loadLibraryAssets();
await registerFileDrop().catch(handleError);
await Promise.all([restoringPacks, restoringAssets]);
if (desktop) {
  try {
    // The skill the app ships with is unpacked at startup; agents read it from there.
    const skillDirectory = await mcpSkillDir().catch(error => {
      console.error('内置技能目录不可用', error);
      return null;
    });
    const editor: EditorApi = {
      projectInfo,
      openProjects: () => projectTabs.map(project => ({ ...projectInfo(project), active: project === activeProject })),
      access: () => mcpAccess,
      importResourcePack: importMcpResourcePack,
      skillDir: () => skillDirectory,
      editScene,
      editVersions: action => editVersions(build, action),
      applyHistory,
      copySelection,
      startRecording,
      stopRecording,
      exportReplay,
      getReplayExport,
      newProject: ({ name, minecraft_version, data_version, seed, discard_unsaved }) => projectAction(() => {
        requireSavedProject(discard_unsaved);
        const dataVersion = minecraft_version === undefined ? data_version : dataVersionFor(minecraft_version);
        if (minecraft_version !== undefined && dataVersion === undefined) {
          throw new Error('Choose a supported Minecraft Java release, e.g. 1.21.1.');
        }
        return newProject(name, dataVersion, true, seed);
      }),
      openProject: openMcpProject,
      saveProject: saveMcpProject,
      exportStructure: (scene, format) => projectAction(async () => {
        const { saved } = await writeStructure(scene, null, format, false, { preserveOrigin: false, fileName: scene === build ? projectExportName() : scene.name });
        return saved;
      }),
      cameraInfo: () => viewport?.cameraInfo() ?? null,
      setCamera: (position, target, projection) => {
        if (!viewport) throw new Error('The viewport is unavailable.');
        viewport.setCamera(position, target, projection);
        focusPreset = DEFAULT_CAMERA_PRESET;
        updateProjectionButtons();
      },
      setProjection: projection => {
        if (!viewport) throw new Error('The viewport is unavailable.');
        setProjection(projection);
      },
      frame: (preset, projection) => {
        if (!viewport) throw new Error('The viewport is unavailable.');
        frame(preset, projection);
      },
      capture: (width, options, maxEdge) => {
        if (!viewport) throw new Error('The viewport is unavailable.');
        return viewport.capture(width, options, maxEdge);
      },
      renderBlockStates: (states, followCamera) => {
        if (!viewport) throw new Error('The viewport is unavailable.');
        return modelPreview.renderBlockStates(catalog, states, viewport.blockPreviewCamera(followCamera));
      },
      packs: () => [...packs.values()].map(({ id, name, kind, data }) => ({ id, name, kind, loaded: Boolean(data) })),
      catalog: () => catalog,
      libraryAssets: () => libraryAssets,
      saveLibraryAsset: saveLibraryAssetEntry,
      deleteLibraryAsset: deleteLibraryAssetEntry,
      importAssetFile: importAssetFromPath,
      exportAssetFile: (asset, path, overwrite) => assetsOnDisk.writeFile(asset, path, overwrite),
      status,
    };
    receiveMcpStatus(await connectMcp(editorMcp(() => build, editor)));
    if (mcp.error) mcp.error = `MCP 启动失败。${mcp.error}`;
  } catch (error) { mcp = { url: '', error: errorMessage(error) }; }
  renderMcp();
}
