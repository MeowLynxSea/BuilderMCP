import type { Block, BlockEntity, BlockState, Box } from './scene.ts';

export const CHUNK_SIZE = 16;
const CAPACITY = CHUNK_SIZE ** 3;
export const chunkIndex = (n: number) => n >> 4;
export const chunkKey = (x: number, y: number, z: number) => `${x >> 4},${y >> 4},${z >> 4}`;
export const localIndex = (x: number, y: number, z: number) => (x & 15) + ((z & 15) << 4) + ((y & 15) << 8);
export const chunkOrigin = (key: string) => {
  const first = key.indexOf(',');
  const second = key.indexOf(',', first + 1);
  return [Number(key.slice(0, first)) * CHUNK_SIZE, Number(key.slice(first + 1, second)) * CHUNK_SIZE, Number(key.slice(second + 1)) * CHUNK_SIZE];
};
export const coordinates = (index: number, origin: number[]) => [origin[0] + (index & 15), origin[1] + (index >> 8), origin[2] + ((index >> 4) & 15)];

export function parseTriple(key: string): [number, number, number] {
  const first = key.indexOf(',');
  const second = key.indexOf(',', first + 1);
  return [Number(key.slice(0, first)), Number(key.slice(first + 1, second)), Number(key.slice(second + 1))];
}

export class BlockSection {
  shared = false;
  size: number;
  cells: Map<number, number> | Uint8Array | Uint16Array | Uint32Array | null;
  entities?: Map<number, BlockEntity>;
  cuboid?: { id: number; min: number[]; max: number[]; start: number[]; end: number[] };

  uniform: number;
  #layerMask = -1;
  #pooledCells = false;

  constructor(uniform = 0) {
    this.uniform = uniform;
    this.size = uniform ? CAPACITY : 0;
    this.cells = uniform ? null : new Map();
  }

  static box(id: number, min: number[], max: number[]) {
    const section = new BlockSection(id);
    const sx = max[0] - min[0], sy = max[1] - min[1], sz = max[2] - min[2];
    section.size = sx * sy * sz;
    if (section.size < CAPACITY) {
      const startX = min[0] & 15, startY = min[1] & 15, startZ = min[2] & 15;
      section.cuboid = { id, min, max, start: [startX, startY, startZ], end: [startX + sx, startY + sy, startZ + sz] };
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
    section.#layerMask = this.#layerMask;
    return section;
  }

  get occupiedLayers(): number {
    if (this.#layerMask >= 0) return this.#layerMask;
    if (this.size === CAPACITY) return 0xffff;
    let mask = 0;
    const { cells, cuboid } = this;
    if (cuboid) mask = (1 << cuboid.end[1]) - (1 << cuboid.start[1]);
    else if (cells instanceof Map) {
      for (const index of cells.keys()) mask |= 1 << (index >> 8);
    } else if (cells) {
      for (let y = 0; y < 16; y++) {
        const end = (y + 1) << 8;
        for (let i = y << 8; i < end; i++) if (cells[i]) { mask |= 1 << y; break; }
      }
    }
    return this.#layerMask = mask;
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

  usePooledCells(cells: Uint8Array | Uint16Array | Uint32Array) {
    this.cells = cells;
    this.#pooledCells = true;
  }

  set(index: number, id: number, entity?: BlockEntity) {
    let cells = this.cells;
    if (this.#pooledCells && cells && !(cells instanceof Map) && cells[index] !== id) {
      this.cells = cells = cells.slice();
      this.#pooledCells = false;
    }
    if (!entity && !this.entities && cells && !(cells instanceof Map) &&
      (cells instanceof Uint32Array || (cells instanceof Uint16Array ? id <= 65535 : id <= 255))) {
      const before = cells[index];
      if (before === id) return;
      if (!before || !id) this.#layerMask = -1;
      this.size += (id ? 1 : 0) - (before ? 1 : 0);
      cells[index] = id;
      return;
    }
    const before = this.id(index);
    if (entity) (this.entities ??= new Map()).set(index, entity);
    else this.entities?.delete(index);
    if (before === id) return;
    if (!before || !id) this.#layerMask = -1;
    this.size += (id ? 1 : 0) - (before ? 1 : 0);
    if (!cells) {
      const stored = this.cuboid?.id ?? this.uniform;
      const maxId = stored > id ? stored : id;
      cells = maxId > 65535 ? new Uint32Array(CAPACITY) : maxId > 255 ? new Uint16Array(CAPACITY) : new Uint8Array(CAPACITY);
      if (this.cuboid) {
        const { start, end } = this.cuboid;
        for (let y = start[1]; y < end[1]; y++) {
          const yOff = y << 8;
          for (let z = start[2]; z < end[2]; z++) {
            const yzOff = yOff + (z << 4);
            for (let x = start[0]; x < end[0]; x++) cells[yzOff + x] = stored;
          }
        }
        this.cuboid = undefined;
      } else cells.fill(stored);
      this.uniform = 0;
      this.cells = cells;
    }
    if (cells instanceof Map) {
      if (id) cells.set(index, id);
      else cells.delete(index);
      if (cells.size < 128) return;
      let maxId = id;
      for (const value of cells.values()) {
        if (value > maxId) {
          maxId = value;
          if (maxId > 65535) break;
        }
      }
      const dense = maxId > 65535 ? new Uint32Array(CAPACITY) : maxId > 255 ? new Uint16Array(CAPACITY) : new Uint8Array(CAPACITY);
      for (const [cell, value] of cells) dense[cell] = value;
      this.cells = dense;
    } else {
      if (id > 65535 && !(cells instanceof Uint32Array)) this.cells = cells = new Uint32Array(cells);
      else if (id > 255 && cells instanceof Uint8Array) this.cells = cells = new Uint16Array(cells);
      cells[index] = id;
    }
  }

  tryCompactUniform(): BlockSection {
    if (this.size === CAPACITY && !this.entities?.size && ArrayBuffer.isView(this.cells)) {
      const first = this.cells[0];
      if (first) {
        for (let i = 1; i < CAPACITY; i++) if (this.cells[i] !== first) return this;
        return new BlockSection(first);
      }
    }
    return this;
  }

  *indices() {
    if (this.cuboid) {
      const { start, end } = this.cuboid;
      for (let y = start[1]; y < end[1]; y++) for (let z = start[2]; z < end[2]; z++) for (let x = start[0]; x < end[0]; x++) {
        yield localIndex(x, y, z);
      }
    } else if (this.cells instanceof Map) yield* this.cells.keys();
    else if (this.cells) {
      const mask = this.occupiedLayers;
      for (let y = 0; y < 16; y++) if (mask & (1 << y)) {
        const end = (y + 1) << 8;
        for (let index = y << 8; index < end; index++) if (this.cells[index]) yield index;
      }
    } else for (let index = 0; index < CAPACITY; index++) yield index;
  }
}

export type SectionChanges = ReadonlyMap<string, BlockSection | undefined>;

export interface SectionBatchResult {
  sections: Map<string, BlockSection | undefined>;
  inverse: Map<string, BlockSection | undefined>;
  changed: number;
  sizeDelta: number;
}

export class SectionStager {
  #store: BlockStore;
  #staged = new Map<string, BlockSection>();
  #inverse = new Map<string, BlockSection | undefined>();
  #lastCx = NaN;
  #lastCy = NaN;
  #lastCz = NaN;
  #lastKey = '';
  #lastSection: BlockSection | undefined;
  changed = 0;
  sizeDelta = 0;

  constructor(store: BlockStore) {
    this.#store = store;
  }

  #locate(x: number, y: number, z: number): BlockSection | undefined {
    const cx = x >> 4, cy = y >> 4, cz = z >> 4;
    if (cx === this.#lastCx && cy === this.#lastCy && cz === this.#lastCz) return this.#lastSection;
    const key = `${cx},${cy},${cz}`;
    this.#lastCx = cx; this.#lastCy = cy; this.#lastCz = cz;
    this.#lastKey = key;
    const staged = this.#staged.get(key);
    this.#lastSection = staged ?? this.#store.section(key);
    return this.#lastSection;
  }

  #ensureMutable(): BlockSection {
    let section = this.#staged.get(this.#lastKey);
    if (!section) {
      const original = this.#store.section(this.#lastKey);
      this.#inverse.set(this.#lastKey, original);
      section = original ? original.clone() : new BlockSection();
      this.#staged.set(this.#lastKey, section);
      this.#lastSection = section;
    }
    return section;
  }

  write(
    x: number, y: number, z: number,
    id: number, entity: BlockEntity | undefined,
    preserveEntity: boolean, stateName: string | undefined,
    sameEntity: (a?: BlockEntity, b?: BlockEntity) => boolean,
  ) {
    const current = this.#locate(x, y, z);
    const index = localIndex(x, y, z);
    const oldId = current ? current.id(index) : 0;
    const oldEntity = current?.entities?.get(index);
    const nextEntity = !id ? undefined : preserveEntity && oldId && this.#store.stateById(oldId).name === stateName ? oldEntity : entity;
    if (oldId === id && (oldEntity === nextEntity || sameEntity(oldEntity, nextEntity))) return;
    const section = this.#ensureMutable();
    const beforeSize = section.size;
    section.set(index, id, nextEntity);
    this.sizeDelta += section.size - beforeSize;
    this.changed++;
  }

  finish(sameEntity?: (a?: BlockEntity, b?: BlockEntity) => boolean): SectionBatchResult {
    const sections = new Map<string, BlockSection | undefined>();
    const inverse = new Map<string, BlockSection | undefined>();
    let changed = 0;
    for (const [key, raw] of this.#staged) {
      const original = this.#inverse.get(key);
      const section = raw.size ? raw.tryCompactUniform() : undefined;
      let diff = 0;
      if (!original) {
        diff = section?.size ?? 0;
      } else if (!section) {
        diff = original.size;
      } else if (!original.entities?.size && !section.entities?.size && original.uniform && section.uniform) {
        diff = original.uniform === section.uniform ? 0 : CAPACITY;
      } else if (!original.entities?.size && !section.entities?.size &&
        original.cells instanceof Map && section.cells instanceof Map) {
        for (const [idx, val] of section.cells) if (original.cells.get(idx) !== val) diff++;
        for (const idx of original.cells.keys()) if (!section.cells.has(idx)) diff++;
      } else {
        const hasEntities = Boolean(original.entities?.size || section.entities?.size);
        for (let i = 0; i < CAPACITY; i++) {
          const a = original.id(i);
          const b = section.id(i);
          if (a !== b) { diff++; continue; }
          if (hasEntities) {
            const ea = original.entities?.get(i);
            const eb = section.entities?.get(i);
            if (ea !== eb && !sameEntity?.(ea, eb)) diff++;
          }
        }
      }
      if (diff) {
        sections.set(key, section);
        inverse.set(key, original);
        changed += diff;
      }
    }
    return { sections, inverse, changed, sizeDelta: this.sizeDelta };
  }
}

export class BlockStore {
  #sections = new Map<string, BlockSection>();
  #size = 0;
  #bounds: Box | null | undefined;
  #cacheCx = NaN;
  #cacheCy = NaN;
  #cacheCz = NaN;
  #cacheSection: BlockSection | undefined;

  private palette: { states: BlockState[]; ids: Map<string, number>; cached: WeakMap<BlockState, number> };

  constructor(palette: BlockStore['palette'] = {
    states: [], ids: new Map(), cached: new WeakMap(),
  }) { this.palette = palette; }

  get size() { return this.#size; }
  get sectionCount() { return this.#sections.size; }
  sectionKeys() { return this.#sections.keys(); }
  hasSection(key: string) { return this.#sections.has(key); }
  sectionSize(key: string) { return this.#sections.get(key)?.size ?? 0; }
  paletteStates(): readonly BlockState[] { return this.palette.states; }
  paletteId(state: BlockState): number { return this.#id(state); }
  stateById(id: number): BlockState { return this.palette.states[id - 1]; }

  #invalidateCache() {
    this.#cacheCx = NaN;
    this.#cacheSection = undefined;
  }

  #sectionAt(x: number, y: number, z: number): BlockSection | undefined {
    const cx = x >> 4, cy = y >> 4, cz = z >> 4;
    if (cx === this.#cacheCx && cy === this.#cacheCy && cz === this.#cacheCz) return this.#cacheSection;
    const section = this.#sections.get(`${cx},${cy},${cz}`);
    this.#cacheCx = cx; this.#cacheCy = cy; this.#cacheCz = cz;
    this.#cacheSection = section;
    return section;
  }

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
  stageSections() { return new SectionStager(this); }

  replaceSections(sections: SectionChanges) {
    for (const [key, section] of sections) {
      this.#size += (section?.size ?? 0) - this.sectionSize(key);
      if (section?.size) {
        section.shared = true;
        this.#sections.set(key, section);
      } else this.#sections.delete(key);
    }
    this.#bounds = undefined;
    this.#invalidateCache();
  }

  get(key: string) {
    const [x, y, z] = parseTriple(key);
    return this.at(x, y, z);
  }

  has(key: string) {
    const [x, y, z] = parseTriple(key);
    return this.hasAt(x, y, z);
  }

  idAt(x: number, y: number, z: number): number {
    const section = this.#sectionAt(x, y, z);
    return section ? section.id(localIndex(x, y, z)) : 0;
  }

  hasAt(x: number, y: number, z: number): boolean {
    const section = this.#sectionAt(x, y, z);
    return section ? section.id(localIndex(x, y, z)) !== 0 : false;
  }

  stateAt(x: number, y: number, z: number): BlockState | undefined {
    const section = this.#sectionAt(x, y, z);
    if (!section) return undefined;
    const id = section.id(localIndex(x, y, z));
    return id ? this.palette.states[id - 1] : undefined;
  }

  entityAt(x: number, y: number, z: number): BlockEntity | undefined {
    const section = this.#sectionAt(x, y, z);
    return section?.entities?.get(localIndex(x, y, z));
  }

  at(x: number, y: number, z: number, section = this.#sectionAt(x, y, z)) {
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
    if (section.uniform) return { state: this.palette.states[section.uniform - 1], min: origin, max: [origin[0] + CHUNK_SIZE, origin[1] + CHUNK_SIZE, origin[2] + CHUNK_SIZE] };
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
    this.#invalidateCache();
  }

  *keysInBox({ min, max }: Pick<Box, 'min' | 'max'>, includeEmpty = false) {
    const x0 = min[0] >> 4, y0 = min[1] >> 4, z0 = min[2] >> 4;
    const x1 = max[0] >> 4, y1 = max[1] >> 4, z1 = max[2] >> 4;
    if (!includeEmpty && (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1) > this.sectionCount) {
      const ox0 = x0 * CHUNK_SIZE, ox1 = x1 * CHUNK_SIZE;
      const oy0 = y0 * CHUNK_SIZE, oy1 = y1 * CHUNK_SIZE;
      const oz0 = z0 * CHUNK_SIZE, oz1 = z1 * CHUNK_SIZE;
      for (const key of this.sectionKeys()) {
        const [x, y, z] = chunkOrigin(key);
        if (x >= ox0 && x <= ox1 && y >= oy0 && y <= oy1 && z >= oz0 && z <= oz1) yield key;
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
    const [ox, oy, oz] = chunkOrigin(key);
    const sx = ox > min[0] ? ox : min[0];
    const sy = oy > min[1] ? oy : min[1];
    const sz = oz > min[2] ? oz : min[2];
    const ex = ox + 15 < max[0] ? ox + 15 : max[0];
    const ey = oy + 15 < max[1] ? oy + 15 : max[1];
    const ez = oz + 15 < max[2] ? oz + 15 : max[2];
    const full = ex - sx === 15 && ey - sy === 15 && ez - sz === 15;
    const interior = hollow && sx > min[0] && ex < max[0] && sy > min[1] && ey < max[1] && sz > min[2] && ez < max[2];
    const id = state && !interior ? this.#id(state) : 0;
    if (full && !id) return { section: undefined, changed: before?.size ?? 0 };
    if (!before && !hollow && !entity && id) {
      const section = BlockSection.box(id, [sx, sy, sz], [ex + 1, ey + 1, ez + 1]);
      return { section, changed: section.size };
    }
    if (before && !hollow && !entity && !before.entities?.size) {
      if (full) {
        if (before.uniform) {
          return { section: new BlockSection(id), changed: before.uniform === id ? 0 : CAPACITY };
        }
        if (before.cuboid) {
          return { section: new BlockSection(id), changed: before.cuboid.id === id ? CAPACITY - before.size : CAPACITY };
        }
        if (before.cells instanceof Map) {
          let same = 0;
          for (const value of before.cells.values()) if (value === id) same++;
          return { section: new BlockSection(id), changed: CAPACITY - same };
        }
        if (before.cells) {
          let same = 0;
          const cells = before.cells;
          for (let i = 0; i < CAPACITY; i++) if (cells[i] === id) same++;
          return { section: new BlockSection(id), changed: CAPACITY - same };
        }
      }
      const cuboid = before.cuboid;
      if (cuboid && sx === cuboid.min[0] && sy === cuboid.min[1] && sz === cuboid.min[2] &&
        ex + 1 === cuboid.max[0] && ey + 1 === cuboid.max[1] && ez + 1 === cuboid.max[2]) {
        return { section: id ? BlockSection.box(id, cuboid.min, cuboid.max) : undefined, changed: cuboid.id === id ? 0 : before.size };
      }
    }
    if (!before && !id) return { section: undefined, changed: 0 };
    let section: BlockSection | undefined;
    let changed = 0;
    const stateName = state?.name;
    const min0 = min[0], min1 = min[1], min2 = min[2];
    const max0 = max[0], max1 = max[1], max2 = max[2];
    const hasBeforeEntities = Boolean(before?.entities?.size);
    for (let y = sy; y <= ey; y++) {
      const yInterior = hollow && y > min1 && y < max1;
      const yOff = (y & 15) << 8;
      for (let z = sz; z <= ez; z++) {
        const yzInterior = yInterior && z > min2 && z < max2;
        const yzOff = yOff + ((z & 15) << 4);
        for (let x = sx; x <= ex; x++) {
          const cell = yzOff + (x & 15);
          const next = yzInterior && x > min0 && x < max0 ? 0 : id;
          const old = before ? before.id(cell) : 0;
          const oldEntity = hasBeforeEntities ? before!.entities!.get(cell) : undefined;
          const nextEntity = !next ? undefined : preserveEntity && old && this.palette.states[old - 1].name === stateName ? oldEntity : entity;
          if (old === next && (oldEntity === nextEntity || sameEntity?.(oldEntity, nextEntity))) continue;
          (section ??= before?.clone() ?? new BlockSection()).set(cell, next, nextEntity);
          changed++;
        }
      }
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

  #countSectionInBox(section: BlockSection, ox: number, oy: number, oz: number,
    minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): number {
    const sx = ox > minX ? ox : minX;
    const sy = oy > minY ? oy : minY;
    const sz = oz > minZ ? oz : minZ;
    const ex = ox + 15 < maxX ? ox + 15 : maxX;
    const ey = oy + 15 < maxY ? oy + 15 : maxY;
    const ez = oz + 15 < maxZ ? oz + 15 : maxZ;
    if (sx > ex || sy > ey || sz > ez) return 0;
    if (sx === ox && sy === oy && sz === oz && ex === ox + 15 && ey === oy + 15 && ez === oz + 15) return section.size;
    if (section.uniform) return (ex - sx + 1) * (ey - sy + 1) * (ez - sz + 1);
    if (section.cuboid) {
      const { min, max } = section.cuboid;
      const cx0 = sx > min[0] ? sx : min[0];
      const cy0 = sy > min[1] ? sy : min[1];
      const cz0 = sz > min[2] ? sz : min[2];
      const cx1 = ex < max[0] - 1 ? ex : max[0] - 1;
      const cy1 = ey < max[1] - 1 ? ey : max[1] - 1;
      const cz1 = ez < max[2] - 1 ? ez : max[2] - 1;
      return cx0 <= cx1 && cy0 <= cy1 && cz0 <= cz1 ? (cx1 - cx0 + 1) * (cy1 - cy0 + 1) * (cz1 - cz0 + 1) : 0;
    }
    const lx0 = sx - ox, ly0 = sy - oy, lz0 = sz - oz;
    const lx1 = ex - ox, ly1 = ey - oy, lz1 = ez - oz;
    let count = 0;
    if (section.cells instanceof Map) {
      for (const index of section.cells.keys()) {
        const lx = index & 15, ly = index >> 8, lz = (index >> 4) & 15;
        if (lx >= lx0 && lx <= lx1 && ly >= ly0 && ly <= ly1 && lz >= lz0 && lz <= lz1) count++;
      }
    } else if (section.cells) {
      const cells = section.cells;
      for (let y = ly0; y <= ly1; y++) {
        const yOff = y << 8;
        for (let z = lz0; z <= lz1; z++) {
          const yzOff = yOff + (z << 4);
          for (let x = lx0; x <= lx1; x++) if (cells[yzOff + x]) count++;
        }
      }
    }
    return count;
  }

  orderedValuesInBox({ min, max }: Pick<Box, 'min' | 'max'>, offset: number, limit: number): { total: number; items: Block[] } {
    const minX = min[0], minY = min[1], minZ = min[2];
    const maxX = max[0], maxY = max[1], maxZ = max[2];
    const sections: { ox: number; oy: number; oz: number; section: BlockSection; count: number }[] = [];
    let total = 0;
    for (const key of this.keysInBox({ min, max })) {
      const section = this.#sections.get(key)!;
      const [ox, oy, oz] = chunkOrigin(key);
      const count = this.#countSectionInBox(section, ox, oy, oz, minX, minY, minZ, maxX, maxY, maxZ);
      if (count) {
        sections.push({ ox, oy, oz, section, count });
        total += count;
      }
    }
    const items: Block[] = [];
    if (offset >= total || limit <= 0) return { total, items };
    sections.sort((a, b) => a.oy - b.oy || a.oz - b.oz || a.ox - b.ox);
    let skip = offset;
    for (let start = 0; start < sections.length && items.length < limit;) {
      const y0 = sections[start].oy;
      let end = start;
      let slabCount = 0;
      while (end < sections.length && sections[end].oy === y0) slabCount += sections[end++].count;
      if (skip >= slabCount) {
        skip -= slabCount;
      } else {
        const yStart = y0 > minY ? y0 : minY;
        const yEnd = y0 + 15 < maxY ? y0 + 15 : maxY;
        for (let y = yStart; y <= yEnd && items.length < limit; y++) {
          for (let row = start; row < end && items.length < limit;) {
            const z0 = sections[row].oz;
            let next = row + 1;
            while (next < end && sections[next].oz === z0) next++;
            const zStart = z0 > minZ ? z0 : minZ;
            const zEnd = z0 + 15 < maxZ ? z0 + 15 : maxZ;
            for (let z = zStart; z <= zEnd && items.length < limit; z++) {
              for (let i = row; i < next && items.length < limit; i++) {
                const { ox, section } = sections[i];
                const xStart = ox > minX ? ox : minX;
                const xEnd = ox + 15 < maxX ? ox + 15 : maxX;
                for (let x = xStart; x <= xEnd && items.length < limit; x++) {
                  const id = section.id(localIndex(x, y, z));
                  if (!id) continue;
                  if (skip) skip--;
                  else items.push(this.at(x, y, z, section)!);
                }
              }
            }
            row = next;
          }
        }
      }
      start = end;
    }
    return { total, items };
  }

  countByNameInBox({ min, max }: Pick<Box, 'min' | 'max'>): Map<string, number> {
    const minX = min[0], minY = min[1], minZ = min[2];
    const maxX = max[0], maxY = max[1], maxZ = max[2];
    const states = this.palette.states;
    const byId = new Map<number, number>();
    const addId = (id: number, count: number) => byId.set(id, (byId.get(id) ?? 0) + count);
    for (const key of this.keysInBox({ min, max })) {
      const section = this.#sections.get(key)!;
      const [ox, oy, oz] = chunkOrigin(key);
      const sx = ox > minX ? ox : minX;
      const sy = oy > minY ? oy : minY;
      const sz = oz > minZ ? oz : minZ;
      const ex = ox + 15 < maxX ? ox + 15 : maxX;
      const ey = oy + 15 < maxY ? oy + 15 : maxY;
      const ez = oz + 15 < maxZ ? oz + 15 : maxZ;
      if (sx > ex || sy > ey || sz > ez) continue;
      if (section.uniform) {
        addId(section.uniform, (ex - sx + 1) * (ey - sy + 1) * (ez - sz + 1));
      } else if (section.cuboid) {
        const { id, min: cmin, max: cmax } = section.cuboid;
        const cx0 = sx > cmin[0] ? sx : cmin[0];
        const cy0 = sy > cmin[1] ? sy : cmin[1];
        const cz0 = sz > cmin[2] ? sz : cmin[2];
        const cx1 = ex < cmax[0] - 1 ? ex : cmax[0] - 1;
        const cy1 = ey < cmax[1] - 1 ? ey : cmax[1] - 1;
        const cz1 = ez < cmax[2] - 1 ? ez : cmax[2] - 1;
        if (cx0 <= cx1 && cy0 <= cy1 && cz0 <= cz1) addId(id, (cx1 - cx0 + 1) * (cy1 - cy0 + 1) * (cz1 - cz0 + 1));
      } else {
        const lx0 = sx - ox, ly0 = sy - oy, lz0 = sz - oz;
        const lx1 = ex - ox, ly1 = ey - oy, lz1 = ez - oz;
        if (section.cells instanceof Map) {
          for (const [index, id] of section.cells) {
            const lx = index & 15, ly = index >> 8, lz = (index >> 4) & 15;
            if (lx >= lx0 && lx <= lx1 && ly >= ly0 && ly <= ly1 && lz >= lz0 && lz <= lz1) addId(id, 1);
          }
        } else if (section.cells) {
          const cells = section.cells;
          for (let y = ly0; y <= ly1; y++) {
            const yOff = y << 8;
            for (let z = lz0; z <= lz1; z++) {
              const yzOff = yOff + (z << 4);
              for (let x = lx0; x <= lx1; x++) {
                const id = cells[yzOff + x];
                if (id) addId(id, 1);
              }
            }
          }
        }
      }
    }
    const counts = new Map<string, number>();
    for (const [id, count] of byId) {
      const name = states[id - 1].name;
      counts.set(name, (counts.get(name) ?? 0) + count);
    }
    return counts;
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
