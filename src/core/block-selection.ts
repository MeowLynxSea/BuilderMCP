import { BlockSection, CHUNK_SIZE, chunkKey, chunkOrigin, coordinates, localIndex, parseTriple } from './block-store.ts';
import type { BlockStore } from './block-store.ts';
import type { Block, BlockState, Box } from './scene.ts';

const SECTION_CELLS = CHUNK_SIZE ** 3;
type SectionBox = Pick<Box, 'min' | 'max'>;

export interface SelectionSummary {
  count: number;
  bounds: Box | null;
  states: ReadonlySet<BlockState>;
  single: Block | null;
}

// A section containing a solid box can be clipped or summarized without visiting its cells.
function sectionBox(section: BlockSection, origin: number[]): SectionBox | undefined {
  if (section.cuboid) return { min: section.cuboid.min, max: section.cuboid.max.map(n => n - 1) };
  if (section.size === SECTION_CELLS) return { min: origin, max: origin.map(n => n + CHUNK_SIZE - 1) };
}

function clipSection(section: BlockSection, origin: number[], box: SectionBox): BlockSection | undefined {
  const solid = sectionBox(section, origin);
  const low = solid?.min ?? origin;
  const high = solid?.max ?? origin.map(n => n + CHUNK_SIZE - 1);
  if (low.every((n, axis) => n >= box.min[axis] && high[axis] <= box.max[axis])) {
    // Live writes detach shared sections. The selection keeps the occupancy at selection time.
    section.shared = true;
    return section;
  }
  const min = low.map((n, axis) => Math.max(n, box.min[axis]));
  const max = high.map((n, axis) => Math.min(n, box.max[axis]));
  if (min.some((n, axis) => n > max[axis])) return;
  if (solid) return BlockSection.box(1, min, max.map(n => n + 1));

  const selected = new BlockSection();
  for (const index of section.indices()) {
    const x = origin[0] + (index & 15);
    const y = origin[1] + (index >> 8);
    const z = origin[2] + ((index >> 4) & 15);
    if (x >= min[0] && x <= max[0] && y >= min[1] && y <= max[1] && z >= min[2] && z <= max[2]) selected.set(index, 1);
  }
  if (selected.size) return selected;
}

function intersect(selected: BlockSection, current: BlockSection | undefined, key: string): BlockSection | undefined {
  if (!current) return;
  if (current === selected || current.size === SECTION_CELLS) return selected;
  if (selected.size === SECTION_CELLS) {
    current.shared = true;
    return current;
  }
  if (current.cuboid) {
    const { min, max } = current.cuboid;
    return clipSection(selected, chunkOrigin(key), { min, max: max.map(n => n - 1) });
  }
  // Look for a removed cell before allocating a replacement mask.
  for (const index of selected.indices()) {
    if (current.id(index)) continue;
    const remaining = new BlockSection();
    for (const index of selected.indices()) if (current.id(index)) remaining.set(index, 1);
    return remaining.size ? remaining : undefined;
  }
  return selected;
}

/** Explicit selections retain insertion order. Box selections snapshot occupancy by section. */
export class BlockSelection {
  readonly size: number;
  readonly keys?: ReadonlySet<string>;
  readonly sections?: ReadonlyMap<string, BlockSection>;

  constructor(keys?: Iterable<string>, sections?: ReadonlyMap<string, BlockSection>) {
    if (sections) {
      this.sections = sections;
      let size = 0;
      for (const section of sections.values()) size += section.size;
      this.size = size;
    } else {
      this.keys = new Set(keys);
      this.size = this.keys.size;
    }
  }

  static box(blocks: BlockStore, box: SectionBox) {
    const sections = new Map<string, BlockSection>();
    for (const key of blocks.keysInBox(box)) {
      const section = clipSection(blocks.section(key)!, chunkOrigin(key), box);
      if (section) sections.set(key, section);
    }
    return new BlockSelection(undefined, sections);
  }

  static all(blocks: BlockStore) {
    const sections = new Map<string, BlockSection>();
    for (const key of blocks.sectionKeys()) {
      const section = blocks.section(key)!;
      section.shared = true;
      sections.set(key, section);
    }
    return new BlockSelection(undefined, sections);
  }

  has(key: string) {
    if (this.keys) return this.keys.has(key);
    const [x, y, z] = parseTriple(key);
    return this.hasAt(x, y, z);
  }

  hasAt(x: number, y: number, z: number) {
    if (this.keys) return this.keys.has(`${x},${y},${z}`);
    return Boolean(this.sections!.get(chunkKey(x, y, z))?.id(localIndex(x, y, z)));
  }

  toggle(pos: number[]) {
    if (this.keys) {
      const keys = new Set(this.keys);
      const key = pos.join(',');
      if (!keys.delete(key)) keys.add(key);
      return new BlockSelection(keys);
    }
    const [x, y, z] = pos;
    const sections = new Map(this.sections);
    const key = chunkKey(x, y, z);
    const section = sections.get(key)?.clone() ?? new BlockSection();
    const index = localIndex(x, y, z);
    section.set(index, section.id(index) ? 0 : 1);
    if (section.size) sections.set(key, section);
    else sections.delete(key);
    return new BlockSelection(undefined, sections);
  }

  retain(blocks: BlockStore, changedSections?: Iterable<string>) {
    if (!this.size) return this;
    if (this.keys) {
      let remaining: Set<string> | undefined;
      for (const key of this.keys) if (!blocks.has(key)) (remaining ??= new Set(this.keys)).delete(key);
      return remaining ? new BlockSelection(remaining) : this;
    }
    let remaining: Map<string, BlockSection> | undefined;
    const keys = changedSections ?? this.sections!.keys();
    for (const key of keys) {
      const selected = this.sections!.get(key);
      if (!selected) continue;
      const section = intersect(selected, blocks.section(key), key);
      if (section === selected) continue;
      remaining ??= new Map(this.sections);
      if (section) remaining.set(key, section);
      else remaining.delete(key);
    }
    return remaining ? new BlockSelection(undefined, remaining) : this;
  }

  *[Symbol.iterator]() {
    if (this.keys) yield* this.keys;
    else for (const [key, section] of this.sections!) {
      const origin = chunkOrigin(key);
      for (const index of section.indices()) yield coordinates(index, origin).join(',');
    }
  }

  *blocks(store: BlockStore): Generator<Block> {
    if (this.keys) {
      for (const key of this.keys) {
        const block = store.get(key);
        if (block) yield block;
      }
    } else for (const [key, mask] of this.sections!) {
      const section = store.section(key);
      if (!section) continue;
      if (mask === section) yield* store.sectionValues(key, false, section);
      else {
        const origin = chunkOrigin(key);
        for (const index of mask.indices()) {
          const [x, y, z] = coordinates(index, origin);
          const block = store.at(x, y, z, section);
          if (block) yield block;
        }
      }
    }
  }

  capture(blocks: BlockStore): BlockStore {
    const snapshot = blocks.emptyCopy();
    const sections = new Map<string, BlockSection>();
    for (const [key, mask] of this.sections!) {
      const source = blocks.section(key)!;
      if (source.size === mask.size) {
        sections.set(key, source);
        continue;
      }
      const uniform = source.uniform || source.cuboid?.id;
      if (uniform && mask.cuboid && !source.entities?.size) {
        sections.set(key, BlockSection.box(uniform, mask.cuboid.min, mask.cuboid.max));
        continue;
      }
      const section = new BlockSection();
      for (const index of mask.indices()) section.set(index, source.id(index), source.entities?.get(index));
      sections.set(key, section);
    }
    snapshot.replaceSections(sections);
    return snapshot;
  }

  summarize(blocks: BlockStore): SelectionSummary {
    const states = new Set<BlockState>();
    if (!this.size) return { count: 0, bounds: null, states, single: null };
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    const include = (x: number, y: number, z: number) => {
      if (x < min[0]) min[0] = x;
      if (y < min[1]) min[1] = y;
      if (z < min[2]) min[2] = z;
      if (x > max[0]) max[0] = x;
      if (y > max[1]) max[1] = y;
      if (z > max[2]) max[2] = z;
    };
    if (this.keys) {
      for (const key of this.keys) {
        const [x, y, z] = parseTriple(key);
        states.add(blocks.stateAt(x, y, z)!);
        include(x, y, z);
      }
    } else {
      const ids = new Set<number>();
      const paletteSize = blocks.paletteStates().length;
      for (const [key, mask] of this.sections!) {
        const section = blocks.section(key)!;
        const origin = chunkOrigin(key);
        const [x, y, z] = origin;
        const solid = sectionBox(mask, origin);
        if (solid) {
          include(solid.min[0], solid.min[1], solid.min[2]);
          include(solid.max[0], solid.max[1], solid.max[2]);
        }
        const uniform = section.uniform || section.cuboid?.id;
        if (uniform) ids.add(uniform);
        const needsStates = !uniform && ids.size < paletteSize;
        if (solid && !needsStates) continue;
        if (solid && mask.size === SECTION_CELLS && ArrayBuffer.isView(section.cells)) {
          const cells = section.cells;
          let previous = 0;
          for (let index = 0; index < cells.length; index++) {
            const id = cells[index];
            if (id !== previous) {
              ids.add(id);
              previous = id;
            }
          }
          continue;
        }
        for (const index of mask.indices()) {
          if (needsStates) ids.add(section.id(index));
          if (!solid) include(x + (index & 15), y + (index >> 8), z + ((index >> 4) & 15));
        }
      }
      for (const id of ids) states.add(blocks.stateById(id));
    }
    return {
      count: this.size, bounds: { min, max, size: min.map((n, axis) => max[axis] - n + 1) }, states,
      single: this.size === 1 ? this.blocks(blocks).next().value ?? null : null,
    };
  }
}
