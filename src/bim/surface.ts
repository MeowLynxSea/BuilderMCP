// The Minecraft-native surface compiler.
//
// A continuous solid is described by the Y intervals of the vertical line
// through any plan point. For every block cell the compiler integrates those
// intervals over its sample columns, which yields the fill fraction of each of
// the eight half-size sub-cubes. It then picks the vanilla shape (full block,
// slab, one of the 40 stair states, or a wall) whose volume best matches. A 45°
// slope therefore becomes a run of stairs, a 1:2 slope alternates slabs and
// stairs, ceilings become top stairs and hip corners become outer corner stairs,
// without any per-surface thresholds.
//
// A cell fitted on its own says nothing about its neighbours, and a shell is
// only as tight as its seams: a cell left out as too thin beside a stair a row
// up opens the room under the shell to the sky. So once every cell is fitted,
// the field is read again on the seams between a column and its neighbours,
// west, north and below. Wherever it crosses a quarter of a seam, or comes to
// rest on one, the field parts the air on one side of it from the air on the
// other, and the quarter must be held, here or across the seam. It is left
// open only where the air on both sides is already the same: when both
// quarter-columns are stopped by material before they rise past the field, or
// both before they sink under it. The cell that gives up the least fit to hold
// a quarter is the one that does.
//
// A stair is not placed as it was fitted: beside other stairs it takes a
// corner, as the game settles it, and an inner corner that turns outer lets go
// of two of its raised quarters. So every stair is fitted and read as the
// shape it takes once placed, and the seams are read again after every round
// of closures until a round shuts none, for a closure changes what the stairs
// beside it settle to.
//
// Only a shell has seams to shut. A solid body has nothing behind its skin
// but more of itself, so it is left as fitted.
//
// The seams see one cell deep: whether the air a seam joins is the room's or
// the sky's is decided by the column next to the seam alone, and a pocket that
// runs on through a cell can lead to either. So the seams are followed by a
// flood. Air is poured in from the top of the bounds, past every hole in the
// field; the floor of the bounds and every column outside the room stand for
// what encloses the build. Air it reaches that lies under the field has come
// in from the sky, through a hole or along a notch the stepping left between
// two cells, and each face by which it touches the sky's air is shut, at the
// cell that gives up the least fit, until the flood finds none. What a cell
// holds when the flood first runs it keeps: a quarter given up for another
// would only open a way in beside it.

import { AIR, FACINGS, fitShape, SHAPES, SLAB_BOTTOM, SLAB_TOP, stairCorner, stairId, STEP, WALL_POST, WALL_X, wallCode } from './shapes.ts';
import type { Fit } from './shapes.ts';
import type { Bands, BandLines, CompileOptions, CompiledColumn, CompiledSurface, Crossing, EmittedShape, Facing, KeptRow, MeasuredCell, Shape, StairShape, SurfaceField } from './types.ts';

const EMPTY: number[] = [];
const SOFFIT = 0x80;
const STAIRS_BEGIN = 4;
const FACING_INDEX: Record<Facing, number> = Object.fromEntries(FACINGS.map((facing, index) => [facing, index])) as Record<Facing, number>;
// How far from a seam the field is read on either side of it, so that a field that steps there is seen as both of its sides.
const SEAM = 1e-9;
// A crossing thinner than this is the field grazing an edge of a quarter, or arithmetic noise, not a passage.
const GRAZE = 1e-6;
// Rounds of closures after which one takes whole blocks, which no neighbour can turn: only a build that keeps reopening its seams gets there.
const ROUNDS = 32;
// Floods of the compiled cells after which the ways into the room that remain stay open.
const CYCLES = 16;
// Sub-cubes at most in a flood. A build whose bounds hold more is left to its seams.
const FLOOD_LIMIT = 2 ** 23;
const sums = new Float64Array(8);

/** A column of the compiler, with the parts it keeps while it is being read. */
interface Column extends Omit<CompiledColumn, 'samples' | 'ownLines' | 'cells' | 'limits' | 'edges' | 'crossing' | 'peers'> {
  samples: number[][];
  ownLines: number[][] | null;
  cells: Map<number, MeasuredCell>;
  limits: BandLines[];
  edges: BandLines[];
  crossing: Map<number, Crossing>;
  peers: (Column | null)[];
}

/** Adds one sample column's stretch from lo to hi, relative to a cell, to the sub-cube fill sums. */
function pour(lo: number, hi: number, quadrant: number) {
  const lower = Math.min(Math.max(hi, 0), 0.5) - Math.min(Math.max(lo, 0), 0.5);
  const upper = Math.min(Math.max(hi - 0.5, 0), 0.5) - Math.min(Math.max(lo - 0.5, 0), 0.5);
  if (lower > 0) sums[quadrant] += lower;
  if (upper > 0) sums[quadrant + 4] += upper;
  return lower + upper;
}

function normaliseBounds(bounds: { min: number[]; max: number[] }) {
  if (!bounds || ![bounds.min, bounds.max].every(range => Array.isArray(range) && range.length === 3 && range.every(Number.isInteger))) {
    throw new Error('The surface needs integer bounds with a min and max corner.');
  }
  return {
    min: bounds.min.map((value, axis) => Math.min(value, bounds.max[axis])),
    max: bounds.max.map((value, axis) => Math.max(value, bounds.min[axis])),
  };
}

/** A column's per-row array stretched to reach a row outside it. */
function stretch(values: Uint8Array, low: number, y: number) {
  const index = y - low;
  if (index >= 0 && index < values.length) return values;
  const from = Math.min(0, index);
  const grown = new Uint8Array(values.length + Math.max(0, -index) + Math.max(0, index - values.length + 1));
  grown.set(values, -from);
  return grown;
}

/**
 * field: { bounds, column(px, pz) → flat [lo, hi, lo, hi, …] sorted Y intervals }
 * or, for solids below a height, { bounds, height(px, pz), base(px, pz) }.
 * face decides which side of a band that shows both, such as a thin shell, is
 * followed: 'top' for roofs and ramps, 'bottom' for ceilings. shell, the
 * default, shuts the seams of what is compiled; a solid body passes false.
 * room(px, pz) names the plan points whose air under the field is the room's,
 * where the field covers more than the room does: the rest is wall to the flood.
 * own(px, pz) is the reading the build places by where the column reads more
 * than it places, and null where it places all it reads: a cell that reading
 * leaves empty on its own is not placed, whatever the compiler shut into it.
 */
export function compileField(field: SurfaceField, { detail = 4, minFill = 0.08, slab = true, stairs = true, wall = false, face = 'top', shell = true }: CompileOptions = {}): CompiledSurface {
  if (![2, 4, 6].includes(detail)) throw new Error('detail must be 2, 4 or 6.');
  if (face !== 'top' && face !== 'bottom') throw new Error('face must be top or bottom.');
  const { min, max } = normaliseBounds(field.bounds);
  if (max.some((value, axis) => value - min[axis] > 4096)) throw new Error('The surface exceeds 4096 blocks on an axis.');
  const { column } = field;
  const room = typeof field.room === 'function' ? field.room : null;
  const own = typeof field.own === 'function' ? field.own : null;
  const height = column ? null : field.height;
  if (!column && typeof height !== 'function') throw new Error('The surface needs a column or height function.');
  const thickness = field.thickness ?? 1;
  const base = field.base ?? ((px: number, pz: number) => height!(px, pz) - thickness);
  // A solid below a height is the column from its base up to it.
  const read = column
    ? (px: number, pz: number): number[] => { const intervals = column(px, pz); return intervals?.length ? intervals : EMPTY; }
    : (px: number, pz: number): number[] => (height!(px, pz) > base(px, pz) ? [base(px, pz), height!(px, pz)] : EMPTY);
  // The bands of a reading thick enough to be material.
  const bands = (intervals: number[]): Bands => { const thick: Bands = []; for (let i = 0; i + 1 < intervals.length; i += 2) if (intervals[i + 1] - intervals[i] > GRAZE) thick.push([intervals[i], intervals[i + 1]]); return thick; };
  const size = detail * detail;
  const half = detail / 2;
  const quarter = size / 4;
  const scale = 1 / (0.5 * (detail / 2) ** 2);
  const quadrantOf = new Uint8Array(size);
  const offsets = new Float64Array(size * 2);
  for (let j = 0; j < detail; j++) {
    for (let i = 0; i < detail; i++) {
      const index = j * detail + i;
      quadrantOf[index] = (i >= detail / 2 ? 1 : 0) | (j >= detail / 2 ? 2 : 0);
      offsets[index * 2] = (i + 0.5) / detail;
      offsets[index * 2 + 1] = (j + 0.5) / detail;
    }
  }
  const width = max[0] - min[0] + 1;
  const depth = max[2] - min[2] + 1;
  const columns = new Map<number, Column>();
  const stats = { cells: 0, full: 0, slabs: 0, stairs: 0, walls: 0 };
  const fractions = new Float64Array(8);
  const upperSide = new Float64Array(4);
  const lowerSide = new Float64Array(4);
  const samples = new Array<number[]>(size);
  // A column by its place. A lookup one step past the east or west edge would wrap round to another row, so
  // only a record that lies where it was asked for is returned.
  const recordAt = (x: number, z: number): Column | undefined => { const record = columns.get(x - min[0] + width * (z - min[2])); return record?.x === x ? record : undefined; };
  // The columns a change reaches: its own, those round it, whose stairs turn with it, and those two east and two
  // south of it, whose shapes decide which side of a seam gives up the less to be shut.
  const REACH: [number, number][] = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1], [2, 0], [0, 2]];
  // The columns the next round reads, once the seams are being read. Every column reached is also stamped: what it
  // holds once placed and what its rows fit are kept only for as long as its stamp stands.
  let disturbed: Set<Column> | null = null;
  let clock = 0;
  const disturb = (record: Column) => {
    if (!disturbed) return;
    for (const [dx, dz] of REACH) {
      const other = recordAt(record.x + dx, record.z + dz);
      if (other) { disturbed.add(other); other.stamp = ++clock; }
    }
  };
  // The grid the flood runs on: the bounds in half-cubes, and a row under them, where the room goes on below a shell that springs from their floor.
  const grid: { nx: number; nz: number; low: number; ny: number; storey: number } = { nx: width * 2, nz: depth * 2, low: min[1] - 1, ny: 0, storey: 0 };
  grid.ny = (max[1] - grid.low + 1) * 2;
  grid.storey = grid.nx * grid.nz;
  const place = (cell: number): [number, number, number] => { const y = Math.floor(cell / grid.storey); const lateral = cell - y * grid.storey; const x = Math.floor(lateral / grid.nz); return [y, x, lateral - x * grid.nz]; };
  // The sub-cubes face to face with one, as cell indices; the bounds of the grid are walls.
  const beside = (cell: number): number[] => {
    const [y, x, z] = place(cell);
    return [y > 0 ? cell - grid.storey : -1, y < grid.ny - 1 ? cell + grid.storey : -1, x > 0 ? cell - grid.nz : -1, x < grid.nx - 1 ? cell + grid.nz : -1, z > 0 ? cell - 1 : -1, z < grid.nz - 1 ? cell + 1 : -1];
  };
  const codeAt = (record: Column | null | undefined, y: number) => (record && y >= record.yLow && y < record.yLow + record.codes.length ? record.codes[y - record.yLow] : 0);
  const needAt = (record: Column, y: number) => (y >= record.yLow && y < record.yLow + record.needs.length ? record.needs[y - record.yLow] : 0);
  const kindOf = (code: number) => { const shape = code & 0x7f; return shape === 1 ? 'full' : shape === SLAB_BOTTOM || shape === SLAB_TOP ? 'slabs' : shape >= STAIRS_BEGIN && shape < WALL_X ? 'stairs' : 'walls'; };

  /**
   * The shape a row takes once placed: a stair keeps the corner it was given unless the stairs of its row turn it,
   * anything else is as it is. The corner is read off the row's neighbours alone, so for a half and a facing it is
   * kept with the row for as long as the column's stamp stands.
   */
  const settled = (shape: Shape, record: Column, y: number): Shape => {
    if (shape.kind !== 'stairs') return shape;
    const corners = keptOf(record, y).corners;
    const key = 2 * FACING_INDEX[shape.facing] + (shape.half === 'top' ? 1 : 0);
    const corner = corners[key] ?? (corners[key] = turn(shape, record, y));
    return corner === 'straight' ? shape : SHAPES[stairId(shape.half, shape.facing, corner)];
  };
  const turn = (shape: Shape & { kind: 'stairs' }, record: Column, y: number): StairShape => {
    const [fx, fz] = STEP[shape.facing];
    const beside = (dx: number, dz: number) => SHAPES[codeAt(recordAt(record.x + dx, record.z + dz), y) & 0x7f];
    const other = (dx: number, dz: number): Facing | null => { const neighbour = beside(dx, dz); return neighbour.kind === 'stairs' && neighbour.half === shape.half ? neighbour.facing : null; };
    const own = (name: Facing) => { const [dx, dz] = STEP[name]; const neighbour = beside(dx, dz); return neighbour.kind === 'stairs' && neighbour.half === shape.half && neighbour.facing === shape.facing; };
    return stairCorner(shape.facing, other(fx, fz), other(-fx, -fz), own);
  };
  // What is kept of a row for as long as its column's stamp stands: the corners its stairs take, the shape it is
  // once placed, and what it fits for a mask of required sub-cubes.
  const keptOf = (record: Column, y: number): KeptRow => {
    let kept = record.kept.get(y);
    if (!kept || kept.stamp !== record.stamp) { kept = { stamp: record.stamp, corners: new Array<StairShape | undefined>(8), fits: [] }; record.kept.set(y, kept); }
    return kept;
  };
  // The shape a row is once placed.
  const placedOf = (record: Column, y: number): Shape => {
    const kept = keptOf(record, y);
    return kept.shape ?? (kept.shape = settled(SHAPES[record.codes[y - record.yLow] & 0x7f], record, y));
  };
  // Whether a row holds a sub-cube as it is placed.
  const held = (record: Column, index: number, y: number) => {
    const code = codeAt(record, y);
    if (!code) return false;
    const shape = SHAPES[code & 0x7f];
    return shape.kind === 'wall' || ((placedOf(record, y).mask >> index) & 1) === 1;
  };
  // The sub-cubes a row holds as it is placed, as a mask.
  const heldMask = (record: Column, y: number) => { const code = codeAt(record, y); if (!code) return 0; const shape = SHAPES[code & 0x7f]; return shape.kind === 'wall' ? 0xff : placedOf(record, y).mask; };
  // The shapes of the row already fitted west and north of a cell, which its ties go to.
  const preferredOf = (record: Column, y: number) => record.peers.map(peer => codeAt(peer, y)).filter(code => code >= SLAB_BOTTOM).map(code => code & 0x7f);

  /** What the sample columns leave in one row of a cell: the fill of each sub-cube, and where the material shows its top and its underside. */
  const measure = (lines: number[][], y: number): MeasuredCell => {
    sums.fill(0);
    upperSide.fill(0);
    lowerSide.fill(0);
    let covered = 0;
    let touched = 0;
    let grounded = 0;
    let reaching = 0;
    for (let index = 0; index < size; index++) {
      const quadrant = quadrantOf[index];
      // Where the sample column's material enters and leaves this cell; 0 and 1 when it stays out of it.
      let surface = 0;
      let underside = 1;
      let filled = false;
      const intervals = lines[index];
      for (let i = 0; i < intervals.length; i += 2) {
        const lo = intervals[i] - y;
        const hi = intervals[i + 1] - y;
        if (hi <= 0) continue;
        if (lo >= 1) break;
        covered += pour(lo, hi, quadrant);
        filled = true;
        surface = Math.max(surface, Math.min(hi, 1));
        underside = Math.min(underside, Math.max(lo, 0));
      }
      upperSide[quadrant] += surface;
      lowerSide[quadrant] += underside;
      if (filled) {
        touched++;
        if (surface >= 1 - 1e-9) reaching++;
        if (underside <= 1e-9) grounded++;
      }
    }
    for (let index = 0; index < 8; index++) fractions[index] = Math.min(1, sums[index] * scale);
    return {
      covered,
      fractions: Float64Array.from(fractions),
      role: grounded === touched ? 'top' : reaching === touched ? 'soffit' : face === 'bottom' ? 'soffit' : 'top',
      top: [0, 1, 2, 3].map(quadrant => upperSide[quadrant] / quarter),
      bottom: [0, 1, 2, 3].map(quadrant => lowerSide[quadrant] / quarter),
    };
  };
  // What a row fits for a mask of required sub-cubes is asked for again at every seam it lies on, so it is kept
  // with the row for as long as the column's stamp stands.
  const fit = (cell: MeasuredCell, required: number, record: Column, y: number, placed = true): Fit => {
    const options = { slab, stairs, wall, preferred: preferredOf(record, y), envelope: { role: cell.role, top: cell.top, bottom: cell.bottom }, required };
    if (!placed) return fitShape(cell.fractions, options);
    const row = keptOf(record, y).fits;
    return row[required] ?? (row[required] = fitShape(cell.fractions, { ...options, placed: shape => settled(shape, record, y) }));
  };

  /** The code a row takes for a fit: nothing for a sliver, else the shape's id, flagged where it shows its underside. */
  const codeFor = (cell: MeasuredCell, y: number, required: number, record: Column, placed = true): number => {
    if (!required && !cell.covered) return 0;
    let volume = 0;
    let solid = true;
    for (const value of cell.fractions) {
      volume += value;
      if (value < 1) solid = false;
    }
    if (solid) return 1;
    if (!required && volume <= minFill * 8) return 0;
    let { best } = fit(cell, required, record, y, placed);
    if (best === AIR) return 0;
    if (best >= WALL_X) best = WALL_POST;
    return best | (cell.role === 'soffit' ? SOFFIT : 0);
  };

  /** Writes a row's code, growing the column to reach the row, and keeps the tally. */
  const put = (record: Column, y: number, code: number) => {
    if (y < record.yLow || y >= record.yLow + record.codes.length) {
      record.codes = stretch(record.codes, record.yLow, y);
      record.needs = stretch(record.needs, record.yLow, y);
      record.yLow = Math.min(record.yLow, y);
    }
    const index = y - record.yLow;
    const old = record.codes[index];
    record.codes[index] = code;
    if (old === code) return index;
    if (old) { stats.cells--; stats[kindOf(old)]--; }
    if (code) { stats.cells++; stats[kindOf(code)]++; }
    disturb(record);
    return index;
  };

  /** A row of a column measured, kept for as long as its neighbours may lean on it. */
  const cellOf = (record: Column, y: number): MeasuredCell => {
    let cell = record.cells.get(y);
    if (!cell) { cell = measure(record.samples, y); record.cells.set(y, cell); }
    return cell;
  };
  // What a row gives up to hold one more sub-cube: its best fit with it against its best fit now.
  const price = (record: Column, index: number, y: number) => { const cell = cellOf(record, y); const need = needAt(record, y); return fit(cell, need | (1 << index), record, y).error - fit(cell, need, record, y).error; };
  // Shuts one more quarter of a seam, and sets the round going again.
  const require = (record: Column, index: number, y: number) => {
    const need = whole ? 0xff : needAt(record, y) | (1 << index);
    const had = record.needs[put(record, y, codeFor(cellOf(record, y), y, need, record))];
    record.needs[y - record.yLow] = need;
    if (need !== had) disturb(record);
    closing = true;
  };
  // Keeps a row holding a quarter it holds now, whatever fit it takes later.
  const pin = (record: Column, index: number, y: number) => {
    const need = record.needs[y - record.yLow] | (1 << index);
    if (need === record.needs[y - record.yLow]) return;
    record.needs[y - record.yLow] = need;
    disturb(record);
  };
  // Whether a quarter-column of a row holds material between the quarter at half-row `half` and `edge`, the height the air beside the field reaches.
  const walled = (record: Column, lateral: number, half: number, edge: number, up: boolean) => {
    for (let k = half + (up ? 1 : -1); up ? k < edge * 2 : k + 1 > edge * 2; k += up ? 1 : -1) {
      if (held(record, lateral | ((k & 1) << 2), k >> 1)) return true;
    }
    return false;
  };
  // Whether a column's quarter holds material anywhere above a sub-cube, or anywhere below it.
  const overhead = (record: Column, index: number, y: number) => walled(record, index & 3, 2 * y + (index >> 2), record.yLow + record.codes.length, true);
  const beneath = (record: Column, index: number, y: number) => walled(record, index & 3, 2 * y + (index >> 2), record.yLow, false);
  // The air of a sub-cube that is the room's: material overhead, and none under it.
  const roofed = (record: Column, index: number, y: number) => overhead(record, index, y) && !beneath(record, index, y);

  /**
   * Shuts a quarter of a seam that the field crosses, in the stretch [low,
   * high] read on the seam. `index` is the sub-cube of the row `y` on one side
   * of the seam and `facing` the one across it in the row `beside`. Either
   * cell holding its quarter shuts it. Neither holding it joins the air of
   * both columns, which is harmless where that air is all of one side of the
   * field: both columns are stopped before they reach past `high`, or both
   * before they reach under `low`. Otherwise one cell takes its quarter.
   */
  const shut = (record: Column, index: number, y: number, neighbour: Column, facing: number, beside: number, low: number, high: number) => {
    const ours = held(record, index, y);
    const theirs = held(neighbour, facing, beside);
    if (ours) pin(record, index, y);
    if (theirs) pin(neighbour, facing, beside);
    if (ours || theirs) return;
    const joined = (edge: number, up: boolean) => walled(record, index & 3, 2 * y + (index >> 2), edge, up) && walled(neighbour, facing & 3, 2 * beside + (facing >> 2), edge, up);
    if (joined(high, true) || joined(low, false)) return;
    if (price(neighbour, facing, beside) < price(record, index, y)) require(neighbour, facing, beside);
    else require(record, index, y);
  };

  /**
   * Shuts a quarter next to the field on a seam whose one side reads no
   * material: there the air of the two cells is told apart by what each has
   * placed. The quarter is left open while both are under material or neither
   * is; when one is and the other stands on material, the two airs differ and
   * the cheaper cell takes the quarter.
   */
  const gap = (record: Column, index: number, y: number, neighbour: Column, facing: number, beside: number) => {
    const ours = held(record, index, y);
    const theirs = held(neighbour, facing, beside);
    if (ours) pin(record, index, y);
    if (theirs) pin(neighbour, facing, beside);
    if (ours || theirs) return;
    const under = [roofed(record, index, y), roofed(neighbour, facing, beside)];
    if (under[0] === under[1]) return;
    const other: [Column, number, number] = under[0] ? [neighbour, facing, beside] : [record, index, y];
    if (!beneath(...other)) return;
    if (price(neighbour, facing, beside) < price(record, index, y)) require(neighbour, facing, beside);
    else require(record, index, y);
  };

  /**
   * Floods the compiled cells with air from the top of their bounds and
   * returns the faces by which the sky then comes into the room: for each, a
   * sub-cube of air under the field and one of the sky's, or of a hole, beside
   * it. A sub-cube that the field fills, or half fills, and no cell holds is a
   * hole in what the field closes off; air the flood passes on its way counts
   * as the sky's. A column outside the room is not flooded: it stands for the
   * wall or the open ground beside the build, as the floor of the bounds does
   * below it, so that the air under a shell is the room's wherever the shell's
   * foot falls. A field that names no room has for it every column it leaves
   * empty.
   */
  const ways = (): number[][] => {
    const { nx, ny, nz, low, storey } = grid;
    // A wall post fills no sub-cube whole, so a build with walls in it cannot be read this way.
    if (stats.walls || nx * ny * nz > FLOOD_LIMIT) return [];
    // What each sub-cube is: 1 held, 2 a hole in the field, 4 under the field, 8 beside it. A sub-cube is a layer,
    // 0 or 1, of a row from the floor of the grid, which is a row under the bounds.
    const state = new Uint8Array(nx * ny * nz);
    const floorOf = (k: number) => low + (k >> 1) + (k & 1) / 2;
    const ceilingOf = (k: number) => low + (k >> 1) + ((k & 1) + 1) / 2;
    for (let z = min[2]; z <= max[2]; z++) {
      for (let x = min[0]; x <= max[0]; x++) {
        for (let qx = 0; qx < 2; qx++) {
          for (let qz = 0; qz < 2; qz++) {
            const [px, pz] = [x + (qx + 0.5) / 2, z + (qz + 0.5) / 2];
            const intervals = read(px, pz);
            const cell = (qx + 2 * (x - min[0])) * nz + qz + 2 * (z - min[2]);
            if (room ? !room(px, pz) : !intervals.length) { for (let k = 0; k < ny; k++) state[cell + k * storey] = 8; continue; }
            for (let i = 0; i + 1 < intervals.length; i += 2) {
              const [lo, hi] = [intervals[i], intervals[i + 1]];
              // Each band is read as the two runs of sub-cubes it marks, from the floor up to the last one it
              // lies over, and from there up to the last one its material fills. The runs are placed by an estimate
              // and set right by the comparisons themselves, which hold for a whole run and nowhere past its end.
              let over = Math.min(ny - 1, Math.floor(2 * (lo + GRAZE - low) - 1));
              while (over >= 0 && lo < ceilingOf(over) - GRAZE) over--;
              while (over < ny - 1 && lo >= ceilingOf(over + 1) - GRAZE) over++;
              for (let k = 0; k <= over; k++) state[cell + k * storey] |= 4;
              if (hi - lo <= GRAZE) continue;
              let filled = Math.min(ny - 1, Math.ceil(2 * (hi - GRAZE - low)) - 1);
              while (filled >= 0 && !(floorOf(filled) < hi - GRAZE)) filled--;
              while (filled < ny - 1 && floorOf(filled + 1) < hi - GRAZE) filled++;
              // Material below the bounds is out of the compiler's reach, and stands for what encloses the build below it.
              const wall = Math.min(filled, 2 * (min[1] - low) - 1);
              for (let k = over + 1; k <= wall; k++) state[cell + k * storey] |= 1;
              for (let k = Math.max(over + 1, 2 * (min[1] - low)); k <= filled; k++) state[cell + k * storey] |= 2;
            }
          }
        }
      }
    }
    // What the cells hold comes over the field: a sub-cube a cell holds is held, whatever the field reads there.
    for (const record of columns.values()) {
      for (let index = 0; index < record.codes.length; index++) {
        const mask = heldMask(record, record.yLow + index);
        if (!mask) continue;
        const k = 2 * (record.yLow + index - low);
        for (let qx = 0; qx < 2; qx++) {
          for (let qz = 0; qz < 2; qz++) {
            const cell = (qx + 2 * (record.x - min[0])) * nz + qz + 2 * (record.z - min[2]);
            for (let layer = 0; layer < 2; layer++) {
              if (k + layer < ny && ((mask >> (qx | (qz << 1) | (layer << 2))) & 1)) state[cell + (k + layer) * storey] = 1;
            }
          }
        }
      }
    }
    // The air of the sky, and of every hole, from the top of the bounds down. The six neighbours of a sub-cube are
    // written out, as `beside` lists them, so that the flood allocates nothing.
    const reached = new Uint8Array(state.length);
    const queue: number[] = [];
    const enter = (other: number) => { if (!reached[other] && !(state[other] & 9)) { reached[other] = 1; queue.push(other); } };
    for (let cell = (ny - 1) * storey; cell < state.length; cell++) enter(cell);
    for (let head = 0; head < queue.length; head++) {
      const cell = queue[head];
      const y = Math.floor(cell / storey);
      const lateral = cell - y * storey;
      const x = Math.floor(lateral / nz);
      const z = lateral - x * nz;
      if (y > 0) enter(cell - storey);
      if (y < ny - 1) enter(cell + storey);
      if (x > 0) enter(cell - nz);
      if (x < nx - 1) enter(cell + nz);
      if (z > 0) enter(cell - 1);
      if (z < nz - 1) enter(cell + 1);
    }
    const faces: number[][] = [];
    for (let cell = 0; cell < state.length; cell++) {
      if (!reached[cell] || !(state[cell] & 4)) continue;
      for (const other of beside(cell)) if (other >= 0 && reached[other] && !(state[other] & 5)) faces.push([other, cell]);
    }
    return faces;
  };
  // Shuts the face between a sub-cube of the room's air and the sky's beside it, at the cell that gives up the least fit.
  const close = ([sky, room]: [number, number]) => {
    const side = (cell: number): [Column | undefined, number, number] => {
      const [y, x, z] = place(cell);
      return [recordAt(min[0] + (x >> 1), min[2] + (z >> 1)), (x & 1) | ((z & 1) << 1) | ((y & 1) << 2), grid.low + (y >> 1)];
    };
    const sides = [room, sky].map(side).filter(entry => entry[0] !== undefined) as [Column, number, number][];
    if (!sides.length) return;
    sides.sort((left, right) => price(...left) - price(...right));
    require(...sides[0]);
  };

  /**
   * Reads a vertical seam between a column and the neighbour beside it that is
   * already built, and shuts every quarter of it the field crosses. `under`
   * names the sub-cube under the seam's quarter at a sample line and `shift`
   * the offset from it to the neighbour's sub-cube across the seam; `ours`
   * holds the field's bands on this side of the seam and the neighbour kept its own.
   *
   * Where one side reads no material at a sample line, as the stepped
   * underside of a roof does at the edge of its cell, the field cannot say
   * which air lies on either side of the seam. There the blocks placed do: a
   * quarter next to the field that nobody holds joins the air of two cells,
   * and must be shut when one is under material, a room's air, and the other
   * stands on material, the air above a roof.
   */
  const seam = (record: Column, neighbour: Column, shift: number, under: (line: number) => number, ours: BandLines) => {
    for (let line = 0; line < detail; line++) {
      const lower = under(line);
      const sides = [ours[line], neighbour.limits[shift - 1][line]];
      const blind = sides.some(thick => thick.length === 0);
      for (const thick of sides) {
        for (const [lo, hi] of thick) {
          for (let y = Math.max(min[1], Math.floor(lo + GRAZE) - 1); y <= Math.min(max[1], Math.ceil(hi - GRAZE)); y++) {
            for (const layer of [0, 4]) {
              const bottom = y + 0.5 * (layer >> 2);
              const index = lower | layer;
              // The quarter the band crosses, or the one next to its top or its bottom.
              if (hi - bottom > GRAZE && bottom + 0.5 - lo > GRAZE) shut(record, index, y, neighbour, index + shift, y, lo, hi);
              else if (blind && ((hi <= bottom + GRAZE && hi > bottom - 1) || (lo >= bottom + 0.5 - GRAZE && lo < bottom + 1.5))) gap(record, index, y, neighbour, index + shift, y);
            }
          }
        }
      }
    }
  };

  // Every column is fitted on its own first: a seam is read against what both sides of it hold.
  let previousRow = new Map<number, Column>();
  for (let z = min[2]; z <= max[2]; z++) {
    const row = new Map<number, Column>();
    let west: Column | null = null;
    for (let x = min[0]; x <= max[0]; x++) {
      let low = Infinity;
      let high = -Infinity;
      const crossing = new Map<number, Crossing>();
      const readings: number[][] | null = own ? new Array<number[]>(size).fill(null as unknown as number[]) : null;
      for (let index = 0; index < size; index++) {
        const px = x + offsets[index * 2];
        const pz = z + offsets[index * 2 + 1];
        if (own) readings![index] = own(px, pz) as number[];
        const intervals = samples[index] = read(px, pz);
        for (let i = 0; i + 1 < intervals.length; i += 2) {
          if (intervals[i + 1] - intervals[i] <= GRAZE) continue;
          if (intervals[i] < low) low = intervals[i];
          if (intervals[i + 1] > high) high = intervals[i + 1];
          // The planes between the rows that the material crosses or rests on, in the quarters where it does, and how far it reaches past each.
          for (let y = Math.max(min[1] + 1, Math.ceil(intervals[i] - GRAZE)); y <= Math.min(max[1], Math.floor(intervals[i + 1] + GRAZE)); y++) {
            const crossed = crossing.get(y) ?? { quarters: 0, low: Infinity, high: -Infinity };
            crossed.quarters |= 1 << quadrantOf[index];
            crossed.low = Math.min(crossed.low, intervals[i]);
            crossed.high = Math.max(crossed.high, intervals[i + 1]);
            crossing.set(y, crossed);
          }
        }
      }
      if (low === Infinity) continue;
      const ownLines: number[][] | null = own && readings!.some(lines => lines) ? readings! : null;
      const yLow = Math.max(min[1], Math.floor(low));
      const yHigh = Math.min(max[1], Math.ceil(high) - 1);
      if (yLow > yHigh) continue;
      const north = previousRow.get(x) ?? null;
      const record: Column = { x, z, yLow, codes: new Uint8Array(yHigh - yLow + 1), needs: new Uint8Array(yHigh - yLow + 1), limits: [[], []], edges: [[], []], stamp: 0, kept: new Map(), crossing, samples: [...samples], ownLines, cells: new Map(), peers: [west, north] };
      columns.set(x - min[0] + width * (z - min[2]), record);
      for (let y = yLow; y <= yHigh; y++) put(record, y, codeFor(cellOf(record, y), y, 0, record, false));
      // The field on the seams round the column, in bands: those the columns after it read against it, and those
      // it reads against the columns before it.
      for (let line = 0; line < detail; line++) {
        const t = (line + 0.5) / detail;
        record.limits[0].push(bands(read(x + 1 + SEAM, z + t)));
        record.limits[1].push(bands(read(x + t, z + 1 + SEAM)));
        record.edges[0].push(bands(read(x - SEAM, z + t)));
        record.edges[1].push(bands(read(x + t, z - SEAM)));
      }
      row.set(x, record);
      west = record;
    }
    previousRow = row;
  }

  // Then the seams are shut, round after round, until a round shuts none; then the cells are flooded,
  // and every way the flood finds into the room under the field is shut and the seams read again,
  // until the flood finds none.
  let closing = true;
  let whole = false;
  // The columns a round reads: every one at first, after that only those a closure has reached since they were last read.
  disturbed = new Set(columns.values());
  for (let cycle = 0; shell; cycle++) {
    for (let round = 0; closing; round++) {
      closing = false;
      whole = round >= ROUNDS && cycle === 0;
      const readNow = disturbed!;
      disturbed = new Set<Column>();
      for (const record of readNow) {
        const { x, z, crossing } = record;
        // A stair turns beside a neighbour that has taken another shape, and a corner that turns outer
        // lets go of raised quarters. A row that no longer holds what was asked of it is fitted again.
        for (let index = 0; index < record.codes.length; index++) {
          const y = record.yLow + index;
          const need = needAt(record, y);
          if (need & ~heldMask(record, y)) { put(record, y, codeFor(cellOf(record, y), y, need, record)); closing = true; }
        }
        const west = recordAt(x - 1, z) ?? null;
        const north = recordAt(x, z - 1) ?? null;
        if (west) seam(record, west, 1, line => (line < half ? 0 : 2), record.edges[0]);
        if (north) seam(record, north, 2, line => (line < half ? 0 : 1), record.edges[1]);
        // The seams under the rows.
        for (const y of [...crossing.keys()].sort((left, right) => left - right)) {
          const { quarters, low, high } = crossing.get(y)!;
          for (let quadrant = 0; quadrant < 4; quadrant++) {
            if (quarters & (1 << quadrant)) shut(record, quadrant, y, record, quadrant | 4, y - 1, low, high);
          }
        }
      }
    }
    if (cycle >= CYCLES) break;
    const faces = ways();
    // From here on a row only takes sub-cubes. One that gave a quarter up to take another would open a
    // way in beside it, and the next flood would find it one cell on, cycle after cycle.
    for (const record of columns.values()) {
      for (let index = 0; index < record.codes.length; index++) record.needs[index] |= heldMask(record, record.yLow + index);
    }
    for (const face of faces) close(face as [number, number]);
    if (!closing) break;
  }
  // Remove the temporary support below roof ends before settling the placed stairs.
  for (const [key, record] of columns) {
    if (!record.ownLines) continue;
    for (let index = 0; index < record.codes.length; index++) {
      const y = record.yLow + index;
      if (record.codes[index] && !codeFor(measure(record.ownLines, y), y, 0, record, false)) put(record, y, 0);
    }
    const first = record.codes.findIndex(Boolean);
    if (first < 0) columns.delete(key);
    else {
      record.codes = record.codes.subarray(first, record.codes.findLastIndex(Boolean) + 1);
      record.yLow += first;
    }
  }
  // What is placed is what the seams were read against: the stairs as they settle.
  for (const record of columns.values()) {
    for (let index = 0; index < record.codes.length; index++) {
      const code = record.codes[index];
      if (code) record.codes[index] = settled(SHAPES[code & 0x7f], record, record.yLow + index).id | (code & SOFFIT);
    }
    Object.assign(record as Partial<CompiledColumn>, { samples: null, ownLines: null, cells: null, limits: null, edges: null, crossing: null, peers: null });
  }
  return { min, max, width, depth, columns, stats, wall };
}

/** Yields every solid cell of a compiled surface with its shape id. */
export function* emitShapes(compiled: CompiledSurface): Generator<EmittedShape> {
  const { columns, width, depth, min } = compiled;
  const wallAt = (x: number, z: number, y: number) => {
    const record = columns.get(x - min[0] + width * (z - min[2]));
    if (!record || y < record.yLow || y >= record.yLow + record.codes.length) return false;
    return (record.codes[y - record.yLow] & 0x7f) === WALL_POST;
  };
  for (let z = min[2]; z < min[2] + depth; z++) {
    for (let x = min[0]; x < min[0] + width; x++) {
      const record = columns.get(x - min[0] + width * (z - min[2]));
      if (!record) continue;
      const { yLow, codes } = record;
      for (let index = 0; index < codes.length; index++) {
        const code = codes[index];
        if (!code) continue;
        const y = yLow + index;
        let shape = code & 0x7f;
        if (shape === WALL_POST) {
          shape = wallCode({ east: wallAt(x + 1, z, y), west: wallAt(x - 1, z, y), north: wallAt(x, z - 1, y), south: wallAt(x, z + 1, y) });
        }
        yield { pos: [x, y, z], shape, soffit: Boolean(code & SOFFIT) };
      }
    }
  }
}

export function shapeKind(shape: number) {
  return SHAPES[shape]?.kind ?? 'unknown';
}

export { SOFFIT };
