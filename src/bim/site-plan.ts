import { boxBetween, inBox, isAir, point, stateKey } from '../core/scene.ts';
import type { BlockState, BuildScene, Position } from '../core/scene.ts';

const MAX_REGIONS = 512;
const MAX_PARTS = 128;
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const RULES = ['guide', 'reserve', 'keep_clear', 'preserve'] as const;
type Rule = typeof RULES[number];
const SHAPES = ['box', 'cylinder', 'sphere', 'ellipsoid', 'cone', 'pyramid', 'wedge'] as const;
export type Shape = typeof SHAPES[number];
interface Region {
  id: string;
  from: Position;
  to: Position;
  rule: Rule;
  shape: Shape;
  allow_parts?: string[];
  note?: string;
}
export interface SitePlan { regions: Region[] }

/**
 * Every shape is inscribed in the region's box. Coordinates are cell centres:
 * the box spans [min - 0.5, max + 0.5] on each axis and a block sits at its
 * integer coordinate. The same maths drives the conflict check and the overlay.
 * `shapeMeasure` is the signed, normalised distance to the surface: zero on the
 * surface, negative inside and positive outside.
 */
export function shapeMeasure(shape: Shape, min: Position, max: Position, x: number, y: number, z: number): number {
  const sx = max[0] - min[0] + 1, sy = max[1] - min[1] + 1, sz = max[2] - min[2] + 1;
  const cx = (min[0] + max[0]) / 2, cy = (min[1] + max[1]) / 2, cz = (min[2] + max[2]) / 2;
  switch (shape) {
    case 'box':
      return Math.max(Math.abs(x - cx) / (sx / 2), Math.abs(y - cy) / (sy / 2), Math.abs(z - cz) / (sz / 2)) - 1;
    case 'cylinder':
      return Math.hypot((x - cx) / (sx / 2), (z - cz) / (sz / 2)) - 1;
    case 'ellipsoid':
      return Math.hypot((x - cx) / (sx / 2), (y - cy) / (sy / 2), (z - cz) / (sz / 2)) - 1;
    case 'sphere': {
      const r = Math.min(sx, sy, sz) / 2;
      return Math.hypot(x - cx, y - cy, z - cz) / r - 1;
    }
    case 'cone': {
      const radius = Math.min(sx, sz) / 2;
      const up = Math.max(0, 1 - (y - min[1] + 0.5) / sy);
      return Math.hypot(x - cx, z - cz) / radius - up;
    }
    case 'pyramid': {
      const half = Math.min(sx, sz) / 2;
      const up = Math.max(0, 1 - (y - min[1] + 0.5) / sy);
      return Math.max(Math.abs(x - cx), Math.abs(z - cz)) / half - up;
    }
    case 'wedge': {
      const slope = (min[1] - 0.5) + sy * (x - (min[0] - 0.5)) / sx;
      return (y - slope) / sy;
    }
    default:
      return 1;
  }
}

/**
 * The same shapes read from above: the footprint a region covers on the plan,
 * with its height ignored. A sphere is the circle of its widest section, a
 * cone or a pyramid the whole of their base, so a hole cut from a region is
 * never smaller than the region is wide.
 */
export function shapeContainsPlan(shape: Shape, min: Position, max: Position, x: number, z: number): boolean {
  const sx = max[0] - min[0] + 1, sz = max[2] - min[2] + 1, sy = max[1] - min[1] + 1;
  const cx = (min[0] + max[0]) / 2, cz = (min[2] + max[2]) / 2;
  switch (shape) {
    case 'box':
      return x >= min[0] && x <= max[0] && z >= min[2] && z <= max[2];
    case 'cylinder':
    case 'ellipsoid':
      return Math.hypot((x - cx) / (sx / 2), (z - cz) / (sz / 2)) <= 1;
    case 'sphere':
      return Math.hypot(x - cx, z - cz) <= Math.min(sx, sy, sz) / 2;
    case 'cone':
      return Math.hypot(x - cx, z - cz) <= Math.min(sx, sz) / 2;
    case 'pyramid':
      return Math.max(Math.abs(x - cx), Math.abs(z - cz)) <= Math.min(sx, sz) / 2;
    case 'wedge':
      return x >= min[0] && x <= max[0] && z >= min[2] && z <= max[2];
    default:
      return false;
  }
}

export function shapeContains(shape: Shape, min: Position, max: Position, x: number, y: number, z: number): boolean {
  return shapeMeasure(shape, min, max, x, y, z) <= 0;
}

export const sitePlanOf = (scene: BuildScene) => scene.design.sitePlan;

function record(value: unknown, fields: string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    throw new Error(`${label} must be an object with fields: ${fields.join(', ')}.`);
  }
  return value as Record<string, unknown>;
}

export function parseSitePlan(input: unknown) {
  const { regions } = record(input, ['regions'], 'site plan');
  if (!Array.isArray(regions) || !regions.length || regions.length > MAX_REGIONS) throw new Error(`site plan needs 1–${MAX_REGIONS} regions.`);
  const ids = new Set<string>();
  const plan: SitePlan = { regions: regions.map((input, index): Region => {
    const label = `regions[${index}]`;
    const { id, from, to, rule, shape = 'box', allow_parts, note } = record(input, ['id', 'from', 'to', 'rule', 'shape', 'allow_parts', 'note'], label);
    if (typeof id !== 'string' || !ID.test(id) || ids.has(id)) throw new Error(`${label}.id must be a unique name of 1–80 letters, digits, underscores or hyphens.`);
    ids.add(id);
    if (!RULES.includes(rule as Rule)) throw new Error(`${label}.rule must be ${RULES.join(', ')}.`);
    if (!SHAPES.includes(shape as Shape)) throw new Error(`${label}.shape must be ${SHAPES.join(', ')}.`);
    if (rule === 'reserve') {
      if (!Array.isArray(allow_parts) || !allow_parts.length || allow_parts.length > MAX_PARTS ||
          allow_parts.some(id => typeof id !== 'string' || !ID.test(id)) || new Set(allow_parts).size !== allow_parts.length) {
        throw new Error(`${label}.allow_parts needs 1–${MAX_PARTS} unique build step ids for a reserve region.`);
      }
    } else if (allow_parts !== undefined) throw new Error(`${label}.allow_parts is only for reserve regions.`);
    if (note !== undefined && (typeof note !== 'string' || note.length > 200)) throw new Error(`${label}.note must be a string up to 200 characters.`);
    const box = boxBetween(point(from, `${label}.from`), point(to, `${label}.to`));
    return { id, from: box.min as Position, to: box.max as Position, rule: rule as Rule, shape: shape as Shape,
      ...(Array.isArray(allow_parts) && { allow_parts: [...allow_parts] }), ...(typeof note === 'string' && { note }) };
  }) };
  const reserves = plan.regions.filter(region => region.rule === 'reserve' && region.shape === 'box');
  for (const [i, region] of reserves.entries()) for (let j = 0; j < i; j++) {
    const other = reserves[j];
    if (region.from.every((n, axis) => n <= other.to[axis] && other.from[axis] <= region.to[axis]) &&
        !region.allow_parts!.some(id => other.allow_parts!.includes(id))) {
      throw new Error(`Reserve regions "${other.id}" and "${region.id}" overlap with no shared build step id. Separate their volumes or name a shared part for the intersection.`);
    }
  }
  return plan;
}

export function replaceSitePlan(scene: BuildScene, input: unknown) {
  const plan = parseSitePlan(input);
  scene.setDesign({ ...scene.design, sitePlan: plan });
  return plan;
}

export function clearSitePlan(scene: BuildScene) {
  if (scene.design.sitePlan) scene.setDesign({ ...scene.design, sitePlan: undefined });
}

export function spaceCheck(plan: SitePlan, scene: BuildScene) {
  const regions = plan.regions.filter(({ rule }) => rule !== 'guide').map(({ id, from: min, to: max, rule, shape, allow_parts }) => ({
    id, min, max, rule, shape, allowed: new Set(allow_parts),
  }));
  if (!regions.length) return undefined;
  const sections = new Map<string, typeof regions>();
  const counts = new Map<string, number>();
  const examples: { region: string; rule: Rule; pos: Position; step: string; part?: string; operation: 'place' | 'remove' }[] = [];
  let conflictCount = 0;
  return {
    check(x: number, y: number, z: number, key: string, state: BlockState | null, step: string, part?: string | readonly string[]) {
      const sx = Math.floor(x / 16) * 16, sy = Math.floor(y / 16) * 16, sz = Math.floor(z / 16) * 16;
      const section = `${sx},${sy},${sz}`;
      let nearby = sections.get(section);
      if (!nearby) {
        nearby = regions.filter(({ min, max }) => min[0] <= sx + 15 && max[0] >= sx && min[1] <= sy + 15 && max[1] >= sy && min[2] <= sz + 15 && max[2] >= sz);
        if (sections.size < 8192) sections.set(section, nearby);
      }
      if (!nearby.length) return;
      const pos: Position = [x, y, z];
      const solid = state !== null && !isAir(state.name);
      const partList = Array.isArray(part) ? part : (part !== undefined ? [part] : []);
      const reportPart = partList.at(-1);
      for (const region of nearby) {
        if (!inBox(pos, region)) continue;
        if (!shapeContains(region.shape, region.min, region.max, pos[0], pos[1], pos[2])) continue;
        if (region.rule === 'reserve') {
          if (partList.some(id => region.allowed.has(id))) continue;
        } else if (region.rule === 'keep_clear') {
          if (!solid) continue;
        } else {
          const before = scene.blocks.get(key)?.state;
          if ((before && !isAir(before.name) ? stateKey(before) : null) === (solid ? stateKey(state) : null)) continue;
        }
        conflictCount++;
        counts.set(region.id, (counts.get(region.id) ?? 0) + 1);
        if (examples.length < 12) examples.push({ region: region.id, rule: region.rule, pos, step, ...(reportPart !== undefined && { part: reportPart }), operation: solid ? 'place' : 'remove' });
      }
    },
    report() {
      return { ok: conflictCount === 0, conflictCount, regions: [...counts].map(([id, count]) => ({ id, count })), examples };
    },
  };
}
