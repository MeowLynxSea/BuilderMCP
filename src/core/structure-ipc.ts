import { BlockSection, BlockStore, CHUNK_SIZE, chunkOrigin } from './block-store.ts';
import { BuildScene, isAir, point, stateKey, stateOf } from './scene.ts';
import type { Block, BlockEntity, BlockState, Clipboard, Project } from './scene.ts';
import { blockEntityOf } from './block-entities.ts';

// Header: u32 JSON byte length, then UTF-8 metadata/palette. Each little-endian
// block record is three i32 coordinates followed by a u32 palette index.
interface PaletteEntry { state: BlockState; blockEntity?: BlockEntity }

export function packStructure({ version, name, dataVersion, blocks }: Pick<Project, 'version' | 'name' | 'dataVersion'> & { blocks: BlockStore | Block[] }): Uint8Array {
  const palette: PaletteEntry[] = [];
  const paletteIds = new Map<string, number>();
  const stateKeys = new WeakMap<BlockState, string>();
  const entityKeys = new WeakMap<BlockEntity, string>();

  const paletteIndexOf = (state: BlockState, blockEntity?: BlockEntity) => {
    let key = stateKeys.get(state);
    if (key === undefined) {
      key = stateKey(state);
      stateKeys.set(state, key);
    }
    if (blockEntity) {
      let entityKey = entityKeys.get(blockEntity);
      if (entityKey === undefined) {
        entityKey = JSON.stringify(blockEntity);
        entityKeys.set(blockEntity, entityKey);
      }
      key += '\n' + entityKey;
    }
    let index = paletteIds.get(key);
    if (index === undefined) {
      index = palette.length;
      paletteIds.set(key, index);
      palette.push(blockEntity ? { state, blockEntity } : { state });
    }
    return index;
  };

  if (blocks instanceof BlockStore) {
    const storePalette = blocks.paletteStates();
    const used = new Uint8Array(storePalette.length + 1);
    for (const key of blocks.sectionKeys()) {
      const section = blocks.section(key)!;
      if (section.uniform) used[section.uniform] = 1;
      else if (section.cuboid) used[section.cuboid.id] = 1;
      else if (section.cells instanceof Map) {
        for (const id of section.cells.values()) used[id] = 1;
      } else if (section.cells) {
        const cells = section.cells;
        for (let i = 0; i < cells.length; i++) used[cells[i]] = 1;
      }
    }
    const idToPalette = new Uint32Array(used.length);
    for (let id = 1; id < used.length; id++) {
      if (used[id]) idToPalette[id] = paletteIndexOf(storePalette[id - 1]);
    }
    // Pre-register any block entities so the header palette is complete before allocating the buffer.
    for (const key of blocks.sectionKeys()) {
      const section = blocks.section(key)!;
      if (section.entities?.size) {
        for (const [local, entity] of section.entities) {
          const id = section.id(local);
          if (id) paletteIndexOf(storePalette[id - 1], entity);
        }
      }
    }
    const header = new TextEncoder().encode(JSON.stringify({ version, name, dataVersion, palette }));
    const bytes = new Uint8Array(4 + header.length + 16 * blocks.size);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, header.length, true);
    bytes.set(header, 4);
    let offset = 4 + header.length;

    const writeRecord = (x: number, y: number, z: number, idx: number) => {
      view.setInt32(offset, x, true);
      view.setInt32(offset + 4, y, true);
      view.setInt32(offset + 8, z, true);
      view.setUint32(offset + 12, idx, true);
      offset += 16;
    };

    for (const key of blocks.sectionKeys()) {
      const section = blocks.section(key)!;
      const [ox, oy, oz] = chunkOrigin(key);
      const entities = section.entities?.size ? section.entities : undefined;
      if (section.uniform && !entities) {
        const idx = idToPalette[section.uniform];
        for (let y = oy; y < oy + CHUNK_SIZE; y++) {
          for (let z = oz; z < oz + CHUNK_SIZE; z++) {
            for (let x = ox; x < ox + CHUNK_SIZE; x++) writeRecord(x, y, z, idx);
          }
        }
      } else if (section.cuboid && !entities) {
        const { id, min, max } = section.cuboid;
        const idx = idToPalette[id];
        for (let y = min[1]; y < max[1]; y++) {
          for (let z = min[2]; z < max[2]; z++) {
            for (let x = min[0]; x < max[0]; x++) writeRecord(x, y, z, idx);
          }
        }
      } else if (section.cells instanceof Map) {
        for (const [local, id] of section.cells) {
          const ent = entities?.get(local);
          const idx = ent ? paletteIndexOf(storePalette[id - 1], ent) : idToPalette[id];
          writeRecord(ox + (local & 15), oy + (local >> 8), oz + ((local >> 4) & 15), idx);
        }
      } else if (section.cells) {
        const cells = section.cells;
        for (let local = 0; local < cells.length; local++) {
          const id = cells[local];
          if (!id) continue;
          const ent = entities?.get(local);
          const idx = ent ? paletteIndexOf(storePalette[id - 1], ent) : idToPalette[id];
          writeRecord(ox + (local & 15), oy + (local >> 8), oz + ((local >> 4) & 15), idx);
        }
      } else {
        for (const local of section.indices()) {
          const id = section.id(local);
          const ent = entities?.get(local);
          const idx = ent ? paletteIndexOf(storePalette[id - 1], ent) : idToPalette[id];
          writeRecord(ox + (local & 15), oy + (local >> 8), oz + ((local >> 4) & 15), idx);
        }
      }
    }
    return bytes;
  }

  const indices = new Uint32Array(blocks.length);
  for (let i = 0; i < blocks.length; i++) {
    indices[i] = paletteIndexOf(blocks[i].state, blocks[i].blockEntity);
  }
  const header = new TextEncoder().encode(JSON.stringify({ version, name, dataVersion, palette }));
  const bytes = new Uint8Array(4 + header.length + 16 * blocks.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, header.length, true);
  bytes.set(header, 4);
  for (let i = 0, offset = 4 + header.length; i < blocks.length; i++, offset += 16) {
    const [x, y, z] = blocks[i].pos;
    view.setInt32(offset, x, true);
    view.setInt32(offset + 4, y, true);
    view.setInt32(offset + 8, z, true);
    view.setUint32(offset + 12, indices[i], true);
  }
  return bytes;
}

interface UnpackedStructureHeader {
  path: string;
  format: string;
  version: number;
  name: string;
  dataVersion: number;
  palette: PaletteEntry[];
}

export function unpackStructureToScene(bytes: Uint8Array, clipboard?: Clipboard, blockLimit?: number) {
  if (bytes.byteLength < 4) throw new Error('Invalid binary structure payload.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(0, true);
  if (bytes.byteLength < 4 + headerLen || (bytes.byteLength - 4 - headerLen) % 16 !== 0) {
    throw new Error('Invalid binary structure payload.');
  }
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLen))) as UnpackedStructureHeader;
  const scene = new BuildScene({ version: 1, name: header.name, dataVersion: header.dataVersion, blocks: [] }, clipboard, blockLimit);
  const store = scene.blocks;
  const paletteIds = new Uint32Array(header.palette.length);
  const paletteEntities: (BlockEntity | undefined)[] = new Array(header.palette.length);
  for (let i = 0; i < header.palette.length; i++) {
    const entry = header.palette[i];
    const state = stateOf(entry.state);
    if (!isAir(state.name)) {
      paletteIds[i] = store.paletteId(state);
      paletteEntities[i] = blockEntityOf(state, entry.blockEntity);
    }
  }
  const sections = new Map<string, BlockSection>();
  let lastCx = NaN, lastCy = NaN, lastCz = NaN;
  let lastSection: BlockSection | undefined;
  const count = (bytes.byteLength - 4 - headerLen) / 16;
  for (let i = 0, off = 4 + headerLen; i < count; i++, off += 16) {
    const x = view.getInt32(off, true);
    const y = view.getInt32(off + 4, true);
    const z = view.getInt32(off + 8, true);
    const pIdx = view.getUint32(off + 12, true);
    const id = paletteIds[pIdx];
    if (!id) continue;
    point([x, y, z]);
    const cx = x >> 4, cy = y >> 4, cz = z >> 4;
    let section = lastSection;
    if (cx !== lastCx || cy !== lastCy || cz !== lastCz) {
      const key = `${cx},${cy},${cz}`;
      section = sections.get(key);
      if (!section) {
        section = new BlockSection();
        sections.set(key, section);
      }
      lastCx = cx; lastCy = cy; lastCz = cz; lastSection = section;
    }
    section!.set((x & 15) + ((z & 15) << 4) + ((y & 15) << 8), id, paletteEntities[pIdx]);
  }
  if (sections.size) {
    for (const [key, section] of sections) {
      sections.set(key, section.tryCompactUniform());
    }
    store.replaceSections(sections);
  }
  return { path: header.path, format: header.format, scene };
}
