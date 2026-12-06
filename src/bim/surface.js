// The Minecraft-native surface compiler.
//
// A continuous solid is described by the Y intervals of the vertical line
// through any plan point. For every block cell the compiler integrates those
// intervals over sixteen sample columns, which yields the fill fraction of each
// of the eight half-size sub-cubes. It then picks the vanilla shape (full block,
// slab, one of the 40 stair states, or a wall) whose volume best matches. A 45°
// slope therefore becomes a run of stairs, a 1:2 slope alternates slabs and
// stairs, ceilings become top stairs and hip corners become outer corner stairs,
// without any per-surface thresholds.

import { AIR, fitShape, SHAPES, SLAB_BOTTOM, SLAB_TOP, WALL_POST, WALL_X, wallCode } from './shapes.js';

const EMPTY = [];
const SOFFIT = 0x80;
const STAIRS_BEGIN = 4;
const sums = new Float64Array(8);

/** Adds one sample column's stretch from lo to hi, relative to a cell, to the sub-cube fill sums. */
function pour(lo, hi, quadrant) {
  const lower = Math.min(Math.max(hi, 0), 0.5) - Math.min(Math.max(lo, 0), 0.5);
  const upper = Math.min(Math.max(hi - 0.5, 0), 0.5) - Math.min(Math.max(lo - 0.5, 0), 0.5);
  if (lower > 0) sums[quadrant] += lower;
  if (upper > 0) sums[quadrant + 4] += upper;
  return lower + upper;
}

function normaliseBounds(bounds) {
  if (!bounds || ![bounds.min, bounds.max].every(range => Array.isArray(range) && range.length === 3 && range.every(Number.isInteger))) {
    throw new Error('The surface needs integer bounds with a min and max corner.');
  }
  return {
    min: bounds.min.map((value, axis) => Math.min(value, bounds.max[axis])),
    max: bounds.max.map((value, axis) => Math.max(value, bounds.min[axis])),
  };
}

/**
 * field: { bounds, column(px, pz) → flat [lo, hi, lo, hi, …] sorted Y intervals }
 * or, for solids below a height, { bounds, height(px, pz), base(px, pz) }.
 * face decides which side of a band that shows both, such as a thin shell, is
 * followed: 'top' for roofs and ramps, 'bottom' for ceilings.
 */
export function compileField(field, { detail = 4, minFill = 0.08, slab = true, stairs = true, wall = false, face = 'top' } = {}) {
  if (![2, 4, 6].includes(detail)) throw new Error('detail must be 2, 4 or 6.');
  if (face !== 'top' && face !== 'bottom') throw new Error('face must be top or bottom.');
  const { min, max } = normaliseBounds(field.bounds);
  if (max.some((value, axis) => value - min[axis] > 4096)) throw new Error('The surface exceeds 4096 blocks on an axis.');
  const { column } = field;
  const height = column ? null : field.height;
  if (!column && typeof height !== 'function') throw new Error('The surface needs a column or height function.');
  const thickness = field.thickness ?? 1;
  const base = field.base ?? ((px, pz) => height(px, pz) - thickness);
  const size = detail * detail;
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
  const columns = new Map();
  const stats = { cells: 0, full: 0, slabs: 0, stairs: 0, walls: 0 };
  const fractions = new Float64Array(8);
  const upperSide = new Float64Array(4);
  const lowerSide = new Float64Array(4);
  const samples = new Array(size);
  const tops = new Float64Array(size);
  const bottoms = new Float64Array(size);
  let previousRow = new Map();
  const at = (record, y) => record && y >= record.yLow && y < record.yLow + record.codes.length ? record.codes[y - record.yLow] : 0;

  for (let z = min[2]; z <= max[2]; z++) {
    const row = new Map();
    let west = null;
    for (let x = min[0]; x <= max[0]; x++) {
      let low = Infinity;
      let high = -Infinity;
      for (let index = 0; index < size; index++) {
        const px = x + offsets[index * 2];
        const pz = z + offsets[index * 2 + 1];
        if (height) {
          const top = height(px, pz);
          const bottom = base(px, pz);
          tops[index] = top;
          bottoms[index] = bottom;
          if (top > bottom) {
            if (bottom < low) low = bottom;
            if (top > high) high = top;
          }
        } else {
          const intervals = column(px, pz);
          samples[index] = intervals?.length ? intervals : EMPTY;
          for (let i = 0; i + 1 < (intervals?.length ?? 0); i += 2) {
            if (intervals[i + 1] <= intervals[i]) continue;
            if (intervals[i] < low) low = intervals[i];
            if (intervals[i + 1] > high) high = intervals[i + 1];
          }
        }
      }
      if (low === Infinity) continue;
      const yLow = Math.max(min[1], Math.floor(low));
      const yHigh = Math.min(max[1], Math.ceil(high) - 1);
      if (yLow > yHigh) continue;
      const codes = new Uint8Array(yHigh - yLow + 1);
      const record = { x, z, yLow, codes };
      columns.set(x - min[0] + width * (z - min[2]), record);
      const north = previousRow.get(x) ?? null;
      for (let y = yLow; y <= yHigh; y++) {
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
          if (height) {
            const lo = bottoms[index] - y;
            const hi = tops[index] - y;
            if (hi > 0 && lo < 1) {
              covered += pour(lo, hi, quadrant);
              filled = true;
              surface = Math.min(hi, 1);
              underside = Math.max(lo, 0);
            }
          } else {
            const intervals = samples[index];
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
          }
          upperSide[quadrant] += surface;
          lowerSide[quadrant] += underside;
          if (filled) {
            touched++;
            if (surface >= 1 - 1e-9) reaching++;
            if (underside <= 1e-9) grounded++;
          }
        }
        if (!covered) continue;
        let volume = 0;
        let solid = true;
        for (let index = 0; index < 8; index++) {
          const value = Math.min(1, sums[index] * scale);
          fractions[index] = value;
          volume += value;
          if (value < 1) solid = false;
        }
        if (solid) {
          codes[y - yLow] = 1;
          stats.full++;
          stats.cells++;
          continue;
        }
        // A sliver thinner than minFill would only add noise.
        if (volume <= minFill * 8) continue;
        const preferred = [];
        for (const neighbor of [at(west, y), at(north, y)]) {
          if (neighbor >= SLAB_BOTTOM) preferred.push(neighbor & 0x7f);
        }
        // Material resting on the cell floor shows its top, material hanging from the cell top shows
        // its underside, and a band doing neither, such as a thin shell, shows the side `face` picks.
        const top = [0, 1, 2, 3].map(quadrant => upperSide[quadrant] / quarter);
        const bottom = [0, 1, 2, 3].map(quadrant => lowerSide[quadrant] / quarter);
        const role = grounded === touched ? 'top' : reaching === touched ? 'soffit' : face === 'bottom' ? 'soffit' : 'top';
        let { best } = fitShape(fractions, { slab, stairs, wall, preferred, envelope: { role, top, bottom } });
        if (best === AIR) continue;
        if (best >= WALL_X) best = WALL_POST;
        codes[y - yLow] = best | (role === 'soffit' ? SOFFIT : 0);
        stats.cells++;
        if (best === SLAB_BOTTOM || best === SLAB_TOP) stats.slabs++;
        else if (best >= STAIRS_BEGIN && best < WALL_X) stats.stairs++;
        else if (best === WALL_POST) stats.walls++;
      }
      row.set(x, record);
      west = record;
    }
    previousRow = row;
  }
  return { min, max, width, depth, columns, stats, wall };
}

/** Yields every solid cell of a compiled surface with its shape id. */
export function* emitShapes(compiled) {
  const { columns, width, depth, min } = compiled;
  const wallAt = (x, z, y) => {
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

export function shapeKind(shape) {
  return SHAPES[shape]?.kind ?? 'unknown';
}

export { SOFFIT };
