import { stateKey } from './scene.ts';
import type { BlockEntity, BlockState, Project } from './scene.ts';

// Header: u32 JSON byte length, then UTF-8 metadata/palette. Each little-endian
// block record is three i32 coordinates followed by a u32 palette index.
interface PaletteEntry { state: BlockState; blockEntity?: BlockEntity }

export function packStructure({ version, name, dataVersion, blocks }: Project): Uint8Array {
  const palette: PaletteEntry[] = [];
  const paletteIds = new Map<string, number>();
  const stateKeys = new WeakMap<BlockState, string>();
  const entityKeys = new WeakMap<BlockEntity, string>();
  const indices = new Uint32Array(blocks.length);
  for (let i = 0; i < blocks.length; i++) {
    const { state, blockEntity } = blocks[i];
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
      palette.push({ state, blockEntity });
    }
    indices[i] = index;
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
