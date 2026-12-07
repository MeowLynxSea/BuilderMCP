// The building information model kept for each scene: named levels and grid
// axes, and a ledger of the parts that build steps placed. A part records the
// cells and states it wrote. Where a later part builds over an earlier one the
// cell stays listed under both, and what stood before any part claimed a cell
// is remembered, so re-running or removing a part puts back exactly what it
// covered and leaves everything else, manual edits included, alone.

import { stateKey } from '../core/scene.ts';

/** Standard anchors every part exposes from its bounding box. */
export function anchorsOf(box) {
  const [min, max] = [box.min, box.max];
  const size = min.map((value, axis) => max[axis] - value + 1);
  const center = min.map((value, axis) => Math.floor((value + max[axis]) / 2));
  return {
    min: [...min], max: [...max], size,
    center: [center[0], min[1], center[2]], mid: center, top_center: [center[0], max[1], center[2]],
    bottom_y: min[1], top_y: max[1], width: size[0], height: size[1], depth: size[2],
    min_xz: [min[0], min[2]], max_xz: [max[0], max[2]], center_xz: [center[0], center[2]],
  };
}

/** The value of an anchor by name: whole, like center, or a component of one, like center_x. */
export function anchorValue(anchors, name) {
  if (!anchors || !Object.hasOwn(anchors, name)) {
    const axis = { x: 0, y: 1, z: 2 }[name.at(-1)];
    const base = anchors?.[name.slice(0, -2)];
    return Array.isArray(base) ? base[axis] : undefined;
  }
  return anchors[name];
}

/**
 * A part from what one step planned. `entries` are [x, y, z, state] for every
 * cell it wrote; `refs` are further anchors the step has for later steps.
 */
export function partOf({ id, op, input, variables, box, entries, refs = {} }) {
  const palette = [];
  const codes = new Map();
  const cells = new Int32Array(entries.length * 3);
  const indices = new Uint32Array(entries.length);
  const at = new Map();
  entries.forEach(([x, y, z, state], index) => {
    const key = stateKey(state);
    if (!codes.has(key)) codes.set(key, palette.push(state) - 1);
    cells.set([x, y, z], index * 3);
    indices[index] = codes.get(key);
    at.set(`${x},${y},${z}`, index);
  });
  return {
    id, op, input, variables, palette, cells, indices, at, refs,
    box: entries.length ? box : null,
    anchors: entries.length ? { ...anchorsOf(box), ...refs } : { ...refs },
  };
}

export class BimModel {
  constructor() {
    this.levels = new Map();
    this.axes = new Map();
    this.parts = new Map();
    this.claims = new Map();
    this.baseline = new Map();
  }

  /**
   * What the cells of the given parts should hold once those parts are gone,
   * worked out without touching the ledger: the part beneath, or the original
   * block. Cells that another part keeps covered are left out.
   */
  restoresFor(ids) {
    const leaving = new Set(ids);
    const restore = new Map();
    for (const id of leaving) {
      for (const key of this.parts.get(id)?.at.keys() ?? []) {
        const stack = this.claims.get(key) ?? [];
        // A cell another part keeps covered does not change yet.
        if (!leaving.has(stack.at(-1))) continue;
        const under = stack.filter(part => !leaving.has(part)).at(-1);
        if (under === undefined) restore.set(key, this.baseline.get(key) ?? null);
        else { const part = this.parts.get(under); restore.set(key, part.palette[part.indices[part.at.get(key)]]); }
      }
    }
    return restore;
  }

  /** Remembers what cells held before any part claimed them. Call it before a run writes anything. */
  reserve(keys, read) {
    for (const key of keys) {
      if (!this.claims.has(key) && !this.baseline.has(key)) this.baseline.set(key, read(key) ?? null);
    }
  }

  /** Forgets a part, and tells what its cells should hold once it is gone: the part beneath, or the original block. */
  release(id) {
    const part = this.parts.get(id);
    const restore = new Map();
    if (!part) return restore;
    for (const key of part.at.keys()) {
      const stack = this.claims.get(key);
      const at = stack.indexOf(id);
      if (at >= 0) stack.splice(at, 1);
      if (!stack.length) {
        this.claims.delete(key);
        restore.set(key, this.baseline.get(key) ?? null);
        this.baseline.delete(key);
      } else if (at === stack.length) {
        const under = this.parts.get(stack.at(-1));
        restore.set(key, under.palette[under.indices[under.at.get(key)]]);
      }
    }
    this.parts.delete(id);
    return restore;
  }

  /**
   * Stores a part built again in the place of its last run. Its earlier run
   * leaves the claim stacks, so what stood before the first run is still what
   * a removal puts back.
   */
  rebuild(part) {
    const last = this.parts.get(part.id);
    if (last) {
      for (const key of last.at.keys()) {
        const stack = this.claims.get(key);
        const at = stack.indexOf(part.id);
        if (at >= 0) stack.splice(at, 1);
        if (!stack.length) this.claims.delete(key);
      }
      this.parts.delete(part.id);
    }
    this.record(part);
    // A cell the new run no longer covers is back where it began, and need not be remembered.
    if (last) for (const key of last.at.keys()) if (!this.claims.has(key)) this.baseline.delete(key);
  }

  /** Stores a part as the last writer of its cells. Cells it takes over stay listed under the part beneath. */
  record(part) {
    this.parts.delete(part.id);
    this.parts.set(part.id, part);
    for (const key of part.at.keys()) {
      const stack = this.claims.get(key);
      if (!stack) { this.claims.set(key, [part.id]); continue; }
      const at = stack.indexOf(part.id);
      if (at >= 0) stack.splice(at, 1);
      stack.push(part.id);
    }
  }

  /**
   * How much of a part still stands as it was built: the cells that hold the
   * state it wrote, and those a later part has built over. The rest has been
   * edited since, by hand or by a step without an id.
   */
  standing(part, scene) {
    let intact = 0;
    let covered = 0;
    for (const [key, index] of part.at) {
      const block = scene.blocks.get(key);
      if (block && stateKey(block.state) === stateKey(part.palette[part.indices[index]])) { intact++; continue; }
      const stack = this.claims.get(key);
      if (stack && stack.at(-1) !== part.id && this.parts.has(stack.at(-1))) covered++;
    }
    return { intact, covered };
  }
}

const models = new WeakMap();

/** The model of a scene, created on first use and dropped when the scene is loaded anew. */
export function modelOf(scene) {
  let model = models.get(scene);
  if (!model) {
    model = new BimModel();
    models.set(scene, model);
    if (typeof scene.onChange === 'function') scene.onChange(change => { if (change.reset) models.delete(scene); });
  }
  return model;
}

/** Drops the model of a scene once its blocks are replaced wholesale, as when a project loads. */
export function forgetModel(scene) {
  models.delete(scene);
}

export function serializeModel(model) {
  return {
    levels: [...model.levels.values()],
    axes: [...model.axes.values()],
    baseline: [...model.baseline].map(([key, state]) => [key, state]),
    parts: [...model.parts.values()].map(part => ({
      id: part.id, op: part.op, input: part.input, variables: part.variables, box: part.box, refs: part.refs,
      palette: part.palette, cells: Array.from(part.cells), indices: Array.from(part.indices),
    })),
  };
}

export function restoreModel(model, data) {
  const fail = notAModel;
  const list = (value) => (value === undefined ? [] : Array.isArray(value) ? value : fail());
  const document = data && typeof data === 'object' ? data : fail();
  if ((document.levels !== undefined && !Array.isArray(document.levels)) || (document.axes !== undefined && !Array.isArray(document.axes)) ||
    (document.baseline !== undefined && !Array.isArray(document.baseline)) || (document.parts !== undefined && !Array.isArray(document.parts))) fail();
  model.levels = new Map(list(document.levels).map(level => [String(level?.name), level]));
  model.axes = new Map(list(document.axes).map(axis => [String(axis?.label), axis]));
  model.baseline = new Map(list(document.baseline).map(([key, state]) => [key, state ?? null]));
  model.parts = new Map();
  model.claims = new Map();
  for (const saved of list(document.parts)) {
    if (typeof saved?.id !== 'string' || !Array.isArray(saved.palette) || !Array.isArray(saved.cells) || !Array.isArray(saved.indices) || saved.cells.length % 3 || saved.indices.length * 3 !== saved.cells.length) fail();
    const palette = [];
    const codes = new Map();
    const cells = Int32Array.from(saved.cells);
    const indices = Uint32Array.from(saved.indices);
    const at = new Map();
    for (let index = 0; index * 3 < cells.length; index++) at.set(`${cells[index * 3]},${cells[index * 3 + 1]},${cells[index * 3 + 2]}`, index);
    indices.forEach((code, index) => {
      const key = stateKey(saved.palette[code]);
      if (!codes.has(key)) codes.set(key, palette.push(saved.palette[code]) - 1);
      indices[index] = codes.get(key);
    });
    const part = { id: saved.id, op: saved.op, input: saved.input, variables: saved.variables, box: saved.box, refs: saved.refs ?? {}, palette, cells, indices, at };
    part.anchors = part.box ? { ...anchorsOf(part.box), ...part.refs } : { ...part.refs };
    model.parts.set(part.id, part);
    for (const key of at.keys()) {
      const stack = model.claims.get(key);
      if (stack) stack.push(part.id);
      else model.claims.set(key, [part.id]);
    }
  }
  return model;
}

const notAModel = () => {
  throw new Error('The model document is not one get_model exported.');
};
