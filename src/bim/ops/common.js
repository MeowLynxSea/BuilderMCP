// Shared argument handling and plan geometry for build steps.

import { line2D } from '../math.js';
import { isFullCube } from '../materials.js';
import { FULL, SHAPES, SLAB_BOTTOM, SLAB_TOP } from '../shapes.js';
import { compileField, emitShapes } from '../surface.js';

const LIMIT = 1_000_000;
const EMPTY = [];
const HORIZONTAL = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] };
const NAME_OF = { '0,-1': 'north', '1,0': 'east', '0,1': 'south', '-1,0': 'west' };
const ALIASES = { n: 'north', e: 'east', s: 'south', w: 'west' };
export const shown = JSON.stringify;
const TEMPLATE = /^\{\{([^{}]+)\}\}$/;
// Digits, brackets and operators only, as in "0 * 40 + 20" once its templates are filled in.
const ARITHMETIC = /^[\d\s.+\-*/%^()]*[\d)]$/;

export const isTriple = value => Array.isArray(value) && value.length === 3 && value.every(Number.isInteger);
export const isPair = value => Array.isArray(value) && value.length === 2 && value.every(Number.isInteger);

function integer(value, label) {
  if (!Number.isInteger(value) || Math.abs(value) > LIMIT) throw new Error(`${label} must be an integer within ±${LIMIT}, got ${shown(value)}.`);
  return value;
}

export function coordinate(value, label) {
  return integer(value, label);
}

export function cell(value, label = 'position') {
  if (!isTriple(value)) throw new Error(`${label} must be [x, y, z] with three integers, got ${shown(value)}.`);
  return value.map(n => integer(n, label));
}

/** Accepts [x, z] or [x, y, z]; a plan point always comes back as [x, z, y] with y undefined for a pair. */
export function plan(value, label = 'plan point') {
  if (isPair(value)) return [integer(value[0], label), integer(value[1], label), undefined];
  if (isTriple(value)) return [value[0], value[2], value[1]].map(n => integer(n, label));
  throw new Error(`${label} must be [x, z] or [x, y, z], got ${shown(value)}.`);
}

export function planOnly(value, label = 'plan point') {
  if (!isPair(value)) throw new Error(`${label} must be [x, z], got ${shown(value)}.`);
  return value.map(n => integer(n, label));
}

/** A plan point with its Y settled: [[x, z], y], from the third value of a triple, the fallback, or an error. */
export function planAt(value, fallback, label) {
  const [x, z, y] = plan(value, label);
  if (y === undefined && fallback === undefined) throw new Error(`${(label || 'this step').replace(/\bfrom\b|\bto\b|\bat\b/, '') || 'this step'} needs a Y, either as the third value of a plan point or in y.`);
  return [[x, z], y ?? fallback];
}

export function boxOf(from, to, label = 'box') {
  const a = cell(from, `${label} from`);
  const b = cell(to, `${label} to`);
  const min = a.map((n, axis) => Math.min(n, b[axis]));
  const max = a.map((n, axis) => Math.max(n, b[axis]));
  return { min, max, size: min.map((n, axis) => max[axis] - n + 1) };
}

/** Normalises a { from, to } argument into a box. */
export function boxArg(value, label = 'box') {
  if (!value || typeof value !== 'object' || value.from === undefined || value.to === undefined) throw new Error(`${label} needs from and to cells.`);
  return boxOf(value.from, value.to, label);
}

/** Smallest box containing every given box. */
export function unionBox(...boxes) {
  const list = boxes.filter(Boolean);
  if (!list.length) return null;
  const min = [0, 1, 2].map(axis => Math.min(...list.map(box => box.min[axis])));
  const max = [0, 1, 2].map(axis => Math.max(...list.map(box => box.max[axis])));
  return { min, max, size: min.map((value, axis) => max[axis] - value + 1) };
}

export function boxOfPoints(points) {
  if (!points.length) return null;
  return unionBox(...points.map(([x, y, z]) => ({ min: [x, y, z], max: [x, y, z] })));
}

export function* cellsOf({ min, max }) {
  for (let y = min[1]; y <= max[1]; y++) {
    for (let z = min[2]; z <= max[2]; z++) {
      for (let x = min[0]; x <= max[0]; x++) yield [x, y, z];
    }
  }
}

export function direction(value, label = 'facing') {
  const name = ALIASES[value] ?? value;
  if (!HORIZONTAL[name]) throw new Error(`${label} must be north, east, south or west, got ${shown(value)}.`);
  return name;
}

export function nameOfVector([x, z]) {
  return NAME_OF[`${x},${z}`];
}

/** Bounding box over plan cells between two Y values. */
export function boxOver(cells, yLow, yHigh) {
  let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
  for (const entry of cells) {
    const [x, z] = Array.isArray(entry) ? entry : [entry.x, entry.z];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, yLow, minZ], max: [maxX, yHigh, maxZ], size: [maxX - minX + 1, yHigh - yLow + 1, maxZ - minZ + 1] };
}

export function count(value, label, minimum = 1) {
  if (!Number.isInteger(value) || value < minimum) throw new Error(`${label} must be an integer of at least ${minimum}, got ${shown(value)}.`);
  return value;
}

/** Tight bounds of the cells a compiled surface occupies. */
export function extentOf(result) {
  let box = null;
  for (const { x, z, yLow, codes } of result.columns.values()) {
    box = unionBox(box, { min: [x, yLow, z], max: [x, yLow + codes.length - 1, z] });
  }
  return box;
}

/**
 * The value of an argument with its expressions worked out. A string that
 * starts with "=" is an expression; one that holds {{ … }} puts the result of
 * each in its place, or stands for it alone when it is the whole string.
 */
export function expand(ctx, input, variables) {
  if (Array.isArray(input)) return input.map(value => expand(ctx, value, variables));
  if (input && typeof input === 'object') {
    if (typeof input.name === 'string') return input;
    return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, expand(ctx, value, variables)]));
  }
  if (typeof input !== 'string') return input;
  const whole = TEMPLATE.exec(input.trim());
  if (whole) return ctx.evaluate(whole[1].trim(), variables);
  // "= …" and "@…" are expressions, before or after their templates are filled in, and so is a string
  // that is left with nothing but arithmetic, as "{{i}} * 40 + 20" is.
  const expression = text => (/^[\s]*[=@]/.test(text) || ARITHMETIC.test(text)) ? ctx.evaluate(text, variables) : text;
  if (!input.includes('{{')) return expression(input);
  return expression(input.replace(/\{\{([^{}]+)\}\}/g, (_, text) => String(ctx.evaluate(text.trim(), variables))));
}

/** A number from a nested argument: a literal, or a string worked out in the references and variables of the call. */
export function scalarOf(ctx, value, label, variables = {}) {
  const number = expand(ctx, value, variables);
  if (typeof number !== 'number' || !Number.isFinite(number)) throw new Error(`${label} must be a number, got ${shown(value)}.`);
  return number;
}

export function integerOf(ctx, value, label, variables = {}) {
  const number = scalarOf(ctx, value, label, variables);
  if (!Number.isInteger(number)) throw new Error(`${label} must be an integer, got ${shown(value)}.`);
  return number;
}

/** The block names a filter names: one ID, a state, or a list of either, all with their namespace. */
export function namesOf(value, label) {
  const list = Array.isArray(value) ? value : [value];
  if (!list.length || list.some(entry => typeof entry !== 'string' && typeof entry?.name !== 'string')) throw new Error(`${label} must be a block ID or a list of them.`);
  return list.map(entry => (typeof entry === 'string' ? entry : entry.name).replace(/^(?!minecraft:)(?![a-z0-9_.-]+:)/, 'minecraft:'));
}

export const matches = (state, names) => Boolean(state) && names.includes(state.name);

export function fraction(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${label} must be a number from 0 to 1, got ${shown(value)}.`);
  return value;
}

export function positive(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive number, got ${shown(value)}.`);
  return value;
}

/** A footprint is a polygon of plan points, the four bounds of a rectangle [minX, minZ, maxX, maxZ], or its from/to corners. */
export function footprint(args, label = 'footprint') {
  if (args.footprint !== undefined) {
    const flat = Array.isArray(args.footprint) && args.footprint.length === 4 && args.footprint.every(Number.isInteger);
    if (flat) {
      if (args.footprint[0] > args.footprint[2] || args.footprint[1] > args.footprint[3]) throw new Error(`${label} bounds go [minX, minZ, maxX, maxZ].`);
      const [minX, minZ, maxX, maxZ] = args.footprint;
      return [[minX, minZ], [maxX, minZ], [maxX, maxZ], [minX, maxZ]];
    }
    if (!Array.isArray(args.footprint) || args.footprint.length < 3) throw new Error(`${label} needs at least three [x, z] points.`);
    return args.footprint.map((point, index) => planOnly(point, `${label} point ${index + 1}`));
  }
  if (args.from !== undefined || args.to !== undefined) {
    if (args.from === undefined || args.to === undefined) throw new Error(`${label} needs both from and to, or a polygon of [x, z] points.`);
    return rectangle(planOnly(args.from, `${label} from`), planOnly(args.to, `${label} to`));
  }
  throw new Error(`${label} needs from and to, or a polygon of [x, z] points.`);
}

export function rectangle([ax, az], [bx, bz]) {
  const [minX, maxX] = [Math.min(ax, bx), Math.max(ax, bx)];
  const [minZ, maxZ] = [Math.min(az, bz), Math.max(az, bz)];
  return [[minX, minZ], [maxX, minZ], [maxX, maxZ], [minX, maxZ]];
}

export function pointBounds(points) {
  const xs = points.map(([x]) => x);
  const zs = points.map(point => point.at(-1));
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
}

/**
 * Cells of a footprint: those inside the polygon, boundary included. Vertices
 * name cells, so the outline runs through their centres and the corner cells
 * count, as they do for the walls that follow the same points.
 */
export function fillPolygon(points) {
  const { minX, maxX, minZ, maxZ } = pointBounds(points);
  const onEdge = (ax, az, bx, bz, x, z) => Math.abs((bx - ax) * (z - az) - (bz - az) * (x - ax)) < 1e-9 &&
    x >= Math.min(ax, bx) - 1e-9 && x <= Math.max(ax, bx) + 1e-9 && z >= Math.min(az, bz) - 1e-9 && z <= Math.max(az, bz) + 1e-9;
  const inside = (x, z) => {
    let count = 0;
    for (let index = 0; index < points.length; index++) {
      const [ax, az] = points[index];
      const [bx, bz] = points[(index + 1) % points.length];
      if (onEdge(ax, az, bx, bz, x, z)) return true;
      if ((az > z) !== (bz > z) && x < ax + (z - az) / (bz - az) * (bx - ax)) count++;
    }
    return count % 2 === 1;
  };
  const cells = [];
  for (let z = minZ; z <= maxZ; z++) for (let x = minX; x <= maxX; x++) if (inside(x, z)) cells.push([x, z]);
  return cells;
}

/**
 * Cells of a wall segment with their distance from the start cell, ordered
 * along the wall. Axis-aligned segments grow by exact bands toward the right
 * of from→to; diagonal segments grow approximately in every direction.
 */
export function wallRun(from, to, thickness = 1) {
  const [ax, az] = from;
  const [bx, bz] = to;
  const dx = bx - ax; const dz = bz - az;
  const length = Math.hypot(dx, dz);
  const along = (x, z) => Math.round(((x - ax) * dx + (z - az) * dz) / (length || 1));
  const cells = new Map();
  const add = (x, z) => {
    if (Math.abs(x) <= LIMIT && Math.abs(z) <= LIMIT) cells.set(`${x},${z}`, { x, z, along: along(x, z) });
  };
  if (dx === 0 || dz === 0) {
    const low = -Math.floor(thickness / 2);
    for (let step = 0; step <= length; step++) {
      for (let band = low; band < low + thickness; band++) add(dx === 0 ? ax + band : ax + Math.sign(dx) * step, dz === 0 ? az + band : az + Math.sign(dz) * step);
    }
  } else {
    const reach = Math.ceil(thickness / 2) + 1;
    const limit = thickness === 1 ? 0.5 : thickness / 2 + 0.2;
    for (let z = Math.min(az, bz) - reach; z <= Math.max(az, bz) + reach; z++) {
      for (let x = Math.min(ax, bx) - reach; x <= Math.max(ax, bx) + reach; x++) {
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (length * length)));
        if (Math.hypot(x - (ax + t * dx), z - (az + t * dz)) < limit) add(x, z);
      }
    }
  }
  return [...cells.values()].sort((left, right) => left.along - right.along || left.z - right.z || left.x - right.x);
}

/**
 * The stretches a band or railing follows and, for each, the ways out of it:
 * from→to alone, or the outline of a footprint, where out leads away from the
 * inside. An overhang cell lies `base + step` cells out along the way, counted
 * from the line of an axis-aligned stretch and from each cell of a sloped one.
 */
export function lineRuns(args, label = 'band') {
  const thickness = count(args.thickness ?? 1, `${label} thickness`);
  const low = -Math.floor(thickness / 2);
  if (args.footprint === undefined) {
    if (args.from === undefined || args.to === undefined) throw new Error(`${label} needs from and to, or a footprint to run round.`);
    const [from, y] = planAt(args.from, args.y, `${label} from`);
    const [to] = planAt(args.to, y, `${label} to`);
    const [dx, dz] = [Math.sign(to[0] - from[0]), Math.sign(to[1] - from[1])];
    const sides = args.side === 'both' ? ['right', 'left'] : [args.side ?? 'right'];
    // Right of from→to, and left of it for both. A sloped line has no side a stair could face.
    const axis = Boolean(dx) !== Boolean(dz);
    const outward = axis ? sides.map(side => ({ x: side === 'right' ? -dz : dz, z: side === 'right' ? dx : -dx, base: side === 'right' ? low + thickness - 1 : -low })) : [];
    return { y, ring: false, thickness, segments: [{ from, axis, cells: wallRun(from, to, thickness), outward }], corners: [] };
  }
  const points = footprint(args, label);
  const y = args.y ?? (isTriple(args.from) ? args.from[1] : undefined);
  if (y === undefined) throw new Error(`${label} needs a Y, in y or as the third value of from.`);
  const inside = new Set(fillPolygon(points).map(([x, z]) => `${x},${z}`));
  const segments = points.map((from, index) => {
    const to = points[(index + 1) % points.length];
    const [dx, dz] = [to[0] - from[0], to[1] - from[1]];
    const length = Math.hypot(dx, dz);
    const right = [-dz / (length || 1), dx / (length || 1)];
    // The side whose cells leave the footprint is the outside.
    const [mx, mz] = [from[0] + dx / 2 + 0.5, from[1] + dz / 2 + 0.5];
    const flip = inside.has(`${Math.floor(mx + right[0] * 1.5)},${Math.floor(mz + right[1] * 1.5)}`) ? -1 : 1;
    // Stairs face one way, so a sloped edge overhangs along its nearer axis.
    const alongX = Math.abs(right[0]) >= Math.abs(right[1]);
    const outward = length ? [{ x: alongX ? Math.sign(right[0]) * flip : 0, z: alongX ? 0 : Math.sign(right[1]) * flip, base: low + thickness - 1 }] : [];
    return { from, axis: Boolean(!dx || !dz), cells: wallRun(from, to, thickness), outward };
  });
  // Where two stretches meet, cells lie beyond both. They take the facing of the longer stretch.
  const corners = [];
  segments.forEach((segment, index) => {
    const before = segments[(index + segments.length - 1) % segments.length];
    const [first, second] = [before.outward[0], segment.outward[0]];
    if (!first || !second || (first.x === second.x && first.z === second.z)) return;
    corners.push({ x: points[index][0], z: points[index][1], first, second, away: before.cells.length >= segment.cells.length ? first : second });
  });
  return { y, ring: true, thickness, segments, corners };
}

/** The fence, wall or pane block a railing is made of, from a block or a family such as oak_planks. */
export function railMaterial(ctx, material, label = 'railing material') {
  const family = ctx.materials.shapeStates(material).family;
  const split = family.base.indexOf(':') + 1;
  const name = [family.fence, family.wall, family.base, `${family.base.slice(0, split)}${family.base.slice(split)}_pane`].find(candidate => candidate && ctx.materials.has(candidate));
  if (!name) throw new Error(`${label}: give a fence, wall or pane block, or a family that has one.`);
  return name;
}
/** Two readings of a column, each a flat sorted list of intervals, as one reading: what either of them fills. */
function united(first, second) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i + 1 < first.length || j + 1 < second.length) {
    const ofFirst = j + 1 >= second.length || (i + 1 < first.length && first[i] <= second[j]);
    const runs = ofFirst ? first : second;
    let top = runs[ofFirst ? i + 1 : j + 1];
    out.push(runs[ofFirst ? i : j], top);
    if (ofFirst) i += 2;
    else j += 2;
    // What follows in either reading and comes to lie over this interval is part of it.
    for (;;) {
      if (i + 1 < first.length && first[i] <= top) { top = Math.max(top, first[i + 1]); i += 2; }
      else if (j + 1 < second.length && second[j] <= top) { top = Math.max(top, second[j + 1]); j += 2; }
      else break;
    }
    out[out.length - 1] = top;
  }
  return out;
}

/**
 * What stands of a shell's material where the shell is laid, as part of the shell's field.
 *
 * A shell laid over a shell of its material standing there, a transept roof over a nave roof, would
 * write its own shapes over the standing blocks where the two cross, each fitted to its shell alone,
 * and open both. The compiler fits them as one surface, using standing blocks of the same material
 * family inside the bounds and partial blocks one column beyond them. Including that ring lets the
 * compiler account for stairs that turn beside the new blocks.
 *
 * Returns null when nothing of the material stands there, and otherwise the field, which reads the
 * standing blocks over the given one, and the standing blocks by cell.
 */
function standingOf(ctx, shapes, field) {
  const { min, max } = field.bounds;
  const names = new Map([[shapes.states[FULL].name, FULL], [shapes.family.stairs, 'stairs'], [shapes.family.slab, 'slab']]);
  const shapeOf = state => {
    const kind = names.get(state.name);
    if (kind === FULL) return isFullCube(state) ? FULL : null;
    const { half, facing, shape, type } = state.properties ?? {};
    if (kind === 'stairs') return SHAPES.find(entry => entry.kind === 'stairs' && entry.half === half && entry.facing === facing && entry.shape === shape)?.id ?? null;
    if (kind === 'slab') return type === 'bottom' ? SLAB_BOTTOM : type === 'top' ? SLAB_TOP : type === 'double' ? FULL : null;
    return null;
  };
  const kept = new Map();
  for (const [x, y, z, state] of ctx.view.inBox([min[0] - 1, min[1], min[2] - 1], [max[0] + 1, max[1], max[2] + 1])) {
    const shape = state ? shapeOf(state) : null;
    const inside = x >= min[0] && x <= max[0] && z >= min[2] && z <= max[2];
    if (shape !== null && (inside || shape !== FULL)) kept.set(`${x},${y},${z}`, { pos: [x, y, z], state, shape });
  }
  if (!kept.size) return null;
  const low = [...min];
  const high = [...max];
  for (const { pos: [x, y, z] } of kept.values()) {
    low[0] = Math.min(low[0], x);
    low[1] = Math.min(low[1], y);
    low[2] = Math.min(low[2], z);
    high[0] = Math.max(high[0], x);
    high[1] = Math.max(high[1], y + 1);
    high[2] = Math.max(high[2], z);
  }
  // What each block taken in fills, by cell and by the quarter-column of the cell, as flat sorted intervals.
  const depth = high[2] - low[2] + 1;
  const columns = new Array((high[0] - low[0] + 1) * depth);
  for (const { pos: [x, y, z], shape } of kept.values()) {
    const index = (x - low[0]) * depth + (z - low[2]);
    const quarters = columns[index] ?? (columns[index] = [[], [], [], []]);
    for (let sub = 0; sub < 8; sub++) {
      if ((SHAPES[shape].mask >> sub) & 1) quarters[sub & 3].push([y + (sub >> 2) / 2, y + (sub >> 2) / 2 + 0.5]);
    }
  }
  for (const quarters of columns) {
    if (quarters) for (const [index, spans] of quarters.entries()) quarters[index] = spans.sort((left, right) => left[0] - right[0]).flat();
  }
  // A reading of the shell's, with what stands there laid over it.
  const lay = (reading, px, pz) => {
    const x = Math.floor(px);
    const z = Math.floor(pz);
    // The shell's own reading holds within its bounds; round them the field is what stands there, for a field
    // runs on past its footprint along a ridge, and is cut to its bounds alone.
    const base = x >= min[0] && x <= max[0] && z >= min[2] && z <= max[2] ? reading(px, pz) : EMPTY;
    if (x < low[0] || x > high[0] || z < low[2] || z > high[2]) return base;
    const quarters = columns[(x - low[0]) * depth + (z - low[2])];
    if (!quarters) return base;
    const spans = quarters[(px - x >= 0.5 ? 1 : 0) | (pz - z >= 0.5 ? 2 : 0)];
    return spans.length ? united(base, spans) : base;
  };
  return {
    kept,
    field: {
      bounds: { min: low, max: high },
      room: field.room,
      column: (px, pz) => lay(field.column, px, pz),
      own: field.own ? (px, pz) => field.own(px, pz) === null ? null : lay(field.own, px, pz) : undefined,
    },
  };
}

/**
 * Compiles a continuous field for one material family. The result's emit
 * writes the fitted vanilla shapes: full blocks, slabs, stairs or walls.
 *
 * A shell joins what stands of its material where it is laid, as standingOf
 * reads it; a solid body has no seams, and writes over what stands as before.
 * join in the options turns that off or on.
 */
export function compiled(ctx, input, field, options = {}) {
  const shapes = ctx.materials.shapeStates(input);
  const standing = (options.join ?? options.shell ?? true) && field.column ? standingOf(ctx, shapes, field) : null;
  const result = compileField(standing ? standing.field : field, { slab: shapes.slab, stairs: shapes.stairs, ...options });
  const soffit = options.soffit ? ctx.materials.shapeStates(options.soffit) : shapes;
  const state = ({ shape, soffit: under }) => {
    const family = under ? soffit : shapes;
    return family.states[shape] ?? family.states[FULL];
  };
  return {
    result,
    box: extentOf(result),
    state,
    emit({ put }) {
      for (const entry of emitShapes(result)) {
        const [x, y, z] = entry.pos;
        const block = standing?.kept.get(`${x},${y},${z}`);
        put(x, y, z, block?.shape === entry.shape ? block.state : state(entry));
      }
    },
  };
}

export { HORIZONTAL, LIMIT, line2D };
