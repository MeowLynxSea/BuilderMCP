import { BlockSection } from '../core/block-store.ts';

// BIM coordinates cover the full signed i32 range. Only the local cell and a
// section ordinal are packed together, never the three world coordinates.
const PAGE_SIZE = 4096;
const EMPTY_ADDRESSES = new Uint32Array(0);
// Compression is synchronous and never calls user code. Only the finished runs escape.
const runScratch = new Float64Array(PAGE_SIZE * 3);
export function cellPosition(key: string): [number, number, number] {
  const first = key.indexOf(','), second = key.indexOf(',', first + 1);
  return [Number(key.slice(0, first)), Number(key.slice(first + 1, second)), Number(key.slice(second + 1))];
}

function canonicalPosition(key: string, [x, y, z]: [number, number, number]) {
  return x === (x | 0) && y === (y | 0) && z === (z | 0) && key === `${x},${y},${z}`;
}
export function isCellKey(key: unknown): key is string {
  return typeof key === 'string' && canonicalPosition(key, cellPosition(key));
}

interface Page<V> {
  addresses: Uint32Array | Float64Array;
  // A page with one repeated value does not need a pointer per voxel.
  value?: V;
  values?: V[];
  exceptions?: Map<number, V>;
  sharedAddresses?: boolean;
  runs?: Int32Array | Float64Array;
  shared: boolean;
}
// Scattered assets may touch just one cell per section. A single-cell index
// depends only on the local offset and is shared until another cell is added.
class SingleCellIndex {
  shared = true;
  local: number;
  constructor(local: number) { this.local = local; }
  id(i: number) { return Number(i === this.local); }
  clone() {
    const index = new BlockSection();
    index.set(this.local, 1);
    return index;
  }
}
const singles: SingleCellIndex[] = [];

// A filled section often follows three fixed strides in insertion order.
// Validate every row before replacing its dense reverse index with the formula.
class StridedIndex {
  shared = true;
  base: number; dx: number; dy: number; dz: number;
  constructor(base: number, dx: number, dy: number, dz: number) { this.base = base; this.dx = dx; this.dy = dy; this.dz = dz; }
  id(i: number) { return this.base + (i & 15) * this.dx + (i >> 8) * this.dy + ((i >> 4) & 15) * this.dz; }
  clone() {
    const index = new BlockSection();
    for (let i = 0; i < PAGE_SIZE; i++) index.set(i, this.id(i));
    return index;
  }
}
function compactIndex(index: BlockSection) {
  const base = index.id(0);
  const result = new StridedIndex(base, index.id(1) - base, index.id(256) - base, index.id(16) - base);
  for (let i = 0; i < PAGE_SIZE; i++) if (index.id(i) !== result.id(i)) return index;
  return result;
}
interface Bucket { index: BlockSection | StridedIndex | SingleCellIndex; ordinal: number; base: number }

function valueAt<V>(page: Page<V>, slot: number): V {
  if (page.values) return page.values[slot];
  return page.exceptions?.has(slot) ? page.exceptions.get(slot)! : page.value!;
}

function writeValue<V>(page: Page<V>, slot: number, value: V, length: number) {
  if (page.values) { page.values[slot] = value; return; }
  if (value === page.value) { page.exceptions?.delete(slot); return; }
  const exceptions = page.exceptions ??= new Map();
  exceptions.set(slot, value);
  if (exceptions.size < 128) return;
  page.values = new Array(length).fill(page.value);
  for (const [index, entry] of exceptions) page.values[index] = entry;
  page.exceptions = undefined;
}

function writableAddresses<V>(page: Page<V>) {
  if (page.sharedAddresses) {
    page.addresses = page.addresses.slice();
    page.sharedAddresses = false;
  }
}

function compressAddresses<V>(page: Page<V>) {
  const data = page.addresses;
  let length = 0;
  let narrow = true;
  for (let start = 0; start < data.length;) {
    const stride = start + 1 < data.length ? data[start + 1] - data[start] : 0;
    let end = start + 1;
    while (end < data.length && data[end] === data[start] + (end - start) * stride) end++;
    runScratch[length++] = end;
    runScratch[length++] = data[start];
    runScratch[length++] = stride;
    if (data[start] > 0x7fffffff || data[end - 1] > 0x7fffffff) narrow = false;
    if (length * (narrow ? 4 : 8) >= data.byteLength) return;
    start = end;
  }
  page.runs = narrow ? new Int32Array(runScratch.subarray(0, length)) : runScratch.slice(0, length);
  page.addresses = EMPTY_ADDRESSES;
}
function expandAddresses<V>(page: Page<V>) {
  if (!page.runs) return;
  const data = page.runs instanceof Int32Array ? new Uint32Array(PAGE_SIZE) : new Float64Array(PAGE_SIZE);
  let i = 0;
  for (let r = 0; r < page.runs.length; r += 3) {
    const start = i;
    for (; i < page.runs[r]; i++) data[i] = page.runs[r + 1] + (i - start) * page.runs[r + 2];
  }
  page.addresses = data;
  page.runs = undefined;
}

/** Insertion-ordered voxel map. Sections index compact rows, so iteration and
 * lookup need no retained coordinate strings. Copies detach only touched pages. */
export class CellMap<V> {
  // Split the coordinate directory so a small edit to a historical model
  // only detaches the affected groups. The hash selects a group, not a key.
  #groups: { buckets: Map<string, Bucket>; shared: boolean }[] = [];
  #groupIndex = 0;
  #originsShared = false;
  #origins: number[][] = [];
  #pages: Page<V>[] = [];
  #spareAddresses?: Uint32Array | Float64Array;
  #length = 0;
  #size = 0;
  #cx = NaN;
  #cy = NaN;
  #cz = NaN;
  #bucket?: Bucket;
  get size() { return this.#size; }

  copy() {
    const copy = this.#copyLayout<V>();
    copy.#pages = this.#pages.slice();
    for (const page of this.#pages) page.shared = true;
    return copy;
  }

  // A native model initially has a null baseline at exactly its claimed cells.
  // Share the coordinate index and order; values and later edits are independent.
  withValue<W>(value: W) {
    const copy = this.#copyLayout<W>();
    copy.#pages = this.#pages.map(page => {
      page.shared = true;
      return { addresses: page.addresses, runs: page.runs, value, shared: true };
    });
    return copy;
  }

  #copyLayout<W>() {
    const copy = new CellMap<W>();
    copy.#groups = this.#groups.slice();
    for (const group of this.#groups) if (group) group.shared = true;
    copy.#origins = this.#origins;
    copy.#originsShared = this.#originsShared = true;
    copy.#length = this.#length;
    copy.#size = this.#size;
    return copy;
  }

  #locate(x: number, y: number, z: number, write: boolean) {
    const cx = x >> 4, cy = y >> 4, cz = z >> 4;
    if (cx !== this.#cx || cy !== this.#cy || cz !== this.#cz) {
      this.#cx = cx; this.#cy = cy; this.#cz = cz;
      this.#groupIndex = (cx * 31 ^ cy * 17 ^ cz) & 63;
      this.#bucket = this.#groups[this.#groupIndex]?.buckets.get(`${cx},${cy},${cz}`);
    }
    let bucket = this.#bucket;
    if (write) {
      let group = this.#groups[this.#groupIndex];
      if (!group) this.#groups[this.#groupIndex] = group = { buckets: new Map(), shared: false };
      else if (group.shared) {
        for (const existing of group.buckets.values()) existing.index.shared = true;
        this.#groups[this.#groupIndex] = group = { buckets: new Map(group.buckets), shared: false };
      }
      if (!bucket || bucket.index.shared) {
        if (bucket) bucket = { ...bucket, index: bucket.index.clone() };
        else {
          if (this.#originsShared) { this.#origins = this.#origins.slice(); this.#originsShared = false; }
          const ordinal = this.#origins.push([cx * 16, cy * 16, cz * 16]) - 1;
          const local = (x & 15) | ((z & 15) << 4) | ((y & 15) << 8);
          const index = singles[local] ??= new SingleCellIndex(local);
          bucket = { ordinal, base: this.#length, index };
        }
        group.buckets.set(`${cx},${cy},${cz}`, bucket);
        this.#bucket = bucket;
      }
    }
    return bucket;
  }

  #page(row: number, write: boolean) {
    const i = Math.floor(row / PAGE_SIZE);
    let page = this.#pages[i];
    if (!page) {
      this.#pages[i] = page = { addresses: this.#spareAddresses ?? new Uint32Array(16), shared: false };
      this.#spareAddresses = undefined;
    }
    else if (write && page.shared) this.#pages[i] = page = { ...page, values: page.values?.slice(), exceptions: page.exceptions && new Map(page.exceptions), sharedAddresses: true, shared: false };
    return page;
  }

  #row(x: number, y: number, z: number) {
    if (x !== (x | 0) || y !== (y | 0) || z !== (z | 0)) return 0;
    const bucket = this.#locate(x, y, z, false);
    const id = bucket?.index.id((x & 15) | ((z & 15) << 4) | ((y & 15) << 8));
    return id ? bucket!.base + id : 0;
  }
  has(key: string) {
    const pos = cellPosition(key);
    return canonicalPosition(key, pos) && this.hasAt(...pos);
  }
  hasAt(x: number, y: number, z: number) { return this.#row(x, y, z) !== 0; }
  get(key: string) {
    const pos = cellPosition(key);
    return canonicalPosition(key, pos) ? this.getAt(...pos) : undefined;
  }
  getAt(x: number, y: number, z: number) {
    const row = this.#row(x, y, z) - 1;
    if (row < 0) return undefined;
    const page = this.#page(row, false);
    return valueAt(page, row % PAGE_SIZE);
  }
  set(key: string, value: V) {
    const pos = cellPosition(key);
    if (!canonicalPosition(key, pos)) throw new RangeError(`Invalid voxel coordinate: ${key}`);
    this.setAt(...pos, value);
    return this;
  }
  setAt(x: number, y: number, z: number, value: V) {
    if (x !== (x | 0) || y !== (y | 0) || z !== (z | 0)) throw new RangeError(`Invalid voxel coordinate: ${x},${y},${z}`);
    const local = (x & 15) | ((z & 15) << 4) | ((y & 15) << 8);
    let bucket = this.#locate(x, y, z, false);
    const id = bucket?.index.id(local);
    let row = id ? bucket!.base + id - 1 : -1;
    if (row >= 0) {
      const slot = row % PAGE_SIZE;
      let page = this.#page(row, false);
      if (valueAt(page, slot) !== value) {
        page = this.#page(row, true);
        writeValue(page, slot, value, Math.min(PAGE_SIZE, this.#length - row + slot));
      }
      return;
    }
    bucket = this.#locate(x, y, z, true)!;
    row = this.#length++;
    const index = bucket.index;
    if (index instanceof BlockSection) {
      index.set(local, row + 1 - bucket.base);
      if (index.size === PAGE_SIZE) bucket.index = compactIndex(index);
    }
    const slot = row % PAGE_SIZE, page = this.#page(row, true);
    // Zero marks deleted rows. Extremely sparse scenes may exceed 2^32 addresses.
    const address = bucket.ordinal * PAGE_SIZE + local + 1;
    if (slot === page.addresses.length || (address > 0xffffffff && page.addresses instanceof Uint32Array)) {
      const ArrayType = address > 0xffffffff || page.addresses instanceof Float64Array ? Float64Array : Uint32Array;
      const addresses = new ArrayType(slot === page.addresses.length ? page.addresses.length * 2 : page.addresses.length);
      addresses.set(page.addresses);
      page.addresses = addresses;
      page.sharedAddresses = false;
    }
    writableAddresses(page);
    page.addresses[slot] = address;
    if (!slot) page.value = value;
    else writeValue(page, slot, value, slot + 1);
    if (slot === PAGE_SIZE - 1) {
      const data = page.addresses;
      compressAddresses(page);
      if (page.runs) this.#spareAddresses = data;
    }
    this.#size++;
  }
  delete(key: string) {
    const pos = cellPosition(key);
    if (!canonicalPosition(key, pos)) return false;
    const [x, y, z] = pos;
    const row = this.#row(x, y, z) - 1;
    if (row < 0) return false;
    const bucket = this.#locate(x, y, z, true)!;
    (bucket.index as BlockSection).set((x & 15) | ((z & 15) << 4) | ((y & 15) << 8), 0);
    const page = this.#page(row, true);
    writableAddresses(page);
    expandAddresses(page);
    page.addresses[row % PAGE_SIZE] = 0;
    if (page.values) delete page.values[row % PAGE_SIZE];
    page.exceptions?.delete(row % PAGE_SIZE);
    this.#size--;
    return true;
  }
  clear() {
    this.#groups = []; this.#origins = []; this.#originsShared = false; this.#pages = [];
    this.#spareAddresses = undefined;
    this.#size = this.#length = 0; this.#cx = NaN; this.#bucket = undefined;
  }
  // Called at transaction boundaries, outside any active traversal. Repeated
  // removals must not leave an ever-growing sequence of empty rows behind.
  compact() {
    if (!this.#size) { this.clear(); return; }
    if (this.#length < PAGE_SIZE || this.#size * 2 > this.#length) return;
    const live = new CellMap<V>();
    for (const entry of this.tuples()) live.setAt(...entry);
    this.#groups = live.#groups;
    this.#origins = live.#origins;
    this.#originsShared = false;
    this.#pages = live.#pages;
    this.#spareAddresses = live.#spareAddresses;
    this.#length = live.#length;
    this.#cx = NaN;
    this.#bucket = undefined;
  }

  asTuples() { return { length: this.size, [Symbol.iterator]: () => this.tuples() }; }
  *tuples(): Generator<[number, number, number, V]> {
    for (let p = 0; p < this.#pages.length; p++) {
      let run = 0, start = 0;
      for (let slot = 0; slot < PAGE_SIZE && p * PAGE_SIZE + slot < this.#length; slot++) {
        const page = this.#pages[p], runs = page.runs;
        while (runs && slot >= runs[run]) { start = runs[run]; run += 3; }
        const address = (runs ? runs[run + 1] + (slot - start) * runs[run + 2] : page.addresses[slot]) - 1;
        if (address < 0) continue;
        const origin = this.#origins[Math.floor(address / PAGE_SIZE)];
        yield [origin[0] + (address & 15), origin[1] + ((address >> 8) & 15), origin[2] + ((address >> 4) & 15), valueAt(page, slot)];
      }
    }
  }
  *[Symbol.iterator](): Generator<[string, V]> {
    for (const [x, y, z, value] of this.tuples()) yield [`${x},${y},${z}`, value];
  }
  *keys() { for (const [x, y, z] of this.tuples()) yield `${x},${y},${z}`; }
}

export class CellSet {
  #cells = new CellMap<true>();
  constructor(keys?: Iterable<string>) { if (keys) for (const key of keys) this.add(key); }
  add(key: string) { this.#cells.set(key, true); }
  has(key: string) { return this.#cells.has(key); }
  hasAt(x: number, y: number, z: number) { return this.#cells.hasAt(x, y, z); }
  delete(key: string) { return this.#cells.delete(key); }
  get size() { return this.#cells.size; }
  [Symbol.iterator]() { return this.#cells.keys(); }
}
