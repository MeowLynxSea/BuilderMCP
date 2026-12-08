// The building information model kept for each scene: named levels and grid
// axes, and a ledger of the parts that build steps placed. A part records the
// cells and states it wrote. Where a later part builds over an earlier one the
// cell stays listed under both, and what stood before any part claimed a cell
// is remembered, so re-running or removing a part puts back exactly what it
// covered and leaves everything else, manual edits included, alone.

import { sameState, stateKey } from '../core/scene.ts';
import type { BuildScene } from '../core/scene.ts';
import type { Anchors, AnchorValue, Axis, BlockState, Box, Level, Model, Part, Refs } from './types.ts';

/** What a step planned, from which a part of the ledger is made. */
export interface PartInput {
  id: string;
  op: string;
  input: unknown;
  variables: Record<string, number>;
  box: Box | null;
  entries: [number, number, number, BlockState | null][];
  refs?: Refs;
}

/** Standard anchors every part exposes from its bounding box. */
export function anchorsOf(box: Box): Anchors {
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

const AXIS: Record<string, number | undefined> = { x: 0, y: 1, z: 2 };

/** The value of an anchor by name: whole, like center, or a component of one, like center_x. */
export function anchorValue(anchors: Anchors | undefined, name: string): AnchorValue | undefined {
  if (!anchors || !Object.hasOwn(anchors, name)) {
    const axis = AXIS[name.at(-1) ?? ''];
    const base = anchors?.[name.slice(0, -2)];
    return Array.isArray(base) && axis !== undefined ? base[axis] : undefined;
  }
  return anchors[name];
}

/**
 * A part from what one step planned. `entries` are [x, y, z, state] for every
 * cell it wrote; `refs` are further anchors the step has for later steps.
 */
export function partOf({ id, op, input, variables, box, entries, refs = {} }: PartInput): Part {
  const palette: (BlockState | null)[] = [];
  const codes = new Map<string, number>();
  const stateCodes = new Map<BlockState | null, number>();
  const cells = new Int32Array(entries.length * 3);
  const indices = new Uint32Array(entries.length);
  const at = new Map<string, number>();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const x = entry[0], y = entry[1], z = entry[2], state = entry[3];
    let code = stateCodes.get(state);
    if (code === undefined) {
      const key = state ? stateKey(state) : '__air__';
      code = codes.get(key);
      if (code === undefined) {
        code = palette.push(state) - 1;
        codes.set(key, code);
      }
      stateCodes.set(state, code);
    }
    const offset = index * 3;
    cells[offset] = x;
    cells[offset + 1] = y;
    cells[offset + 2] = z;
    indices[index] = code;
    at.set(`${x},${y},${z}`, index);
  }
  return {
    id, op, input, variables, palette, cells, indices, at, refs,
    box: entries.length ? box : null,
    anchors: entries.length ? { ...anchorsOf(box as Box), ...refs } : { ...refs },
  };
}

export function partFromCells({ id, op, input, variables, box, cellMap, resolveState, refs = {} }: Omit<PartInput, 'entries'> & {
  cellMap: Map<string, BlockState | null>;
  resolveState: (key: string, own: BlockState | null) => BlockState | null;
}): Part {
  const count = cellMap.size;
  const palette: (BlockState | null)[] = [];
  const codes = new Map<string, number>();
  const stateCodes = new Map<BlockState | null, number>();
  const cells = new Int32Array(count * 3);
  const indices = new Uint32Array(count);
  const at = new Map<string, number>();
  let index = 0;
  for (const [key, own] of cellMap) {
    const state = resolveState(key, own);
    let code = stateCodes.get(state);
    if (code === undefined) {
      const sKey = state ? stateKey(state) : '__air__';
      code = codes.get(sKey);
      if (code === undefined) {
        code = palette.push(state) - 1;
        codes.set(sKey, code);
      }
      stateCodes.set(state, code);
    }
    const first = key.indexOf(',');
    const second = key.indexOf(',', first + 1);
    const offset = index * 3;
    cells[offset] = Number(key.slice(0, first));
    cells[offset + 1] = Number(key.slice(first + 1, second));
    cells[offset + 2] = Number(key.slice(second + 1));
    indices[index] = code;
    at.set(key, index);
    index++;
  }
  return {
    id, op, input, variables, palette, cells, indices, at, refs,
    box: count ? box : null,
    anchors: count ? { ...anchorsOf(box as Box), ...refs } : { ...refs },
  };
}

/** How much of a part still stands as it was built. */
export interface Standing {
  intact: number;
  covered: number;
}

export class BimModel implements Model {
  levels = new Map<string, Level>();
  axes = new Map<string, Axis>();
  parts = new Map<string, Part>();
  claims = new Map<string, string[]>();
  baseline = new Map<string, BlockState | null>();
  #sharedClaims = false;

  copy() {
    const model = new BimModel();
    model.levels = new Map(this.levels);
    model.axes = new Map(this.axes);
    model.parts = new Map(this.parts);
    model.claims = new Map(this.claims);
    model.baseline = new Map(this.baseline);
    this.#sharedClaims = true;
    model.#sharedClaims = true;
    return model;
  }

  #mutableStack(key: string): string[] | undefined {
    const stack = this.claims.get(key);
    if (!stack || !this.#sharedClaims) return stack;
    const cloned = stack.slice();
    this.claims.set(key, cloned);
    return cloned;
  }

  /**
   * What the cells of the given parts should hold once those parts are gone,
   * worked out without touching the ledger: the part beneath, or the original
   * block. Cells that another part keeps covered are left out.
   */
  restoresFor(ids: Iterable<string>): Map<string, BlockState | null> {
    const leaving = new Set(ids);
    const restore = new Map<string, BlockState | null>();
    for (const id of leaving) {
      for (const key of this.parts.get(id)?.at.keys() ?? []) {
        const stack = this.claims.get(key) ?? [];
        // A cell another part keeps covered does not change yet.
        if (!leaving.has(stack.at(-1)!)) continue;
        const under = stack.filter(part => !leaving.has(part)).at(-1);
        if (under === undefined) restore.set(key, this.baseline.get(key) ?? null);
        else {
          const part = this.parts.get(under)!;
          restore.set(key, part.palette[part.indices[part.at.get(key)!]]);
        }
      }
    }
    return restore;
  }

  /** Remembers what cells held before any part claimed them. Call it before a run writes anything. */
  reserve(keys: Iterable<string>, read: (key: string) => BlockState | null | undefined) {
    for (const key of keys) {
      if (!this.claims.has(key) && !this.baseline.has(key)) this.baseline.set(key, read(key) ?? null);
    }
  }

  /** Forgets a part, and tells what its cells should hold once it is gone: the part beneath, or the original block. */
  release(id: string): Map<string, BlockState | null> {
    const part = this.parts.get(id);
    const restore = new Map<string, BlockState | null>();
    if (!part) return restore;
    for (const key of part.at.keys()) {
      const raw = this.claims.get(key)!;
      if (raw.length === 1 && raw[0] === id) {
        this.claims.delete(key);
        restore.set(key, this.baseline.get(key) ?? null);
        this.baseline.delete(key);
        continue;
      }
      const stack = this.#mutableStack(key)!;
      const at = stack.indexOf(id);
      if (at >= 0) stack.splice(at, 1);
      if (!stack.length) {
        this.claims.delete(key);
        restore.set(key, this.baseline.get(key) ?? null);
        this.baseline.delete(key);
      } else if (at === stack.length) {
        const under = this.parts.get(stack.at(-1)!)!;
        restore.set(key, under.palette[under.indices[under.at.get(key)!]]);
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
  rebuild(part: Part) {
    const last = this.parts.get(part.id);
    if (last) {
      for (const key of last.at.keys()) {
        const raw = this.claims.get(key)!;
        if (raw.length === 1 && raw[0] === part.id) {
          this.claims.delete(key);
          continue;
        }
        const stack = this.#mutableStack(key)!;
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
  record(part: Part) {
    this.parts.delete(part.id);
    this.parts.set(part.id, part);
    for (const key of part.at.keys()) {
      const stack = this.#mutableStack(key);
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
  standing(part: Part, scene: BuildScene): Standing {
    let intact = 0;
    let covered = 0;
    const { cells, indices, palette } = part;
    const count = indices.length;
    const blocks = scene.blocks;
    for (let index = 0; index < count; index++) {
      const offset = index * 3;
      const x = cells[offset], y = cells[offset + 1], z = cells[offset + 2];
      const current = blocks.stateAt(x, y, z);
      const expected = palette[indices[index]];
      if (expected ? current !== undefined && sameState(current, expected) : current === undefined) { intact++; continue; }
      const stack = this.claims.get(`${x},${y},${z}`);
      if (stack && stack.at(-1) !== part.id && this.parts.has(stack.at(-1)!)) covered++;
    }
    return { intact, covered };
  }
}

export function modelOf(scene: BuildScene): BimModel {
  return scene.design.model ??= new BimModel();
}

/** The model as it is written to disk. */
export function serializeModel(model: Model) {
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

export function restoreModel<T extends Model>(model: T, data: unknown) {
  const fail = notAModel;
  const list = (value: unknown): any[] => (value === undefined ? [] : Array.isArray(value) ? value : fail());
  const document: any = data && typeof data === 'object' ? data : fail();
  if ((document.levels !== undefined && !Array.isArray(document.levels)) || (document.axes !== undefined && !Array.isArray(document.axes)) ||
    (document.baseline !== undefined && !Array.isArray(document.baseline)) || (document.parts !== undefined && !Array.isArray(document.parts))) fail();
  model.levels = new Map(list(document.levels).map((level: any) => [String(level?.name), level] as [string, Level]));
  model.axes = new Map(list(document.axes).map((axis: any) => [String(axis?.label), axis] as [string, Axis]));
  model.baseline = new Map(list(document.baseline).map(([key, state]: [string, BlockState | null]) => [key, state ?? null]));
  model.parts = new Map();
  model.claims = new Map();
  for (const saved of list(document.parts)) {
    if (typeof saved?.id !== 'string' || !Array.isArray(saved.palette) || !Array.isArray(saved.cells) || !Array.isArray(saved.indices) || saved.cells.length % 3 || saved.indices.length * 3 !== saved.cells.length) fail();
    if (model.parts.has(saved.id) || saved.cells.some((n: number) => !Number.isInteger(n) || n < -2147483648 || n > 2147483647) ||
      saved.indices.some((n: number) => !Number.isInteger(n) || n < 0 || n >= saved.palette.length)) fail();
    const palette: (BlockState | null)[] = [];
    const codes = new Map<string, number>();
    const cells = Int32Array.from(saved.cells);
    const indices = Uint32Array.from(saved.indices);
    const at = new Map<string, number>();
    for (let index = 0; index * 3 < cells.length; index++) at.set(`${cells[index * 3]},${cells[index * 3 + 1]},${cells[index * 3 + 2]}`, index);
    indices.forEach((code, index) => {
      const state = saved.palette[code];
      if (state !== null && typeof state?.name !== 'string') fail();
      const key = state ? stateKey(state) : '__air__';
      if (!codes.has(key)) codes.set(key, palette.push(state) - 1);
      indices[index] = codes.get(key)!;
    });
    const refs: Refs = saved.refs ?? {};
    const box = saved.box;
    const part: Part = {
      id: saved.id, op: saved.op, input: saved.input, variables: saved.variables,
      box, refs, palette, cells, indices, at,
      anchors: box ? { ...anchorsOf(box), ...refs } : { ...refs },
    };
    model.parts.set(part.id, part);
    for (const key of at.keys()) {
      const stack = model.claims.get(key);
      if (stack) stack.push(part.id);
      else model.claims.set(key, [part.id]);
    }
  }
  return model;
}

const notAModel = (): never => {
  throw new Error('The model document is not one get_model exported.');
};
