// The build step library: the registry of steps, the checks and the expression
// handling their arguments share, and the descriptions the MCP tools publish.

import basic from './basic.ts';
import building from './building.ts';
import form from './form.ts';
import site from './site.ts';
import arrayOps from './array.ts';
import { cell, expand, expandMaterial, plan, planOnly, shown } from './common.ts';
import type { ArgSpec, AssetTier, Ctx, DatumModel, Plan, Step, StepArgs, Variables } from '../types.ts';

const modules = [basic, building, form, site, arrayOps] as Step[][];

/** Every step by name. */
export const OPS = new Map<string, Step>(modules.flat().map((step): [string, Step] => [step.op, step]));

const NUMERIC_CHOICE = /^(\d+\|)+\d+$/;

export { expand, expandMaterial };
/** One argument with its expression worked out and checked against the declared type. */
function typed(step: Step, name: string, spec: ArgSpec, input: unknown, ctx: Ctx, variables: Variables): unknown {
  const label = `${step.op}.${name}`;
  const value = spec.raw ? input : spec.type === 'material' ? expandMaterial(ctx, input, variables) : expand(ctx, input, variables);
  const fail = (expected: string): never => {
    throw new Error(`${label} must be ${expected}, got ${shown(input)}.`);
  };
  const { type } = spec;
  if (type === 'any' || type === 'material') return value;
  if (type === 'integer' || type === 'scalar' || NUMERIC_CHOICE.test(type)) {
    // A string with its templates filled in still holds an expression, "64 + 1", unless it is a plain number.
    const number = typeof value === 'string' && value.trim() ? (Number.isFinite(Number(value)) ? Number(value) : ctx.evaluate(value, variables)) : value;
    if (typeof number !== 'number' || !Number.isFinite(number)) fail(type === 'scalar' ? 'a number' : 'an integer');
    if ((type === 'integer' || NUMERIC_CHOICE.test(type)) && !Number.isInteger(number)) fail('an integer');
    if (NUMERIC_CHOICE.test(type) && !type.split('|').includes(String(number))) fail(`one of ${type.split('|').join(', ')}`);
    return number;
  }
  if (type === 'boolean') {
    if (typeof value !== 'boolean') fail('true or false');
    return value;
  }
  if (type === 'string') {
    if (typeof value !== 'string') fail('a string');
    return value;
  }
  if (type === 'position') return cell(value, label);
  if (type === 'plan2') return planOnly(value, label);
  if (type === 'plan') {
    plan(value, label);
    return value;
  }
  if (typeof value !== 'string' || !type.split('|').includes(value)) fail(`one of ${type.split('|').join(', ')}`);
  return value;
}

/** The step called `name`, or an error naming the ones that exist. */
export function stepOf(name: string): Step {
  const step = OPS.get(name);
  if (!step) throw new Error(`Unknown build step ${shown(name)}. Available: ${[...OPS.keys()].join(', ')}.`);
  return step;
}

/**
 * Checks, completes and works out the arguments of one step against what it
 * declares. Missing arguments take their default, and strings are evaluated
 * in the references and variables of the call.
 */
export function prepare(step: Step | string, input: unknown, ctx: Ctx, variables: Variables = {}): StepArgs {
  const declared = typeof step === 'string' ? stepOf(step) : step;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`${declared.op}: the step arguments must be an object.`);
  const given = input as Record<string, unknown>;
  const args: StepArgs = {};
  for (const [name, spec] of Object.entries(declared.args)) {
    if (given[name] === undefined || given[name] === null) {
      if (spec.required) throw new Error(`${declared.op}: ${name} is required. ${spec.description ?? ''}`.trim());
      if (spec.default !== undefined) args[name] = typed(declared, name, spec, spec.default, ctx, variables);
      continue;
    }
    args[name] = typed(declared, name, spec, given[name], ctx, variables);
  }
  const unknown = Object.keys(given).filter(name => !Object.hasOwn(declared.args, name));
  if (unknown.length) {
    throw new Error(`${declared.op}: unknown argument ${unknown.map(shown).join(', ')}. Accepted: ${Object.keys(declared.args).join(', ')}.`);
  }
  return args;
}

/** Plans one build step: the box it claims and an emit that writes its blocks. */
export function planStep(name: string, input: unknown, ctx: Ctx, variables: Variables): Plan {
  const step = stepOf(name);
  if (typeof step.plan !== 'function') throw new Error(`${step.op} names datums; it places no blocks.`);
  return step.plan(prepare(step, input, ctx, variables), ctx);
}

/** Applies one datum step to the model: named levels and grid axes. */
export function applyStep(name: string, input: unknown, model: DatumModel, ctx: Ctx, variables: Variables): void {
  const step = stepOf(name);
  if (typeof step.apply !== 'function') throw new Error(`${step.op} is a build step; it names no datums.`);
  step.apply(prepare(step, input, ctx, variables), model, ctx, variables);
}

/** The three architectural hierarchy tiers exposed by BuilderMCP. */
export function hierarchy() {
  return {
    primitive: 'Foundational geometric & architectural generators run with { op, ...args } (walls, floors, roofs, arches, domes, vaults, curves, surfaces, arrays, terrain). A named step becomes a part, and its arguments can be patched in place with edit_model({ action: "update", part, args: { … } }).',
    component: 'Parametric architectural objects composed of multiple primitives, run with { component: ID, id?, at?, facing?, rotation?, mirror?, params?, material_map? }. Discover with list_assets({ kind: "component" }) and define custom ones with manage_assets or inline procedure.components.',
    assembly: 'Complete rooms, buildings, building clusters, or captured reusable voxel resources composed of components, primitives, or blocks, run with { assembly: ID, id?, at?, facing?, rotation?, mirror?, params?, material_map? }. Discover with list_assets({ kind: "assembly" }) and define/capture with manage_assets or inline procedure.assemblies.',
  };
}

/** The procedure language as published to MCP clients: how a build procedure is written. */
export function syntax(): Record<string, string> {
  return {
    procedure: 'build(procedure) takes { seed?, templates?, components?, assemblies?, steps }, or just the steps array. Steps run in order, and each counts from what the steps before it placed.',
    step: '{ op, …arguments, id?, repeat?, when? } runs a Primitive step; { component: ID, id?, at?, facing?, rotation?, mirror?, params?, material_map?, repeat?, when? } places a parametric Component; { assembly: ID, id?, at?, facing?, rotation?, mirror?, params?, material_map?, repeat?, when? } places a parametric or voxel Assembly; { use: NAME, args?: {…}, repeat?, when? } runs a local template.',
    templates: 'templates: { NAME: { params?: [names], steps: [step] } }. A call names its template with use and binds its params in args, where the template sees them as variables.',
    components: 'Components (Tier 2) are reusable parametric objects built from primitives in local space around [0, 0, 0] facing south (+Z). Use built-in, global library, project, or inline procedure.components definitions. Typed params support integer, scalar, boolean, string, material, enum, position and plan2 with defaults and bounds. Placed instances accept at, facing (or rotation 0/90/180/270), mirror (none/x/z), params, and family-aware material_map, and can be updated in place with edit_model({ action: "update", part, ... }).',
    assemblies: 'Assemblies (Tier 3) compose multiple components, sub-assemblies and primitives into rooms, buildings or clusters, or store captured reusable voxel assets (with block entities) from selection/box/parts/scene or structure files. Use list_assets and manage_assets to browse, define, capture, import, export or delete components and assemblies across project and global library scopes.',
    conditions: 'Any step may include when: a boolean or expression string (e.g. "= has_railing", "= height >= 5", "= roof_kind != \'none\'") using == != < <= > >= && || ! and string/boolean literals. When false, the step is skipped.',
    repeat: 'A count, for i from 0 to one less; a list of values for i; { var, from, to, step? } or { var, in: [values] }; or an array of these, the first outermost. Loop variables are in scope in the step’s arguments and id, and round is the number of the current round from 0.',
    id: 'Names the step, component or assembly a part in the BIM ledger: letters, digits, "_" and "-". A repeated step needs a variable in its id, as "floor_{{i}}". Named steps, components and assemblies form a parent/children hierarchy; they can be counted from, rebuilt with only, updated with edit_model(update), and removed as a whole subtree with edit_model(remove). A primitive is updated with edit_model(update, part, args: {…}), which changes the arguments of its step and rebuilds it where it stands; a component or assembly is updated with params, at, facing, rotation, mirror and material_map.',
    expressions: 'A string that starts with "=" or "@", or that is left with only arithmetic once its {{ … }} are filled in, is worked out: + - * / % ^, comparisons (== != < <= > >=), logic (&& || !), string/boolean literals, parentheses, min, max, abs, round, floor, ceil, sqrt, sign, clamp, sin, cos, atan2, hypot and pi, loop/parameter variables, "@part.anchor", "@level:NAME" and "@grid:LABEL". "{{ expression }}" inside other text puts its value in place, and as the whole string preserves typed parameter values (including materials and booleans).',
    anchors: 'Every part has min, max, size, center, mid, top_center, min_xz, max_xz and center_xz as points, bottom_y and top_y, and width, height and depth as numbers. A point gives a component as center_x or top_center_z. Steps, components and assemblies may also expose custom anchors (e.g. walls.door, porch.entry), transformed to world coordinates when placed.',
    materials: 'A material is a block ID such as "oak_planks", a state string such as "dark_oak_leaves[persistent=true]", a state object { name, properties }, a list of them, or a { block: weight } mix. Property values are strings. Steps that shape a surface take a family: oak_planks provides oak_stairs and oak_slab as well. Warning: a mix is drawn per cell, so a wall, floor or ground of mixed blocks comes out speckled and blotchy rather than clean. Give one block for a plain surface, and keep a mix for accents or for blocks that are clearly different from each other. A floor can group a mix with pattern "planks", which draws one block per plank instead of one per cell.',
    datums: 'levels names storeys, for "@level:L2 + 1". grid names axes: x axes are numbered 1, 2… and z axes lettered A, B… unless labelled. Both last for the session and can be counted from in any later procedure.',
  };
}

/** One step as published to MCP clients. */
export interface StepDescription {
  op: string;
  tier: AssetTier;
  summary: string;
  datum?: true;
  args: Record<string, { type: ArgSpec['type']; required?: true; default?: unknown; description?: string }>;
}

/** The steps as published to MCP clients. */
export function catalog(): StepDescription[] {
  return [...OPS.values()].map(describe);
}

/** One step as published to MCP clients. */
function describe(step: Step): StepDescription {
  return {
    op: step.op,
    tier: step.tier ?? 'primitive',
    summary: step.summary,
    ...(step.datum ? { datum: true } : {}),
    args: Object.fromEntries(Object.entries(step.args).map(([name, spec]) => [name, {
      type: spec.type,
      ...(spec.required ? { required: true } : {}),
      ...(spec.default !== undefined ? { default: spec.default } : {}),
      description: spec.description,
    }])) as StepDescription['args'],
  };
}

// The library is too long to send in one go, so it is published in sections: the
// syntax in small pieces, and the steps in groups of related ones.
const SYNTAX_SECTIONS = [
  { section: 'procedure', title: 'Writing a build procedure', keys: ['procedure', 'step', 'templates'] },
  { section: 'hierarchy', title: 'Three-tier architecture: Primitives, Components and Assemblies', keys: ['components', 'assemblies', 'conditions'] },
  { section: 'loops', title: 'Loops, repeats and part ids', keys: ['repeat', 'id'] },
  { section: 'expressions', title: 'Expressions and anchors', keys: ['expressions', 'anchors'] },
  { section: 'materials', title: 'Materials and datums', keys: ['materials', 'datums'] },
];

const STEP_SECTIONS = [
  { section: 'steps.datums', title: 'Datums: levels and axes', ops: ['levels', 'grid'] },
  { section: 'steps.terrain', title: 'Terrain and bulk filling', ops: ['terrain', 'grade_site', 'import_heightmap', 'fill', 'clear'] },
  { section: 'steps.editing', title: 'Editing, arrays and placing blocks', ops: ['replace', 'set', 'array', 'scatter', 'tree', 'resolve'] },
  { section: 'steps.walls', title: 'Walls', ops: ['wall', 'walls'] },
  { section: 'steps.openings', title: 'Openings, railings and bands', ops: ['opening', 'railing', 'band'] },
  { section: 'steps.floors', title: 'Floors and columns', ops: ['floor', 'columns', 'colonnade'] },
  { section: 'steps.roofs', title: 'Roofs, domes and vaults', ops: ['roof', 'dome', 'vault'] },
  { section: 'steps.arches', title: 'Arches, stairs and towers', ops: ['arch', 'stairs', 'tower'] },
  { section: 'steps.solids', title: 'Solids and curved surfaces', ops: ['solid', 'surface', 'curve'] },
];

/** The table of contents of the step library, as published to MCP clients. */
export function sections() {
  return [
    ...SYNTAX_SECTIONS.map(({ section, title }) => ({ section, title, kind: 'syntax' })),
    ...STEP_SECTIONS.map(({ section, title, ops }) => ({ section, title, kind: 'steps', steps: ops.length })),
  ];
}

/** The names of the sections, for the error that names them. */
export function sectionNames() {
  return sections().map(entry => entry.section);
}

/** One section of the step library, as published to MCP clients. */
export function section(name: string) {
  const syntaxSection = SYNTAX_SECTIONS.find(entry => entry.section === name);
  if (syntaxSection) {
    const all = syntax();
    return {
      section: syntaxSection.section,
      title: syntaxSection.title,
      syntax: Object.fromEntries(syntaxSection.keys.map(key => [key, all[key]])),
    };
  }
  const stepSection = STEP_SECTIONS.find(entry => entry.section === name);
  if (stepSection) {
    return {
      section: stepSection.section,
      title: stepSection.title,
      steps: stepSection.ops.map(op => describe(stepOf(op))),
    };
  }
  return null;
}
