// The areas of the plan a step leaves alone: the holes cut in a piece of
// terrain around a base, or around the volumes the site plan protects. A hole
// only says where the ground is not written; the height field still runs
// through it, so the ground around the hole fits it without a seam.
//
// Two spaces are in play. The site plan is the project's own drawing, so its
// regions stand in world coordinates. The holes a step writes out by hand sit
// in the step's own plan, which is the local space of the component it runs
// in: a hole of [0, 0] to [0, 0] cuts the column the step starts at, wherever
// that column is later placed.

import { planOnly, shown } from './ops/common.ts';
import { shapeContainsPlan } from './site-plan.ts';
import type { SitePlan } from './site-plan.ts';
import type { Ctx } from './types.ts';

/** The shapes a hole may have on the plan. */
export type PlanShape = 'box' | 'ellipse' | 'circle';
const SHAPES: PlanShape[] = ['box', 'ellipse', 'circle'];
const RULES = ['guide', 'reserve', 'keep_clear', 'preserve'] as const;

/** A hole: what it is called, and whether a plan cell falls inside it. */
export interface Exclusion {
  label: string;
  /** The space the hole is read in: the step's own plan, or the project's. */
  space: 'local' | 'world';
  contains(x: number, z: number): boolean;
}

/** Whether a cell falls inside a plan shape inscribed in a box. */
export function planShapeContains(shape: PlanShape, minX: number, minZ: number, maxX: number, maxZ: number, x: number, z: number): boolean {
  const sx = maxX - minX + 1, sz = maxZ - minZ + 1;
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  if (shape === 'box') return x >= minX && x <= maxX && z >= minZ && z <= maxZ;
  if (shape === 'ellipse') return Math.hypot((x - cx) / (sx / 2), (z - cz) / (sz / 2)) <= 1;
  return Math.hypot(x - cx, z - cz) <= Math.min(sx, sz) / 2;
}

/** One hole written by hand: { from: [x, z], to: [x, z], shape? } or [[x, z], [x, z]]. */
function written(entry: unknown, index: number): Exclusion {
  const label = `exclude[${index}]`;
  let from: number[];
  let to: number[];
  let shape: PlanShape = 'box';
  let note: string | undefined;
  if (Array.isArray(entry) && entry.length === 2 && Array.isArray(entry[0]) && Array.isArray(entry[1])) {
    from = planOnly(entry[0], `${label}.from`);
    to = planOnly(entry[1], `${label}.to`);
  } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    from = planOnly(record.from, `${label}.from`);
    to = planOnly(record.to, `${label}.to`);
    const given = record.shape ?? 'box';
    if (!SHAPES.includes(given as PlanShape)) throw new Error(`${label}.shape must be ${SHAPES.join(', ')}, got ${shown(given)}.`);
    shape = given as PlanShape;
    if (record.note !== undefined && typeof record.note !== 'string') throw new Error(`${label}.note must be a string.`);
    note = record.note as string | undefined;
  } else {
    throw new Error(`${label} must be { from: [x, z], to: [x, z], shape? } or [[x, z], [x, z]], got ${shown(entry)}.`);
  }
  const minX = Math.min(from[0], to[0]), maxX = Math.max(from[0], to[0]);
  const minZ = Math.min(from[1], to[1]), maxZ = Math.max(from[1], to[1]);
  return {
    label: note ? `${label} (${note})` : label,
    space: 'local',
    contains: (x, z) => planShapeContains(shape, minX, minZ, maxX, maxZ, x, z),
  };
}

/** The rules a plan hole is taken from: "all", a rule name, or a list of them. */
function rulesOf(value: unknown): string[] | null {
  const list = (Array.isArray(value) ? value : [value]).map(entry => {
    if (typeof entry !== 'string') throw new Error(`exclude_plan must name rules, got ${shown(entry)}.`);
    if (entry === 'all') return 'all';
    if (!(RULES as readonly string[]).includes(entry)) throw new Error(`exclude_plan must be all, ${RULES.join(', ')}, or a list of them, got ${shown(entry)}.`);
    return entry;
  });
  return list;
}

/** The site plan regions a hole is taken from, by id. */
function idsOf(value: unknown): string[] {
  const list = (Array.isArray(value) ? value : [value]).map(entry => {
    if (typeof entry !== 'string') throw new Error(`exclude_regions must name region ids, got ${shown(entry)}.`);
    return entry;
  });
  return list;
}

/**
 * The holes a step leaves in the plan: those written by hand, those taken from
 * the site plan by rule, and those taken from it by id.
 */
export function exclusionsOf(spec: {
  exclude?: unknown;
  exclude_plan?: unknown;
  exclude_regions?: unknown;
}, sitePlan?: SitePlan): Exclusion[] {
  const holes: Exclusion[] = [];
  if (spec.exclude !== undefined) {
    const list = Array.isArray(spec.exclude) ? spec.exclude : [spec.exclude];
    list.forEach((entry, index) => holes.push(written(entry, index)));
  }
  const rules = spec.exclude_plan === undefined ? null : rulesOf(spec.exclude_plan);
  const ids = spec.exclude_regions === undefined ? null : idsOf(spec.exclude_regions);
  if (rules || ids) {
    if (!sitePlan) {
      if (ids) throw new Error(`exclude_regions names ${ids.map(id => `"${id}"`).join(', ')}, but the project has no site plan.`);
      throw new Error('exclude_plan needs a site plan. Set one up with site_plan, or write the holes out with exclude.');
    }
    if (ids) for (const id of ids) {
      if (!sitePlan.regions.some(region => region.id === id)) throw new Error(`exclude_regions names "${id}", which the site plan does not have.`);
    }
    for (const region of sitePlan.regions) {
      const byRule = rules ? rules.includes('all') || rules.includes(region.rule) : false;
      const byId = ids ? ids.includes(region.id) : false;
      if (!byRule && !byId) continue;
      holes.push({
        label: `site plan region "${region.id}" (${region.rule})`,
        space: 'world',
        contains: (x, z) => shapeContainsPlan(region.shape, region.from, region.to, x, z),
      });
    }
  }
  return holes;
}

/**
 * Where a cell of the step's own plan stands in the world. At the top level a
 * step runs in world coordinates and the cell stands where it is; inside a
 * component it is turned and moved, and the context says how.
 */
export function worldMapper(ctx: Ctx): (x: number, z: number) => [number, number] {
  const toWorld = ctx.toWorldPoint;
  if (!toWorld) return (x, z) => [x, z];
  return (x, z) => {
    const [worldX, , worldZ] = toWorld([x, 0, z]);
    return [worldX, worldZ];
  };
}

/**
 * Whether a cell of the step's own plan falls in one of the holes. A local
 * hole is read where the cell is; a hole of the site plan is read where the
 * cell stands in the world.
 */
export function holeAt(holes: Exclusion[], x: number, z: number, world: (x: number, z: number) => [number, number]): boolean {
  let standing: [number, number] | null = null;
  for (const hole of holes) {
    if (hole.space === 'local') {
      if (hole.contains(x, z)) return true;
      continue;
    }
    standing ??= world(x, z);
    if (hole.contains(standing[0], standing[1])) return true;
  }
  return false;
}
