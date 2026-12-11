import { cellPosition } from './cell-map.ts';

export type Coordinates = Int8Array | Int16Array | Int32Array;
export type PaletteIndices = Uint8Array | Uint16Array | Uint32Array;

export function coordinateArray(min: number, max: number) {
  if (min >= -128 && max <= 127) return Int8Array;
  if (min >= -32768 && max <= 32767) return Int16Array;
  return Int32Array;
}

/** The immutable coordinate list already supplies keys in insertion order.
 * Rectangular primitives need just three strides for reverse lookup. */
export class PartIndex {
  #cells: Coordinates;
  #sortedRows?: Uint32Array;
  #duplicates?: Uint8Array;
  #stride = [0, 0, 0];
  #size: number;
  #ready = false;
  constructor(cells: Coordinates) {
    this.#cells = cells;
    this.#size = cells.length / 3;
  }

  // Reading, rendering and restoring a ledger only iterate the packed cells.
  // Allocate a reverse index when the part is first queried or edited.
  #prepare() {
    if (this.#ready) return;
    this.#ready = true;
    const cells = this.#cells;
    if (!this.#size) return;
    for (let i = 1; i < this.#size; i++) {
      let rank = 0;
      for (let axis = 0; axis < 3; axis++) {
        const delta = cells[i * 3 + axis] - cells[axis];
        if (delta && !this.#stride[axis]) this.#stride[axis] = (i - rank) / delta;
        rank += delta * this.#stride[axis];
      }
      if (rank !== i) { this.#indexIrregular(); return; }
    }
    // A stride inferred later can affect earlier coordinates. Verify the final
    // formula before using it, including for skewed and non-monotone inputs.
    for (let i = 0; i < this.#size; i++) {
      if (this.#rank(cells[i * 3], cells[i * 3 + 1], cells[i * 3 + 2]) !== i) { this.#indexIrregular(); return; }
    }
  }
  #rank(x: number, y: number, z: number) {
    const c = this.#cells, s = this.#stride;
    return (x - c[0]) * s[0] + (y - c[1]) * s[1] + (z - c[2]) * s[2];
  }
  // Ragged terrain can touch only a few cells in each section. One sorted
  // row number per occupied voxel bounds the index cost even in that case.
  #compare(row: number, x: number, y: number, z: number) {
    const offset = row * 3, cells = this.#cells;
    return cells[offset + 2] - z || cells[offset] - x || cells[offset + 1] - y;
  }
  #indexIrregular() {
    const cells = this.#cells;
    const rows = this.#sortedRows = new Uint32Array(this.#size);
    for (let i = 0; i < rows.length; i++) rows[i] = i;
    rows.sort((a, b) => this.#compare(a, cells[b * 3], cells[b * 3 + 1], cells[b * 3 + 2]) || a - b);
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i], offset = row * 3;
      if (!this.#compare(rows[i - 1], cells[offset], cells[offset + 1], cells[offset + 2])) {
        const duplicates = this.#duplicates ??= new Uint8Array(Math.ceil(rows.length / 8));
        duplicates[row >> 3] |= 1 << (row & 7);
        this.#size--;
      }
    }
  }
  get size() { this.#prepare(); return this.#size; }
  get(key: string) {
    this.#prepare();
    const [x, y, z] = cellPosition(key);
    // Preserve exact string-key matching at the public lookup boundary.
    if (x !== (x | 0) || y !== (y | 0) || z !== (z | 0) || `${x},${y},${z}` !== key) return undefined;
    const rows = this.#sortedRows;
    if (rows) {
      // Upper bound chooses the last write when a legacy part repeats a cell.
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if (this.#compare(rows[mid], x, y, z) <= 0) lo = mid + 1;
        else hi = mid;
      }
      return lo && this.#compare(rows[lo - 1], x, y, z) === 0 ? rows[lo - 1] : undefined;
    }
    const i = this.#rank(x, y, z), off = i * 3, cells = this.#cells;
    return Number.isInteger(i) && cells[off] === x && cells[off + 1] === y && cells[off + 2] === z ? i : undefined;
  }
  *keys() {
    this.#prepare();
    const cells = this.#cells;
    for (let row = 0; row < cells.length / 3; row++) {
      if (this.#duplicates && (this.#duplicates[row >> 3] & (1 << (row & 7)))) continue;
      const offset = row * 3;
      yield `${cells[offset]},${cells[offset + 1]},${cells[offset + 2]}`;
    }
  }
  *[Symbol.iterator](): Generator<[string, number]> {
    let i = 0;
    for (const key of this.keys()) yield [key, this.#duplicates ? this.get(key)! : i++];
  }
}
