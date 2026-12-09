// Shared argument handling and plan geometry for build steps.

import { line2D } from '../math.ts';
import { isFullCube } from '../materials.ts';
import { FULL, SHAPES, SLAB_BOTTOM, SLAB_TOP } from '../shapes.ts';
import { compileField, emitShapes } from '../surface.ts';
import type { BlockState, Box, CompiledSurface, Ctx, Facing, StateSpec, StepArgs, SurfaceField, Variables } from '../types.ts';

const LIMIT = 1_000_000;
const EMPTY: number[] = [];
const HORIZONTAL: Record<Facing, [number, number]> = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] };
const NAME_OF: Record<string, string> = { '0,-1': 'north', '1,0': 'east', '0,1': 'south', '-1,0': 'west' };
const ALIASES: Record<string, Facing> = { n: 'north', e: 'east', s: 'south', w: 'west' };
export const shown = (value: unknown): string => JSON.stringify(value);

/**
 * How a material argument is described to MCP clients. A mix is drawn per cell,
 * so the warning belongs here: a surface of mixed blocks comes out speckled.
 */
export const MATERIAL_DESCRIPTION = 'Block ID, state object, list of them, or a { block: weight } mix. A mix is drawn per cell, so a surface of mixed blocks comes out speckled and blotchy, not clean: give one block for a plain surface, and keep a mix for accents or for blocks that are clearly different from each other.';
const TEMPLATE = /^\{\{([^{}]+)\}\}$/;
// Digits, brackets and operators only, as in "0 * 40 + 20" once its templates are filled in.
const ARITHMETIC = /^[\d\s.+\-*/%^()]*[\d)]$/;

export const isTriple = (value: unknown): value is number[] => Array.isArray(value) && value.length === 3 && value.every(Number.isInteger);
export const isPair = (value: unknown): value is number[] => Array.isArray(value) && value.length === 2 && value.every(Number.isInteger);

function integer(value: number, label: string) {
  if (!Number.isInteger(value) || Math.abs(value) > LIMIT) throw new Error(`${label} must be an integer within ±${LIMIT}, got ${shown(value)}.`);
  return value;
}

export function coordinate(value: number, label: string) {
  return integer(value, label);
}

export function cell(value: unknown, label = 'position'): number[] {
  if (!isTriple(value)) throw new Error(`${label} must be [x, y, z] with three integers, got ${shown(value)}.`);
  return value.map(n => integer(n, label));
}

/**
 * A point that may sit between cells: three finite numbers, whole or not. A whole
 * coordinate names a cell; a fractional one lies between cells, so the centre of an
 * even-width run (1.5, halfway between cells 1 and 2) can be named exactly. The step
 * that takes it rounds each sample to the nearest cell when it lays the blocks.
 */
export function point(value: unknown, label = 'point'): number[] {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(n => typeof n === 'number' && Number.isFinite(n))) {
    throw new Error(`${label} must be [x, y, z] with three numbers, got ${shown(value)}.`);
  }
  for (const n of value) if (Math.abs(n) > LIMIT) throw new Error(`${label} must be within ±${LIMIT}, got ${shown(value)}.`);
  return [...(value as number[])];
}

/** Accepts [x, z] or [x, y, z]; a plan point always comes back as [x, z, y] with y undefined for a pair. */
export function plan(value: unknown, label = 'plan point'): [number, number, number | undefined] {
  if (isPair(value)) return [integer(value[0], label), integer(value[1], label), undefined];
  if (isTriple(value)) {
    const [x, y, z] = value;
    return [integer(x, label), integer(z, label), integer(y, label)];
  }
  throw new Error(`${label} must be [x, z] or [x, y, z], got ${shown(value)}.`);
}

export function planOnly(value: unknown, label = 'plan point'): number[] {
  if (!isPair(value)) throw new Error(`${label} must be [x, z], got ${shown(value)}.`);
  return value.map(n => integer(n, label));
}

/** A plan point with its Y settled: [[x, z], y], from the third value of a triple, the fallback, or an error. */
export function planAt(value: unknown, fallback: number | undefined, label?: string): [[number, number], number] {
  const [x, z, y] = plan(value, label);
  if (y === undefined) {
    if (fallback === undefined) throw new Error(`${(label || 'this step').replace(/\bfrom\b|\bto\b|\bat\b/, '') || 'this step'} needs a Y, either as the third value of a plan point or in y.`);
    return [[x, z], fallback];
  }
  return [[x, z], y];
}

/** Two corners of a box, without its size. */
export interface Corner {
  min: number[];
  max: number[];
}

export function boxOf(from: unknown, to: unknown, label = 'box'): Box {
  const a = cell(from, `${label} from`);
  const b = cell(to, `${label} to`);
  const min = a.map((n, axis) => Math.min(n, b[axis]));
  const max = a.map((n, axis) => Math.max(n, b[axis]));
  return { min, max, size: min.map((n, axis) => max[axis] - n + 1) };
}

/** Normalises a { from, to } argument into a box. */
export function boxArg(value: unknown, label = 'box'): Box {
  const given = value as { from?: unknown; to?: unknown } | null;
  if (!given || typeof given !== 'object' || given.from === undefined || given.to === undefined) throw new Error(`${label} needs from and to cells.`);
  return boxOf(given.from, given.to, label);
}

/** Smallest box containing every given box. */
export function unionBox(...boxes: (Corner | null | undefined)[]): Box | null {
  const list = boxes.filter(Boolean) as Corner[];
  if (!list.length) return null;
  const min = [0, 1, 2].map(axis => Math.min(...list.map(box => box.min[axis])));
  const max = [0, 1, 2].map(axis => Math.max(...list.map(box => box.max[axis])));
  return { min, max, size: min.map((value, axis) => max[axis] - value + 1) };
}

export function boxOfPoints(points: number[][]): Box | null {
  if (!points.length) return null;
  return unionBox(...points.map(([x, y, z]) => ({ min: [x, y, z], max: [x, y, z] })));
}

export function* cellsOf({ min, max }: { min: number[]; max: number[] }): Generator<number[]> {
  for (let y = min[1]; y <= max[1]; y++) {
    for (let z = min[2]; z <= max[2]; z++) {
      for (let x = min[0]; x <= max[0]; x++) yield [x, y, z];
    }
  }
}

export function direction(value: string, label = 'facing'): Facing {
  // The names are looked up in the tables as they are, so a name that is not
  // a key of one reads as it always did.
  const name = (ALIASES as Record<string, Facing | undefined>)[value] ?? value;
  if (!(HORIZONTAL as Record<string, [number, number] | undefined>)[name]) throw new Error(`${label} must be north, east, south or west, got ${shown(value)}.`);
  return name as Facing;
}

export function nameOfVector([x, z]: number[]) {
  return NAME_OF[`${x},${z}`];
}

/** A cell of a wall run, with how far along the wall it lies. */
export interface WallCell {
  x: number;
  z: number;
  along: number;
}

/** Bounding box over plan cells between two Y values. */
export function boxOver(cells: (number[] | { x: number; z: number })[], yLow: number, yHigh: number): Box {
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

export function count(value: number, label: string, minimum = 1) {
  if (!Number.isInteger(value) || value < minimum) throw new Error(`${label} must be an integer of at least ${minimum}, got ${shown(value)}.`);
  return value;
}

/** Tight bounds of the cells a compiled surface occupies. */
export function extentOf(result: CompiledSurface): Box | null {
  let box: Box | null = null;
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
export function expand(ctx: Ctx, input: unknown, variables: Variables): unknown {
  if (Array.isArray(input)) return input.map(value => expand(ctx, value, variables));
  if (input && typeof input === 'object') {
    if (typeof (input as { name?: unknown }).name === 'string') return input;
    return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, expand(ctx, value, variables)]));
  }
  if (typeof input !== 'string') return input;
  const whole = TEMPLATE.exec(input.trim());
  if (whole) return ctx.evaluate(whole[1].trim(), variables);
  // "= …" and "@…" are expressions, before or after their templates are filled in, and so is a string
  // that is left with nothing but arithmetic, as "{{i}} * 40 + 20" is.
  const expression = (text: string): unknown => (/^[\s]*[=@]/.test(text) || ARITHMETIC.test(text)) ? ctx.evaluate(text, variables) : text;
  if (!input.includes('{{')) return expression(input);
  return expression(input.replace(/\{\{([^{}]+)\}\}/g, (_, text) => String(ctx.evaluate(text.trim(), variables))));
}

/**
 * Expands `{{param}}` templates inside a material argument (string, state spec,
 * list, or `{ block: weight }` mix) while leaving literal block names intact.
 */
export function expandMaterial(ctx: Ctx, input: unknown, variables: Variables): unknown {
  if (typeof input === 'string') {
    const whole = TEMPLATE.exec(input.trim());
    if (whole) return ctx.evaluate(whole[1].trim(), variables);
    if (input.includes('{{')) {
      return input.replace(/\{\{([^{}]+)\}\}/g, (_, text) => String(ctx.evaluate(text.trim(), variables)));
    }
    return input;
  }
  if (Array.isArray(input)) return input.map(item => expandMaterial(ctx, item, variables));
  if (input && typeof input === 'object') {
    const record = input as Record<string, unknown>;
    if (typeof record.name === 'string') {
      const name = expandMaterial(ctx, record.name, variables);
      const properties = record.properties && typeof record.properties === 'object' && !Array.isArray(record.properties)
        ? Object.fromEntries(Object.entries(record.properties as Record<string, unknown>).map(([k, v]) => [k, expandMaterial(ctx, v, variables)]))
        : record.properties;
      return properties === undefined ? { name } : { name, properties };
    }
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      const resolvedKey = String(expandMaterial(ctx, key, variables));
      const resolvedVal = typeof value === 'string' ? expand(ctx, value, variables) : value;
      out[resolvedKey] = resolvedVal;
    }
    return out;
  }
  return input;
}

/** A number from a nested argument: a literal, or a string worked out in the references and variables of the call. */
export function scalarOf(ctx: Ctx, value: unknown, label: string, variables: Variables = {}) {
  const number = expand(ctx, value, variables);
  if (typeof number !== 'number' || !Number.isFinite(number)) throw new Error(`${label} must be a number, got ${shown(value)}.`);
  return number;
}

export function integerOf(ctx: Ctx, value: unknown, label: string, variables: Variables = {}) {
  const number = scalarOf(ctx, value, label, variables);
  if (!Number.isInteger(number)) throw new Error(`${label} must be an integer, got ${shown(value)}.`);
  return number;
}

/** The block names a filter names: one ID, a state, or a list of either, all with their namespace. */
export function namesOf(value: unknown, label: string): string[] {
  const list = Array.isArray(value) ? value : [value];
  if (!list.length || list.some(entry => typeof entry !== 'string' && typeof (entry as { name?: unknown })?.name !== 'string')) throw new Error(`${label} must be a block ID or a list of them.`);
  return list.map(entry => (typeof entry === 'string' ? entry : (entry as StateSpec).name).replace(/^(?!minecraft:)(?![a-z0-9_.-]+:)/, 'minecraft:'));
}

export const matches = (state: BlockState | null | undefined, names: string[]): boolean => Boolean(state) && names.includes(state!.name);

export function fraction(value: number, label: string) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${label} must be a number from 0 to 1, got ${shown(value)}.`);
  return value;
}

export function positive(value: number, label: string) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive number, got ${shown(value)}.`);
  return value;
}

/** A footprint is a polygon of plan points, the four bounds of a rectangle [minX, minZ, maxX, maxZ], or its from/to corners. */
export function footprint(args: StepArgs, label = 'footprint'): number[][] {
  const given = args.footprint as unknown;
  if (given !== undefined) {
    const flat = Array.isArray(given) && given.length === 4 && given.every(Number.isInteger);
    if (flat) {
      const [minX, minZ, maxX, maxZ] = given as number[];
      if (minX > maxX || minZ > maxZ) throw new Error(`${label} bounds go [minX, minZ, maxX, maxZ].`);
      return [[minX, minZ], [maxX, minZ], [maxX, maxZ], [minX, maxZ]];
    }
    if (!Array.isArray(given) || given.length < 3) throw new Error(`${label} needs at least three [x, z] points.`);
    return given.map((entry, index) => planOnly(entry, `${label} point ${index + 1}`));
  }
  if (args.from !== undefined || args.to !== undefined) {
    if (args.from === undefined || args.to === undefined) throw new Error(`${label} needs both from and to, or a polygon of [x, z] points.`);
    return rectangle(planOnly(args.from, `${label} from`), planOnly(args.to, `${label} to`));
  }
  throw new Error(`${label} needs from and to, or a polygon of [x, z] points.`);
}

export function rectangle([ax, az]: number[], [bx, bz]: number[]): number[][] {
  const [minX, maxX] = [Math.min(ax, bx), Math.max(ax, bx)];
  const [minZ, maxZ] = [Math.min(az, bz), Math.max(az, bz)];
  return [[minX, minZ], [maxX, minZ], [maxX, maxZ], [minX, maxZ]];
}

export function pointBounds(points: number[][]) {
  const xs = points.map(([x]) => x);
  const zs = points.map(entry => entry[entry.length - 1]);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
}

/**
 * Cells of a footprint: those inside the polygon, boundary included. Vertices
 * name cells, so the outline runs through their centres and the corner cells
 * count, as they do for the walls that follow the same points.
 */
export function fillPolygon(points: number[][]): number[][] {
  const { minX, maxX, minZ, maxZ } = pointBounds(points);
  const onEdge = (ax: number, az: number, bx: number, bz: number, x: number, z: number) => Math.abs((bx - ax) * (z - az) - (bz - az) * (x - ax)) < 1e-9 &&
    x >= Math.min(ax, bx) - 1e-9 && x <= Math.max(ax, bx) + 1e-9 && z >= Math.min(az, bz) - 1e-9 && z <= Math.max(az, bz) + 1e-9;
  const inside = (x: number, z: number) => {
    let count = 0;
    for (let index = 0; index < points.length; index++) {
      const [ax, az] = points[index];
      const [bx, bz] = points[(index + 1) % points.length];
      if (onEdge(ax, az, bx, bz, x, z)) return true;
      if ((az > z) !== (bz > z) && x < ax + (z - az) / (bz - az) * (bx - ax)) count++;
    }
    return count % 2 === 1;
  };
  const cells: number[][] = [];
  for (let z = minZ; z <= maxZ; z++) for (let x = minX; x <= maxX; x++) if (inside(x, z)) cells.push([x, z]);
  return cells;
}

/**
 * Cells of a wall segment with their distance from the start cell, ordered
 * along the wall. Axis-aligned segments grow by exact bands toward the right
 * of from→to; diagonal segments grow approximately in every direction.
 */
export function wallRun(from: number[], to: number[], thickness = 1): WallCell[] {
  const [ax, az] = from;
  const [bx, bz] = to;
  const dx = bx - ax; const dz = bz - az;
  const length = Math.hypot(dx, dz);
  const along = (x: number, z: number) => Math.round(((x - ax) * dx + (z - az) * dz) / (length || 1));
  const cells = new Map<string, WallCell>();
  const add = (x: number, z: number) => {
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

/** The way out of a stretch of a band: a cell out along it, and how far. */
export interface Outward {
  x: number;
  z: number;
  base: number;
}

/** One stretch a band or railing follows. */
export interface LineSegment {
  from: number[];
  axis: boolean;
  cells: WallCell[];
  outward: Outward[];
}

/** Where two stretches meet, and the ways out of it. */
export interface LineCorner {
  x: number;
  z: number;
  first: Outward;
  second: Outward;
  away: Outward;
}

/** The stretches a band or railing follows, and the ways out of them. */
export interface LineRuns {
  y: number;
  ring: boolean;
  thickness: number;
  segments: LineSegment[];
  corners: LineCorner[];
}

/**
 * The stretches a band or railing follows and, for each, the ways out of it:
 * from→to alone, or the outline of a footprint, where out leads away from the
 * inside. An overhang cell lies `base + step` cells out along the way, counted
 * from the line of an axis-aligned stretch and from each cell of a sloped one.
 */
export function lineRuns(args: StepArgs, label = 'band'): LineRuns {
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
  const corners: LineCorner[] = [];
  segments.forEach((segment, index) => {
    const before = segments[(index + segments.length - 1) % segments.length];
    const [first, second] = [before.outward[0], segment.outward[0]];
    if (!first || !second || (first.x === second.x && first.z === second.z)) return;
    corners.push({ x: points[index][0], z: points[index][1], first, second, away: before.cells.length >= segment.cells.length ? first : second });
  });
  return { y, ring: true, thickness, segments, corners };
}

/** The fence, wall or pane block a railing is made of, from a block or a family such as oak_planks. */
export function railMaterial(ctx: Ctx, material: string | StateSpec, label = 'railing material') {
  const family = ctx.materials.shapeStates(material).family;
  const split = family.base.indexOf(':') + 1;
  const name = [family.fence, family.wall, family.base, `${family.base.slice(0, split)}${family.base.slice(split)}_pane`].find(candidate => candidate && ctx.materials.has(candidate));
  if (name) return name;
  // A block the catalog does not have is taken as it was named, so a dry run
  // carries on and names it at the end.
  if (!ctx.materials.has(family.base)) return family.base;
  throw new Error(`${label}: give a fence, wall or pane block, or a family that has one.`);
}
/** Two readings of a column, each a flat sorted list of intervals, as one reading: what either of them fills. */
function united(first: number[], second: number[]): number[] {
  const out: number[] = [];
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
function standingOf(ctx: Ctx, shapes: ReturnType<Ctx['materials']['shapeStates']>, field: SurfaceField) {
  const { min, max } = field.bounds;
  const names = new Map<string | null, number | string>([[shapes.states[FULL]!.name, FULL], [shapes.family.stairs, 'stairs'], [shapes.family.slab, 'slab']]);
  const shapeOf = (state: BlockState | null) => {
    if (!state) return null;
    const kind = names.get(state.name);
    if (kind === FULL) return isFullCube(state) ? FULL : null;
    const { half, facing, shape, type } = state.properties ?? {};
    if (kind === 'stairs') return SHAPES.find(entry => entry.kind === 'stairs' && entry.half === half && entry.facing === facing && entry.shape === shape)?.id ?? null;
    if (kind === 'slab') return type === 'bottom' ? SLAB_BOTTOM : type === 'top' ? SLAB_TOP : type === 'double' ? FULL : null;
    return null;
  };
  const kept = new Map<string, { pos: number[]; state: BlockState | null; shape: number }>();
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
  /** The spans of a quarter-column: pairs of bounds before they are sorted and flattened, flat bounds after. */
  type Quarter = number[] | number[][];
  const columns: (Quarter[] | undefined)[] = new Array((high[0] - low[0] + 1) * depth);
  for (const { pos: [x, y, z], shape } of kept.values()) {
    const index = (x - low[0]) * depth + (z - low[2]);
    const quarters = columns[index] ?? (columns[index] = [[], [], [], []]);
    for (let sub = 0; sub < 8; sub++) {
      if ((SHAPES[shape].mask >> sub) & 1) (quarters[sub & 3] as number[][]).push([y + (sub >> 2) / 2, y + (sub >> 2) / 2 + 0.5]);
    }
  }
  for (const quarters of columns) {
    if (quarters) for (const [index, spans] of quarters.entries()) quarters[index] = (spans as number[][]).sort((left, right) => left[0] - right[0]).flat();
  }
  // A reading of the shell's, with what stands there laid over it.
  const lay = (reading: (px: number, pz: number) => number[], px: number, pz: number) => {
    const x = Math.floor(px);
    const z = Math.floor(pz);
    // The shell's own reading holds within its bounds; round them the field is what stands there, for a field
    // runs on past its footprint along a ridge, and is cut to its bounds alone.
    const base = x >= min[0] && x <= max[0] && z >= min[2] && z <= max[2] ? reading(px, pz) : EMPTY;
    if (x < low[0] || x > high[0] || z < low[2] || z > high[2]) return base;
    const quarters = columns[(x - low[0]) * depth + (z - low[2])];
    if (!quarters) return base;
    const spans = quarters[(px - x >= 0.5 ? 1 : 0) | (pz - z >= 0.5 ? 2 : 0)];
    return spans.length ? united(base, spans as number[]) : base;
  };
  return {
    kept,
    field: {
      bounds: { min: low, max: high },
      room: field.room,
      column: (px: number, pz: number) => lay(field.column as (px: number, pz: number) => number[], px, pz),
      own: field.own ? (px: number, pz: number) => field.own!(px, pz) === null ? null : lay(field.own as (px: number, pz: number) => number[], px, pz) : undefined,
    },
  };
}

/** The options a shell may be compiled with. */
export interface CompiledOptions {
  join?: boolean;
  shell?: boolean;
  soffit?: string | StateSpec;
  slab?: boolean;
  stairs?: boolean;
  wall?: boolean;
  face?: 'top' | 'bottom';
}

/** What a compiled shell holds: the surface, its bounds, and the states it writes. */
export interface Compiled {
  result: CompiledSurface;
  box: Box | null;
  state(entry: { shape: number; soffit: boolean }): BlockState | null;
  emit(emit: { put(x: number, y: number, z: number, state: BlockState | null): void }): void;
}

/**
 * Compiles a continuous field for one material family. The result's emit
 * writes the fitted vanilla shapes: full blocks, slabs, stairs or walls.
 *
 * A shell joins what stands of its material where it is laid, as standingOf
 * reads it; a solid body has no seams, and writes over what stands as before.
 * join in the options turns that off or on.
 */
export function compiled(ctx: Ctx, input: string | StateSpec, field: SurfaceField, options: CompiledOptions = {}): Compiled {
  const shapes = ctx.materials.shapeStates(input);
  const standing = (options.join ?? options.shell ?? true) && field.column ? standingOf(ctx, shapes, field) : null;
  const result = compileField(standing ? standing.field : field, { slab: shapes.slab, stairs: shapes.stairs, ...options });
  const soffit = options.soffit ? ctx.materials.shapeStates(options.soffit) : shapes;
  const state = ({ shape, soffit: under }: { shape: number; soffit: boolean }) => {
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
