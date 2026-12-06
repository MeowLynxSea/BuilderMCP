import { dataVersionFor } from './minecraft-versions.js';
import { blockEntityOf, sameBlockEntity } from './block-entities.js';

export const DEFAULT_DATA_VERSION = dataVersionFor('1.21.1');
export const JAVA_STRUCTURE_FORMATS = ['nbt', 'litematic'];
export const DEFAULT_BLOCK_LIMIT = 2 ** 31;
export const MAX_COORDINATE = 1_000_000;
const MAX_FILL_VOLUME = 2_000_000;
const MAX_HISTORY_CHANGES = 500_000;
const STAGED_EDIT_SIZE = 16_384;
const resourceId = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const propertyName = /^(?:[a-z0-9_]+|[a-z0-9_.-]+:[a-z0-9_.-]+)$/;
const propertyValue = /^[a-z0-9_.-]+$/;
const air = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);
export const isAir = name => air.has(name);
const horizontal = ['north', 'east', 'south', 'west'];

export function emptyProject(dataVersion = DEFAULT_DATA_VERSION) {
  return { version: 1, name: '未命名建筑', dataVersion, blocks: [] };
}

export function point(value, label = '坐标') {
  if (!Array.isArray(value) || value.length !== 3 || value.some(n => !Number.isInteger(n) || Math.abs(n) > MAX_COORDINATE)) {
    throw new Error(`${label}需要三个整数，每项在 ±${MAX_COORDINATE} 以内。`);
  }
  return value;
}

export const cellKey = ([x, y, z]) => `${x},${y},${z}`;
export const samePoint = (a, b) => a.every((n, i) => n === b[i]);

export function stateOf(input) {
  if (typeof input === 'string') input = { name: input };
  if (typeof input?.name !== 'string') throw new Error('方块需要一个资源 ID。');
  const name = input.name.includes(':') ? input.name : `minecraft:${input.name}`;
  if (!resourceId.test(name) || name.length > 256) throw new Error(`无效的方块 ID：${name}`);

  const properties = input.properties ?? {};
  if (typeof properties !== 'object' || Array.isArray(properties)) throw new Error('方块状态需要键值对象。');
  const entries = Object.entries(properties).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length > 32) throw new Error('方块状态最多包含 32 个属性。');
  for (const [key, value] of entries) {
    if (!propertyName.test(key) || key.length > 64 || typeof value !== 'string' || !propertyValue.test(value) || value.length > 64) {
      throw new Error(`无效的方块状态属性：${key}`);
    }
  }
  return entries.length ? { name, properties: Object.fromEntries(entries) } : { name };
}

// One key for a state however its properties are ordered, as a planned state and the placed one may differ in that.
export function stateKey({ name, properties }) {
  const entries = Object.entries(properties ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? `${name}[${entries.map(pair => pair.join('=')).join(',')}]` : name;
}

function sameState(a, b) {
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

function sameBlockData(before, after) {
  return sameState(before.state, after.state) && sameBlockEntity(before.blockEntity, after.blockEntity);
}

export function boxBetween(a, b) {
  const min = a.map((n, i) => Math.min(n, b[i]));
  const max = a.map((n, i) => Math.max(n, b[i]));
  return { min, max, size: min.map((n, i) => max[i] - n + 1) };
}

export function boundsOf(blocks) {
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

export const inBox = (pos, { min, max }) => pos.every((n, i) => n >= min[i] && n <= max[i]);

function rotateState(state, turns) {
  if (!state.properties || !turns) return state;
  const rotate = value => {
    const index = horizontal.indexOf(value);
    return index < 0 ? value : horizontal[(index + turns) % 4];
  };
  const properties = {};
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

function projectMetadata(name, dataVersion) {
  if (typeof name !== 'string' || !name.trim() || name.length > 120) throw new Error('项目名称需要 1 至 120 个字符。');
  if (!Number.isInteger(dataVersion) || dataVersion < 1 || dataVersion > 2_147_483_647) throw new Error('DataVersion 必须是正整数。');
  return { name: name.trim(), dataVersion };
}

export class BuildScene {
  #clipboard;
  #editing = false;
  blocks = new Map();
  selection = new Set();
  listeners = new Set();
  history = [];
  future = [];
  revision = 0;
  lastRevision = 0;

  constructor(project, clipboard = { selection: null }, blockLimit = DEFAULT_BLOCK_LIMIT) {
    this.#clipboard = clipboard;
    this.blockLimit = blockLimit;
    this.load(project);
  }

  get editing() { return this.#editing; }

  assertIdle() {
    if (this.#editing) throw new Error('批量编辑正在进行，请稍后再试。');
  }

  async #edit(work) {
    this.assertIdle();
    this.#editing = true;
    try {
      let deadline = performance.now() + 6;
      let steps = 0;
      let step = work.next();
      for (; !step.done; step = work.next()) {
        if (++steps % 128 === 0 && performance.now() >= deadline) {
          await new Promise(resolve => setTimeout(resolve, 0));
          deadline = performance.now() + 6;
        }
      }
      return step.value;
    } finally {
      this.#editing = false;
    }
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(change) {
    for (const listener of this.listeners) listener(change);
  }

  load({ version, name, dataVersion, blocks }) {
    this.assertIdle();
    if (version !== 1 || !Array.isArray(blocks)) throw new Error('项目格式不受支持。');
    const metadata = projectMetadata(name, dataVersion);
    const loaded = new Map();
    for (const input of blocks) {
      const pos = [...point(input?.pos)];
      const state = stateOf(input?.state);
      if (!isAir(state.name)) loaded.set(cellKey(pos), placedBlock(pos, state, blockEntityOf(state, input.blockEntity)));
    }
    this.blocks = loaded;
    Object.assign(this, metadata);
    this.selection = new Set();
    this.history = [];
    this.future = [];
    this.revision = ++this.lastRevision;
    this.notify({ reset: true });
  }

  snapshot() {
    return { version: 1, name: this.name, dataVersion: this.dataVersion, blocks: [...this.blocks.values()] };
  }

  get bounds() { return boundsOf(this.blocks.values()); }
  get selected() { return [...this.selection].map(key => this.blocks.get(key)).filter(Boolean); }
  get clipboardSize() { return this.#clipboard.selection?.size.slice() ?? null; }

  select(keys) {
    this.assertIdle();
    return this.#select(keys);
  }

  #select(keys) {
    const selection = new Set();
    for (const key of keys) if (this.blocks.has(key)) selection.add(key);
    this.selection = selection;
    this.notify({ selection: true });
    return this.selection.size;
  }

  selectBox(a, b) {
    const box = boxBetween(point(a), point(b));
    const keys = [];
    for (const [key, { pos }] of this.blocks) if (inBox(pos, box)) keys.push(key);
    return this.select(keys);
  }

  copySelection() {
    const selected = this.selected;
    const bounds = boundsOf(selected);
    if (!bounds) throw new Error('请先选择要复制的方块。');

    const blocks = structuredClone(selected);
    for (const block of blocks) block.pos = block.pos.map((n, axis) => n - bounds.min[axis]);
    this.#clipboard.selection = { blocks, size: bounds.size };
    return { count: blocks.length, size: this.clipboardSize };
  }

  pasteSelection(origin) { return this.#edit(this.#pasteSelection(origin)); }

  *#pasteSelection(origin) {
    const selection = this.#clipboard.selection;
    if (!selection) throw new Error('请先复制选区。');
    const { blocks, size } = selection;
    const target = point(origin, '粘贴原点');
    point(target.map((n, axis) => n + size[axis] - 1), '粘贴末端');

    const updates = new Map();
    for (const { pos: offset, state, blockEntity } of blocks) {
      const pos = target.map((n, axis) => n + offset[axis]);
      updates.set(cellKey(pos), placedBlock(pos, state, blockEntity));
      yield;
    }
    const keys = [...updates.keys()];
    const changes = yield* this.#apply(updates, keys);
    if (!changes) this.#select(keys);
    return changes;
  }

  setMetadata(name, dataVersion) {
    this.assertIdle();
    const after = projectMetadata(name, dataVersion);
    if (after.name === this.name && after.dataVersion === this.dataVersion) return;
    this.#commit(new Map(), new Map(), this.selection, this.blocks.size, undefined,
      { before: { name: this.name, dataVersion: this.dataVersion }, after });
  }

  setBlock(entry) {
    this.assertIdle();
    const work = this.#setBlocks([entry]);
    let step;
    do { step = work.next(); } while (!step.done);
    return step.value;
  }

  setBlocks(entries, resolveState) { return this.#edit(this.#setBlocks(entries, resolveState)); }

  *#setBlocks(entries, resolveState) {
    const updates = new Map();
    for (const input of entries) {
      yield;
      if (input === null && !resolveState) continue;
      const pos = [...point(input?.pos)];
      const key = cellKey(pos);
      const state = input.state === null ? null : stateOf(resolveState ? resolveState(input.state) : input.state);
      if (!state || isAir(state.name)) {
        updates.set(key, null);
        continue;
      }
      const before = updates.has(key) ? updates.get(key) : this.blocks.get(key);
      const entity = Object.hasOwn(input, 'blockEntity') ? blockEntityOf(state, input.blockEntity)
        : before?.state.name === state.name ? before.blockEntity : undefined;
      updates.set(key, placedBlock(pos, state, entity));
    }
    return yield* this.#apply(updates, this.selection);
  }

  fillBox(...args) { return this.#edit(this.#fillBox(...args)); }

  *#fillBox(a, b, input, hollow = false, entity, maxVolume = MAX_FILL_VOLUME) {
    const { min, max, size } = boxBetween(point(a), point(b));
    const state = stateOf(input);
    if (isAir(state.name)) return yield* this.#removeBox(min, max);
    const blockEntity = blockEntityOf(state, entity);
    const volume = size[0] * size[1] * size[2];
    const interior = size.reduce((n, edge) => n * Math.max(0, edge - 2), 1);
    if (volume > maxVolume) throw new Error(`填充区域超过 ${maxVolume.toLocaleString()} 格。`);
    this.#checkBlockCount(volume - (hollow ? interior : 0));

    const updates = new Map();
    if (hollow && interior) {
      yield* this.#clearBox({ min: min.map(n => n + 1), max: max.map(n => n - 1) }, updates);
    }
    for (let y = min[1]; y <= max[1]; y++) {
      for (let z = min[2]; z <= max[2]; z++) {
        for (let x = min[0]; x <= max[0]; x++) {
          yield;
          if (hollow && x > min[0] && x < max[0] && y > min[1] && y < max[1] && z > min[2] && z < max[2]) continue;
          const pos = [x, y, z];
          const key = cellKey(pos);
          const before = this.blocks.get(key);
          const data = entity === undefined && before?.state.name === state.name ? before.blockEntity : blockEntity;
          if (!before || !sameBlockData(before, { state, blockEntity: data })) updates.set(key, placedBlock(pos, state, data));
        }
      }
    }
    return yield* this.#apply(updates, this.selection);
  }

  removeBox(a, b) { return this.#edit(this.#removeBox(a, b)); }

  *#removeBox(a, b) {
    const updates = new Map();
    yield* this.#clearBox(boxBetween(point(a), point(b)), updates);
    return yield* this.#apply(updates, this.selection);
  }

  *#clearBox(box, updates) {
    for (const [key, { pos }] of this.blocks) {
      if (inBox(pos, box)) updates.set(key, null);
      yield;
    }
  }

  removeSelection() { return this.#edit(this.#removeSelection()); }

  *#removeSelection() {
    const updates = new Map();
    for (const key of this.selection) {
      updates.set(key, null);
      yield;
    }
    return yield* this.#apply(updates, []);
  }

  paintSelection(input, entity) {
    const scene = this;
    return this.setBlocks((function* () {
      const state = stateOf(input);
      for (const key of scene.selection) {
        const { pos } = scene.blocks.get(key);
        yield entity === undefined ? { pos, state } : { pos, state, blockEntity: entity };
      }
    })());
  }

  transform(args) { return this.#edit(this.#transform(args)); }

  *#transform({ origin, rotation = 0, size } = {}) {
    const selected = this.selected;
    const bounds = boundsOf(selected);
    if (!bounds) throw new Error('请先选择方块。');
    if (![0, 90, 180, 270, -90, -180, -270].includes(rotation)) throw new Error('旋转角度必须是 90° 的倍数（最多 270°）。');
    const turns = (rotation / 90 + 4) % 4;
    const [width, height, depth] = bounds.size;
    const rotatedSize = turns % 2 ? [depth, height, width] : bounds.size;
    const targetSize = size === undefined ? rotatedSize : point(size, '尺寸');
    if (targetSize.some(n => n < 1)) throw new Error('尺寸必须大于 0。');
    const target = origin === undefined ? bounds.min : point(origin, '选区原点');
    point(target.map((n, i) => n + targetSize[i] - 1), '选区末端');
    const scaleBoundary = (n, axis) => Math.ceil(n * targetSize[axis] / rotatedSize[axis] - 0.5);
    const updates = new Map();
    for (const key of this.selection) {
      updates.set(key, null);
      yield;
    }
    const outsideCount = this.blocks.size - selected.length;
    const keys = new Set();
    for (const { pos, state, blockEntity } of selected) {
      yield;
      const [x, y, z] = pos.map((n, i) => n - bounds.min[i]);
      const rotated = [[x, y, z], [depth - 1 - z, y, x], [width - 1 - x, y, depth - 1 - z], [z, y, width - 1 - x]][turns];
      const min = rotated.map(scaleBoundary);
      const max = rotated.map((n, i) => scaleBoundary(n + 1, i));
      const count = max.reduce((n, end, i) => n * (end - min[i]), 1);
      this.#checkBlockCount(outsideCount + keys.size + count);
      if (!count) continue;
      const nextState = rotateState(state, turns);
      for (let sy = min[1]; sy < max[1]; sy++) {
        for (let sz = min[2]; sz < max[2]; sz++) {
          for (let sx = min[0]; sx < max[0]; sx++) {
            const nextPos = [target[0] + sx, target[1] + sy, target[2] + sz];
            const key = cellKey(nextPos);
            if (this.blocks.has(key) && !this.selection.has(key)) throw new Error(`变换与 (${key}) 处的方块重叠。`);
            updates.set(key, placedBlock(nextPos, nextState, blockEntity));
            keys.add(key);
            yield;
          }
        }
      }
    }
    if (!keys.size) throw new Error('缩小后选区为空，请增大目标尺寸。');
    return yield* this.#apply(updates, keys);
  }

  #checkBlockCount(count) {
    if (count > this.blockLimit && count > this.blocks.size) {
      throw new Error(`这次操作会超过场景方块上限（${this.blockLimit.toLocaleString()}）。`);
    }
  }

  *#apply(updates, selection) {
    let count = this.blocks.size;
    for (const [key, after] of updates) {
      yield;
      const before = this.blocks.get(key);
      if ((!before && !after) || (before && after && sameBlockData(before, after))) updates.delete(key);
      else count += Number(Boolean(after)) - Number(Boolean(before));
    }
    this.#checkBlockCount(count);
    if (updates.size) {
      const inverse = updates.size <= MAX_HISTORY_CHANGES ? yield* this.#invert(updates) : null;
      const staged = updates.size >= STAGED_EDIT_SIZE ? yield* this.#stage(updates) : undefined;
      this.#checkBlockCount(count);
      this.#commit(updates, inverse, selection, count, staged);
    }
    return updates.size;
  }

  *#invert(updates) {
    const inverse = new Map();
    for (const key of updates.keys()) {
      inverse.set(key, this.blocks.get(key) ?? null);
      yield;
    }
    return inverse;
  }

  *#stage(updates) {
    const blocks = new Map();
    for (const [key, block] of this.blocks) {
      const next = updates.get(key);
      if (next !== null) blocks.set(key, next ?? block);
      yield;
    }
    for (const [key, block] of updates) {
      if (block && !this.blocks.has(key)) blocks.set(key, block);
      yield;
    }
    return blocks;
  }

  #commit(updates, inverse, selection, afterCount, staged, metadata) {
    const revision = ++this.lastRevision;
    const afterSelection = new Set(selection);
    this.future = [];
    if (inverse) {
      this.history.push({
        updates: inverse, metadata,
        beforeSelection: this.selection, afterSelection,
        beforeRevision: this.revision, afterRevision: revision,
        beforeCount: this.blocks.size, afterCount,
      });
      let kept = 0;
      for (let i = this.history.length - 1; i >= 0; i--) {
        kept += this.history[i].updates.size;
        if (i < this.history.length - 60 || kept > MAX_HISTORY_CHANGES) {
          this.history.splice(0, i + 1);
          break;
        }
      }
    } else {
      // Older edits cannot be undone across an edit that wasn't recorded.
      this.history = [];
    }
    const changes = new Map();
    for (const [key, after] of updates) changes.set(key, { before: this.blocks.get(key) ?? null, after });
    this.#restore(changes, afterSelection, revision, staged, metadata?.after);
  }

  #restore(changes, keys, revision, staged, metadata) {
    if (staged) this.blocks = staged;
    else for (const [key, change] of changes) {
      if (change.after) this.blocks.set(key, change.after);
      else this.blocks.delete(key);
    }
    if (metadata) Object.assign(this, metadata);
    this.revision = revision;
    const selection = new Set();
    for (const key of keys) if (this.blocks.has(key)) selection.add(key);
    this.selection = selection;
    this.notify({ changes, side: 'after' });
  }

  undo() { return this.#edit(this.#restoreHistory('before')); }

  redo() { return this.#edit(this.#restoreHistory('after')); }

  *#restoreHistory(side) {
    const [from, to] = side === 'before' ? [this.history, this.future] : [this.future, this.history];
    const entry = from.at(-1);
    if (!entry) return false;
    const count = entry[`${side}Count`];
    this.#checkBlockCount(count);
    const { updates: inverse } = entry;
    const changes = new Map();
    const nextInverse = new Map();
    const updates = new Map();
    for (const [key, target] of inverse) {
      const current = this.blocks.get(key) ?? null;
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
    this.#restore(changes, entry[`${side}Selection`], entry[`${side}Revision`], staged, entry.metadata?.[side]);
    return true;
  }
}

function placedBlock(pos, state, blockEntity) {
  return blockEntity ? { pos, state, blockEntity } : { pos, state };
}
