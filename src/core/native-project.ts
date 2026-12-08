import { BimModel, restoreModel, serializeModel } from '../bim/model.ts';
import { parseSitePlan } from '../bim/site-plan.ts';
import { blockEntityOf } from './block-entities.ts';
import { CHUNK_SIZE, chunkKey, chunkOrigin } from './block-store.ts';
import type { BlockStore } from './block-store.ts';
import { BuildScene, cellKey, isAir, point, projectMetadata, stateOf } from './scene.ts';
import type { Block, Clipboard, HistoryEntry, SceneDesign } from './scene.ts';
import { ProjectVersions, versionLabel } from './project-versions.ts';
import type { MergeRecord, VersionSnapshot } from './project-versions.ts';

export const NATIVE_PROJECT_FORMAT = 'builder';
const MAGIC = 'buildermcp.project';

function sectionData(store: BlockStore, key: string, section: ReturnType<BlockStore['section']>) {
  if (!section) return null;
  return store.cuboid(key, undefined, section) ?? [...store.sectionValues(key, false, section)];
}

export function* encodeNativeProject(scene: BuildScene) {
  const designs = new Map<SceneDesign, number>();
  const models = new Map<BimModel, number>();
  function* designRecords(design: SceneDesign) {
    if (designs.has(design)) return;
    const { model, sitePlan, procedures } = design;
    if (model && !models.has(model)) {
      models.set(model, models.size);
      yield { type: 'model', value: serializeModel(model) };
    }
    designs.set(design, designs.size);
    yield { type: 'design', model: model && models.get(model), sitePlan, procedures };
  }
  function* records() {
    const repo = scene.versions;
    yield { type: MAGIC, version: repo ? 2 : 1, name: scene.name, dataVersion: scene.dataVersion,
      revision: scene.revision, lastRevision: scene.lastRevision, selection: [...scene.selection] };
    for (const key of scene.blocks.sectionKeys()) {
      yield { type: 'section', key, data: sectionData(scene.blocks, key, scene.blocks.section(key)) };
    }
    yield* designRecords(scene.design);
    for (const stack of ['history', 'future'] as const) {
      for (const { updates, sections, design, beforeSelection, afterSelection, ...entry } of scene[stack]) {
        if (design) {
          yield* designRecords(design.before);
          yield* designRecords(design.after);
        }
        yield { type: stack, ...entry, updates: [...updates], beforeSelection: [...beforeSelection], afterSelection: [...afterSelection],
          design: design && [designs.get(design.before), designs.get(design.after)],
          sections: sections && [...sections].map(([key, section]) => [key, sectionData(scene.blocks, key, section)]) };
      }
    }
    if (repo) {
      for (const { blocks, design, ...snapshot } of repo.snapshots) {
        yield* designRecords(design);
        yield { type: 'snapshot', ...snapshot, design: designs.get(design) };
        const parent = snapshot.parents.length ? repo.snapshotAt(snapshot.parents[0]).blocks : undefined;
        for (const key of new Set([...blocks.sectionKeys(), ...(parent?.sectionKeys() ?? [])])) {
          const section = blocks.section(key);
          if (section !== parent?.section(key)) yield { type: 'snapshot-section', key, data: sectionData(blocks, key, section) };
        }
      }
      yield { type: 'branches', branches: [...repo.branches], current: repo.currentBranch, headRevision: repo.headRevision };
    }
    yield { type: 'end', blocks: scene.blocks.size };
  }
  const encoder = new TextEncoder();
  let batch = '';
  for (const record of records()) {
    batch += JSON.stringify(record) + '\n';
    if (batch.length >= 256 * 1024) {
      yield encoder.encode(batch);
      batch = '';
    }
  }
  if (batch) yield encoder.encode(batch);
}

function invalid(): never { throw new Error('工程文件无效或不完整。'); }

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value;
}

function keyPoint(key: unknown, scale = 1) {
  if (typeof key !== 'string') invalid();
  const coords = key.split(',').map(Number);
  if (cellKey(coords) !== key) invalid();
  return point(coords.map(n => n * scale));
}

function blockOf(value: Block) {
  const pos = point(value?.pos);
  const state = stateOf(value?.state);
  if (isAir(state.name)) invalid();
  const blockEntity = blockEntityOf(state, value.blockEntity);
  return blockEntity ? { pos, state, blockEntity } : { pos, state };
}

function readSection(store: BlockStore, key: string, data: unknown) {
  keyPoint(key, CHUNK_SIZE);
  if (store.hasSection(key)) invalid();
  if (data === null) invalid();
  if (Array.isArray(data)) {
    if (!data.length || data.length > CHUNK_SIZE ** 3) invalid();
    for (const input of data) {
      const block = blockOf(input);
      if (chunkKey(block.pos[0], block.pos[1], block.pos[2]) !== key || store.has(cellKey(block.pos))) invalid();
      store.write(block.pos, block);
    }
  } else {
    const box = data as { min: unknown; max: unknown; state: unknown };
    const min = point(box?.min);
    if (!Array.isArray(box.max) || box.max.length !== 3) invalid();
    const max = point(box.max.map(n => typeof n === 'number' ? n - 1 : NaN));
    const origin = chunkOrigin(key);
    if (min.some((n, i) => n < origin[i] || max[i] < n || max[i] >= origin[i] + CHUNK_SIZE)) invalid();
    const state = stateOf(box.state);
    if (isAir(state.name)) invalid();
    store.replaceSections(new Map([[key, store.editSection(key, { min, max }, state).section]]));
  }
}

async function* lines(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  for await (const bytes of source) {
    const text = decoder.decode(bytes, { stream: true });
    let start = 0;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      yield pending + text.slice(start, end);
      pending = '';
      start = end + 1;
    }
    pending += text.slice(start);
  }
  pending += decoder.decode();
  if (pending) invalid();
}

function selectionOf(value: unknown) {
  if (!Array.isArray(value)) invalid();
  for (const key of value) keyPoint(key);
  return new Set<string>(value);
}

export async function decodeNativeProject(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, clipboard?: Clipboard, blockLimit?: number) {
  let scene: BuildScene | undefined;
  let ended = false;
  let lastYield = performance.now();
  const designs: SceneDesign[] = [];
  const models: BimModel[] = [];
  const snapshots: VersionSnapshot[] = [];
  let snapshotSections = new Set<string>();
  let versioned = false;
  const designAt = (index: unknown) => designs[integer(index, 0, designs.length - 1)];
  const metadata = (value: { name?: unknown; dataVersion?: unknown }) => projectMetadata(value?.name, value?.dataVersion);
  for await (const line of lines(source)) {
    if (ended) invalid();
    let row;
    try { row = JSON.parse(line); } catch { invalid(); }
    if (!scene) {
      if (row?.type !== MAGIC || (row.version !== 1 && row.version !== 2)) throw new Error('工程文件版本不受支持。');
      versioned = row.version === 2;
      scene = new BuildScene({ version: 1, ...metadata(row), blocks: [] }, clipboard, blockLimit);
      scene.lastRevision = integer(row.lastRevision, 1);
      scene.revision = integer(row.revision, 1, scene.lastRevision);
      scene.selection = selectionOf(row.selection);
    } else if (row?.type === 'section') {
      readSection(scene.blocks, row.key, row.data);
    } else if (row?.type === 'model') {
      models.push(restoreModel(new BimModel(), row.value));
    } else if (row?.type === 'design') {
      if (row.procedures !== undefined && (!Array.isArray(row.procedures) || row.procedures.some((run: unknown) => !run || typeof run !== 'object' || !Object.hasOwn(run, 'procedure') || ('only' in run && (!Array.isArray(run.only) || run.only.some(id => typeof id !== 'string')))))) invalid();
      designs.push({ model: row.model === undefined ? undefined : models[integer(row.model, 0, models.length - 1)],
        sitePlan: row.sitePlan === undefined ? undefined : parseSitePlan(row.sitePlan), procedures: row.procedures });
    } else if (row?.type === 'history' || row?.type === 'future') {
      if (!Array.isArray(row.updates)) invalid();
      const updates = new Map<string, Block | null>();
      for (const [key, value] of row.updates) {
        keyPoint(key);
        const block = value === null ? null : blockOf(value);
        if (updates.has(key) || (block && cellKey(block.pos) !== key)) invalid();
        updates.set(key, block);
      }
      const entry: HistoryEntry = { updates,
        beforeRevision: integer(row.beforeRevision, 1, scene.lastRevision), afterRevision: integer(row.afterRevision, 1, scene.lastRevision),
        beforeCount: integer(row.beforeCount), afterCount: integer(row.afterCount),
        beforeSelection: selectionOf(row.beforeSelection), afterSelection: selectionOf(row.afterSelection) };
      if (row.metadata !== undefined) entry.metadata = { before: metadata(row.metadata?.before), after: metadata(row.metadata?.after) };
      if (row.design !== undefined) entry.design = { before: designAt(row.design?.[0]), after: designAt(row.design?.[1]) };
      if (row.sections !== undefined) {
        if (updates.size || entry.metadata || entry.design || !Array.isArray(row.sections)) invalid();
        const sections = new Map<string, ReturnType<BlockStore['section']>>();
        const store = scene.blocks.emptyCopy();
        for (const [key, data] of row.sections) {
          keyPoint(key, CHUNK_SIZE);
          if (sections.has(key)) invalid();
          if (data !== null) readSection(store, key, data);
          sections.set(key, store.section(key));
        }
        entry.sections = sections;
        entry.weight = integer(row.weight, 1);
      }
      (row.type === 'history' ? scene.history : scene.future).push(entry);
    } else if (versioned && !scene.versions && row?.type === 'snapshot') {
      const id = snapshots.length + 1;
      if (row.id !== id || !Array.isArray(row.parents) || row.parents.length > 2 || (id === 1) !== (row.parents.length === 0)) invalid();
      const parents = row.parents.map((value: unknown) => integer(value, 1, id - 1)) as number[];
      if (new Set(parents).size !== parents.length) invalid();
      let merge: MergeRecord | undefined;
      if (row.merge !== undefined) {
        if (!row.merge || !parents.length || !Array.isArray(row.merge.decisions)) invalid();
        const source = integer(row.merge.source, 1, id - 1);
        const base = integer(row.merge.base, 1, Math.min(source, parents[0]));
        if (source === parents[0] || (parents.length === 2 && parents[1] !== source)) invalid();
        const seen = new Set<string>();
        const decisions = row.merge.decisions.map((entry: unknown) => {
          if (!Array.isArray(entry) || entry.length !== 2) invalid();
          const [key, choice] = entry;
          if (typeof key !== 'string' || seen.has(key) || !['target', 'source', 'clean'].includes(choice)) invalid();
          if (key.startsWith('blocks:')) keyPoint(key.slice(7), CHUNK_SIZE);
          else if (!['name', 'dataVersion', 'model', 'sitePlan', 'procedures'].includes(key) || choice === 'clean') invalid();
          if (choice === 'clean' && parents.length === 2) invalid();
          seen.add(key);
          return [key, choice];
        });
        merge = { source, base, decisions };
      } else if (parents.length === 2) invalid();
      const blocks = parents.length ? snapshots[parents[0] - 1].blocks.copy() : scene.blocks.emptyCopy();
      snapshots.push({ id, parents, date: integer(row.date), message: versionLabel(row.message, 120),
        ...metadata(row), blocks, design: designAt(row.design), merge });
      snapshotSections = new Set();
    } else if (versioned && !scene.versions && row?.type === 'snapshot-section') {
      const snapshot = snapshots.at(-1);
      if (!snapshot) invalid();
      keyPoint(row.key, CHUNK_SIZE);
      if (snapshotSections.has(row.key)) invalid();
      snapshotSections.add(row.key);
      const store = snapshot.blocks.emptyCopy();
      if (row.data !== null) readSection(store, row.key, row.data);
      else if (!snapshot.blocks.hasSection(row.key)) invalid();
      snapshot.blocks.replaceSections(new Map([[row.key, store.section(row.key)]]));
    } else if (versioned && !scene.versions && row?.type === 'branches') {
      if (!snapshots.length || !Array.isArray(row.branches)) invalid();
      const branches = new Map<string, number>();
      for (const entry of row.branches) {
        if (!Array.isArray(entry) || entry.length !== 2) invalid();
        const name = versionLabel(entry[0], 60);
        if (branches.has(name)) invalid();
        branches.set(name, integer(entry[1], 1, snapshots.length));
      }
      if (!branches.has(row.current)) invalid();
      scene.versions = new ProjectVersions(snapshots, branches, row.current, integer(row.headRevision, 1, scene.lastRevision));
    } else if (row?.type === 'end') {
      if (row.blocks !== scene.blocks.size || versioned !== Boolean(scene.versions)) invalid();
      ended = true;
    } else invalid();
    if (performance.now() - lastYield > 12) {
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
  if (!scene || !ended) invalid();
  scene.design = designAt(0);
  for (const key of scene.selection) if (!scene.blocks.has(key)) invalid();
  for (const side of ['before', 'after'] as const) {
    let revision = scene.revision;
    let count = scene.blocks.size;
    const stack = side === 'before' ? scene.history : scene.future;
    for (let i = stack.length - 1; i >= 0; i--) {
      const entry = stack[i];
      const other = side === 'before' ? 'after' : 'before';
      if (entry[`${other}Revision`] !== revision || entry[`${other}Count`] !== count || entry.beforeRevision >= entry.afterRevision) invalid();
      revision = entry[`${side}Revision`];
      count = entry[`${side}Count`];
    }
  }
  return scene;
}
