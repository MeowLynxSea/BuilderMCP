// Architectural steps: floors, walls with openings, columns, colonnades,
// string courses, railings and holes cut into existing walls.

import { FULL, SLAB_BOTTOM, SLAB_TOP, stairId, WALL_POST } from '../shapes.ts';
import { OPPOSITE } from '../math.ts';
import { picker } from '../materials.ts';
import { boxOver, cell, coordinate, count, direction, fillPolygon, footprint, HORIZONTAL, lineRuns, MATERIAL_DESCRIPTION, nameOfVector, planAt, planOnly, railMaterial, shown, wallRun, type WallCell } from './common.ts';
import type { BlockState, Box, Ctx, Emit, Facing, Refs, StateSpec, Step, StepArgs } from '../types.ts';

/** One block state chosen per cell: what a material mix resolves to. */
type StateFn = (x: number, y: number, z: number) => BlockState | null;

/** A door leaf a plan guards: where it stands, and the state to compare against. */
type Guard = [number, number, number, BlockState];

/** The head of an opening. */
type ArchKind = 'flat' | 'round' | 'pointed' | 'corbel';

/** What an opening is. */
type OpeningKind = 'door' | 'window' | 'hole';

/** One opening of a wall, as openingSpec works it out, with the door leaves withDoors adds. */
interface Opening {
  kind: OpeningKind;
  sill: number;
  height: number;
  arch: ArchKind;
  radius: number;
  archRows: number;
  start: number;
  end: number;
  centre: number;
  doorCells: number[];
  frame: StateFn | null;
  glass: StateFn | null;
  door: string | null;
  facing: Facing | null;
  leaves?: BlockState[][];
}

/** An opening of a ring of walls, with the edges it may sit on. */
interface PlacedOpening {
  edges: number[];
  on(from: number[], to: number[]): unknown;
}

/** What makeRun reads. */
interface RunSpec {
  cells: WallCell[];
  from: number[];
  to: number[];
  y: number;
  height: number;
  material: unknown;
  base: unknown;
  openings?: unknown[];
  label: string;
  edge?: number;
}

/** What a wall run's emit reads: the plan's emit, plus the anchors and guards of the whole part. */
type RunContext = Emit & { refs?: Refs; guards?: Guard[] };

/** One wall run: cells, materials, openings, and the emit that writes it. */
interface Run {
  emit(context: RunContext): void;
}

/** One column, with its extent and emit. */
interface ColumnPart {
  cells: number[][];
  bottom: number;
  top: number;
  emit(context: Emit): void;
}

/** One arch between two neighbouring columns of a colonnade. */
interface ColonnadeArch {
  span: number;
  ring: { cells: number[][]; rise: number };
  start: number[];
  spring: number;
  alongX: boolean;
}

const LEVEL = { type: 'scalar', description: 'Y of the lowest row. "@level:NAME" refers to a named level.' };
const MATERIAL = { type: 'material', description: MATERIAL_DESCRIPTION };
const OPENINGS = { type: 'any', description: 'A number places a door at that distance from the wall start. An object is { at, width, height, sill, arch, kind, frame, glass, door, facing }.' };
const OPENING_FIELDS = ['at', 'width', 'height', 'sill', 'arch', 'kind', 'frame', 'glass', 'door', 'facing', 'side'];
const ARCHES = ['flat', 'round', 'pointed', 'corbel'];

/** Whether an opening removes a wall cell. `along` counts from the wall start, `row` from the wall bottom. */
function cut(opening: Opening, along: number, row: number): boolean {
  if (along < opening.start || along > opening.end || row < opening.sill || row >= opening.sill + opening.height) return false;
  const archRow = row - opening.sill - opening.height + opening.archRows;
  if (archRow < 0) return true;
  const offset = along - opening.centre;
  if (opening.arch === 'round') return Math.hypot(offset, archRow + 0.5) < opening.radius;
  if (opening.arch === 'pointed') return Math.hypot(Math.abs(offset) + opening.radius, archRow + 0.5) < 2 * opening.radius;
  return Math.abs(offset) <= opening.radius - 0.5 - archRow;
}

function openingSpec(raw: unknown, index: number, length: number, ctx: Ctx, label: string, edge = 0): Opening {
  const tag = `${label}[${index}]`;
  const input = (typeof raw === 'number' ? { at: raw } : raw) as {
    at?: unknown; kind?: unknown; arch?: unknown; width?: unknown; height?: unknown; sill?: unknown; frame?: unknown; glass?: unknown; door?: unknown; facing?: unknown;
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`${tag} must be a number or an object.`);
  const unknown = Object.keys(input).find(key => !OPENING_FIELDS.includes(key));
  if (unknown) throw new Error(`Unknown field "${unknown}" in ${tag}. Supported: ${OPENING_FIELDS.join(', ')}.`);
  if (typeof input.at !== 'number' || !Number.isFinite(input.at)) throw new Error(`${tag} needs "at": the distance from the start of the wall to the centre of the opening.`);
  const kind = (input.kind ?? 'door') as OpeningKind;
  if (!['door', 'window', 'hole'].includes(kind)) throw new Error(`${tag}: kind must be door, window or hole.`);
  const arch = (input.arch ?? 'flat') as ArchKind;
  if (!ARCHES.includes(arch)) throw new Error(`${tag}: arch must be ${ARCHES.join(', ')}.`);
  const width = count((input.width ?? (kind === 'window' ? 2 : 1)) as number, `${tag} width`);
  const radius = width / 2;
  const archRows = { flat: 0, round: Math.max(0, Math.ceil(radius - 0.5)), pointed: Math.ceil(radius * 1.732), corbel: Math.max(0, Math.floor(radius)) }[arch];
  const glass = input.glass === false ? null : input.glass ?? (kind === 'window' ? 'glass_pane' : null);
  const door = input.door === false ? null : input.door ?? (kind === 'door' ? true : null);
  // A door two rows tall fills its opening; a doorway without one stands three rows.
  const height = count((input.height ?? (door ? 2 : kind === 'window' ? 2 : 3)) as number, `${tag} height`);
  if (height < archRows) throw new Error(`${tag}: height must be at least ${archRows} for a ${arch} arch ${width} wide.`);
  const start = Math.round(input.at - (width - 1) / 2);
  if (start < edge || start + width > length - edge) throw new Error(`${tag} lies outside the wall, which is ${length} long${edge ? `, or reaches a corner cell, which two walls share` : ''}.`);
  const mix = (value: unknown, name: string): StateFn => picker(ctx.materials.resolve(value, `${tag} ${name}`), ctx.seed);
  const centre = start + (width - 1) / 2;
  return {
    kind, sill: count((input.sill ?? (kind === 'window' ? 1 : 0)) as number, `${tag} sill`, 0), height, arch, radius, archRows,
    start, end: start + width - 1, centre,
    // A door takes the middle cell, or the middle two as a pair; the rest of a wider opening stays wall beside it.
    doorCells: width % 2 ? [centre] : [centre - 0.5, centre + 0.5],
    frame: input.frame ? mix(input.frame, 'frame') : null,
    // A window holds glass and a door a door of oak, unless the opening says otherwise.
    glass: glass ? mix(glass === true ? 'glass_pane' : glass, 'glass') : null,
    door: door ? (door === true ? 'oak_door' : `${String(door).replace(/^minecraft:/, '').replace(/_door$/, '')}_door`) : null,
    facing: input.facing ? direction(input.facing as string, `${tag} facing`) : null,
  };
}

/** States of a door's leaves. A pair swings apart, so the leaf further along hinges on its other side. */
function withDoors(spec: Opening, facing: string, ctx: Ctx, label: string): Opening {
  if (!spec.door) return spec;
  const door = spec.door;
  spec.leaves = spec.doorCells.map((_, position) => ['lower', 'upper'].map(half => ctx.materials.resolve({
    name: door, properties: { half, facing: spec.facing ?? facing, hinge: position ? 'right' : 'left', open: 'false' },
  }, label)[0].state));
  return spec;
}

/**
 * Each opening of a ring of walls, with the edges it goes in and a way to
 * place it on one of them: by side, a direction the edge faces or its index,
 * and by at, a coordinate along the edge or a distance from where it starts.
 */
function placeOpenings(raw: unknown, points: number[][], label: string): PlacedOpening[] {
  const inside = new Set(fillPolygon(points).map(([x, z]) => `${x},${z}`));
  // The way an edge faces, as the side of the footprint it lies on.
  const facing = (from: number[], to: number[]): string => {
    const [dx, dz] = [to[0] - from[0], to[1] - from[1]];
    const length = Math.hypot(dx, dz) || 1;
    const [mx, mz] = [from[0] + dx / 2 + 0.5, from[1] + dz / 2 + 0.5];
    const flip = inside.has(`${Math.floor(mx - dz / length * 1.5)},${Math.floor(mz + dx / length * 1.5)}`) ? -1 : 1;
    // The nearer axis of the normal, as stairs and doors face one way.
    return nameOfVector(Math.abs(dz) >= Math.abs(dx) ? [Math.sign(-dz) * flip, 0] : [0, Math.sign(dx) * flip]);
  };
  return ((raw ?? []) as unknown[]).map((opening, index) => {
    const input = (typeof opening === 'number' ? { at: opening } : opening) as { side?: unknown; at?: unknown };
    const tag = `${label} openings[${index}]`;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`${tag} must be a number or an object.`);
    if (input.side === undefined) throw new Error(`${tag} needs side: north, east, south or west, or the index of a footprint edge, counting from its first point.`);
    const edges = typeof input.side === 'number' ? [input.side] : points.map((from, edge) => (HORIZONTAL[input.side as Facing] && facing(from, points[(edge + 1) % points.length]) === input.side ? edge : -1)).filter(edge => edge >= 0);
    if (typeof input.side === 'number' && (!Number.isInteger(input.side) || input.side < 0 || input.side >= points.length)) throw new Error(`${tag}: side ${shown(input.side)} is not an edge of the footprint, which has ${points.length}.`);
    if (!edges.length) throw new Error(`${tag}: the footprint has no side facing ${shown(input.side)}. It faces ${[...new Set(points.map((from, edge) => facing(from, points[(edge + 1) % points.length])))].join(', ')}.`);
    return {
      edges,
      on(from: number[], to: number[]) {
        if (typeof input.at === 'number' || input.at === undefined) return input;
        // A coordinate names where the opening is along the edge, whichever way the edge runs.
        const axis = (input.at && (Object.hasOwn(input.at, 'x') ? 0 : Object.hasOwn(input.at, 'z') ? 1 : -1)) as number;
        if (axis < 0 || from[1 - axis] !== to[1 - axis]) throw new Error(`${tag}: at ${shown(input.at)} needs an axis-aligned side; give its distance from where the side starts.`);
        return { ...input, at: Math.abs((input.at as Record<'x' | 'z', number>)[axis === 0 ? 'x' : 'z'] - from[axis]) };
      },
    };
  });
}

/** One wall run: cells, materials, openings, and the emit that writes it. */
function makeRun(ctx: Ctx, { cells, from, to, y, height, material, base, openings, label, edge = 0 }: RunSpec): Run {
  const length = Math.max(...cells.map(entry => entry.along)) + 1;
  const wall = picker(ctx.materials.resolve(material, `${label} material`), ctx.seed);
  const plinth = base && typeof base === 'object' ? {
    height: count(((base as { height?: unknown }).height ?? 1) as number, `${label} base.height`, 0),
    state: picker(ctx.materials.resolve((base as { material?: unknown }).material ?? material, `${label} base.material`), ctx.seed),
  } : null;
  const normal = nameOfVector([-Math.sign(to[1] - from[1]), Math.sign(to[0] - from[0])]) ?? 'east';
  const specs = (openings ?? []).map((raw, index) => {
    return withDoors(openingSpec(raw, index, length, ctx, `${label} openings`, edge), normal, ctx, `${label} openings door`);
  });
  const byAlong = new Map<number, WallCell[]>();
  for (const entry of cells) {
    if (!byAlong.has(entry.along)) byAlong.set(entry.along, []);
    byAlong.get(entry.along)!.push(entry);
  }
  return {
    // guards takes [x, y, z, state] for each leaf of a door, for the caller to see it still stands at the end.
    emit({ put, refs, guards }: RunContext) {
      for (const { x, z, along } of cells) {
        for (let row = 0; row < height; row++) {
          const opening = specs.find(spec => along >= spec.start && along <= spec.end && row >= spec.sill && row < spec.sill + spec.height);
          // A door fills two rows of its opening; beside it those rows are wall, not hole.
          const leaf = opening?.leaves ? opening.doorCells.indexOf(along) : -1;
          if (leaf >= 0 && row < opening!.sill + 2) continue;
          const besideDoor = opening?.leaves && row < opening.sill + 2;
          if (opening && !besideDoor && cut(opening, along, row)) put(x, y + row, z, opening.glass ? opening.glass(x, y + row, z) : null);
          else put(x, y + row, z, plinth && row < plinth.height ? plinth.state(x, y + row, z) : wall(x, y + row, z));
        }
      }
      for (const opening of specs) {
        for (let along = opening.start - 1; along <= opening.end + 1; along++) {
          for (let row = Math.max(0, opening.sill - 1); row <= Math.min(height - 1, opening.sill + opening.height); row++) {
            if (opening.frame && !cut(opening, along, row)) {
              for (const { x, z } of byAlong.get(along) ?? []) put(x, y + row, z, opening.frame(x, y + row, z));
            }
          }
        }
        opening.leaves?.forEach((leaf, position) => {
          const target = byAlong.get(opening.doorCells[position])?.[0];
          if (!target) return;
          // The first door is an anchor, "@walls.door", for whatever leads up to it.
          if (refs && !refs.door) refs.door = [target.x, y + opening.sill, target.z];
          guards?.push([target.x, y + opening.sill, target.z, leaf[0]]);
          put(target.x, y + opening.sill, target.z, leaf[0]);
          if (opening.sill + 1 < height) {
            guards?.push([target.x, y + opening.sill + 1, target.z, leaf[1]]);
            put(target.x, y + opening.sill + 1, target.z, leaf[1]);
          }
        });
      }
    },
  };
}

function coping(ctx: Ctx, cap: 'none' | 'slab' | 'wall' | 'fence', input: string | StateSpec): BlockState | null {
  if (cap === 'none') return null;
  const shapes = ctx.materials.shapeStates(input);
  const state = {
    slab: shapes.slab ? shapes.states[SLAB_BOTTOM] : null,
    wall: shapes.wall ? shapes.states[WALL_POST] : null,
    fence: shapes.family.fence ? ctx.materials.resolve(shapes.family.fence, 'cap fence')[0].state : null,
  }[cap];
  if (!state && !ctx.materials.has(shapes.family.base)) return shapes.states[FULL];
  if (!state) throw new Error(`cap "${cap}" needs a material family with that block. Set cap_material.`);
  return state;
}

function columnPoints(args: StepArgs): number[][] {
  const points: number[][] = [];
  if (args.at !== undefined) {
    for (const value of Array.isArray(args.at) && Array.isArray(args.at[0]) ? args.at : [args.at]) points.push(planOnly(value, 'at'));
  }
  if (args.grid) {
    const { x, z } = args.grid;
    if (!Array.isArray(x) || !x.length || !Array.isArray(z) || !z.length) throw new Error('grid needs non-empty x and z arrays of cell coordinates.');
    for (const row of z) for (const column of x) points.push(planOnly([column, row], 'grid'));
  }
  if (!points.length) throw new Error('Give at, or grid.');
  return points;
}

/** A column centred on a plan cell; even sizes extend toward negative coordinates. */
function column(ctx: Ctx, args: StepArgs, at: number[], y: number): ColumnPart {
  const size = count(args.size ?? 1, 'size');
  if (size > 6) throw new Error('size must be at most 6.');
  const height = count(args.height ?? 4, 'height');
  const low = -Math.floor(size / 2);
  const area = (extra: number): number[][] => {
    const cells: number[][] = [];
    for (let dz = low - extra; dz < low + size + extra; dz++) for (let dx = low - extra; dx < low + size + extra; dx++) cells.push([at[0] + dx, at[1] + dz]);
    return cells;
  };
  const shaft = picker(ctx.materials.resolve(args.material, 'material'), ctx.seed);
  const end = (kind: unknown, material: string | StateSpec, slab: number, label: string): { cells: number[][]; state: StateFn } | null => {
    if (kind === undefined || kind === 'none') return null;
    if (kind === 'slab') {
      const shapes = ctx.materials.shapeStates(material ?? args.material);
      if (!shapes.slab) throw new Error(`${label} "slab" needs a material family with a slab block.`);
      return { cells: area(0), state: () => shapes.states[slab] };
    }
    if (kind === 'block') return { cells: area(1), state: picker(ctx.materials.resolve(material ?? args.material, `${label} material`), ctx.seed) };
    throw new Error(`${label} must be none, slab or block.`);
  };
  const base = end(args.base, args.base_material, SLAB_TOP, 'base');
  const capital = end(args.capital, args.capital_material, SLAB_BOTTOM, 'capital');
  return {
    cells: area(Math.max(base ? 1 : 0, capital ? 1 : 0)),
    bottom: y - (base ? 1 : 0),
    top: y + height - 1 + (capital ? 1 : 0),
    emit({ put }: Emit) {
      for (const [x, z] of area(0)) for (let row = 0; row < height; row++) put(x, y + row, z, shaft(x, y + row, z));
      if (base) for (const [x, z] of base.cells) put(x, y - 1, z, base.state(x, y - 1, z));
      if (capital) for (const [x, z] of capital.cells) put(x, y + height, z, capital.state(x, y + height, z));
    },
  };
}

/**
 * Cells of a one-block arch ring as [u, above]: u counts cells from the
 * opening's left edge, above from the row the arch springs from. The opening
 * is `span` cells wide; even spans centre it on the line between two cells.
 */
export function archRing(kind: string, span: number, rise = span / 2): { cells: number[][]; rise: number; jamb: number } {
  const radius = span / 2;
  const reach = Math.ceil(radius) + 2;
  const cells: number[][] = [];
  let top = 0;
  const big = kind === 'segmental' ? (rise ** 2 + radius ** 2) / (2 * rise) : 0;
  for (let above = 0; above <= reach; above++) {
    for (let u = -reach; u < span + reach; u++) {
      const offset = u - (span - 1) / 2;
      const height = above + 0.5;
      let ring = false;
      if (kind === 'round') ring = Math.hypot(offset, height) >= radius && Math.hypot(offset, height) < radius + 1;
      else if (kind === 'pointed') {
        const left = Math.hypot(offset + radius, height);
        const right = Math.hypot(offset - radius, height);
        ring = Math.max(left, right) >= 2 * radius && Math.min(left, right) < 2 * radius + 1;
      } else if (kind === 'segmental') ring = Math.hypot(offset, height + big - rise) >= big && Math.hypot(offset, height + big - rise) < big + 1;
      else if (kind === 'corbel') ring = Math.abs(offset) >= radius - above && Math.abs(offset) < radius - above + 1;
      if (ring) {
        cells.push([u, above]);
        top = Math.max(top, above + 1);
      }
    }
  }
  return { cells, rise: top, jamb: Math.ceil(radius) };
}

function rowPositions(from: number[], to: number[], args: StepArgs): number[][] {
  const dx = to[0] - from[0];
  const dz = to[1] - from[1];
  const length = Math.hypot(dx, dz);
  const total = args.count ?? (length ? Math.floor(length / count(args.spacing ?? 4, 'spacing')) + 1 : 1);
  const points: number[][] = [];
  for (let index = 0; index < total; index++) {
    points.push([Math.round(from[0] + dx * index / Math.max(1, total - 1)), Math.round(from[1] + dz * index / Math.max(1, total - 1))]);
  }
  return points;
}

const wallBody = {
  height: { type: 'integer', default: 3, description: 'Rows of wall.' },
  thickness: { type: 'integer', default: 1, description: 'Cells across. Extra cells grow to the right of from→to, which is inward for clockwise footprints.' },
  material: { ...MATERIAL, required: true },
  base: { type: 'any', description: 'Plinth: { height, material } replacing the lowest rows.' },
  cap: { type: 'none|slab|wall|fence', default: 'none', description: 'Coping on top, from cap_material or the material family.' },
  cap_material: MATERIAL,
};

const wall: Step = {
  op: 'wall',
  summary: 'Straight wall between two plan cells, with an optional plinth, coping and openings.',
  part: true,
  args: {
    from: { type: 'plan', required: true, description: '[x, z] or [x, y, z] start cell.' },
    to: { type: 'plan', required: true, description: '[x, z] or [x, y, z] end cell.' },
    y: LEVEL,
    ...wallBody,
    openings: OPENINGS,
  },
  plan(args, ctx) {
    const [from, y] = planAt(args.from, args.y, 'wall from');
    const [to] = planAt(args.to, y, 'wall to');
    const height = count(args.height, 'height');
    const cells = wallRun(from, to, count(args.thickness, 'thickness'));
    const run = makeRun(ctx, { cells, from, to, y, height, material: args.material, base: args.base, openings: args.openings, label: 'wall' });
    const top = coping(ctx, args.cap, args.cap_material ?? args.material);
    const refs: Refs = {};
    const guards: Guard[] = [];
    return {
      refs,
      guards,
      box: boxOver(cells, y, y + height - 1 + (top ? 1 : 0)),
      emit: context => {
        run.emit({ ...context, refs, guards });
        if (top) for (const { x, z } of cells) context.put(x, y + height, z, top);
      },
    };
  },
};

const walls: Step = {
  op: 'walls',
  summary: 'Closed ring of walls around a footprint: a rectangle from from/to, or a polygon of plan points.',
  part: true,
  args: {
    footprint: { type: 'any', description: 'Outline of the footprint: three or more [x, z] cells joined in order, or [minX, minZ, maxX, maxZ]. The walls stand on the outline cells.' },
    from: { type: 'plan2', description: 'Rectangle corner cell [x, z]. With to, the rectangle from from to to, corner cells included.' },
    to: { type: 'plan2', description: 'Opposite rectangle corner [x, z].' },
    y: { ...LEVEL, required: true },
    ...wallBody,
    openings: { ...OPENINGS, description: 'Openings per side: { side, at, width, height, sill, arch, kind, frame, glass, door, facing }. side is north, east, south or west, or the index of the footprint edge from its first point. at is { x: 7 } or { z: 5 }, the coordinate of the opening’s centre along the side, or its distance from where the side starts.' },
    posts: { type: 'material', description: 'Full-height corner posts of this material.' },
  },
  plan(args, ctx) {
    const points = footprint(args);
    const y = coordinate(args.y, 'y');
    const height = count(args.height, 'height');
    const runs: Run[] = [];
    const cells: WallCell[] = [];
    const openings = placeOpenings(args.openings, points, 'walls');
    for (let index = 0; index < points.length; index++) {
      const from = points[index];
      const to = points[(index + 1) % points.length];
      if (from[0] === to[0] && from[1] === to[1]) continue;
      const run = wallRun(from, to, count(args.thickness, 'thickness'));
      cells.push(...run);
      runs.push(makeRun(ctx, {
        cells: run, from, to, y, height, material: args.material, base: args.base, label: 'walls',
        openings: openings.filter(opening => opening.edges.includes(index)).map(opening => opening.on(from, to)),
        // A corner cell belongs to two runs, so an opening must leave it alone.
        edge: 1,
      }));
    }
    if (!cells.length) throw new Error('walls: the footprint has no edges.');
    const top = coping(ctx, args.cap, args.cap_material ?? args.material);
    const posts = args.posts ? picker(ctx.materials.resolve(args.posts, 'posts'), ctx.seed) : null;
    const corners = points.map(([x, z]) => cells.find(entry => entry.x === x && entry.z === z)).filter((entry): entry is WallCell => Boolean(entry));
    const refs: Refs = {};
    const guards: Guard[] = [];
    return {
      refs,
      guards,
      box: boxOver(cells, y, y + height - 1 + (top ? 1 : 0)),
      emit: context => {
        for (const run of runs) run.emit({ ...context, refs, guards });
        if (posts) for (const { x, z } of corners) for (let row = 0; row < height; row++) context.put(x, y + row, z, posts(x, y + row, z));
        if (top) for (const { x, z } of cells) context.put(x, y + height, z, top);
      },
    };
  },
};

const floor: Step = {
  op: 'floor',
  summary: 'Floor slab over a footprint, one or more rows thick, with an optional pattern and border.',
  part: true,
  args: {
    footprint: { type: 'any', description: 'Outline of the floor: three or more [x, z] cells joined in order, or [minX, minZ, maxX, maxZ]. Every cell on or inside it is laid.' },
    from: { type: 'plan2', description: 'Rectangle corner cell [x, z]. With to, the rectangle from from to to, corner cells included.' },
    to: { type: 'plan2', description: 'Opposite rectangle corner [x, z].' },
    y: { ...LEVEL, required: true, description: 'Y of the walking surface.' },
    thickness: { type: 'integer', default: 1, description: 'Rows, counted downward from y.' },
    material: { ...MATERIAL, required: true },
    fill: { type: 'material', description: 'Material of the rows below the surface. A mix is drawn per cell, so those rows come out speckled.' },
    pattern: { type: 'plain|checker|stripes|planks|grid|border', default: 'plain', description: 'checker and stripes alternate material and accent; planks picks from the material mix per plank, which groups a mix into planks instead of one block per cell; grid draws accent lines every spacing cells; border rings the edge with accent.' },
    accent: MATERIAL,
    axis: { type: 'x|z', default: 'x', description: 'Direction stripes or planks run.' },
    spacing: { type: 'integer', default: 4, description: 'Grid line spacing or plank length.' },
  },
  plan(args, ctx) {
    const cells = fillPolygon(footprint(args));
    if (!cells.length) throw new Error('floor: the footprint covers no cells.');
    const y = coordinate(args.y, 'y');
    const thickness = count(args.thickness, 'thickness');
    const mix = ctx.materials.resolve(args.material, 'material');
    const main = picker(mix, ctx.seed);
    const accent = args.accent ? picker(ctx.materials.resolve(args.accent, 'accent'), ctx.seed) : mix.length > 1 ? picker([mix[1]], ctx.seed) : null;
    const fill = args.fill ? picker(ctx.materials.resolve(args.fill, 'fill'), ctx.seed) : null;
    const spacing = count(args.spacing, 'spacing');
    const alongX = args.axis === 'x';
    if (['checker', 'stripes', 'grid', 'border'].includes(args.pattern) && !accent) throw new Error(`floor: pattern "${args.pattern}" needs accent.`);
    const inside = new Set(cells.map(([x, z]) => `${x},${z}`));
    const surface = (x: number, y2: number, z: number): BlockState => {
      const across = alongX ? z : x;
      switch (args.pattern) {
        case 'checker': return (x + z) % 2 === 0 ? main(x, y2, z) : accent!(x, y2, z);
        case 'stripes': return Math.abs(across) % 2 === 0 ? main(x, y2, z) : accent!(x, y2, z);
        case 'grid': return x % spacing === 0 || z % spacing === 0 ? accent!(x, y2, z) : main(x, y2, z);
        case 'border': return [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => inside.has(`${x + dx},${z + dz}`)) ? main(x, y2, z) : accent!(x, y2, z);
        case 'planks': {
          const segment = Math.floor(((alongX ? x : z) + across * 3) / spacing);
          let hash = Math.imul(segment, 73428767) ^ Math.imul(across, 912931) ^ ctx.seed;
          hash = Math.imul(hash ^ (hash >>> 13), 1274126177);
          return mix[((hash ^ (hash >>> 16)) >>> 0) % mix.length].state;
        }
        default: return main(x, y2, z);
      }
    };
    return {
      box: boxOver(cells, y - thickness + 1, y),
      emit({ put }) {
        for (const [x, z] of cells) {
          for (let row = 1; row < thickness; row++) put(x, y - row, z, (fill ?? main)(x, y - row, z));
          put(x, y, z, surface(x, y, z));
        }
      },
    };
  },
};

const columnBody = {
  height: { type: 'integer', default: 4, description: 'Rows of shaft.' },
  size: { type: 'integer', default: 1, description: 'Footprint edge in cells, 1–6. Even sizes extend toward negative coordinates.' },
  material: { ...MATERIAL, required: true },
  base: { type: 'none|slab|block', default: 'none', description: 'slab: a top slab under the shaft. block: a full block one cell larger on every side, one row lower.' },
  capital: { type: 'none|slab|block', default: 'none', description: 'slab: a bottom slab on top of the shaft. block: a full block one cell larger on every side, one row higher.' },
  base_material: MATERIAL,
  capital_material: MATERIAL,
};

const columns: Step = {
  op: 'columns',
  summary: 'One column or a grid of columns, with optional base and capital.',
  part: true,
  args: {
    at: { type: 'any', description: 'Centre cell [x, z], or a list of them.' },
    grid: { type: 'any', description: '{ x: [...], z: [...] } cell coordinates; a column at every crossing. Give at or grid.' },
    y: { ...LEVEL, required: true },
    ...columnBody,
  },
  plan(args, ctx) {
    const y = coordinate(args.y, 'y');
    const list = columnPoints(args).map(at => column(ctx, args, at, y));
    return {
      box: boxOver(list.flatMap(item => item.cells), Math.min(...list.map(item => item.bottom)), Math.max(...list.map(item => item.top))),
      emit: context => { for (const item of list) item.emit(context); },
    };
  },
};

const colonnade: Step = {
  op: 'colonnade',
  summary: 'A row of columns between two plan cells, with an optional beam and arches.',
  part: true,
  args: {
    from: { type: 'plan2', required: true, description: 'Plan cell of the first column.' },
    to: { type: 'plan2', required: true, description: 'Plan cell of the last column.' },
    y: { ...LEVEL, required: true },
    ...columnBody,
    spacing: { type: 'integer', default: 4, description: 'Minimum distance between columns.' },
    count: { type: 'integer', description: 'Number of columns, instead of spacing.' },
    beam: { type: 'boolean', default: false, description: 'Lay a beam from the first to the last column.' },
    beam_height: { type: 'integer', default: 1, description: 'Rows deep in the beam.' },
    beam_material: MATERIAL,
    arches: { type: 'none|round|flat', default: 'none', description: 'Arches between neighbouring columns, level with the column tops.' },
    arch_material: MATERIAL,
  },
  plan(args, ctx) {
    const y = coordinate(args.y, 'y');
    const from = planOnly(args.from, 'from');
    const to = planOnly(args.to, 'to');
    const size = count(args.size ?? 1, 'size');
    if (size > 6) throw new Error('size must be at most 6.');
    const low = -Math.floor(size / 2);
    const points = rowPositions(from, to, args);
    const list = points.map(at => column(ctx, args, at, y));
    const height = count(args.height ?? 4, 'height');
    const footprints = new Set(list.flatMap(item => item.cells.map(([x, z]) => `${x},${z}`)));
    const beam = args.beam ? count(args.beam_height, 'beam_height') : 0;
    const beamCells = beam ? wallRun(points[0], points.at(-1)!, size) : [];
    const beamState = beam ? picker(ctx.materials.resolve(args.beam_material ?? args.material, 'beam_material'), ctx.seed) : null;
    const archState = args.arches !== 'none' ? picker(ctx.materials.resolve(args.arch_material ?? args.material, 'arch_material'), ctx.seed) : null;
    const arches: ColonnadeArch[] = [];
    if (args.arches !== 'none') {
      for (let index = 0; index + 1 < points.length; index++) {
        const [a, b] = [points[index], points[index + 1]];
        if (a[0] !== b[0] && a[1] !== b[1]) continue;
        const alongX = a[1] === b[1];
        const span = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])) - size;
        if (span < 1) continue;
        const ring = args.arches === 'round' ? archRing('round', span) : { cells: [], rise: 1 };
        // The clear gap opens after the footprint of the column that comes first along the row.
        const near = Math.min(alongX ? a[0] : a[1], alongX ? b[0] : b[1]);
        arches.push({ span, ring, start: alongX ? [near + low + size, a[1]] : [a[0], near + low + size], spring: y + height - ring.rise, alongX });
      }
    }
    return {
      box: boxOver([...list.flatMap(item => item.cells), ...beamCells], Math.min(...list.map(item => item.bottom)), Math.max(...list.map(item => item.top), beam ? y + height + beam - 1 : y)),
      emit({ put }) {
        for (const item of list) item.emit({ put });
        for (const { x, z } of beamCells) for (let row = 0; row < beam; row++) put(x, y + height + row, z, beamState!(x, y + height + row, z));
        for (const { span, ring, start, spring, alongX } of arches) {
          const lintel = Array.from({ length: span }, (_, u) => [u, ring.rise - 1]);
          for (const [u, above] of ring.cells.length ? ring.cells : lintel) {
            for (let extra = low; extra < low + size; extra++) {
              const x = start[0] + (alongX ? u : extra);
              const z = start[1] + (alongX ? extra : u);
              if (!footprints.has(`${x},${z}`)) put(x, spring + above, z, archState!(x, spring + above, z));
            }
          }
        }
      },
    };
  },
};

const band: Step = {
  op: 'band',
  summary: 'String course or cornice along a line, or all the way round a footprint, with an optional overhang.',
  part: true,
  args: {
    from: { type: 'plan', description: 'Start cell [x, z], or [x, y, z]. With to and no footprint: a straight band.' },
    to: { type: 'plan', description: 'End cell [x, z].' },
    footprint: { type: 'any', description: 'A polygon of [x, z] points, or [minX, minZ, maxX, maxZ]: the band runs round it and any overhang faces out.' },
    y: { ...LEVEL, description: 'Y of the lowest row. "@level:NAME" refers to a named level.' },
    height: { type: 'integer', default: 1, description: 'Rows, for the flat profile.' },
    profile: { type: 'flat|slab|stairs|cornice', default: 'flat', description: 'flat: whole blocks, height rows. slab: bottom slabs. stairs: one row of whole blocks, with an overhang of stairs stepping down away from it. cornice: two rows of whole blocks, with an overhang of upside-down stairs stepping up to the upper row.' },
    thickness: { type: 'integer', default: 1, description: 'Cells across the band.' },
    overhang: { type: 'integer', default: 0, description: 'Cells beyond the band on the given side. Needs an axis-aligned band, or a footprint.' },
    side: { type: 'left|right|both', default: 'right', description: 'Side of from→to that overhangs. Round a footprint the overhang faces out.' },
    material: { ...MATERIAL, required: true },
  },
  plan(args, ctx) {
    const { y, segments, corners } = lineRuns(args, 'band');
    const height = count(args.height, 'height');
    const overhang = count(args.overhang ?? 0, 'overhang', 0);
    const course = new Map<string, { x: number; z: number }>();
    const out = new Map<string, { x: number; z: number; away: string }>();
    if (overhang && segments.some(({ outward }) => !outward.length)) throw new Error('band: overhang needs an axis-aligned band, or a footprint.');
    for (const { cells } of segments) for (const { x, z } of cells) course.set(`${x},${z}`, { x, z });
    for (let step = 1; step <= overhang; step++) {
      // First come first stay: a stretch that ends at a corner keeps its facing there.
      const lay = (x: number, z: number, away: string) => out.set(`${x},${z}`, { x, z, away });
      for (const { from, axis, cells, outward } of segments) {
        for (const { x: vx, z: vz, base } of outward) {
          for (const { x, z } of cells) {
            const reach = base + step;
            lay(axis && vx ? from[0] + vx * reach : x + vx * reach, axis && vz ? from[1] + vz * reach : z + vz * reach, nameOfVector([vx, vz]));
          }
        }
      }
      for (const { x, z, first, second, away } of corners) lay(x + (first.x + second.x) * (first.base + step), z + (first.z + second.z) * (first.base + step), nameOfVector([away.x, away.z]));
    }
    const cells = [...course.values()];
    const full = picker(ctx.materials.resolve(args.material, 'material'), ctx.seed);
    const needs = (kind: 'slab' | 'stairs', message: string) => {
      const shapes = ctx.materials.shapeStates(args.material);
      if (!shapes[kind]) throw new Error(`band: profile "${args.profile}" needs a material family with a ${message}.`);
      return shapes;
    };
    const slab = args.profile === 'slab' ? needs('slab', 'slab block').states[SLAB_BOTTOM] : null;
    const stair = args.profile === 'stairs' ? needs('stairs', 'stairs block').states : null;
    const corbel = args.profile === 'cornice' ? needs('stairs', 'stairs block').states : null;
    return {
      box: boxOver([...cells, ...out.values()], y, y + (args.profile === 'flat' ? height - 1 : args.profile === 'cornice' ? 1 : 0)),
      emit({ put }) {
        if (args.profile === 'flat') {
          for (const { x, z } of [...cells, ...out.values()]) for (let row = 0; row < height; row++) put(x, y + row, z, full(x, y + row, z));
          return;
        }
        for (const { x, z } of cells) put(x, y, z, args.profile === 'slab' ? slab : full(x, y, z));
        // An overhang steps away from the course, so its thick side lies against the course: a stair faces the course, not away from it.
        for (const { x, z, away } of out.values()) {
          if (args.profile === 'slab') put(x, y, z, slab);
          else if (args.profile === 'cornice') {
            put(x, y, z, corbel![stairId('top', OPPOSITE[away as Facing], 'straight')]);
            put(x, y + 1, z, full(x, y + 1, z));
          } else put(x, y, z, stair![stairId('bottom', OPPOSITE[away as Facing], 'straight')]);
        }
        if (args.profile === 'cornice') for (const { x, z } of cells) put(x, y + 1, z, full(x, y + 1, z));
      },
    };
  },
};

const railing: Step = {
  op: 'railing',
  summary: 'Fence, wall or glass pane railing along a line, or all the way round a footprint, with optional posts.',
  part: true,
  args: {
    from: { type: 'plan', description: 'Start cell [x, z], or [x, y, z]. With to and no footprint: a straight railing.' },
    to: { type: 'plan', description: 'End cell [x, z].' },
    footprint: { type: 'any', description: 'A polygon of [x, z] points, or [minX, minZ, maxX, maxZ]: the railing runs round it.' },
    y: { ...LEVEL, description: 'Y of the lowest row. "@level:NAME" refers to a named level.' },
    height: { type: 'integer', default: 1, description: 'Rows of railing blocks.' },
    material: { ...MATERIAL, required: true, description: 'A fence, wall or pane block, or a family such as oak_planks for oak_fence.' },
    posts: { type: 'integer', default: 0, description: 'A full block post every N cells from the start of each stretch, corners included, one row taller. 0 for none.' },
    post_material: MATERIAL,
  },
  plan(args, ctx) {
    const { y, segments } = lineRuns(args, 'railing');
    const height = count(args.height, 'height');
    const every = count(args.posts ?? 0, 'posts', 0);
    // A corner belongs to two stretches and is listed once; a post is due when either stretch calls for one.
    const cells = new Map<string, WallCell & { post: boolean }>();
    for (const { cells: run } of segments) {
      for (const cell of run) cells.set(`${cell.x},${cell.z}`, { ...cell, post: cells.get(`${cell.x},${cell.z}`)?.post || Boolean(every) && cell.along % every === 0 });
    }
    const family = ctx.materials.shapeStates(args.material).family;
    const rail = picker(ctx.materials.resolve(railMaterial(ctx, args.material, 'railing material'), 'railing material'), ctx.seed);
    const post = every ? picker(ctx.materials.resolve(args.post_material ?? family.base, 'post_material'), ctx.seed) : null;
    return {
      box: boxOver([...cells.values()], y, y + height - 1 + (every ? 1 : 0)),
      emit({ put }) {
        for (const { x, z, post: isPost } of cells.values()) {
          const state = isPost ? post! : rail;
          for (let row = 0; row < height; row++) put(x, y + row, z, state(x, y + row, z));
          if (isPost) put(x, y + height, z, post!(x, y + height, z));
        }
      },
    };
  },
};

const opening: Step = {
  op: 'opening',
  summary: 'Cuts a door, window or arched hole through existing blocks, with an optional frame.',
  // The value stays the string "optional" at runtime; the Step contract declares part as a boolean.
  part: 'optional' as unknown as boolean,
  args: {
    at: { type: 'position', required: true, description: 'Bottom cell of the hole, at its centre. It becomes air.' },
    facing: { type: 'north|east|south|west', required: true, description: 'Direction the opening looks toward. The wall runs across it.' },
    width: { type: 'integer', description: 'Cells wide. Default 1, or 2 for windows.' },
    height: { type: 'integer', description: 'Rows tall. Default 2 where a door or glass fills the opening, 3 for an open doorway.' },
    arch: { type: 'flat|round|pointed|corbel', default: 'flat', description: 'Head of the opening: a half circle, a pointed arch, or corbelled steps.' },
    depth: { type: 'integer', default: 1, description: 'Cells cut along facing, starting at at.' },
    kind: { type: 'door|window|hole', default: 'door', description: 'What the opening is: a door is filled with door blocks and a window with glass by default; a hole is left empty.' },
    sill: { type: 'integer', description: 'Rows left below the opening. Default 0, or 1 for windows.' },
    frame: MATERIAL,
    glass: { type: 'any', description: 'Fill the hole with this block instead of air. A window takes glass_pane by default; true means glass_pane, false leaves air.' },
    door: { type: 'any', description: 'Place a door of this wood in the opening: a door takes oak by default; true for oak, a name such as spruce, or false for none.' },
  },
  plan(args, ctx) {
    const at = cell(args.at, 'at');
    const facing = direction(args.facing);
    const width = count(args.width ?? (args.kind === 'window' ? 2 : 1), 'width');
    // The spec is told where the opening starts, not how deep it goes: depth is this step's own.
    const { depth, ...rest } = args;
    count(depth, 'depth');
    const spec = withDoors(openingSpec({ ...rest, at: (width - 1) / 2 }, 0, width, ctx, 'opening'), facing, ctx, 'opening door');
    const [fx, fz] = HORIZONTAL[facing];
    const across = [fx ? 0 : 1, fz ? 0 : 1];
    // The hole is centred on at; one of even width starts there and runs on.
    const first = -Math.floor((width - 1) / 2);
    const layer = (along: number): number[][] => Array.from({ length: depth }, (_, step) => [at[0] + fx * step + across[0] * (first + along), at[2] + fz * step + across[1] * (first + along)]);
    const guards: Guard[] = [];
    const margin = spec.frame ? 1 : 0;
    const spread = (extra: number): number[] => (across[0] ? [extra, 0, 0] : [0, 0, extra]);
    const corner = ([x, y, z]: number[], [dx, dy, dz]: number[]): number[] => [x + dx, y + dy, z + dz];
    const low = corner(corner(at, spread(first - margin)), [0, spec.sill - margin, 0]);
    const high = corner(corner(at, spread(first + width - 1 + margin)), [fx * (depth - 1), spec.sill + spec.height - 1 + margin, fz * (depth - 1)]);
    return {
      guards,
      box: { min: low, max: high } as Box,
      emit({ put }) {
        // The hole, from the sill up: glass where the opening asks for it and air otherwise.
        for (let along = 0; along < width; along++) {
          for (let row = spec.sill; row < spec.sill + spec.height; row++) {
            if (!cut(spec, along, row)) continue;
            for (const [x, z] of layer(along)) put(x, at[1] + row, z, spec.glass ? spec.glass(x, at[1] + row, z) : null);
          }
        }
        // The frame is whatever the row around the hole holds, one cell beyond it on every side.
        for (let along = -1; along <= width; along++) {
          for (let row = spec.sill - 1; row <= spec.sill + spec.height; row++) {
            if (!spec.frame || cut(spec, along, row)) continue;
            for (const [x, z] of layer(along)) put(x, at[1] + row, z, spec.frame(x, at[1] + row, z));
          }
        }
        // The door stands on the sill, in the first layer only, whatever the depth of the hole.
        spec.leaves?.forEach((leaf, position) => {
          for (const [x, z] of layer(spec.doorCells[position]).slice(0, 1)) {
            guards.push([x, at[1] + spec.sill, z, leaf[0]], [x, at[1] + spec.sill + 1, z, leaf[1]]);
            put(x, at[1] + spec.sill, z, leaf[0]);
            put(x, at[1] + spec.sill + 1, z, leaf[1]);
          }
        });
      },
    };
  },
};

export default [wall, walls, floor, columns, colonnade, band, railing, opening];
