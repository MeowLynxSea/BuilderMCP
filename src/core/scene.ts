import { dataVersionFor } from './minecraft-versions.ts';
import { blockEntityOf, sameBlockEntity } from './block-entities.ts';
import { BlockSection, BlockStore, chunkKey, chunkOrigin } from './block-store.ts';
import type { SectionChanges } from './block-store.ts';
import { BlockSelection } from './block-selection.ts';
import type { SelectionSummary } from './block-selection.ts';
import { DEFAULT_PROJECT_SEED, parseWorldSeed, randomWorldSeed } from './world-seed.ts';
import type { BimModel } from '../bim/model.ts';
import type { SitePlan } from '../bim/site-plan.ts';
import type { ArchitecturalAsset } from '../bim/types.ts';
import type { ProjectVersions, Workspace } from './project-versions.ts';

export type BlockEntity =
  | { patterns: Array<{ pattern: string; color: string }> }
  | { lootTable: string; lootTableSeed?: string }
  | { name: string; target: string; pool: string; final_state: string; joint: 'aligned' | 'rollable'; selection_priority: number; placement_priority: number };

export type Position = number[];
export interface BlockState { name: string; properties?: Record<string, string> }
type BlockTuple = [number, number, number, BlockState | null];
type BlockTuples = Iterable<BlockTuple> & { readonly length: number };
export interface Block { pos: Position; state: BlockState; blockEntity?: BlockEntity }
export interface ProjectMetadata { name: string; dataVersion: number; seed: string }
export interface Project extends ProjectMetadata { version: 1; blocks: Block[] }
interface ProjectInput { version: unknown; name: unknown; dataVersion: unknown; seed?: unknown; blocks: unknown }
interface BlockInput<T = unknown> { pos: unknown; state: T; blockEntity?: unknown }
export interface Clipboard {
  selection: ({ size: Position } & ({ blocks: Block[] } | { blocks: BlockStore; min: Position })) | null;
}
export interface Box { min: Position; max: Position; size: Position }
interface Transform { origin?: unknown; size?: unknown; rotation?: number }
interface Mirror { axis?: unknown; plane?: unknown; at?: number; copy?: boolean }
interface ArraySelection { from: unknown; to: unknown; count?: number; spacing?: number }
interface ScatterSurface { from: unknown; to: unknown; density: number; sample: () => number; randomRotation?: boolean; minSupport?: number }
export type BlockChanges = Map<string, { before: Block | null; after: Block | null }>;
export interface SceneDesign {
  model?: BimModel;
  sitePlan?: SitePlan;
  procedures?: readonly { procedure: unknown; only?: string[] }[];
  assets?: Record<string, ArchitecturalAsset>;
}
export interface SceneChange { reset?: boolean; selection?: boolean; changes?: BlockChanges; sections?: SectionChanges; side?: 'before' | 'after'; design?: boolean }
type Updates = Map<string, Block | null>;
type MetadataChange = { before: ProjectMetadata; after: ProjectMetadata };
export interface HistoryEntry {
  updates: Updates;
  sections?: SectionChanges;
  weight?: number;
  metadata?: MetadataChange;
  design?: { before: SceneDesign; after: SceneDesign };
  beforeSelection: BlockSelection;
  afterSelection: BlockSelection;
  beforeRevision: number;
  afterRevision: number;
  beforeCount: number;
  afterCount: number;
}

export const DEFAULT_DATA_VERSION = dataVersionFor('1.21.1')!;
export const JAVA_STRUCTURE_FORMATS = ['nbt', 'litematic'] as const;
export const DEFAULT_BLOCK_LIMIT = 2 ** 31;
export const MAX_COORDINATE = 1_000_000;
const MAX_FILL_VOLUME = 100_000_000;
const MAX_HISTORY_CHANGES = 500_000;
const STAGED_EDIT_SIZE = 16_384;
const resourceId = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const propertyName = /^(?:[a-z0-9_]+|[a-z0-9_.-]+:[a-z0-9_.-]+)$/;
const propertyValue = /^[a-z0-9_.-]+$/;
const air = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);
export const isAir = (name: string) => air.has(name);
const nonSupporting = /^minecraft:(?:water|lava|bubble_column|powder_snow|short_grass|tall_grass|fern|large_fern|dead_bush|vine|seagrass|tall_seagrass|lily_pad|[a-z_]+_sapling)$/;
export const isGroundSupport = (state: BlockState | null | undefined): boolean => !!state && !isAir(state.name) && !nonSupporting.test(state.name);
const horizontal = ['north', 'east', 'south', 'west'];

/** 新建工程的默认名称；项目名仍是这个默认值时视为「未配置名称」。 */
export const DEFAULT_PROJECT_NAME = '未命名建筑';

/**
 * 导出文件名基准：项目没有配置名称时沿用已保存的 .builder 文件名，
 * 保证导出的结构文件与工程文件同名。
 */
export function exportBaseName(name: string, savedBuilderName?: string | null): string {
  const trimmed = name.trim();
  if (trimmed && trimmed !== DEFAULT_PROJECT_NAME) return trimmed;
  const base = (savedBuilderName ?? '').trim();
  return base || trimmed || DEFAULT_PROJECT_NAME;
}

export function emptyProject(dataVersion = DEFAULT_DATA_VERSION, seed: number | bigint | string = randomWorldSeed()): Project {
  return { version: 1, name: DEFAULT_PROJECT_NAME, dataVersion, seed: parseWorldSeed(seed), blocks: [] };
}

export function point(value: unknown, label = '坐标'): Position {
  if (!Array.isArray(value) || value.length !== 3 || value.some((n) => !Number.isInteger(n) || Math.abs(n) > MAX_COORDINATE)) {
    throw new Error(`${label}需要三个整数，每项在 ±${MAX_COORDINATE} 以内。`);
  }
  return value;
}

export const cellKey = ([x, y, z]: readonly number[]) => `${x},${y},${z}`;
export const samePoint = (a: readonly number[], b: readonly number[]) => a.every((n, i) => n === b[i]);

const stateStringCache = new Map<string, BlockState>();

export function stateOf(input: unknown): BlockState {
  if (typeof input === 'string') {
    const cached = stateStringCache.get(input);
    if (cached) return cached;
    const raw = input;
    let parsed: { name: string; properties?: Record<string, string> };
    if (input.includes('[') || input.includes(']')) {
      const match = /^([^\[\]]+)\[([^\[\]]+)\]$/.exec(input);
      const entries = match?.[2].split(',').map(pair => pair.split('=').map(part => part.trim()));
      if (!entries || entries.some(pair => pair.length !== 2 || !pair[0] || !pair[1]) || new Set(entries.map(([key]) => key)).size !== entries.length) {
        throw new Error(`无效的方块状态：${input}。使用 block_id[key=value] 或 { name, properties }。`);
      }
      parsed = { name: match![1], properties: Object.fromEntries(entries) };
    } else parsed = { name: input };
    const result = stateOf(parsed);
    if (stateStringCache.size >= 8192) stateStringCache.clear();
    stateStringCache.set(raw, result);
    return result;
  }
  if (!input || typeof input !== 'object' || !('name' in input) || typeof input.name !== 'string') throw new Error('方块需要一个资源 ID。');
  const name = input.name.includes(':') ? input.name : `minecraft:${input.name}`;
  if (!resourceId.test(name) || name.length > 256) throw new Error(`无效的方块 ID：${name}`);

  const properties = ('properties' in input ? input.properties : undefined) ?? {};
  if (typeof properties !== 'object' || Array.isArray(properties)) throw new Error('方块状态需要键值对象。');
  const entries = Object.entries(properties).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length > 32) throw new Error('方块状态最多包含 32 个属性。');
  for (const [key, value] of entries) {
    if (!propertyName.test(key) || key.length > 64 || typeof value !== 'string' || !propertyValue.test(value) || value.length > 64) {
      throw new Error(`无效的方块状态属性：${key}`);
    }
  }
  return entries.length ? { name, properties: Object.fromEntries<string>(entries) } : { name };
}

export function validateStateProperties(state: BlockState, options: Record<string, string[]> | null | undefined, label: string): void {
  if (!options) return;
  for (const [key, value] of Object.entries(state.properties ?? {})) {
    if (Object.hasOwn(options, key) && options[key].includes(value)) continue;
    const allowed = Object.entries(options).map(([property, values]) => `${property}=${values.join('/')}`).join(', ');
    const hint = allowed ? `Allowed: ${allowed}.` : 'The loaded catalog lists no state properties for this block.';
    throw new Error(`Block ${state.name} has no state ${key}=${value} for ${label}. ${hint} See search_palette.`);
  }
}

// One key for a state however its properties are ordered, as a planned state and the placed one may differ in that.
export function stateKey({ name, properties }: BlockState) {
  const entries = Object.entries(properties ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? `${name}[${entries.map((pair) => pair.join('=')).join(',')}]` : name;
}

export function sameState(a: BlockState | null | undefined, b: BlockState | null | undefined) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.name !== b.name) return false;
  const left = a.properties;
  const right = b.properties;
  if (left === right) return true;
  if (!left || !right) return false;
  let count = 0;
  for (const key in left) {
    if (left[key] !== right[key]) return false;
    count++;
  }
  for (const key in right) count--;
  return count === 0;
}

export function sameBlockData(before: Omit<Block, 'pos'>, after: Omit<Block, 'pos'>) {
  return sameState(before.state, after.state) && sameBlockEntity(before.blockEntity, after.blockEntity);
}

export function boxBetween(a: readonly number[], b: readonly number[]): Box {
  const min = a.map((n, i) => Math.min(n, b[i]));
  const max = a.map((n, i) => Math.max(n, b[i]));
  return { min, max, size: min.map((n, i) => max[i] - n + 1) };
}

export function boundsOf(blocks: Iterable<{ pos: readonly number[] }>) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const { pos } of blocks) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], pos[i]);
      max[i] = Math.max(max[i], pos[i]);
    }
  }
  return Number.isFinite(min[0]) ? boxBetween(min, max) : null;
}

export const inBox = (pos: readonly number[], { min, max }: Pick<Box, 'min' | 'max'>) => pos.every((n, i) => n >= min[i] && n <= max[i]);

export function rotateState(state: BlockState, turns: number) {
  turns = ((turns % 4) + 4) % 4;
  if (!state.properties || !turns) return state;
  const rotate = (value: string) => {
    const index = horizontal.indexOf(value);
    return index < 0 ? value : horizontal[(index + turns) % 4];
  };
  const properties: Record<string, string> = {};
  for (const [key, value] of Object.entries(state.properties)) {
    let next = value;
    if (key === 'facing') next = rotate(value);
    if (key === 'axis' && turns % 2 && ['x', 'z'].includes(value)) next = value === 'x' ? 'z' : 'x';
    if (key === 'rotation' && /^(?:[0-9]|1[0-5])$/.test(value)) next = String((Number(value) + turns * 4) % 16);
    if (key === 'orientation') next = value.split('_').map(rotate).join('_');
    if (key === 'shape') {
      const [first, second] = value.split('_');
      if (['north_south', 'east_west'].includes(value) && turns % 2) next = value === 'north_south' ? 'east_west' : 'north_south';
      if (first === 'ascending') next = `ascending_${rotate(second)}`;
      if (['north_east', 'north_west', 'south_east', 'south_west'].includes(value)) {
        next = [rotate(first), rotate(second)].sort((a, b) => Number(['east', 'west'].includes(a)) - Number(['east', 'west'].includes(b))).join('_');
      }
    }
    properties[rotate(key)] = next;
  }
  return stateOf({ name: state.name, properties });
}

function rotatedOffset([x, y, z]: Position, [width, , depth]: Position, turns: number) {
  if (turns === 1) return [depth - 1 - z, y, x];
  if (turns === 2) return [width - 1 - x, y, depth - 1 - z];
  if (turns === 3) return [z, y, width - 1 - x];
  return [x, y, z];
}

export function mirrorState(state: BlockState, axis: number) {
  if (!state.properties) return state;
  const directions = [['east', 'west'], ['up', 'down'], ['north', 'south']][axis];
  const swap = (value: string, a: string, b: string) => value === a ? b : value === b ? a : value;
  const reflect = (value: string) => swap(value, directions[0], directions[1]);
  const properties: Record<string, string> = {};
  for (const [key, value] of Object.entries(state.properties)) {
    let next = value;
    if (key === 'facing' || key === 'vertical_direction') next = reflect(value);
    if (key === 'orientation' && axis !== 1) next = value.split('_').map(reflect).join('_');
    if (key === 'rotation' && axis !== 1 && /^(?:[0-9]|1[0-5])$/.test(value)) {
      next = String(((axis === 0 ? 16 : 24) - Number(value)) % 16);
    }
    if (key === 'shape' && axis !== 1) {
      next = value.split('_').map(part => swap(reflect(part), 'left', 'right')).join('_');
    }
    if (axis !== 1 && (key === 'hinge' || key === 'type')) next = swap(value, 'left', 'right');
    if (axis === 1 && (key === 'half' || key === 'type')) {
      next = swap(swap(value, 'top', 'bottom'), 'upper', 'lower');
    }
    if (axis === 1 && key === 'face') next = swap(value, 'floor', 'ceiling');
    if (axis === 1 && key === 'attachment') next = swap(value, 'floor', 'ceiling');
    properties[reflect(key)] = next;
  }
  return stateOf({ name: state.name, properties });
}

export function projectMetadata(name: unknown, dataVersion: unknown, seed: unknown = DEFAULT_PROJECT_SEED): ProjectMetadata {
  if (typeof name !== 'string' || !name.trim() || name.length > 120) throw new Error('项目名称需要 1 至 120 个字符。');
  if (typeof dataVersion !== 'number' || !Number.isInteger(dataVersion) || dataVersion < 1 || dataVersion > 2_147_483_647) throw new Error('DataVersion 必须是正整数。');
  return { name: name.trim(), dataVersion, seed: parseWorldSeed(seed) };
}

export class BuildScene {
  #clipboard: Clipboard;
  blockLimit: number;
  declare name: string;
  declare dataVersion: number;
  declare seed: string;
  #editing = false;
  blocks = new BlockStore();
  #selection = new BlockSelection();
  #selectionSummary?: SelectionSummary;
  listeners = new Set<(change: SceneChange) => void>();
  design: SceneDesign = {};
  versions?: ProjectVersions;
  history: HistoryEntry[] = [];
  future: HistoryEntry[] = [];
  revision = 0;
  lastRevision = 0;

  constructor(project: ProjectInput, clipboard: Clipboard = { selection: null }, blockLimit = DEFAULT_BLOCK_LIMIT) {
    this.#clipboard = clipboard;
    this.blockLimit = blockLimit;
    this.load(project);
  }

  get editing() { return this.#editing; }

  assertIdle() {
    if (this.#editing) throw new Error('批量编辑正在进行，请稍后再试。');
  }

  async #edit<T>(work: Generator<void | 'bulk', T, unknown>) {
    this.assertIdle();
    this.#editing = true;
    try {
      let deadline = performance.now() + 6;
      let steps = 0;
      let yielded = false;
      let step = work.next();
      for (; !step.done; step = work.next()) {
        if ((step.value === 'bulk' && !yielded) || (++steps % 128 === 0 && performance.now() >= deadline)) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          yielded = true;
          deadline = performance.now() + 6;
        }
      }
      return step.value;
    } finally {
      this.#editing = false;
    }
  }

  onChange(listener: (change: SceneChange) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(change: SceneChange) {
    if (change.reset || change.changes?.size || change.sections?.size) this.#selectionSummary = undefined;
    for (const listener of this.listeners) listener(change);
  }

  load({ version, name, dataVersion, seed, blocks }: ProjectInput) {
    this.assertIdle();
    if (version !== 1 || !Array.isArray(blocks)) throw new Error('项目格式不受支持。');
    const metadata = projectMetadata(name, dataVersion, seed);
    const loaded = new BlockStore();
    for (const input of blocks) {
      const pos = [...point(input?.pos)];
      const state = stateOf(input?.state);
      if (!isAir(state.name)) loaded.write(pos, placedBlock(pos, state, blockEntityOf(state, input.blockEntity)));
    }
    this.blocks = loaded;
    Object.assign(this, metadata);
    this.selection = new BlockSelection();
    this.design = {};
    this.versions = undefined;
    this.history = [];
    this.future = [];
    this.revision = ++this.lastRevision;
    this.notify({ reset: true });
  }

  restoreWorkspace(workspace: Workspace) {
    this.assertIdle();
    this.blocks = workspace.blocks.copy();
    this.name = workspace.name;
    this.dataVersion = workspace.dataVersion;
    this.seed = workspace.seed;
    this.design = { ...workspace.design };
    this.selection = new BlockSelection();
    this.history = [];
    this.future = [];
    this.revision = ++this.lastRevision;
  }

  snapshot(): Project {
    return { version: 1, name: this.name, dataVersion: this.dataVersion, seed: this.seed, blocks: [...this.blocks.values()] };
  }

  get bounds() { return this.blocks.bounds; }
  get selection() { return this.#selection; }
  set selection(selection: BlockSelection) {
    if (this.#selection === selection) return;
    this.#selection = selection;
    this.#selectionSummary = undefined;
  }
  get selectionSummary() { return this.#selectionSummary ??= this.selection.summarize(this.blocks); }
  get selected() { return [...this.selectedBlocks()]; }
  selectedBlocks() { return this.selection.blocks(this.blocks); }
  get clipboardSize() { return this.#clipboard.selection?.size.slice() ?? null; }

  select(keys: Iterable<string>) {
    this.assertIdle();
    return this.#select(keys);
  }

  #select(keys: Iterable<string>) {
    return this.#setSelection(new BlockSelection(keys).retain(this.blocks));
  }

  #setSelection(selection: BlockSelection) {
    this.selection = selection;
    this.notify({ selection: true });
    return selection.size;
  }

  selectCell(pos: Position | undefined, extend: boolean) {
    this.assertIdle();
    const selection = extend ? this.selection : new BlockSelection();
    if (!pos || !this.blocks.hasAt(pos[0], pos[1], pos[2])) return this.#setSelection(selection);
    return this.#setSelection(selection.toggle(pos));
  }

  selectAll() {
    this.assertIdle();
    return this.#setSelection(BlockSelection.all(this.blocks));
  }

  selectBox(a: unknown, b: unknown) {
    this.assertIdle();
    return this.#setSelection(BlockSelection.box(this.blocks, boxBetween(point(a), point(b))));
  }

  copySelection() {
    const { bounds, count } = this.selectionSummary;
    if (!bounds) throw new Error('请先选择要复制的方块。');

    if (count >= STAGED_EDIT_SIZE && this.selection.sections) {
      this.#clipboard.selection = { blocks: this.selection.capture(this.blocks), min: bounds.min, size: bounds.size };
    } else {
      const blocks = structuredClone(this.selected);
      for (const block of blocks) block.pos = block.pos.map((n, axis) => n - bounds.min[axis]);
      this.#clipboard.selection = { blocks, size: bounds.size };
    }
    return { count, size: this.clipboardSize };
  }

  pasteSelection(origin: unknown) { return this.#edit(this.#pasteSelection(origin)); }

  *#pasteSelection(origin: unknown): Generator<void, number, unknown> {
    const selection = this.#clipboard.selection;
    if (!selection) throw new Error('请先复制选区。');
    const { size } = selection;
    const target = point(origin, '粘贴原点');
    point(target.map((n, axis) => n + size[axis] - 1), '粘贴末端');
    if ('min' in selection) {
      const offset = target.map((n, axis) => n - selection.min[axis]);
      return yield* this.#placeCompactSelection((function* () {
        for (const block of selection.blocks.values()) {
          yield { ...block, pos: block.pos.map((n, axis) => n + offset[axis]) };
        }
      })());
    }

    const updates: Updates = new Map();
    for (const { pos: offset, state, blockEntity } of selection.blocks) {
      const pos = target.map((n, axis) => n + offset[axis]);
      updates.set(cellKey(pos), placedBlock(pos, state, blockEntity));
      yield;
    }
    const keys = [...updates.keys()];
    const changes = yield* this.#apply(updates, keys);
    if (!changes) this.#select(keys);
    return changes;
  }

  *#placeCompactSelection(blocks: Iterable<Block | null>, remove?: ReadonlyMap<string, BlockSection>): Generator<void, number, unknown> {
    const staged = this.blocks.stageSections();
    const pasted = this.blocks.emptyCopy();
    const placed = pasted.stageSections();
    const ids = new Map<BlockState, number>();
    if (remove) for (const [key, mask] of remove) {
      const [ox, oy, oz] = chunkOrigin(key);
      for (const index of mask.indices()) {
        if ((index & 127) === 0) yield;
        staged.write(ox + (index & 15), oy + (index >> 8), oz + ((index >> 4) & 15), 0, undefined, false, undefined, sameBlockEntity);
      }
      yield;
    }
    for (const block of blocks) {
      yield;
      if (!block) continue;
      const { pos: [x, y, z], state, blockEntity } = block;
      let id = ids.get(state);
      if (id === undefined) {
        id = this.blocks.paletteId(state);
        ids.set(state, id);
      }
      staged.write(x, y, z, id, blockEntity, false, state.name, sameBlockEntity);
      placed.write(x, y, z, id, blockEntity, false, state.name, sameBlockEntity);
    }
    pasted.replaceSections(placed.finish().sections);
    if (!pasted.size) throw new Error('缩小后选区为空，请增大目标尺寸。');
    const selection = BlockSelection.all(pasted);
    const changes = this.#commitStagedSections(staged.finish(sameBlockEntity), undefined, undefined, selection);
    if (!changes && !remove) this.#setSelection(selection);
    return changes;
  }

  setMetadata(name: unknown, dataVersion: unknown, seed: unknown = this.seed) {
    this.assertIdle();
    const after = projectMetadata(name, dataVersion, seed);
    if (after.name === this.name && after.dataVersion === this.dataVersion && after.seed === this.seed) return;
    this.#commit(new Map(), new Map(), this.selection, this.blocks.size, undefined,
      { before: { name: this.name, dataVersion: this.dataVersion, seed: this.seed }, after });
  }

  setBlock(entry: BlockInput) {
    this.assertIdle();
    const work = this.#setBlocks([entry]);
    let step;
    do { step = work.next(); } while (!step.done);
    return step.value;
  }

  setBlocks<T>(entries: Iterable<BlockInput<T> | null>, resolveState?: (state: T) => unknown, design?: SceneDesign) { return this.#edit(this.#setBlocks(entries, resolveState, design)); }

  setBlockTuples(entries: BlockTuples, resolveState?: (state: BlockState) => BlockState, design?: SceneDesign, entities?: ReadonlyMap<string, BlockEntity>) {
    if (entries.length < 2048) {
      const inputs = Array.from(entries, ([x, y, z, state]) => {
        const pos = [x, y, z];
        const entity = entities?.get(`${x},${y},${z}`);
        return entity === undefined ? { pos, state } : { pos, state, blockEntity: entity };
      });
      return this.setBlocks(inputs, resolveState as ((state: BlockState | null) => unknown) | undefined, design);
    }
    return this.#edit(this.#setBlockTuplesSectioned(entries, resolveState, design, entities));
  }

  *#setBlocks<T>(entries: Iterable<BlockInput<T> | null>, resolveState?: (state: T) => unknown, design?: SceneDesign): Generator<void | 'bulk', number, unknown> {
    if (Array.isArray(entries) && entries.length >= 2048) {
      return yield* this.#setBlocksSectioned(entries, resolveState, design);
    }
    const stringCache = new Map<string, BlockState>();
    const objectCache = new WeakMap<object, BlockState>();
    const resolve = (raw: T): BlockState | null => {
      if (raw === null) return null;
      if (typeof raw === 'string') {
        let resolved = stringCache.get(raw);
        if (!resolved) {
          resolved = stateOf(resolveState ? resolveState(raw) : raw);
          stringCache.set(raw, resolved);
        }
        return resolved;
      }
      if (typeof raw === 'object') {
        let resolved = objectCache.get(raw as object);
        if (!resolved) {
          resolved = stateOf(resolveState ? resolveState(raw) : raw);
          objectCache.set(raw as object, resolved);
        }
        return resolved;
      }
      return stateOf(resolveState ? resolveState(raw) : raw);
    };
    const updates: Updates = new Map();
    for (const input of entries) {
      yield;
      if (input === null && !resolveState) continue;
      const pos = [...point(input?.pos)];
      if (!input) throw new Error('方块数据无效。');
      const key = cellKey(pos);
      const state = resolve(input.state);
      if (!state || isAir(state.name)) {
        updates.set(key, null);
        continue;
      }
      const before = updates.has(key) ? updates.get(key) : this.blocks.get(key);
      const entity = Object.hasOwn(input, 'blockEntity') ? blockEntityOf(state, input.blockEntity)
        : before?.state.name === state.name ? before.blockEntity : undefined;
      updates.set(key, placedBlock(pos, state, entity));
    }
    return yield* this.#apply(updates, this.selection, design);
  }

  *#setBlocksSectioned<T>(entries: readonly (BlockInput<T> | null)[], resolveState?: (state: T) => unknown, design?: SceneDesign): Generator<void | 'bulk', number, unknown> {
    const stringCache = new Map<string, { state: BlockState; id: number }>();
    const objectCache = new WeakMap<object, { state: BlockState; id: number }>();
    const resolveEntry = (raw: T): { state: BlockState; id: number } | null => {
      if (raw === null) return null;
      if (typeof raw === 'string') {
        let cached = stringCache.get(raw);
        if (!cached) {
          const state = stateOf(resolveState ? resolveState(raw) : raw);
          cached = { state, id: isAir(state.name) ? 0 : this.blocks.paletteId(state) };
          stringCache.set(raw, cached);
        }
        return cached;
      }
      if (typeof raw === 'object') {
        let cached = objectCache.get(raw as object);
        if (!cached) {
          const state = stateOf(resolveState ? resolveState(raw) : raw);
          cached = { state, id: isAir(state.name) ? 0 : this.blocks.paletteId(state) };
          objectCache.set(raw as object, cached);
        }
        return cached;
      }
      const state = stateOf(resolveState ? resolveState(raw) : raw);
      return { state, id: isAir(state.name) ? 0 : this.blocks.paletteId(state) };
    };
    const stager = this.blocks.stageSections();
    for (let i = 0; i < entries.length; i++) {
      if ((i & 4095) === 0) yield;
      const input = entries[i];
      if (input === null && !resolveState) continue;
      if (!input) throw new Error('方块数据无效。');
      const pos = input.pos;
      if (!Array.isArray(pos) || pos.length !== 3) throw new Error(`坐标需要三个整数，每项在 ±${MAX_COORDINATE} 以内。`);
      const x = pos[0], y = pos[1], z = pos[2];
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z) ||
        x < -MAX_COORDINATE || x > MAX_COORDINATE || y < -MAX_COORDINATE || y > MAX_COORDINATE || z < -MAX_COORDINATE || z > MAX_COORDINATE) {
        throw new Error(`坐标需要三个整数，每项在 ±${MAX_COORDINATE} 以内。`);
      }
      const resolved = resolveEntry(input.state);
      if (!resolved || !resolved.id) {
        stager.write(x, y, z, 0, undefined, false, undefined, sameBlockEntity);
        continue;
      }
      const hasEntity = input.blockEntity !== undefined || Object.hasOwn(input, 'blockEntity');
      const entity = hasEntity ? blockEntityOf(resolved.state, input.blockEntity) : undefined;
      stager.write(x, y, z, resolved.id, entity, !hasEntity, resolved.state.name, sameBlockEntity);
    }
    if (entries.length >= STAGED_EDIT_SIZE) yield 'bulk';
    return this.#commitStagedSections(stager.finish(sameBlockEntity), design);
  }

  *#setBlockTuplesSectioned(entries: BlockTuples, resolveState?: (state: BlockState) => BlockState, design?: SceneDesign, entities?: ReadonlyMap<string, BlockEntity>): Generator<void | 'bulk', number, unknown> {
    const objectCache = new WeakMap<BlockState, { state: BlockState; id: number }>();
    const stager = this.blocks.stageSections();
    let count = 0;
    for (const entry of entries) {
      if ((count++ & 4095) === 0) yield;
      const x = entry[0], y = entry[1], z = entry[2], raw = entry[3];
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z) ||
        Math.abs(x) > MAX_COORDINATE || Math.abs(y) > MAX_COORDINATE || Math.abs(z) > MAX_COORDINATE) {
        throw new Error(`坐标需要三个整数，每项在 ±${MAX_COORDINATE} 以内。`);
      }
      if (!raw) {
        stager.write(x, y, z, 0, undefined, false, undefined, sameBlockEntity);
        continue;
      }
      let cached = objectCache.get(raw);
      if (!cached) {
        const resolved = resolveState ? resolveState(raw) : raw;
        const state = entities?.size || !resolveState ? stateOf(resolved) : resolved;
        cached = { state, id: isAir(state.name) ? 0 : this.blocks.paletteId(state) };
        objectCache.set(raw, cached);
      }
      if (!cached.id) {
        stager.write(x, y, z, 0, undefined, false, undefined, sameBlockEntity);
      } else {
        const entity = entities?.size ? entities.get(`${x},${y},${z}`) : undefined;
        stager.write(x, y, z, cached.id, entity && blockEntityOf(cached.state, entity), entity === undefined, cached.state.name, sameBlockEntity);
      }
    }
    if (entries.length >= STAGED_EDIT_SIZE) yield 'bulk';
    return this.#commitStagedSections(stager.finish(sameBlockEntity), design);
  }

  #commitStagedSections({ sections, inverse, changed, sizeDelta }: ReturnType<ReturnType<BlockStore['stageSections']>['finish']>,
    design?: SceneDesign, removedSections = sections.keys(), selection?: BlockSelection): number {
    if (!changed && !design) return 0;
    const beforeCount = this.blocks.size;
    const afterCount = beforeCount + sizeDelta;
    this.#checkBlockCount(afterCount);
    if (!changed && design) {
      this.#commit(new Map(), new Map(), this.selection, beforeCount, undefined, undefined, design);
      return 0;
    }
    const beforeRevision = this.revision;
    const beforeSelection = this.selection;
    const beforeDesign = this.design;
    this.revision = ++this.lastRevision;
    this.future = [];
    this.blocks.replaceSections(sections);
    if (design) this.design = design;
    this.selection = selection ?? beforeSelection.retain(this.blocks, removedSections);
    if (changed > MAX_HISTORY_CHANGES) this.history = [];
    else this.#pushHistory({
      updates: new Map(), sections: inverse, weight: changed,
      design: design && { before: beforeDesign, after: design },
      beforeRevision, afterRevision: this.revision,
      beforeSelection, afterSelection: this.selection, beforeCount, afterCount,
    });
    this.notify({ sections, side: 'after', design: Boolean(design) });
    return changed;
  }

  setDesign(design: SceneDesign) {
    this.assertIdle();
    this.#commit(new Map(), new Map(), this.selection, this.blocks.size, undefined, undefined, design);
  }

  fillBox(a: unknown, b: unknown, input: unknown, hollow = false, entity?: unknown, maxVolume = MAX_FILL_VOLUME) {
    return this.#edit(this.#fillBox(a, b, input, hollow, entity, maxVolume));
  }

  *#fillBox(a: unknown, b: unknown, input: unknown, hollow: boolean, entity: unknown, maxVolume: number): Generator<void | 'bulk', number, unknown> {
    const { min, max, size } = boxBetween(point(a), point(b));
    const state = stateOf(input);
    if (isAir(state.name)) return yield* this.#removeBox(min, max);
    const blockEntity = blockEntityOf(state, entity);
    const volume = size[0] * size[1] * size[2];
    const interior = size.reduce((n, edge) => n * Math.max(0, edge - 2), 1);
    if (volume > maxVolume) throw new Error(`填充区域超过 ${maxVolume.toLocaleString()} 格。`);
    this.#checkBlockCount(volume - (hollow ? interior : 0));
    return yield* this.#editSections({ min, max }, state, blockEntity, entity === undefined, hollow, volume >= STAGED_EDIT_SIZE);
  }

  removeBox(a: unknown, b: unknown) { return this.#edit(this.#removeBox(a, b)); }

  *#removeBox(a: unknown, b: unknown): Generator<void | 'bulk', number, unknown> {
    const box = boxBetween(point(a), point(b));
    const volume = box.size[0] * box.size[1] * box.size[2];
    return yield* this.#editSections(box, undefined, undefined, false, false, volume >= STAGED_EDIT_SIZE);
  }

  *#editSections(box: Pick<Box, 'min' | 'max'>, state?: BlockState, entity?: BlockEntity, preserveEntity = false, hollow = false, bulk = false): Generator<void | 'bulk', number, unknown> {
    const sections = new Map<string, ReturnType<BlockStore['section']>>();
    const inverse = new Map<string, ReturnType<BlockStore['section']>>();
    const beforeCount = this.blocks.size;
    let afterCount = beforeCount;
    let changes = 0;
    let sectionCount = 0;
    for (const key of this.blocks.keysInBox(box, Boolean(state))) {
      const { section, changed } = this.blocks.editSection(key, box, state, entity, preserveEntity, hollow, sameBlockEntity);
      if (changed) {
        sections.set(key, section);
        inverse.set(key, this.blocks.section(key));
        afterCount += (section?.size ?? 0) - this.blocks.sectionSize(key);
        changes += changed;
      }
      if ((++sectionCount & 255) === 0) yield;
    }
    if (!changes) return 0;
    if (bulk) yield 'bulk';
    this.#checkBlockCount(afterCount);
    const beforeRevision = this.revision;
    const beforeSelection = this.selection;
    this.revision = ++this.lastRevision;
    this.future = [];
    this.blocks.replaceSections(sections);
    this.selection = beforeSelection.retain(this.blocks, sections.keys());
    if (changes > MAX_HISTORY_CHANGES) this.history = [];
    else this.#pushHistory({ updates: new Map(), sections: inverse, weight: changes, beforeRevision, afterRevision: this.revision,
      beforeSelection, afterSelection: this.selection, beforeCount, afterCount });
    this.notify({ sections, side: 'after' });
    return changes;
  }

  removeSelection() { return this.#edit(this.#removeSelection()); }

  *#removeSelection(): Generator<void, number, unknown> {
    if (this.selection.sections) {
      const sections = new Map<string, ReturnType<BlockStore['section']>>();
      const inverse = new Map<string, ReturnType<BlockStore['section']>>();
      for (const [key, mask] of this.selection.sections) {
        const current = this.blocks.section(key)!;
        let section;
        if (mask.size !== current.size) {
          section = current.clone();
          for (const index of mask.indices()) {
            if ((index & 127) === 0) yield;
            section.set(index, 0);
          }
        }
        sections.set(key, section);
        inverse.set(key, current);
        yield;
      }
      const changed = this.selection.size;
      return this.#commitStagedSections({ sections, inverse, changed, sizeDelta: -changed });
    }
    const updates: Updates = new Map();
    for (const key of this.selection) {
      updates.set(key, null);
      yield;
    }
    return yield* this.#apply(updates, []);
  }

  paintSelection(input: unknown, entity?: unknown) {
    return this.#edit(this.#paintSelection(input, entity));
  }

  *#paintSelection(input: unknown, entity?: unknown) {
    const state = stateOf(input);
    if (isAir(state.name)) return yield* this.#removeSelection();
    if (this.selection.sections) {
      const replacement = blockEntityOf(state, entity);
      return yield* this.#updateCompactSelection(() => state, this.selection.sections, replacement, entity === undefined);
    }
    const scene = this;
    return yield* this.#setBlocks((function* () {
      for (const { pos } of scene.selectedBlocks()) {
        yield entity === undefined ? { pos, state } : { pos, state, blockEntity: entity };
      }
    })());
  }

  updateSelectionStates(mapState: (state: BlockState) => BlockState) {
    if (this.selection.sections) {
      return this.#edit(this.#updateCompactSelection(mapState, this.selection.sections));
    }
    const scene = this;
    return this.setBlocks((function* () {
      for (const { pos, state } of scene.selectedBlocks()) {
        const next = mapState(state);
        yield next === state ? null : { pos, state: next };
      }
    })());
  }

  *#updateCompactSelection(mapState: (state: BlockState) => BlockState, masks: ReadonlyMap<string, BlockSection>,
    entity?: BlockEntity, preserveEntity = true): Generator<void, number, unknown> {
    const sections = new Map<string, BlockSection | undefined>();
    const inverse = new Map<string, BlockSection>();
    const removedSections = new Set<string>();
    const ids = new Map<number, { id: number; keepEntity: boolean }>();
    const resolve = (id: number) => {
      let replacement = ids.get(id);
      if (replacement === undefined) {
        const before = this.blocks.stateById(id);
        const next = stateOf(mapState(before));
        replacement = {
          id: sameState(before, next) ? id : isAir(next.name) ? 0 : this.blocks.paletteId(next),
          keepEntity: preserveEntity && next.name === before.name,
        };
        ids.set(id, replacement);
      }
      return replacement;
    };
    let changed = 0;
    let sizeDelta = 0;
    for (const [key, mask] of masks) {
      const before = this.blocks.section(key)!;
      let next: BlockSection | undefined;
      let sectionChanges = 0;
      const uniform = before.uniform || before.cuboid?.id;
      if (uniform && mask.size === before.size && !before.entities?.size && !entity) {
        const { id } = resolve(uniform);
        if (id !== uniform) {
          sectionChanges = before.size;
          if (id) next = before.cuboid ? BlockSection.box(id, before.cuboid.min, before.cuboid.max) : new BlockSection(id);
        }
      } else {
        for (const index of mask.indices()) {
          if ((index & 127) === 0) yield;
          const oldId = before.id(index);
          const { id, keepEntity } = resolve(oldId);
          const beforeEntity = before.entities?.get(index);
          const nextEntity = id ? (keepEntity ? beforeEntity : entity) : undefined;
          if (id === oldId && sameBlockEntity(beforeEntity, nextEntity)) continue;
          (next ??= before.clone()).set(index, id, nextEntity);
          sectionChanges++;
        }
      }
      if (sectionChanges) {
        const delta = (next?.size ?? 0) - before.size;
        if (delta < 0) removedSections.add(key);
        sizeDelta += delta;
        changed += sectionChanges;
        sections.set(key, next?.size ? next : undefined);
        inverse.set(key, before);
      }
      yield;
    }
    return this.#commitStagedSections({ sections, inverse, changed, sizeDelta }, undefined, removedSections.values());
  }

  transform(args?: Transform) { return this.#edit(this.#transform(args)); }

  mirrorSelection(args: Mirror, limit: number) { return this.#edit(this.#mirrorSelection(args, Math.min(limit, MAX_HISTORY_CHANGES))); }

  *#mirrorSelection({ axis, plane, at, copy = false }: Mirror, limit: number) {
    if ((axis === undefined) === (plane === undefined)) throw new Error('镜像需要 axis 或 plane，且只能指定一个。');
    const normal = axis === undefined ? ['yz', 'xz', 'xy'].indexOf(plane as string) : ['x', 'y', 'z'].indexOf(axis as string);
    if (normal === -1) throw new Error('axis 必须是 x、y 或 z；plane 必须是 yz、xz 或 xy。');
    if (at !== undefined && (!Number.isInteger(2 * at) || typeof at !== 'number' || Math.abs(at) > MAX_COORDINATE)) {
      throw new Error('at 必须是坐标范围内的整数或半整数。');
    }
    if (typeof copy !== 'boolean') throw new Error('copy 必须是布尔值。');
    const { blocks, bounds } = this.#placementSource(limit);
    const pivot = at ?? (bounds.min[normal] + bounds.max[normal]) / 2;
    const updates: Updates = new Map();
    const keys = new Set<string>();
    if (!copy) for (const { pos } of blocks) {
      updates.set(cellKey(pos), null);
      yield;
    }
    for (const { pos, state, blockEntity } of blocks) {
      yield;
      if (copy && pos[normal] === pivot) continue;
      const target = pos.slice();
      target[normal] = 2 * pivot - pos[normal];
      point(target, '镜像位置');
      const key = cellKey(target);
      if (this.blocks.has(key) && (copy || !this.selection.has(key))) throw new Error(`镜像与 (${key}) 处的方块重叠。`);
      updates.set(key, placedBlock(target, mirrorState(state, normal), blockEntity));
      this.#checkPlacementBudget(updates.size, limit);
      keys.add(key);
    }
    return yield* this.#applyPlacement(updates, keys);
  }

  arraySelection(args: ArraySelection, limit: number) { return this.#edit(this.#arraySelection(args, Math.min(limit, MAX_HISTORY_CHANGES))); }

  *#arraySelection({ from, to, count, spacing }: ArraySelection, limit: number) {
    if ((count === undefined) === (spacing === undefined)) throw new Error('阵列需要 count 或 spacing，且只能指定一个。');
    if (count !== undefined && (!Number.isSafeInteger(count) || count < 2)) throw new Error('count 必须是至少为 2 的整数。');
    if (spacing !== undefined && (!Number.isFinite(spacing) || spacing < 1)) throw new Error('spacing 必须是至少为 1 的数。');
    const start = point(from, '阵列起点');
    const end = point(to, '阵列终点');
    if (samePoint(start, end)) throw new Error('阵列起点和终点不能相同。');
    const delta = end.map((n, i) => n - start[i]);
    const distance = Math.hypot(...delta);
    const total = count ?? Math.floor(distance / spacing! + 1e-10) + 1;
    const { blocks, bounds } = this.#placementSource(limit);
    this.#checkPlacementBudget(total * blocks.length, limit);
    const updates: Updates = new Map();
    const keys = new Set<string>();
    for (let index = 0; index < total; index++) {
      const t = count === undefined ? Math.min(1, index * spacing! / distance) : index / (total - 1);
      const origin = start.map((n, i) => Math.round(n + delta[i] * t));
      const original = samePoint(origin, bounds.min);
      const offset = origin.map((n, i) => n - bounds.min[i]);
      for (const { pos, state, blockEntity } of blocks) {
        yield;
        const target = point(pos.map((n, i) => n + offset[i]), '阵列位置');
        const key = cellKey(target);
        if (keys.has(key) || (!original && this.blocks.has(key))) throw new Error(`阵列与 (${key}) 处的方块重叠。`);
        if (!original) updates.set(key, placedBlock(target, state, blockEntity));
        keys.add(key);
      }
    }
    return { changes: yield* this.#applyPlacement(updates, keys), instances: total };
  }

  scatterOnSurface(args: ScatterSurface, limit: number, scanLimit: number) {
    return this.#edit(this.#scatterOnSurface(args, Math.min(limit, MAX_HISTORY_CHANGES), scanLimit));
  }

  *#scatterOnSurface({ from, to, density, sample, randomRotation = false, minSupport = 0.5 }: ScatterSurface, limit: number, scanLimit: number) {
    if (!Number.isFinite(density) || density <= 0 || density > 1) throw new Error('density 必须大于 0 且不超过 1。');
    if (!Number.isFinite(minSupport) || minSupport < 0 || minSupport > 1) throw new Error('min_support 必须在 0 到 1 之间。');
    if (typeof randomRotation !== 'boolean') throw new Error('random_rotation 必须是布尔值。');
    const surface = boxBetween(point(from, '曲面起点'), point(to, '曲面终点'));
    if (surface.size.reduce((a, b) => a * b, 1) > scanLimit) throw new Error(`曲面搜索区域超过 ${scanLimit} 格。`);
    const { blocks, bounds } = this.#placementSource(limit);
    const { min, max, size } = surface;
    const column = (x: number, z: number) => (z - min[2]) * size[0] + x - min[0];
    const tops = new Map<number, number>();
    for (const section of this.blocks.keysInBox(surface)) {
      yield;
      for (const { pos, state } of this.blocks.sectionValues(section)) {
        yield;
        if (!inBox(pos, surface) || this.selection.has(cellKey(pos)) || !isGroundSupport(state)) continue;
        const [x, y, z] = pos;
        const key = column(x, z);
        if (y > (tops.get(key) ?? -Infinity)) tops.set(key, y);
      }
    }
    const updates: Updates = new Map();
    const feet = blocks.reduce((count, { pos }) => count + Number(pos[1] === bounds.min[1]), 0);
    let instances = 0;
    let skipped = 0;
    let skippedUnsupported = 0;
    let writes = 0;
    for (let z = min[2]; z <= max[2]; z++) for (let x = min[0]; x <= max[0]; x++) {
      yield;
      const top = tops.get(column(x, z));
      if (top === undefined || sample() >= density) continue;
      this.#checkPlacementBudget(writes += blocks.length, limit);
      const origin = [x, top + 1, z];
      const turns = randomRotation ? Math.floor(sample() * 4) : 0;
      const instance = new Map<string, Block>();
      let supported = 0;
      for (const { pos, state, blockEntity } of blocks) {
        yield;
        const offset = rotatedOffset(pos.map((n, i) => n - bounds.min[i]), bounds.size, turns);
        const target = origin.map((n, i) => n + offset[i]);
        const key = cellKey(target);
        if (target.some(n => Math.abs(n) > MAX_COORDINATE) || updates.has(key) || this.blocks.has(key)) break;
        instance.set(key, placedBlock(target, rotateState(state, turns), blockEntity));
        if (minSupport > 0 && pos[1] === bounds.min[1]) {
          const below = cellKey([target[0], target[1] - 1, target[2]]);
          if (!this.selection.has(below) && isGroundSupport(this.blocks.get(below)?.state)) supported++;
        }
      }
      if (instance.size !== blocks.length) {
        skipped++;
        continue;
      }
      if (supported / feet < minSupport) {
        skipped++;
        skippedUnsupported++;
        continue;
      }
      for (const [key, block] of instance) {
        updates.set(key, block);
        yield;
      }
      instances++;
    }
    return { changes: yield* this.#applyPlacement(updates, updates.keys()), instances, skipped, skippedUnsupported };
  }

  #checkPlacementBudget(count: number, limit: number) {
    if (count > limit) throw new Error(`选区操作超过 ${limit} 格的单次上限。`);
  }

  #placementSource(limit: number) {
    this.#checkPlacementBudget(this.selection.size, limit);
    const bounds = this.selectionSummary.bounds;
    if (!bounds) throw new Error('请先选择方块。');
    return { blocks: this.selected, bounds };
  }

  *#applyPlacement(updates: Updates, keys: Iterable<string>): Generator<void, number, unknown> {
    const selection = new Set(keys);
    if (!selection.size) return 0;
    const changes = yield* this.#apply(updates, selection);
    if (!changes) this.#select(selection);
    return changes;
  }

  *#transform({ origin, rotation = 0, size }: Transform = {}): Generator<void, number, unknown> {
    const bounds = this.selectionSummary.bounds;
    if (!bounds) throw new Error('请先选择方块。');
    if (![0, 90, 180, 270, -90, -180, -270].includes(rotation)) throw new Error('旋转角度必须是 90° 的倍数（最多 270°）。');
    const turns = (rotation / 90 + 4) % 4;
    const [width, height, depth] = bounds.size;
    const rotatedSize = turns % 2 ? [depth, height, width] : bounds.size;
    const targetSize = size === undefined ? rotatedSize : point(size, '尺寸');
    if (targetSize.some((n) => n < 1)) throw new Error('尺寸必须大于 0。');
    const target = origin === undefined ? bounds.min : point(origin, '选区原点');
    point(target.map((n, i) => n + targetSize[i] - 1), '选区末端');
    if (!turns && samePoint(target, bounds.min) && samePoint(targetSize, bounds.size)) return 0;
    const blocks = this.#transformedBlocks(bounds, turns, target, targetSize, rotatedSize);
    if (this.selection.sections && this.selection.size >= STAGED_EDIT_SIZE) {
      return yield* this.#placeCompactSelection(blocks, this.selection.sections);
    }
    const updates: Updates = new Map();
    for (const key of this.selection) {
      updates.set(key, null);
      yield;
    }
    const keys = new Set<string>();
    for (const block of blocks) {
      yield;
      if (!block) continue;
      const key = cellKey(block.pos);
      updates.set(key, block);
      keys.add(key);
    }
    if (!keys.size) throw new Error('缩小后选区为空，请增大目标尺寸。');
    return yield* this.#apply(updates, keys);
  }

  *#transformedBlocks(bounds: Box, turns: number, target: Position, targetSize: Position, rotatedSize: Position): Generator<Block | null> {
    const scaleBoundary = (n: number, axis: number) => Math.ceil(n * targetSize[axis] / rotatedSize[axis] - 0.5);
    const outsideCount = this.blocks.size - this.selection.size;
    const rotatedStates = new Map<BlockState, BlockState>();
    let placed = 0;
    for (const { pos, state, blockEntity } of this.selectedBlocks()) {
      yield null;
      const rotated = rotatedOffset(pos.map((n, i) => n - bounds.min[i]), bounds.size, turns);
      const min = rotated.map(scaleBoundary);
      const max = rotated.map((n, i) => scaleBoundary(n + 1, i));
      const count = max.reduce((n, end, i) => n * (end - min[i]), 1);
      placed += count;
      this.#checkBlockCount(outsideCount + placed);
      if (!count) continue;
      let nextState = rotatedStates.get(state);
      if (!nextState) {
        nextState = rotateState(state, turns);
        rotatedStates.set(state, nextState);
      }
      for (let sy = min[1]; sy < max[1]; sy++) {
        for (let sz = min[2]; sz < max[2]; sz++) {
          for (let sx = min[0]; sx < max[0]; sx++) {
            const x = target[0] + sx, y = target[1] + sy, z = target[2] + sz;
            if (this.blocks.hasAt(x, y, z) && !this.selection.hasAt(x, y, z)) {
              throw new Error(`变换与 (${x},${y},${z}) 处的方块重叠。`);
            }
            yield placedBlock([x, y, z], nextState, blockEntity);
          }
        }
      }
    }
  }

  #checkBlockCount(count: number) {
    if (count > this.blockLimit && count > this.blocks.size) {
      throw new Error(`这次操作会超过场景方块上限（${this.blockLimit.toLocaleString()}）。`);
    }
  }

  *#apply(updates: Updates, selection: Iterable<string>, design?: SceneDesign): Generator<void, number, unknown> {
    let count = this.blocks.size;
    for (const [key, after] of updates) {
      yield;
      const before = this.blocks.get(key);
      if ((!before && !after) || (before && after && sameBlockData(before, after))) updates.delete(key);
      else count += Number(Boolean(after)) - Number(Boolean(before));
    }
    this.#checkBlockCount(count);
    if (updates.size || design) {
      const inverse = updates.size <= MAX_HISTORY_CHANGES ? yield* this.#invert(updates) : null;
      const staged = updates.size >= STAGED_EDIT_SIZE ? yield* this.#stage(updates) : undefined;
      this.#checkBlockCount(count);
      this.#commit(updates, inverse, selection, count, staged, undefined, design);
    }
    return updates.size;
  }

  *#invert(updates: Updates): Generator<void, Updates, unknown> {
    const inverse: Updates = new Map();
    for (const key of updates.keys()) {
      inverse.set(key, this.blocks.get(key) ?? null);
      yield;
    }
    return inverse;
  }

  *#stage(updates: Updates) {
    const blocks = this.blocks.copy();
    for (const [key, block] of updates) {
      const before = this.blocks.get(key);
      blocks.write((block ?? before)!.pos, block);
      yield;
    }
    return blocks;
  }

  #pushHistory(entry: HistoryEntry) {
    this.history.push(entry);
    let kept = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      kept += this.history[i].weight ?? this.history[i].updates.size;
      if (i < this.history.length - 60 || kept > MAX_HISTORY_CHANGES) {
        this.history.splice(0, i + 1);
        break;
      }
    }
  }

  #commit(updates: Updates, inverse: Updates | null, selection: Iterable<string>, afterCount: number, staged?: BlockStore, metadata?: MetadataChange, design?: SceneDesign) {
    const beforeSelection = this.selection;
    const beforeRevision = this.revision;
    const beforeCount = this.blocks.size;
    const beforeDesign = this.design;
    const revision = ++this.lastRevision;
    this.future = [];
    const changes: BlockChanges = new Map();
    const removedSections = new Set<string>();
    for (const [key, after] of updates) {
      const before = this.blocks.get(key) ?? null;
      changes.set(key, { before, after });
      if (!after && before) removedSections.add(chunkKey(before.pos[0], before.pos[1], before.pos[2]));
    }
    this.#restore(changes, selection, revision, staged, metadata?.after, design, removedSections);
    if (inverse) {
      this.#pushHistory({
        updates: inverse, metadata, design: design && { before: beforeDesign, after: design },
        beforeSelection, afterSelection: this.selection,
        beforeRevision, afterRevision: revision, beforeCount, afterCount,
      });
    } else {
      this.history = [];
    }
    this.notify({ changes, side: 'after', design: Boolean(design) });
  }

  #restore(changes: BlockChanges, keys: Iterable<string>, revision: number, staged?: BlockStore, metadata?: ProjectMetadata, design?: SceneDesign, removedSections?: Iterable<string>) {
    if (staged) this.blocks = staged;
    else for (const { before, after } of changes.values()) this.blocks.write((after ?? before)!.pos, after);
    if (metadata) Object.assign(this, metadata);
    if (design) this.design = design;
    this.revision = revision;
    const selection = keys instanceof BlockSelection ? keys : new BlockSelection(keys);
    this.selection = selection.retain(this.blocks, removedSections);
  }

  undo() { return this.#edit(this.#restoreHistory('before')); }

  redo() { return this.#edit(this.#restoreHistory('after')); }

  *#restoreHistory(side: 'before' | 'after'): Generator<void, boolean, unknown> {
    const [from, to] = side === 'before' ? [this.history, this.future] : [this.future, this.history];
    const entry = from.at(-1);
    if (!entry) return false;
    const count = entry[`${side}Count`];
    this.#checkBlockCount(count);
    if (entry.sections) {
      const sections = entry.sections;
      entry.sections = new Map([...sections.keys()].map(key => [key, this.blocks.section(key)]));
      this.blocks.replaceSections(sections);
      if (entry.design) this.design = entry.design[side];
      from.pop();
      to.push(entry);
      this.selection = entry[`${side}Selection`].retain(this.blocks);
      this.revision = entry[`${side}Revision`];
      this.notify({ sections, side: 'after', design: Boolean(entry.design) });
      return true;
    }
    const { updates: inverse } = entry;
    const changes: BlockChanges = new Map();
    const nextInverse: Updates = new Map();
    const updates: Updates = new Map();
    for (const [key, target] of inverse) {
      const current = this.blocks.get(key) ?? null;
      if (!current && !target) continue;
      changes.set(key, { before: current, after: target });
      updates.set(key, target);
      nextInverse.set(key, current);
      yield;
    }
    const staged = updates.size >= STAGED_EDIT_SIZE ? yield* this.#stage(updates) : undefined;
    this.#checkBlockCount(count);
    from.pop();
    entry.updates = nextInverse;
    to.push(entry);
    this.#restore(changes, entry[`${side}Selection`], entry[`${side}Revision`], staged, entry.metadata?.[side], entry.design?.[side]);
    this.notify({ changes, side: 'after', design: Boolean(entry.design) });
    return true;
  }
}

function placedBlock(pos: Position, state: BlockState, blockEntity?: BlockEntity): Block {
  return blockEntity ? { pos, state, blockEntity } : { pos, state };
}
