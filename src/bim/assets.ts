// Architectural asset schema, parameter validation, voxel capture, and
// multi-scope registry (inline > project > global library > built-ins).

import { blockEntityOf } from '../core/block-entities.ts';
import { boundsOf, boxBetween, inBox, isAir, point, stateKey, stateOf } from '../core/scene.ts';
import type { Block, BlockState, BuildScene, Project } from '../core/scene.ts';
import { modelOf } from './model.ts';
import { expand, expandMaterial, planOnly, shown } from './ops/common.ts';
import { parseFacing } from './transform.ts';
import type {
  ArchitecturalAsset,
  AssetFormat,
  AssetKind,
  AssetResolver,
  AssetSource,
  Ctx,
  Facing,
  ParamSpec,
  ParamType,
  ResolvedAsset,
  Variables,
  VoxelAssetData,
  VoxelBlockEntityEntry,
} from './types.ts';

export const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
export const PARAM_TYPES: readonly ParamType[] = ['integer', 'scalar', 'boolean', 'string', 'material', 'enum', 'position', 'plan2'];
const ASSET_KINDS: readonly AssetKind[] = ['component', 'assembly'];
const ASSET_FORMATS: readonly AssetFormat[] = ['parametric', 'voxel'];
const MAX_ASSET_VOXELS = 500_000;

function parseParamSpec(name: string, raw: unknown, label: string): ParamSpec {
  if (!ASSET_ID_PATTERN.test(name)) {
    throw new Error(`${label}: parameter name ${shown(name)} must use letters, digits, "_" and "-".`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label}.params.${name} must be an object with a type.`);
  }
  const spec = raw as Record<string, unknown>;
  const type = spec.type as ParamType;
  if (!PARAM_TYPES.includes(type)) {
    throw new Error(`${label}.params.${name}.type must be one of ${PARAM_TYPES.join(', ')}.`);
  }
  if (spec.required !== undefined && typeof spec.required !== 'boolean') {
    throw new Error(`${label}.params.${name}.required must be a boolean.`);
  }
  if (spec.min !== undefined && (typeof spec.min !== 'number' || !Number.isFinite(spec.min))) {
    throw new Error(`${label}.params.${name}.min must be a finite number.`);
  }
  if (spec.max !== undefined && (typeof spec.max !== 'number' || !Number.isFinite(spec.max))) {
    throw new Error(`${label}.params.${name}.max must be a finite number.`);
  }
  if (spec.min !== undefined && spec.max !== undefined && (spec.min as number) > (spec.max as number)) {
    throw new Error(`${label}.params.${name}: min cannot exceed max.`);
  }
  if (spec.step !== undefined && (typeof spec.step !== 'number' || !Number.isFinite(spec.step) || spec.step <= 0)) {
    throw new Error(`${label}.params.${name}.step must be a positive number.`);
  }
  if (type === 'enum') {
    if (!Array.isArray(spec.options) || !spec.options.length || spec.options.some(opt => typeof opt !== 'string' || !opt)) {
      throw new Error(`${label}.params.${name}: enum parameter requires a non-empty options array of strings.`);
    }
  } else if (spec.options !== undefined) {
    throw new Error(`${label}.params.${name}.options is only valid for enum parameters.`);
  }
  if (spec.description !== undefined && typeof spec.description !== 'string') {
    throw new Error(`${label}.params.${name}.description must be a string.`);
  }
  return {
    type,
    ...(spec.default !== undefined ? { default: structuredClone(spec.default) } : {}),
    ...(spec.required !== undefined ? { required: spec.required as boolean } : {}),
    ...(spec.min !== undefined ? { min: spec.min as number } : {}),
    ...(spec.max !== undefined ? { max: spec.max as number } : {}),
    ...(spec.step !== undefined ? { step: spec.step as number } : {}),
    ...(spec.options !== undefined ? { options: [...(spec.options as string[])] } : {}),
    ...(spec.description !== undefined ? { description: spec.description as string } : {}),
  };
}

function parseVoxelData(raw: unknown, label: string): VoxelAssetData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label}.voxel must be an object with size, palette and voxels.`);
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.size) || obj.size.length !== 3 || !obj.size.every(n => Number.isInteger(n) && n >= 1)) {
    throw new Error(`${label}.voxel.size must be [width, height, depth] of positive integers.`);
  }
  if (!Array.isArray(obj.palette) || !obj.palette.length) {
    throw new Error(`${label}.voxel.palette must be a non-empty array of block states.`);
  }
  const palette: BlockState[] = obj.palette.map((entry, idx) => {
    const state = stateOf(entry);
    if (isAir(state.name)) throw new Error(`${label}.voxel.palette[${idx}] cannot be air.`);
    return state;
  });
  if (!Array.isArray(obj.voxels) || obj.voxels.length % 4 !== 0 || !obj.voxels.length) {
    throw new Error(`${label}.voxel.voxels must be a non-empty flat array of [x, y, z, paletteIndex, ...] integers.`);
  }
  const count = obj.voxels.length / 4;
  if (count > MAX_ASSET_VOXELS) {
    throw new Error(`${label}.voxel exceeds the maximum of ${MAX_ASSET_VOXELS.toLocaleString()} voxels.`);
  }
  const voxels: number[] = new Array(obj.voxels.length);
  for (let i = 0; i < count; i++) {
    const base = i * 4;
    const x = obj.voxels[base];
    const y = obj.voxels[base + 1];
    const z = obj.voxels[base + 2];
    const p = obj.voxels[base + 3];
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) {
      throw new Error(`${label}.voxel.voxels[${i}] must have integer coordinates.`);
    }
    if (!Number.isInteger(p) || p < 0 || p >= palette.length) {
      throw new Error(`${label}.voxel.voxels[${i}] has an invalid palette index ${shown(p)}.`);
    }
    voxels[base] = x;
    voxels[base + 1] = y;
    voxels[base + 2] = z;
    voxels[base + 3] = p;
  }
  let blockEntities: VoxelBlockEntityEntry[] | undefined;
  if (obj.blockEntities !== undefined) {
    if (!Array.isArray(obj.blockEntities)) throw new Error(`${label}.voxel.blockEntities must be an array.`);
    blockEntities = obj.blockEntities.map((entry, idx) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`${label}.voxel.blockEntities[${idx}] must be { index, blockEntity }.`);
      }
      const row = entry as { index?: unknown; blockEntity?: unknown };
      if (!Number.isInteger(row.index) || (row.index as number) < 0 || (row.index as number) >= count) {
        throw new Error(`${label}.voxel.blockEntities[${idx}].index is out of range.`);
      }
      const state = palette[voxels[(row.index as number) * 4 + 3]];
      const entity = blockEntityOf(state, row.blockEntity);
      if (!entity) throw new Error(`${label}.voxel.blockEntities[${idx}] is not valid for ${state.name}.`);
      return { index: row.index as number, blockEntity: entity };
    });
  }
  return {
    size: [obj.size[0] as number, obj.size[1] as number, obj.size[2] as number],
    palette,
    voxels,
    ...(blockEntities?.length ? { blockEntities } : {}),
  };
}

/** Validates and normalizes an ArchitecturalAsset definition (Component or Assembly). */
export function parseAsset(input: unknown, options: { expectedKind?: AssetKind; defaultId?: string } = {}): ArchitecturalAsset {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Architectural asset must be an object.');
  }
  const raw = input as Record<string, unknown>;
  const id = (raw.id ?? options.defaultId) as string;
  if (typeof id !== 'string' || !ASSET_ID_PATTERN.test(id)) {
    throw new Error(`Asset id ${shown(id)} must be 1–80 letters, digits, "_" or "-".`);
  }
  const label = `asset "${id}"`;
  const kind = (raw.kind ?? options.expectedKind) as AssetKind;
  if (!ASSET_KINDS.includes(kind)) {
    throw new Error(`${label}: kind must be "component" or "assembly".`);
  }
  if (options.expectedKind && kind !== options.expectedKind) {
    throw new Error(`${label}: expected kind "${options.expectedKind}", got "${kind}".`);
  }
  const format = (raw.format ?? (raw.voxel !== undefined ? 'voxel' : 'parametric')) as AssetFormat;
  if (!ASSET_FORMATS.includes(format)) {
    throw new Error(`${label}: format must be "parametric" or "voxel".`);
  }
  if (kind === 'component' && format !== 'parametric') {
    throw new Error(`${label}: components must be parametric (composed of primitives). Use kind "assembly" for reusable voxel assets.`);
  }
  if (raw.version !== undefined && raw.version !== 1) {
    throw new Error(`${label}: unsupported asset version ${shown(raw.version)}.`);
  }
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
  if (name.length > 120) throw new Error(`${label}: name must be at most 120 characters.`);
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  if (description.length > 1000) throw new Error(`${label}: description must be at most 1000 characters.`);
  const category = typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim() : (kind === 'component' ? 'custom' : 'building');
  const tags: string[] = [];
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 40)) {
      throw new Error(`${label}: tags must be an array of short strings.`);
    }
    for (const tag of raw.tags) {
      const clean = tag.trim();
      if (!tags.includes(clean)) tags.push(clean);
    }
  }
  const defaultFacing: Facing = raw.defaultFacing !== undefined
    ? parseFacing(raw.defaultFacing, `${label}.defaultFacing`)
    : raw.default_facing !== undefined
      ? parseFacing(raw.default_facing, `${label}.default_facing`)
      : 'south';

  let params: Record<string, ParamSpec> | undefined;
  if (raw.params !== undefined) {
    if (Array.isArray(raw.params)) {
      // Shorthand compatibility: ["width", "height"] -> required scalar/any specs.
      params = {};
      for (const item of raw.params) {
        if (typeof item !== 'string' || !ASSET_ID_PATTERN.test(item)) {
          throw new Error(`${label}: invalid parameter name ${shown(item)}.`);
        }
        params[item] = { type: 'scalar', required: true };
      }
    } else if (raw.params && typeof raw.params === 'object') {
      params = {};
      for (const [paramName, spec] of Object.entries(raw.params as Record<string, unknown>)) {
        params[paramName] = parseParamSpec(paramName, spec, label);
      }
    } else {
      throw new Error(`${label}: params must be an object mapping parameter names to parameter specs.`);
    }
  }

  let anchors: Record<string, unknown> | undefined;
  if (raw.anchors !== undefined) {
    if (!raw.anchors || typeof raw.anchors !== 'object' || Array.isArray(raw.anchors)) {
      throw new Error(`${label}: anchors must be an object mapping anchor names to coordinates or expressions.`);
    }
    anchors = {};
    for (const [anchorName, value] of Object.entries(raw.anchors as Record<string, unknown>)) {
      if (!ASSET_ID_PATTERN.test(anchorName)) {
        throw new Error(`${label}: anchor name ${shown(anchorName)} must use letters, digits, "_" and "-".`);
      }
      anchors[anchorName] = structuredClone(value);
    }
  }

  let steps: Record<string, unknown>[] | undefined;
  if (raw.steps !== undefined) {
    if (!Array.isArray(raw.steps) || raw.steps.some(step => !step || typeof step !== 'object' || Array.isArray(step))) {
      throw new Error(`${label}: steps must be an array of step objects.`);
    }
    steps = structuredClone(raw.steps) as Record<string, unknown>[];
  }

  let voxel: VoxelAssetData | undefined;
  if (raw.voxel !== undefined) {
    voxel = parseVoxelData(raw.voxel, label);
  }

  if (format === 'parametric' && (!steps || !steps.length)) {
    throw new Error(`${label}: parametric ${kind} requires a non-empty steps array.`);
  }
  if (format === 'voxel' && !voxel) {
    throw new Error(`${label}: voxel assembly requires voxel data.`);
  }

  return {
    version: 1,
    id,
    kind,
    format,
    name,
    description,
    category,
    tags,
    defaultFacing,
    ...(params && Object.keys(params).length ? { params } : {}),
    ...(anchors && Object.keys(anchors).length ? { anchors } : {}),
    ...(steps?.length ? { steps } : {}),
    ...(voxel ? { voxel } : {}),
    ...(typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
  };
}

/** Validates and resolves parameter values passed when instantiating a Component or Assembly. */
export function bindAssetParams(
  asset: ArchitecturalAsset,
  rawParams: unknown,
  ctx: Ctx,
  outerVariables: Variables,
  label: string,
): Record<string, unknown> {
  if (rawParams !== undefined && (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams))) {
    throw new Error(`${label}: params must be an object.`);
  }
  const given = (rawParams ?? {}) as Record<string, unknown>;
  const specs = asset.params ?? {};
  const unknown = Object.keys(given).filter(name => !Object.hasOwn(specs, name));
  if (unknown.length) {
    throw new Error(`${label}: "${asset.id}" takes no parameter ${unknown.map(shown).join(', ')}. Accepted: ${Object.keys(specs).join(', ') || 'none'}.`);
  }

  const bound: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(specs)) {
    const provided = given[name];
    let rawValue: unknown;
    if (provided === undefined || provided === null) {
      if (spec.default !== undefined) rawValue = spec.default;
      else if (spec.required !== false) throw new Error(`${label}: "${asset.id}" requires parameter "${name}".`);
      else continue;
    } else {
      rawValue = spec.type === 'material'
        ? expandMaterial(ctx, provided, outerVariables)
        : expand(ctx, provided, outerVariables);
    }

    bound[name] = coerceParam(rawValue, spec, `${label}.params.${name}`, ctx, outerVariables);
  }
  return bound;
}

function coerceParam(value: unknown, spec: ParamSpec, label: string, ctx: Ctx, variables: Variables): unknown {
  switch (spec.type) {
    case 'integer':
    case 'scalar': {
      const numeric = typeof value === 'string' && value.trim()
        ? (Number.isFinite(Number(value)) ? Number(value) : ctx.evaluate(value, variables))
        : value;
      if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
        throw new Error(`${label} must be ${spec.type === 'integer' ? 'an integer' : 'a number'}, got ${shown(value)}.`);
      }
      if (spec.type === 'integer' && !Number.isInteger(numeric)) {
        throw new Error(`${label} must be an integer, got ${shown(value)}.`);
      }
      if (spec.min !== undefined && numeric < spec.min) {
        throw new Error(`${label} must be at least ${spec.min}, got ${numeric}.`);
      }
      if (spec.max !== undefined && numeric > spec.max) {
        throw new Error(`${label} must be at most ${spec.max}, got ${numeric}.`);
      }
      return numeric;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') throw new Error(`${label} must be true or false, got ${shown(value)}.`);
      return value;
    }
    case 'string': {
      if (typeof value !== 'string') throw new Error(`${label} must be a string, got ${shown(value)}.`);
      return value;
    }
    case 'enum': {
      if (typeof value !== 'string' || !spec.options?.includes(value)) {
        throw new Error(`${label} must be one of ${(spec.options ?? []).join(', ')}, got ${shown(value)}.`);
      }
      return value;
    }
    case 'material': {
      // Validate material eagerly against active catalog.
      ctx.materials.resolve(value, label);
      return value;
    }
    case 'position': {
      return [...point(value, label)];
    }
    case 'plan2': {
      return planOnly(value, label);
    }
  }
}

export interface CaptureVoxelOptions {
  id: string;
  source: 'selection' | 'box' | 'parts' | 'scene';
  from?: unknown;
  to?: unknown;
  parts?: string[];
  name?: string;
  description?: string;
  category?: string;
  tags?: string[];
  defaultFacing?: Facing;
  anchorMode?: 'min' | 'center_bottom';
  origin?: unknown;
  anchors?: Record<string, unknown>;
}

/** Captures blocks (and block entities) from the active scene into a reusable Voxel Assembly asset. */
export function captureVoxelAsset(scene: BuildScene, options: CaptureVoxelOptions): ArchitecturalAsset {
  if (typeof options.id !== 'string' || !ASSET_ID_PATTERN.test(options.id)) {
    throw new Error(`Asset id ${shown(options.id)} must be 1–80 letters, digits, "_" or "-".`);
  }
  let blocks: Block[] = [];
  if (options.source === 'selection') {
    checkCaptureSize(scene.selection.size);
    blocks = scene.selected;
    if (!blocks.length) throw new Error('Select blocks before capturing a selection asset.');
  } else if (options.source === 'box') {
    if (options.from === undefined || options.to === undefined) throw new Error('source "box" requires both from and to.');
    const box = boxBetween(point(options.from, 'from'), point(options.to, 'to'));
    for (const section of scene.blocks.keysInBox(box)) {
      for (const block of scene.blocks.sectionValues(section)) {
        if (inBox(block.pos, box)) blocks.push(block);
      }
    }
    if (!blocks.length) throw new Error('The capture box contains no blocks.');
  } else if (options.source === 'parts') {
    if (!Array.isArray(options.parts) || !options.parts.length) throw new Error('source "parts" requires a non-empty parts array.');
    const model = modelOf(scene);
    const cellKeys = new Set<string>();
    for (const id of options.parts) {
      if (!model.parts.has(id)) throw new Error(`There is no part "${id}" in the model.`);
      for (const desc of model.descendantIds(id)) {
        const part = model.parts.get(desc);
        if (!part) continue;
        for (const key of part.at.keys()) cellKeys.add(key);
      }
    }
    for (const key of cellKeys) {
      const block = scene.blocks.get(key);
      if (block && !isAir(block.state.name)) blocks.push(block);
    }
    if (!blocks.length) throw new Error('The selected parts currently contain no blocks in the scene.');
  } else if (options.source === 'scene') {
    blocks = [...scene.blocks.values()];
    if (!blocks.length) throw new Error('The scene has no blocks to capture.');
  } else {
    throw new Error('capture source must be selection, box, parts or scene.');
  }

  return buildVoxelAssetFromBlocks(blocks, {
    id: options.id,
    name: options.name,
    description: options.description,
    category: options.category,
    tags: options.tags,
    defaultFacing: options.defaultFacing,
    anchorMode: options.anchorMode,
    origin: options.origin,
    anchors: options.anchors,
  });
}

/** Converts a decoded Minecraft structure or project into a reusable Voxel Assembly asset. */
export function voxelAssetFromProject(project: Project, options: {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  tags?: string[];
  defaultFacing?: Facing;
  anchorMode?: 'min' | 'center_bottom';
}): ArchitecturalAsset {
  if (!project.blocks.length) throw new Error('The imported structure contains no blocks.');
  return buildVoxelAssetFromBlocks(project.blocks, {
    id: options.id,
    name: options.name ?? project.name,
    description: options.description,
    category: options.category ?? 'custom',
    tags: options.tags,
    defaultFacing: options.defaultFacing,
    anchorMode: options.anchorMode ?? 'min',
  });
}

function checkCaptureSize(count: number) {
  if (count > MAX_ASSET_VOXELS) {
    throw new Error(`Captured asset has ${count.toLocaleString()} blocks, exceeding the limit of ${MAX_ASSET_VOXELS.toLocaleString()}.`);
  }
}

function buildVoxelAssetFromBlocks(blocks: Block[], options: {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  tags?: string[];
  defaultFacing?: Facing;
  anchorMode?: 'min' | 'center_bottom';
  origin?: unknown;
  anchors?: Record<string, unknown>;
}): ArchitecturalAsset {
  checkCaptureSize(blocks.length);
  const bounds = boundsOf(blocks);
  if (!bounds) throw new Error('Cannot capture an empty block set.');

  let origin: [number, number, number];
  if (options.origin !== undefined) {
    const p = point(options.origin, 'origin');
    origin = [p[0], p[1], p[2]];
  } else if (options.anchorMode === 'center_bottom') {
    origin = [
      Math.floor((bounds.min[0] + bounds.max[0]) / 2),
      bounds.min[1],
      Math.floor((bounds.min[2] + bounds.max[2]) / 2),
    ];
  } else {
    origin = [bounds.min[0], bounds.min[1], bounds.min[2]];
  }

  const palette: BlockState[] = [];
  const paletteIds = new Map<string, number>();
  const voxels: number[] = [];
  const blockEntities: VoxelBlockEntityEntry[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (isAir(block.state.name)) continue;
    const key = stateKey(block.state);
    let idx = paletteIds.get(key);
    if (idx === undefined) {
      idx = palette.length;
      palette.push(structuredClone(block.state));
      paletteIds.set(key, idx);
    }
    const voxelIndex = voxels.length / 4;
    voxels.push(
      block.pos[0] - origin[0],
      block.pos[1] - origin[1],
      block.pos[2] - origin[2],
      idx,
    );
    if (block.blockEntity) {
      blockEntities.push({ index: voxelIndex, blockEntity: structuredClone(block.blockEntity) });
    }
  }

  const now = Date.now();
  const minLocal = [bounds.min[0] - origin[0], bounds.min[1] - origin[1], bounds.min[2] - origin[2]];
  const maxLocal = [bounds.max[0] - origin[0], bounds.max[1] - origin[1], bounds.max[2] - origin[2]];
  const defaultAnchors: Record<string, unknown> = {
    origin: [0, 0, 0],
    center_bottom: [Math.floor((minLocal[0] + maxLocal[0]) / 2), minLocal[1], Math.floor((minLocal[2] + maxLocal[2]) / 2)],
    ...(options.anchors ?? {}),
  };

  return parseAsset({
    version: 1,
    id: options.id,
    kind: 'assembly',
    format: 'voxel',
    name: options.name ?? options.id,
    description: options.description ?? `Captured voxel assembly (${bounds.size.join('×')}, ${voxels.length / 4} blocks).`,
    category: options.category ?? 'custom',
    tags: options.tags ?? ['captured'],
    defaultFacing: options.defaultFacing ?? 'south',
    anchors: defaultAnchors,
    voxel: {
      size: [bounds.size[0], bounds.size[1], bounds.size[2]],
      palette,
      voxels,
      ...(blockEntities.length ? { blockEntities } : {}),
    },
    createdAt: now,
    updatedAt: now,
  });
}

/** Returns the project-scoped architectural asset map stored on a scene. */
export function projectAssetsOf(scene: BuildScene): Record<string, ArchitecturalAsset> {
  return scene.design.assets ?? {};
}

/** Saves a validated asset into the active project's design registry (undoable). */
export function saveProjectAsset(scene: BuildScene, asset: ArchitecturalAsset, overwrite = false): ArchitecturalAsset {
  const existing = projectAssetsOf(scene);
  if (!overwrite && Object.hasOwn(existing, asset.id)) {
    throw new Error(`Project already has an asset "${asset.id}". Set overwrite: true to replace it.`);
  }
  const now = Date.now();
  const stored: ArchitecturalAsset = {
    ...structuredClone(asset),
    createdAt: existing[asset.id]?.createdAt ?? asset.createdAt ?? now,
    updatedAt: now,
  };
  scene.setDesign({
    ...scene.design,
    assets: { ...existing, [stored.id]: stored },
  });
  return stored;
}

/** Deletes an asset from the active project's design registry (undoable). */
export function deleteProjectAsset(scene: BuildScene, id: string): boolean {
  const existing = projectAssetsOf(scene);
  if (!Object.hasOwn(existing, id)) return false;
  const next = { ...existing };
  delete next[id];
  scene.setDesign({
    ...scene.design,
    assets: Object.keys(next).length ? next : undefined,
  });
  return true;
}

/** Parses an optionally qualified asset reference such as "builtin:porch", "library:house", "project:bay", or bare "porch". */
export function splitAssetRef(ref: string): { scope?: AssetSource; id: string } {
  const colon = ref.indexOf(':');
  if (colon < 0) return { id: ref };
  const prefix = ref.slice(0, colon);
  const id = ref.slice(colon + 1);
  if (prefix === 'builtin' || prefix === 'library' || prefix === 'project') {
    return { scope: prefix, id };
  }
  return { id: ref };
}

/** Builds a unified asset resolver combining inline, project, global library and built-in definitions. */
export function createAssetRegistry(sources: {
  inlineComponents?: Map<string, ArchitecturalAsset>;
  inlineAssemblies?: Map<string, ArchitecturalAsset>;
  projectAssets?: Record<string, ArchitecturalAsset>;
  libraryAssets?: readonly ArchitecturalAsset[];
  builtins?: readonly ArchitecturalAsset[];
}): AssetResolver {
  const projectMap = new Map<string, ArchitecturalAsset>(Object.entries(sources.projectAssets ?? {}));
  const libraryMap = new Map<string, ArchitecturalAsset>((sources.libraryAssets ?? []).map(asset => [asset.id, asset]));
  const builtinMap = new Map<string, ArchitecturalAsset>((sources.builtins ?? []).map(asset => [asset.id, asset]));

  const matchKind = (asset: ArchitecturalAsset | undefined, kind?: AssetKind): asset is ArchitecturalAsset => {
    return Boolean(asset && (!kind || asset.kind === kind));
  };

  function get(rawRef: string, kind?: AssetKind): ResolvedAsset | undefined {
    const { scope, id } = splitAssetRef(rawRef);
    if (scope === 'project') {
      const asset = projectMap.get(id);
      return matchKind(asset, kind) ? { asset, source: 'project' } : undefined;
    }
    if (scope === 'library') {
      const asset = libraryMap.get(id);
      return matchKind(asset, kind) ? { asset, source: 'library' } : undefined;
    }
    if (scope === 'builtin') {
      const asset = builtinMap.get(id);
      return matchKind(asset, kind) ? { asset, source: 'builtin' } : undefined;
    }
    if (!kind || kind === 'component') {
      const inline = sources.inlineComponents?.get(id);
      if (matchKind(inline, kind)) return { asset: inline, source: 'inline' };
    }
    if (!kind || kind === 'assembly') {
      const inline = sources.inlineAssemblies?.get(id);
      if (matchKind(inline, kind)) return { asset: inline, source: 'inline' };
    }
    const proj = projectMap.get(id);
    if (matchKind(proj, kind)) return { asset: proj, source: 'project' };
    const lib = libraryMap.get(id);
    if (matchKind(lib, kind)) return { asset: lib, source: 'library' };
    const built = builtinMap.get(id);
    if (matchKind(built, kind)) return { asset: built, source: 'builtin' };
    return undefined;
  }

  function list(filter: { kind?: AssetKind; source?: AssetSource; format?: AssetFormat; category?: string; query?: string } = {}): ResolvedAsset[] {
    const ordered: ResolvedAsset[] = [];
    const add = (map: Map<string, ArchitecturalAsset>, source: AssetSource) => {
      if (filter.source && filter.source !== source) return;
      for (const asset of map.values()) ordered.push({ asset, source });
    };
    add(projectMap, 'project');
    add(libraryMap, 'library');
    add(builtinMap, 'builtin');

    const q = filter.query?.trim().toLowerCase();
    return ordered.filter(({ asset }) => {
      if (filter.kind && asset.kind !== filter.kind) return false;
      if (filter.format && asset.format !== filter.format) return false;
      if (filter.category && asset.category !== filter.category) return false;
      if (q) {
        const hay = `${asset.id} ${asset.name} ${asset.description} ${asset.category} ${asset.tags.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  return { get, list };
}

/** Concise summary of an asset for MCP list_assets and UI listings. */
export function summarizeAsset({ asset, source }: ResolvedAsset, includeDefinition = false) {
  const summary: Record<string, unknown> = {
    id: asset.id,
    ref: `${source}:${asset.id}`,
    kind: asset.kind,
    format: asset.format,
    source,
    name: asset.name,
    description: asset.description,
    category: asset.category,
    tags: asset.tags,
    defaultFacing: asset.defaultFacing,
    paramCount: asset.params ? Object.keys(asset.params).length : 0,
    ...(asset.params ? { params: asset.params } : {}),
    ...(asset.anchors ? { anchors: Object.keys(asset.anchors) } : {}),
    ...(asset.steps ? { stepCount: asset.steps.length } : {}),
    ...(asset.voxel ? { size: asset.voxel.size, blockCount: asset.voxel.voxels.length / 4, paletteCount: asset.voxel.palette.length } : {}),
  };
  if (includeDefinition) {
    summary.definition = structuredClone(asset);
  }
  return summary;
}
