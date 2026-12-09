// Form steps. Roofs, domes, vaults, ramps and curved solids go through the
// surface compiler, which turns their continuous geometry into stairs, slabs
// and full blocks. Arches, towers, primitives, custom surfaces and curves
// complete the vocabulary.

import { clamp, lerp, sampleCurve } from '../math.ts';
import { FULL, SLAB_BOTTOM } from '../shapes.ts';
import { compileField, emitShapes } from '../surface.ts';
import { picker } from '../materials.ts';
import { boxOfPoints, boxOver, cell, compiled, coordinate, count, direction, extentOf, footprint, HORIZONTAL, MATERIAL_DESCRIPTION, planAt, point, pointBounds, positive, railMaterial, unionBox } from './common.ts';
import type { Compiled, CompiledOptions } from './common.ts';
import type { BlockState, EmittedShape, Step, StepArgs, SurfaceField } from '../types.ts';

/** The options `compiled` takes; it forwards `detail` to the surface compiler, which CompiledOptions leaves out. */
type ShellOptions = CompiledOptions & { detail?: number };

/** The per-cell material picker that `picker` returns. */
type Picker = (x: number, y: number, z: number) => BlockState;

/** Distance in cells from a plan point to a form's surface. */
type PlanDistance = (px: number, pz: number) => number;

const LEVEL = { type: 'scalar', description: 'Y of the lowest row. "@level:NAME" refers to a named level.' };
const MATERIAL = { type: 'material', description: MATERIAL_DESCRIPTION };
const DETAIL = { type: '2|4|6', default: '4', description: 'Samples per block edge for the surface compiler. 6 is smoother and slower.' };
const THICKNESS = { type: 'scalar', default: 1, description: 'Thickness of the shell in blocks, measured across the surface.' };
const detailOf = (args: StepArgs) => Number(args.detail ?? 4);

/**
 * Vertical sections through a shell that follows a profile in the (across,
 * height) plane. `profile` is a polyline of [across, y]; the line at `across`
 * gets every stretch within half the thickness of the profile, as a flat
 * sorted list [lo, hi, …]. The shell is the profile thickened by a disc, so
 * at `across` its edges are the two sides of each segment, for as far as
 * those run, and the rounds on the profile's points.
 */
function shellSection(profile: number[][], thickness: number): (across: number) => number[] {
  const half = thickness / 2;
  const segments: { ra: number; ya: number; rb: number; yb: number; ur: number; uy: number; low: number; high: number }[] = [];
  for (let index = 0; index + 1 < profile.length; index++) {
    const [ra, ya] = profile[index];
    const [rb, yb] = profile[index + 1];
    const length = Math.hypot(rb - ra, yb - ya) || 1;
    segments.push({ ra, ya, rb, yb, ur: (rb - ra) / length, uy: (yb - ya) / length, low: Math.min(ra, rb), high: Math.max(ra, rb) });
  }
  return across => {
    const spans: number[][] = [];
    for (const { ra, ya, rb, yb, ur, uy, low, high } of segments) {
      let lo: number | null = null;
      let hi: number | null = null;
      const take = (from: number, to: number) => { lo = lo === null ? from : Math.min(lo, from); hi = hi === null ? to : Math.max(hi, to); };
      if (Math.abs(ur) > 1e-6) {
        // A side of the segment runs level with the segment's own ends, shifted along `across` by the
        // thickness; past those only the rounds on the points reach the line.
        const centre = ya + ((across - ra) * uy) / ur;
        const reach = half / Math.abs(ur);
        const shift = -Math.sign(ur) * uy * half;
        for (const [offset, level] of [[shift, centre + reach], [-shift, centre - reach]]) {
          if (across >= low + offset && across <= high + offset) take(level, level);
        }
      }
      for (const [r, y] of [[ra, ya], [rb, yb]]) {
        const gap = Math.abs(across - r);
        if (gap > half) continue;
        const reach = Math.sqrt(half * half - gap * gap);
        take(y - reach, y + reach);
      }
      if (lo !== null) spans.push([lo, hi!]);
    }
    spans.sort((a, b) => a[0] - b[0]);
    const merged: number[][] = [];
    for (const [lo, hi] of spans) {
      const last = merged.at(-1);
      if (last && lo <= last[1] + 1e-9) last[1] = Math.max(last[1], hi);
      else merged.push([lo, hi]);
    }
    return merged.flat();
  };
}

/** Sections of the solid body bounded by a profile given as [radius, y] pairs. */
function solidSection(profile: number[][], across: number): number[] {
  const spans: number[] = [];
  let start: number | null = null;
  for (let index = 0; index + 1 < profile.length; index++) {
    const [ra, ya] = profile[index];
    const [rb, yb] = profile[index + 1];
    if (ra >= across && start === null) start = ya;
    if (rb < across && start !== null) {
      spans.push(start, ra === rb ? ya : ya + ((ra - across) / (ra - rb)) * (yb - ya));
      start = null;
    }
  }
  if (start !== null) spans.push(start, profile.at(-1)![1]);
  return spans;
}

/** Profile of a dome as [radius, height] pairs from the springing to the top. */
function domeProfile(kind: string, radius: number, height: number): number[][] {
  const points: number[][] = [];
  for (let index = 0; index <= 256; index++) {
    const t = index / 256;
    let r: number;
    if (kind === 'onion') r = radius * Math.sin(Math.PI * (0.2 + 0.8 * t));
    else if (kind === 'bell') r = radius * Math.cos((Math.PI * t) / 2) ** 0.7;
    else if (kind === 'cone') r = radius * (1 - t);
    else r = radius * Math.sqrt(Math.max(0, 1 - t * t));
    points.push([r, height * t]);
  }
  return points;
}

/**
 * Field of a dome: a shell of the given thickness following the profile, or
 * the whole solid. For polygonal domes the distance is measured to the
 * nearest side, so `radius` is the apothem.
 */
function domeField({ centre, y, radius, height, kind, sides, thickness, solid }: {
  centre: number[]; y: number; radius: number; height: number; kind: string; sides: number; thickness: number; solid: boolean;
}): SurfaceField {
  const profile = domeProfile(kind, radius, height);
  const shell = solid ? null : shellSection(profile, thickness);
  const sector = (2 * Math.PI) / sides;
  const inset = Math.cos(Math.PI / sides);
  const reach = sides ? radius / inset : radius;
  const cache = new Map<number, number[]>();
  const columnAt = (dist: number): number[] => {
    const key = Math.round(dist * 256);
    let spans = cache.get(key);
    if (!spans) {
      const raw = shell ? shell(key / 256) : solidSection(profile, key / 256);
      spans = [];
      for (let index = 0; index + 1 < raw.length; index += 2) {
        const lo = Math.max(0, raw[index]);
        if (raw[index + 1] > lo) spans.push(lo + y, raw[index + 1] + y);
      }
      cache.set(key, spans);
    }
    return spans;
  };
  // How far a plan point is from the centre, in the way the polygon measures it.
  const scaled = (px: number, pz: number): number => {
    const dx = px - centre[0];
    const dz = pz - centre[1];
    let dist = Math.hypot(dx, dz);
    if (sides) {
      const angle = Math.atan2(dz, dx);
      dist *= Math.cos(angle - sector * Math.round(angle / sector)) / inset;
    }
    return dist;
  };
  const field: SurfaceField = {
    bounds: {
      min: [Math.floor(centre[0] - reach - thickness), y, Math.floor(centre[1] - reach - thickness)],
      max: [Math.ceil(centre[0] + reach + thickness), Math.ceil(y + height + thickness + 1), Math.ceil(centre[1] + reach + thickness)],
    },
    column(px, pz) {
      const dist = scaled(px, pz);
      return dist > reach + thickness / 2 ? [] : columnAt(dist);
    },
  };
  // The room is what a wall on the springing line leaves. Where the dome is solid there is none; the
  // compiler asks only `typeof room === 'function'`, so the property is left off where it was null.
  if (!solid) field.room = (px, pz) => scaled(px, pz) <= radius;
  return field;
}

/**
 * Sections of a vault that follows circular arcs: the inner arc through both
 * springing points and the crown, and the outer one `thickness` beyond it.
 * Sections reach past the bay where the outer arc falls below the springing.
 */
function archShell(profile: string, span: number, rise: number, thickness: number): { reach: number; at(x: number): [number, number] | null } {
  const half = span / 2;
  if (profile === 'flat') return { reach: half, at: x => (Math.abs(x) <= half ? [rise, rise + thickness] : null) };
  const centre = profile === 'pointed' ? Math.max(0, (rise * rise - half * half) / (2 * half)) : 0;
  const radius = profile === 'pointed' ? half + centre : profile === 'segmental' ? (rise * rise + half * half) / (2 * rise) : half;
  const lift = profile === 'segmental' ? rise - radius : 0;
  const outer = radius + thickness;
  const reach = Math.sqrt(Math.max(0, outer * outer - lift * lift)) - centre;
  return {
    reach,
    at(x) {
      if (Math.abs(x) >= reach) return null;
      const d = Math.abs(x) + centre;
      return [Math.max(0, Math.sqrt(Math.max(0, radius * radius - d * d)) + lift), Math.sqrt(Math.max(0, outer * outer - d * d)) + lift];
    },
  };
}

const ROOF_KINDS = ['hip', 'pyramid', 'gable', 'shed', 'mansard', 'gambrel'];

function rectangleOf(points: number[][]) {
  if (points.length !== 4) return null;
  const xs = [...new Set(points.map(([x]) => x))];
  const zs = [...new Set(points.map(([, z]) => z))];
  return xs.length === 2 && zs.length === 2 ? { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) } : null;
}

/** Signed distance from a plan point to a polygon in world coordinates: positive inside. */
function polygonDistance(points: number[][]): PlanDistance {
  const inside = (px: number, pz: number) => {
    let odd = false;
    for (let index = 0; index < points.length; index++) {
      const [ax, az] = points[index];
      const [bx, bz] = points[(index + 1) % points.length];
      if ((az > pz) !== (bz > pz) && px < ax + ((pz - az) / (bz - az)) * (bx - ax)) odd = !odd;
    }
    return odd;
  };
  return (px, pz) => {
    let best = Infinity;
    for (let index = 0; index < points.length; index++) {
      const [ax, az] = points[index];
      const [bx, bz] = points[(index + 1) % points.length];
      const dx = bx - ax;
      const dz = bz - az;
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / (dx * dx + dz * dz || 1)));
      best = Math.min(best, Math.hypot(px - ax - t * dx, pz - az - t * dz));
    }
    return inside(px, pz) ? best : -best;
  };
}

/** Rise of the roof surface above the eave for a point `distance` cells in from the eave, and the slope there. */
function roofSlopes(args: StepArgs, kind: string): { rise(distance: number): number; slope(distance: number): number } {
  const piecewise = (lower: number, upper: number, breakAt: number) => ({
    rise: (distance: number) => (distance <= breakAt ? distance * lower : breakAt * lower + (distance - breakAt) * upper),
    slope: (distance: number) => (distance <= breakAt ? lower : upper),
  });
  if (args.pitches !== undefined) {
    const [lower, upper, breakAt] = Array.isArray(args.pitches) ? args.pitches : [];
    if (![lower, upper, breakAt].every(value => typeof value === 'number' && value >= 0)) throw new Error('roof: pitches must be three numbers of 0 or more: [lower, upper, break].');
    return piecewise(lower, upper, breakAt);
  }
  if (args.pitch !== undefined) {
    if (typeof args.pitch !== 'number' || args.pitch < 0) throw new Error('roof: pitch must be a number of 0 or more.');
    return piecewise(args.pitch, args.pitch, 0);
  }
  if (kind === 'mansard') return piecewise(2, 0.5, 2);
  if (kind === 'gambrel') return piecewise(2, 0.5, 1);
  return piecewise(1, 1, 0);
}

const roof: Step = {
  op: 'roof',
  summary: 'A pitched roof over a footprint: gable, hip, pyramid, shed, mansard or gambrel, with overhang and gable ends.',
  part: true,
  args: {
    footprint: { type: 'any', description: 'Polygon of [x, z] points. Hip roofs follow every edge; other kinds use its bounding rectangle.' },
    from: { type: 'plan2', description: 'Rectangle corner [x, z]; needs to.' },
    to: { type: 'plan2', description: 'Opposite rectangle corner [x, z].' },
    y: { ...LEVEL, required: true, description: 'Eave row: the first row of roof, one above the wall.' },
    kind: { type: 'hip|pyramid|gable|shed|mansard|gambrel', default: 'gable', description: 'Form of the roof. Only a hip roof follows every edge of the footprint; the rest use its bounding rectangle.' },
    ridge: { type: 'x|z', description: 'Direction of the ridge for gable roofs. Default: along the longer side.' },
    facing: { type: 'north|east|south|west', description: 'Shed roofs: its high side, the edge the roof is tallest at. It slopes down to the opposite edge.' },
    pitch: { type: 'scalar', description: 'Rise per cell. 1 is the 45° stair roof, 0.5 alternates slabs and stairs. Default 1.' },
    pitches: { type: 'any', description: 'Mansard and gambrel slopes: [lower, upper, break], the break this many cells in from the eave.' },
    height: { type: 'integer', description: 'Cap the roof this many blocks above y, which gives it a flat top.' },
    thickness: THICKNESS,
    solid: { type: 'boolean', default: false, description: 'Fill the roof down to y instead of building a shell.' },
    overhang: { type: 'integer', default: 0, description: 'Cells the roof extends beyond the footprint on every side.' },
    gables: { type: 'boolean', default: false, description: 'Fill the triangular ends of gable, gambrel and shed roofs under the roof.' },
    gable_material: MATERIAL,
    material: { ...MATERIAL, required: true },
    soffit: MATERIAL,
    detail: DETAIL,
  },
  plan(args, ctx) {
    const kind = args.kind === 'pyramid' ? 'hip' : args.kind ?? 'gable';
    if (!ROOF_KINDS.includes(kind)) throw new Error(`roof: kind must be one of ${ROOF_KINDS.join(', ')}.`);
    if (kind === 'shed' && args.facing === undefined) throw new Error('roof: a shed roof needs facing, its high side.');
    if (args.ridge !== undefined && !['x', 'z'].includes(args.ridge)) throw new Error('roof: ridge must be x or z.');
    const points = footprint(args);
    const rectangle = rectangleOf(points);
    const bounds = rectangle ?? pointBounds(points);
    const west = bounds.minX;
    const east = bounds.maxX + 1;
    const north = bounds.minZ;
    const south = bounds.maxZ + 1;
    const ridge = args.ridge ?? (east - west >= south - north ? 'x' : 'z');
    // A shed roof slopes one way: `facing` names its high side, and the distance is measured
    // from the low side, so the surface rises as it goes toward `facing`.
    const distance: PlanDistance = kind === 'shed'
      ? ({ east: (px, pz) => px - west, west: (px, pz) => east - px, south: (px, pz) => pz - north, north: (px, pz) => south - pz } as Record<string, PlanDistance>)[args.facing]
      : kind === 'gable' || kind === 'gambrel'
        ? ridge === 'x' ? (px, pz) => Math.min(pz - north, south - pz) : (px, pz) => Math.min(px - west, east - px)
        : rectangle
          ? (px, pz) => Math.min(px - west, east - px, pz - north, south - pz)
          : polygonDistance(points);
    const y = coordinate(args.y, 'y');
    const overhang = count(args.overhang ?? 0, 'overhang', 0);
    const { rise, slope } = roofSlopes(args, kind);
    const cap = args.height === undefined ? null : count(args.height, 'height', 0);
    const thickness = positive(args.thickness ?? 1, 'thickness');
    const solid = Boolean(args.solid);
    // The surface rises from the eave row itself, which puts the first stair exactly in it.
    const top = (at: number) => Math.min(y + rise(at), cap === null ? Infinity : y + cap);
    const cells: { x: number; z: number; at: number }[] = [];
    for (let z = north - overhang; z < south + overhang; z++) {
      for (let x = west - overhang; x < east + overhang; x++) {
        const at = distance(x + 0.5, z + 0.5);
        if (at <= -overhang) continue;
        cells.push({ x, z, at });
      }
    }
    if (!cells.length) throw new Error('roof: the footprint covers no cells.');
    // A shell takes `thickness` rows counted down from the row the surface passes through, so one row
    // gives the classic stair or slab roof; a slope steeper than 45° spans proportionally more rows.
    // The count is whole rows, and the same for every point of a cell: a fractional row would let the
    // underside jump where the surface's row does, and tear the shell along the cell's edge.
    // Over the footprint nothing is placed below the eave row, so the roof rests on the wall.
    // The roof reaches from the footprint out by its overhang, and no further: along a ridge or a shed's length
    // the surface would run on, and is cut to this.
    const [x0, x1, z0, z1] = [west - overhang, east + overhang - 1, north - overhang, south + overhang - 1];
    const band = (px: number, pz: number): number[] => {
      if (px < x0 || px > x1 + 1 || pz < z0 || pz > z1 + 1) return [];
      const at = distance(px, pz);
      if (at <= -overhang) return [];
      const pitch = slope(Math.max(0, at));
      const depth = thickness * Math.max(1, pitch);
      // A flat roof has no rows under its surface that the wall does not take, so it takes the eave row itself.
      if (!pitch) return [y, y + depth];
      const upper = top(at);
      const row = Math.floor(top(distance(Math.floor(px) + 0.5, Math.floor(pz) + 0.5)) - 0.25);
      const rows = Math.max(1, Math.ceil(depth - 1e-9));
      // Where the surface is lower at this point than at the cell's centre, on a steep slope or toward a
      // hip, the count stops under it: one counted from the centre alone would rise past the surface
      // here and leave this stretch of the cell nothing.
      const count = Math.min(row - rows + 1, Math.ceil(upper - 1e-9) - 1);
      const lower = at < 0 ? Math.max(upper - depth, count) : solid ? y : Math.max(upper - depth, count, y);
      return upper > lower ? [lower, upper] : [];
    };
    // A ridge or a hip that runs along the edge of a cell stands higher at the cell's corner than at its centre,
    // and an eave that overhangs a steep slope hangs lower: the bounds are read at the corners too.
    let lowest = y;
    let highest = y;
    for (const { x, z } of cells) {
      for (const [ax, az] of [[0.5, 0.5], [0, 0], [1, 0], [0, 1], [1, 1]]) {
        const part = band(x + ax, z + az);
        if (part.length) { lowest = Math.min(lowest, part[0]); highest = Math.max(highest, part[1]); }
      }
    }
    // The ends of a gable, a gambrel and a shed roof are the two edges of the roof that run along the slope, and
    // look out on the sky over the wall under them, flush with the roof or behind its overhang. The steps of that
    // face leave ways into the room under the roof. So the compiler reads one column of sky past each end, and
    // reads the roof's last column there as solid from the ground up to its surface: that is the wall, or the
    // air under the overhang, which the sky is not to reach by. The roof is placed by its own reading there.
    const slopesAlongZ = kind === 'shed' ? args.facing === 'north' || args.facing === 'south' : ridge === 'x';
    const onEnd: (cell: { x: number; z: number }) => boolean = slopesAlongZ ? ({ x }) => x === bounds.minX || x === bounds.maxX : ({ z }) => z === bounds.minZ || z === bounds.maxZ;
    const ends = !solid && kind !== 'hip';
    const past = (along: boolean) => (ends && slopesAlongZ === along ? 1 : 0);
    const onEdge = (x: number, z: number) => (slopesAlongZ ? x === x0 || x === x1 : z === z0 || z === z1);
    const bottom = Math.floor(lowest) - 1;
    const column: (px: number, pz: number) => number[] = ends
      ? (px, pz) => {
        const part = band(px, pz);
        return part.length && onEdge(Math.floor(px), Math.floor(pz)) ? [bottom - 1, part[1]] : part;
      }
      : band;
    const field: SurfaceField = {
      bounds: {
        min: [x0 - past(true), bottom, z0 - past(false)],
        max: [x1 + past(true), Math.ceil(highest), z1 + past(false)],
      },
      // The roof is laid over the whole of its bounds: what its shell leaves empty under it is the sky or the
      // room, and the compiler's flood must tell the two apart.
      room: () => true,
      column,
      own: ends ? (px, pz) => (onEdge(Math.floor(px), Math.floor(pz)) ? band(px, pz) : null) : undefined,
    };
    const options: ShellOptions = { detail: detailOf(args), soffit: args.soffit, shell: !solid };
    const surface = compiled(ctx, args.material, field, options);
    const gableCells: number[][] = [];
    if (args.gables && ends) {
      for (const { x, z, at } of cells) {
        if (at > 0 && onEnd({ x, z })) for (let row = y; row < top(at) - thickness; row++) gableCells.push([x, row, z]);
      }
    }
    const gable = gableCells.length ? picker(ctx.materials.resolve(args.gable_material ?? args.material, 'gable_material'), ctx.seed) : null;
    return {
      box: unionBox(surface.box, boxOfPoints(gableCells)),
      emit(context) {
        for (const [x, row, z] of gableCells) context.put(x, row, z, gable!(x, row, z));
        surface.emit(context);
      },
    };
  },
};

const DOME_KINDS = ['hemisphere', 'onion', 'bell', 'cone'];

const dome: Step = {
  op: 'dome',
  summary: 'A dome or conical roof, round or polygonal, hollow or solid, compiled into stairs and slabs.',
  part: true,
  args: {
    at: { type: 'plan', required: true, description: 'Centre cell [x, z], or [x, y, z].' },
    y: { ...LEVEL, required: true, description: 'Springing row. Nothing is placed below it.' },
    radius: { type: 'scalar', default: 5, description: 'Radius at the springing, measured to the middle of the shell.' },
    height: { type: 'scalar', description: 'Rise. Default: the radius for a hemisphere or cone, 1.5 times for an onion, 1.25 times for a bell.' },
    kind: { type: 'hemisphere|onion|bell|cone', default: 'hemisphere', description: 'Profile from the springing to the top: a hemisphere, an onion that bulges out, a bell, or a straight cone.' },
    sides: { type: '0|4|8|12|16', default: '0', description: '0 for round, or the number of sides of a polygon.' },
    thickness: THICKNESS,
    solid: { type: 'boolean', default: false, description: 'Fill the dome instead of leaving it hollow.' },
    material: { ...MATERIAL, required: true },
    soffit: MATERIAL,
    detail: DETAIL,
  },
  plan(args, ctx) {
    const [at, y] = planAt(args.at, args.y, 'dome at');
    const kind = args.kind ?? 'hemisphere';
    if (!DOME_KINDS.includes(kind)) throw new Error(`dome: kind must be one of ${DOME_KINDS.join(', ')}.`);
    const radius = positive(args.radius, 'radius');
    const height = args.height ?? (kind === 'onion' ? radius * 1.5 : kind === 'bell' ? radius * 1.25 : radius);
    const field = domeField({
      centre: [at[0] + 0.5, at[1] + 0.5], y, radius, height, kind, sides: args.sides ?? 0,
      thickness: positive(args.thickness ?? 1, 'thickness'), solid: Boolean(args.solid),
    });
    const options: ShellOptions = { detail: detailOf(args), soffit: args.soffit, shell: !args.solid };
    const surface = compiled(ctx, args.material, field, options);
    return { box: surface.box, emit: context => surface.emit(context) };
  },
};

const VAULT_PROFILES = ['semicircular', 'segmental', 'pointed', 'flat'];

const vault: Step = {
  op: 'vault',
  summary: 'A barrel or groin vault over a bay: the ceiling shell, optionally filled up to the floor above.',
  part: true,
  args: {
    from: { type: 'plan2', required: true, description: 'Bay corner [x, z].' },
    to: { type: 'plan2', required: true, description: 'Opposite bay corner [x, z].' },
    y: { ...LEVEL, required: true, description: 'Springing row. Nothing is placed below it.' },
    kind: { type: 'barrel|groin', default: 'barrel', description: 'barrel: one tunnel. groin: two barrels crossing, each cutting the ceiling of the other.' },
    axis: { type: 'x|z', description: 'Barrel vaults: the direction the barrel runs. Default: the longer side of the bay.' },
    profile: { type: 'semicircular|segmental|pointed|flat', default: 'semicircular', description: 'Curve from the springing to the crown: a half circle, a shallower arc, a pointed arch, or a flat band.' },
    rise: { type: 'scalar', description: 'Height of the crown above the springing. Default: half the span, a quarter of it for segmental, 0.866 times it for pointed.' },
    thickness: THICKNESS,
    fill: { type: 'boolean', default: false, description: 'Fill above the vault up to top, as the construction of the floor above it.' },
    top: { type: 'scalar', description: 'Y of the surface above the fill. Needed with fill.' },
    fill_material: MATERIAL,
    material: { ...MATERIAL, required: true },
    soffit: MATERIAL,
    detail: DETAIL,
  },
  plan(args, ctx) {
    const [from, y] = planAt(args.from, args.y, 'vault from');
    const [to] = planAt(args.to, y, 'vault to');
    const kind = args.kind ?? 'barrel';
    const profile = args.profile ?? 'semicircular';
    if (!['barrel', 'groin'].includes(kind)) throw new Error('vault: kind must be barrel or groin.');
    if (!VAULT_PROFILES.includes(profile)) throw new Error(`vault: profile must be one of ${VAULT_PROFILES.join(', ')}.`);
    if (args.axis !== undefined && !['x', 'z'].includes(args.axis)) throw new Error('vault: axis must be x or z.');
    const { minX, maxX, minZ, maxZ } = pointBounds([from, to]);
    const spanX = maxX - minX + 1;
    const spanZ = maxZ - minZ + 1;
    const alongX = kind === 'barrel' ? (args.axis ? args.axis === 'x' : spanX >= spanZ) : null;
    const thickness = positive(args.thickness ?? 1, 'thickness');
    const defaultRise = ({ semicircular: 0.5, segmental: 0.25, pointed: 0.866, flat: 0 } as Record<string, number>)[profile];
    const shellOf = (span: number) => archShell(profile, span, args.rise ?? (profile === 'flat' ? 1 : span * defaultRise), thickness);
    const acrossX = shellOf(spanX);
    const acrossZ = shellOf(spanZ);
    // A barrel spans its bay across the axis; a groin vault takes whichever web is the lower one here.
    const section = (px: number, pz: number) => {
      const one = acrossX.at(px - minX - spanX / 2);
      const other = acrossZ.at(pz - minZ - spanZ / 2);
      if (kind === 'barrel') return alongX ? other : one;
      if (!one || !other) return one ?? other;
      return one[0] <= other[0] ? one : other;
    };
    if (args.fill && args.top === undefined) throw new Error('vault: fill needs top, the Y of the surface above the fill.');
    const top = args.fill ? coordinate(args.top, 'top') : null;
    const pad = Math.ceil(thickness) + 1;
    const highest = y + Math.max(args.rise ?? 0, spanX * defaultRise, spanZ * defaultRise, profile === 'flat' ? 1 : 0) + thickness + 1;
    const field: SurfaceField = {
      bounds: { min: [minX - pad, y, minZ - pad], max: [maxX + pad, top ?? Math.ceil(highest), maxZ + pad] },
      // The arch runs on past the bay into the masonry; the room is the bay alone.
      room: (px, pz) => px >= minX && px <= maxX + 1 && pz >= minZ && pz <= maxZ + 1,
      column(px, pz) {
        const span = section(px, pz);
        return span ? [span[0] + y, top ?? span[1] + y] : [];
      },
    };
    const shapes = ctx.materials.shapeStates(args.material);
    const result = compileField(field, { detail: detailOf(args), slab: shapes.slab, stairs: shapes.stairs });
    const soffit = args.soffit ? ctx.materials.shapeStates(args.soffit) : shapes;
    const fill = top === null ? null : picker(ctx.materials.resolve(args.fill_material ?? args.material, 'fill_material'), ctx.seed);
    return {
      box: extentOf(result),
      emit({ put }) {
        for (const { pos, shape, soffit: under } of emitShapes(result)) {
          const [x, row, z] = pos;
          const family = under ? soffit : shapes;
          const span = fill && section(x + 0.5, z + 0.5);
          put(x, row, z, span && row >= span[1] + y ? fill!(x, row, z) : family.states[shape] ?? family.states[FULL]);
        }
      },
    };
  },
};

const ARCH_KINDS = ['round', 'segmental', 'pointed', 'corbel'];

const arch: Step = {
  op: 'arch',
  summary: 'An arch ring with optional jambs and spandrels: freestanding, or set into a wall.',
  part: true,
  args: {
    at: { type: 'position', required: true, description: 'Centre cell of the opening at the springing row: the arch rises from here.' },
    facing: { type: 'north|east|south|west', required: true, description: 'Direction the arch looks toward. It is built across this direction, like a wall.' },
    span: { type: 'integer', default: 5, description: 'Clear width in cells. Odd, so that at is the centre.' },
    kind: { type: 'round|segmental|pointed|corbel', default: 'round', description: 'Form of the ring: a half circle, a shallower arc of the given rise, a pointed arch, or corbelled steps.' },
    rise: { type: 'scalar', description: 'Height of a segmental arch. Default 3/8 of the span; it must be less than half the span.' },
    legs: { type: 'integer', default: 0, description: 'Rows of jamb continuing the ring downward from at.' },
    depth: { type: 'integer', default: 1, description: 'Cells thick along facing, starting at at.' },
    fill: { type: 'any', description: 'Fill the wall around the arch up to its top: true for the arch material, or a material.' },
    clear: { type: 'boolean', default: false, description: 'Set the opening, and the space between the legs, to air.' },
    material: { ...MATERIAL, required: true },
  },
  plan(args, ctx) {
    const at = cell(args.at, 'at');
    const facing = direction(args.facing);
    const span = count(args.span, 'span');
    if (span % 2 === 0) throw new Error('arch: span must be odd, so that at is the centre of the opening.');
    const kind = args.kind ?? 'round';
    if (!ARCH_KINDS.includes(kind)) throw new Error(`arch: kind must be one of ${ARCH_KINDS.join(', ')}.`);
    const legs = count(args.legs ?? 0, 'legs', 0);
    const depth = count(args.depth, 'depth');
    const radius = span / 2;
    let inside: (along: number, above: number) => boolean;
    if (kind === 'round') inside = (along, above) => Math.hypot(along, above + 0.5) < radius;
    else if (kind === 'pointed') inside = (along, above) => Math.hypot(Math.abs(along) + radius, above + 0.5) < 2 * radius;
    else if (kind === 'corbel') inside = (along, above) => Math.abs(along) + 0.5 + above <= radius;
    else {
      const rise = args.rise ?? radius * 0.75;
      if (!(rise > 0) || rise >= radius) throw new Error('arch: rise must be more than 0 and less than half the span.');
      const big = (rise * rise + radius * radius) / (2 * rise);
      inside = (along, above) => Math.hypot(along, above + 0.5 + big - rise) < big;
    }
    let jamb = 0;
    while (inside(jamb, 0)) jamb++;
    // The ring is the outline of the opening: every cell outside it that touches it.
    const limit = Math.ceil(kind === 'pointed' ? radius * 1.8 : kind === 'corbel' ? radius : radius + 1) + 2;
    const ring: number[][] = [];
    let top = 0;
    for (let above = 0; above <= limit; above++) {
      for (let along = -jamb; along <= jamb; along++) {
        if (inside(along, above)) continue;
        if (inside(along - 1, above) || inside(along + 1, above) || inside(along, above + 1) || (above > 0 && inside(along, above - 1))) {
          ring.push([along, above]);
          top = Math.max(top, above);
        }
      }
    }
    const spandrels: number[][] = [];
    if (args.fill) {
      const inRing = new Set(ring.map(([along, above]) => `${along},${above}`));
      for (let above = 0; above <= top; above++) {
        for (let along = -jamb; along <= jamb; along++) {
          if (!inside(along, above) && !inRing.has(`${along},${above}`)) spandrels.push([along, above]);
        }
      }
    }
    const stone = picker(ctx.materials.resolve(args.material, 'material'), ctx.seed);
    const around = args.fill ? (args.fill === true ? stone : picker(ctx.materials.resolve(args.fill, 'fill'), ctx.seed)) : null;
    const jambs: number[][] = [];
    for (let above = -legs; above < 0; above++) jambs.push([-jamb, above], [jamb, above]);
    const opening: number[][] = [];
    if (args.clear) {
      for (let above = -legs; above <= limit; above++) {
        for (let along = -jamb + 1; along < jamb; along++) if (above < 0 || inside(along, above)) opening.push([along, above]);
      }
    }
    const [fx, fz] = HORIZONTAL[facing];
    const across = [fx ? 0 : 1, fz ? 0 : 1];
    const outline: number[][] = [];
    for (let step = 0; step < depth; step++) for (const along of [-jamb, jamb]) for (const above of [-legs, top]) {
      outline.push([at[0] + fx * step + across[0] * along, at[1] + above, at[2] + fz * step + across[1] * along]);
    }
    return {
      box: boxOfPoints(outline),
      emit({ put }) {
        const place = (cells: number[][], state: Picker | null) => {
          for (let step = 0; step < depth; step++) {
            for (const [along, above] of cells) {
              const x = at[0] + fx * step + across[0] * along;
              const z = at[2] + fz * step + across[1] * along;
              put(x, at[1] + above, z, state ? state(x, at[1] + above, z) : null);
            }
          }
        };
        place(opening, null);
        place(spandrels, around);
        place(ring, stone);
        place(jambs, stone);
      },
    };
  },
};

const stairs: Step = {
  op: 'stairs',
  summary: 'A walkable flight: a ramp the compiler turns into stairs, with landings, a railing and a choice of underside.',
  part: true,
  args: {
    from: { type: 'position', required: true, description: 'Bottom cell: the first tread. Its row is one above the lower floor.' },
    facing: { type: 'north|east|south|west', required: true, description: 'Direction the flight climbs.' },
    rise: { type: 'integer', required: true, description: 'Blocks climbed. The upper floor is the row y + rise - 1.' },
    run: { type: 'integer', description: 'Cells the flight spreads over, landings excluded. Default rise, a 45° stair.' },
    width: { type: 'integer', default: 1, description: 'Cells wide. Even widths extend to the left of the climb.' },
    landing: { type: 'integer', default: 0, description: 'Cells of each landing. 0 for none.' },
    landing_every: { type: 'integer', default: 10, description: 'Blocks climbed between landings.' },
    support: { type: 'floating|sloped|solid', default: 'sloped', description: 'floating: only the treads. sloped: treads closed underneath. solid: a full wedge down to the first tread.' },
    railing: { type: 'any', description: 'A fence, wall or pane material, or true for the fence of the material family.' },
    railing_sides: { type: 'left|right|both', default: 'both', description: 'Sides of the climb that get a railing.' },
    railing_height: { type: 'integer', default: 1, description: 'Rows of railing on top of each step.' },
    material: { ...MATERIAL, required: true },
    detail: DETAIL,
  },
  plan(args, ctx) {
    const from = cell(args.from, 'from');
    const facing = direction(args.facing);
    const rise = count(args.rise, 'rise');
    const run = count(args.run ?? rise, 'run');
    const landing = count(args.landing ?? 0, 'landing', 0);
    const per = landing ? count(args.landing_every ?? 10, 'landing_every') : rise;
    const width = count(args.width ?? 1, 'width');
    const support = args.support ?? 'sloped';
    if (!['floating', 'sloped', 'solid'].includes(support)) throw new Error('stairs: support must be floating, sloped or solid.');
    const sides = args.railing_sides ?? 'both';
    if (!['left', 'right', 'both'].includes(sides)) throw new Error('stairs: railing_sides must be left, right or both.');
    // Climb this many blocks after `along` cells: flights of `per` blocks separated by landings.
    const slope = run / rise;
    const flights = Math.ceil(rise / per);
    const total = run + (flights - 1) * landing;
    const climbAt = (along: number) => {
      const index = Math.min(flights - 1, Math.floor(along / (per * slope + landing)));
      const before = index * per;
      return before + Math.min(per, rise - before, (along - index * (per * slope + landing)) / slope);
    };
    const [fx, fz] = HORIZONTAL[facing];
    const low = -Math.floor(width / 2);
    const steps: number[][] = [];
    for (let along = 0; along < total; along++) {
      for (let side = low; side < low + width; side++) steps.push([from[0] + fx * along - fz * side, from[2] + fz * along + fx * side]);
    }
    const field: SurfaceField = {
      bounds: boxOver(steps, from[1], from[1] + rise + 1),
      column(px, pz) {
        const along = (px - from[0] - 0.5) * fx + (pz - from[2] - 0.5) * fz + 0.5;
        const side = (px - from[0] - 0.5) * -fz + (pz - from[2] - 0.5) * fx;
        if (along < 0 || along > total || side < low - 0.5 || side >= low + width - 0.5) return [];
        // A sloped flight is a band half a block deeper than its climb per cell, which the compiler
        // closes with a slab or top stair under every tread.
        const upper = from[1] + 0.5 + climbAt(along);
        const lower = support === 'solid' ? from[1] : upper - (support === 'sloped' ? 0.5 + rise / run : 1);
        return upper > lower ? [Math.max(from[1], lower), upper] : [];
      },
    };
    const options: ShellOptions = { detail: detailOf(args), shell: support !== 'solid' };
    const surface = compiled(ctx, args.material, field, options);
    let entries: Iterable<EmittedShape> = emitShapes(surface.result);
    let box = surface.box;
    if (support === 'floating') {
      // Only the top block of each step, which is the tread.
      const treads = new Map<string, EmittedShape>();
      for (const entry of entries) {
        const key = `${entry.pos[0]},${entry.pos[2]}`;
        if (!treads.has(key) || treads.get(key)!.pos[1] < entry.pos[1]) treads.set(key, entry);
      }
      entries = [...treads.values()];
      box = boxOfPoints([...entries].map(entry => entry.pos));
    }
    // The railing stands on the cells beside the flight, one row above each tread.
    const rails: { pos: number[]; state: Picker }[] = [];
    if (args.railing && args.railing !== 'none') {
      // The original call passes the seed in resolve's label slot; kept as-is, cast at the boundary.
      const rail = picker(ctx.materials.resolve(railMaterial(ctx, args.railing === true ? args.material : args.railing, 'railing'), ctx.seed as unknown as string), ctx.seed);
      const height = count(args.railing_height ?? 1, 'railing_height');
      const wanted = sides === 'both' ? [low - 1, low + width] : [sides === 'right' ? low + width : low - 1];
      for (let along = 0; along < total; along++) {
        const base = Math.ceil(from[1] + 0.5 + climbAt(along + 0.5));
        for (const side of wanted) {
          for (let row = 0; row < height; row++) rails.push({ pos: [from[0] + fx * along - fz * side, base + row, from[2] + fz * along + fx * side], state: rail });
        }
      }
    }
    return {
      box: unionBox(box, boxOfPoints(rails.map(entry => entry.pos))),
      emit({ put }) {
        for (const entry of entries) {
          const [x, y, z] = entry.pos;
          put(x, y, z, surface.state(entry));
        }
        for (const { pos: [x, y, z], state } of rails) put(x, y, z, state(x, y, z));
      },
    };
  },
};

const BATTLEMENTS = ['none', 'crenellation', 'slab'];
const CAPS = ['none', 'flat', 'cone', 'dome'];

const tower: Step = {
  op: 'tower',
  summary: 'A round or square shell with tapered walls, floor slabs, battlements and an optional cone or dome cap.',
  part: true,
  args: {
    at: { type: 'plan', required: true, description: 'Centre cell [x, z], or [x, y, z].' },
    y: { ...LEVEL, required: true },
    height: { type: 'integer', default: 8, description: 'Rows of wall.' },
    radius: { type: 'scalar', default: 4, description: 'From the centre to the wall, measured to the middle of a side for square towers.' },
    shape: { type: 'round|square', default: 'round', description: 'round: a ring of blocks. square: four straight walls meeting in corners.' },
    taper: { type: 'scalar', default: 0, description: 'How much the radius shrinks from the base to the top.' },
    thickness: { type: 'integer', default: 1, description: 'Cells thick.' },
    material: { ...MATERIAL, required: true },
    floors: { type: 'integer', default: 0, description: 'Rows between floor slabs. 0 for none.' },
    floor_material: MATERIAL,
    battlement: { type: 'none|crenellation|slab', default: 'none', description: 'crenellation: merlons on every other top cell. slab: a slab course on top.' },
    cap: { type: 'none|flat|cone|dome', default: 'none', description: 'What closes the top. Every cap also lays the top floor.' },
    cap_height: { type: 'scalar', description: 'Height of a cone or dome cap. Default: its radius.' },
    cap_material: MATERIAL,
    detail: DETAIL,
  },
  plan(args, ctx) {
    const [at, y] = planAt(args.at, args.y, 'tower at');
    const height = count(args.height, 'height');
    const radius = positive(args.radius, 'radius');
    const shape = args.shape ?? 'round';
    const battlement = args.battlement ?? 'none';
    const cap = args.cap ?? 'none';
    if (!['round', 'square'].includes(shape)) throw new Error('tower: shape must be round or square.');
    if (!BATTLEMENTS.includes(battlement)) throw new Error(`tower: battlement must be one of ${BATTLEMENTS.join(', ')}.`);
    if (!CAPS.includes(cap)) throw new Error(`tower: cap must be one of ${CAPS.join(', ')}.`);
    if (cap !== 'none' && cap !== 'flat' && battlement !== 'none') throw new Error('tower: a cone or dome cap closes the top itself. Battlements suit an open tower or a flat cap.');
    const taper = args.taper ?? 0;
    if (typeof taper !== 'number' || !(taper >= 0) || taper >= radius) throw new Error('tower: taper must be from 0 to less than radius.');
    const thickness = count(args.thickness, 'thickness');
    const every = args.floors ? count(args.floors, 'floors') : 0;
    const centre = [at[0] + 0.5, at[1] + 0.5];
    const reachOf = (x: number, z: number) => (shape === 'square' ? Math.max(Math.abs(x + 0.5 - centre[0]), Math.abs(z + 0.5 - centre[1])) : Math.hypot(x + 0.5 - centre[0], z + 0.5 - centre[1]));
    const extent = Math.ceil(radius + 1);
    const planCells: { x: number; z: number; reach: number }[] = [];
    for (let z = Math.floor(centre[1] - extent); z <= Math.floor(centre[1] + extent); z++) {
      for (let x = Math.floor(centre[0] - extent); x <= Math.floor(centre[0] + extent); x++) planCells.push({ x, z, reach: reachOf(x, z) });
    }
    const walls: number[][] = [];
    const floors: number[][] = [];
    let top: { x: number; z: number; reach: number }[] = [];
    for (let row = 0; row < height; row++) {
      const reach = radius - (taper * row) / Math.max(1, height - 1);
      const ring = planCells.filter(cell => cell.reach <= reach + 0.5);
      top = ring.filter(cell => cell.reach > reach + 0.5 - thickness);
      for (const { x, z } of top) walls.push([x, y + row, z]);
      // The base and every floors-th row are decks; a cap needs the top one too.
      if ((every && row % every === 0) || (cap !== 'none' && row === height - 1)) {
        for (const { x, z, reach: at } of ring) if (at <= reach + 0.5 - thickness) floors.push([x, y + row, z]);
      }
    }
    const wall = picker(ctx.materials.resolve(args.material, 'material'), ctx.seed);
    const deck = floors.length ? picker(ctx.materials.resolve(args.floor_material ?? args.material, 'floor_material'), ctx.seed) : null;
    // Merlons take every other cell of the outermost ring, counted around the tower.
    const topReach = radius - taper;
    const outer = planCells.filter(cell => cell.reach <= topReach + 0.5 && cell.reach > topReach - 0.5);
    const angle = (cell: { x: number; z: number }) => Math.atan2(cell.z + 0.5 - centre[1], cell.x + 0.5 - centre[0]);
    outer.sort((left, right) => angle(left) - angle(right));
    const crown = battlement === 'crenellation' ? outer.filter((_, index) => index % 2 === 0) : battlement === 'slab' ? top : [];
    const course = battlement === 'slab' ? ctx.materials.shapeStates(args.material) : null;
    if (course && !course.slab) throw new Error('tower: battlement "slab" needs a material family with a slab block.');
    let cone: Compiled | null = null;
    if (cap === 'cone' || cap === 'dome') {
      const coneOptions: ShellOptions = { detail: detailOf(args) };
      cone = compiled(ctx, args.cap_material ?? args.material, domeField({
        centre, y: y + height, radius: topReach, height: args.cap_height ?? topReach, kind: cap === 'cone' ? 'cone' : 'hemisphere',
        sides: shape === 'square' ? 4 : 0, thickness: 1, solid: false,
      }), coneOptions);
    }
    const parapet = crown.map(({ x, z }) => [x, y + height, z]);
    return {
      box: unionBox(boxOfPoints(walls), boxOfPoints(floors), boxOfPoints(parapet), cone?.box),
      emit({ put }) {
        for (const [x, row, z] of walls) put(x, row, z, wall(x, row, z));
        for (const [x, row, z] of floors) put(x, row, z, deck!(x, row, z));
        for (const [x, row, z] of parapet) put(x, row, z, battlement === 'slab' ? course!.states[SLAB_BOTTOM] : wall(x, row, z));
        cone?.emit({ put });
      },
    };
  },
};

const SOLID_KINDS = ['box', 'cylinder', 'sphere', 'ellipsoid', 'cone', 'pyramid', 'torus', 'wedge'];

const solid: Step = {
  op: 'solid',
  summary: 'A geometric solid: box, cylinder, sphere, ellipsoid, cone, pyramid, torus or wedge, as whole blocks or compiled into stairs and slabs.',
  part: true,
  args: {
    kind: { type: 'box|cylinder|sphere|ellipsoid|cone|pyramid|torus|wedge', required: true, description: 'Shape of the solid. box, ellipsoid and wedge take size; the others take radius.' },
    at: { type: 'position', required: true, description: 'Box and wedge: its min corner. Cylinder, cone and pyramid: the centre cell of the base. Sphere, ellipsoid and torus: the centre cell.' },
    size: { type: 'any', description: '[x, y, z]: the extent of a box or wedge, or the diameters of an ellipsoid.' },
    radius: { type: 'scalar', description: 'Cylinder, sphere or cone: its radius, as on a circle template. Pyramid: its half-side. Torus: the radius of the ring.' },
    tube: { type: 'scalar', description: 'Torus: the radius of its tube.' },
    height: { type: 'scalar', description: 'Cylinder, cone or pyramid. Default: twice the radius, or the radius for a cone.' },
    facing: { type: 'north|east|south|west', description: 'Wedge: its high side, the edge it is tallest at. It tapers to nothing on the opposite side.' },
    surface: { type: 'boolean', default: false, description: 'Compile the boundary into stairs and slabs instead of whole blocks.' },
    material: { ...MATERIAL, required: true },
    soffit: MATERIAL,
    detail: DETAIL,
  },
  plan(args, ctx) {
    const kind = args.kind;
    if (!SOLID_KINDS.includes(kind)) throw new Error(`solid: kind must be one of ${SOLID_KINDS.join(', ')}.`);
    const at = cell(args.at, 'at');
    const [cx, cz] = [at[0] + 0.5, at[2] + 0.5];
    const sized = ['box', 'ellipsoid', 'wedge'].includes(kind);
    const size = sized ? args.size : null;
    if (sized && (!Array.isArray(size) || size.length !== 3 || !size.every(value => Number.isInteger(value) && value > 0))) {
      throw new Error(`solid: a ${kind} needs size [x, y, z] of three positive integers.`);
    }
    const radius = args.radius === undefined ? null : positive(args.radius, 'radius');
    if (['cylinder', 'sphere', 'cone', 'pyramid', 'torus'].includes(kind) && radius === null) throw new Error(`solid: a ${kind} needs radius.`);
    const tube = kind === 'torus' ? positive(args.tube, 'tube') + 0.5 : 0;
    const standing = ['cylinder', 'cone', 'pyramid'].includes(kind);
    const height = standing ? args.height ?? (kind === 'cone' ? radius : 2 * radius!) : 0;
    if (standing && !(height > 0)) throw new Error('solid: height must be more than 0.');
    // A radius counts as on a circle template: the body is 2 * radius + 1 cells across.
    const r = radius === null ? 0 : radius + 0.5;
    const [sx, sy, sz] = size ?? [];
    const high = kind === 'wedge' ? HORIZONTAL[direction(args.facing ?? 'east')] : null;
    // Wedge: full height on the side `facing` names, tapering to nothing on the opposite side.
    const fraction = (px: number, pz: number) => {
      const [hx, hz] = high!;
      const toHigh = hx > 0 ? at[0] + sx - px : hx < 0 ? px - at[0] : hz > 0 ? at[2] + sz - pz : pz - at[2];
      return 1 - toHigh / (hx !== 0 ? sx : sz);
    };
    const inBox = (px: number, pz: number) => px >= at[0] && px < at[0] + sx && pz >= at[2] && pz < at[2] + sz;
    const cy = at[1] + 0.5;
    const column = ({
      box: (px, pz) => (inBox(px, pz) ? [at[1], at[1] + sy] : []),
      wedge: (px, pz) => (inBox(px, pz) ? [at[1], at[1] + sy * fraction(px, pz)] : []),
      cylinder: (px, pz) => (Math.hypot(px - cx, pz - cz) < r ? [at[1], at[1] + height] : []),
      cone: (px, pz) => { const d = Math.hypot(px - cx, pz - cz); return d < r ? [at[1], at[1] + height * (1 - d / r)] : []; },
      pyramid: (px, pz) => { const m = Math.max(Math.abs(px - cx), Math.abs(pz - cz)); return m < r ? [at[1], at[1] + height * (1 - m / r)] : []; },
      sphere: (px, pz) => { const d = Math.hypot(px - cx, pz - cz); return d < r ? [cy - Math.sqrt(r * r - d * d), cy + Math.sqrt(r * r - d * d)] : []; },
      ellipsoid: (px, pz) => {
        const q = ((px - cx) / (sx / 2)) ** 2 + ((pz - cz) / (sz / 2)) ** 2;
        return q < 1 ? [cy - (sy / 2) * Math.sqrt(1 - q), cy + (sy / 2) * Math.sqrt(1 - q)] : [];
      },
      torus: (px, pz) => {
        const d = Math.abs(Math.hypot(px - cx, pz - cz) - r);
        return d < tube ? [cy - Math.sqrt(tube * tube - d * d), cy + Math.sqrt(tube * tube - d * d)] : [];
      },
    } as Record<string, (px: number, pz: number) => number[]>)[kind];
    const [ex, ey, ez] = ({ cylinder: [r, height, r], cone: [r, height, r], pyramid: [r, height, r], sphere: [r, r, r], ellipsoid: [sx / 2, sy / 2, sz / 2], torus: [r + tube, tube, r + tube] } as Record<string, number[]>)[kind] ?? [sx, sy, sz];
    const centred = !(standing || kind === 'box' || kind === 'wedge');
    const [ox, oy, oz] = centred ? [cx, cy, cz] : [cx, at[1], cz];
    const bounds = {
      min: [Math.floor(ox - ex), Math.floor(oy - ey), Math.floor(oz - ez)],
      max: [Math.ceil(ox + ex) - 1, Math.ceil(oy + ey) - 1, Math.ceil(oz + ez) - 1],
    };
    const field: SurfaceField = { bounds, column };
    if (args.surface) {
      const options: ShellOptions = { detail: detailOf(args), soffit: args.soffit, shell: false };
      const body = compiled(ctx, args.material, field, options);
      return { box: body.box, emit: context => body.emit(context) };
    }
    // Whole blocks: a cell is part of the body when its centre is inside it.
    const block = picker(ctx.materials.resolve(args.material, 'material'), ctx.seed);
    const cells: number[][] = [];
    for (let z = bounds.min[2]; z <= bounds.max[2]; z++) {
      for (let x = bounds.min[0]; x <= bounds.max[0]; x++) {
        const span = column(x + 0.5, z + 0.5);
        if (!span.length) continue;
        for (let row = Math.ceil(span[0] - 0.5); row + 0.5 < span[1]; row++) cells.push([x, row, z]);
      }
    }
    return {
      box: boxOfPoints(cells),
      emit({ put }) {
        for (const [x, y, z] of cells) put(x, y, z, block(x, y, z));
      },
    };
  },
};

const MESH_FACES = 20000;

/** Where a·s² + 2·b·s + c is at most 0, or null where it never is. */
function within(a: number, b: number, c: number): [number, number] | null {
  const discriminant = b * b - a * c;
  if (discriminant < 0) return null;
  const root = Math.sqrt(discriminant);
  return [(-b - root) / a, (-b + root) / a];
}

/** Sorts spans and merges the ones that meet, so the compiler sees them as separate pieces. */
function mergeSpans(spans: number[][]): number[][] {
  const merged: number[][] = [];
  for (const [lo, hi] of spans.sort((left, right) => left[0] - right[0])) {
    const last = merged.at(-1);
    if (last && lo <= last[1] + 1e-9) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  return merged;
}

/**
 * The Y interval in which the vertical line through (px, pz) lies within
 * `reach` of a segment. A capsule is convex, so that interval is one span,
 * found as the least start and the greatest end of its parts.
 */
function segmentSpan([ax, ay, az]: number[], [bx, by, bz]: number[], px: number, pz: number, reach: number): number[][] {
  const ux = bx - ax; const uy = by - ay; const uz = bz - az;
  const length = Math.hypot(ux, uy, uz) || 1;
  const nx = ux / length; const ny = uy / length; const nz = uz / length;
  const ex = px - ax; const ez = pz - az;
  const along = ex * nx + ez * nz;
  // Squared distance to the segment's line, a quadratic in s = y - ay: c0 + 2 c1 s + k s².
  const c0 = ex * ex + ez * ez - along * along;
  const c1 = -along * ny;
  const k = 1 - ny * ny;
  let low = Infinity;
  let high = -Infinity;
  // The reach around an endpoint, in s.
  const around = ([x, y, z]: number[]): [number, number] | null => {
    const gap = reach * reach - (px - x) ** 2 - (pz - z) ** 2;
    return gap >= 0 ? [y - ay - Math.sqrt(gap), y - ay + Math.sqrt(gap)] : null;
  };
  const take = (from: number, to: number) => {
    if (from <= to) { low = Math.min(low, from); high = Math.max(high, to); }
  };
  const clipped = (span: [number, number] | null, limit: number, below: boolean) => span && take(below ? span[0] : Math.max(span[0], limit), below ? Math.min(span[1], limit) : span[1]);
  const first = [ax, ay, az]; const second = [bx, by, bz];
  if (Math.abs(ny) < 1e-12) {
    // A level segment: the foot of the line is fixed, on the segment or off one end of it.
    if (along < 0 || along > length) {
      const side = around(along < 0 ? first : second);
      if (side) take(...side);
    } else if (reach * reach >= c0) take(-Math.sqrt(reach * reach - c0), Math.sqrt(reach * reach - c0));
  } else {
    // Where the foot of the line runs along the segment, and what lies before and after that.
    const enter = -along / ny; const leave = (length - along) / ny;
    const from = Math.min(enter, leave); const to = Math.max(enter, leave);
    // A vertical segment keeps one distance from the line all the way along.
    const foot = k < 1e-12 ? (c0 <= reach * reach ? [from, to] : null) : within(k, c1, c0 - reach * reach);
    if (foot) take(Math.max(foot[0], from), Math.min(foot[1], to));
    clipped(around(ny > 0 ? first : second), from, true);
    clipped(around(ny > 0 ? second : first), to, false);
  }
  return low <= high ? [[low + ay, high + ay]] : [];
}

/**
 * Y intervals within `reach` of a triangle. A point is that close to the
 * triangle when its foot on the plane lies inside it, which bounds the line
 * by the plane's three edges and its distance from the plane, or when it is
 * that close to one of the edges.
 */
function triangleSpans(a: number[], b: number[], c: number[], px: number, pz: number, reach: number): number[][] {
  const spans: number[][] = [];
  const [u, v] = [[b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]];
  const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const size = Math.hypot(...normal);
  if (size > 1e-12) {
    // The point's signed distance from the plane is (normal.y * y + offset) / size.
    const offset = normal[0] * (px - a[0]) - normal[1] * a[1] + normal[2] * (pz - a[2]);
    let from = -Infinity;
    let to = Infinity;
    if (Math.abs(normal[1]) < 1e-12) {
      if (Math.abs(offset) > reach * size) { from = 1; to = 0; }
    } else {
      const near = (-reach * size - offset) / normal[1];
      const far = (reach * size - offset) / normal[1];
      from = Math.max(from, Math.min(near, far));
      to = Math.min(to, Math.max(near, far));
    }
    for (let edge = 0; edge < 3 && from <= to; edge++) {
      const p = [a, b, c][edge]; const q = [a, b, c][(edge + 1) % 3]; const r = [a, b, c][(edge + 2) % 3];
      const e = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
      let m = [normal[1] * e[2] - normal[2] * e[1], normal[2] * e[0] - normal[0] * e[2], normal[0] * e[1] - normal[1] * e[0]];
      if (m[0] * (r[0] - p[0]) + m[1] * (r[1] - p[1]) + m[2] * (r[2] - p[2]) > 0) m = m.map(value => -value);
      // Inside the edge: m · (point - p) is at most 0.
      const limit = m[0] * p[0] + m[1] * p[1] + m[2] * p[2] - m[0] * px - m[2] * pz;
      if (Math.abs(m[1]) < 1e-12) { if (limit < -1e-9) { from = 1; to = 0; } }
      else if (m[1] > 0) to = Math.min(to, limit / m[1]);
      else from = Math.max(from, limit / m[1]);
    }
    if (from <= to) spans.push([from, to]);
  }
  for (const [p, q] of [[a, b], [b, c], [c, a]]) spans.push(...segmentSpan(p, q, px, pz, reach));
  return mergeSpans(spans);
}

const surface: Step = {
  op: 'surface',
  summary: 'A surface of your own: a height map, a height expression in world x and z, or a triangle mesh, compiled into stairs and slabs.',
  part: true,
  args: {
    at: { type: 'position', required: true, description: 'Origin cell. Mesh vertices and height-map rows count from it; a height expression does not: its x and z are world coordinates.' },
    rows: { type: 'any', description: 'Height map: an array of heights per row, rows along +z from at and each row along +x.' },
    cell: { type: 'any', description: '[x, z] blocks per height map cell. Default [1, 1].' },
    size: { type: 'any', description: '[x, z] extent in blocks, for height expressions. The surface covers size[0] cells along +x from at and size[1] along +z.' },
    height: { type: 'string', raw: true, description: 'Expression for the height of the surface above at, worked out in world x and z: "= 2 * sin(x / 3) * cos(z / 4)". u and v are the same point counted from at: u = (x - at.x) / size[0] and v = (z - at.z) / size[1], so u is 0 at at and grows by 1/size[0] a cell; "= 6 * u" is a ramp along +x. The result is a height above the Y of at, not an absolute Y.' },
    base: { type: 'string', raw: true, description: 'Expression for the height of the bottom of a solid surface, in the same world x and z (and u, v) as height, and above the Y of at. Default 0.' },
    solid: { type: 'boolean', description: 'Fill from the surface down to base instead of building a shell. Default true for rows and height, false for a mesh.' },
    mesh: { type: 'any', description: '{ vertices: [[x, y, z], …], faces: [[a, b, c], …] } with vertex indices; faces may have four corners. A shell follows open and closed meshes alike; solid needs a closed one.' },
    thickness: THICKNESS,
    material: { ...MATERIAL, required: true },
    soffit: MATERIAL,
    detail: DETAIL,
  },
  plan(args, ctx) {
    const at = cell(args.at, 'at');
    const thickness = positive(args.thickness ?? 1, 'thickness');
    const solid = args.solid ?? (args.mesh === undefined ? true : false);
    let field: SurfaceField;
    if (args.mesh !== undefined) {
      const { vertices, faces } = args.mesh ?? {};
      if (!Array.isArray(vertices) || !vertices.length || !Array.isArray(faces) || !faces.length) throw new Error('surface: mesh needs vertices [[x, y, z], …] and faces [[a, b, c], …].');
      if (faces.length > MESH_FACES) throw new Error(`surface: the mesh has ${faces.length} faces; the limit is ${MESH_FACES}.`);
      const points: number[][] = vertices.map((vertex, index) => {
        if (!Array.isArray(vertex) || vertex.length !== 3 || !vertex.every(value => typeof value === 'number' && Number.isFinite(value))) throw new Error(`surface: mesh vertices[${index}] must be [x, y, z].`);
        return vertex.map((value, axis) => value + at[axis]);
      });
      const triangles: { a: number[]; b: number[]; c: number[]; minX: number; maxX: number; minZ: number; maxZ: number }[] = [];
      faces.forEach((face, index) => {
        if (!Array.isArray(face) || face.length < 3 || !face.every(i => Number.isInteger(i) && points[i])) throw new Error(`surface: mesh faces[${index}] must list at least three vertex indices.`);
        for (let corner = 1; corner + 1 < face.length; corner++) {
          const [a, b, c] = [points[face[0]], points[face[corner]], points[face[corner + 1]]];
          triangles.push({ a, b, c, minX: Math.min(a[0], b[0], c[0]), maxX: Math.max(a[0], b[0], c[0]), minZ: Math.min(a[2], b[2], c[2]), maxZ: Math.max(a[2], b[2], c[2]) });
        }
      });
      const axes = [0, 1, 2].map(axis => points.map(entry => entry[axis]));
      const reach = thickness / 2;
      field = {
        bounds: {
          min: axes.map((values, axis) => Math.floor(Math.min(...values) - (axis === 1 ? 0 : reach))),
          max: axes.map((values, axis) => Math.ceil(Math.max(...values) + (axis === 1 ? reach : 0)) - 1),
        },
        // A solid is where a vertical line is inside the closed mesh, between an odd number of crossings.
        // A shell is everywhere within half the thickness of the surface, whatever way its faces lean.
        column(px, pz) {
          if (solid) {
            const hits: number[] = [];
            for (const { a, b, c, minX, maxX, minZ, maxZ } of triangles) {
              if (px < minX || px > maxX || pz < minZ || pz > maxZ) continue;
              const d = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2]);
              if (!d) continue;
              const l1 = ((b[2] - c[2]) * (px - c[0]) + (c[0] - b[0]) * (pz - c[2])) / d;
              const l2 = ((c[2] - a[2]) * (px - c[0]) + (a[0] - c[0]) * (pz - c[2])) / d;
              const l3 = 1 - l1 - l2;
              if (l1 >= -1e-9 && l2 >= -1e-9 && l3 >= -1e-9) hits.push(l1 * a[1] + l2 * b[1] + l3 * c[1]);
            }
            hits.sort((left, right) => left - right);
            // Faces that share an edge cross a line on that edge twice; such pairs cancel.
            const unique: number[] = [];
            let run = 0;
            for (const [index, hit] of hits.entries()) {
              if (index + 1 < hits.length && hits[index + 1] - hit < 1e-7) run++;
              else { if (run % 2 === 0) unique.push(hit); run = 0; }
            }
            return unique;
          }
          const spans: number[][] = [];
          for (const { a, b, c, minX, maxX, minZ, maxZ } of triangles) {
            if (px < minX - reach || px > maxX + reach || pz < minZ - reach || pz > maxZ + reach) continue;
            spans.push(...triangleSpans(a, b, c, px, pz, reach));
          }
          return mergeSpans(spans).flat();
        },
      };
    } else if (args.rows !== undefined) {
      const rows = args.rows;
      if (!Array.isArray(rows) || !rows.length || rows.some(row => !Array.isArray(row) || !row.length || row.length !== rows[0].length || row.some(value => typeof value !== 'number' || !Number.isFinite(value)))) {
        throw new Error('surface: rows must be a non-empty array of equal rows of numbers.');
      }
      const step = args.cell ?? [1, 1];
      if (!Array.isArray(step) || step.length !== 2 || !step.every(value => Number.isInteger(value) && value > 0)) throw new Error('surface: cell must be [x, z] blocks per height map cell.');
      const [stepX, stepZ] = step;
      const [depth, breadth] = [rows.length, rows[0].length];
      const node = (i: number, j: number) => rows[Math.min(j, depth - 1)][Math.min(i, breadth - 1)];
      const height = (px: number, pz: number) => {
        const gx = clamp((px - at[0]) / stepX, 0, breadth - 1);
        const gz = clamp((pz - at[2]) / stepZ, 0, depth - 1);
        const [i, j] = [Math.min(breadth - 1, Math.floor(gx)), Math.min(depth - 1, Math.floor(gz))];
        return at[1] + lerp(lerp(node(i, j), node(i + 1, j), gx - i), lerp(node(i, j + 1), node(i + 1, j + 1), gx - i), gz - j);
      };
      const values = rows.flat();
      const low = at[1] + Math.min(...values) - thickness - 1;
      const high = at[1] + Math.max(...values) + 1;
      field = {
        bounds: { min: [at[0], Math.floor(solid ? at[1] : low), at[2]], max: [at[0] + (breadth - 1) * stepX - 1, Math.ceil(high), at[2] + (depth - 1) * stepZ - 1] },
        column(px, pz) {
          const upper = height(px, pz);
          const lower = solid ? at[1] : upper - thickness;
          return upper > lower ? [lower, upper] : [];
        },
      };
    } else {
      if (typeof args.height !== 'string') throw new Error('surface: give rows, height or mesh.');
      const size = args.size;
      if (!Array.isArray(size) || size.length !== 2 || !size.every(value => Number.isInteger(value) && value > 0)) throw new Error('surface: height expressions need size [x, z].');
      const [width, depth] = size;
      const run = (text: string, x: number, z: number) => {
        const value = ctx.evaluate(text, { x, z, u: (x - at[0]) / width, v: (z - at[2]) / depth });
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`surface: "${text}" must work out to a number in x, z, u and v.`);
        return value + at[1];
      };
      const height = (px: number, pz: number) => run(args.height, px, pz);
      const base: ((px: number, pz: number) => number) | null = args.base !== undefined ? (px, pz) => run(args.base, px, pz) : solid ? () => at[1] : null;
      let low = at[1];
      let high = at[1];
      for (let z = at[2]; z <= at[2] + depth; z++) {
        for (let x = at[0]; x <= at[0] + width; x++) {
          low = Math.min(low, height(x, z), base ? base(x, z) : height(x, z) - thickness);
          high = Math.max(high, height(x, z));
        }
      }
      field = {
        bounds: { min: [at[0], Math.floor(low) - 2, at[2]], max: [at[0] + width - 1, Math.ceil(high) + 2, at[2] + depth - 1] },
        column(px, pz) {
          const upper = height(px, pz);
          const lower = base ? base(px, pz) : upper - thickness;
          return upper > lower ? [lower, upper] : [];
        },
      };
    }
    const options: ShellOptions = { detail: detailOf(args), soffit: args.soffit, shell: !solid };
    const body = compiled(ctx, args.material, field, options);
    return { box: body.box, emit: context => body.emit(context) };
  },
};

const CURVE_KINDS = ['polyline', 'catenary', 'bezier', 'spline'];

const curve: Step = {
  op: 'curve',
  summary: 'A line of blocks along a polyline, Bézier curve, spline or catenary, with an optional thickness.',
  part: true,
  args: {
    points: { type: 'any', required: true, description: 'Two or more points [x, y, z]: the corners of a polyline, the control points of a bezier or spline, or the two ends of a catenary. Coordinates may be fractional: a whole coordinate names a cell, 3.5 sits between cells 3 and 4. Each sample is rounded to the nearest cell when the blocks are laid.' },
    kind: { type: 'polyline|catenary|bezier|spline', default: 'polyline', description: 'How the line runs between the points: straight stretches, a drooping catenary, a bezier through its control points, or a smooth spline.' },
    radius: { type: 'scalar', default: 0, description: 'Thickness: every cell whose centre lies within it of the curve. 0 for one cell per sample.' },
    sag: { type: 'scalar', description: 'Catenary: how far it droops in the middle. Default a fifth of its length.' },
    step: { type: 'scalar', default: 0.25, description: 'Distance between samples.' },
    material: { ...MATERIAL, required: true },
  },
  plan(args, ctx) {
    if (!Array.isArray(args.points) || args.points.length < 2) throw new Error('curve: points must list at least two points.');
    const points: number[][] = args.points.map((entry, index) => point(entry, `points[${index}]`));
    const kind = args.kind ?? 'polyline';
    if (!CURVE_KINDS.includes(kind)) throw new Error(`curve: kind must be one of ${CURVE_KINDS.join(', ')}.`);
    const radius = args.radius ?? 0;
    if (typeof radius !== 'number' || !(radius >= 0)) throw new Error('curve: radius must be a number of 0 or more.');
    const span = Math.hypot(...points.at(-1)!.map((value, axis) => value - points[0][axis]));
    const sag = kind === 'catenary' ? (args.sag ?? span / 5) : 0;
    const { samples } = sampleCurve(points, kind, positive(args.step ?? 0.25, 'step'), sag);
    const cells = new Map<string, number[]>();
    const reach = Math.ceil(radius + 0.5);
    for (const { pos } of samples) {
      // A cell is named by its min corner and its centre lies half a block on, as does the point `pos` names.
      // A sample that falls between two cells rounds to the nearer one, so a fractional point settles into a cell.
      const base = pos.map(value => Math.floor(value + 0.5));
      const offset = pos.map((value, axis) => base[axis] - value);
      for (let dy = -reach; dy <= reach; dy++) {
        for (let dz = -reach; dz <= reach; dz++) {
          for (let dx = -reach; dx <= reach; dx++) {
            if (radius > 0 ? Math.hypot(dx + offset[0], dy + offset[1], dz + offset[2]) > radius + 1e-9 : dx || dy || dz) continue;
            const found = [base[0] + dx, base[1] + dy, base[2] + dz];
            cells.set(found.join(','), found);
          }
        }
      }
    }
    const list = [...cells.values()];
    const block = picker(ctx.materials.resolve(args.material, 'material'), ctx.seed);
    return {
      box: boxOfPoints(list),
      emit({ put }) {
        for (const [x, y, z] of list) put(x, y, z, block(x, y, z));
      },
    };
  },
};

export default [roof, dome, vault, arch, stairs, tower, solid, surface, curve];
