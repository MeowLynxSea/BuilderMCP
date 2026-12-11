import { gzipSync } from 'fflate';
import { readBlockEntity, writeBlockEntity } from './block-entities.ts';
import { BlockSection, BlockStore, CHUNK_SIZE, chunkOrigin } from './block-store.ts';
import { readNbt, TAG } from './nbt.ts';
import type { NbtCompound, NbtValue } from './nbt.ts';
import { boundsOf, BuildScene, cellKey, emptyProject, isAir, JAVA_STRUCTURE_FORMATS, point, stateKey, stateOf } from './scene.ts';
import type { Block, BlockState, Clipboard, Position, Project } from './scene.ts';
import { DEFAULT_PROJECT_SEED } from './world-seed.ts';

const MAX_LITEMATIC_PACKED_BYTES = 128 * 1024 * 1024;
const MAX_SCHEM_BYTES = 128 * 1024 * 1024;

// Tag names that map to an NbtWriter method used for dynamic dispatch in tag/list.
type NbtTagName = 'byte' | 'short' | 'int' | 'long' | 'string' | 'list' | 'compound' | 'bytes' | 'ints' | 'longs';
type NbtPayload = string | number | bigint | Position | Uint32Array | ((writer: NbtWriter) => void) | NbtList;
type NbtItemWriter = (value: NbtPayload) => void;
interface NbtList { type: NbtTagName; items: NbtPayload[] }
// A block entity tag as written into a structure file; values may be absent for optional fields.
interface EntityTag { [key: string]: string | number | bigint | EntityTag[] | undefined }
// The fields of a Litematica region this writer reads, as parsed by readNbt.
type LitematicRegion = {
  Position?: NbtValue;
  Size?: NbtValue;
  BlockStatePalette?: NbtValue;
  BlockStates?: NbtValue;
  TileEntities?: NbtValue[];
};
// The root fields decodeStructure reads, as parsed by readNbt.
type StructureRoot = NbtCompound & {
  DataVersion?: number;
  MinecraftDataVersion?: number;
  Metadata?: NbtCompound;
};

class NbtWriter {
  buffer: ArrayBuffer;
  view: DataView;
  readonly maxBytes: number;
  offset = 0;

  constructor(capacity = 4096, maxBytes = Infinity) {
    this.buffer = new ArrayBuffer(capacity);
    this.view = new DataView(this.buffer);
    this.maxBytes = maxBytes;
  }

  reserve(size: number): number {
    const offset = this.offset;
    this.offset += size;
    if (this.offset > this.buffer.byteLength) {
      if (this.offset > this.maxBytes) throw new Error('结构的编码数据超出可导出大小。');
      const capacity = Math.min(this.maxBytes, Math.max(this.offset, this.buffer.byteLength * 2));
      const buffer = new ArrayBuffer(capacity);
      new Uint8Array(buffer).set(new Uint8Array(this.buffer));
      this.buffer = buffer;
      this.view = new DataView(buffer);
    }
    return offset;
  }

  byte(value: number): void { const offset = this.reserve(1); this.view.setUint8(offset, value); }
  short(value: number): void { const offset = this.reserve(2); this.view.setUint16(offset, value); }
  int(value: number): void { const offset = this.reserve(4); this.view.setInt32(offset, value); }
  long(value: number | bigint): void { const offset = this.reserve(8); this.view.setBigInt64(offset, BigInt(value)); }

  string(value: string): void {
    const bytes: number[] = [];
    // Java NBT uses modified UTF-8, including separate encodings for UTF-16 surrogates.
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      if (c > 0 && c < 128) bytes.push(c);
      else if (c < 2048) bytes.push(192 | c >> 6, 128 | c & 63);
      else bytes.push(224 | c >> 12, 128 | c >> 6 & 63, 128 | c & 63);
    }
    if (bytes.length > 65535) throw new Error('NBT 字符串过长。');
    this.short(bytes.length);
    const offset = this.reserve(bytes.length);
    new Uint8Array(this.buffer, offset, bytes.length).set(bytes);
  }

  tag(type: NbtTagName, name: string, value: NbtPayload): void {
    this.byte(TAG[type]);
    this.string(name);
    (this[type] as NbtItemWriter)(value);
  }

  compound(write: (writer: NbtWriter) => void): void {
    write(this);
    this.byte(TAG.end);
  }

  list({ type, items }: NbtList): void {
    this.byte(TAG[type]);
    this.int(items.length);
    for (const item of items) (this[type] as NbtItemWriter)(item);
  }

  bytes(write: (writer: NbtWriter) => void): void {
    const lengthOffset = this.reserve(4);
    write(this);
    this.view.setInt32(lengthOffset, this.offset - lengthOffset - 4);
  }

  ints(values: Position): void {
    this.int(values.length);
    for (const value of values) this.int(value);
  }

  varInt(value: number): void {
    while (value >= 128) {
      this.byte((value & 127) | 128);
      value >>>= 7;
    }
    this.byte(value);
  }

  longs(words: Uint32Array): void {
    this.int(words.length / 2);
    const offset = this.reserve(words.byteLength);
    const view = this.view;
    for (let i = 0; i < words.length; i += 2) {
      view.setUint32(offset + i * 4, words[i + 1]);
      view.setUint32(offset + i * 4 + 4, words[i]);
    }
  }

  finishRaw(): Uint8Array { return new Uint8Array(this.buffer, 0, this.offset); }

  finish(): Uint8Array { return gzipSync(this.finishRaw(), { level: 1 }); }
}

function paletteEntry(state: BlockState, usesModernKeys: boolean) {
  return (nbt: NbtWriter) => {
    nbt.tag('string', usesModernKeys ? 'id' : 'Name', state.name);
    if (state.properties) {
      nbt.tag('compound', usesModernKeys ? 'properties' : 'Properties', (properties: NbtWriter) => {
        for (const [key, value] of Object.entries(state.properties!)) properties.tag('string', key, value);
      });
    }
  };
}

function writeVec(nbt: NbtWriter, name: string, vector: Position) {
  nbt.tag('compound', name, (child: NbtWriter) => {
    for (const [i, axis] of ['x', 'y', 'z'].entries()) child.tag('int', axis, vector[i]);
  });
}

function writeEmptyLists(nbt: NbtWriter, names: string[]) {
  for (const name of names) nbt.tag('list', name, { type: 'compound', items: [] });
}

function writeEntity(nbt: NbtWriter, entity: EntityTag) {
  for (const [key, value] of Object.entries(entity)) {
    if (Array.isArray(value)) {
      nbt.tag('list', key, { type: 'compound', items: value.map(layer => (child: NbtWriter) => writeEntity(child, layer)) });
    } else {
      nbt.tag(typeof value === 'bigint' ? 'long' : typeof value === 'number' ? 'int' : 'string', key, value as string | number | bigint);
    }
  }
}

function litematicVersionFor(dataVersion: number) {
  // Match Nucleation's format versions for the desktop writer.
  if (dataVersion >= 3837) return 7;
  if (dataVersion >= 2860) return 6;
  return dataVersion >= 1631 ? 5 : 4;
}

interface EncodeStructureOptions { preserveOrigin?: boolean; softwareVersion?: string }

function writeMetadata(nbt: NbtWriter, palette: BlockState[], softwareVersion?: string) {
  const namespaces = new Set<string>();
  for (const { name } of palette) {
    if (!isAir(name)) namespaces.add(name.includes(':') ? name.split(':', 1)[0] : 'minecraft');
  }
  nbt.tag('compound', 'BuilderMCP', (metadata: NbtWriter) => {
    if (softwareVersion !== undefined) metadata.tag('string', 'SoftwareVersion', softwareVersion);
    metadata.tag('list', 'BlockNamespaces', { type: 'string', items: [...namespaces].sort() });
  });
}

function litematicWords(volume: number, bits: number) {
  if (!Number.isSafeInteger(volume * bits)) throw new Error('Litematica 区域尺寸超出可表示范围。');
  return Math.ceil(volume * bits / 64);
}

export function encodeLitematicRaw(project: Omit<Project, 'blocks'> & { blocks: BlockStore | Block[] },
  { preserveOrigin = false, softwareVersion }: EncodeStructureOptions = {}): Uint8Array {
  const { blocks, dataVersion } = project;
  const bounds = (blocks instanceof BlockStore ? blocks.bounds : boundsOf(blocks)) ?? { min: [0, 0, 0], max: [0, 0, 0] };
  const { min, max } = bounds;
  const minX = min[0], minY = min[1], minZ = min[2];
  const size = max.map((n, axis) => n - min[axis] + 1);
  const [width, height, depth] = size;
  const volume = width * height * depth;
  const version = litematicVersionFor(dataVersion);
  const palette: BlockState[] = [{ name: 'minecraft:air' }];
  const byKey = new Map<string, number>([['minecraft:air', 0]]);
  const byState = new WeakMap<BlockState, number>();
  const indexOf = (state: BlockState) => {
    const cached = byState.get(state);
    if (cached !== undefined) return cached;
    const key = stateKey(state);
    let index = byKey.get(key);
    if (index === undefined) {
      index = palette.length;
      byKey.set(key, index);
      palette.push(state);
    }
    byState.set(state, index);
    return index;
  };
  let sectionIds: Uint32Array | undefined;
  if (blocks instanceof BlockStore) {
    const storePalette = blocks.paletteStates();
    const used = new Uint8Array(storePalette.length + 1);
    for (const key of blocks.sectionKeys()) {
      const section = blocks.section(key)!;
      const cells = section.cells;
      if (section.uniform) used[section.uniform] = 1;
      else if (section.cuboid) used[section.cuboid.id] = 1;
      else if (cells instanceof Map) {
        for (const id of cells.values()) used[id] = 1;
      } else if (cells) {
        for (let i = 0; i < cells.length; i++) used[cells[i]] = 1;
      }
    }
    sectionIds = new Uint32Array(used.length);
    for (let id = 1; id < used.length; id++) {
      if (used[id]) sectionIds[id] = indexOf(storePalette[id - 1]);
    }
  } else {
    for (const block of blocks) indexOf(block.state);
  }
  const bits = Math.max(2, Math.ceil(Math.log2(palette.length)));
  const wordCount = litematicWords(volume, bits);
  if (wordCount * 8 > MAX_LITEMATIC_PACKED_BYTES || (version !== 4 && volume > 0x7fffffff)) {
    throw new Error('Litematica 区域的编码数据超出可导出大小。');
  }
  const words = new Uint32Array(wordCount * 2);
  const writeCell = (cell: number, index: number) => {
    const bit = cell * bits;
    const word = bit >>> 5;
    const shift = bit & 31;
    words[word] |= index << shift;
    if (shift + bits > 32) words[word + 1] |= index >>> (32 - shift);
  };
  const cellAt = (x: number, y: number, z: number) => ((y - minY) * depth + z - minZ) * width + x - minX;
  const tiles: NbtPayload[] = [];
  const addEntity = (state: BlockState, entity: Block['blockEntity'], x: number, y: number, z: number) => {
    const tag = writeBlockEntity(state, entity, dataVersion);
    if (tag) tiles.push((writer: NbtWriter) => writeEntity(writer, { ...tag, x: x - minX, y: y - minY, z: z - minZ }));
  };
  if (blocks instanceof BlockStore) {
    const ids = sectionIds!;
    const perWord = 32 / bits;
    const aligned = Number.isInteger(perWord);
    const hasJigsaw = palette.some(state => state.name === 'minecraft:jigsaw');
    for (const key of blocks.sectionKeys()) {
      const section = blocks.section(key)!;
      const [ox, oy, oz] = chunkOrigin(key);
      const box = section.cuboid;
      const uniform = section.uniform || box?.id;
      if (uniform) {
        const [x0, y0, z0] = box?.min ?? [ox, oy, oz];
        const [x1, y1, z1] = box?.max ?? [ox + CHUNK_SIZE, oy + CHUNK_SIZE, oz + CHUNK_SIZE];
        const index = ids[uniform];
        let pattern = index;
        if (aligned) for (let shift = bits; shift < 32; shift *= 2) pattern |= pattern << shift;
        for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) {
          let cell = cellAt(x0, y, z);
          const end = cell + x1 - x0;
          if (aligned) {
            while (cell < end && cell % perWord) writeCell(cell++, index);
            const last = end - end % perWord;
            if (last > cell) {
              words.fill(pattern, cell / perWord, last / perWord);
              cell = last;
            }
          }
          while (cell < end) writeCell(cell++, index);
        }
      } else {
        const { cells } = section;
        if (cells instanceof Map) {
          for (const [local, id] of cells) {
            writeCell(cellAt(ox + (local & 15), oy + (local >> 8), oz + ((local >> 4) & 15)), ids[id]);
          }
        } else if (cells) {
          const baseX = ox - minX;
          for (let ly = 0; ly < CHUNK_SIZE; ly++) {
            const yBase = (oy + ly - minY) * depth;
            const yRow = ly << 8;
            for (let lz = 0; lz < CHUNK_SIZE; lz++) {
              const row = yRow + (lz << 4);
              const start = (yBase + oz + lz - minZ) * width + baseX;
              const bit = start * bits;
              let w = bit >>> 5;
              let s = bit & 31;
              if (bits === 4 && s === 0) {
                words[w] |=
                  ids[cells[row]] |
                  (ids[cells[row + 1]] << 4) |
                  (ids[cells[row + 2]] << 8) |
                  (ids[cells[row + 3]] << 12) |
                  (ids[cells[row + 4]] << 16) |
                  (ids[cells[row + 5]] << 20) |
                  (ids[cells[row + 6]] << 24) |
                  (ids[cells[row + 7]] << 28);
                words[w + 1] |=
                  ids[cells[row + 8]] |
                  (ids[cells[row + 9]] << 4) |
                  (ids[cells[row + 10]] << 8) |
                  (ids[cells[row + 11]] << 12) |
                  (ids[cells[row + 12]] << 16) |
                  (ids[cells[row + 13]] << 20) |
                  (ids[cells[row + 14]] << 24) |
                  (ids[cells[row + 15]] << 28);
              } else if (bits === 8 && s === 0) {
                words[w] |= ids[cells[row]] | (ids[cells[row + 1]] << 8) | (ids[cells[row + 2]] << 16) | (ids[cells[row + 3]] << 24);
                words[w + 1] |= ids[cells[row + 4]] | (ids[cells[row + 5]] << 8) | (ids[cells[row + 6]] << 16) | (ids[cells[row + 7]] << 24);
                words[w + 2] |= ids[cells[row + 8]] | (ids[cells[row + 9]] << 8) | (ids[cells[row + 10]] << 16) | (ids[cells[row + 11]] << 24);
                words[w + 3] |= ids[cells[row + 12]] | (ids[cells[row + 13]] << 8) | (ids[cells[row + 14]] << 16) | (ids[cells[row + 15]] << 24);
              } else if (bits === 2 && s === 0) {
                words[w] |=
                  ids[cells[row]] |
                  (ids[cells[row + 1]] << 2) |
                  (ids[cells[row + 2]] << 4) |
                  (ids[cells[row + 3]] << 6) |
                  (ids[cells[row + 4]] << 8) |
                  (ids[cells[row + 5]] << 10) |
                  (ids[cells[row + 6]] << 12) |
                  (ids[cells[row + 7]] << 14) |
                  (ids[cells[row + 8]] << 16) |
                  (ids[cells[row + 9]] << 18) |
                  (ids[cells[row + 10]] << 20) |
                  (ids[cells[row + 11]] << 22) |
                  (ids[cells[row + 12]] << 24) |
                  (ids[cells[row + 13]] << 26) |
                  (ids[cells[row + 14]] << 28) |
                  (ids[cells[row + 15]] << 30);
              } else {
                for (let x = 0; x < CHUNK_SIZE; x++) {
                  const id = cells[row + x];
                  if (id) {
                    const idx = ids[id];
                    words[w] |= idx << s;
                    if (s + bits > 32) words[w + 1] |= idx >>> (32 - s);
                  }
                  s += bits;
                  if (s >= 32) { s -= 32; w++; }
                }
              }
            }
          }
        }
      }
      if (section.entities) for (const [local, entity] of section.entities) {
        addEntity(blocks.stateById(section.id(local)), entity, ox + (local & 15), oy + (local >> 8), oz + ((local >> 4) & 15));
      }
      if (hasJigsaw) {
        for (const local of section.indices()) {
          const state = blocks.stateById(section.id(local));
          if (state.name === 'minecraft:jigsaw' && !section.entities?.has(local)) {
            addEntity(state, undefined, ox + (local & 15), oy + (local >> 8), oz + ((local >> 4) & 15));
          }
        }
      }
    }
  } else {
    for (const { pos: [x, y, z], state, blockEntity } of blocks) {
      writeCell(cellAt(x, y, z), byState.get(state)!);
      if (blockEntity || state.name === 'minecraft:jigsaw') addEntity(state, blockEntity, x, y, z);
    }
  }

  const writer = new NbtWriter(words.byteLength + 4096);
  writer.tag('compound', '', (nbt: NbtWriter) => {
    writeMetadata(nbt, palette, softwareVersion);
    nbt.tag('int', 'Version', version);
    if (dataVersion >= 3120) nbt.tag('int', 'SubVersion', 1);
    nbt.tag('int', 'MinecraftDataVersion', dataVersion);
    nbt.tag('compound', 'Metadata', (meta: NbtWriter) => {
      const now = Date.now();
      meta.tag('string', 'Name', project.name);
      meta.tag('string', 'Author', 'Builder MCP');
      meta.tag('string', 'Description', '');
      meta.tag('long', 'TimeCreated', now);
      meta.tag('long', 'TimeModified', now);
      meta.tag('int', 'RegionCount', 1);
      const countTag = version === 4 ? 'long' : 'int';
      meta.tag(countTag, 'TotalBlocks', blocks instanceof BlockStore ? blocks.size : blocks.length);
      meta.tag(countTag, 'TotalVolume', volume);
      writeVec(meta, 'EnclosingSize', size);
    });
    nbt.tag('compound', 'Regions', (regions: NbtWriter) => {
      regions.tag('compound', 'Main', (region: NbtWriter) => {
        writeVec(region, 'Position', preserveOrigin ? min : [0, 0, 0]);
        writeVec(region, 'Size', size);
        region.tag('list', 'BlockStatePalette', { type: 'compound', items: palette.map(state => paletteEntry(state, dataVersion >= 5006)) });
        region.tag('longs', 'BlockStates', words);
        region.tag('list', 'TileEntities', { type: 'compound', items: tiles });
        writeEmptyLists(region, ['Entities', 'PendingBlockTicks']);
        if (version >= 5) writeEmptyLists(region, ['PendingFluidTicks']);
      });
    });
  });
  return writer.finishRaw();
}

export function encodeLitematic(project: Omit<Project, 'blocks'> & { blocks: BlockStore | Block[] },
  options: EncodeStructureOptions = {}): Uint8Array {
  return gzipSync(encodeLitematicRaw(project, options), { level: 1 });
}

export function encodeSchemRaw(project: Omit<Project, 'blocks'> & { blocks: BlockStore | Block[] },
  { preserveOrigin = false, softwareVersion }: EncodeStructureOptions = {}): Uint8Array {
  const { name, dataVersion } = project;
  const blocks = project.blocks instanceof BlockStore ? project.blocks : new BuildScene({ ...project, blocks: project.blocks }).blocks;
  const { min, size } = blocks.bounds ?? { min: [0, 0, 0], size: [1, 1, 1] };
  const [width, height, length] = size;
  if (size.some(n => n > 0xffff)) throw new Error('.schem 的宽、高、长均不能超过 65,535 格。');
  const volume = width * height * length;
  if (volume >= MAX_SCHEM_BYTES) throw new Error('.schem 区域的编码数据超出可导出大小。');

  const palette = new Map([['minecraft:air', 0]]);
  const paletteStates: BlockState[] = [];
  const stateIds = new WeakMap<BlockState, number>();
  const indexOf = (state: BlockState) => {
    const cached = stateIds.get(state);
    if (cached !== undefined) return cached;
    const key = stateKey(state);
    let index = palette.get(key);
    if (index === undefined) {
      index = palette.size;
      palette.set(key, index);
      paletteStates.push(state);
    }
    stateIds.set(state, index);
    return index;
  };

  const writer = new NbtWriter(Math.min(volume + 4096, MAX_SCHEM_BYTES), MAX_SCHEM_BYTES);
  writer.tag('compound', '', (root: NbtWriter) => {
    root.tag('compound', 'Schematic', (schem: NbtWriter) => {
      schem.tag('int', 'Version', 3);
      schem.tag('int', 'DataVersion', dataVersion);
      schem.tag('short', 'Width', width);
      schem.tag('short', 'Height', height);
      schem.tag('short', 'Length', length);
      schem.tag('ints', 'Offset', preserveOrigin ? min : [0, 0, 0]);
      schem.tag('compound', 'Metadata', (meta: NbtWriter) => {
        meta.tag('string', 'Name', name);
        meta.tag('string', 'Author', 'Builder MCP');
      });
      schem.tag('compound', 'Blocks', (container: NbtWriter) => {
        const entities: NbtPayload[] = [];
        container.tag('bytes', 'Data', (data: NbtWriter) => {
          let nextCell = 0;
          for (const { pos, state, blockEntity } of blocks.orderedValues(0)) {
            const x = pos[0] - min[0], y = pos[1] - min[1], z = pos[2] - min[2];
            const cell = (y * length + z) * width + x;
            // Freshly reserved bytes are zeroes, the VarInt palette index for air.
            data.reserve(cell - nextCell);
            data.varInt(indexOf(state));
            nextCell = cell + 1;
            if (blockEntity || state.name === 'minecraft:jigsaw') {
              const tag = writeBlockEntity(state, blockEntity, dataVersion);
              if (tag) {
                const { id, ...fields } = tag;
                entities.push((entity: NbtWriter) => {
                  entity.tag('string', 'Id', id);
                  entity.tag('ints', 'Pos', [x, y, z]);
                  entity.tag('compound', 'Data', (contents: NbtWriter) => writeEntity(contents, fields));
                });
              }
            }
          }
          data.reserve(volume - nextCell);
        });
        container.tag('compound', 'Palette', (entries: NbtWriter) => {
          for (const [key, index] of palette) entries.tag('int', key, index);
        });
        container.tag('list', 'BlockEntities', { type: 'compound', items: entities });
      });
    });
    writeMetadata(root, paletteStates, softwareVersion);
  });
  return writer.finishRaw();
}

export function encodeStructure(project: Omit<Project, 'blocks'> & { blocks: BlockStore | Block[] }, format: string, options: EncodeStructureOptions = {}): Uint8Array {
  if (format === 'schem') return gzipSync(encodeSchemRaw(project, options), { level: 1 });
  if (!(JAVA_STRUCTURE_FORMATS as readonly string[]).includes(format)) throw new Error('未知结构格式。');
  if (format === 'litematic') return encodeLitematic(project, options);
  const { preserveOrigin = false, softwareVersion } = options;
  const blocksInput = project.blocks;
  const bounds = (blocksInput instanceof BlockStore ? blocksInput.bounds : boundsOf(blocksInput)) ?? { min: [0, 0, 0], max: [0, 0, 0] };
  const offset = preserveOrigin ? bounds.min.map(n => Math.min(n, 0)) : bounds.min;
  const size = bounds.max.map((n, axis) => n - offset[axis] + 1);
  const { dataVersion } = project;
  const palette: BlockState[] = [];
  const indices = new Map<string, number>();
  const byState = new WeakMap<BlockState, number>();
  const indexOf = (state: BlockState) => {
    let index = byState.get(state);
    if (index !== undefined) return index;
    const key = stateKey(state);
    index = indices.get(key);
    if (index === undefined) {
      index = palette.length;
      indices.set(key, index);
      palette.push(state);
    }
    byState.set(state, index);
    return index;
  };
  const blocks = blocksInput instanceof BlockStore
    ? [...blocksInput.orderedValues(0)]
    : [...blocksInput].sort((a, b) => a.pos[1] - b.pos[1] || a.pos[2] - b.pos[2] || a.pos[0] - b.pos[0]);
  for (const block of blocks) indexOf(block.state);
  const writer = new NbtWriter();
  writer.tag('compound', '', (nbt: NbtWriter) => {
    writeMetadata(nbt, palette, softwareVersion);
    nbt.tag('int', 'DataVersion', dataVersion);
    nbt.tag('list', 'size', { type: 'int', items: size });
    nbt.tag('list', 'palette', { type: 'compound', items: palette.map(state => paletteEntry(state, dataVersion >= 5006)) });
    nbt.byte(TAG.list);
    nbt.string('blocks');
    nbt.byte(TAG.compound);
    nbt.int(blocks.length);
    for (const { pos, state, blockEntity } of blocks) nbt.compound(block => {
      block.tag('list', 'pos', { type: 'int', items: pos.map((n, i) => n - offset[i]) });
      block.tag('int', 'state', byState.get(state)!);
      const entity = (blockEntity || state.name === 'minecraft:jigsaw') && writeBlockEntity(state, blockEntity, dataVersion);
      if (entity) block.tag('compound', 'nbt', (tag: NbtWriter) => writeEntity(tag, entity));
    });
    writeEmptyLists(nbt, ['entities']);
  });
  return writer.finish();
}

const isCompound = (value: unknown): value is NbtCompound => value != null && Object.getPrototypeOf(value) === null;
const isVector = (value: unknown): value is Position => Array.isArray(value) && value.length === 3 && value.every(Number.isInteger);

function readPalette(list: NbtValue | undefined): BlockState[] {
  if (!Array.isArray(list)) throw new Error('结构文件缺少有效的方块调色板。');
  return (list as NbtCompound[]).map(entry => {
    const name = entry?.Name ?? entry?.id;
    const properties = entry?.Name === undefined ? entry?.properties : entry.Properties;
    if (!isCompound(entry) || (properties !== undefined && !isCompound(properties))) {
      throw new Error('方块调色板包含无效的状态。');
    }
    return stateOf({ name, properties });
  });
}

function addBlock(blocks: Map<string, Block>, pos: Position, state: BlockState, tag: unknown) {
  point(pos, '导入方块的坐标');
  const blockEntity = readBlockEntity(state, tag);
  blocks.set(cellKey(pos), blockEntity ? { pos, state, blockEntity } : { pos, state });
}

function readJavaBlocks(root: NbtCompound, blocks: Map<string, Block>) {
  const { size, blocks: entries } = root;
  if (!isVector(size) || size.some(n => n < 0) || !Array.isArray(entries)) {
    throw new Error('文件不是有效的 Minecraft Java 版原版结构。');
  }
  const palette = readPalette(root.palette ?? (root.palettes as NbtValue[] | undefined)?.[0]);
  for (const entry of entries as NbtCompound[]) {
    const pos = entry?.pos;
    const index = entry?.state as number;
    if (!isVector(pos) || pos.some((n, axis) => n < 0 || n >= size[axis])) {
      throw new Error('结构中有方块的坐标超出文件声明的尺寸。');
    }
    if (!Number.isInteger(index) || !palette[index]) throw new Error('结构引用了无效的方块索引。');
    const state = palette[index];
    if (!isAir(state.name)) addBlock(blocks, pos, state, entry.nbt);
  }
}

function regionVector(value: NbtValue | undefined): Position {
  const result = [(value as NbtCompound | undefined)?.x, (value as NbtCompound | undefined)?.y, (value as NbtCompound | undefined)?.z];
  if (!isVector(result)) throw new Error('Litematica 区域的坐标或尺寸无效。');
  return result;
}

function tilePosition(tag: NbtCompound | undefined): (NbtValue | undefined)[] {
  if (tag?.Pos instanceof Uint8Array && tag.Pos.byteLength === 12) {
    const view = new DataView(tag.Pos.buffer, tag.Pos.byteOffset, tag.Pos.byteLength);
    return [view.getInt32(0), view.getInt32(4), view.getInt32(8)];
  }
  return [tag?.x, tag?.y, tag?.z];
}

function packedIndex(words: DataView, bit: number, bits: number, mask: number): number {
  const word = Math.floor(bit / 32);
  const shift = bit % 32;
  // Each NBT long stores its high 32 bits first, while packing starts in the low bits.
  const low = words.getUint32((word ^ 1) * 4) >>> shift;
  if (shift + bits <= 32) return low & mask;
  const high = words.getUint32(((word + 1) ^ 1) * 4) << (32 - shift);
  return (low | high) & mask;
}

function readLitematicBlocks(root: NbtCompound, blocks: Map<string, Block>) {
  if (!isCompound(root.Regions)) throw new Error('文件缺少 Litematica 区域。');
  for (const name of Object.keys(root.Regions).sort()) {
    const region = root.Regions[name] as LitematicRegion;
    const position = regionVector(region?.Position);
    const size = regionVector(region?.Size);
    const min = position.map((n, axis) => size[axis] < 0 ? n + size[axis] + 1 : n);
    const [width, height, depth] = size.map(Math.abs);
    const layerSize = width * depth;
    const volume = layerSize * height;
    if (!volume) throw new Error('Litematica 区域的尺寸不能为 0。');

    const palette = readPalette(region.BlockStatePalette);
    if (!palette.length) throw new Error('Litematica 区域的方块调色板为空。');
    const bits = Math.max(2, Math.ceil(Math.log2(palette.length)));
    const mask = (1 << bits) - 1;
    const words = region.BlockStates;
    if (!(words instanceof DataView) || words.byteLength !== litematicWords(volume, bits) * 8) {
      throw new Error('Litematica 区域的方块数据长度与调色板或尺寸不匹配。');
    }
    const tiles = new Map<string, NbtCompound>();
    for (const tag of Array.isArray(region.TileEntities) ? region.TileEntities : []) {
      const pos = tilePosition(tag as NbtCompound);
      if (isVector(pos)) tiles.set(cellKey(pos), tag as NbtCompound);
    }
    const air = palette.map(state => isAir(state.name));
    const cellsPerLong = 64 / bits;
    const skipZero = air[0] && Number.isInteger(cellsPerLong);
    for (let i = 0; i < volume; i++) {
      if (skipZero && i % cellsPerLong === 0) {
        const byte = i / cellsPerLong * 8;
        if (words.getUint32(byte) === 0 && words.getUint32(byte + 4) === 0) {
          i += cellsPerLong - 1;
          continue;
        }
      }
      const index = packedIndex(words, i * bits, bits, mask);
      const state = palette[index];
      if (!state) throw new Error('投影引用了无效的方块索引。');
      if (air[index]) continue;
      const local = [i % width, Math.floor(i / layerSize), Math.floor(i / width) % depth];
      const pos = local.map((n, axis) => n + min[axis]);
      addBlock(blocks, pos, state, tiles.size ? tiles.get(cellKey(local)) : undefined);
    }
  }
}

export async function decodeStructure(bytes: Uint8Array<ArrayBuffer>, format: string, filename: string | undefined): Promise<Project> {
  if (!(JAVA_STRUCTURE_FORMATS as readonly string[]).includes(format)) throw new Error('未知结构格式。');
  const root = await readNbt(bytes) as StructureRoot;
  const litematic = format === 'litematic';
  const dataVersion = litematic ? root.MinecraftDataVersion : root.DataVersion;
  if (dataVersion !== undefined && (!Number.isInteger(dataVersion) || dataVersion > 2_147_483_647)) {
    throw new Error('结构文件中的 DataVersion 无效。');
  }
  const blocks = new Map<string, Block>();
  if (litematic) readLitematicBlocks(root, blocks);
  else readJavaBlocks(root, blocks);

  const project = emptyProject((dataVersion as number) > 0 ? dataVersion : undefined, DEFAULT_PROJECT_SEED);
  const label = litematic && typeof root.Metadata?.Name === 'string' ? root.Metadata.Name.trim() : '';
  project.name = (label || filename?.trim() || project.name).slice(0, 120).replace(/[\uD800-\uDBFF]$/, '').trim() || project.name;
  project.blocks = [...blocks.values()];
  return project;
}

function readLitematicIntoStore(root: NbtCompound, store: BlockStore) {
  if (!isCompound(root.Regions)) throw new Error('文件缺少 Litematica 区域。');
  const sections = new Map<string, BlockSection>();
  let lastCx = NaN, lastCy = NaN, lastCz = NaN;
  let lastSection: BlockSection | undefined;
  const getSection = (x: number, y: number, z: number) => {
    const cx = x >> 4, cy = y >> 4, cz = z >> 4;
    if (cx === lastCx && cy === lastCy && cz === lastCz) return lastSection!;
    const key = `${cx},${cy},${cz}`;
    let section = sections.get(key);
    if (!section) {
      section = new BlockSection();
      sections.set(key, section);
    }
    lastCx = cx; lastCy = cy; lastCz = cz; lastSection = section;
    return section;
  };
  for (const name of Object.keys(root.Regions).sort()) {
    const region = root.Regions[name] as LitematicRegion;
    const position = regionVector(region?.Position);
    const size = regionVector(region?.Size);
    const min = position.map((n, axis) => size[axis] < 0 ? n + size[axis] + 1 : n);
    const [minX, minY, minZ] = min;
    const [width, height, depth] = size.map(Math.abs);
    const layerSize = width * depth;
    const volume = layerSize * height;
    if (!volume) throw new Error('Litematica 区域的尺寸不能为 0。');

    const palette = readPalette(region.BlockStatePalette);
    if (!palette.length) throw new Error('Litematica 区域的方块调色板为空。');
    const bits = Math.max(2, Math.ceil(Math.log2(palette.length)));
    const mask = (1 << bits) - 1;
    const words = region.BlockStates;
    if (!(words instanceof DataView) || words.byteLength !== litematicWords(volume, bits) * 8) {
      throw new Error('Litematica 区域的方块数据长度与调色板或尺寸不匹配。');
    }
    const tiles = new Map<string, NbtCompound>();
    for (const tag of Array.isArray(region.TileEntities) ? region.TileEntities : []) {
      const pos = tilePosition(tag as NbtCompound);
      if (isVector(pos)) tiles.set(cellKey(pos), tag as NbtCompound);
    }
    const hasTiles = tiles.size > 0;
    const paletteIds = new Uint32Array(palette.length);
    for (let i = 0; i < palette.length; i++) {
      if (!isAir(palette[i].name)) paletteIds[i] = store.paletteId(palette[i]);
    }
    const edge = minX < -1_000_000 || minY < -1_000_000 || minZ < -1_000_000 ||
      minX + width - 1 > 1_000_000 || minY + height - 1 > 1_000_000 || minZ + depth - 1 > 1_000_000;

    const cellsPerLong = 64 / bits;
    const skipZero = paletteIds[0] === 0 && Number.isInteger(cellsPerLong);
    let bit = 0;
    for (let i = 0; i < volume; i++) {
      if (skipZero && i % cellsPerLong === 0) {
        const byte = (i / cellsPerLong) * 8;
        if (words.getUint32(byte) === 0 && words.getUint32(byte + 4) === 0) {
          i += cellsPerLong - 1;
          bit += 64;
          continue;
        }
      }
      const w = bit >>> 5;
      const shift = bit & 31;
      let idx = words.getUint32((w ^ 1) * 4) >>> shift;
      if (shift + bits > 32) idx |= words.getUint32(((w + 1) ^ 1) * 4) << (32 - shift);
      idx &= mask;
      bit += bits;
      if (idx >= palette.length) throw new Error('投影引用了无效的方块索引。');
      const id = paletteIds[idx];
      if (!id) continue;
      const lx = i % width;
      const ly = Math.floor(i / layerSize);
      const lz = Math.floor(i / width) % depth;
      const x = minX + lx, y = minY + ly, z = minZ + lz;
      if (edge) point([x, y, z], '导入方块的坐标');
      const section = getSection(x, y, z);
      const entity = hasTiles ? readBlockEntity(palette[idx], tiles.get(`${lx},${ly},${lz}`)) : undefined;
      section.set((x & 15) + ((z & 15) << 4) + ((y & 15) << 8), id, entity);
    }
  }
  if (sections.size) {
    for (const [key, section] of sections) sections.set(key, section.tryCompactUniform());
    store.replaceSections(sections);
  }
}

export async function decodeStructureToScene(
  bytes: Uint8Array<ArrayBuffer>,
  format: string,
  filename: string | undefined,
  clipboard?: Clipboard,
  blockLimit?: number,
): Promise<BuildScene> {
  if (!(JAVA_STRUCTURE_FORMATS as readonly string[]).includes(format)) throw new Error('未知结构格式。');
  if (format !== 'litematic') {
    const project = await decodeStructure(bytes, format, filename);
    return new BuildScene(project, clipboard, blockLimit);
  }
  const root = await readNbt(bytes) as StructureRoot;
  const dataVersion = root.MinecraftDataVersion;
  if (dataVersion !== undefined && (!Number.isInteger(dataVersion) || dataVersion > 2_147_483_647)) {
    throw new Error('结构文件中的 DataVersion 无效。');
  }
  const base = emptyProject((dataVersion as number) > 0 ? dataVersion : undefined, DEFAULT_PROJECT_SEED);
  const label = typeof root.Metadata?.Name === 'string' ? root.Metadata.Name.trim() : '';
  base.name = (label || filename?.trim() || base.name).slice(0, 120).replace(/[\uD800-\uDBFF]$/, '').trim() || base.name;
  const scene = new BuildScene(base, clipboard, blockLimit);
  readLitematicIntoStore(root, scene.blocks);
  return scene;
}
