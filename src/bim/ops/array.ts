// Procedural array primitive: repeats a box of blocks or an earlier part in a
// linear, 2D/3D grid, or radial arrangement with optional rotation, alternating
// mirror and material substitution.

import { isAir } from '../../core/scene.ts';
import { createMaterialMapper, normalizeRotation, parseMirror, transformBlockState } from '../transform.ts';
import { boxOf, boxOfPoints, cell, count, plan, positive, shown } from './common.ts';
import type { BlockState, Box, MirrorMode, Step } from '../types.ts';

function vector3(value: unknown, label: string, defaultY = 0): [number, number, number] {
  if (Array.isArray(value) && value.length === 2 && value.every(n => typeof n === 'number' && Number.isFinite(n))) {
    return [value[0], defaultY, value[1]];
  }
  if (Array.isArray(value) && value.length === 3 && value.every(n => typeof n === 'number' && Number.isFinite(n))) {
    return [value[0], value[1], value[2]];
  }
  throw new Error(`${label} must be [dx, dz] or [dx, dy, dz], got ${shown(value)}.`);
}

function counts3(value: unknown, label: string): [number, number, number] {
  if (Array.isArray(value) && value.length === 2 && value.every(n => Number.isInteger(n) && n >= 1)) {
    return [value[0], 1, value[1]];
  }
  if (Array.isArray(value) && value.length === 3 && value.every(n => Number.isInteger(n) && n >= 1)) {
    return [value[0], value[1], value[2]];
  }
  throw new Error(`${label} must be [nx, nz] or [nx, ny, nz] of positive integers, got ${shown(value)}.`);
}

function localOffsetTransformed(
  [lx, ly, lz]: [number, number, number],
  [w, h, d]: readonly number[],
  rotation: 0 | 90 | 180 | 270,
  mirror: MirrorMode,
): [number, number, number] {
  const mx = mirror === 'x' ? w - 1 - lx : lx;
  const mz = mirror === 'z' ? d - 1 - lz : lz;
  const turns = rotation / 90;
  if (turns === 1) return [d - 1 - mz, ly, mx];
  if (turns === 2) return [w - 1 - mx, ly, d - 1 - mz];
  if (turns === 3) return [mz, ly, w - 1 - mx];
  return [mx, ly, mz];
}

function rotatedSize([w, h, d]: readonly number[], rotation: 0 | 90 | 180 | 270): [number, number, number] {
  return (rotation / 90) % 2 === 1 ? [d, h, w] : [w, h, d];
}

/** A plan point turned a quarter at a time about a centre, the way the array rotation turns a copy. */
function turnAbout(x: number, z: number, cx: number, cz: number, turns: number): [number, number] {
  const dx = x - cx;
  const dz = z - cz;
  if (turns === 1) return [cx - dz, cz + dx];
  if (turns === 2) return [cx - dx, cz - dz];
  if (turns === 3) return [cx + dz, cz - dx];
  return [cx + dx, cz + dz];
}

/** The corner the source box takes when it is turned a quarter at a time about a centre. */
function turnedCorner(min: number[], max: number[], cx: number, cz: number, turns: number): [number, number] {
  let x = Infinity;
  let z = Infinity;
  for (const [px, pz] of [[min[0], min[2]], [max[0], min[2]], [min[0], max[2]], [max[0], max[2]]]) {
    const [tx, tz] = turnAbout(px, pz, cx, cz, turns);
    x = Math.min(x, tx);
    z = Math.min(z, tz);
  }
  return [x, z];
}

/** One copy of the source: where its corner stands, how it is turned, and whether it is mirrored. */
interface Instance {
  origin: [number, number, number];
  rotation: 0 | 90 | 180 | 270;
  mirror: MirrorMode;
}

/**
 * The copies of a source box under the square symmetry group about a centre:
 * the four quarter turns, and with folds 8 the four mirrors, which the turns
 * carry across the two axes and the two diagonals through the centre.
 */
function symmetricInstances(min: number[], max: number[], cx: number, cz: number, folds: number): Instance[] {
  const base = min[1];
  const out: Instance[] = [];
  for (let turns = 0; turns < 4; turns++) {
    const [x, z] = turnedCorner(min, max, cx, cz, turns);
    out.push({ origin: [x, base, z], rotation: (turns * 90) as 0 | 90 | 180 | 270, mirror: 'none' });
  }
  if (folds === 8) {
    // Across the two axes through the centre, each a flip of the source in one direction.
    out.push({ origin: [min[0], base, 2 * cz - max[2]], rotation: 0, mirror: 'z' });
    out.push({ origin: [2 * cx - max[0], base, min[2]], rotation: 0, mirror: 'x' });
    // Across the two diagonals through the centre, each a quarter turn of a mirrored source.
    out.push({ origin: [cx - cz + min[2], base, cz - cx + min[0]], rotation: 90, mirror: 'z' });
    out.push({ origin: [cx + cz - max[2], base, cx + cz - max[0]], rotation: 90, mirror: 'x' });
  }
  return out;
}

const array: Step = {
  op: 'array',
  tier: 'primitive',
  summary: 'Repeats a box of existing blocks or an earlier part in a linear, 2D/3D grid, radial array, or round a center point, with optional rotation, alternating mirror and material substitution.',
  part: true,
  args: {
    part: { type: 'string', description: 'Id of an earlier part whose bounding box supplies the blocks to array. Give part, or from and to.' },
    from: { type: 'position', description: 'Source box corner [x, y, z]. Requires to.' },
    to: { type: 'position', description: 'Opposite source box corner [x, y, z].' },
    mode: { type: 'linear|grid|radial|symmetry', default: 'linear', description: 'linear: along step or toward target. grid: 2D [nx, nz] or 3D [nx, ny, nz] lattice. radial: around a center point. symmetry: the source copied round a center point, four ways or eight.' },
    count: { type: 'integer', description: 'linear or radial: total number of instances.' },
    step: { type: 'any', description: 'linear: [dx, dz] or [dx, dy, dz] offset between consecutive instances.' },
    target: { type: 'position', description: 'linear: destination minimum corner [x, y, z] for the last instance, instead of step.' },
    spacing: { type: 'any', description: 'linear with target: distance between instances. grid: [dx, dz] or [dx, dy, dz] offset per grid cell.' },
    counts: { type: 'any', description: 'grid: [nx, nz] or [nx, ny, nz] positive integer counts.' },
    center: { type: 'plan', description: 'radial: center cell [x, z] or [x, y, z] to revolve around.' },
    radius: { type: 'scalar', description: 'radial: ring radius in cells. Default: distance from center to the source center.' },
    start_angle: { type: 'scalar', default: 0, description: 'radial: starting angle in degrees (0 along +X, 90 along +Z).' },
    sweep: { type: 'scalar', default: 360, description: 'radial: signed angular span in degrees. A negative sweep turns in the opposite direction.' },
    rotate_instances: { type: 'boolean', default: true, description: 'radial: snap each copy to the nearest 90° Y rotation so it faces radially.' },
    preserve_phase: { type: 'boolean', default: false, description: 'radial: keep the source at its own angle and distance from center. Copies turn by sweep / count for a full circle or more, or sweep / (count - 1) for an open arc. The step must be a multiple of 90°. Omit start_angle and radius.' },
    folds: { type: '4|8', default: 4, description: 'symmetry: 4 for the four quarter turns about the center, 8 to add the four mirrored copies.' },
    start: { type: 'position', description: 'Origin minimum corner [x, y, z] for the first linear/grid instance. Default: the source box minimum corner.' },
    include_source: { type: 'boolean', default: false, description: 'Rewrite the source instance. Symmetry and radial preserve_phase also keep the source blocks when copies overlap them unless this is true.' },
    step_rotation: { type: 'integer', default: 0, description: 'linear: cumulative CW Y rotation in degrees per instance (multiple of 90).' },
    mirror_alternate: { type: 'none|x|z', default: 'none', description: 'Mirror every odd instance across its local X or Z axis.' },
    skip_air: { type: 'boolean', default: true, description: 'Ignore empty source cells. When false, symmetry and radial preserve_phase clear cells only where every overlapping copy is empty.' },
    material_map: { type: 'any', description: 'Optional { from_block: to_block } material substitution map applied to copied blocks (family-aware).' },
  },
  plan(args, ctx) {
    let sourceBox: Box;
    if (args.part !== undefined) {
      if (args.from !== undefined || args.to !== undefined) throw new Error('array: give either part or from/to, not both.');
      const found = ctx.partBox?.(args.part);
      if (!found) throw new Error(`array: part "${args.part}" has no bounding box or does not exist.`);
      sourceBox = found;
    } else if (args.from !== undefined && args.to !== undefined) {
      sourceBox = boxOf(args.from, args.to, 'array');
    } else {
      throw new Error('array: give part, or both from and to.');
    }

    const { min, max, size } = sourceBox;
    const rawBlocks = ctx.view.inBox(min, max).filter(([, , , state]) => state && !isAir(state.name));
    if (!rawBlocks.length) throw new Error('array: the source box contains no blocks to repeat.');

    const sourceCells: { offset: [number, number, number]; state: BlockState | null }[] = [];
    if (args.skip_air) {
      for (const [x, y, z, state] of rawBlocks) {
        sourceCells.push({ offset: [x - min[0], y - min[1], z - min[2]], state });
      }
    } else {
      const lookup = new Map<string, BlockState>();
      for (const [x, y, z, state] of rawBlocks) lookup.set(`${x},${y},${z}`, state);
      for (let ly = 0; ly < size[1]; ly++) {
        for (let lz = 0; lz < size[2]; lz++) {
          for (let lx = 0; lx < size[0]; lx++) {
            sourceCells.push({ offset: [lx, ly, lz], state: lookup.get(`${min[0] + lx},${min[1] + ly},${min[2] + lz}`) ?? null });
          }
        }
      }
    }

    const mirrorAlt = parseMirror(args.mirror_alternate, 'array.mirror_alternate');
    const stepRotation = normalizeRotation(args.step_rotation ?? 0, 'array.step_rotation');
    if (args.material_map !== undefined && (!args.material_map || typeof args.material_map !== 'object' || Array.isArray(args.material_map))) {
      throw new Error('array.material_map must be an object mapping block IDs to replacement block IDs.');
    }
    const mapper = createMaterialMapper(
      args.material_map as Record<string, string> | undefined,
      ctx.materials,
      ctx.catalog ?? { state: input => ctx.materials.resolve(input, 'array.material_map')[0].state },
    );

    const mode = args.mode as 'linear' | 'grid' | 'radial' | 'symmetry';
    const instances: Instance[] = [];
    const startOrigin = (args.start ? cell(args.start, 'array.start') : [...min]) as [number, number, number];

    if (mode === 'linear') {
      if (args.step !== undefined && args.target !== undefined) {
        throw new Error('array: linear mode takes either step or target, not both.');
      }
      if (args.target !== undefined) {
        const target = cell(args.target, 'array.target');
        const delta = target.map((value, axis) => value - startOrigin[axis]);
        const distance = Math.hypot(...delta);
        if (args.count !== undefined && args.spacing !== undefined) {
          throw new Error('array: give either count or spacing with target, not both.');
        }
        let total: number;
        let spacingValue: number | null = null;
        if (args.spacing !== undefined) {
          spacingValue = positive(Number(args.spacing), 'array.spacing');
          total = Math.floor(distance / spacingValue + 1e-10) + 1;
        } else {
          total = count(args.count ?? 2, 'array.count', 2);
        }
        for (let i = 0; i < total; i++) {
          const t = spacingValue !== null
            ? (distance > 0 ? Math.min(1, (i * spacingValue) / distance) : 0)
            : (total > 1 ? i / (total - 1) : 0);
          const origin: [number, number, number] = [
            Math.round(startOrigin[0] + delta[0] * t),
            Math.round(startOrigin[1] + delta[1] * t),
            Math.round(startOrigin[2] + delta[2] * t),
          ];
          const rotation = (((i * stepRotation) % 360) + 360) % 360 as 0 | 90 | 180 | 270;
          const mirror: MirrorMode = i % 2 === 1 ? mirrorAlt : 'none';
          instances.push({ origin, rotation, mirror });
        }
      } else {
        if (args.step === undefined) throw new Error('array: linear mode requires step [dx, dz] / [dx, dy, dz], or target.');
        const step = vector3(args.step, 'array.step');
        const total = count(args.count ?? 2, 'array.count', 1);
        for (let i = 0; i < total; i++) {
          const origin: [number, number, number] = [
            Math.round(startOrigin[0] + step[0] * i),
            Math.round(startOrigin[1] + step[1] * i),
            Math.round(startOrigin[2] + step[2] * i),
          ];
          const rotation = (((i * stepRotation) % 360) + 360) % 360 as 0 | 90 | 180 | 270;
          const mirror: MirrorMode = i % 2 === 1 ? mirrorAlt : 'none';
          instances.push({ origin, rotation, mirror });
        }
      }
    } else if (mode === 'grid') {
      if (args.counts === undefined || args.spacing === undefined) {
        throw new Error('array: grid mode requires counts and spacing.');
      }
      const [nx, ny, nz] = counts3(args.counts, 'array.counts');
      const [sx, sy, sz] = vector3(args.spacing, 'array.spacing', size[1]);
      let idx = 0;
      for (let iy = 0; iy < ny; iy++) {
        for (let iz = 0; iz < nz; iz++) {
          for (let ix = 0; ix < nx; ix++) {
            const origin: [number, number, number] = [
              Math.round(startOrigin[0] + ix * sx),
              Math.round(startOrigin[1] + iy * sy),
              Math.round(startOrigin[2] + iz * sz),
            ];
            const mirror: MirrorMode = (ix + iz) % 2 === 1 ? mirrorAlt : 'none';
            instances.push({ origin, rotation: 0, mirror });
            idx++;
          }
        }
      }
    } else if (mode === 'radial') {
      if (args.center === undefined) throw new Error('array: radial mode requires center [x, z] or [x, y, z].');
      const [cx, cz, cy] = plan(args.center, 'array.center');
      const total = count(args.count ?? 4, 'array.count', 2);
      const sweep = Number(args.sweep ?? 360);
      if (!Number.isFinite(sweep) || sweep === 0) {
        throw new Error('array: radial sweep must be a finite, non-zero number.');
      }
      const fullCircle = Math.abs(sweep) >= 360 - 1e-6;
      if (args.preserve_phase) {
        // The source keeps the angle and the distance it already has about the
        // center, and every copy is that source turned a quarter at a time
        // about the center, so the copies land where the source stands turned.
        if (args.radius !== undefined) throw new Error('array: radial preserve_phase keeps the source at its own distance from the center, so radius does not apply.');
        if (Number(args.start_angle) !== 0) throw new Error('array: radial preserve_phase keeps the source at its own angle about the center, so start_angle does not apply.');
        if (args.rotate_instances === false) throw new Error('array: radial preserve_phase turns every copy with the source about the center, so rotate_instances cannot be off.');
        if (mirrorAlt !== 'none') throw new Error('array: radial preserve_phase copies the source as it stands, so mirror_alternate does not apply.');
        const step = sweep / (fullCircle ? total : total - 1);
        const turns = step / 90;
        if (!Number.isInteger(turns)) {
          throw new Error(`array: radial preserve_phase needs the step to be a whole quarter turn, so that every copy lands on the grid; got ${step}°. Use count 4 for four ways about the center, or mode "symmetry" for eight.`);
        }
        const quarterStep = ((turns % 4) + 4) % 4;
        for (let i = 0; i < total; i++) {
          const turn = (quarterStep * i) % 4;
          const [x, z] = turnedCorner(min, max, cx, cz, turn);
          instances.push({ origin: [x, min[1], z], rotation: (turn * 90) as 0 | 90 | 180 | 270, mirror: 'none' });
        }
      } else {
        const sourceCenterX = (min[0] + max[0]) / 2;
        const sourceCenterZ = (min[2] + max[2]) / 2;
        const defaultRadius = Math.hypot(sourceCenterX - cx, sourceCenterZ - cz);
        const radius = args.radius !== undefined ? positive(args.radius, 'array.radius') : (defaultRadius > 0 ? defaultRadius : Math.max(size[0], size[2]));
        const startAngle = Number(args.start_angle ?? 0);
        if (!Number.isFinite(startAngle)) {
          throw new Error('array: radial start_angle must be finite.');
        }
        const baseY = cy ?? min[1];
        for (let i = 0; i < total; i++) {
          const frac = fullCircle ? i / total : i / (total - 1);
          const angleDeg = startAngle + sweep * frac;
          const rad = (angleDeg * Math.PI) / 180;
          const snapped = args.rotate_instances
            ? (((Math.round((angleDeg - startAngle) / 90) * 90) % 360) + 360) % 360 as 0 | 90 | 180 | 270
            : 0;
          const rSize = rotatedSize(size, snapped);
          const px = Math.round(cx + Math.cos(rad) * radius - (rSize[0] - 1) / 2);
          const pz = Math.round(cz + Math.sin(rad) * radius - (rSize[2] - 1) / 2);
          const mirror: MirrorMode = i % 2 === 1 ? mirrorAlt : 'none';
          instances.push({ origin: [px, baseY, pz], rotation: snapped, mirror });
        }
      }
    } else {
      if (args.center === undefined) throw new Error('array: symmetry mode requires center [x, z] or [x, y, z].');
      if (args.count !== undefined || args.radius !== undefined || Number(args.start_angle) !== 0 || Number(args.sweep) !== 360) {
        throw new Error('array: symmetry mode places the copies by symmetry about the center, so count, radius, start_angle and sweep do not apply.');
      }
      if (mirrorAlt !== 'none') throw new Error('array: symmetry mode mirrors the copies itself, so mirror_alternate does not apply.');
      const [cx, cz] = plan(args.center, 'array.center');
      instances.push(...symmetricInstances(min, max, cx, cz, Number(args.folds ?? 4)));
    }

    const filtered = instances.filter(instance => {
      if (args.include_source) return true;
      return !(
        instance.origin[0] === min[0]
        && instance.origin[1] === min[1]
        && instance.origin[2] === min[2]
        && instance.rotation === 0
        && instance.mirror === 'none'
      );
    });

    const corners: number[][] = [];
    for (const instance of filtered) {
      const rSize = rotatedSize(size, instance.rotation);
      corners.push(
        instance.origin,
        [instance.origin[0] + rSize[0] - 1, instance.origin[1] + rSize[1] - 1, instance.origin[2] + rSize[2] - 1],
      );
    }

    const aroundCenter = mode === 'symmetry' || (mode === 'radial' && args.preserve_phase);
    const protectedSource = aroundCenter && !args.include_source
      ? new Set(rawBlocks.map(([x, y, z]) => `${x},${y},${z}`))
      : null;
    const metrics = { instances: filtered.length, blocks: 0 };
    return {
      box: boxOfPoints(corners),
      metrics,
      emit({ put }) {
        // Where rotated copies overlap, their solid cells take precedence over empty ones.
        const solids = aroundCenter && !args.skip_air ? new Set<string>() : null;
        const passes = solids ? ['solid', 'air'] : ['all'];
        metrics.blocks = 0;
        for (const pass of passes) for (const instance of filtered) {
          const transform = { at: [0, 0, 0] as [number, number, number], rotation: instance.rotation, mirror: instance.mirror };
          for (const { offset, state } of sourceCells) {
            if ((pass === 'solid' && !state) || (pass === 'air' && state)) continue;
            const [tx, ty, tz] = localOffsetTransformed(offset, size, instance.rotation, instance.mirror);
            const x = instance.origin[0] + tx, y = instance.origin[1] + ty, z = instance.origin[2] + tz;
            if (solids || protectedSource) {
              const key = `${x},${y},${z}`;
              if (protectedSource?.has(key) || (!state && solids?.has(key))) continue;
              if (state) solids?.add(key);
            }
            put(x, y, z, transformBlockState(mapper(state), transform));
            metrics.blocks++;
          }
        }
      },
    };
  },
};

export default [array];
