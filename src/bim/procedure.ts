// Procedural tool calling: one call runs a whole procedure of build steps.
// Loops, templates and expressions unfold into plain steps, each is planned in
// order with everything planned before it to count from, and only when every
// step has passed its checks does the result reach the scene, as one change.
// Steps with an id become parts in the model's ledger, so a later call can
// rebuild one of them, or count from what another placed.

import limitSettings from '../mcp-limits.json' with { type: 'json' };
import { evaluate } from './expression.ts';
import { createMaterials } from './materials.ts';
import { anchorsOf, partOf, anchorValue } from './model.ts';
import { STEP, resolveRelations } from './resolve.ts';
import { isAir, isGroundSupport, stateKey } from '../core/scene.ts';
import { applyStep, expand, planStep, stepOf } from './ops/index.ts';
import type { BimModel } from './model.ts';
import { spaceCheck } from './site-plan.ts';
import type { SitePlan } from './site-plan.ts';
import type { BuildScene } from '../core/scene.ts';
import type { Anchors, BlockState, Box, Catalog, Ctx, DatumModel, Model, Refs, Variables, View } from './types.ts';

const CONTROL = ['op', 'id', 'repeat', 'use', 'args'];
const ID = /^[A-Za-z0-9_-]+$/;
const DEPTH = 8;

/** A step as it arrives in a procedure, before its arguments are checked. */
type RawStep = Record<string, unknown>;
/** A step unfolded out of its loops: its op is known to be a name in the registry. */
type NamedStep = RawStep & { op: string };
/** How an argument expression is worked out in the variables of a round. */
type Expander = (value: unknown, variables: Variables) => unknown;

/** A template as it arrives, before its params and steps are checked. */
interface RawTemplate { params?: unknown[]; steps?: unknown[] }
/** A template with its params bound and its steps ready to unfold. */
interface BoundTemplate { params: string[]; steps: RawStep[] }
/** A procedure document as it arrives, before its fields are checked. */
interface RawDocument { seed?: unknown; templates?: unknown; steps?: unknown }
/** One loop of a repeat, as it arrives. */
interface RawLoop { var?: unknown; in?: unknown; from?: unknown; to?: unknown; step?: unknown }

/** One step of the procedure as it is planned. */
interface StepReport { id?: string; op: string; datum?: boolean; blocks?: number; metrics?: Record<string, number> }

/** A part planned by this call, before it is taken into the ledger. */
interface PlannedPart {
  id: string;
  op: string;
  input: Record<string, unknown>;
  variables: Variables;
  cells: Map<string, BlockState | null>;
  box: Box | null;
  anchors: Anchors;
  refs: Refs;
}

/** The model a procedure plans against: the ledger, plus the restore and rebuild operations commit takes. */
type ProcedureModel = Model & Pick<BimModel, 'restoresFor' | 'rebuild'>;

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

/** One step with its loops run and its templates filled in. */
function* unfold(step: unknown, variables: Variables, path: string, depth: number, templates: Map<string, BoundTemplate>, expandValue: Expander): Generator<{ step: NamedStep; variables: Variables; path: string }> {
  if (!step || typeof step !== 'object' || Array.isArray(step)) fail(path, 'a step must be an object.');
  const one = step as RawStep;
  if (one.use !== undefined) {
    const template = templates.get(one.use as string);
    if (!template) fail(path, `there is no template "${one.use}". Defined: ${[...templates.keys()].join(', ') || 'none'}.`);
    if (depth > DEPTH) fail(path, 'templates nest too deeply.');
    const bound: Variables = { ...variables };
    const args = (one.args ?? {}) as Record<string, unknown>;
    for (const name of template.params) {
      if (args[name] === undefined) fail(path, `"${one.use}" needs "${name}" in args.`);
      bound[name] = expandValue(args[name], variables) as number;
    }
    for (const name of Object.keys(args)) if (!template.params.includes(name)) fail(path, `"${one.use}" takes no "${name}" in args.`);
    // A repeat on the call repeats the whole template.
    for (const vars of rounds(one.repeat, bound, path, expandValue)) {
      for (const [index, inner] of template.steps.entries()) yield* unfold(inner, vars, `${path} › ${one.use}[${index}]`, depth + 1, templates, expandValue);
    }
    return;
  }
  if (typeof one.op !== 'string') fail(path, 'a step needs op, or use to fill in a template.');
  for (const vars of rounds(one.repeat, variables, path, expandValue)) yield { step: one as NamedStep, variables: vars, path };
}

const argumentsOf = (step: RawStep): Record<string, unknown> => Object.fromEntries(Object.entries(step).filter(([key]) => !CONTROL.includes(key)));
const describe = (variables: Variables): string => {
  const names = Object.keys(variables);
  return names.length ? ` with ${names.map(name => `${name}=${JSON.stringify(variables[name])}`).join(', ')}` : '';
};

/**
 * Plans a procedure against the scene as it is. Nothing is written and the
 * ledger is not touched until the plan is committed, once the scene holds it.
 */
const SUPPORT_SCAN_DEPTH = 32;
const TERRAIN_EXAMPLE_LIMIT = 5;

function terrainReport(
  construction: Set<string>, overlay: Map<string, BlockState | null>,
  before: (key: string) => BlockState | null, supportPoints?: number[][],
) {
  const footprint = new Map<string, number[]>();
  const replacedExamples: number[][] = [];
  let replaced = 0;
  for (const key of construction) {
    const state = overlay.get(key);
    if (!state || isAir(state.name)) continue;
    const [x, y, z] = key.split(',').map(Number);
    const previous = before(key);
    if (previous && !isAir(previous.name) && stateKey(previous) !== stateKey(state)) {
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

export function planProcedure(procedure: unknown, { model, scene, catalog, limits = {}, only, dryRun = false, supportPoints, sitePlan }: {
  model: ProcedureModel;
  scene: BuildScene;
  catalog: Catalog;
  limits?: { steps?: number; blocks?: number };
  only?: string[];
  dryRun?: boolean;
  supportPoints?: number[][];
  sitePlan?: SitePlan;
}) {
  const document = (Array.isArray(procedure) ? { steps: procedure } : procedure) as RawDocument | null;
  if (!document || typeof document !== 'object' || !Array.isArray(document.steps) || !document.steps.length) throw new Error('A procedure needs steps, an array with at least one step.');
  const stepLimit = limits.steps ?? 400;
  const blockLimit = limits.blocks ?? limitSettings.buildBlocks.default;
  const seed = Math.abs(Math.floor(Number(document.seed ?? 0))) || 0;
  const templates = new Map<string, BoundTemplate>(Object.entries((document.templates ?? {}) as Record<string, RawTemplate>).map(([name, template]): [string, BoundTemplate] => {
    if (!ID.test(name) || !template || !Array.isArray(template.steps) || !template.steps.length || (template.params ?? []).some(param => !ID.test(String(param)))) {
      throw new Error(`Template "${name}" needs an optional params array of names, and steps, a non-empty array.`);
    }
    return [name, { params: (template.params ?? []) as string[], steps: template.steps as RawStep[] }];
  }));
  const materials = createMaterials(catalog);
  // Levels and axes named in this run count at once; the model takes them over at commit.
  const working: DatumModel = { levels: new Map(model.levels), axes: new Map(model.axes) };
  const planned = new Map<string, { anchors: Anchors }>();
  const overlay = new Map<string, BlockState | null>();
  const space = sitePlan && spaceCheck(sitePlan, scene);
  let gradingBase = new Map<string, BlockState | null>();
  const gradeWrites = new Set<string>();
  const terrainWrites = dryRun ? new Map<string, BlockState | null>() : undefined;
  const construction = dryRun ? new Set<string>() : undefined;
  const sceneBounds = scene.bounds;
  const view: View = {
    bounds: sceneBounds,
    get: (x, y, z) => {
      const key = `${x},${y},${z}`;
      return overlay.has(key) ? overlay.get(key)! : gradingBase.has(key) ? gradingBase.get(key)! : scene.blocks.get(key)?.state ?? null;
    },
    top(x, z, low, high) {
      for (let y = high; y >= low; y--) if (this.get(x, y, z)) return y;
      return null;
    },
    // The blocks standing in a box, corners included, as [x, y, z, state] rows, the overlay over the scene.
    inBox(low, high) {
      const rows: [number, number, number, BlockState][] = [];
      const inside = (x: number, y: number, z: number) => x >= low[0] && x <= high[0] && y >= low[1] && y <= high[1] && z >= low[2] && z <= high[2];
      if (sceneBounds && sceneBounds.min.every((value, axis) => value <= high[axis]) && sceneBounds.max.every((value, axis) => value >= low[axis])) {
        const box = { min: low.map((value, axis) => Math.max(value, sceneBounds.min[axis])), max: high.map((value, axis) => Math.min(value, sceneBounds.max[axis])) };
        for (const section of scene.blocks.keysInBox(box)) {
          for (const { pos: [x, y, z], state } of scene.blocks.sectionValues(section)) {
            const key = `${x},${y},${z}`;
            if (!overlay.has(key) && !gradingBase.has(key) && inside(x, y, z)) rows.push([x, y, z, state]);
          }
        }
      }
      for (const layer of [gradingBase, overlay]) for (const [key, state] of layer) {
        if (layer === gradingBase && overlay.has(key)) continue;
        const [x, y, z] = key.split(',').map(Number);
        if (inside(x, y, z)) rows.push([x, y, z, state as BlockState]);
      }
      return rows;
    },
  };
  const anchorsOfPart = (id: string): Anchors => {
    const part = planned.get(id) ?? model.parts.get(id);
    if (!part) throw new Error(`there is no part "${id}" to count from. Named so far: ${[...new Set([...planned.keys(), ...model.parts.keys()])].join(', ') || 'none'}.`);
    return part.anchors;
  };
  const ctx: Ctx = {
    materials,
    seed,
    blockLimit,
    view,
    evaluate: (text, variables = {}) => evaluate(text.trim().replace(/^=\s*/, ''), {
      reference: (id, name) => anchorValue(anchorsOfPart(id), name),
      datum: (kind, name) => (kind === 'level' ? working.levels.get(name)?.y : kind === 'grid' ? working.axes.get(name)?.at : undefined),
      variable: name => variables[name],
    }),
  };
  const expandValue: Expander = (value, variables) => expand(ctx, value, variables);

  let puts = 0;
  const steps: StepReport[] = [];
  const parts: PlannedPart[] = [];
  const ids = new Set<string>();
  const fresh = new Map<string, BlockState | null>();
  // The part that wrote a cell last, for as long as it stands: its settled state is the one to remember.
  const last = new Map<string, string | undefined>();
  // The leaves of doors, which must still stand once every step has run.
  const guards: { tag: string; guard: [number, number, number, BlockState] }[] = [];
  // Steps unfold as they are planned, so a template's arguments can count from what earlier steps named.
  for (const [index, step] of document.steps.entries()) {
    for (const { step: one, variables, path } of unfold(step, {}, `steps[${index}]`, 0, templates, expandValue)) {
      if (steps.length >= stepLimit) throw new Error(`The procedure unfolds into more than ${stepLimit} steps. Split it into several calls.`);
      const tag = `${path}${describe(variables)}`;
      try {
        const id = one.id === undefined ? undefined : String(expandValue(one.id, variables));
        if (id !== undefined && !ID.test(id)) throw new Error(`the id "${id}" cannot appear in a reference. Use letters, digits, "_" and "-".`);
        if (id !== undefined && ids.has(id)) throw new Error(`the id "${id}" is used twice. A repeated step needs an id with {{ … }}, such as "floor_{{i}}".`);
        if (only && (id === undefined || !only.includes(id))) continue;
        const declared = stepOf(one.op);
        if (declared.datum) {
          applyStep(one.op, argumentsOf(one), working, ctx, variables);
          steps.push({ op: one.op, datum: true });
          continue;
        }
        if (id !== undefined) ids.add(id);
        const mine = new Map<string, BlockState | null>();
        const touched = new Set<string>();
        const grade = one.op === 'grade_site';
        if (grade && id !== undefined) gradingBase = model.restoresFor([id]);
        const plan = planStep(one.op, argumentsOf(one), ctx, variables);
        for (const [key, state] of gradingBase) if (!overlay.has(key)) {
          const [x, y, z] = key.split(',').map(Number);
          space?.check(x, y, z, key, state, `${tag} grading restore`, id);
          overlay.set(key, state);
          last.set(key, id);
          gradeWrites.add(key);
          terrainWrites?.set(key, state);
        }
        gradingBase.clear();
        const terrain = grade || one.op === 'terrain' || one.op === 'import_heightmap';
        plan.emit({
          put(x, y, z, state) {
            if (++puts > blockLimit) throw new Error(`the procedure writes more than ${blockLimit.toLocaleString('en-US')} blocks. Split it into several calls.`);
            const key = `${x},${y},${z}`;
            space?.check(x, y, z, key, state, tag, id);
            touched.add(key);
            overlay.set(key, state);
            if (grade) gradeWrites.add(key);
            else gradeWrites.delete(key);
            if (terrain) {
              terrainWrites?.set(key, state);
              construction?.delete(key);
            } else construction?.add(key);
            last.set(key, id);
            if (id !== undefined) mine.set(key, state);
          },
        });
        for (const guard of plan.guards ?? []) guards.push({ tag, guard });
        const refs: Refs = plan.refs ?? {};
        const anchors = plan.box ? { ...anchorsOf(plan.box), ...refs } : { ...refs };
        if (id !== undefined) {
          planned.set(id, { anchors });
          parts.push({ id, op: one.op, cells: mine, box: plan.box as Box | null, anchors, refs, input: argumentsOf(one), variables });
        }
        steps.push({ ...(id === undefined ? {} : { id }), op: one.op, blocks: touched.size, ...(plan.metrics && { metrics: plan.metrics }) });
      } catch (error) {
        throw new Error(`${tag}: ${(error as Error).message}`, { cause: error });
      }
    }
  }

  // A door a later step has built over would leave its other half hanging in the air.
  for (const { tag, guard: [x, y, z, state] } of guards) {
    const standing = view.get(x, y, z);
    if ((standing ? stateKey(standing) : null) !== stateKey(state)) {
      throw new Error(`${tag}: a later step builds over the door at [${x}, ${y}, ${z}]. Lay the floor first and start the wall one row above it, or lift the door with sill.`);
    }
  }

  // Stair corners and the connections of walls, fences and panes settle as a block update would settle them.
  const relational = (state: BlockState | null | undefined): boolean => Boolean(state) && materials.relational(state as BlockState);
  const seeds: number[][] = [];
  for (const key of overlay.keys()) {
    if (gradeWrites.has(key)) continue;
    const [x, y, z] = key.split(',').map(Number);
    // Only a relational cell, or one beside a relational cell or over a wall, can settle differently.
    if (relational(overlay.get(key)) || relational(view.get(x, y - 1, z)) || Object.values(STEP).some(([dx, dz]) => relational(view.get(x + dx, y, z + dz)))) seeds.push([x, y, z]);
  }
  for (const [x, y, z, state] of resolveRelations(view, seeds)) {
    const key = `${x},${y},${z}`;
    if (stateKey(state) !== stateKey(view.get(x, y, z)!)) space?.check(x, y, z, key, state, 'block connections', last.get(key));
    overlay.set(key, state);
  }

  // Keep excavation claims and the earlier blocks a named grading step cut through.
  for (const part of parts) for (const [key, state] of part.cells) {
    if (state === null ? part.op !== 'grade_site' : !overlay.get(key) && !gradeWrites.has(key)) part.cells.delete(key);
  }
  // What the cells of the new parts held before any part claimed them, as they are now, before anything is written.
  for (const part of parts) for (const key of part.cells.keys()) if (!model.claims.has(key)) fresh.set(key, scene.blocks.get(key)?.state ?? null);
  // Cells that end as they began are left out, and parts being rebuilt first give back what they covered.
  const entries: [number, number, number, BlockState | null][] = [];
  const restores = model.restoresFor(planned.keys());
  for (const [key, state] of new Map([...restores, ...overlay])) {
    const current = scene.blocks.get(key)?.state ?? null;
    if ((current ? stateKey(current) : null) === (state ? stateKey(state) : null)) continue;
    const [x, y, z] = key.split(',').map(Number);
    if (space && !overlay.has(key)) space.check(x, y, z, key, state, 'part restore', model.claims.get(key)?.at(-1));
    entries.push([x, y, z, state]);
  }
  entries.sort((left, right) => left[1] - right[1] || left[2] - right[2] || left[0] - right[0]);
  const spaceReport = space?.report();
  if (spaceReport && !spaceReport.ok) {
    const first = spaceReport.examples[0];
    throw new Error(`space plan conflict in ${spaceReport.conflictCount} cells; region "${first?.region}" (${first?.rule}) at [${first?.pos.join(', ')}] during ${first?.operation} by ${first?.step}.`);
  }
  const terrain = construction && terrainWrites && terrainReport(construction, overlay, key => {
    if (terrainWrites.has(key)) return terrainWrites.get(key)!;
    if (restores.has(key)) return restores.get(key)!;
    return scene.blocks.get(key)?.state ?? null;
  }, supportPoints);

  return {
    entries,
    parts,
    /** What the call reports: each step with the blocks it wrote, and each part with the box and anchors later steps can count from. */
    summary() {
      return {
        dryRun,
        ...(terrain && { terrain }),
        ...(sitePlan && { space: spaceReport ?? { ok: true, conflictCount: 0, regions: [], examples: [] } }),
        steps,
        parts: parts.map(part => ({ id: part.id, op: part.op, blocks: part.cells.size, box: part.box ? [part.box.min, part.box.max] : null, ...(Object.keys(part.refs).length ? { refs: part.refs } : {}) })),
        changes: entries.length,
      };
    },
    /** Takes the plan into the ledger once the scene holds it. */
    commit() {
      const rebuilt = parts.map(({ id, op, input, variables, box, refs, cells }) => partOf({
        id, op, input, variables, box, refs,
        entries: [...cells].map(([key, own]) => [...key.split(',').map(Number), last.get(key) === id ? overlay.get(key) : own]) as [number, number, number, BlockState | null][],
      }));
      for (const [key, state] of fresh) if (!model.claims.has(key) && !model.baseline.has(key)) model.baseline.set(key, state);
      model.levels = working.levels;
      model.axes = working.axes;
      for (const part of rebuilt) model.rebuild(part);
    }, 
  };
}
