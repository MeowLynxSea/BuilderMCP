// The building information model kept for each scene: named levels and grid
// axes, and a ledger of the parts that build steps placed. A part records the
// cells and states it wrote. Where a later part builds over an earlier one the
// cell stays listed under both, and what stood before any part claimed a cell
// is remembered, so re-running or removing a part puts back exactly what it
// covered and leaves everything else, manual edits included, alone.

import { sameState, stateKey } from '../core/scene.ts';
import type { BuildScene } from '../core/scene.ts';
import type { Anchors, AnchorValue, ArchitecturalAsset, AssetTier, AssetTransform, Axis, BlockState, Box, Level, Model, Part, Refs, Variables } from './types.ts';

/** What a step planned, from which a part of the ledger is made. */
export interface PartInput {
  id: string;
  op: string;
  tier?: AssetTier;
  assetId?: string;
  parent?: string;
  children?: string[];
  transform?: AssetTransform;
  params?: Record<string, unknown>;
  materialMap?: Record<string, string>;
  seed?: number;
  worldSeed?: string;
  definition?: ArchitecturalAsset;
  input: unknown;
  variables: Variables;
  box: Box | null;
  entries: [number, number, number, BlockState | null][];
  refs?: Refs;
  /** Keeps the box of a part that wrote no blocks of its own, such as a clear. */
  keepBox?: boolean;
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
export function partOf({ id, op, tier, assetId, parent, children, transform, params, materialMap, seed, worldSeed, definition, input, variables, box, entries, refs = {}, keepBox }: PartInput): Part {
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
  const hasContent = entries.length > 0 || Boolean(children?.length);
  const effectiveBox = hasContent || keepBox ? box : null;
  return {
    id, op,
    ...(tier ? { tier } : {}),
    ...(assetId ? { assetId } : {}),
    ...(parent ? { parent } : {}),
    ...(children?.length ? { children: [...children] } : {}),
    ...(transform ? { transform } : {}),
    ...(params ? { params } : {}),
    ...(materialMap ? { materialMap } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(worldSeed !== undefined ? { worldSeed } : {}),
    ...(definition ? { definition } : {}),
    input, variables, palette, cells, indices, at, refs,
    box: effectiveBox,
    anchors: effectiveBox ? { ...anchorsOf(effectiveBox), ...refs } : { ...refs },
  };
}

export function partFromCells({ id, op, tier, assetId, parent, children, transform, params, materialMap, seed, worldSeed, definition, input, variables, box, cellMap, resolveState, refs = {}, keepBox }: Omit<PartInput, 'entries'> & {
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
  const hasContent = count > 0 || Boolean(children?.length);
  const effectiveBox = hasContent || keepBox ? box : null;
  return {
    id, op,
    ...(tier ? { tier } : {}),
    ...(assetId ? { assetId } : {}),
    ...(parent ? { parent } : {}),
    ...(children?.length ? { children: [...children] } : {}),
    ...(transform ? { transform } : {}),
    ...(params ? { params } : {}),
    ...(materialMap ? { materialMap } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(worldSeed !== undefined ? { worldSeed } : {}),
    ...(definition ? { definition } : {}),
    input, variables, palette, cells, indices, at, refs,
    box: effectiveBox,
    anchors: effectiveBox ? { ...anchorsOf(effectiveBox), ...refs } : { ...refs },
  };
}

/**
 * The box a part covers: the cells it owns, and the parts it holds. A part that
 * was moved or resized leaves the parts above it measuring something else, so
 * their boxes are worked out again from what they hold now.
 */
function boxOfPart(part: Part, model: Model): Box | null {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let any = false;
  for (const key of part.at.keys()) {
    const first = key.indexOf(',');
    const second = key.indexOf(',', first + 1);
    const x = Number(key.slice(0, first));
    const y = Number(key.slice(first + 1, second));
    const z = Number(key.slice(second + 1));
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
    any = true;
  }
  for (const childId of part.children ?? []) {
    const child = model.parts.get(childId);
    if (!child?.box) continue;
    for (let axis = 0; axis < 3; axis++) {
      if (child.box.min[axis] < min[axis]) min[axis] = child.box.min[axis];
      if (child.box.max[axis] > max[axis]) max[axis] = child.box.max[axis];
    }
    any = true;
  }
  if (!any) return null;
  return { min, max, size: min.map((value, axis) => max[axis] - value + 1) };
}

/** Brings the box and the anchors of the parts that hold a part back in line with it. */
export function refreshAncestorBoxes(model: Model, id: string): void {
  let current: Part | undefined = model.parts.get(id);
  while (current?.parent) {
    const parent = model.parts.get(current.parent);
    if (!parent) return;
    const box = boxOfPart(parent, model);
    model.parts.set(parent.id, {
      ...parent,
      box,
      anchors: box ? { ...anchorsOf(box), ...parent.refs } : { ...parent.refs },
    });
    current = parent;
  }
}

/** How many parts hold a part: the root is 0, its children 1, and so on. */
function depthOf(model: Model, id: string): number {
  let depth = 0;
  let current = model.parts.get(id);
  while (current?.parent) {
    depth++;
    current = model.parts.get(current.parent);
    if (depth > 64) break;
  }
  return depth;
}

/** Remeasures the given parts once each, deepest first. */
export function refreshBoxes(model: Model, ids: ReadonlySet<string>): string[] {
  const ordered = [...ids].sort((a, b) => depthOf(model, b) - depthOf(model, a));
  for (const id of ordered) {
    const part = model.parts.get(id);
    if (!part) continue;
    const box = boxOfPart(part, model);
    model.parts.set(part.id, {
      ...part,
      box,
      anchors: box ? { ...anchorsOf(box), ...part.refs } : { ...part.refs },
    });
  }
  return ordered;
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

  /** Returns id followed by all recursive child part IDs in this model. */
  descendantIds(id: string): string[] {
    const result: string[] = [];
    const seen = new Set<string>();
    const visit = (current: string) => {
      if (seen.has(current)) return;
      const part = this.parts.get(current);
      if (!part) return;
      seen.add(current);
      result.push(current);
      if (part.children?.length) {
        for (const child of part.children) visit(child);
      }
    };
    visit(id);
    return result;
  }

  /** Total unique cells owned by a part and all of its descendants. */
  totalBlocks(part: Part): number {
    if (!part.children?.length) return part.at.size;
    const keys = new Set<string>();
    for (const id of this.descendantIds(part.id)) {
      const node = this.parts.get(id);
      if (node) for (const key of node.at.keys()) keys.add(key);
    }
    return keys.size;
  }

  /**
   * What the cells of the given parts (and any nested children) should hold once
   * those parts are gone, worked out without touching the ledger: the part beneath,
   * or the original block. Cells that another part keeps covered are left out.
   */
  restoresFor(ids: Iterable<string>): Map<string, BlockState | null> {
    const leaving = new Set<string>();
    for (const id of ids) {
      if (this.parts.has(id)) {
        for (const desc of this.descendantIds(id)) leaving.add(desc);
      } else {
        leaving.add(id);
      }
    }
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

  /** Forgets a part and any nested children, and tells what their cells should hold once gone. */
  release(id: string): Map<string, BlockState | null> {
    const root = this.parts.get(id);
    const restore = new Map<string, BlockState | null>();
    if (!root) return restore;
    const leaving = new Set(this.descendantIds(id));
    const keys = new Set<string>();
    for (const partId of leaving) {
      const node = this.parts.get(partId);
      if (node) for (const key of node.at.keys()) keys.add(key);
    }
    for (const key of keys) {
      const raw = this.claims.get(key);
      if (!raw) continue;
      const topLeaving = leaving.has(raw.at(-1)!);
      const remaining = raw.filter(owner => !leaving.has(owner));
      if (!remaining.length) {
        this.claims.delete(key);
        if (topLeaving) restore.set(key, this.baseline.get(key) ?? null);
        this.baseline.delete(key);
      } else {
        this.claims.set(key, remaining);
        if (topLeaving) {
          const under = this.parts.get(remaining.at(-1)!)!;
          restore.set(key, under.palette[under.indices[under.at.get(key)!]]);
        }
      }
    }
    if (root.parent && !leaving.has(root.parent)) {
      const parentPart = this.parts.get(root.parent);
      if (parentPart?.children?.includes(id)) {
        this.parts.set(root.parent, { ...parentPart, children: parentPart.children.filter(child => child !== id) });
      }
    }
    for (const partId of leaving) this.parts.delete(partId);
    return restore;
  }

  /**
   * Stores a part built again in the place of its last run (including any old
   * descendants if it was a container). Its earlier run leaves the claim stacks,
   * so what stood before the first run is still what a removal puts back.
   */
  rebuild(part: Part) {
    this.rebuildBatch([part.id], [part]);
  }

  /**
   * Replaces one or more existing part subtrees with freshly built parts while
   * preserving baseline.
   *
   * A part that is built again keeps the place it had: it stays under the parts
   * that were written over it, and it keeps its place in the ledger, so the
   * order of the claims survives a save and a reopen as well.
   */
  rebuildBatch(replacedRoots: Iterable<string>, nextParts: Part[]) {
    const oldKeys = new Set<string>();
    const removing = new Set<string>();
    for (const id of replacedRoots) {
      if (this.parts.has(id)) {
        for (const desc of this.descendantIds(id)) removing.add(desc);
      }
    }
    for (const part of nextParts) {
      if (this.parts.has(part.id)) {
        for (const desc of this.descendantIds(part.id)) removing.add(desc);
      }
    }
    if (!removing.size) {
      for (const part of nextParts) this.record(part);
      return;
    }
    for (const id of removing) {
      for (const key of this.parts.get(id)?.at.keys() ?? []) oldKeys.add(key);
    }
    const nextOwners = new Map<string, string[]>();
    for (const part of nextParts) for (const key of part.at.keys()) {
      const owners = nextOwners.get(key);
      if (owners) owners.push(part.id);
      else nextOwners.set(key, [part.id]);
    }
    // The parts that are built again keep their place in the ledger; the parts
    // that are gone leave it.
    const replaced = new Set(nextParts.map(part => part.id));
    for (const id of removing) {
      if (!replaced.has(id)) this.parts.delete(id);
    }
    for (const part of nextParts) this.parts.set(part.id, part);
    // The order the parts were built in: a part that is built again keeps the
    // place it had, and a part that is new comes last.
    const positions = new Map<string, number>();
    let position = 0;
    for (const id of this.parts.keys()) positions.set(id, position++);
    const affected = new Set(oldKeys);
    for (const key of nextOwners.keys()) affected.add(key);
    for (const key of affected) {
      const stack = (this.claims.get(key) ?? []).filter(id => !removing.has(id));
      stack.push(...nextOwners.get(key) ?? []);
      if (!stack.length) { this.claims.delete(key); continue; }
      this.claims.set(key, stack.sort((a, b) => positions.get(a)! - positions.get(b)!));
    }
    // A cell the new run no longer covers is back where it began, and need not be remembered.
    for (const key of oldKeys) if (!this.claims.has(key)) this.baseline.delete(key);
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
    const blocks = scene.blocks;
    if (!part.children?.length) {
      let intact = 0;
      let covered = 0;
      const { cells, indices, palette } = part;
      const count = indices.length;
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
    const subtree = new Set(this.descendantIds(part.id));
    const uniqueCells = new Map<string, [number, number, number]>();
    for (const id of subtree) {
      const node = this.parts.get(id);
      if (!node) continue;
      const { cells, indices } = node;
      for (let index = 0; index < indices.length; index++) {
        const offset = index * 3;
        const x = cells[offset], y = cells[offset + 1], z = cells[offset + 2];
        const key = `${x},${y},${z}`;
        if (!uniqueCells.has(key)) uniqueCells.set(key, [x, y, z]);
      }
    }
    let intact = 0;
    let covered = 0;
    for (const [key, [x, y, z]] of uniqueCells) {
      const stack = this.claims.get(key) ?? [];
      let expectedOwner: string | undefined;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (subtree.has(stack[i])) { expectedOwner = stack[i]; break; }
      }
      if (!expectedOwner) continue;
      const ownerPart = this.parts.get(expectedOwner)!;
      const idx = ownerPart.at.get(key)!;
      const expected = ownerPart.palette[ownerPart.indices[idx]];
      const current = blocks.stateAt(x, y, z);
      if (expected ? current !== undefined && sameState(current, expected) : current === undefined) { intact++; continue; }
      const top = stack.at(-1);
      if (top && !subtree.has(top) && this.parts.has(top)) covered++;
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
      id: part.id, op: part.op,
      ...(part.tier && part.tier !== 'primitive' ? { tier: part.tier } : {}),
      ...(part.assetId ? { assetId: part.assetId } : {}),
      ...(part.parent ? { parent: part.parent } : {}),
      ...(part.children?.length ? { children: [...part.children] } : {}),
      ...(part.transform ? { transform: part.transform } : {}),
      ...(part.params ? { params: part.params } : {}),
      ...(part.materialMap ? { materialMap: part.materialMap } : {}),
      ...(part.seed !== undefined ? { seed: part.seed } : {}),
      ...(part.worldSeed !== undefined ? { worldSeed: part.worldSeed } : {}),
      ...(part.definition ? { definition: part.definition } : {}),
      input: part.input, variables: part.variables, box: part.box, refs: part.refs,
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
    if (saved.tier !== undefined && !['primitive', 'component', 'assembly'].includes(saved.tier)) fail();
    if (saved.assetId !== undefined && typeof saved.assetId !== 'string') fail();
    if (saved.parent !== undefined && typeof saved.parent !== 'string') fail();
    if (saved.children !== undefined && (!Array.isArray(saved.children) || saved.children.some((c: unknown) => typeof c !== 'string'))) fail();
    if (saved.seed !== undefined && !Number.isInteger(saved.seed)) fail();
    if (saved.worldSeed !== undefined && typeof saved.worldSeed !== 'string') fail();
    if (saved.definition !== undefined && (!saved.definition || typeof saved.definition !== 'object' || Array.isArray(saved.definition))) fail();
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
      id: saved.id, op: saved.op,
      ...(saved.tier ? { tier: saved.tier } : {}),
      ...(saved.assetId ? { assetId: saved.assetId } : {}),
      ...(saved.parent ? { parent: saved.parent } : {}),
      ...(saved.children?.length ? { children: [...saved.children] } : {}),
      ...(saved.transform ? { transform: saved.transform } : {}),
      ...(saved.params ? { params: saved.params } : {}),
      ...(saved.materialMap ? { materialMap: saved.materialMap } : {}),
      ...(saved.seed !== undefined ? { seed: saved.seed } : {}),
      ...(saved.worldSeed !== undefined ? { worldSeed: saved.worldSeed } : {}),
      ...(saved.definition ? { definition: saved.definition as ArchitecturalAsset } : {}),
      input: saved.input, variables: saved.variables,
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
