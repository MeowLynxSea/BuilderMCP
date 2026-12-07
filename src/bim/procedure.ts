// Procedural tool calling: one call runs a whole procedure of build steps.
// Loops, templates and expressions unfold into plain steps, each is planned in
// order with everything planned before it to count from, and only when every
// step has passed its checks does the result reach the scene, as one change.
// Steps with an id become parts in the model's ledger, so a later call can
// rebuild one of them, or count from what another placed.

import { evaluate } from './expression.ts';
import { createMaterials } from './materials.ts';
import { anchorsOf, partOf, anchorValue } from './model.ts';
import { STEP, resolveRelations } from './resolve.ts';
import { boundsOf, stateKey } from '../core/scene.ts';
import { applyStep, expand, planStep, stepOf } from './ops/index.ts';

const CONTROL = ['op', 'id', 'repeat', 'use', 'args'];
const ID = /^[A-Za-z0-9_-]+$/;
const DEPTH = 8;

const fail = (path, message) => {
  throw new Error(`${path}: ${message}`);
};

/** The loops a repeat declares: a count, a list of values, one loop, or nested loops. */
function loopsOf(repeat, path) {
  const given = Array.isArray(repeat) ? repeat : [repeat];
  const loops = given.length > 1 && given.every(entry => typeof entry === 'number') ? [{ var: 'i', in: given }] : given;
  for (const loop of loops) {
    if (typeof loop !== 'number' && (typeof loop !== 'object' || loop === null || Array.isArray(loop) || !ID.test(String(loop?.var)))) {
      fail(path, 'repeat must be a count, a list of values, or loops { var, from, to, step } or { var, in: [...] }.');
    }
  }
  return loops.map(loop => (typeof loop === 'number' ? { var: 'i', from: 0, to: loop - 1 } : loop));
}

function valuesOf(loop, variables, path, expandValue) {
  // Counts and bounds may count from references and outer variables.
  const integer = (value, what) => {
    const number = expandValue(value, variables);
    if (!Number.isInteger(number)) fail(path, `the "${loop.var}" loop needs an integer ${what}, got ${JSON.stringify(value)}.`);
    return number;
  };
  if (loop.in !== undefined) {
    if (!Array.isArray(loop.in)) fail(path, `the "${loop.var}" loop needs in: [values].`);
    return loop.in.map(value => expandValue(value, variables));
  }
  const [from, to, step] = [loop.from === undefined ? 0 : integer(loop.from, 'from'), integer(loop.to, 'to'), loop.step === undefined ? 1 : integer(loop.step, 'step')];
  if (step === 0) fail(path, `the "${loop.var}" loop needs a step other than 0.`);
  return Array.from({ length: Math.max(0, Math.floor((to - from) / step) + 1) }, (_, index) => from + index * step);
}

/** The variables of every round, the first loop outermost, with the round's number as round. */
function* rounds(repeat, variables, path, expandValue) {
  if (repeat === undefined) { yield variables; return; }
  let states = [{}];
  for (const loop of loopsOf(repeat, path)) {
    const values = valuesOf(loop, variables, path, expandValue);
    states = states.flatMap(state => values.map(value => ({ ...state, [loop.var]: value })));
  }
  // The round's number is there for ids, as in "floor_{{round}}".
  for (const [round, state] of states.entries()) yield { ...variables, ...state, round };
}

/** One step with its loops run and its templates filled in. */
function* unfold(step, variables, path, depth, templates, expandValue) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) fail(path, 'a step must be an object.');
  if (step.use !== undefined) {
    const template = templates.get(step.use);
    if (!template) fail(path, `there is no template "${step.use}". Defined: ${[...templates.keys()].join(', ') || 'none'}.`);
    if (depth > DEPTH) fail(path, 'templates nest too deeply.');
    const bound = { ...variables };
    const args = step.args ?? {};
    for (const name of template.params) {
      if (args[name] === undefined) fail(path, `"${step.use}" needs "${name}" in args.`);
      bound[name] = expandValue(args[name], variables);
    }
    for (const name of Object.keys(args)) if (!template.params.includes(name)) fail(path, `"${step.use}" takes no "${name}" in args.`);
    // A repeat on the call repeats the whole template.
    for (const vars of rounds(step.repeat, bound, path, expandValue)) {
      for (const [index, inner] of template.steps.entries()) yield* unfold(inner, vars, `${path} › ${step.use}[${index}]`, depth + 1, templates, expandValue);
    }
    return;
  }
  if (typeof step.op !== 'string') fail(path, 'a step needs op, or use to fill in a template.');
  for (const vars of rounds(step.repeat, variables, path, expandValue)) yield { step, variables: vars, path };
}

const argumentsOf = step => Object.fromEntries(Object.entries(step).filter(([key]) => !CONTROL.includes(key)));
const describe = variables => {
  const names = Object.keys(variables);
  return names.length ? ` with ${names.map(name => `${name}=${JSON.stringify(variables[name])}`).join(', ')}` : '';
};

/**
 * Plans a procedure against the scene as it is. Nothing is written and the
 * ledger is not touched until the plan is committed, once the scene holds it.
 */
export function planProcedure(procedure, { model, scene, catalog, limits = {}, only, dryRun = false }) {
  const document = Array.isArray(procedure) ? { steps: procedure } : procedure;
  if (!document || typeof document !== 'object' || !Array.isArray(document.steps) || !document.steps.length) throw new Error('A procedure needs steps, an array with at least one step.');
  const stepLimit = limits.steps ?? 400;
  const blockLimit = limits.blocks ?? 300_000;
  const seed = Math.abs(Math.floor(Number(document.seed ?? 0))) || 0;
  const templates = new Map(Object.entries(document.templates ?? {}).map(([name, template]) => {
    if (!ID.test(name) || !template || !Array.isArray(template.steps) || !template.steps.length || (template.params ?? []).some(param => !ID.test(String(param)))) {
      throw new Error(`Template "${name}" needs an optional params array of names, and steps, a non-empty array.`);
    }
    return [name, { params: template.params ?? [], steps: template.steps }];
  }));
  const materials = createMaterials(catalog);
  // Levels and axes named in this run count at once; the model takes them over at commit.
  const working = { levels: new Map(model.levels), axes: new Map(model.axes) };
  const planned = new Map();
  const overlay = new Map();
  const sceneBounds = scene.blocks.size ? boundsOf(scene.blocks.values()) : null;
  const view = {
    bounds: sceneBounds,
    get: (x, y, z) => {
      const key = `${x},${y},${z}`;
      return overlay.has(key) ? overlay.get(key) : scene.blocks.get(key)?.state ?? null;
    },
    top(x, z, low, high) {
      for (let y = high; y >= low; y--) if (this.get(x, y, z)) return y;
      return null;
    },
    // The blocks standing in a box, corners included, as [x, y, z, state] rows, the overlay over the scene.
    inBox(low, high) {
      const rows = [];
      const inside = (x, y, z) => x >= low[0] && x <= high[0] && y >= low[1] && y <= high[1] && z >= low[2] && z <= high[2];
      if (sceneBounds && sceneBounds.min.every((value, axis) => value <= high[axis]) && sceneBounds.max.every((value, axis) => value >= low[axis])) {
        for (const [key, { pos: [x, y, z], state }] of scene.blocks) if (!overlay.has(key) && inside(x, y, z)) rows.push([x, y, z, state]);
      }
      for (const [key, state] of overlay) {
        const [x, y, z] = key.split(',').map(Number);
        if (inside(x, y, z)) rows.push([x, y, z, state]);
      }
      return rows;
    },
  };
  const anchorsOfPart = id => {
    const part = planned.get(id) ?? model.parts.get(id);
    if (!part) throw new Error(`there is no part "${id}" to count from. Named so far: ${[...new Set([...planned.keys(), ...model.parts.keys()])].join(', ') || 'none'}.`);
    return part.anchors;
  };
  const ctx = {
    materials,
    seed,
    view,
    evaluate: (text, variables = {}) => evaluate(text.trim().replace(/^=\s*/, ''), {
      reference: (id, name) => anchorValue(anchorsOfPart(id), name),
      datum: (kind, name) => (kind === 'level' ? working.levels.get(name)?.y : kind === 'grid' ? working.axes.get(name)?.at : undefined),
      variable: name => variables[name],
    }),
  };
  const expandValue = (value, variables) => expand(ctx, value, variables);

  let puts = 0;
  const steps = [];
  const parts = [];
  const ids = new Set();
  const fresh = new Map();
  // The part that wrote a cell last, for as long as it stands: its settled state is the one to remember.
  const last = new Map();
  // The leaves of doors, which must still stand once every step has run.
  const guards = [];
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
        const mine = new Map();
        const touched = new Set();
        const plan = planStep(one.op, argumentsOf(one), ctx, variables);
        plan.emit({
          put(x, y, z, state) {
            if (++puts > blockLimit) throw new Error(`the procedure writes more than ${blockLimit.toLocaleString('en-US')} blocks. Split it into several calls.`);
            const key = `${x},${y},${z}`;
            touched.add(key);
            overlay.set(key, state);
            last.set(key, id);
            if (id !== undefined) mine.set(key, state);
          },
        });
        for (const guard of plan.guards ?? []) guards.push({ tag, guard });
        const refs = plan.refs ?? {};
        const anchors = plan.box ? { ...anchorsOf(plan.box), ...refs } : { ...refs };
        if (id !== undefined) {
          planned.set(id, { anchors });
          parts.push({ id, op: one.op, cells: mine, box: plan.box, anchors, refs, input: argumentsOf(one), variables });
        }
        steps.push({ ...(id === undefined ? {} : { id }), op: one.op, blocks: touched.size });
      } catch (error) {
        throw new Error(`${tag}: ${error.message}`, { cause: error });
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
  const relational = state => Boolean(state) && materials.relational(state);
  const seeds = [];
  for (const key of overlay.keys()) {
    const [x, y, z] = key.split(',').map(Number);
    // Only a relational cell, or one beside a relational cell or over a wall, can settle differently.
    if (relational(overlay.get(key)) || relational(view.get(x, y - 1, z)) || Object.values(STEP).some(([dx, dz]) => relational(view.get(x + dx, y, z + dz)))) seeds.push([x, y, z]);
  }
  for (const [x, y, z, state] of resolveRelations(view, seeds)) overlay.set(`${x},${y},${z}`, state);

  // A part counts only the cells where its block still stands after the steps after it.
  for (const part of parts) for (const key of part.cells.keys()) if (!overlay.get(key)) part.cells.delete(key);
  // What the cells of the new parts held before any part claimed them, as they are now, before anything is written.
  for (const part of parts) for (const key of part.cells.keys()) if (!model.claims.has(key)) fresh.set(key, scene.blocks.get(key)?.state ?? null);
  // Cells that end as they began are left out, and parts being rebuilt first give back what they covered.
  const entries = [];
  for (const [key, state] of new Map([...model.restoresFor(planned.keys()), ...overlay])) {
    const current = scene.blocks.get(key)?.state ?? null;
    if ((current ? stateKey(current) : null) === (state ? stateKey(state) : null)) continue;
    entries.push([...key.split(',').map(Number), state]);
  }
  entries.sort((left, right) => left[1] - right[1] || left[2] - right[2] || left[0] - right[0]);

  return {
    entries,
    parts,
    /** What the call reports: each step with the blocks it wrote, and each part with the box and anchors later steps can count from. */
    summary() {
      return {
        dryRun,
        steps,
        parts: parts.map(part => ({ id: part.id, op: part.op, blocks: part.cells.size, box: part.box ? [part.box.min, part.box.max] : null, ...(Object.keys(part.refs).length ? { refs: part.refs } : {}) })),
        changes: entries.length,
      };
    },
    /** Takes the plan into the ledger once the scene holds it. */
    commit() {
      for (const [key, state] of fresh) if (!model.claims.has(key) && !model.baseline.has(key)) model.baseline.set(key, state);
      model.levels = working.levels;
      model.axes = working.axes;
      for (const { id, op, input, variables, box, refs, cells } of parts) {
        // A part keeps the state it wrote where a later step built over it, and the settled one where its block still stands.
        model.rebuild(partOf({ id, op, input, variables, box, refs, entries: [...cells].map(([key, own]) => [...key.split(',').map(Number), last.get(key) === id ? overlay.get(key) : own]) }));
      }
    },
  };
}
