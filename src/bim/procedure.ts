// Procedural tool calling: one call runs a whole procedure of Primitives,
// parametric Components and Assemblies. Loops, conditions, templates and
// expressions unfold into steps; each is planned in order with everything
// planned before it to count from, and only when every step has passed its
// checks does the result reach the scene, as one undoable change.
// Named steps, components and assemblies form a hierarchical ledger in the
// building model, so later calls can count from them, rebuild or re-parameterize
// them in place, or remove whole subtrees cleanly.

import { CellMap, CellSet, cellPosition as parseTriple } from './cell-map.ts';
import limitSettings from '../mcp-limits.json' with { type: 'json' };
import { bindAssetParams, createAssetRegistry, parseAsset, projectAssetsOf } from './assets.ts';
import { evaluate, evaluateCondition } from './expression.ts';
import { BUILTIN_ASSETS } from './library/builtins.ts';
import { createMaterials } from './materials.ts';
import { hashSeed } from './math.ts';
import { anchorsOf, anchorValue, partFromCells, refreshBoxes } from './model.ts';
import { applyStep, expand, planStep, stepOf } from './ops/index.ts';
import { unionBox } from './ops/common.ts';
import { resolveRelations, STEP } from './resolve.ts';
import { spaceCheck } from './site-plan.ts';
import { suggestBlockIds } from './suggest.ts';
import {
  composeTransforms,
  createMaterialMapper,
  IDENTITY_TRANSFORM,
  inverseTransformBlockState,
  inverseTransformPoint,
  isIdentityTransform,
  resolveTransform,
  transformAnchorValue,
  transformBlockState,
  transformPoint,
  transformView,
} from './transform.ts';
import { boxBetween, isAir, isGroundSupport, sameState } from '../core/scene.ts';
import { parseWorldSeed } from '../core/world-seed.ts';
import type { BimModel } from './model.ts';
import type { SitePlan } from './site-plan.ts';
import type { BlockEntity, BuildScene } from '../core/scene.ts';
import type {
  Anchors,
  AnchorValue,
  ArchitecturalAsset,
  AssetKind,
  AssetResolver,
  AssetTier,
  AssetTransform,
  BlockState,
  Box,
  Catalog,
  Ctx,
  DatumModel,
  Facing,
  MirrorMode,
  Model,
  Part,
  Refs,
  Variables,
  View,
} from './types.ts';

class PointBounds {
  min = [Infinity, Infinity, Infinity];
  max = [-Infinity, -Infinity, -Infinity];
  include(point: number[]) {
    for (let axis = 0; axis < 3; axis++) {
      this.min[axis] = Math.min(this.min[axis], point[axis]);
      this.max[axis] = Math.max(this.max[axis], point[axis]);
    }
  }
  box(): Box | null {
    return Number.isFinite(this.min[0]) ? boxBetween(this.min, this.max) : null;
  }
}

const CONTROL = ['op', 'id', 'repeat', 'use', 'args', 'when'];
const ASSET_CONTROL = ['component', 'assembly', 'id', 'at', 'facing', 'rotation', 'mirror', 'params', 'args', 'material_map', 'repeat', 'when'];
const ID = /^[A-Za-z0-9_-]+$/;
const DEPTH = 8;

/** A step as it arrives in a procedure, before its arguments are checked. */
type RawStep = Record<string, unknown>;
/** A step unfolded out of its loops: primitive op, component call, or assembly call. */
type UnfoldedStep =
  | { kind: 'primitive'; step: RawStep & { op: string }; variables: Variables; path: string }
  | { kind: 'asset'; assetKind: AssetKind; ref: string; step: RawStep; variables: Variables; path: string };
/** How an argument expression is worked out in the variables of a round. */
type Expander = (value: unknown, variables: Variables) => unknown;

/** A template as it arrives, before its params and steps are checked. */
interface RawTemplate { params?: unknown[]; steps?: unknown[] }
/** A template with its params bound and its steps ready to unfold. */
interface BoundTemplate { params: string[]; steps: RawStep[] }
/** A procedure document as it arrives, before its fields are checked. */
interface RawDocument {
  seed?: unknown;
  templates?: unknown;
  components?: unknown;
  assemblies?: unknown;
  steps?: unknown;
}
/** One loop of a repeat, as it arrives. */
interface RawLoop { var?: unknown; in?: unknown; from?: unknown; to?: unknown; step?: unknown }

/** One step of the procedure as it is planned. */
interface StepReport {
  id?: string;
  op: string;
  tier?: AssetTier;
  assetId?: string;
  datum?: boolean;
  blocks?: number;
  metrics?: Record<string, number>;
}

/** A part planned by this call, before it is taken into the ledger. */
interface PlannedPart {
  id: string;
  op: string;
  tier?: AssetTier;
  assetId?: string;
  parent?: string;
  children?: string[];
  transform?: AssetTransform;
  params?: Record<string, unknown>;
  materialMap?: Record<string, string>;
  /** The asset definition, when the procedure defined the asset itself. */
  definition?: ArchitecturalAsset;
  input: Record<string, unknown>;
  variables: Variables;
  cells: CellMap<BlockState | null>;
  box: Box | null;
  anchors: Anchors;
  refs: Refs;
  /** Keeps the box of a part that wrote no blocks of its own, such as a clear. */
  keepBox?: boolean;
}

/**
 * The context of the part being re-planned: the parts that hold it, and the
 * place they stand in. A part written in the space of another part counts from
 * that part's frame, so its own frame has to be given back to it.
 */
export interface ParentContext {
  /** The material overrides of the parts that hold it, outermost first. */
  materialMaps?: (Record<string, string> | undefined)[];
  /** The local anchors of the parts that hold it and of their siblings, by their local ids. */
  anchors?: Map<string, { anchors: Anchors; box: Box | null }>;
}

/** Active local coordinate frame for a Component or Assembly execution. */
interface ExecutionFrame {
  tier: 'root' | AssetKind;
  parentWorldId?: string;
  ownerStack: string[];
  transforms: AssetTransform[];
  mappers: ((state: BlockState | null) => BlockState | null)[];
  localAnchors: Map<string, { anchors: Anchors; box: Box | null }>;
  view: View;
  toWorldPoint(point: readonly number[]): [number, number, number];
  fromWorldPoint(point: readonly number[]): [number, number, number];
  toWorldState(state: BlockState | null): BlockState | null;
  toWorldAnchor(value: AnchorValue): AnchorValue;
  putWorld(wx: number, wy: number, wz: number, state: BlockState | null, blockEntity?: BlockEntity): void;
}

/** The model a procedure plans against: the ledger, plus the restore and rebuild operations commit takes. */
type ProcedureModel = Model & Pick<BimModel, 'restoresFor' | 'rebuild' | 'rebuildBatch' | 'descendantIds'>;

const fail: (path: string, message: string) => never = (path, message) => {
  throw new Error(`${path}: ${message}`);
};

/** The loops a repeat declares: a count, a list of values, one loop, or nested loops. */
function loopsOf(repeat: unknown, path: string): RawLoop[] {
  const given = (Array.isArray(repeat) ? repeat : [repeat]) as (number | RawLoop)[];
  const loops = given.length > 1 && given.every(entry => typeof entry === 'number') ? [{ var: 'i', in: given }] : given;
  for (const loop of loops) {
    if (typeof loop !== 'number' && (typeof loop !== 'object' || loop === null || Array.isArray(loop) || !ID.test(String(loop?.var)))) {
      fail(path, 'repeat must be a count, a list of values, or loops { var, from, to, step } or { var, in: [...] }.');
    }
  }
  return loops.map(loop => (typeof loop === 'number' ? { var: 'i', from: 0, to: loop - 1 } : loop));
}

function valuesOf(loop: RawLoop, variables: Variables, path: string, expandValue: Expander): number[] {
  // Counts and bounds may count from references and outer variables.
  const integer = (value: unknown, what: string): number => {
    const number = expandValue(value, variables);
    if (!Number.isInteger(number)) fail(path, `the "${loop.var}" loop needs an integer ${what}, got ${JSON.stringify(value)}.`);
    return number as number;
  };
  if (loop.in !== undefined) {
    if (!Array.isArray(loop.in)) fail(path, `the "${loop.var}" loop needs in: [values].`);
    return loop.in.map(value => expandValue(value, variables) as number);
  }
  const [from, to, step] = [loop.from === undefined ? 0 : integer(loop.from, 'from'), integer(loop.to, 'to'), loop.step === undefined ? 1 : integer(loop.step, 'step')];
  if (step === 0) fail(path, `the "${loop.var}" loop needs a step other than 0.`);
  return Array.from({ length: Math.max(0, Math.floor((to - from) / step) + 1) }, (_, index) => from + index * step);
}

/** The variables of every round, the first loop outermost, with the round's number as round. */
function* rounds(repeat: unknown, variables: Variables, path: string, expandValue: Expander): Generator<Variables> {
  if (repeat === undefined) { yield variables; return; }
  let states: Variables[] = [{}];
  for (const loop of loopsOf(repeat, path)) {
    const values = valuesOf(loop, variables, path, expandValue);
    states = states.flatMap(state => values.map(value => ({ ...state, [loop.var as string]: value })));
  }
  // The round's number is there for ids, as in "floor_{{round}}".
  for (const [round, state] of states.entries()) yield { ...variables, ...state, round };
}

/**
 * The blocks a procedure asked for that the catalog does not have, one line
 * each. The names it suggests for a block are worked out once and kept, so a
 * block named by many steps is only measured once.
 */
function unknownBlockReport(
  issues: Map<string, { id: string; step: string; label: string }>,
  catalog: Catalog,
  suggestions: Map<string, string[]>,
): string {
  const lines = [...issues.values()].map(issue => {
    let near = suggestions.get(issue.id);
    if (!near) {
      near = suggestBlockIds(catalog, issue.id);
      suggestions.set(issue.id, near);
    }
    const hint = near.length
      ? ` Did you mean ${near.map(name => `"${name}"`).join(', ')}?`
      : ' No close match in the loaded resource pack; search for it with search_palette.';
    return `- ${issue.step}: Unknown block "${issue.id}" for ${issue.label}.${hint}`;
  });
  const count = new Set([...issues.values()].map(issue => issue.id)).size;
  return `Unknown blocks in this procedure (${count}):\n${lines.join('\n')}`;
}

/** One step with its loops run, its `when` checked, and its templates filled in. */
function* unfold(
  step: unknown,
  variables: Variables,
  path: string,
  depth: number,
  templates: Map<string, BoundTemplate>,
  expandValue: Expander,
  checkWhen: (condition: unknown, vars: Variables) => boolean,
): Generator<UnfoldedStep> {
  if (!step || typeof step !== 'object' || Array.isArray(step)) fail(path, 'a step must be an object.');
  const one = step as RawStep;
  const markers = ['op', 'use', 'component', 'assembly'].filter(key => one[key] !== undefined);
  if (markers.length > 1) {
    fail(path, `a step may specify only one of op, use, component or assembly; got ${markers.join(', ')}.`);
  }
  if (one.use !== undefined) {
    const template = templates.get(one.use as string);
    if (!template) fail(path, `there is no template "${one.use}". Defined: ${[...templates.keys()].join(', ') || 'none'}.`);
    if (depth > DEPTH) fail(path, 'templates nest too deeply.');
    const bound: Variables = { ...variables };
    const args = (one.args ?? {}) as Record<string, unknown>;
    for (const name of template.params) {
      if (args[name] === undefined) fail(path, `"${one.use}" needs "${name}" in args.`);
      bound[name] = expandValue(args[name], variables);
    }
    for (const name of Object.keys(args)) if (!template.params.includes(name)) fail(path, `"${one.use}" takes no "${name}" in args.`);
    // A repeat on the call repeats the whole template.
    for (const vars of rounds(one.repeat, bound, path, expandValue)) {
      if (!checkWhen(one.when, vars)) continue;
      for (const [index, inner] of template.steps.entries()) {
        yield* unfold(inner, vars, `${path} › ${one.use}[${index}]`, depth + 1, templates, expandValue, checkWhen);
      }
    }
    return;
  }
  if (one.component !== undefined || one.assembly !== undefined) {
    const assetKind: AssetKind = one.component !== undefined ? 'component' : 'assembly';
    const rawRef = one[assetKind];
    if (typeof rawRef !== 'string' || !rawRef.trim()) {
      fail(path, `${assetKind} must be a non-empty asset ID string.`);
    }
    const unknownKeys = Object.keys(one).filter(key => !ASSET_CONTROL.includes(key));
    if (unknownKeys.length) {
      fail(path, `unknown ${assetKind} step field ${unknownKeys.map(k => JSON.stringify(k)).join(', ')}. Accepted: ${ASSET_CONTROL.join(', ')}.`);
    }
    for (const vars of rounds(one.repeat, variables, path, expandValue)) {
      if (!checkWhen(one.when, vars)) continue;
      const ref = String(expandValue(rawRef, vars));
      yield { kind: 'asset', assetKind, ref, step: one, variables: vars, path };
    }
    return;
  }
  if (typeof one.op !== 'string') fail(path, 'a step needs op, component, assembly, or use to fill in a template.');
  for (const vars of rounds(one.repeat, variables, path, expandValue)) {
    if (!checkWhen(one.when, vars)) continue;
    yield { kind: 'primitive', step: one as RawStep & { op: string }, variables: vars, path };
  }
}

const argumentsOf = (step: RawStep): Record<string, unknown> => Object.fromEntries(Object.entries(step).filter(([key]) => !CONTROL.includes(key)));
const describe = (variables: Variables): string => {
  const names = Object.keys(variables);
  return names.length ? ` with ${names.map(name => `${name}=${JSON.stringify(variables[name])}`).join(', ')}` : '';
};

const SUPPORT_SCAN_DEPTH = 32;
const TERRAIN_EXAMPLE_LIMIT = 5;
const STEP_DELTAS = Object.values(STEP);

function terrainReport(
  construction: CellSet, overlay: CellMap<BlockState | null>,
  before: (key: string) => BlockState | null, supportPoints?: number[][],
) {
  const footprint = new Map<string, number[]>();
  const replacedExamples: number[][] = [];
  let replaced = 0;
  for (const key of construction) {
    const state = overlay.get(key);
    if (!state || isAir(state.name)) continue;
    const [x, y, z] = parseTriple(key);
    const previous = before(key);
    if (previous && !isAir(previous.name) && !sameState(previous, state)) {
      replaced++;
      if (replacedExamples.length < TERRAIN_EXAMPLE_LIMIT) replacedExamples.push([x, y, z]);
    }
    if (!supportPoints) {
      const column = `${x},${z}`;
      if (y < (footprint.get(column)?.[1] ?? Infinity)) footprint.set(column, [x, y, z]);
    }
  }

  let contacts = 0;
  let supported = 0;
  let noSupportWithinDepth = 0;
  let maxGap: number | null = null;
  const gapExamples: { pos: number[]; gap: number | null }[] = [];
  for (const pos of supportPoints ?? footprint.values()) {
    const [x, y, z] = pos;
    if (supportPoints) {
      const key = `${x},${y},${z}`;
      const state = overlay.get(key);
      if (!construction.has(key) || !state || isAir(state.name)) throw new Error(`support_points: [${pos}] is not a planned construction block.`);
    }
    contacts++;
    let depth = 1;
    for (; depth <= SUPPORT_SCAN_DEPTH; depth++) {
      const key = `${x},${y - depth},${z}`;
      const state = overlay.has(key) ? overlay.get(key) : before(key);
      if (isGroundSupport(state)) break;
    }
    const gap = depth <= SUPPORT_SCAN_DEPTH ? depth - 1 : null;
    if (gap === 0) supported++;
    if (gap === null) noSupportWithinDepth++;
    else maxGap = Math.max(maxGap ?? 0, gap);
    if (gap !== 0 && gapExamples.length < TERRAIN_EXAMPLE_LIMIT) gapExamples.push({ pos, gap });
  }
  return { replaced, replacedExamples, contacts, supported, unsupported: contacts - supported, maxGap, noSupportWithinDepth, scanDepth: SUPPORT_SCAN_DEPTH, gapExamples };
}

function parseInlineAssets(raw: unknown, kind: AssetKind): Map<string, ArchitecturalAsset> {
  const map = new Map<string, ArchitecturalAsset>();
  if (raw === undefined) return map;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`procedure.${kind === 'component' ? 'components' : 'assemblies'} must be an object mapping IDs to definitions.`);
  }
  for (const [name, definition] of Object.entries(raw as Record<string, unknown>)) {
    if (!ID.test(name)) throw new Error(`Inline ${kind} "${name}" has an invalid id. Use letters, digits, "_" and "-".`);
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new Error(`Inline ${kind} "${name}" must be an object.`);
    }
    const parsed = parseAsset({ ...(definition as Record<string, unknown>), id: name, kind }, { expectedKind: kind, defaultId: name });
    map.set(name, parsed);
  }
  return map;
}

export interface PlanProcedureOptions {
  model: ProcedureModel;
  scene: BuildScene;
  catalog: Catalog;
  limits?: { steps?: number; blocks?: number };
  only?: string[];
  dryRun?: boolean;
  supportPoints?: number[][];
  sitePlan?: SitePlan;
  assets?: AssetResolver;
  libraryAssets?: readonly ArchitecturalAsset[];
  preserveParent?: { partId: string; parentId: string };
  /** The variables the steps see, as the run that placed them left them. */
  variables?: Variables;
  /** The parts that hold the one being re-planned, as the run that placed it counted them. */
  ownerChain?: string[];
  /** The world seed and the material seed of the run, kept apart from one another. */
  seeds?: { worldSeed: string; seed: number };
  /** The frame of the parts that hold the one being re-planned. */
  parentContext?: ParentContext;
  /** The asset the procedure defined itself, when a part is built again from it. */
  inline?: ArchitecturalAsset;
}

/**
 * Plans a procedure against the scene as it is. Nothing is written and the
 * ledger is not touched until the plan is committed, once the scene holds it.
 */
export function planProcedure(procedure: unknown, {
  model,
  scene,
  catalog,
  limits = {},
  only,
  dryRun = false,
  supportPoints,
  sitePlan,
  assets,
  libraryAssets,
  preserveParent,
  variables: initialVariables,
  ownerChain,
  seeds: seedOverride,
  parentContext,
  inline,
}: PlanProcedureOptions) {
  const document = (Array.isArray(procedure) ? { steps: procedure } : procedure) as RawDocument | null;
  if (!document || typeof document !== 'object' || !Array.isArray(document.steps) || !document.steps.length) {
    throw new Error('A procedure needs steps, an array with at least one step.');
  }
  const stepLimit = limits.steps ?? limitSettings.buildSteps.default;
  const blockLimit = limits.blocks ?? limitSettings.buildBlocks.default;
  // The world seed is the 64-bit seed the ground and the noise count from; the
  // material seed is the number the mixes are drawn with. The two are kept
  // apart, so a part that is built again finds the ground it had.
  const worldSeed = seedOverride?.worldSeed
    ?? (document.seed === undefined ? scene.seed : parseWorldSeed(document.seed));
  const seed = seedOverride?.seed
    ?? (document.seed === undefined
      ? hashSeed(worldSeed)
      : (typeof document.seed === 'number' && Number.isSafeInteger(document.seed) ? Math.abs(Math.floor(document.seed)) : hashSeed(worldSeed)));

  const templates = new Map<string, BoundTemplate>(Object.entries((document.templates ?? {}) as Record<string, RawTemplate>).map(([name, template]): [string, BoundTemplate] => {
    if (!ID.test(name) || !template || !Array.isArray(template.steps) || !template.steps.length || (template.params ?? []).some(param => !ID.test(String(param)))) {
      throw new Error(`Template "${name}" needs an optional params array of names, and steps, a non-empty array.`);
    }
    return [name, { params: (template.params ?? []) as string[], steps: template.steps as RawStep[] }];
  }));

  const inlineComponents = parseInlineAssets(document.components, 'component');
  const inlineAssemblies = parseInlineAssets(document.assemblies, 'assembly');
  // An asset the procedure defined itself, kept with the part that was built
  // from it, so the part can be built again from the very same definition.
  if (inline) {
    const map = inline.kind === 'component' ? inlineComponents : inlineAssemblies;
    map.set(inline.id, inline);
  }
  const baseRegistry = assets ?? createAssetRegistry({
    projectAssets: projectAssetsOf(scene),
    libraryAssets,
    builtins: BUILTIN_ASSETS,
  });
  const resolveAsset = (ref: string, kind: AssetKind): { asset: ArchitecturalAsset; source: string } | undefined => {
    if (inlineComponents.has(ref) && kind === 'component') return { asset: inlineComponents.get(ref)!, source: 'inline' };
    if (inlineAssemblies.has(ref) && kind === 'assembly') return { asset: inlineAssemblies.get(ref)!, source: 'inline' };
    return baseRegistry.get(ref, kind);
  };

  // A dry run writes down the blocks the catalog does not have and carries on,
  // so one run names every one of them instead of stopping at the first.
  const unknownBlocks = new Map<string, { id: string; step: string; label: string }>();
  const suggestions = new Map<string, string[]>();
  let currentStep = '';
  const noteUnknown = (id: string, label: string) => {
    unknownBlocks.set(`${id}|${currentStep}|${label}`, { id, step: currentStep, label });
  };
  const materials = createMaterials(catalog, dryRun ? { record: noteUnknown } : undefined);
  // Levels and axes named in this run count at once; the model takes them over at commit.
  const working: DatumModel = { levels: new Map(model.levels), axes: new Map(model.axes) };
  const planned = new Map<string, { anchors: Anchors; box: Box | null }>();
  let overlay = new CellMap<BlockState | null>();
  const blockEntities = new Map<string, BlockEntity>();
  const space = sitePlan && spaceCheck(sitePlan, scene);
  let gradingBase = new CellMap<BlockState | null>();
  const gradeWrites = new CellSet();
  const terrainWrites = dryRun ? new CellMap<BlockState | null>() : undefined;
  const construction = dryRun ? new CellSet() : undefined;
  const sceneBounds = scene.bounds;
  const blocks = scene.blocks;
  const preRestores = only?.length ? model.restoresFor(only.filter(id => model.parts.has(id))) : new CellMap<BlockState | null>();
  // The columns a step leaves alone, kept for as long as the run lasts: the
  // blocks in them are not settled by the connections of their neighbours.
  // The columns are asked about one at a time, in the space of the step that
  // leaves them alone, so a wide footprint costs nothing until it is asked.
  const preserveChecks: { preserves: (x: number, z: number) => boolean; frame: ExecutionFrame; owner?: string }[] = [];
  /** Whether a column of the world is one a step leaves alone. */
  const leavesAloneColumn = (wx: number, wz: number, owner?: string): boolean => {
    for (const check of preserveChecks) {
      if (owner !== undefined && check.owner !== owner) continue;
      const [lx, , lz] = check.frame.fromWorldPoint([wx, 0, wz]);
      if (!Number.isInteger(lx) || !Number.isInteger(lz)) continue;
      if (check.preserves(lx, lz)) return true;
    }
    return false;
  };

  const worldView: View = {
    bounds: sceneBounds,
    get: (x, y, z) => {
      if (overlay.size || gradingBase.size || preRestores.size) {
        const key = `${x},${y},${z}`;
        if (overlay.has(key)) return overlay.get(key)!;
        if (gradingBase.has(key)) return gradingBase.get(key)!;
        // A column a step leaves alone keeps what stands there, so the view
        // shows the blocks that are kept and not what stood before them.
        if (preRestores.has(key) && !leavesAloneColumn(x, z)) return preRestores.get(key)!;
      }
      return blocks.stateAt(x, y, z) ?? null;
    },
    top(x, z, low, high) {
      for (let y = high; y >= low; y--) if (this.get(x, y, z)) return y;
      return null;
    },
    inBox(low, high) {
      const rows: [number, number, number, BlockState][] = [];
      const inside = (x: number, y: number, z: number) => x >= low[0] && x <= high[0] && y >= low[1] && y <= high[1] && z >= low[2] && z <= high[2];
      if (sceneBounds && sceneBounds.min.every((value, axis) => value <= high[axis]) && sceneBounds.max.every((value, axis) => value >= low[axis])) {
        const box = { min: low.map((value, axis) => Math.max(value, sceneBounds.min[axis])), max: high.map((value, axis) => Math.min(value, sceneBounds.max[axis])) };
        for (const section of blocks.keysInBox(box)) {
          for (const { pos: [x, y, z], state } of blocks.sectionValues(section)) {
            if (!inside(x, y, z)) continue;
            if (overlay.size || gradingBase.size || preRestores.size) {
              const key = `${x},${y},${z}`;
              if (overlay.has(key) || gradingBase.has(key)) continue;
              // A column a step leaves alone keeps what stands there.
              if (preRestores.has(key) && !leavesAloneColumn(x, z)) continue;
            }
            rows.push([x, y, z, state]);
          }
        }
      }
      for (const layer of [preRestores, gradingBase, overlay]) for (const [key, state] of layer) {
        if (!state) continue;
        if (layer === preRestores && (gradingBase.has(key) || overlay.has(key))) continue;
        if (layer === gradingBase && overlay.has(key)) continue;
        const [x, y, z] = parseTriple(key);
        if (layer === preRestores && leavesAloneColumn(x, z)) continue;
        if (inside(x, y, z)) rows.push([x, y, z, state]);
      }
      return rows;
    },
  };

  let puts = 0;
  let stepCount = 0;
  let hasRelationalInOverlay = false;
  const relationalCache = new WeakMap<BlockState, boolean>();
  const isRelational = (state: BlockState | null | undefined): boolean => {
    if (!state) return false;
    let cached = relationalCache.get(state);
    if (cached === undefined) {
      cached = materials.relational(state);
      relationalCache.set(state, cached);
    }
    return cached;
  };

  const steps: StepReport[] = [];
  const parts: PlannedPart[] = [];
  // The parts of this run, by id, so a child is looked up once and not once per
  // part that holds it.
  const partsById = new Map<string, PlannedPart>();
  const ids = new Set<string>();
  const priorStates = new CellMap<BlockState>();
  // The part that wrote a cell last, for as long as it stands: its settled state is the one to remember.
  let writers: CellMap<string | undefined> | undefined;
  let firstWriter: string | undefined;
  let hasWrites = false;
  function markWriter(x: number, y: number, z: number, owner: string | undefined) {
    if (!hasWrites) { firstWriter = owner; hasWrites = true; }
    else if (!writers && firstWriter !== owner) writers = overlay.withValue(firstWriter);
    writers?.setAt(x, y, z, owner);
  }
  // The leaves of doors, which must still stand once every step has run.
  const guards: { tag: string; guard: [number, number, number, BlockState] }[] = [];

  function makeCtx(frame: ExecutionFrame): Ctx {
    const anchorsOfPart = (id: string): Anchors => {
      const local = frame.localAnchors.get(id);
      if (local) return local.anchors;
      const part = planned.get(id) ?? model.parts.get(id);
      if (!part) {
        const known = [...new Set([...frame.localAnchors.keys(), ...planned.keys(), ...model.parts.keys()])];
        throw new Error(`there is no part "${id}" to count from. Named so far: ${known.join(', ') || 'none'}.`);
      }
      return part.anchors;
    };
    return {
      materials,
      catalog,
      seed,
      worldSeed,
      blockLimit,
      sitePlan,
      view: frame.view,
      evaluate: (text, variables = {}) => evaluate(text.trim().replace(/^=\s*/, ''), {
        reference: (id, name) => anchorValue(anchorsOfPart(id), name),
        datum: (kind, name) => (kind === 'level' ? working.levels.get(name)?.y : kind === 'grid' ? working.axes.get(name)?.at : undefined),
        variable: name => variables[name],
      }),
      partBox: id => {
        const part = frame.localAnchors.get(id) ?? planned.get(id) ?? model.parts.get(id);
        return part?.box ?? null;
      },
      toWorldPoint: point => frame.toWorldPoint(point),
    };
  }

  function composeView(transforms: AssetTransform[]): View {
    let view = worldView;
    // Outer transforms wrap worldView first, inner transforms wrap outer view.
    for (const transform of transforms) {
      if (!isIdentityTransform(transform)) view = transformView(view, transform);
    }
    return view;
  }

  function createFrame(
    tier: 'root' | AssetKind,
    transforms: AssetTransform[],
    mappers: ((state: BlockState | null) => BlockState | null)[],
    parentWorldId?: string,
    ownerStack: string[] = [],
  ): ExecutionFrame {
    const toWorldPoint = (point: readonly number[]): [number, number, number] => {
      let cur: [number, number, number] = [point[0], point[1], point[2]];
      for (let i = transforms.length - 1; i >= 0; i--) {
        if (!isIdentityTransform(transforms[i])) cur = transformPoint(cur, transforms[i]);
      }
      return cur;
    };
    const fromWorldPoint = (point: readonly number[]): [number, number, number] => {
      let cur: [number, number, number] = [point[0], point[1], point[2]];
      for (let i = 0; i < transforms.length; i++) {
        if (!isIdentityTransform(transforms[i])) cur = inverseTransformPoint(cur, transforms[i]);
      }
      return cur;
    };
    const toWorldState = (state: BlockState | null): BlockState | null => {
      let cur = state;
      for (let i = mappers.length - 1; i >= 0; i--) cur = mappers[i](cur);
      for (let i = transforms.length - 1; i >= 0; i--) {
        if (!isIdentityTransform(transforms[i])) cur = transformBlockState(cur, transforms[i]);
      }
      return cur;
    };
    const toWorldAnchor = (value: AnchorValue): AnchorValue => {
      let cur = value;
      for (let i = transforms.length - 1; i >= 0; i--) {
        if (!isIdentityTransform(transforms[i])) cur = transformAnchorValue(cur, transforms[i]);
      }
      return cur;
    };
    return {
      tier,
      parentWorldId,
      ownerStack,
      transforms,
      mappers,
      localAnchors: new Map(),
      view: composeView(transforms),
      toWorldPoint,
      fromWorldPoint,
      toWorldState,
      toWorldAnchor,
      putWorld: () => {},
    };
  }

  // The frame the run is planned in. A part that is written in the space of
  // another part is planned in the frame of the parts that hold it, so it
  // counts from their anchors and takes their material overrides.
  const rootFrame = createFrame(
    'root',
    [],
    (parentContext?.materialMaps ?? []).map(map => createMaterialMapper(map, materials, catalog)),
    undefined,
    ownerChain ?? [],
  );
  for (const [id, entry] of parentContext?.anchors ?? []) rootFrame.localAnchors.set(id, entry);

  function runSteps(
    stepList: unknown[],
    initialVars: Variables,
    frame: ExecutionFrame,
    basePath: string,
    depth: number,
    activeOnly: string[] | undefined,
    recordStepReports: boolean,
    containerCollector?: {
      cells: CellMap<BlockState | null>;
      worldBounds: PointBounds;
      localBounds: PointBounds;
      children: string[];
    },
  ) {
    const ctx = makeCtx(frame);
    const expandValue: Expander = (value, variables) => expand(ctx, value, variables);
    const checkWhen = (condition: unknown, variables: Variables): boolean => {
      if (condition === undefined) return true;
      return evaluateCondition(condition, text => ctx.evaluate(text, variables));
    };

    for (const [index, rawStep] of stepList.entries()) {
      const stepPath = `${basePath}[${index}]`;
      try {
        for (const unfolded of unfold(rawStep, initialVars, stepPath, depth, templates, expandValue, checkWhen)) {
          if (stepCount >= stepLimit) {
            throw new Error(`The procedure unfolds into more than ${stepLimit} steps. Split it into several calls.`);
          }
          const { variables, path } = unfolded;
          const tag = `${path}${describe(variables)}`;
          const outerStep = currentStep;
          currentStep = path;
          try {
            const rawId = unfolded.step.id === undefined ? undefined : String(expandValue(unfolded.step.id, variables));
            if (rawId !== undefined && !ID.test(rawId)) {
              throw new Error(`the id "${rawId}" cannot appear in a reference. Use letters, digits, "_" and "-".`);
            }
            const worldId = rawId === undefined
              ? undefined
              : (frame.parentWorldId ? `${frame.parentWorldId}__${rawId}` : rawId);
            if (worldId !== undefined && ids.has(worldId)) {
              throw new Error(`the id "${worldId}" is used twice. A repeated step needs an id with {{ … }}, such as "floor_{{i}}".`);
            }

            const matchesOnly = !activeOnly || (worldId !== undefined && activeOnly.includes(worldId));
            const hasDescendantOnly = Boolean(activeOnly && worldId && activeOnly.some(target => target.startsWith(`${worldId}__`)));

            if (unfolded.kind === 'primitive') {
              if (!matchesOnly) continue;
              const one = unfolded.step;
              const declared = stepOf(one.op);
              stepCount++;
              if (declared.datum) {
                applyStep(one.op, argumentsOf(one), working, ctx, variables);
                if (recordStepReports) steps.push({ op: one.op, datum: true });
                continue;
              }
              const effectiveId = worldId;
              if (effectiveId !== undefined) ids.add(effectiveId);
              const claimOwner = effectiveId ?? frame.parentWorldId;
              const mine = effectiveId !== undefined
                ? new CellMap<BlockState | null>()
                : containerCollector?.cells;
              const touched = recordStepReports && !effectiveId ? new CellSet() : undefined;
              const grade = one.op === 'grade_site';
              if (grade && effectiveId !== undefined) gradingBase = model.restoresFor([effectiveId]);
              const plan = planStep(one.op, argumentsOf(one), ctx, variables);
              // A step may leave columns of its footprint alone. They are kept
              // for as long as the run lasts, and asked about in its own space.
              if (plan.preserves) {
                preserveChecks.push({
                  preserves: plan.preserves,
                  frame,
                  owner: effectiveId ?? frame.parentWorldId,
                });
              }
              const activeOwners = effectiveId ? [...frame.ownerStack, effectiveId] : frame.ownerStack;

              for (const [key, state] of gradingBase) if (!overlay.has(key)) {
                const [x, y, z] = parseTriple(key);
                space?.check(x, y, z, key, state, `${tag} grading restore`, activeOwners);
                overlay.set(key, state);
                if (!hasRelationalInOverlay && isRelational(state)) hasRelationalInOverlay = true;
                markWriter(x, y, z, claimOwner);
                gradeWrites.add(key);
                terrainWrites?.set(key, state);
              }
              gradingBase.clear();

              const terrain = grade || one.op === 'terrain' || one.op === 'import_heightmap';
              const localMins = [Infinity, Infinity, Infinity];
              const localMaxs = [-Infinity, -Infinity, -Infinity];
              const worldMins = [Infinity, Infinity, Infinity];
              const worldMaxs = [-Infinity, -Infinity, -Infinity];

              // A first named primitive supplies the overlay itself. Detach it
              // before later steps can overwrite cells belonging to this part.
              const shareOverlay = effectiveId !== undefined && !overlay.size;
              if (shareOverlay) overlay = mine!;
              plan.emit({
                put(lx, ly, lz, localState) {
                  if (++puts > blockLimit) throw new Error(`the procedure writes more than ${blockLimit.toLocaleString('en-US')} blocks. Split it into several calls.`);
                  const [wx, wy, wz] = frame.toWorldPoint([lx, ly, lz]);
                  const state = frame.toWorldState(localState);
                  const key = `${wx},${wy},${wz}`;
                  if (space) space.check(wx, wy, wz, key, state, tag, activeOwners);
                  if (mine && !shareOverlay) mine.setAt(wx, wy, wz, state);
                  touched?.add(key);
                  overlay.setAt(wx, wy, wz, state);
                  blockEntities.delete(key);
                  if (!hasRelationalInOverlay && isRelational(state)) hasRelationalInOverlay = true;
                  if (grade) gradeWrites.add(key);
                  else if (gradeWrites.size) gradeWrites.delete(key);
                  if (terrain) {
                    terrainWrites?.set(key, state);
                    construction?.delete(key);
                  } else construction?.add(key);
                  markWriter(wx, wy, wz, claimOwner);
                  if (lx < localMins[0]) localMins[0] = lx;
                  if (ly < localMins[1]) localMins[1] = ly;
                  if (lz < localMins[2]) localMins[2] = lz;
                  if (lx > localMaxs[0]) localMaxs[0] = lx;
                  if (ly > localMaxs[1]) localMaxs[1] = ly;
                  if (lz > localMaxs[2]) localMaxs[2] = lz;
                  if (wx < worldMins[0]) worldMins[0] = wx;
                  if (wy < worldMins[1]) worldMins[1] = wy;
                  if (wz < worldMins[2]) worldMins[2] = wz;
                  if (wx > worldMaxs[0]) worldMaxs[0] = wx;
                  if (wy > worldMaxs[1]) worldMaxs[1] = wy;
                  if (wz > worldMaxs[2]) worldMaxs[2] = wz;
                },
              });

              if (shareOverlay) overlay = mine!.copy();

              for (const [gx, gy, gz, gState] of plan.guards ?? []) {
                const [wx, wy, wz] = frame.toWorldPoint([gx, gy, gz]);
                const worldGuardState = frame.toWorldState(gState);
                if (worldGuardState) guards.push({ tag, guard: [wx, wy, wz, worldGuardState] });
              }

              const localRefs: Refs = plan.refs ?? {};
              const worldRefs: Refs = {};
              for (const [refName, refVal] of Object.entries(localRefs)) {
                worldRefs[refName] = frame.toWorldAnchor(refVal);
              }

              const localBox: Box | null = plan.box ?? (Number.isFinite(localMins[0])
                ? { min: localMins, max: localMaxs, size: localMins.map((v, i) => localMaxs[i] - v + 1) }
                : null);
              let worldBox: Box | null = null;
              if (frame.transforms.length === 0) {
                worldBox = localBox;
              } else if (Number.isFinite(worldMins[0])) {
                worldBox = { min: worldMins, max: worldMaxs, size: worldMins.map((v, i) => worldMaxs[i] - v + 1) };
              } else if (plan.box) {
                const c1 = frame.toWorldPoint(plan.box.min);
                const c2 = frame.toWorldPoint(plan.box.max);
                const bMin = [0, 1, 2].map(i => Math.min(c1[i], c2[i]));
                const bMax = [0, 1, 2].map(i => Math.max(c1[i], c2[i]));
                worldBox = { min: bMin, max: bMax, size: bMin.map((v, i) => bMax[i] - v + 1) };
              }

              if (containerCollector && Number.isFinite(worldMins[0])) {
                containerCollector.worldBounds.include(worldMins);
                containerCollector.worldBounds.include(worldMaxs);
                containerCollector.localBounds.include(localMins);
                containerCollector.localBounds.include(localMaxs);
              }

              const localAnchorsObj = localBox ? { ...anchorsOf(localBox), ...localRefs } : { ...localRefs };
              const worldAnchorsObj = worldBox ? { ...anchorsOf(worldBox), ...worldRefs } : { ...worldRefs };
              if (rawId !== undefined) {
                frame.localAnchors.set(rawId, { anchors: localAnchorsObj, box: localBox });
              }
              if (effectiveId !== undefined && (!frame.parentWorldId || containerCollector)) {
                planned.set(effectiveId, { anchors: worldAnchorsObj, box: worldBox });
                // A part re-planned on its own keeps the parent it was built under.
                const parent = frame.parentWorldId ?? (preserveParent?.partId === effectiveId ? preserveParent.parentId : undefined);
                if (parent && containerCollector) containerCollector.children.push(effectiveId);
                parts.push({
                  id: effectiveId,
                  op: one.op,
                  ...(parent ? { tier: 'primitive' as AssetTier, parent } : {}),
                  cells: mine!,
                  box: worldBox,
                  anchors: worldAnchorsObj,
                  refs: worldRefs,
                  input: argumentsOf(one),
                  variables,
                });
                partsById.set(effectiveId, parts[parts.length - 1]);
              }
              if (recordStepReports) {
                steps.push({
                  ...(effectiveId === undefined ? {} : { id: effectiveId }),
                  op: one.op,
                  blocks: touched?.size ?? mine!.size,
                  ...(plan.metrics && { metrics: plan.metrics }),
                });
              }
            } else {
              // Component (Tier 2) or Assembly (Tier 3) instantiation!
              if (!matchesOnly && !hasDescendantOnly) continue;
              const { assetKind, ref, step: one } = unfolded;
              if (frame.tier === 'component' && assetKind === 'assembly') {
                throw new Error(`a component cannot instantiate assembly "${ref}" (hierarchy is Primitive → Component → Assembly).`);
              }
              if (depth >= DEPTH) {
                throw new Error(`${assetKind} "${ref}" nests deeper than the maximum depth of ${DEPTH}.`);
              }
              const resolved = resolveAsset(ref, assetKind);
              if (!resolved) {
                const wrongKind = resolveAsset(ref, assetKind === 'component' ? 'assembly' : 'component');
                if (wrongKind) {
                  throw new Error(`"${ref}" is an ${wrongKind.asset.kind}, not a ${assetKind}. Use { "${wrongKind.asset.kind}": "${ref}" }.`);
                }
                throw new Error(`unknown ${assetKind} "${ref}". Use list_assets to inspect available components and assemblies.`);
              }
              const asset = resolved.asset;
              stepCount++;

              const expandedAt = one.at === undefined ? undefined : expandValue(one.at, variables);
              const expandedFacing = one.facing === undefined ? undefined : expandValue(one.facing, variables);
              const expandedRotation = one.rotation === undefined ? undefined : expandValue(one.rotation, variables);
              const expandedMirror = one.mirror === undefined ? undefined : expandValue(one.mirror, variables);
              const localTransform = resolveTransform(
                { at: expandedAt, facing: expandedFacing, rotation: expandedRotation, mirror: expandedMirror },
                asset.defaultFacing,
                `${assetKind} "${asset.id}"`,
              );

              const rawMaterialMap = one.material_map === undefined ? undefined : expandValue(one.material_map, variables);
              if (rawMaterialMap !== undefined && (!rawMaterialMap || typeof rawMaterialMap !== 'object' || Array.isArray(rawMaterialMap))) {
                throw new Error(`${assetKind} "${asset.id}": material_map must be an object mapping block IDs.`);
              }
              const materialMap = rawMaterialMap as Record<string, string> | undefined;
              const mapper = createMaterialMapper(materialMap, materials, catalog);

              const rawParams = one.params ?? one.args;
              const boundParams = bindAssetParams(asset, rawParams, ctx, variables, `${assetKind} "${asset.id}"`);

              const effectiveId = matchesOnly ? worldId : undefined;
              if (effectiveId !== undefined) ids.add(effectiveId);

              // If we are running anonymously (no container id), don't register child parts in the model ledger.
              const registerChildren = effectiveId !== undefined || hasDescendantOnly;
              const childParentId = registerChildren ? worldId : undefined;
              const nextOwners = worldId ? [...frame.ownerStack, worldId] : frame.ownerStack;
              const childFrame = createFrame(
                assetKind,
                [...frame.transforms, localTransform],
                [...frame.mappers, mapper],
                childParentId,
                nextOwners,
              );

              const ownCells = new CellMap<BlockState | null>();
              const collector = {
                cells: ownCells,
                worldBounds: new PointBounds(),
                localBounds: new PointBounds(),
                children: [] as string[],
              };

              const childOnly = matchesOnly ? undefined : activeOnly;
              let voxelBlocksWritten = 0;

              // A block of a voxel asset the catalog does not have is written as
              // it was named: an asset made with a resource pack that is not
              // loaded any more still opens, and can be used again.
              const voxelState = (raw: BlockState): BlockState => {
                const missing = catalog.blocks && !catalog.blocks.has(raw.name);
                return missing ? raw : catalog.state(raw);
              };

              // 1. Emit voxel payload if this is a voxel (or hybrid) assembly.
              if (asset.voxel && matchesOnly) {
                const { palette, voxels, blockEntities: voxelEntities } = asset.voxel;
                const entityByVoxel = new Map<number, BlockEntity>();
                if (voxelEntities) {
                  for (const entry of voxelEntities) entityByVoxel.set(entry.index, entry.blockEntity);
                }
                const claimOwner = effectiveId ?? frame.parentWorldId;
                const voxelCount = voxels.length / 4;
                for (let i = 0; i < voxelCount; i++) {
                  if (++puts > blockLimit) {
                    throw new Error(`the procedure writes more than ${blockLimit.toLocaleString('en-US')} blocks. Split it into several calls.`);
                  }
                  const base = i * 4;
                  const lx = voxels[base];
                  const ly = voxels[base + 1];
                  const lz = voxels[base + 2];
                  const rawState = palette[voxels[base + 3]];
                  const [wx, wy, wz] = childFrame.toWorldPoint([lx, ly, lz]);
                  const state = childFrame.toWorldState(voxelState(rawState));
                  if (dryRun && state && catalog.blocks && !catalog.blocks.has(state.name)) {
                    noteUnknown(state.name, `voxel asset "${asset.id}"`);
                  }
                  const key = `${wx},${wy},${wz}`;
                  if (space) space.check(wx, wy, wz, key, state, tag, nextOwners);
                  ownCells.setAt(wx, wy, wz, state);
                  overlay.setAt(wx, wy, wz, state);
                  const entity = entityByVoxel.get(i);
                  if (entity) blockEntities.set(key, structuredClone(entity));
                  else blockEntities.delete(key);
                  if (!hasRelationalInOverlay && isRelational(state)) hasRelationalInOverlay = true;
                  if (gradeWrites.size) gradeWrites.delete(key);
                  construction?.add(key);
                  markWriter(wx, wy, wz, claimOwner);
                  collector.worldBounds.include([wx, wy, wz]);
                  collector.localBounds.include([lx, ly, lz]);
                  voxelBlocksWritten++;
                }
              }

              // 2. Run parametric steps if present.
              if (asset.steps?.length) {
                runSteps(
                  asset.steps,
                  boundParams,
                  childFrame,
                  `${path} › ${asset.id}`,
                  depth + 1,
                  childOnly,
                  false,
                  collector,
                );
              }

              // Compute tight world & local boxes for this instance.
              let worldBox = collector.worldBounds.box();
              for (const childId of collector.children) {
                worldBox = unionBox(worldBox, planned.get(childId)?.box);
              }

              const localBox = collector.localBounds.box();

              // Evaluate custom asset anchors in childFrame's local space, then transform into parent & world space.
              const childCtx = makeCtx(childFrame);
              const assetLocalRefs: Refs = {};
              const worldRefs: Refs = {};
              if (asset.anchors) {
                for (const [anchorName, expr] of Object.entries(asset.anchors)) {
                  const value = expand(childCtx, expr, boundParams);
                  if (typeof value === 'number' || (Array.isArray(value) && value.every(n => typeof n === 'number'))) {
                    const localAnchor = value as AnchorValue;
                    assetLocalRefs[anchorName] = localAnchor;
                    worldRefs[anchorName] = childFrame.toWorldAnchor(localAnchor);
                  }
                }
              }

              // Transform child local box & anchors into parent's local coordinate system for sibling references!
              const parentLocalRefs: Refs = {};
              for (const [name, localVal] of Object.entries(assetLocalRefs)) {
                parentLocalRefs[name] = isIdentityTransform(localTransform)
                  ? localVal
                  : transformAnchorValue(localVal, localTransform);
              }
              let parentLocalBox: Box | null = null;
              if (localBox) {
                const c1 = transformPoint(localBox.min, localTransform);
                const c2 = transformPoint(localBox.max, localTransform);
                const pMin = [0, 1, 2].map(i => Math.min(c1[i], c2[i]));
                const pMax = [0, 1, 2].map(i => Math.max(c1[i], c2[i]));
                parentLocalBox = { min: pMin, max: pMax, size: pMin.map((v, i) => pMax[i] - v + 1) };
                if (containerCollector) {
                  containerCollector.localBounds.include(pMin);
                  containerCollector.localBounds.include(pMax);
                  if (worldBox) {
                    containerCollector.worldBounds.include(worldBox.min);
                    containerCollector.worldBounds.include(worldBox.max);
                  }
                }
              }
              if (rawId !== undefined) {
                const parentLocalAnchors = parentLocalBox ? { ...anchorsOf(parentLocalBox), ...parentLocalRefs } : { ...parentLocalRefs };
                frame.localAnchors.set(rawId, { anchors: parentLocalAnchors, box: parentLocalBox });
              }

              if (effectiveId !== undefined) {
                const worldAnchors = worldBox ? { ...anchorsOf(worldBox), ...worldRefs } : { ...worldRefs };
                const worldTransform = composeTransforms(childFrame.transforms, asset.defaultFacing);
                planned.set(effectiveId, { anchors: worldAnchors, box: worldBox });
                const parent = frame.parentWorldId ?? (preserveParent?.partId === effectiveId ? preserveParent.parentId : undefined);
                if (frame.parentWorldId && containerCollector) containerCollector.children.push(effectiveId);
                parts.push({
                  id: effectiveId,
                  op: assetKind,
                  tier: assetKind,
                  assetId: resolved.source === 'inline' ? asset.id : `${resolved.source}:${asset.id}`,
                  // An asset the procedure defined itself is kept with the part, so
                  // the part can be built again from the very same definition.
                  ...(resolved.source === 'inline' ? { definition: asset } : {}),
                  ...(parent ? { parent } : {}),
                  ...(collector.children.length ? { children: collector.children } : {}),
                  transform: worldTransform,
                  ...(Object.keys(boundParams).length ? { params: boundParams } : {}),
                  ...(materialMap && Object.keys(materialMap).length ? { materialMap } : {}),
                  cells: ownCells,
                  box: worldBox,
                  anchors: worldAnchors,
                  refs: worldRefs,
                  input: {
                    [assetKind]: ref,
                    at: worldTransform.at,
                    ...(worldTransform.facing ? { facing: worldTransform.facing } : { rotation: worldTransform.rotation }),
                    ...(worldTransform.mirror && worldTransform.mirror !== 'none' ? { mirror: worldTransform.mirror } : {}),
                    ...(Object.keys(boundParams).length ? { params: boundParams } : {}),
                    ...(materialMap && Object.keys(materialMap).length ? { material_map: materialMap } : {}),
                  },
                  variables,
                });
                partsById.set(effectiveId, parts[parts.length - 1]);
              }

              // Count unique blocks placed by this component/assembly for step reporting.
              if (recordStepReports) {
                const unique = new CellSet(ownCells.keys());
                const visitSubtree = (childIds: string[]) => {
                  for (const cid of childIds) {
                    const p = partsById.get(cid);
                    if (!p) continue;
                    for (const key of p.cells.keys()) unique.add(key);
                    if (p.children?.length) visitSubtree(p.children);
                  }
                };
                visitSubtree(collector.children);
                const totalBlocks = unique.size || voxelBlocksWritten;
                steps.push({
                  ...(effectiveId === undefined ? {} : { id: effectiveId }),
                  op: assetKind,
                  tier: assetKind,
                  assetId: asset.id,
                  blocks: totalBlocks,
                });
              }
            }
          } catch (error) {
            // The blocks the catalog lacks are named once, with the error, at the
            // outer level of the run.
            throw new Error(`${tag}: ${(error as Error).message}`, { cause: error });
          } finally {
            currentStep = outerStep;
          }
        }
      } catch (error) {
        // Whatever the catalog lacked before this step is worth saying with it.
        if (depth === 0 && unknownBlocks.size) {
          throw new Error(`${(error as Error).message}\n${unknownBlockReport(unknownBlocks, catalog, suggestions)}`, { cause: error });
        }
        throw error;
      }
    }
  }

  runSteps(document.steps, initialVariables ?? {}, rootFrame, 'steps', 0, only, true);
  const last = writers ?? (firstWriter !== undefined ? overlay.withValue(firstWriter) : undefined);

  // The blocks the catalog does not have are named all at once, so a long
  // procedure is put right in one round instead of one block per round.
  if (unknownBlocks.size) throw new Error(unknownBlockReport(unknownBlocks, catalog, suggestions));

  // A door a later step has built over would leave its other half hanging in the air.
  for (const { tag, guard: [x, y, z, state] } of guards) {
    const standing = worldView.get(x, y, z);
    if (!sameState(standing, state)) {
      throw new Error(`${tag}: a later step builds over the door at [${x}, ${y}, ${z}]. Lay the floor first and start the wall one row above it, or lift the door with sill.`);
    }
  }

  // Stair corners and the connections of walls, fences and panes settle as a block update would settle them.
  const sceneHasRelational = blocks.size > 0 && blocks.paletteStates().some(isRelational);
  const ownerChainFor = (owner: string | undefined): string[] => {
    const chain: string[] = [];
    if (!owner) return chain;
    chain.push(owner);
    let parent = partsById.get(owner)?.parent ?? model.parts.get(owner)?.parent;
    while (parent) {
      chain.push(parent);
      parent = partsById.get(parent)?.parent ?? model.parts.get(parent)?.parent;
    }
    return chain;
  };
  const replacedRoots = parts.filter(part => !part.parent || !partsById.has(part.parent)).map(part => part.id);
  const restores = model.restoresFor(replacedRoots);

  // The parts this run replaces, and the order the claims will have once they
  // have given way: a part that is built again stands where it stood.
  const leaving = new Set<string>();
  for (const id of replacedRoots) {
    if (model.parts.has(id)) for (const desc of model.descendantIds(id)) leaving.add(desc);
  }
  const shadowedCells = new CellSet();
  if (leaving.size) {
    const positions = new Map<string, number>();
    for (const id of model.parts.keys()) positions.set(id, positions.size);
    for (const part of parts) if (!positions.has(part.id)) positions.set(part.id, positions.size);
    const runTop = new CellMap<number>();
    for (const part of parts) for (const key of part.cells.keys()) {
      if (!model.claims.has(key)) continue;
      runTop.set(key, Math.max(runTop.get(key) ?? -1, positions.get(part.id)!));
    }
    for (const key of overlay.keys()) {
      const writer = last?.get(key);
      if (!writer || !leaving.has(writer)) continue;
      const top = model.claims.get(key)?.findLast(id => !leaving.has(id));
      if (!top || positions.get(top)! <= (runTop.get(key) ?? -1)) continue;
      // The existing upper part keeps its visible block and block entity.
      restores.delete(key);
      overlay.delete(key);
      blockEntities.delete(key);
      shadowedCells.add(key);
    }
  }
  // The blocks in a column a part left alone are not put back: they stay as
  // they are when the part is built again. Only the blocks of that part are
  // left alone; another part that stands over them still gives way.
  for (const key of restores.keys()) {
    const stack = model.claims.get(key) ?? [];
    let owner: string | undefined;
    for (let index = stack.length - 1; index >= 0; index--) {
      if (leaving.has(stack[index])) { owner = stack[index]; break; }
    }
    if (!owner) continue;
    const [x, , z] = parseTriple(key);
    if (leavesAloneColumn(x, z, owner)) restores.delete(key);
  }
  const postRestoreView: View = restores.size ? {
    bounds: sceneBounds,
    get: (x, y, z) => {
      const key = `${x},${y},${z}`;
      if (overlay.has(key)) return overlay.get(key)!;
      if (restores.has(key)) return restores.get(key)!;
      return worldView.get(x, y, z);
    },
    top(x, z, low, high) {
      for (let y = high; y >= low; y--) if (this.get(x, y, z)) return y;
      return null;
    },
    inBox(low, high) {
      return worldView.inBox(low, high);
    },
  } : worldView;

  if (hasRelationalInOverlay || sceneHasRelational) {
    // The blocks the run wrote itself: their connections are settled as well.
    const explicitWrites = preserveChecks.length ? overlay.copy() : undefined;
    const seeds: number[][] = [];
    for (const [key, state] of overlay) {
      if (gradeWrites.size && gradeWrites.has(key)) continue;
      if (isRelational(state)) {
        seeds.push(parseTriple(key));
        continue;
      }
      const [x, y, z] = parseTriple(key);
      if (isRelational(postRestoreView.get(x, y - 1, z)) || STEP_DELTAS.some(([dx, dz]) => isRelational(postRestoreView.get(x + dx, y, z + dz)))) {
        seeds.push([x, y, z]);
      }
    }
    if (seeds.length) {
      for (const [x, y, z, state] of resolveRelations(postRestoreView, seeds)) {
        const key = `${x},${y},${z}`;
        // A block that is only written to settle a connection is left alone in
        // a column a step left alone; a block the run wrote itself still has
        // its connections settled.
        if (shadowedCells.has(key) || (explicitWrites && !explicitWrites.has(key) && leavesAloneColumn(x, z))) continue;
        if (space && !sameState(state, postRestoreView.get(x, y, z))) {
          const owner = last?.get(key) ?? model.claims.get(key)?.at(-1);
          space.check(x, y, z, key, state, 'block connections', ownerChainFor(owner));
        }
        overlay.set(key, state);
      }
    }
  }

  // Keep excavation claims and the earlier blocks a named grading step cut through.
  for (const part of parts) {
    const isGradePart = part.op === 'grade_site';
    for (const [x, y, z, state] of part.cells.tuples()) {
      // A cell a part above stands on is still held by this part.
      if (shadowedCells.size && shadowedCells.hasAt(x, y, z)) continue;
      if (state === null ? !isGradePart : !overlay.getAt(x, y, z) && !gradeWrites.hasAt(x, y, z)) {
        // A part that took blocks away keeps the box of the place it took them from.
        if (state === null) part.keepBox = true;
        part.cells.delete(`${x},${y},${z}`);
      }
    }
  }
  // Part coordinates already identify where baseline entries may be needed.
  // New construction normally covers air, so only retain non-air originals.
  const priorClaims = model.claims.copy();
  if (blocks.size) for (const part of parts) for (const [x, y, z] of part.cells.tuples()) {
    const state = blocks.stateAt(x, y, z);
    if (state && !priorClaims.hasAt(x, y, z)) priorStates.setAt(x, y, z, state);
  }
  // Cells that end as they began are left out, and parts being rebuilt first give back what they covered.
  const finalCells = restores.size ? restores.copy() : overlay;
  if (restores.size) for (const [x, y, z, state] of overlay.tuples()) finalCells.setAt(x, y, z, state);
  // Most large fills change every cell. Keep their existing pages. When a
  // no-op occurs, collect only actual writes (including entity-only edits).
  let filtered: CellMap<BlockState | null> | undefined;
  let visited = 0;
  for (const [x, y, z, state] of finalCells.tuples()) {
    const key = `${x},${y},${z}`;
    const current = blocks.size ? (blocks.stateAt(x, y, z) ?? null) : null;
    if (sameState(current, state) && !blockEntities.has(key)) {
      if (!filtered) {
        filtered = new CellMap();
        let prefix = 0;
        for (const entry of finalCells.tuples()) {
          if (prefix++ === visited) break;
          filtered.setAt(...entry);
        }
      }
    } else {
      if (space && !overlay.has(key)) space.check(x, y, z, key, state, 'part restore', ownerChainFor(model.claims.get(key)?.at(-1)));
      filtered?.setAt(x, y, z, state);
    }
    visited++;
  }
  const writes = filtered ?? finalCells;
  const spaceReport = space?.report();
  if (spaceReport && !spaceReport.ok) {
    const first = spaceReport.examples[0];
    throw new Error(`space plan conflict in ${spaceReport.conflictCount} cells; region "${first?.region}" (${first?.rule}) at [${first?.pos.join(', ')}] during ${first?.operation} by ${first?.step}.`);
  }
  const terrain = construction && terrainWrites && terrainReport(construction, overlay, key => {
    if (terrainWrites.has(key)) return terrainWrites.get(key)!;
    if (restores.has(key)) return restores.get(key)!;
    const [x, y, z] = parseTriple(key);
    return blocks.stateAt(x, y, z) ?? null;
  }, supportPoints);

  const subtreeBlockCount = (part: PlannedPart): number => {
    if (!part.children?.length) return part.cells.size;
    const keys = new CellSet(part.cells.keys());
    const walk = (idsList: string[]) => {
      for (const cid of idsList) {
        const child = partsById.get(cid);
        if (!child) continue;
        for (const k of child.cells.keys()) keys.add(k);
        if (child.children?.length) walk(child.children);
      }
    };
    walk(part.children);
    return keys.size;
  };

  /** Recreates the asset's local frame from its saved world transform and child records. */
  const frameOfPart = (part: Part): ExecutionFrame => {
    const frame = createFrame('root', part.transform ? [part.transform] : [], []);
    for (const childId of part.children ?? []) {
      const child = model.parts.get(childId);
      if (!child) continue;
      const box = child.box && boxBetween(frame.fromWorldPoint(child.box.min), frame.fromWorldPoint(child.box.max));
      const anchors: Anchors = box ? anchorsOf(box) : {};
      for (const [name, value] of Object.entries(child.refs)) {
        if (typeof value === 'number') anchors[name] = value;
        else if (value.length === 3) anchors[name] = frame.fromWorldPoint(value);
        else if (value.length === 2) {
          const [x, , z] = frame.fromWorldPoint([value[0], 0, value[1]]);
          anchors[name] = [x, z];
        } else anchors[name] = value;
      }
      frame.localAnchors.set(localIdOf(child), { anchors, box });
    }
    return frame;
  };

  /**
   * Brings a part that holds other parts back in line with them: the anchors
   * of its own that count from what it holds are worked out again, so an anchor
   * that names a part that moved follows it.
   */
  const refreshAnchorsOf = (id: string): void => {
    const part = model.parts.get(id);
    if (!part) return;
    const kind: AssetKind | undefined = part.tier === 'assembly' ? 'assembly' : part.tier === 'component' ? 'component' : undefined;
    if (!kind) return;
    const ref = part.input && typeof part.input === 'object' && !Array.isArray(part.input)
      ? String((part.input as Record<string, unknown>)[kind] ?? '')
      : '';
    const asset = part.definition ?? (ref ? resolveAsset(ref, kind)?.asset : undefined);
    if (!asset?.anchors) return;
    const frame = frameOfPart(part);
    const ctx = makeCtx(frame);
    const refs: Refs = { ...part.refs };
    let changed = false;
    for (const [name, expr] of Object.entries(asset.anchors)) {
      let value: unknown;
      try { value = expand(ctx, expr, part.params ?? {}); } catch { continue; }
      if (typeof value !== 'number' && !(Array.isArray(value) && value.every(n => typeof n === 'number'))) continue;
      const anchor = frame.toWorldAnchor(value as AnchorValue);
      if (JSON.stringify(refs[name]) === JSON.stringify(anchor)) continue;
      changed = true;
      refs[name] = anchor;
    }
    if (!changed) return;
    model.parts.set(id, {
      ...part,
      refs,
      anchors: part.box ? { ...anchorsOf(part.box), ...refs } : { ...refs },
    });
  };

  return {
    get entries() { return Array.from(writes.tuples()); },
    writes: writes.asTuples(),
    blockEntities,
    parts,
    /** What the call reports: each step with the blocks it wrote, and each part with the box and anchors later steps can count from. */
    summary() {
      const topParts = parts.filter(part => !part.parent || preserveParent?.partId === part.id);
      return {
        dryRun,
        ...(terrain && { terrain }),
        ...(sitePlan && { space: spaceReport ?? { ok: true, conflictCount: 0, regions: [], examples: [] } }),
        steps,
        parts: topParts.map(part => {
          const isHigher = part.tier === 'component' || part.tier === 'assembly';
          return {
            id: part.id,
            op: part.op,
            ...(isHigher ? { tier: part.tier, assetId: part.assetId } : {}),
            ...(part.children?.length ? { children: part.children } : {}),
            blocks: subtreeBlockCount(part),
            box: part.box ? [part.box.min, part.box.max] : null,
            ...(Object.keys(part.refs).length ? { refs: part.refs } : {}),
          };
        }),
        changes: writes.size,
      };
    },
    /** Takes the plan into the ledger once the scene holds it. */
    commit() {
      const rebuilt = parts.map(({ id, op, tier, assetId, parent, children, transform, params, materialMap, definition, input, variables, box, refs, cells, keepBox }) => partFromCells({
        id, op, tier, assetId, parent, children, transform, params, materialMap, definition, input, variables, box, refs,
        seed,
        worldSeed,
        keepBox,
        cellMap: cells,
        // The state a part holds is the one it wrote. A cell a part above
        // stands on is not written this time, so the part keeps what it wrote
        // there before.
        resolveState: (x, y, z, own) => {
          if (last?.getAt(x, y, z) !== id) return own;
          const finalState = overlay.getAt(x, y, z);
          return finalState === undefined ? own : finalState;
        },
      }));
      for (const part of parts) for (const [x, y, z] of part.cells.tuples()) {
        if (!priorClaims.hasAt(x, y, z) && !model.claims.hasAt(x, y, z) && !model.baseline.hasAt(x, y, z)) {
          model.baseline.setAt(x, y, z, priorStates.getAt(x, y, z) ?? null);
        }
      }
      model.levels = working.levels;
      model.axes = working.axes;
      model.rebuildBatch(replacedRoots, rebuilt);
      // The parts above a part that moved or changed size measure something else
      // now. Each of them is measured once, however many parts it holds.
      const above = new Set<string>();
      for (const part of parts) {
        let parent = part.parent;
        while (parent && !partsById.has(parent) && !above.has(parent)) {
          above.add(parent);
          parent = model.parts.get(parent)?.parent;
        }
      }
      for (const id of refreshBoxes(model, above)) refreshAnchorsOf(id);
    },
  };
}

export interface PartUpdatePatch {
  params?: Record<string, unknown>;
  at?: [number, number, number];
  facing?: Facing;
  rotation?: 0 | 90 | 180 | 270;
  mirror?: MirrorMode;
  material_map?: Record<string, string> | null;
}

/** The arguments a primitive step is re-planned with. */
export interface PrimitiveUpdatePatch {
  args?: Record<string, unknown>;
}

/** The parts that hold a part, the part itself last, as the run that built it counted them. */
function ownerChainOf(model: Model, part: Part): string[] {
  const chain: string[] = [];
  let current: Part | undefined = part;
  while (current) {
    chain.unshift(current.id);
    current = current.parent ? model.parts.get(current.parent) : undefined;
  }
  return chain;
}

/** The name a part is known by in the space of the part that holds it. */
function localIdOf(part: Part): string {
  return part.parent && part.id.startsWith(`${part.parent}__`) ? part.id.slice(part.parent.length + 2) : part.id;
}

/** The parts that hold a part, from the outermost down to the one that holds it. */
function ancestorsOf(model: Model, part: Part): Part[] {
  const chain: Part[] = [];
  let current: Part | undefined = part;
  while (current?.parent) {
    const parent = model.parts.get(current.parent);
    if (!parent) break;
    chain.unshift(parent);
    current = parent;
  }
  return chain;
}

/**
 * The frame of the parts that hold a part: the material overrides they carry,
 * and the anchors of the parts beside it, in the space they are known by.
 */
function parentContextOf(model: Model, part: Part): ParentContext {
  const chain = ancestorsOf(model, part);
  const anchors = new Map<string, { anchors: Anchors; box: Box | null }>();
  for (const one of chain) {
    const entry = { anchors: one.anchors, box: one.box };
    anchors.set(one.id, entry);
    anchors.set(localIdOf(one), entry);
    for (const childId of one.children ?? []) {
      const child = model.parts.get(childId);
      if (!child) continue;
      const childEntry = { anchors: child.anchors, box: child.box };
      anchors.set(childId, childEntry);
      anchors.set(localIdOf(child), childEntry);
    }
  }
  return { materialMaps: chain.map(one => one.materialMap), anchors };
}

/** Whether a step of a procedure names a part. */
function namesThePart(steps: unknown, id: string): boolean {
  if (!Array.isArray(steps)) return false;
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const record = step as Record<string, unknown>;
    if (record.id === id) return true;
    if (namesThePart(record.steps, id)) return true;
  }
  return false;
}

/**
 * The world seed of the run that built a part, looked for in the runs the
 * project kept, for the parts that were built before the seed was kept with
 * the part itself.
 */
function tracedWorldSeed(options: PlanProcedureOptions, existing: Part): string | undefined {
  const runs = options.scene.design.procedures ?? [];
  const owners = [...ancestorsOf(options.model, existing).map(part => part.id), existing.id];
  for (let index = runs.length - 1; index >= 0; index--) {
    const { procedure, only } = runs[index];
    if (only?.length && !only.some(id => owners.includes(id))) continue;
    const document = Array.isArray(procedure) ? { steps: procedure } : procedure as { seed?: unknown; steps?: unknown };
    if (!document || !owners.some(id => namesThePart(document.steps, id))) continue;
    if (document.seed === undefined) return options.scene.seed;
    try { return parseWorldSeed(document.seed); } catch { continue; }
  }
  return undefined;
}

/**
 * The seeds a part is built again with: the world seed it was built with, and
 * the material seed. A part that was built before the world seed was kept with
 * it takes the seed of the run that built it, as far as the project kept it,
 * and the seed of the project otherwise.
 */
function seedsOf(existing: Part, options: PlanProcedureOptions): { worldSeed: string; seed: number } {
  const worldSeed = existing.worldSeed ?? tracedWorldSeed(options, existing) ?? options.scene.seed;
  return { worldSeed, seed: existing.seed ?? hashSeed(worldSeed) };
}

/**
 * Re-plans an existing Component or Assembly instance in place with updated
 * parameters, placement transform, or material overrides.
 */
export function planPartUpdate(
  partId: string,
  patch: PartUpdatePatch,
  options: PlanProcedureOptions,
) {
  const existing = options.model.parts.get(partId);
  if (!existing) throw new Error(`There is no part "${partId}" in the model.`);
  if ((existing.tier !== 'component' && existing.tier !== 'assembly') || !existing.assetId) {
    throw new Error(`Part "${partId}" is a primitive (${existing.op}); patch its step arguments with edit_model(action: "update", args: { … }).`);
  }
  const mergedParams = patch.params !== undefined
    ? { ...(existing.params ?? {}), ...patch.params }
    : existing.params;
  const at = patch.at ?? existing.transform?.at ?? [0, 0, 0];
  const mirror = patch.mirror ?? existing.transform?.mirror;
  const materialMap = patch.material_map === null ? undefined : (patch.material_map ?? existing.materialMap);
  const orientation: Record<string, unknown> = {};
  if (patch.facing !== undefined) orientation.facing = patch.facing;
  else if (patch.rotation !== undefined) orientation.rotation = patch.rotation;
  else if (existing.transform?.rotation !== undefined) orientation.rotation = existing.transform.rotation;

  const step: Record<string, unknown> = {
    [existing.tier]: existing.assetId,
    id: existing.id,
    at,
    ...orientation,
    ...(mirror && mirror !== 'none' ? { mirror } : {}),
    ...(mergedParams && Object.keys(mergedParams).length ? { params: mergedParams } : {}),
    ...(materialMap && Object.keys(materialMap).length ? { material_map: materialMap } : {}),
  };

  // Inline parts carry their definition. Old records use the normal asset lookup.
  const inline = existing.definition;
  return planProcedure({ steps: [step] }, {
    ...options,
    only: [partId],
    variables: existing.variables,
    ownerChain: ownerChainOf(options.model, existing),
    preserveParent: existing.parent ? { partId: existing.id, parentId: existing.parent } : undefined,
    seeds: seedsOf(existing, options),
    ...(inline ? { inline } : {}),
  });
}

/**
 * Re-plans a primitive step in place with new arguments: the part keeps its id,
 * its place in the ledger and the place of everything it holds, and only the
 * arguments that changed are taken from the patch.
 */
export function planPrimitiveUpdate(
  partId: string,
  patch: PrimitiveUpdatePatch,
  options: PlanProcedureOptions,
) {
  const existing = options.model.parts.get(partId);
  if (!existing) throw new Error(`There is no part "${partId}" in the model.`);
  if (existing.tier === 'component' || existing.tier === 'assembly') {
    throw new Error(`Part "${partId}" is a ${existing.tier}; update it with params, at, facing, rotation, mirror or material_map, not with step arguments.`);
  }
  const step = stepOf(existing.op);
  if (step.datum) {
    throw new Error(`Part "${partId}" is a datum (${existing.op}); it names levels and axes rather than placing blocks.`);
  }
  // A step inside a component is written in the space of that component, not in
  // the world: it counts from the anchors beside it and takes the material
  // overrides of the parts that hold it.
  const parentContext = existing.parent ? parentContextOf(options.model, existing) : undefined;
  if (parentContext) {
    for (const ancestor of ancestorsOf(options.model, existing)) {
      const placement = ancestor.transform;
      if (placement && !isIdentityTransform(placement)) {
        throw new Error(`Part "${partId}" is written in the space of "${ancestor.id}", which stands at [${placement.at.join(', ')}] turned ${placement.facing ?? 'south'}; update "${ancestor.id}" instead.`);
      }
    }
  }
  const base = existing.input && typeof existing.input === 'object' && !Array.isArray(existing.input)
    ? { ...existing.input as Record<string, unknown> }
    : {};
  const overrides = patch.args ?? {};
  const unknown = Object.keys(overrides).filter(name => !Object.hasOwn(step.args, name));
  if (unknown.length) {
    throw new Error(`${existing.op} takes ${Object.keys(step.args).join(', ')}; it has no ${unknown.join(', ')}.`);
  }
  const merged = { ...base, ...overrides };

  return planProcedure({ steps: [{ op: existing.op, ...merged, id: existing.id }] }, {
    ...options,
    only: [partId],
    variables: existing.variables,
    ownerChain: ownerChainOf(options.model, existing),
    preserveParent: existing.parent ? { partId: existing.id, parentId: existing.parent } : undefined,
    seeds: seedsOf(existing, options),
    ...(parentContext ? { parentContext } : {}),
  });
}
