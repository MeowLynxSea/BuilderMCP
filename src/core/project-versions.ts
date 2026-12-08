import { serializeModel } from '../bim/model.ts';
import { CHUNK_SIZE, chunkOrigin } from './block-store.ts';
import type { BlockStore } from './block-store.ts';
import { sameBlockData } from './scene.ts';
import type { Block, BuildScene, ProjectMetadata, SceneDesign } from './scene.ts';

export interface Workspace extends ProjectMetadata {
  blocks: BlockStore;
  design: SceneDesign;
}

export type ReviewChoice = 'source' | 'target' | 'clean';
export interface MergeRecord {
  source: number;
  base: number;
  decisions: [string, ReviewChoice][];
}

export interface VersionSnapshot extends Workspace {
  id: number;
  message: string;
  date: number;
  parents: readonly number[];
  merge?: MergeRecord;
}

const designKeys = ['name', 'dataVersion', 'seed', 'model', 'sitePlan', 'procedures', 'assets'] as const;
export type DesignKey = typeof designKeys[number];
type Sides = { base: Workspace; target: Workspace; source: Workspace };
export type Difference =
  | { id: string; kind: 'blocks'; section: string; added: number; removed: number; changed: number; conflicts: number }
  | { id: DesignKey; kind: 'design'; base: unknown; target: unknown; source: unknown; conflicts: number };
export interface VersionReview {
  rows: Difference[];
  base: VersionSnapshot;
  target: VersionSnapshot;
  source: VersionSnapshot;
  sourceBranch: string;
}

export function versionLabel(value: unknown, max: number) {
  if (typeof value !== 'string' || value.length > max || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`请填写 1 至 ${max} 个字符，且不含换行或控制字符。`);
  }
  return value.trim();
}

function capture(scene: BuildScene): Workspace {
  return { name: scene.name, dataVersion: scene.dataVersion, seed: scene.seed, blocks: scene.blocks.copy(), design: { ...scene.design } };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => sameValue(value, b[i]));
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter(key => left[key] !== undefined);
  return keys.length === Object.values(right).filter(value => value !== undefined).length &&
    keys.every(key => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

function sameBlock(a?: Block, b?: Block) { return a && b ? sameBlockData(a, b) : a === b; }

export function* sectionDifferences({ base, target, source }: Sides, key: string) {
  const b = base.blocks.section(key), t = target.blocks.section(key), s = source.blocks.section(key);
  if (s === b || s === t) return;
  const [ox, oy, oz] = chunkOrigin(key);
  for (let y = oy; y < oy + CHUNK_SIZE; y++) {
    for (let z = oz; z < oz + CHUNK_SIZE; z++) {
      for (let x = ox; x < ox + CHUNK_SIZE; x++) {
        const incoming = s && source.blocks.at(x, y, z, s);
        const old = b && base.blocks.at(x, y, z, b);
        if (sameBlock(incoming, old)) continue;
        const current = t === b ? old : t && target.blocks.at(x, y, z, t);
        if (!sameBlock(incoming, current)) yield { pos: [x, y, z], base: old, target: current, source: incoming, conflict: !sameBlock(old, current) };
      }
    }
  }
}

async function differences(sides: Sides) {
  const { base, target, source } = sides;
  const rows: Difference[] = [];
  for (const id of designKeys) {
    const read = (workspace: Workspace) => id === 'name' || id === 'dataVersion' || id === 'seed' ? workspace[id] : workspace.design[id];
    const incoming = read(source), old = read(base), current = read(target);
    if (incoming === old || incoming === current) continue;
    const value = (original: typeof incoming) => id === 'model' && original ? serializeModel(original as NonNullable<SceneDesign['model']>) : original;
    const next = value(incoming), before = value(old), now = current === old ? before : value(current);
    if (sameValue(next, before) || sameValue(next, now)) continue;
    rows.push({ id, kind: 'design', base: before, target: now, source: next, conflicts: Number(!sameValue(before, now)) });
  }
  let deadline = performance.now() + 12;
  for (const key of new Set([...base.blocks.sectionKeys(), ...source.blocks.sectionKeys()])) {
    let added = 0, removed = 0, changed = 0, conflicts = 0;
    for (const cell of sectionDifferences(sides, key)) {
      if (!cell.target) added++;
      else if (!cell.source) removed++;
      else changed++;
      if (cell.conflict) conflicts++;
    }
    if (added || removed || changed) rows.push({ id: `blocks:${key}`, kind: 'blocks', section: key, added, removed, changed, conflicts });
    if (performance.now() >= deadline) {
      await new Promise(resolve => setTimeout(resolve, 0));
      deadline = performance.now() + 12;
    }
  }
  return rows;
}

export async function compareWorkspaces(before: Workspace, after: Workspace) {
  const sides = { base: before, target: before, source: after };
  return { ...sides, rows: await differences(sides) };
}

export function workingVersion(scene: BuildScene) { return capture(scene); }

export class ProjectVersions {
  #reviews = new WeakMap<VersionReview, number>();
  #generation = 0;

  #commits: VersionSnapshot[];
  #heads: Map<string, number>;
  #branch: string;
  #cleanRevision: number;

  constructor(commits: VersionSnapshot[], heads: Map<string, number>, branch: string, cleanRevision: number) {
    this.#commits = commits;
    this.#heads = heads;
    this.#branch = branch;
    this.#cleanRevision = cleanRevision;
  }

  get snapshots(): readonly VersionSnapshot[] { return this.#commits; }
  get branches(): ReadonlyMap<string, number> { return this.#heads; }
  get currentBranch() { return this.#branch; }
  get head() { return this.snapshotAt(this.#heads.get(this.#branch)!); }
  get generation() { return this.#generation; }
  get headRevision() { return this.#cleanRevision; }

  snapshotAt(id: number) {
    const snapshot = this.#commits[id - 1];
    if (!snapshot) throw new Error('快照不存在。');
    return snapshot;
  }

  isClean(scene: BuildScene) { return scene.revision === this.#cleanRevision; }

  static saveSnapshot(scene: BuildScene, text: string) {
    scene.assertIdle();
    const message = versionLabel(text, 120);
    const repo = scene.versions;
    if (repo?.isClean(scene)) throw new Error('当前分支没有待建立快照的修改。');
    if (repo) {
      const commit = repo.#append(capture(scene), message, [repo.head.id]);
      repo.#cleanRevision = scene.revision;
      return commit;
    }
    const root: VersionSnapshot = { ...capture(scene), id: 1, parents: [], message, date: Date.now() };
    scene.versions = new ProjectVersions([root], new Map([['主分支', 1]]), '主分支', scene.revision);
    return root;
  }

  createBranch(text: string, snapshot: number) {
    const name = versionLabel(text, 60);
    if (this.#heads.has(name)) throw new Error('分支名称已存在。');
    this.snapshotAt(snapshot);
    this.#heads.set(name, snapshot);
    this.#generation++;
  }

  checkout(scene: BuildScene, branch: string) {
    this.#requireClean(scene);
    if (branch === this.#branch) return;
    const id = this.#heads.get(branch);
    if (id === undefined) throw new Error('分支不存在。');
    scene.restoreWorkspace(this.snapshotAt(id));
    this.#branch = branch;
    this.#cleanRevision = scene.revision;
    this.#generation++;
    scene.notify({ reset: true });
  }

  #append(workspace: Workspace, message: string, parents: number[], merge?: MergeRecord) {
    const commit = { ...workspace, message, parents, merge, id: this.#commits.length + 1, date: Date.now() };
    this.#commits.push(commit);
    this.#heads.set(this.#branch, commit.id);
    this.#generation++;
    return commit;
  }

  #requireClean(scene: BuildScene) {
    scene.assertIdle();
    if (scene.versions !== this || !this.isClean(scene)) throw new Error('请先为当前分支的修改建立快照。');
  }

  #ancestors(id: number) {
    const found = new Set<number>();
    const pending = [id];
    while (pending.length) {
      const next = pending.pop()!;
      if (found.has(next)) continue;
      found.add(next);
      pending.push(...this.snapshotAt(next).parents);
    }
    return found;
  }

  async reviewMerge(scene: BuildScene, sourceBranch: string) {
    this.#requireClean(scene);
    const id = this.#heads.get(sourceBranch);
    if (id === undefined || sourceBranch === this.#branch) throw new Error('请选择另一个分支。');
    const source = this.snapshotAt(id), target = this.head;
    const targetAncestors = this.#ancestors(target.id);
    if (targetAncestors.has(source.id)) throw new Error('当前分支已包含来源快照。');
    const common = [...this.#ancestors(source.id)].filter(candidate => targetAncestors.has(candidate)).sort((a, b) => b - a);
    const base = this.snapshotAt(common[0]);
    const covered = this.#ancestors(base.id);
    if (common.some(candidate => !covered.has(candidate))) throw new Error('这两个分支有多个共同合并祖先，无法安全确定比较基准。');
    const generation = this.#generation;
    const sides = { base, target, source };
    const retained = new Set<string>();
    for (let node = target; node.id > base.id && node.parents.length; node = this.snapshotAt(node.parents[0])) {
      if (node.merge?.source !== source.id) continue;
      for (const [key, choice] of node.merge.decisions) if (choice === 'target') retained.add(key);
    }
    const rows = (await differences(sides)).filter(row => !retained.has(row.id));
    this.#requireClean(scene);
    if (generation !== this.#generation) throw new Error('分支已变化，请重新审查。');
    const review = { ...sides, sourceBranch, rows };
    this.#reviews.set(review, generation);
    return review;
  }

  async merge(scene: BuildScene, review: VersionReview, choices: ReadonlyMap<string, ReviewChoice>) {
    const check = () => {
      this.#requireClean(scene);
      if (this.#reviews.get(review) !== this.#generation) throw new Error('审查已过期，请重新生成合并审查。');
    };
    check();
    const { rows, base, source, target } = review;
    const decisions = rows.flatMap(({ id, kind, conflicts }): [string, ReviewChoice][] => {
      const choice = choices.get(id);
      if (choice === undefined) return [];
      if (choice !== 'source' && choice !== 'target' && !(choice === 'clean' && kind === 'blocks' && conflicts)) {
        throw new Error('存在无效的审批决定。');
      }
      return [[id, choice]];
    });
    const approved = new Map(decisions);
    if (approved.size !== choices.size) throw new Error('审批包含已不存在的差异。');
    if (rows.length && !decisions.length) throw new Error('请至少处理一项差异。');
    const complete = decisions.length === rows.length && !decisions.some(([, choice]) => choice === 'clean');
    if (!complete && !decisions.some(([, choice]) => choice !== 'target')) throw new Error('局部合并需要纳入至少一项来源改动。');
    const result = { ...target, blocks: target.blocks.copy(), design: { ...target.design } };
    let deadline = performance.now() + 12;
    for (const row of rows) {
      const choice = approved.get(row.id);
      if (!choice || choice === 'target') continue;
      if (row.kind === 'blocks') {
        for (const cell of sectionDifferences(review, row.section)) {
          if (choice === 'source' || !cell.conflict) result.blocks.write(cell.pos, cell.source ?? null);
        }
      } else if (choice === 'source') {
        const { id } = row;
        if (id === 'name') result.name = source.name;
        else if (id === 'dataVersion') result.dataVersion = source.dataVersion;
        else if (id === 'seed') result.seed = source.seed;
        else Object.assign(result.design, { [id]: source.design[id] });
      }
      if (performance.now() >= deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        deadline = performance.now() + 12;
      }
    }
    check();
    if (result.blocks.size > Math.max(scene.blocks.size, scene.blockLimit)) throw new Error('合并将超过项目的方块数量上限。');
    scene.restoreWorkspace(result);
    const snapshot = this.#append({ name: result.name, dataVersion: result.dataVersion, seed: result.seed, blocks: result.blocks, design: result.design },
      `${complete ? '合并' : '局部合并'} ${review.sourceBranch}`, complete ? [target.id, source.id] : [target.id],
      { source: source.id, base: base.id, decisions });
    this.#cleanRevision = scene.revision;
    scene.notify({ reset: true });
    return snapshot;
  }
}
