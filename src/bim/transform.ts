// Local-to-world coordinate, block-state, view and material transformations
// shared by parametric Components, Assemblies and the array primitive.

import { mirrorState, rotateState, stateOf } from '../core/scene.ts';
import type { AnchorValue, AssetTransform, BlockState, Box, Catalog, Facing, Materials, MirrorMode, View } from './types.ts';

export const FACINGS: readonly Facing[] = ['north', 'east', 'south', 'west'];
const FACING_ALIAS: Record<string, Facing> = { n: 'north', e: 'east', s: 'south', w: 'west' };

export const IDENTITY_TRANSFORM: AssetTransform = { at: [0, 0, 0], rotation: 0, mirror: 'none' };

export function parseFacing(value: unknown, label = 'facing'): Facing {
  if (typeof value !== 'string') throw new Error(`${label} must be north, east, south or west.`);
  const resolved = FACING_ALIAS[value] ?? value;
  if (!FACINGS.includes(resolved as Facing)) throw new Error(`${label} must be north, east, south or west, got ${JSON.stringify(value)}.`);
  return resolved as Facing;
}

export function normalizeRotation(value: unknown, label = 'rotation'): 0 | 90 | 180 | 270 {
  if (typeof value !== 'number' || !Number.isInteger(value) || value % 90 !== 0 || Math.abs(value) > 270) {
    throw new Error(`${label} must be a multiple of 90 between -270 and 270, got ${JSON.stringify(value)}.`);
  }
  return (((value % 360) + 360) % 360) as 0 | 90 | 180 | 270;
}

export function parseMirror(value: unknown, label = 'mirror'): MirrorMode {
  if (value === undefined || value === null || value === false || value === 'none') return 'none';
  if (value === 'x' || value === 'z') return value;
  throw new Error(`${label} must be "none", "x" or "z", got ${JSON.stringify(value)}.`);
}

/** CW Y-rotation degrees required to turn an asset from defaultFacing to target facing. */
export function facingToRotation(facing: Facing, defaultFacing: Facing = 'south'): 0 | 90 | 180 | 270 {
  const turns = (FACINGS.indexOf(facing) - FACINGS.indexOf(defaultFacing) + 4) % 4;
  return (turns * 90) as 0 | 90 | 180 | 270;
}

/** Resulting world facing when an asset with defaultFacing is rotated CW by rotation degrees. */
export function rotationToFacing(rotation: 0 | 90 | 180 | 270, defaultFacing: Facing = 'south'): Facing {
  const turns = rotation / 90;
  return FACINGS[(FACINGS.indexOf(defaultFacing) + turns) % 4];
}

export function resolveTransform(input: {
  at?: unknown;
  facing?: unknown;
  rotation?: unknown;
  mirror?: unknown;
}, defaultFacing: Facing = 'south', label = 'placement'): AssetTransform {
  let at: [number, number, number] = [0, 0, 0];
  if (input.at !== undefined) {
    if (!Array.isArray(input.at) || input.at.length !== 3 || !input.at.every(Number.isInteger)) {
      throw new Error(`${label}.at must be [x, y, z] of three integers, got ${JSON.stringify(input.at)}.`);
    }
    at = [input.at[0], input.at[1], input.at[2]];
  }
  if (input.facing !== undefined && input.rotation !== undefined) {
    throw new Error(`${label}: specify either facing or rotation, not both.`);
  }
  let rotation: 0 | 90 | 180 | 270 = 0;
  let facing: Facing | undefined;
  if (input.facing !== undefined) {
    facing = parseFacing(input.facing, `${label}.facing`);
    rotation = facingToRotation(facing, defaultFacing);
  } else if (input.rotation !== undefined) {
    rotation = normalizeRotation(input.rotation, `${label}.rotation`);
    facing = rotationToFacing(rotation, defaultFacing);
  } else {
    facing = defaultFacing;
  }
  const mirror = parseMirror(input.mirror, `${label}.mirror`);
  return { at, rotation, facing, ...(mirror !== 'none' ? { mirror } : {}) };
}

export function isIdentityTransform(transform: AssetTransform): boolean {
  return transform.at[0] === 0 && transform.at[1] === 0 && transform.at[2] === 0
    && transform.rotation === 0
    && (!transform.mirror || transform.mirror === 'none');
}

/** Collapses a stack of outer→inner AssetTransforms into one equivalent world AssetTransform. */
export function composeTransforms(transforms: readonly AssetTransform[], defaultFacing: Facing = 'south'): AssetTransform {
  if (!transforms.length) return { at: [0, 0, 0], rotation: 0, facing: defaultFacing };
  if (transforms.length === 1) {
    const one = transforms[0];
    return {
      at: [...one.at],
      rotation: one.rotation,
      facing: one.facing ?? rotationToFacing(one.rotation, defaultFacing),
      ...(one.mirror && one.mirror !== 'none' ? { mirror: one.mirror } : {}),
    };
  }
  const apply = (pt: readonly number[]): [number, number, number] => {
    let cur: [number, number, number] = [pt[0], pt[1], pt[2]];
    for (let i = transforms.length - 1; i >= 0; i--) {
      if (!isIdentityTransform(transforms[i])) cur = transformPoint(cur, transforms[i]);
    }
    return cur;
  };
  const at = apply([0, 0, 0]);
  const ex = apply([1, 0, 0]).map((v, i) => v - at[i]);
  const ez = apply([0, 0, 1]).map((v, i) => v - at[i]);
  const det = ex[0] * ez[2] - ex[2] * ez[0];
  let mirror: MirrorMode = 'none';
  let rotation: 0 | 90 | 180 | 270 = 0;
  if (det >= 0) {
    if (ex[0] === 1 && ex[2] === 0) rotation = 0;
    else if (ex[0] === 0 && ex[2] === 1) rotation = 90;
    else if (ex[0] === -1 && ex[2] === 0) rotation = 180;
    else rotation = 270;
  } else if (ex[0] === 1 && ex[2] === 0 && ez[0] === 0 && ez[2] === -1) {
    mirror = 'z';
    rotation = 0;
  } else {
    mirror = 'x';
    if (ex[0] === -1 && ex[2] === 0) rotation = 0;
    else if (ex[0] === 0 && ex[2] === -1) rotation = 90;
    else if (ex[0] === 1 && ex[2] === 0) rotation = 180;
    else rotation = 270;
  }
  return {
    at,
    rotation,
    facing: rotationToFacing(rotation, defaultFacing),
    ...(mirror !== 'none' ? { mirror } : {}),
  };
}

export function transformPoint(point: readonly number[], transform: AssetTransform): [number, number, number] {
  const mx = transform.mirror === 'x' ? -point[0] : point[0];
  const my = point[1];
  const mz = transform.mirror === 'z' ? -point[2] : point[2];
  const turns = transform.rotation / 90;
  let rx: number, rz: number;
  if (turns === 1) { rx = -mz; rz = mx; }
  else if (turns === 2) { rx = -mx; rz = -mz; }
  else if (turns === 3) { rx = mz; rz = -mx; }
  else { rx = mx; rz = mz; }
  return [
    (transform.at[0] + rx) || 0,
    (transform.at[1] + my) || 0,
    (transform.at[2] + rz) || 0,
  ];
}

export function inverseTransformPoint(point: readonly number[], transform: AssetTransform): [number, number, number] {
  const dx = point[0] - transform.at[0];
  const dy = point[1] - transform.at[1];
  const dz = point[2] - transform.at[2];
  const turns = transform.rotation / 90;
  let ux: number, uz: number;
  if (turns === 1) { ux = dz; uz = -dx; }
  else if (turns === 2) { ux = -dx; uz = -dz; }
  else if (turns === 3) { ux = -dz; uz = dx; }
  else { ux = dx; uz = dz; }
  return [
    (transform.mirror === 'x' ? -ux : ux) || 0,
    dy || 0,
    (transform.mirror === 'z' ? -uz : uz) || 0,
  ];
}

export function transformPlan2(point: readonly number[], transform: AssetTransform): [number, number] {
  const [wx, , wz] = transformPoint([point[0], 0, point[1]], transform);
  return [wx, wz];
}

export function transformAnchorValue(value: AnchorValue, transform: AssetTransform): AnchorValue {
  if (typeof value === 'number') return value;
  if (value.length === 3) return transformPoint(value, transform);
  if (value.length === 2) return transformPlan2(value, transform);
  return value;
}

export function transformBlockState(state: BlockState | null, transform: AssetTransform): BlockState | null {
  if (!state) return null;
  let result = state;
  if (transform.mirror === 'x') result = mirrorState(result, 0);
  else if (transform.mirror === 'z') result = mirrorState(result, 2);
  const turns = transform.rotation / 90;
  if (turns) result = rotateState(result, turns);
  return result;
}

export function inverseTransformBlockState(state: BlockState | null, transform: AssetTransform): BlockState | null {
  if (!state) return null;
  let result = state;
  const turns = transform.rotation / 90;
  if (turns) result = rotateState(result, (4 - turns) % 4);
  if (transform.mirror === 'x') result = mirrorState(result, 0);
  else if (transform.mirror === 'z') result = mirrorState(result, 2);
  return result;
}

function transformedBoxBounds(box: Box | null, mapper: (point: readonly number[]) => [number, number, number]): Box | null {
  if (!box) return null;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const x of [box.min[0], box.max[0]]) {
    for (const y of [box.min[1], box.max[1]]) {
      for (const z of [box.min[2], box.max[2]]) {
        const mapped = mapper([x, y, z]);
        for (let axis = 0; axis < 3; axis++) {
          if (mapped[axis] < min[axis]) min[axis] = mapped[axis];
          if (mapped[axis] > max[axis]) max[axis] = mapped[axis];
        }
      }
    }
  }
  return { min, max, size: min.map((value, axis) => max[axis] - value + 1) };
}

/** Wraps a world View into the local coordinate system of a placed Component or Assembly. */
export function transformView(world: View, transform: AssetTransform): View {
  if (isIdentityTransform(transform)) return world;
  const localBounds = transformedBoxBounds(world.bounds, point => inverseTransformPoint(point, transform));
  return {
    bounds: localBounds,
    get(lx, ly, lz) {
      const [wx, wy, wz] = transformPoint([lx, ly, lz], transform);
      return inverseTransformBlockState(world.get(wx, wy, wz), transform);
    },
    top(lx, lz, low, high) {
      for (let ly = high; ly >= low; ly--) {
        if (this.get(lx, ly, lz)) return ly;
      }
      return null;
    },
    inBox(low, high) {
      const worldBox = transformedBoxBounds(
        { min: low, max: high, size: low.map((v, axis) => high[axis] - v + 1) },
        point => transformPoint(point, transform),
      )!;
      const rows: [number, number, number, BlockState][] = [];
      for (const [wx, wy, wz, state] of world.inBox(worldBox.min, worldBox.max)) {
        const [lx, ly, lz] = inverseTransformPoint([wx, wy, wz], transform);
        if (lx >= low[0] && lx <= high[0] && ly >= low[1] && ly <= high[1] && lz >= low[2] && lz <= high[2]) {
          rows.push([lx, ly, lz, inverseTransformBlockState(state, transform)!]);
        }
      }
      return rows;
    },
  };
}

const WOOD_STEMS = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo|crimson|warped)$/;

function woodStemOf(name: string): string | null {
  const bare = name.replace(/^[a-z0-9_.-]+:/, '').replace(/_(planks|stairs|slab|fence|fence_gate|door|trapdoor|log|wood|stem|hyphae)$/, '');
  return WOOD_STEMS.test(bare) ? bare : null;
}

/**
 * Creates a fast cached mapper that substitutes block IDs (and matching family
 * members such as stairs, slabs, walls, fences and doors) while preserving
 * compatible block state properties.
 */
export function createMaterialMapper(
  materialMap: Record<string, string> | undefined,
  materials: Materials,
  catalog: Catalog,
): (state: BlockState | null) => BlockState | null {
  if (!materialMap || !Object.keys(materialMap).length) return state => state;
  const direct = new Map<string, string>();
  const familyMap = new Map<string, string>();

  for (const [rawFrom, rawTo] of Object.entries(materialMap)) {
    if (typeof rawTo !== 'string' || !rawTo.trim()) {
      throw new Error(`material_map["${rawFrom}"] must be a block ID string.`);
    }
    const fromState = stateOf(rawFrom);
    const toState = stateOf(rawTo);
    // Validate the destination block exists in the active catalog.
    materials.resolve(toState.name, `material_map["${rawFrom}"]`);
    direct.set(fromState.name, toState.name);

    // Also map sibling family members (stairs, slab, wall, fence, doors/logs for woods).
    const fromFamily = materials.family(fromState.name);
    const toFamily = materials.family(toState.name);
    const pairs: [string | null, string | null][] = [
      [fromFamily.base, toFamily.base],
      [fromFamily.stairs, toFamily.stairs],
      [fromFamily.slab, toFamily.slab],
      [fromFamily.wall, toFamily.wall],
      [fromFamily.fence, toFamily.fence],
    ];
    for (const [f, t] of pairs) {
      if (f && t && !familyMap.has(f)) familyMap.set(f, t);
    }
    const fromWood = woodStemOf(fromState.name);
    const toWood = woodStemOf(toState.name);
    if (fromWood && toWood) {
      for (const suffix of ['door', 'trapdoor', 'fence_gate', 'log', 'wood']) {
        const f = `minecraft:${fromWood}_${suffix}`;
        const t = `minecraft:${toWood}_${suffix}`;
        if (materials.has(f) && materials.has(t) && !familyMap.has(f)) familyMap.set(f, t);
      }
    }
  }

  const cache = new WeakMap<BlockState, BlockState>();
  return (state: BlockState | null): BlockState | null => {
    if (!state) return null;
    const cached = cache.get(state);
    if (cached) return cached;
    const target = direct.get(state.name) ?? familyMap.get(state.name);
    if (!target || target === state.name) {
      cache.set(state, state);
      return state;
    }
    const allowed = catalog.stateProperties?.(target);
    let properties: Record<string, string> | undefined;
    if (state.properties) {
      const kept: Record<string, string> = {};
      for (const [key, value] of Object.entries(state.properties)) {
        if (!allowed || (Object.hasOwn(allowed, key) && allowed[key].includes(value))) {
          kept[key] = value;
        }
      }
      if (Object.keys(kept).length) properties = kept;
    }
    const named = properties ? { name: target, properties } : { name: target };
    // A block the catalog does not have is planned as it was named, so a dry
    // run can carry on and name it at the end.
    const mapped = materials.has(target) ? catalog.state(named) : named;
    cache.set(state, mapped);
    return mapped;
  };
}
