import type { Block, BlockEntity, BlockState, Box } from './scene.ts';

export const CHUNK_SIZE = 16;
const CAPACITY = CHUNK_SIZE ** 3;
export const chunkIndex = (n: number) => Math.floor(n / CHUNK_SIZE);
export const chunkKey = (x: number, y: number, z: number) => `${chunkIndex(x)},${chunkIndex(y)},${chunkIndex(z)}`;
const localIndex = (x: number, y: number, z: number) => (x & 15) + ((z & 15) << 4) + ((y & 15) << 8);
export const chunkOrigin = (key: string) => key.split(',').map(n => Number(n) * CHUNK_SIZE);
const coordinates = (index: number, origin: number[]) => [origin[0] + (index & 15), origin[1] + (index >> 8), origin[2] + ((index >> 4) & 15)];

class BlockSection {
  shared = false;
  size: number;
  cells: Map<number, number> | Uint16Array | Uint32Array | null;
  entities?: Map<number, BlockEntity>;
  cuboid?: { id: number; min: number[]; max: number[]; start: number[]; end: number[] };

  uniform: number;

  constructor(uniform = 0) {
    this.uniform = uniform;
    this.size = uniform ? CAPACITY : 0;
    this.cells = uniform ? null : new Map();
  }

  static box(id: number, min: number[], max: number[]) {
    const section = new BlockSection(id);
    const size = max.map((n, axis) => n - min[axis]);
    section.size = size.reduce((volume, n) => volume * n, 1);
    if (section.size < CAPACITY) {
      const start = min.map(n => n & 15);
      section.cuboid = { id, min, max, start, end: start.map((n, axis) => n + size[axis]) };
      section.uniform = 0;
    }
    return section;
  }

  clone() {
    const section = new BlockSection(this.uniform);
    section.size = this.size;
    section.cells = this.cells instanceof Map ? new Map(this.cells) : this.cells?.slice() ?? null;
    if (this.entities) section.entities = new Map(this.entities);
    section.cuboid = this.cuboid;
    return section;
  }

  id(index: number) {
    const { cells, cuboid } = this;
    if (cuboid) {
      const x = index & 15, y = index >> 8, z = (index >> 4) & 15;
      const { start, end } = cuboid;
      return x >= start[0] && x < end[0] && y >= start[1] && y < end[1] && z >= start[2] && z < end[2] ? cuboid.id : 0;
    }
    return cells instanceof Map ? cells.get(index) ?? 0 : cells ? cells[index] : this.uniform;
  }

  set(index: number, id: number, entity?: BlockEntity) {
    const before = this.id(index);
    if (entity) (this.entities ??= new Map()).set(index, entity);
    else this.entities?.delete(index);
    if (before === id) return;
    this.size += Number(Boolean(id)) - Number(Boolean(before));
    let cells = this.cells;
    if (!cells) {
      const stored = this.cuboid?.id ?? this.uniform;
      cells = stored > 65535 || id > 65535 ? new Uint32Array(CAPACITY) : new Uint16Array(CAPACITY);
      if (this.cuboid) {
        for (const i of this.indices()) cells[i] = stored;
        this.cuboid = undefined;
      } else cells.fill(stored);
      this.uniform = 0;
      this.cells = cells;
    }
    if (cells instanceof Map) {
      if (id) cells.set(index, id);
      else cells.delete(index);
      if (cells.size < 128) return;
      const dense = [...cells.values()].some(value => value > 65535) ? new Uint32Array(CAPACITY) : new Uint16Array(CAPACITY);
      for (const [cell, value] of cells) dense[cell] = value;
      this.cells = dense;
    } else {
      if (id > 65535 && cells instanceof Uint16Array) this.cells = cells = new Uint32Array(cells);
      cells[index] = id;
    }
  }

  *indices() {
    if (this.cuboid) {
      const { start, end } = this.cuboid;
      for (let y = start[1]; y < end[1]; y++) for (let z = start[2]; z < end[2]; z++) for (let x = start[0]; x < end[0]; x++) {
        yield localIndex(x, y, z);
      }
    } else if (this.cells instanceof Map) yield* this.cells.keys();
    else for (let index = 0; index < CAPACITY; index++) if (!this.cells || this.cells[index]) yield index;
  }
}

export type SectionChanges = ReadonlyMap<string, BlockSection | undefined>;

export class BlockStore {
  #sections = new Map<string, BlockSection>();
  #size = 0;
  #bounds: Box | null | undefined;

  private palette: { states: BlockState[]; ids: Map<string, number>; cached: WeakMap<BlockState, number> };

  constructor(palette: BlockStore['palette'] = {
    states: [], ids: new Map(), cached: new WeakMap(),
  }) { this.palette = palette; }

  get size() { return this.#size; }
  get sectionCount() { return this.#sections.size; }
  sectionKeys() { return this.#sections.keys(); }
  hasSection(key: string) { return this.#sections.has(key); }
  sectionSize(key: string) { return this.#sections.get(key)?.size ?? 0; }

  #id(state: BlockState) {
    const { states, ids, cached } = this.palette;
    let id = cached.get(state);
    if (id !== undefined) return id;
    const key = JSON.stringify(state);
    id = ids.get(key);
    if (id === undefined) {
      id = states.push(state);
      ids.set(key, id);
    }
    cached.set(state, id);
    return id;
  }

  emptyCopy() { return new BlockStore(this.palette); }

  copy() {
    const copy = this.emptyCopy();
    copy.#sections = new Map(this.#sections);
    copy.#size = this.#size;
    for (const section of copy.#sections.values()) section.shared = true;
    return copy;
  }

  section(key: string) { return this.#sections.get(key); }

  replaceSections(sections: SectionChanges) {
    for (const [key, section] of sections) {
      this.#size += (section?.size ?? 0) - this.sectionSize(key);
      if (section?.size) {
        section.shared = true;
        this.#sections.set(key, section);
      } else this.#sections.delete(key);
    }
    this.#bounds = undefined;
  }

  get(key: string) {
    const [x, y, z] = key.split(',').map(Number);
    return this.at(x, y, z);
  }

  has(key: string) { return this.get(key) !== undefined; }

  at(x: number, y: number, z: number, section = this.#sections.get(chunkKey(x, y, z))) {
    if (!section) return undefined;
    const index = localIndex(x, y, z);
    const id = section.id(index);
    if (!id) return undefined;
    const blockEntity = section.entities?.get(index);
    const block: Block = { pos: [x, y, z], state: this.palette.states[id - 1] };
    if (blockEntity) block.blockEntity = blockEntity;
    return block;
  }

  cuboid(key: string, origin = chunkOrigin(key), section = this.#sections.get(key)) {
    if (!section || section.entities?.size) return undefined;
    if (section.uniform) return { state: this.palette.states[section.uniform - 1], min: origin, max: origin.map(n => n + CHUNK_SIZE) };
    if (section.cuboid) {
      const { id, min, max } = section.cuboid;
      return { state: this.palette.states[id - 1], min, max };
    }
  }

  set(key: string, block: Block) {
    if (key !== block.pos.join(',')) throw new Error('方块坐标与索引不一致。');
    this.write(block.pos, block);
    return this;
  }

  write([x, y, z]: number[], block: Block | null) {
    const key = chunkKey(x, y, z);
    let section = this.#sections.get(key);
    if (!section && !block) return;
    const before = section?.size ?? 0;
    if (!section || section.shared) section = section?.clone() ?? new BlockSection();
    const id = block ? this.#id(block.state) : 0;
    section.set(localIndex(x, y, z), id, block?.blockEntity);
    if (before < CAPACITY && section.size === CAPACITY && !section.entities?.size &&
      ArrayBuffer.isView(section.cells) && section.cells.every(value => value === id)) {
      section = new BlockSection(id);
    }
    if (section.size) this.#sections.set(key, section);
    else this.#sections.delete(key);
    this.#size += section.size - before;
    this.#bounds = undefined;
  }

  *keysInBox({ min, max }: Pick<Box, 'min' | 'max'>, includeEmpty = false) {
    const [x0, y0, z0] = min.map(chunkIndex);
    const [x1, y1, z1] = max.map(chunkIndex);
    if (!includeEmpty && (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1) > this.sectionCount) {
      for (const key of this.sectionKeys()) {
        const [x, y, z] = chunkOrigin(key);
        if (x >= x0 * CHUNK_SIZE && x <= x1 * CHUNK_SIZE && y >= y0 * CHUNK_SIZE && y <= y1 * CHUNK_SIZE && z >= z0 * CHUNK_SIZE && z <= z1 * CHUNK_SIZE) yield key;
      }
    } else {
      for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
        const key = `${x},${y},${z}`;
        if (includeEmpty || this.hasSection(key)) yield key;
      }
    }
  }

  editSection(key: string, { min, max }: Pick<Box, 'min' | 'max'>, state?: BlockState, entity?: BlockEntity,
    preserveEntity = false, hollow = false, sameEntity?: (a?: BlockEntity, b?: BlockEntity) => boolean) {
    const before = this.#sections.get(key);
    const origin = chunkOrigin(key);
    const start = origin.map((n, axis) => Math.max(n, min[axis]));
    const end = origin.map((n, axis) => Math.min(n + CHUNK_SIZE - 1, max[axis]));
    const full = start.every((n, axis) => end[axis] - n + 1 === CHUNK_SIZE);
    const interior = hollow && start.every((n, axis) => n > min[axis] && end[axis] < max[axis]);
    const id = state && !interior ? this.#id(state) : 0;
    if (full && !id) return { section: undefined, changed: before?.size ?? 0 };
    if (!before && !hollow && !entity && id) {
      const section = BlockSection.box(id, start, end.map(n => n + 1));
      return { section, changed: section.size };
    }
    if (before && !hollow && !entity && !before.entities?.size) {
      if (full && before.uniform) {
        return { section: new BlockSection(id), changed: before.uniform === id ? 0 : CAPACITY };
      }
      const cuboid = before.cuboid;
      if (cuboid && start.every((n, axis) => n === cuboid.min[axis] && end[axis] + 1 === cuboid.max[axis])) {
        return { section: id ? BlockSection.box(id, cuboid.min, cuboid.max) : undefined, changed: cuboid.id === id ? 0 : before.size };
      }
    }
    if (!before && !id) return { section: undefined, changed: 0 };
    let section: BlockSection | undefined;
    let changed = 0;
    for (let y = start[1]; y <= end[1]; y++) for (let z = start[2]; z <= end[2]; z++) for (let x = start[0]; x <= end[0]; x++) {
      const cell = localIndex(x, y, z);
      const next = hollow && x > min[0] && x < max[0] && y > min[1] && y < max[1] && z > min[2] && z < max[2] ? 0 : id;
      const old = before?.id(cell) ?? 0;
      const oldEntity = before?.entities?.get(cell);
      const nextEntity = !next ? undefined : preserveEntity && old && this.palette.states[old - 1].name === state!.name ? oldEntity : entity;
      if (old === next && (oldEntity === nextEntity || sameEntity?.(oldEntity, nextEntity))) continue;
      (section ??= before?.clone() ?? new BlockSection()).set(cell, next, nextEntity);
      changed++;
    }
    if (section && !hollow && id && !section.entities?.size) {
      if (full) section = new BlockSection(id);

    }
    return { section: section?.size ? section : undefined, changed };
  }

  *sectionValues(key: string, boundary = false, section = this.#sections.get(key)) {
    if (!section) return;
    const origin = chunkOrigin(key);
    for (const index of section.indices()) {
      if (boundary) {
        const x = index & 15, y = index >> 8, z = (index >> 4) & 15;
        if (x && x < 15 && y && y < 15 && z && z < 15) continue;
      }
      const [x, y, z] = coordinates(index, origin);
      yield this.at(x, y, z, section)!;
    }
  }

  *orderedValues(offset: number) {
    const sections = [...this.#sections].map(([key, section]) => ({ origin: chunkOrigin(key), section }));
    sections.sort((a, b) => a.origin[1] - b.origin[1] || a.origin[2] - b.origin[2] || a.origin[0] - b.origin[0]);
    for (let start = 0; start < sections.length;) {
      const y0 = sections[start].origin[1];
      let end = start;
      let count = 0;
      while (end < sections.length && sections[end].origin[1] === y0) count += sections[end++].section.size;
      if (offset >= count) offset -= count;
      else for (let y = y0; y < y0 + CHUNK_SIZE; y++) {
        for (let row = start; row < end;) {
          const z0 = sections[row].origin[2];
          let next = row + 1;
          while (next < end && sections[next].origin[2] === z0) next++;
          for (let z = z0; z < z0 + CHUNK_SIZE; z++) for (let i = row; i < next; i++) {
            const { origin: [x0], section } = sections[i];
            for (let x = x0; x < x0 + CHUNK_SIZE; x++) {
              if (offset) {
                if (section.id(localIndex(x, y, z))) offset--;
              } else {
                const block = this.at(x, y, z, section);
                if (block) yield block;
              }
            }
          }
          row = next;
        }
      }
      start = end;
    }
  }

  *values() {
    for (const key of this.sectionKeys()) yield* this.sectionValues(key);
  }

  *[Symbol.iterator](): IterableIterator<[string, Block]> {
    for (const block of this.values()) yield [block.pos.join(','), block];
  }

  *keys() { for (const [key] of this) yield key; }

  get bounds(): Box | null {
    if (this.#bounds !== undefined) return this.#bounds;
    if (!this.size) return this.#bounds = null;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const [key, section] of this.#sections) {
      const origin = chunkOrigin(key);
      const limit = origin.map(n => n + CHUNK_SIZE - 1);
      if (origin.every((n, axis) => n >= min[axis] && limit[axis] <= max[axis])) continue;
      if (section.size === CAPACITY || section.cuboid) {
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis], section.cuboid?.min[axis] ?? origin[axis]);
          max[axis] = Math.max(max[axis], section.cuboid ? section.cuboid.max[axis] - 1 : limit[axis]);
        }
      } else for (const index of section.indices()) {
        const pos = coordinates(index, origin);
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis], pos[axis]);
          max[axis] = Math.max(max[axis], pos[axis]);
        }
      }
    }
    return this.#bounds = { min, max, size: min.map((n, axis) => max[axis] - n + 1) };
  }
}
