import { coordinateArray, PartIndex } from '../bim/part-index.ts';
import { isCellKey } from '../bim/cell-map.ts';
import { deflateSync, inflateSync } from 'fflate';
import { parseAsset } from '../bim/assets.ts';
import { anchorsOf, BimModel, restoreModel } from '../bim/model.ts';
import type { ArchitecturalAsset, AssetTier, AssetTransform, Axis, Level, Part, Refs, Variables } from '../bim/types.ts';
import { parseSitePlan } from '../bim/site-plan.ts';
import { blockEntityOf } from './block-entities.ts';
import { BlockSection, CHUNK_SIZE, chunkKey, chunkOrigin, coordinates } from './block-store.ts';
import type { BlockStore } from './block-store.ts';
import { BlockSelection } from './block-selection.ts';
import { BuildScene, cellKey, isAir, MAX_COORDINATE, point, projectMetadata, stateKey, stateOf } from './scene.ts';
import type { Block, BlockState, Clipboard, HistoryEntry, SceneDesign } from './scene.ts';
import { ProjectVersions, versionLabel } from './project-versions.ts';
import type { MergeRecord, VersionSnapshot } from './project-versions.ts';

export const NATIVE_PROJECT_FORMAT = 'builder';
const MAGIC = 'buildermcp.project';
const BINARY_MAGIC = [0x42, 0x4d, 0x43, 0x50] as const; // "BMCP"
const BINARY_VERSION = 5;
const COMPACT_SELECTION_VERSION = 6;
const BINARY_HEADER_SIZE = 8;
const FLAG_VERSIONED = 1;

const REC_HEADER = 1;
const REC_SECTION = 2;
const REC_MODEL = 3;
const REC_DESIGN = 4;
const REC_HISTORY = 5;
const REC_FUTURE = 6;
const REC_SNAPSHOT = 7;
const REC_SNAPSHOT_SECTION = 8;
const REC_BRANCHES = 9;
const REC_END = 10;
const REC_PART = 11;
const REC_MODEL_BIN = 12;
const REC_DESIGN_BIN = 13;
const REC_PROCEDURE = 14;
const REC_ASSET = 15;

const SEC_NULL = 0;
const SEC_UNIFORM = 1;
const SEC_CUBOID = 2;
const SEC_SPARSE = 3;
const SEC_DENSE_U8 = 4;
const SEC_DENSE_U16 = 5;
const SEC_DENSE_U32 = 6;
const SEC_HAS_ENTITIES = 0x80;

const SECTION_CELLS = CHUNK_SIZE ** 3;
const ENCODE_CHUNK_BYTES = 4 * 1024 * 1024;
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const MIN_CHUNK_COORD = Math.floor(-MAX_COORDINATE / CHUNK_SIZE);
const MAX_CHUNK_COORD = Math.floor(MAX_COORDINATE / CHUNK_SIZE);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

type Base64Bytes = Uint8Array & { toBase64?: () => string };
const base64Bytes = Uint8Array as typeof Uint8Array & { fromBase64?: (value: string) => Uint8Array };

function hasCompactSelection(selection: BlockSelection): boolean {
  // Keep small selections readable by v5 editors.
  return Boolean(selection.sections) && selection.size > SECTION_CELLS;
}

function parseChunkCoords(key: string): [number, number, number] {
  const first = key.indexOf(',');
  const second = key.indexOf(',', first + 1);
  return [Number(key.slice(0, first)), Number(key.slice(first + 1, second)), Number(key.slice(second + 1))];
}

function encodeSectionBytes(
  store: BlockStore,
  key: string,
  section: BlockSection | undefined,
  paletteLen: number,
  sharedPalette: readonly BlockState[],
): Uint8Array {
  const [cx, cy, cz] = parseChunkCoords(key);
  if (!section) {
    const out = new Uint8Array(13);
    const view = new DataView(out.buffer);
    view.setInt32(0, cx, true);
    view.setInt32(4, cy, true);
    view.setInt32(8, cz, true);
    out[12] = SEC_NULL;
    return out;
  }

  const samePalette = store.paletteStates() === sharedPalette;
  const remap = (id: number) => (samePalette ? id : id);
  const entitiesBytes = section.entities?.size
    ? textEncoder.encode(JSON.stringify([...section.entities]))
    : null;
  const entityFlag = entitiesBytes ? SEC_HAS_ENTITIES : 0;
  const entityExtra = entitiesBytes ? 4 + entitiesBytes.byteLength : 0;

  let bodyKind: number;
  let bodyLen: number;
  let sparseEntries: [number, number][] | undefined;

  if (section.uniform && !section.cells) {
    bodyKind = SEC_UNIFORM;
    bodyLen = 4;
  } else if (section.cuboid) {
    bodyKind = SEC_CUBOID;
    bodyLen = 10;
  } else if (section.cells instanceof Map) {
    bodyKind = SEC_SPARSE;
    bodyLen = 2 + section.cells.size * 6;
  } else if (section.cells) {
    if (section.size < 512) {
      sparseEntries = [];
      const cells = section.cells;
      for (let i = 0; i < SECTION_CELLS; i++) {
        const id = cells[i];
        if (id) sparseEntries.push([i, remap(id)]);
      }
      bodyKind = SEC_SPARSE;
      bodyLen = 2 + sparseEntries.length * 6;
    } else if (paletteLen <= 255) {
      bodyKind = SEC_DENSE_U8;
      bodyLen = SECTION_CELLS;
    } else if (paletteLen <= 65535) {
      bodyKind = SEC_DENSE_U16;
      bodyLen = SECTION_CELLS * 2;
    } else {
      bodyKind = SEC_DENSE_U32;
      bodyLen = SECTION_CELLS * 4;
    }
  } else {
    bodyKind = SEC_SPARSE;
    bodyLen = 2;
  }

  const out = new Uint8Array(13 + bodyLen + entityExtra);
  const view = new DataView(out.buffer);
  view.setInt32(0, cx, true);
  view.setInt32(4, cy, true);
  view.setInt32(8, cz, true);
  out[12] = bodyKind | entityFlag;

  let offset = 13;
  if (bodyKind === SEC_UNIFORM) {
    view.setUint32(offset, remap(section.uniform), true);
    offset += 4;
  } else if (bodyKind === SEC_CUBOID) {
    const { id, start, end } = section.cuboid!;
    view.setUint32(offset, remap(id), true);
    out[offset + 4] = start[0];
    out[offset + 5] = start[1];
    out[offset + 6] = start[2];
    out[offset + 7] = end[0];
    out[offset + 8] = end[1];
    out[offset + 9] = end[2];
    offset += 10;
  } else if (bodyKind === SEC_SPARSE) {
    if (sparseEntries) {
      view.setUint16(offset, sparseEntries.length, true);
      offset += 2;
      for (let i = 0; i < sparseEntries.length; i++) {
        const [idx, id] = sparseEntries[i];
        view.setUint16(offset, idx, true);
        view.setUint32(offset + 2, id, true);
        offset += 6;
      }
    } else if (section.cells instanceof Map) {
      view.setUint16(offset, section.cells.size, true);
      offset += 2;
      for (const [idx, id] of section.cells) {
        view.setUint16(offset, idx, true);
        view.setUint32(offset + 2, remap(id), true);
        offset += 6;
      }
    } else {
      view.setUint16(offset, 0, true);
      offset += 2;
    }
  } else if (bodyKind === SEC_DENSE_U8) {
    const cells = section.cells as Uint8Array | Uint16Array | Uint32Array;
    if (cells instanceof Uint8Array) {
      out.set(cells, offset);
    } else {
      for (let i = 0; i < SECTION_CELLS; i++) out[offset + i] = cells[i];
    }
    offset += SECTION_CELLS;
  } else if (bodyKind === SEC_DENSE_U16) {
    const cells = section.cells as Uint8Array | Uint16Array | Uint32Array;
    if (cells instanceof Uint16Array && LITTLE_ENDIAN) {
      out.set(new Uint8Array(cells.buffer, cells.byteOffset, SECTION_CELLS * 2), offset);
    } else {
      for (let i = 0; i < SECTION_CELLS; i++) view.setUint16(offset + i * 2, cells[i], true);
    }
    offset += SECTION_CELLS * 2;
  } else if (bodyKind === SEC_DENSE_U32) {
    const cells = section.cells as Uint8Array | Uint16Array | Uint32Array;
    if (cells instanceof Uint32Array && LITTLE_ENDIAN) {
      out.set(new Uint8Array(cells.buffer, cells.byteOffset, SECTION_CELLS * 4), offset);
    } else {
      for (let i = 0; i < SECTION_CELLS; i++) view.setUint32(offset + i * 4, cells[i], true);
    }
    offset += SECTION_CELLS * 4;
  }

  if (entitiesBytes) {
    view.setUint32(offset, entitiesBytes.byteLength, true);
    out.set(entitiesBytes, offset + 4);
  }
  return out;
}

class BinaryChunkWriter {
  buf = new Uint8Array(ENCODE_CHUNK_BYTES);
  view = new DataView(this.buf.buffer);
  offset = 0;

  *writeRaw(bytes: Uint8Array): Generator<Uint8Array> {
    if (this.offset + bytes.byteLength > this.buf.byteLength) {
      if (this.offset > 0) {
        yield this.buf.slice(0, this.offset);
        this.offset = 0;
      }
      if (bytes.byteLength >= this.buf.byteLength) {
        yield bytes;
        return;
      }
    }
    this.buf.set(bytes, this.offset);
    this.offset += bytes.byteLength;
  }

  *writeRecord(type: number, payload: Uint8Array): Generator<Uint8Array> {
    const total = 5 + payload.byteLength;
    if (this.offset + total > this.buf.byteLength) {
      if (this.offset > 0) {
        yield this.buf.slice(0, this.offset);
        this.offset = 0;
      }
      if (total > this.buf.byteLength) {
        const out = new Uint8Array(total);
        out[0] = type;
        new DataView(out.buffer).setUint32(1, payload.byteLength, true);
        out.set(payload, 5);
        yield out;
        return;
      }
    }
    this.buf[this.offset] = type;
    this.view.setUint32(this.offset + 1, payload.byteLength, true);
    this.buf.set(payload, this.offset + 5);
    this.offset += total;
  }

  *writeJson(type: number, value: unknown): Generator<Uint8Array> {
    yield* this.writeRecord(type, textEncoder.encode(JSON.stringify(value)));
  }

  *writeDenseSectionFast(
    type: number,
    cx: number,
    cy: number,
    cz: number,
    cells: Uint8Array | Uint16Array | Uint32Array,
    paletteLen: number,
  ): Generator<Uint8Array> {
    const kind = paletteLen <= 255 ? SEC_DENSE_U8 : paletteLen <= 65535 ? SEC_DENSE_U16 : SEC_DENSE_U32;
    const bodyLen = kind === SEC_DENSE_U8 ? SECTION_CELLS : kind === SEC_DENSE_U16 ? SECTION_CELLS * 2 : SECTION_CELLS * 4;
    const payloadLen = 13 + bodyLen;
    const total = 5 + payloadLen;
    if (this.offset + total > this.buf.byteLength) {
      yield this.buf.slice(0, this.offset);
      this.offset = 0;
    }
    const base = this.offset;
    const buf = this.buf;
    const view = this.view;
    buf[base] = type;
    view.setUint32(base + 1, payloadLen, true);
    view.setInt32(base + 5, cx, true);
    view.setInt32(base + 9, cy, true);
    view.setInt32(base + 13, cz, true);
    buf[base + 17] = kind;
    const dataOff = base + 18;
    if (kind === SEC_DENSE_U8) {
      if (cells instanceof Uint8Array) {
        buf.set(cells, dataOff);
      } else {
        for (let i = 0; i < SECTION_CELLS; i++) buf[dataOff + i] = cells[i];
      }
    } else if (kind === SEC_DENSE_U16) {
      if (cells instanceof Uint16Array && LITTLE_ENDIAN) {
        buf.set(new Uint8Array(cells.buffer, cells.byteOffset, SECTION_CELLS * 2), dataOff);
      } else {
        for (let i = 0; i < SECTION_CELLS; i++) view.setUint16(dataOff + i * 2, cells[i], true);
      }
    } else {
      if (cells instanceof Uint32Array && LITTLE_ENDIAN) {
        buf.set(new Uint8Array(cells.buffer, cells.byteOffset, SECTION_CELLS * 4), dataOff);
      } else {
        for (let i = 0; i < SECTION_CELLS; i++) view.setUint32(dataOff + i * 4, cells[i], true);
      }
    }
    this.offset = base + total;
  }

  *writeSectionRecord(
    type: number,
    store: BlockStore,
    key: string,
    section: BlockSection | undefined,
    paletteLen: number,
    sharedPalette: readonly BlockState[],
  ): Generator<Uint8Array> {
    if (
      section &&
      !section.uniform &&
      !section.cuboid &&
      !section.entities?.size &&
      section.cells &&
      !(section.cells instanceof Map) &&
      section.size >= 512 &&
      store.paletteStates() === sharedPalette
    ) {
      const [cx, cy, cz] = parseChunkCoords(key);
      yield* this.writeDenseSectionFast(type, cx, cy, cz, section.cells, paletteLen);
      return;
    }
    yield* this.writeRecord(type, encodeSectionBytes(store, key, section, paletteLen, sharedPalette));
  }

  *flush(): Generator<Uint8Array> {
    if (this.offset > 0) {
      yield this.buf.slice(0, this.offset);
      this.offset = 0;
    }
  }
}

function encodeBinaryPart(part: Part): Uint8Array {
  const metaBytes = textEncoder.encode(JSON.stringify({
    id: part.id,
    op: part.op,
    ...(part.tier && part.tier !== 'primitive' ? { tier: part.tier } : {}),
    ...(part.assetId ? { assetId: part.assetId } : {}),
    ...(part.parent ? { parent: part.parent } : {}),
    ...(part.children?.length ? { children: part.children } : {}),
    ...(part.transform ? { transform: part.transform } : {}),
    ...(part.params ? { params: part.params } : {}),
    ...(part.materialMap ? { materialMap: part.materialMap } : {}),
    ...(part.seed !== undefined ? { seed: part.seed } : {}),
    ...(part.worldSeed !== undefined ? { worldSeed: part.worldSeed } : {}),
    ...(part.definition ? { definition: part.definition } : {}),
    input: part.input,
    variables: part.variables,
    box: part.box,
    refs: part.refs,
    palette: part.palette,
  }));
  const cellCount = part.indices.length;
  const idxWidth = part.palette.length <= 255 ? 1 : part.palette.length <= 65535 ? 2 : 4;
  const cellsBytes = cellCount * 12;
  const indicesBytes = cellCount * idxWidth;
  const raw = new Uint8Array(4 + metaBytes.byteLength + 5 + cellsBytes + indicesBytes);
  const view = new DataView(raw.buffer);
  view.setUint32(0, metaBytes.byteLength, true);
  raw.set(metaBytes, 4);
  let off = 4 + metaBytes.byteLength;
  view.setUint32(off, cellCount, true);
  raw[off + 4] = idxWidth;
  off += 5;
  if (cellCount) {
    if (LITTLE_ENDIAN && part.cells instanceof Int32Array) {
      raw.set(new Uint8Array(part.cells.buffer, part.cells.byteOffset, cellsBytes), off);
    } else {
      for (let i = 0; i < cellCount * 3; i++) view.setInt32(off + i * 4, part.cells[i], true);
    }
    off += cellsBytes;
    const indices = part.indices;
    if (idxWidth === 1) {
      for (let i = 0; i < cellCount; i++) raw[off + i] = indices[i];
    } else if (idxWidth === 2) {
      for (let i = 0; i < cellCount; i++) view.setUint16(off + i * 2, indices[i], true);
    } else if (LITTLE_ENDIAN && indices instanceof Uint32Array) {
      raw.set(new Uint8Array(indices.buffer, indices.byteOffset, indicesBytes), off);
    } else {
      for (let i = 0; i < cellCount; i++) view.setUint32(off + i * 4, indices[i], true);
    }
  }
  return deflateSync(raw, { level: 1 });
}

// A v5 part does not have an uncompressed length prefix. Reuse a bounded
// output buffer across parts. fflate truncates when `out` is full, so retry
// with its growing decoder on an exact fit or overflow before validating.
function inflatePart(payload: Uint8Array, scratch: Uint8Array): Uint8Array {
  try {
    const raw = inflateSync(payload, { out: scratch });
    if (raw.length < scratch.length) return raw;
  } catch (error) {
    // Uncompressed DEFLATE blocks can overrun `out` via TypedArray.set.
    if (!(error instanceof RangeError)) invalid();
  }
  try { return inflateSync(payload); } catch { invalid(); }
}

function decodeBinaryPart(raw: Uint8Array): Part {
  if (raw.byteLength < 9) invalid();
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const metaLen = view.getUint32(0, true);
  if (raw.byteLength < 4 + metaLen + 5) invalid();
  let meta: Record<string, unknown>;
  try { meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + metaLen))); } catch { invalid(); }
  if (typeof meta?.id !== 'string' || !Array.isArray(meta.palette)) invalid();
  const palette: (BlockState | null)[] = [];
  for (const state of meta.palette) {
    if (state !== null && (typeof state !== 'object' || typeof (state as BlockState).name !== 'string')) invalid();
    palette.push(state as BlockState | null);
  }
  let off = 4 + metaLen;
  const cellCount = view.getUint32(off, true);
  const idxWidth = raw[off + 4];
  off += 5;
  if (idxWidth !== 1 && idxWidth !== 2 && idxWidth !== 4) invalid();
  const cellsBytes = cellCount * 12;
  const indicesBytes = cellCount * idxWidth;
  if (raw.byteLength !== off + cellsBytes + indicesBytes) invalid();
  let min = 0, max = 0;
  for (let i = off; i < off + cellsBytes; i += 4) {
    const coord = view.getInt32(i, true);
    if (coord < min) min = coord;
    if (coord > max) max = coord;
  }
  const CoordArray = coordinateArray(min, max);
  const cells = new CoordArray(cellCount * 3);
  for (let i = 0; i < cells.length; i++) cells[i] = view.getInt32(off + i * 4, true);
  off += cellsBytes;
  const indices = idxWidth === 1 ? new Uint8Array(cellCount) : idxWidth === 2 ? new Uint16Array(cellCount) : new Uint32Array(cellCount);
  const paletteLen = palette.length;
  if (idxWidth === 1) {
    for (let i = 0; i < cellCount; i++) {
      const code = raw[off + i];
      if (code >= paletteLen) invalid();
      indices[i] = code;
    }
  } else if (idxWidth === 2) {
    for (let i = 0; i < cellCount; i++) {
      const code = view.getUint16(off + i * 2, true);
      if (code >= paletteLen) invalid();
      indices[i] = code;
    }
  } else {
    if (LITTLE_ENDIAN) {
      new Uint8Array(indices.buffer).set(raw.subarray(off, off + indicesBytes));
    } else {
      for (let i = 0; i < cellCount; i++) indices[i] = view.getUint32(off + i * 4, true);
    }
    for (let i = 0; i < cellCount; i++) if (indices[i] >= paletteLen) invalid();
  }
  const at = new PartIndex(cells);
  const refs = (meta.refs ?? {}) as Refs;
  const box = (meta.box ?? null) as Part['box'];
  if (meta.tier !== undefined && !['primitive', 'component', 'assembly'].includes(meta.tier as string)) invalid();
  if (meta.assetId !== undefined && typeof meta.assetId !== 'string') invalid();
  if (meta.parent !== undefined && typeof meta.parent !== 'string') invalid();
  if (meta.children !== undefined && (!Array.isArray(meta.children) || meta.children.some(c => typeof c !== 'string'))) invalid();
  if (meta.worldSeed !== undefined && typeof meta.worldSeed !== 'string') invalid();
  if (meta.definition !== undefined && (!meta.definition || typeof meta.definition !== 'object' || Array.isArray(meta.definition))) invalid();
  const children = meta.children as string[] | undefined;
  return {
    id: meta.id,
    op: meta.op as string,
    ...(meta.tier ? { tier: meta.tier as AssetTier } : {}),
    ...(meta.assetId ? { assetId: meta.assetId as string } : {}),
    ...(meta.parent ? { parent: meta.parent as string } : {}),
    ...(children?.length ? { children: [...children] } : {}),
    ...(meta.transform ? { transform: meta.transform as AssetTransform } : {}),
    ...(meta.params ? { params: meta.params as Record<string, unknown> } : {}),
    ...(meta.materialMap ? { materialMap: meta.materialMap as Record<string, string> } : {}),
    ...(meta.seed !== undefined ? { seed: meta.seed as number } : {}),
    ...(meta.worldSeed !== undefined ? { worldSeed: meta.worldSeed as string } : {}),
    ...(meta.definition ? { definition: meta.definition as ArchitecturalAsset } : {}),
    input: meta.input,
    variables: meta.variables as Variables,
    box,
    refs,
    palette,
    cells,
    indices,
    at,
    anchors: box ? { ...anchorsOf(box), ...refs } : { ...refs },
  };
}

function encodeBinaryModel(model: BimModel, partIndices: number[]): Uint8Array {
  const baselinePalette: BlockState[] = [];
  const stateIds = new Map<string, number>();
  const stateCache = new WeakMap<BlockState, number>();
  const idOf = (state: BlockState) => {
    let idx = stateCache.get(state);
    if (idx !== undefined) return idx;
    const key = stateKey(state);
    idx = stateIds.get(key);
    if (idx === undefined) {
      idx = baselinePalette.length;
      stateIds.set(key, idx);
      baselinePalette.push(state);
    }
    stateCache.set(state, idx);
    return idx;
  };
  let nonNullCount = 0;
  const extraNullBaseline: string[] = [];
  let inClaimsCount = 0;
  for (const [x, y, z, state] of model.baseline.tuples()) {
    const inClaims = model.claims.hasAt(x, y, z);
    if (inClaims) inClaimsCount++;
    if (state === null) {
      if (!inClaims) extraNullBaseline.push(`${x},${y},${z}`);
    } else {
      nonNullCount++;
      idOf(state);
    }
  }
  const missingBaseline: string[] = [];
  if (inClaimsCount < model.claims.size) {
    for (const key of model.claims.keys()) {
      if (!model.baseline.has(key)) missingBaseline.push(key);
    }
  }
  const metaBytes = textEncoder.encode(JSON.stringify({
    levels: [...model.levels.values()],
    axes: [...model.axes.values()],
    parts: partIndices,
    baselinePalette,
    ...(extraNullBaseline.length ? { extraNullBaseline } : {}),
    ...(missingBaseline.length ? { missingBaseline } : {}),
  }));
  const raw = new Uint8Array(4 + metaBytes.byteLength + 4 + nonNullCount * 16);
  const view = new DataView(raw.buffer);
  view.setUint32(0, metaBytes.byteLength, true);
  raw.set(metaBytes, 4);
  let off = 4 + metaBytes.byteLength;
  view.setUint32(off, nonNullCount, true);
  off += 4;
  if (nonNullCount) for (const [x, y, z, state] of model.baseline.tuples()) {
    if (state === null) continue;
    view.setInt32(off, x, true);
    view.setInt32(off + 4, y, true);
    view.setInt32(off + 8, z, true);
    view.setUint32(off + 12, idOf(state), true);
    off += 16;
  }
  return deflateSync(raw, { level: 1 });
}

interface ModelPrefix {
  children: Map<Part, ModelPrefix>;
  models: { model: BimModel; restoreBaseline(): void }[];
}
const modelPrefix = (): ModelPrefix => ({ children: new Map(), models: [] });

// The current model is usually written before its history. Share common runs
// of parts independently of file order, including across diverging branches.
async function restoreLedgers(root: ModelPrefix) {
  let lastYield = performance.now();
  const pending = [{ node: root, ledger: new BimModel() }];
  while (pending.length) {
    const { node, ledger } = pending.pop()!;
    for (const { model, restoreBaseline } of node.models) {
      model.claims = ledger.claims.copy();
      model.baseline = ledger.claims.withValue<BlockState | null>(null);
      restoreBaseline();
    }
    let remaining = node.children.size;
    for (const [part, child] of node.children) {
      const branch = --remaining ? ledger.copy() : ledger;
      branch.record(part);
      pending.push({ node: child, ledger: branch });
      if (performance.now() - lastYield > 32) {
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
  }
}

function decodeBinaryModel(payload: Uint8Array, partsList: Part[], root: ModelPrefix): BimModel {
  let raw: Uint8Array;
  try { raw = inflateSync(payload); } catch { invalid(); }
  if (raw.byteLength < 8) invalid();
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const metaLen = view.getUint32(0, true);
  if (raw.byteLength < 4 + metaLen + 4) invalid();
  let meta: Record<string, unknown>;
  try { meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + metaLen))); } catch { invalid(); }
  if (!Array.isArray(meta.levels) || !Array.isArray(meta.axes) || !Array.isArray(meta.parts) || !Array.isArray(meta.baselinePalette)) invalid();
  let off = 4 + metaLen;
  const nonNullCount = view.getUint32(off, true);
  off += 4;
  if (raw.byteLength !== off + nonNullCount * 16) invalid();
  const baselinePalette: BlockState[] = [];
  for (const state of meta.baselinePalette) {
    if (!state || typeof state !== 'object' || typeof (state as BlockState).name !== 'string') invalid();
    baselinePalette.push(state as BlockState);
  }
  const partIds = meta.parts.map(idx => integer(idx, 0, partsList.length - 1));

  const model = new BimModel();
  model.levels = new Map((meta.levels as Level[]).map(level => [String(level?.name), level]));
  model.axes = new Map((meta.axes as Axis[]).map(axis => [String(axis?.label), axis]));
  let node = root;
  for (const idx of partIds) {
    const part = partsList[idx];
    if (model.parts.has(part.id)) invalid();
    model.parts.set(part.id, part);
    let child = node.children.get(part);
    if (!child) node.children.set(part, child = modelPrefix());
    node = child;
  }
  const { extraNullBaseline: extra = [], missingBaseline: missing = [] } = meta;
  if (!Array.isArray(extra) || !Array.isArray(missing) ||
      extra.some(key => !isCellKey(key)) || missing.some(key => !isCellKey(key))) invalid();
  node.models.push({ model, restoreBaseline() {
    for (let i = 0; i < nonNullCount; i++) {
      const pos = off + i * 16;
      const state = baselinePalette[view.getUint32(pos + 12, true)];
      if (!state) invalid();
      model.baseline.setAt(view.getInt32(pos, true), view.getInt32(pos + 4, true), view.getInt32(pos + 8, true), state);
    }
    for (const key of extra) model.baseline.set(key, null);
    for (const key of missing) model.baseline.delete(key);
  } });
  return model;
}

export function* encodeNativeProject(scene: BuildScene): Generator<Uint8Array> {
  const repo = scene.versions;
  const sharedPalette = scene.blocks.paletteStates();
  const paletteLen = sharedPalette.length;
  const writer = new BinaryChunkWriter();

  const header = new Uint8Array(BINARY_HEADER_SIZE);
  header[0] = BINARY_MAGIC[0];
  header[1] = BINARY_MAGIC[1];
  header[2] = BINARY_MAGIC[2];
  header[3] = BINARY_MAGIC[3];
  header[4] = 0;
  header[5] = hasCompactSelection(scene.selection) || [scene.history, scene.future].some(stack =>
    stack.some(entry => hasCompactSelection(entry.beforeSelection) || hasCompactSelection(entry.afterSelection)))
    ? COMPACT_SELECTION_VERSION : BINARY_VERSION;
  header[6] = repo ? FLAG_VERSIONED : 0;
  header[7] = 0;
  yield* writer.writeRaw(header);

  yield* writer.writeJson(REC_HEADER, {
    name: scene.name,
    dataVersion: scene.dataVersion,
    seed: scene.seed,
    revision: scene.revision,
    lastRevision: scene.lastRevision,
    selection: encodeSelection(scene.selection),
    palette: sharedPalette,
  });

  for (const key of scene.blocks.sectionKeys()) {
    yield* writer.writeSectionRecord(REC_SECTION, scene.blocks, key, scene.blocks.section(key), paletteLen, sharedPalette);
  }

  const designs = new Map<SceneDesign, number>();
  const models = new Map<BimModel, number>();
  const parts = new Map<Part, number>();
  const partByEncoded = new Map<string, { part: Part; id: number }>();
  let nextPartId = 0;
  const procedures = new Map<object, number>();
  const procedureByJson = new Map<string, number>();
  const assetsMap = new Map<ArchitecturalAsset, number>();
  const assetByJson = new Map<string, number>();
  function* designRecords(design: SceneDesign): Generator<Uint8Array> {
    if (designs.has(design)) return;
    const { model, sitePlan, procedures: runs, assets: projectAssets } = design;
    if (model && !models.has(model)) {
      const partIndices: number[] = [];
      for (const part of model.parts.values()) {
        let partId = parts.get(part);
        if (partId === undefined) {
          const n = part.indices.length;
          const sig = `${part.id}\0${part.op}\0${part.tier ?? ''}\0${part.assetId ?? ''}\0${part.parent ?? ''}\0${n}\0${n ? part.cells[0] : 0},${n ? part.cells[n * 3 - 1] : 0},${part.palette.length}\0${part.box ? `${part.box.min.join(',')},${part.box.max.join(',')}` : ''}`;
          const prev = partByEncoded.get(sig);
          if (
            prev &&
            prev.part.cells.length === part.cells.length &&
            prev.part.indices.length === part.indices.length &&
            prev.part.cells.every((v, i) => v === part.cells[i]) &&
            prev.part.indices.every((v, i) => v === part.indices[i]) &&
            JSON.stringify(prev.part.palette) === JSON.stringify(part.palette) &&
            JSON.stringify(prev.part.input) === JSON.stringify(part.input) &&
            JSON.stringify(prev.part.variables) === JSON.stringify(part.variables) &&
            JSON.stringify(prev.part.refs) === JSON.stringify(part.refs) &&
            JSON.stringify(prev.part.children) === JSON.stringify(part.children) &&
            JSON.stringify(prev.part.transform) === JSON.stringify(part.transform) &&
            JSON.stringify(prev.part.params) === JSON.stringify(part.params) &&
            JSON.stringify(prev.part.materialMap) === JSON.stringify(part.materialMap) &&
            JSON.stringify(prev.part.definition) === JSON.stringify(part.definition) &&
            // The box is measured from the parts a part holds, so two parts that
            // hold the same blocks in the same place still differ in it.
            JSON.stringify(prev.part.box) === JSON.stringify(part.box) &&
            prev.part.seed === part.seed &&
            prev.part.worldSeed === part.worldSeed
          ) {
            partId = prev.id;
            parts.set(part, partId);
          } else {
            partId = nextPartId++;
            parts.set(part, partId);
            partByEncoded.set(sig, { part, id: partId });
            yield* writer.writeRecord(REC_PART, encodeBinaryPart(part));
          }
        }
        partIndices.push(partId);
      }
      models.set(model, models.size);
      yield* writer.writeRecord(REC_MODEL_BIN, encodeBinaryModel(model, partIndices));
    }
    let procIndices: number[] | undefined;
    if (runs !== undefined) {
      procIndices = [];
      for (const run of runs) {
        let procId = procedures.get(run);
        if (procId === undefined) {
          const json = JSON.stringify(run);
          procId = procedureByJson.get(json);
          if (procId === undefined) {
            procId = procedureByJson.size;
            procedureByJson.set(json, procId);
            yield* writer.writeRecord(REC_PROCEDURE, deflateSync(textEncoder.encode(json), { level: 1 }));
          }
          procedures.set(run, procId);
        }
        procIndices.push(procId);
      }
    }
    let assetIndices: number[] | undefined;
    if (projectAssets !== undefined) {
      const list = Object.values(projectAssets);
      if (list.length) {
        assetIndices = [];
        for (const asset of list) {
          let assetId = assetsMap.get(asset);
          if (assetId === undefined) {
            const json = JSON.stringify(asset);
            assetId = assetByJson.get(json);
            if (assetId === undefined) {
              assetId = assetByJson.size;
              assetByJson.set(json, assetId);
              yield* writer.writeRecord(REC_ASSET, deflateSync(textEncoder.encode(json), { level: 1 }));
            }
            assetsMap.set(asset, assetId);
          }
          assetIndices.push(assetId);
        }
      }
    }
    designs.set(design, designs.size);
    const designBytes = textEncoder.encode(JSON.stringify({
      model: model && models.get(model),
      sitePlan,
      procedures: procIndices,
      ...(assetIndices ? { assets: assetIndices } : {}),
    }));
    yield* writer.writeRecord(REC_DESIGN_BIN, deflateSync(designBytes, { level: 1 }));
  }

  yield* designRecords(scene.design);

  for (const stack of ['history', 'future'] as const) {
    const recType = stack === 'history' ? REC_HISTORY : REC_FUTURE;
    for (const { updates, sections, design, beforeSelection, afterSelection, ...entry } of scene[stack]) {
      if (design) {
        yield* designRecords(design.before);
        yield* designRecords(design.after);
      }
      const metaBytes = textEncoder.encode(JSON.stringify({
        ...entry,
        updates: [...updates],
        beforeSelection: encodeSelection(beforeSelection),
        afterSelection: encodeSelection(afterSelection),
        design: design && [designs.get(design.before), designs.get(design.after)],
        hasSections: sections !== undefined,
      }));
      if (!sections) {
        const payload = new Uint8Array(4 + metaBytes.byteLength);
        new DataView(payload.buffer).setUint32(0, metaBytes.byteLength, true);
        payload.set(metaBytes, 4);
        yield* writer.writeRecord(recType, payload);
      } else {
        const encodedSections: Uint8Array[] = [];
        let sectionsBytes = 0;
        for (const [key, section] of sections) {
          const encoded = encodeSectionBytes(scene.blocks, key, section, paletteLen, sharedPalette);
          encodedSections.push(encoded);
          sectionsBytes += 4 + encoded.byteLength;
        }
        const payload = new Uint8Array(4 + metaBytes.byteLength + 4 + sectionsBytes);
        const view = new DataView(payload.buffer);
        view.setUint32(0, metaBytes.byteLength, true);
        payload.set(metaBytes, 4);
        let off = 4 + metaBytes.byteLength;
        view.setUint32(off, encodedSections.length, true);
        off += 4;
        for (const encoded of encodedSections) {
          view.setUint32(off, encoded.byteLength, true);
          payload.set(encoded, off + 4);
          off += 4 + encoded.byteLength;
        }
        yield* writer.writeRecord(recType, payload);
      }
    }
  }

  if (repo) {
    for (const { blocks, design, ...snapshot } of repo.snapshots) {
      yield* designRecords(design);
      yield* writer.writeJson(REC_SNAPSHOT, { ...snapshot, design: designs.get(design) });
      const parent = snapshot.parents.length ? repo.snapshotAt(snapshot.parents[0]).blocks : undefined;
      for (const key of new Set([...blocks.sectionKeys(), ...(parent?.sectionKeys() ?? [])])) {
        const section = blocks.section(key);
        if (section !== parent?.section(key)) {
          yield* writer.writeSectionRecord(REC_SNAPSHOT_SECTION, blocks, key, section, paletteLen, sharedPalette);
        }
      }
    }
    yield* writer.writeJson(REC_BRANCHES, {
      branches: [...repo.branches],
      current: repo.currentBranch,
      headRevision: repo.headRevision,
    });
  }

  const endPayload = new Uint8Array(8);
  new DataView(endPayload.buffer).setFloat64(0, scene.blocks.size, true);
  yield* writer.writeRecord(REC_END, endPayload);
  yield* writer.flush();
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

function encodeSelection(selection: BlockSelection) {
  if (!hasCompactSelection(selection)) return [...selection];
  return { sections: Array.from(selection.sections!, ([key, section]) => {
    if (section.size === SECTION_CELLS) return [key, null];
    if (section.cuboid) return [key, [...section.cuboid.start, ...section.cuboid.end]];
    const mask = new Uint8Array(SECTION_CELLS / 8) as Base64Bytes;
    for (const index of section.indices()) mask[index >> 3] |= 1 << (index & 7);
    return [key, mask.toBase64?.() ?? btoa(String.fromCharCode(...mask))];
  }) };
}

function selectionOf(value: unknown, compact = false) {
  if (Array.isArray(value)) {
    for (const key of value) keyPoint(key);
    return new BlockSelection(value);
  }
  if (!compact || !value || typeof value !== 'object' || !('sections' in value) || !Array.isArray(value.sections)) invalid();
  const sections = new Map<string, BlockSection>();
  for (const row of value.sections) {
    if (!Array.isArray(row) || row.length !== 2) invalid();
    const [key, mask] = row;
    const origin = keyPoint(key, CHUNK_SIZE);
    if (sections.has(key)) invalid();
    let section: BlockSection;
    if (mask === null) {
      point(origin.map(n => n + CHUNK_SIZE - 1));
      section = new BlockSection(1);
    } else if (Array.isArray(mask) && mask.length === 6) {
      const min = origin.map((n, axis) => n + integer(mask[axis], 0, CHUNK_SIZE - 1));
      const max = origin.map((n, axis) => n + integer(mask[axis + 3], min[axis] - n + 1, CHUNK_SIZE));
      point(max.map(n => n - 1));
      section = BlockSection.box(1, min, max);
    } else {
      if (typeof mask !== 'string' || mask.length !== Math.ceil(SECTION_CELLS / 24) * 4) invalid();
      let raw: string;
      try { raw = atob(mask); } catch { invalid(); }
      if (raw.length !== SECTION_CELLS / 8) invalid();
      const edge = origin.some(n => n + CHUNK_SIZE - 1 > MAX_COORDINATE);
      section = new BlockSection();
      for (let byte = 0; byte < raw.length; byte++) {
        const bits = raw.charCodeAt(byte);
        if (!bits) continue;
        for (let bit = 0; bit < 8; bit++) if (bits & (1 << bit)) {
          const index = byte * 8 + bit;
          if (edge) point(coordinates(index, origin));
          section.set(index, 1);
        }
      }
      if (!section.size) invalid();
    }
    sections.set(key, section);
  }
  return new BlockSelection(undefined, sections);
}

function validateHistoryEntry(
  row: Record<string, unknown>,
  scene: BuildScene,
  designAt: (index: unknown) => SceneDesign,
  metadata: (value: { name?: unknown; dataVersion?: unknown; seed?: unknown }) => { name: string; dataVersion: number; seed: string },
  compact = false,
): HistoryEntry {
  if (!Array.isArray(row.updates)) invalid();
  const updates = new Map<string, Block | null>();
  for (const [key, value] of row.updates as [string, Block | null][]) {
    keyPoint(key);
    const block = value === null ? null : blockOf(value);
    if (updates.has(key) || (block && cellKey(block.pos) !== key)) invalid();
    updates.set(key, block);
  }
  const entry: HistoryEntry = {
    updates,
    beforeRevision: integer(row.beforeRevision, 1, scene.lastRevision),
    afterRevision: integer(row.afterRevision, 1, scene.lastRevision),
    beforeCount: integer(row.beforeCount),
    afterCount: integer(row.afterCount),
    beforeSelection: selectionOf(row.beforeSelection, compact),
    afterSelection: selectionOf(row.afterSelection, compact),
  };
  if (row.metadata !== undefined) {
    const meta = row.metadata as { before?: { name?: unknown; dataVersion?: unknown; seed?: unknown }; after?: { name?: unknown; dataVersion?: unknown; seed?: unknown } };
    entry.metadata = { before: metadata(meta?.before ?? {}), after: metadata(meta?.after ?? {}) };
  }
  if (row.design !== undefined) {
    const d = row.design as unknown[];
    entry.design = { before: designAt(d?.[0]), after: designAt(d?.[1]) };
  }
  return entry;
}

function validateSnapshot(
  row: Record<string, unknown>,
  snapshots: VersionSnapshot[],
  scene: BuildScene,
  designAt: (index: unknown) => SceneDesign,
  metadata: (value: { name?: unknown; dataVersion?: unknown; seed?: unknown }) => { name: string; dataVersion: number; seed: string },
): VersionSnapshot {
  const id = snapshots.length + 1;
  if (row.id !== id || !Array.isArray(row.parents) || row.parents.length > 2 || (id === 1) !== (row.parents.length === 0)) invalid();
  const parents = row.parents.map((value: unknown) => integer(value, 1, id - 1)) as number[];
  if (new Set(parents).size !== parents.length) invalid();
  let merge: MergeRecord | undefined;
  if (row.merge !== undefined) {
    const m = row.merge as { source?: unknown; base?: unknown; decisions?: unknown };
    if (!m || !parents.length || !Array.isArray(m.decisions)) invalid();
    const source = integer(m.source, 1, id - 1);
    const base = integer(m.base, 1, Math.min(source, parents[0]));
    if (source === parents[0] || (parents.length === 2 && parents[1] !== source)) invalid();
    const seen = new Set<string>();
    const decisions = m.decisions.map((entry: unknown) => {
      if (!Array.isArray(entry) || entry.length !== 2) invalid();
      const [key, choice] = entry;
      if (typeof key !== 'string' || seen.has(key) || !['target', 'source', 'clean'].includes(choice)) invalid();
      if (key.startsWith('blocks:')) keyPoint(key.slice(7), CHUNK_SIZE);
      else if (!['name', 'dataVersion', 'seed', 'model', 'sitePlan', 'procedures', 'assets'].includes(key) || choice === 'clean') invalid();
      if (choice === 'clean' && parents.length === 2) invalid();
      seen.add(key);
      return [key, choice] as [string, 'target' | 'source' | 'clean'];
    });
    merge = { source, base, decisions };
  } else if (parents.length === 2) invalid();
  const blocks = parents.length ? snapshots[parents[0] - 1].blocks.copy() : scene.blocks.emptyCopy();
  return {
    id, parents, date: integer(row.date), message: versionLabel(row.message, 120),
    ...metadata(row as { name?: unknown; dataVersion?: unknown; seed?: unknown }), blocks, design: designAt(row.design), merge,
  };
}

function finalizeScene(scene: BuildScene, designAt: (index: unknown) => SceneDesign) {
  scene.design = designAt(0);
  if (scene.selection.retain(scene.blocks).size !== scene.selection.size) invalid();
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

// --- Binary decoder ---

class ByteStreamReader {
  #iter: AsyncIterator<Uint8Array>;
  #buf: Uint8Array = new Uint8Array(0);
  #pos = 0;
  #eof = false;

  constructor(firstChunk: Uint8Array, iter: AsyncIterator<Uint8Array>) {
    this.#buf = firstChunk;
    this.#iter = iter;
  }

  get available() { return this.#buf.byteLength - this.#pos; }

  async ensure(n: number): Promise<boolean> {
    if (this.#buf.byteLength - this.#pos >= n) return true;
    if (this.#eof) return false;
    const chunks: Uint8Array[] = [];
    let total = this.#buf.byteLength - this.#pos;
    if (total > 0) chunks.push(this.#buf.subarray(this.#pos));
    while (total < n) {
      const next = await this.#iter.next();
      if (next.done) {
        this.#eof = true;
        break;
      }
      if (next.value.byteLength) {
        chunks.push(next.value);
        total += next.value.byteLength;
      }
    }
    if (chunks.length === 0) {
      this.#buf = new Uint8Array(0);
      this.#pos = 0;
    } else if (chunks.length === 1) {
      this.#buf = chunks[0];
      this.#pos = 0;
    } else {
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
      this.#buf = merged;
      this.#pos = 0;
    }
    return this.#buf.byteLength >= n;
  }

  takeView(n: number): Uint8Array {
    const start = this.#pos;
    this.#pos = start + n;
    return this.#buf.subarray(start, start + n);
  }
}

// Decoded sections are installed as copy-on-write snapshots. Share their dense
// cell arrays, but keep the section objects and block entities independent so
// version ancestry, edit invalidation and serialization retain their semantics.
class SectionCellPool {
  private slots: (Uint8Array | Uint16Array | Uint32Array | undefined)[] = new Array(1024);

  intern(section: BlockSection) {
    const cells = section.cells;
    if (!cells || cells instanceof Map) return;
    const words = new Uint32Array(cells.buffer, cells.byteOffset, cells.byteLength / 4);
    let hash = section.size;
    for (let i = 0; i < words.length; i++) hash = Math.imul(hash ^ words[i], 16777619);
    const slot = (hash ^ (hash >>> 16)) & (this.slots.length - 1);
    const candidate = this.slots[slot];
    if (candidate && candidate.byteLength === cells.byteLength) {
      const prior = new Uint32Array(candidate.buffer, candidate.byteOffset, words.length);
      let i = 0;
      while (i < words.length && prior[i] === words[i]) i++;
      if (i === words.length) {
        section.usePooledCells(candidate);
        return;
      }
    }
    section.usePooledCells(cells);
    this.slots[slot] = cells;
  }
}

function decodeBinarySection(
  buf: Uint8Array,
  store: BlockStore,
  paletteLen: number,
  allowNull: boolean,
  pool: SectionCellPool,
): { key: string; section: BlockSection | undefined } {
  if (buf.byteLength < 13) invalid();
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const cx = view.getInt32(0, true);
  const cy = view.getInt32(4, true);
  const cz = view.getInt32(8, true);
  if (cx < MIN_CHUNK_COORD || cx > MAX_CHUNK_COORD || cy < MIN_CHUNK_COORD || cy > MAX_CHUNK_COORD || cz < MIN_CHUNK_COORD || cz > MAX_CHUNK_COORD) {
    invalid();
  }
  const key = `${cx},${cy},${cz}`;
  const kindAndFlags = buf[12];
  const kind = kindAndFlags & 0x7f;
  const hasEntities = (kindAndFlags & SEC_HAS_ENTITIES) !== 0;

  if (kind === SEC_NULL) {
    if (!allowNull || hasEntities || buf.byteLength !== 13) invalid();
    return { key, section: undefined };
  }

  const ox = cx * CHUNK_SIZE;
  const oy = cy * CHUNK_SIZE;
  const oz = cz * CHUNK_SIZE;
  const edge =
    ox < -MAX_COORDINATE || oy < -MAX_COORDINATE || oz < -MAX_COORDINATE ||
    ox + CHUNK_SIZE - 1 > MAX_COORDINATE || oy + CHUNK_SIZE - 1 > MAX_COORDINATE || oz + CHUNK_SIZE - 1 > MAX_COORDINATE;

  let offset = 13;
  let section: BlockSection;

  if (kind === SEC_UNIFORM) {
    if (buf.byteLength < offset + 4) invalid();
    const id = view.getUint32(offset, true);
    offset += 4;
    if (!id || id > paletteLen) invalid();
    if (edge) invalid();
    section = new BlockSection(id);
  } else if (kind === SEC_CUBOID) {
    if (buf.byteLength < offset + 10) invalid();
    const id = view.getUint32(offset, true);
    const sx = buf[offset + 4], sy = buf[offset + 5], sz = buf[offset + 6];
    const ex = buf[offset + 7], ey = buf[offset + 8], ez = buf[offset + 9];
    offset += 10;
    if (!id || id > paletteLen || sx >= ex || sy >= ey || sz >= ez || ex > CHUNK_SIZE || ey > CHUNK_SIZE || ez > CHUNK_SIZE) invalid();
    const min = [ox + sx, oy + sy, oz + sz];
    const max = [ox + ex, oy + ey, oz + ez];
    if (edge) {
      point(min);
      point([max[0] - 1, max[1] - 1, max[2] - 1]);
    }
    section = BlockSection.box(id, min, max);
  } else if (kind === SEC_SPARSE) {
    if (buf.byteLength < offset + 2) invalid();
    const count = view.getUint16(offset, true);
    offset += 2;
    if (!count || count > SECTION_CELLS || buf.byteLength < offset + count * 6) invalid();
    section = new BlockSection();
    for (let i = 0; i < count; i++) {
      const idx = view.getUint16(offset, true);
      const id = view.getUint32(offset + 2, true);
      offset += 6;
      if (idx >= SECTION_CELLS || !id || id > paletteLen || section.id(idx)) invalid();
      if (edge) point([ox + (idx & 15), oy + (idx >> 8), oz + ((idx >> 4) & 15)]);
      section.set(idx, id);
    }
  } else if (kind === SEC_DENSE_U8) {
    if (buf.byteLength < offset + SECTION_CELLS) invalid();
    const cells = new Uint8Array(SECTION_CELLS);
    cells.set(buf.subarray(offset, offset + SECTION_CELLS));
    offset += SECTION_CELLS;
    let size = 0;
    if (!edge && paletteLen >= 255) {
      for (let i = 0; i < SECTION_CELLS; i++) if (cells[i]) size++;
    } else if (!edge) {
      for (let i = 0; i < SECTION_CELLS; i++) {
        const id = cells[i];
        if (id) {
          if (id > paletteLen) invalid();
          size++;
        }
      }
    } else {
      for (let i = 0; i < SECTION_CELLS; i++) {
        const id = cells[i];
        if (id) {
          if (id > paletteLen) invalid();
          point([ox + (i & 15), oy + (i >> 8), oz + ((i >> 4) & 15)]);
          size++;
        }
      }
    }
    if (!size) invalid();
    section = new BlockSection();
    section.cells = cells;
    section.size = size;
  } else if (kind === SEC_DENSE_U16) {
    if (buf.byteLength < offset + SECTION_CELLS * 2) invalid();
    const cells = new Uint16Array(SECTION_CELLS);
    if (LITTLE_ENDIAN) {
      new Uint8Array(cells.buffer).set(buf.subarray(offset, offset + SECTION_CELLS * 2));
    } else {
      for (let i = 0; i < SECTION_CELLS; i++) cells[i] = view.getUint16(offset + i * 2, true);
    }
    offset += SECTION_CELLS * 2;
    let size = 0;
    if (!edge && paletteLen >= 65535) {
      for (let i = 0; i < SECTION_CELLS; i++) if (cells[i]) size++;
    } else if (!edge) {
      for (let i = 0; i < SECTION_CELLS; i++) {
        const id = cells[i];
        if (id) {
          if (id > paletteLen) invalid();
          size++;
        }
      }
    } else {
      for (let i = 0; i < SECTION_CELLS; i++) {
        const id = cells[i];
        if (id) {
          if (id > paletteLen) invalid();
          point([ox + (i & 15), oy + (i >> 8), oz + ((i >> 4) & 15)]);
          size++;
        }
      }
    }
    if (!size) invalid();
    section = new BlockSection();
    section.cells = cells;
    section.size = size;
  } else if (kind === SEC_DENSE_U32) {
    if (buf.byteLength < offset + SECTION_CELLS * 4) invalid();
    const cells = new Uint32Array(SECTION_CELLS);
    if (LITTLE_ENDIAN) {
      new Uint8Array(cells.buffer).set(buf.subarray(offset, offset + SECTION_CELLS * 4));
    } else {
      for (let i = 0; i < SECTION_CELLS; i++) cells[i] = view.getUint32(offset + i * 4, true);
    }
    offset += SECTION_CELLS * 4;
    let size = 0;
    for (let i = 0; i < SECTION_CELLS; i++) {
      const id = cells[i];
      if (id) {
        if (id > paletteLen) invalid();
        if (edge) point([ox + (i & 15), oy + (i >> 8), oz + ((i >> 4) & 15)]);
        size++;
      }
    }
    if (!size) invalid();
    section = new BlockSection();
    section.cells = cells;
    section.size = size;
  } else {
    invalid();
  }

  if (hasEntities) {
    if (buf.byteLength < offset + 4) invalid();
    const entLen = view.getUint32(offset, true);
    offset += 4;
    if (buf.byteLength !== offset + entLen) invalid();
    let entries: unknown;
    try { entries = JSON.parse(textDecoder.decode(buf.subarray(offset, offset + entLen))); } catch { invalid(); }
    if (!Array.isArray(entries) || entries.length > section.size) invalid();
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2) invalid();
      const index = integer(entry[0], 0, SECTION_CELLS - 1);
      const id = section.id(index);
      if (!id || section.entities?.has(index)) invalid();
      const entity = blockEntityOf(store.stateById(id), entry[1]);
      if (!entity) invalid();
      section.set(index, id, entity);
    }
  } else if (buf.byteLength !== offset) {
    invalid();
  }

  pool.intern(section);
  return { key, section };
}

async function decodeBinaryNativeProject(
  firstChunk: Uint8Array,
  iter: AsyncIterator<Uint8Array>,
  clipboard?: Clipboard,
  blockLimit?: number,
) {
  const reader = new ByteStreamReader(firstChunk, iter);
  if (!(await reader.ensure(BINARY_HEADER_SIZE))) invalid();
  const hdr = reader.takeView(BINARY_HEADER_SIZE);
  if (hdr[0] !== BINARY_MAGIC[0] || hdr[1] !== BINARY_MAGIC[1] || hdr[2] !== BINARY_MAGIC[2] || hdr[3] !== BINARY_MAGIC[3] || hdr[4] !== 0) {
    invalid();
  }
  const compactSelection = hdr[5] === COMPACT_SELECTION_VERSION;
  if (hdr[5] !== BINARY_VERSION && !compactSelection) throw new Error('工程文件版本不受支持。');
  if (hdr[7] !== 0 || (hdr[6] & ~FLAG_VERSIONED) !== 0) invalid();
  const versioned = (hdr[6] & FLAG_VERSIONED) !== 0;

  let scene: BuildScene | undefined;
  let paletteLen = 0;
  let ended = false;
  let sectionsFlushed = false;
  const loadedSections = new Map<string, BlockSection>();
  const pool = new SectionCellPool();
  const designs: SceneDesign[] = [];
  const models: BimModel[] = [];
  const decodedBinaryModels = modelPrefix();
  let partScratch = new Uint8Array(0);
  const parts: Part[] = [];
  const proceduresList: NonNullable<SceneDesign['procedures']>[number][] = [];
  const assetsList: ArchitecturalAsset[] = [];
  const snapshots: VersionSnapshot[] = [];
  let snapshotSections = new Set<string>();
  const designAt = (index: unknown) => designs[integer(index, 0, designs.length - 1)];
  const metadata = (value: { name?: unknown; dataVersion?: unknown; seed?: unknown }) => projectMetadata(value?.name, value?.dataVersion, value?.seed);

  const flushLoadedSections = () => {
    if (!sectionsFlushed && scene) {
      if (loadedSections.size) scene.blocks.replaceSections(loadedSections);
      sectionsFlushed = true;
    }
  };

  let recordCount = 0;
  let lastYield = performance.now();

  while (await reader.ensure(1)) {
    if (ended) invalid();
    if (!(await reader.ensure(5))) invalid();
    const recHdr = reader.takeView(5);
    const recType = recHdr[0];
    const recLen = new DataView(recHdr.buffer, recHdr.byteOffset, 5).getUint32(1, true);
    if (!(await reader.ensure(recLen))) invalid();
    const payload = reader.takeView(recLen);

    if (!scene) {
      if (recType !== REC_HEADER) invalid();
      let row: Record<string, unknown>;
      try { row = JSON.parse(textDecoder.decode(payload)); } catch { invalid(); }
      scene = new BuildScene({ version: 1, ...metadata(row as { name?: unknown; dataVersion?: unknown; seed?: unknown }), blocks: [] }, clipboard, blockLimit);
      scene.lastRevision = integer(row.lastRevision, 1);
      scene.revision = integer(row.revision, 1, scene.lastRevision);
      scene.selection = selectionOf(row.selection, compactSelection);
      if (!Array.isArray(row.palette)) invalid();
      for (const value of row.palette) {
        const state = stateOf(value);
        if (isAir(state.name)) invalid();
        scene.blocks.paletteId(state);
      }
      paletteLen = scene.blocks.paletteStates().length;
      if (paletteLen !== row.palette.length) invalid();
    } else if (recType === REC_SECTION) {
      if (sectionsFlushed) invalid();
      const { key, section } = decodeBinarySection(payload, scene.blocks, paletteLen, false, pool);
      if (!section || loadedSections.has(key)) invalid();
      loadedSections.set(key, section);
    } else if (recType === REC_PART) {
      flushLoadedSections();
      const capacity = Math.max(128 * 1024, Math.min(32 * 1024 * 1024, payload.length * 8));
      if (partScratch.length < capacity) partScratch = new Uint8Array(2 ** Math.ceil(Math.log2(capacity)));
      parts.push(decodeBinaryPart(inflatePart(payload, partScratch)));
    } else if (recType === REC_MODEL_BIN) {
      flushLoadedSections();
      models.push(decodeBinaryModel(payload, parts, decodedBinaryModels));
    } else if (recType === REC_PROCEDURE) {
      flushLoadedSections();
      let run: unknown;
      try { run = JSON.parse(textDecoder.decode(inflateSync(payload))); } catch { invalid(); }
      if (!run || typeof run !== 'object' || !Object.hasOwn(run, 'procedure') || ('only' in run && (!Array.isArray((run as { only: unknown }).only) || (run as { only: unknown[] }).only.some(id => typeof id !== 'string')))) invalid();
      proceduresList.push(run as NonNullable<SceneDesign['procedures']>[number]);
    } else if (recType === REC_ASSET) {
      flushLoadedSections();
      let raw: unknown;
      try { raw = JSON.parse(textDecoder.decode(inflateSync(payload))); } catch { invalid(); }
      try { assetsList.push(parseAsset(raw)); } catch { invalid(); }
    } else if (recType === REC_DESIGN_BIN) {
      flushLoadedSections();
      let row: Record<string, unknown>;
      try { row = JSON.parse(textDecoder.decode(inflateSync(payload))); } catch { invalid(); }
      let procedures: SceneDesign['procedures'];
      if (row.procedures !== undefined) {
        if (!Array.isArray(row.procedures)) invalid();
        procedures = row.procedures.map(idx => proceduresList[integer(idx, 0, proceduresList.length - 1)]);
      }
      let assets: SceneDesign['assets'];
      if (row.assets !== undefined) {
        if (!Array.isArray(row.assets)) invalid();
        assets = {};
        for (const idx of row.assets) {
          const asset = assetsList[integer(idx, 0, assetsList.length - 1)];
          assets[asset.id] = asset;
        }
      }
      designs.push({
        model: row.model === undefined ? undefined : models[integer(row.model, 0, models.length - 1)],
        sitePlan: row.sitePlan === undefined ? undefined : parseSitePlan(row.sitePlan),
        procedures,
        ...(assets ? { assets } : {}),
      });
    } else if (recType === REC_MODEL) {
      flushLoadedSections();
      let value: unknown;
      try { value = JSON.parse(textDecoder.decode(payload)); } catch { invalid(); }
      models.push(restoreModel(new BimModel(), value));
    } else if (recType === REC_DESIGN) {
      flushLoadedSections();
      let row: Record<string, unknown>;
      try { row = JSON.parse(textDecoder.decode(payload)); } catch { invalid(); }
      if (row.procedures !== undefined && (!Array.isArray(row.procedures) || row.procedures.some((run: unknown) => !run || typeof run !== 'object' || !Object.hasOwn(run, 'procedure') || ('only' in run && (!Array.isArray(run.only) || run.only.some(id => typeof id !== 'string')))))) invalid();
      designs.push({
        model: row.model === undefined ? undefined : models[integer(row.model, 0, models.length - 1)],
        sitePlan: row.sitePlan === undefined ? undefined : parseSitePlan(row.sitePlan),
        procedures: row.procedures as SceneDesign['procedures'],
      });
    } else if (recType === REC_HISTORY || recType === REC_FUTURE) {
      flushLoadedSections();
      if (payload.byteLength < 4) invalid();
      const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const metaLen = view.getUint32(0, true);
      if (payload.byteLength < 4 + metaLen) invalid();
      let row: Record<string, unknown>;
      try { row = JSON.parse(textDecoder.decode(payload.subarray(4, 4 + metaLen))); } catch { invalid(); }
      const entry = validateHistoryEntry(row, scene, designAt, metadata, compactSelection);
      let off = 4 + metaLen;
      if (row.hasSections) {
        if (entry.updates.size || entry.metadata || payload.byteLength < off + 4) invalid();
        const sectionCount = view.getUint32(off, true);
        off += 4;
        const sections = new Map<string, BlockSection | undefined>();
        for (let i = 0; i < sectionCount; i++) {
          if (payload.byteLength < off + 4) invalid();
          const secLen = view.getUint32(off, true);
          off += 4;
          if (payload.byteLength < off + secLen) invalid();
          const { key, section } = decodeBinarySection(payload.subarray(off, off + secLen), scene.blocks, paletteLen, true, pool);
          off += secLen;
          if (sections.has(key)) invalid();
          sections.set(key, section);
        }
        entry.sections = sections;
        entry.weight = integer(row.weight, 1);
      }
      if (off !== payload.byteLength) invalid();
      (recType === REC_HISTORY ? scene.history : scene.future).push(entry);
    } else if (versioned && !scene.versions && recType === REC_SNAPSHOT) {
      flushLoadedSections();
      let row: Record<string, unknown>;
      try { row = JSON.parse(textDecoder.decode(payload)); } catch { invalid(); }
      snapshots.push(validateSnapshot(row, snapshots, scene, designAt, metadata));
      snapshotSections = new Set();
    } else if (versioned && !scene.versions && recType === REC_SNAPSHOT_SECTION) {
      const snapshot = snapshots.at(-1);
      if (!snapshot) invalid();
      const { key, section } = decodeBinarySection(payload, snapshot.blocks, paletteLen, true, pool);
      if (snapshotSections.has(key)) invalid();
      snapshotSections.add(key);
      if (!section && !snapshot.blocks.hasSection(key)) invalid();
      snapshot.blocks.replaceSections(new Map([[key, section]]));
    } else if (versioned && !scene.versions && recType === REC_BRANCHES) {
      flushLoadedSections();
      let row: Record<string, unknown>;
      try { row = JSON.parse(textDecoder.decode(payload)); } catch { invalid(); }
      if (!snapshots.length || !Array.isArray(row.branches)) invalid();
      const branches = new Map<string, number>();
      for (const entry of row.branches) {
        if (!Array.isArray(entry) || entry.length !== 2) invalid();
        const name = versionLabel(entry[0], 60);
        if (branches.has(name)) invalid();
        branches.set(name, integer(entry[1], 1, snapshots.length));
      }
      if (typeof row.current !== 'string' || !branches.has(row.current)) invalid();
      scene.versions = new ProjectVersions(snapshots, branches, row.current, integer(row.headRevision, 1, scene.lastRevision));
    } else if (recType === REC_END) {
      flushLoadedSections();
      if (payload.byteLength !== 8) invalid();
      const blocks = new DataView(payload.buffer, payload.byteOffset, 8).getFloat64(0, true);
      if (blocks !== scene.blocks.size || versioned !== Boolean(scene.versions)) invalid();
      ended = true;
    } else {
      invalid();
    }

    if ((++recordCount & 255) === 0 && performance.now() - lastYield > 32) {
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }

  if (!scene || !ended) invalid();
  flushLoadedSections();
  partScratch = new Uint8Array(0);
  await restoreLedgers(decodedBinaryModels);
  return finalizeScene(scene, designAt);
}

// --- Legacy NDJSON v1-v4 decoder (backward compatibility) ---

function readPackedSection(store: BlockStore, key: string, data: Record<string, unknown>, pool: SectionCellPool) {
  if (!Array.isArray(data.palette) || !data.palette.length || data.palette.length > SECTION_CELLS) invalid();
  const states = data.palette.map(value => {
    const state = stateOf(value);
    if (isAir(state.name)) invalid();
    return state;
  });
  const ids = Uint32Array.from([0, ...states.map(state => store.paletteId(state))]);
  const [x, y, z] = chunkOrigin(key);
  const edge = x < -MAX_COORDINATE || y < -MAX_COORDINATE || z < -MAX_COORDINATE ||
    x + CHUNK_SIZE - 1 > MAX_COORDINATE || y + CHUNK_SIZE - 1 > MAX_COORDINATE || z + CHUNK_SIZE - 1 > MAX_COORDINATE;
  const section = new BlockSection();
  const add = (index: number, id: number) => {
    if (!ids[id]) invalid();
    if (edge) point([x + (index & 15), y + (index >> 8), z + ((index >> 4) & 15)]);
    section.set(index, ids[id]);
  };
  if (Array.isArray(data.sparse) && data.cells === undefined) {
    if (data.sparse.length > SECTION_CELLS) invalid();
    for (const value of data.sparse) {
      const packed = integer(value, SECTION_CELLS, ids.length * SECTION_CELLS - 1);
      const index = packed % SECTION_CELLS;
      if (section.id(index)) invalid();
      add(index, Math.floor(packed / SECTION_CELLS));
    }
  } else if (typeof data.cells === 'string' && data.sparse === undefined) {
    const wide = states.length > 255;
    const length = SECTION_CELLS * (wide ? 2 : 1);
    if (data.cells.length !== Math.ceil(length / 3) * 4) invalid();
    let bytes = base64Bytes.fromBase64?.(data.cells);
    if (!bytes) {
      const raw = atob(data.cells);
      bytes = new Uint8Array(raw.length);
      for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
    }
    if (bytes.length !== length) invalid();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let maxId = 0;
    for (let i = 1; i < ids.length; i++) if (ids[i] > maxId) maxId = ids[i];
    const cells = maxId > 65535 ? new Uint32Array(SECTION_CELLS) : maxId > 255 ? new Uint16Array(SECTION_CELLS) : new Uint8Array(SECTION_CELLS);
    let size = 0;
    for (let index = 0; index < SECTION_CELLS; index++) {
      const id = wide ? view.getUint16(index * 2, true) : bytes[index];
      if (!id) continue;
      if (!ids[id]) invalid();
      if (edge) point([x + (index & 15), y + (index >> 8), z + ((index >> 4) & 15)]);
      cells[index] = ids[id];
      size++;
    }
    section.cells = cells;
    section.size = size;
  } else invalid();
  if (!section.size) invalid();
  if (data.entities !== undefined) {
    if (!Array.isArray(data.entities) || data.entities.length > section.size) invalid();
    for (const entry of data.entities) {
      if (!Array.isArray(entry) || entry.length !== 2) invalid();
      const index = integer(entry[0], 0, SECTION_CELLS - 1);
      const id = section.id(index);
      if (!id || section.entities?.has(index)) invalid();
      const entity = blockEntityOf(store.stateById(id), entry[1]);
      if (!entity) invalid();
      section.set(index, id, entity);
    }
  }
  const packed = section.tryCompactUniform();
  pool.intern(packed);
  store.replaceSections(new Map([[key, packed]]));
}

function readSection(store: BlockStore, key: string, data: unknown, pool: SectionCellPool) {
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
  } else if (data && typeof data === 'object' && 'palette' in data) {
    readPackedSection(store, key, data as Record<string, unknown>, pool);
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

async function* lines(firstChunk: Uint8Array, iter: AsyncIterator<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  const process = function* (bytes: Uint8Array) {
    const text = decoder.decode(bytes, { stream: true });
    let start = 0;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      yield pending + text.slice(start, end);
      pending = '';
      start = end + 1;
    }
    pending += text.slice(start);
  };
  yield* process(firstChunk);
  for (;;) {
    const next = await iter.next();
    if (next.done) break;
    yield* process(next.value);
  }
  pending += decoder.decode();
  if (pending) invalid();
}

async function decodeLegacyNdjsonProject(
  firstChunk: Uint8Array,
  iter: AsyncIterator<Uint8Array>,
  clipboard?: Clipboard,
  blockLimit?: number,
) {
  let scene: BuildScene | undefined;
  let ended = false;
  let lastYield = performance.now();
  const pool = new SectionCellPool();
  const designs: SceneDesign[] = [];
  const models: BimModel[] = [];
  const snapshots: VersionSnapshot[] = [];
  let snapshotSections = new Set<string>();
  let versioned = false;
  const designAt = (index: unknown) => designs[integer(index, 0, designs.length - 1)];
  const metadata = (value: { name?: unknown; dataVersion?: unknown; seed?: unknown }) => projectMetadata(value?.name, value?.dataVersion, value?.seed);
  for await (const line of lines(firstChunk, iter)) {
    if (ended) invalid();
    let row;
    try { row = JSON.parse(line); } catch { invalid(); }
    if (!scene) {
      if (row?.type !== MAGIC || ![1, 2, 3, 4].includes(row.version)) throw new Error('工程文件版本不受支持。');
      versioned = row.version === 2 || row.version === 4;
      scene = new BuildScene({ version: 1, ...metadata(row), blocks: [] }, clipboard, blockLimit);
      scene.lastRevision = integer(row.lastRevision, 1);
      scene.revision = integer(row.revision, 1, scene.lastRevision);
      scene.selection = selectionOf(row.selection);
    } else if (row?.type === 'section') {
      readSection(scene.blocks, row.key, row.data, pool);
    } else if (row?.type === 'model') {
      models.push(restoreModel(new BimModel(), row.value));
    } else if (row?.type === 'design') {
      if (row.procedures !== undefined && (!Array.isArray(row.procedures) || row.procedures.some((run: unknown) => !run || typeof run !== 'object' || !Object.hasOwn(run, 'procedure') || ('only' in run && (!Array.isArray(run.only) || run.only.some(id => typeof id !== 'string')))))) invalid();
      designs.push({ model: row.model === undefined ? undefined : models[integer(row.model, 0, models.length - 1)],
        sitePlan: row.sitePlan === undefined ? undefined : parseSitePlan(row.sitePlan), procedures: row.procedures });
    } else if (row?.type === 'history' || row?.type === 'future') {
      const entry = validateHistoryEntry(row, scene, designAt, metadata);
      if (row.sections !== undefined) {
        if (entry.updates.size || entry.metadata || !Array.isArray(row.sections)) invalid();
        const sections = new Map<string, ReturnType<BlockStore['section']>>();
        const store = scene.blocks.emptyCopy();
        for (const [key, data] of row.sections) {
          keyPoint(key, CHUNK_SIZE);
          if (sections.has(key)) invalid();
          if (data !== null) readSection(store, key, data, pool);
          sections.set(key, store.section(key));
        }
        entry.sections = sections;
        entry.weight = integer(row.weight, 1);
      }
      (row.type === 'history' ? scene.history : scene.future).push(entry);
    } else if (versioned && !scene.versions && row?.type === 'snapshot') {
      snapshots.push(validateSnapshot(row, snapshots, scene, designAt, metadata));
      snapshotSections = new Set();
    } else if (versioned && !scene.versions && row?.type === 'snapshot-section') {
      const snapshot = snapshots.at(-1);
      if (!snapshot) invalid();
      keyPoint(row.key, CHUNK_SIZE);
      if (snapshotSections.has(row.key)) invalid();
      snapshotSections.add(row.key);
      const store = snapshot.blocks.emptyCopy();
      if (row.data !== null) readSection(store, row.key, row.data, pool);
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
  return finalizeScene(scene, designAt);
}

async function* toAsyncIterable(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  for await (const chunk of source) {
    if (chunk.byteLength) yield chunk;
  }
}

export async function decodeNativeProject(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, clipboard?: Clipboard, blockLimit?: number) {
  const iter = toAsyncIterable(source);
  const first = await iter.next();
  if (first.done) invalid();
  const firstChunk = first.value;
  if (firstChunk[0] === BINARY_MAGIC[0]) {
    return decodeBinaryNativeProject(firstChunk, iter, clipboard, blockLimit);
  }
  if (firstChunk[0] === 0x7b) {
    return decodeLegacyNdjsonProject(firstChunk, iter, clipboard, blockLimit);
  }
  invalid();
}
