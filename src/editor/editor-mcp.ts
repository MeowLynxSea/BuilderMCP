import { boundsOf, boxBetween, point, sameState, stateOf, validateStateProperties } from '../core/scene.ts';
import type { BlockState, BuildScene, Project } from '../core/scene.ts';
import { compareWorkspaces, ProjectVersions, sectionDifferences, workingVersion } from '../core/project-versions.ts';
import type { ReviewChoice, VersionReview, VersionSnapshot } from '../core/project-versions.ts';
import { blockEntityOf } from '../core/block-entities.ts';
import { analyze } from '../bim/analyze.ts';
import {
  ASSET_ID_PATTERN,
  captureVoxelAsset,
  createAssetRegistry,
  deleteProjectAsset,
  parseAsset,
  projectAssetsOf,
  saveProjectAsset,
  summarizeAsset,
  voxelAssetFromProject,
} from '../bim/assets.ts';
import { BUILTIN_ASSETS } from '../bim/library/builtins.ts';
import { BimModel, modelOf, restoreModel, serializeModel } from '../bim/model.ts';
import type { ArchitecturalAsset, AssetFormat, AssetKind, AssetSource, AssetTier, Facing, MirrorMode, Model, Part } from '../bim/types.ts';
import { planPartUpdate, planPrimitiveUpdate, planProcedure } from '../bim/procedure.ts';
import { clearSitePlan, replaceSitePlan, sitePlanOf } from '../bim/site-plan.ts';
import { random } from '../bim/math.ts';
import { OPS, catalog as stepCatalog, hierarchy as buildHierarchy, section as buildSection, sections as buildSections } from '../bim/ops/index.ts';
import { parseFacing } from '../bim/transform.ts';
import type { BlockCatalog } from '../packs/resource-pack.ts';
import specification from '../mcp-tools.json' with { type: 'json' };
import limitSettings from '../mcp-limits.json' with { type: 'json' };

/**
 * The arguments an MCP tool receives. Their shape is decided by the JSON schema in
 * `mcp-tools.json`, so every handler checks the fields it reads at runtime.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type McpArgs = any;

/** How much of the editor an MCP client may touch. */
export type McpAccess = 'disabled' | 'read_only' | 'read_write';

/** The ceilings the MCP server enforces on every call. */
export interface McpLimits {
  openPaths: number;
  listBlocks: number;
  searchPalette: number;
  searchQueryLength: number;
  setBlocks: number;
  fillVolume: number;
  replayEdge: number;
  screenshotEdge: number;
  renderStates: number;
  buildSteps: number;
  buildStepCeiling: number;
  buildBlocks: number;
  analyzeCells: number;
  analyzeView: number;
}

/**
 * The editor the MCP tools drive. The controller builds this object; the tools
 * only ever see it through this contract.
 */
export interface EditorApi {
  projectInfo(): any;
  openProjects(): any[];
  access(): McpAccess;
  importResourcePack(args: McpArgs): any;
  editScene(action: (scene: BuildScene) => any): Promise<any>;
  editVersions?(action: (scene: BuildScene) => unknown): Promise<unknown>;
  applyHistory(action: 'undo' | 'redo'): Promise<any>;
  copySelection(): any;
  startRecording(): any;
  stopRecording(): any;
  exportReplay(args: McpArgs): any;
  getReplayExport(args: McpArgs): any;
  newProject(args: McpArgs): any;
  openProject(args: McpArgs): any;
  saveProject(args: McpArgs): any;
  exportStructure(scene: BuildScene, format: any): Promise<any>;
  cameraInfo(): any;
  setCamera(position: any, target: any, projection: any): void;
  setProjection(projection: any): void;
  frame(preset: any, projection: any): void;
  capture(width: number, options: any, maxEdge: number): Promise<any>;
  renderBlockStates(states: any[], followCamera: boolean): any;
  packs(): any[];
  catalog(): BlockCatalog;
  status(message: string): void;
  /** The directory of the skill the app ships with, if it is unpacked. */
  skillDir?(): string | null;
  /** Global reusable architectural assets stored on disk (or in memory). */
  libraryAssets?(): readonly ArchitecturalAsset[];
  saveLibraryAsset?(asset: ArchitecturalAsset, overwrite: boolean): Promise<string | void> | string | void;
  deleteLibraryAsset?(id: string): Promise<boolean> | boolean;
  importAssetFile?(path: string): Promise<{ kind: 'asset'; asset: ArchitecturalAsset } | { kind: 'structure'; project: Project }>;
  exportAssetFile?(asset: ArchitecturalAsset, path: string | null, overwrite: boolean): Promise<{ path: string; bytes: number }>;
}

/** What a tool handler is given, and what it may answer with. */
type McpHandler = (args: McpArgs, scene: BuildScene, limits: McpLimits) => unknown;

const defaultLimits = Object.fromEntries(Object.entries(limitSettings).map(([key, setting]) => [key, setting.default])) as unknown as McpLimits;

/**
 * The hard ceiling a single call is held to, whatever it asks for.
 */
function stepCeiling(limits: McpLimits): number {
  return Number.isFinite(limits.buildStepCeiling) ? limits.buildStepCeiling : limitSettings.buildStepCeiling.default;
}

/**
 * The step budget one call runs on: what the user set as the budget, never
 * above the ceiling a single call is held to. A call may ask for more steps
 * with max_steps, as far as that ceiling reaches.
 */
function stepBudget(limits: McpLimits, requested: unknown): number {
  const ceiling = stepCeiling(limits);
  const budget = Math.min(Number.isFinite(limits.buildSteps) ? limits.buildSteps : limitSettings.buildSteps.default, ceiling);
  if (requested === undefined) return budget;
  if (!Number.isInteger(requested) || (requested as number) < 1) throw new Error('max_steps must be a positive integer.');
  const wanted = requested as number;
  if (wanted > ceiling) {
    throw new Error(`max_steps ${wanted} is above the hard ceiling of ${ceiling} steps a single call may run. The user can raise that ceiling in the editor's MCP settings.`);
  }
  return wanted;
}

/**
 * A procedure that unfolds past its budget is told how much a call may ask
 * for, so it can ask instead of splitting the work up.
 */
function withStepCeiling(error: unknown, ceiling: number): unknown {
  const message = (error as Error).message ?? '';
  if (!/unfolds into more than \d+ steps/.test(message)) return error;
  return new Error(`${message} A single call may run up to ${ceiling} steps; ask for that with max_steps.`, { cause: error });
}
const partIds = (model: Model) => [...model.parts.keys()];
const nameParts = (ids: string[]) => ids.map(id => `"${id}"`).join(', ');

const readOnlyTools = new Set(specification.tools.filter(tool => tool.annotations.readOnlyHint).map(tool => tool.name));
const sitePlanAction = (args: McpArgs) => args.action ?? (args.plan === undefined ? 'list' : 'set');

/**
 * The skill the app ships with, unpacked to a temporary directory when the app
 * starts. Every answer of the step library points the agent at it, so it reads
 * the workflow and the red lines before it builds.
 */
function withSkill<T extends object>(editor: EditorApi, result: T) {
  const directory = editor.skillDir?.() ?? null;
  if (!directory) return result;
  return {
    ...result,
    skill: {
      directory,
      hint: `Read the skill files in ${directory} before you build: SKILL.md holds the workflow and the red lines, references/step-library.md the parameters of every step.`,
    },
  };
}

function pageLimit(offset: number, limit: number | undefined, maximum: number) {
  if (limit === undefined) limit = Math.min(50, maximum);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > maximum) throw new Error(`offset must be non-negative and limit must be 1–${maximum}.`);
  return limit;
}

function page(items: unknown[], offset = 0, limit: number | undefined, maximum: number) {
  limit = pageLimit(offset, limit, maximum);
  return { total: items.length, offset, items: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null };
}

function placementState(catalog: BlockCatalog, input: unknown, label: string) {
  const state = stateOf(input);
  if (catalog.blocks?.has(state.name)) validateStateProperties(state, catalog.stateProperties(state.name), label);
  return catalog.state(state);
}

/**
 * The step arguments a primitive part is re-planned with: the arguments given
 * in `args`, with `at` and `facing` taken as the ones of the step itself.
 */
function primitiveArgs(args: McpArgs, part: Part): Record<string, unknown> {
  for (const key of ['params', 'rotation', 'mirror', 'material_map']) {
    if (args[key] !== undefined) {
      throw new Error(`Part "${part.id}" is a primitive (${part.op}); ${key} does not apply to it. Patch its step arguments with args, or update the component that holds it.`);
    }
  }
  const patch: Record<string, unknown> = {};
  if (args.args !== undefined) {
    if (!args.args || typeof args.args !== 'object' || Array.isArray(args.args)) throw new Error('args must be an object of the step arguments to change.');
    Object.assign(patch, args.args);
  }
  if (args.at !== undefined) patch.at = args.at;
  if (args.facing !== undefined) patch.facing = args.facing;
  return patch;
}

function snapshotInfo({ id, message, date, parents, merge }: VersionSnapshot) {
  return { id, message, date, parents, ...(merge && { merge: { source: merge.source, base: merge.base, decisions: merge.decisions.length } }) };
}

function versionHandlers(editor: EditorApi): Record<string, McpHandler> {
  const reviews = new WeakMap<BuildScene, { id: string; revision: number; generation: number; review: VersionReview }>();
  const repository = (scene: BuildScene) => {
    if (!scene.versions) throw new Error('Create an initial snapshot first.');
    return scene.versions;
  };
  const snapshot = (scene: BuildScene, id: unknown) => {
    if (!Number.isSafeInteger(id) || Number(id) < 1) throw new Error('Snapshot ID must be a positive integer.');
    return repository(scene).snapshotAt(Number(id));
  };
  const edit = (scene: BuildScene, action: () => unknown) => editor.editVersions ? editor.editVersions(current => {
    if (current !== scene) throw new Error('The active project changed.');
    return action();
  }) : action();
  function reviewed(scene: BuildScene, id: unknown) {
    const cached = reviews.get(scene);
    if (!cached || cached.id !== id || cached.revision !== scene.revision || cached.generation !== scene.versions?.generation) {
      throw new Error('The merge review is unavailable or stale. Request a new review.');
    }
    return cached;
  }
  function diffPage(diff: Pick<VersionReview, 'base' | 'source' | 'target' | 'rows'> | Awaited<ReturnType<typeof compareWorkspaces>>, args: McpArgs, limits: McpLimits) {
    const max = Math.min(256, limits.listBlocks);
    if (args.row_id === undefined) {
      const summary = page(diff.rows, args.offset, args.limit, max);
      return { ...summary, items: (summary.items as typeof diff.rows).map(row => row.kind === 'blocks' ? row : { id: row.id, kind: row.kind, conflicts: row.conflicts }) };
    }
    const row = diff.rows.find(item => item.id === args.row_id);
    if (!row) throw new Error('Unknown difference row.');
    if (row.kind === 'blocks') return { row, cells: page([...sectionDifferences(diff, row.section)], args.offset, args.limit, max) };
    if (row.id !== 'model') return { row };
    const summarize = (value: unknown) => {
      if (!value) return null;
      const model = value as ReturnType<typeof serializeModel>;
      return { levels: model.levels, axes: model.axes, baselineCells: model.baseline.length,
        parts: page(model.parts.map(({ id, op, box, cells }) => ({ id, op, box, cellCount: cells.length / 3 })), args.offset, args.limit, max) };
    };
    return { row: { ...row, base: summarize(row.base), target: summarize(row.target), source: summarize(row.source) } };
  }
  return {
    list_project_versions: (args, scene) => {
      const repo = scene.versions;
      const selected = args.snapshot_id === undefined ? undefined : snapshot(scene, args.snapshot_id);
      return { branch: repo?.currentBranch ?? null, head: repo?.head.id ?? null, hasUnsnapshottedChanges: repo ? !repo.isClean(scene) : null,
        branches: [...(repo?.branches ?? [])].map(([name, head]) => ({ name, head })),
        ...(selected ? { snapshot: snapshotInfo(selected), decisions: page(selected.merge?.decisions ?? [], args.offset, args.limit, 256) }
          : { snapshots: page([...(repo?.snapshots ?? [])].reverse().map(snapshotInfo), args.offset, args.limit, 256) }) };
    },
    create_project_snapshot: ({ message }, scene) => edit(scene, () => snapshotInfo(ProjectVersions.saveSnapshot(scene, message))),
    create_project_branch: ({ name, snapshot_id }, scene) => edit(scene, () => {
      const head = snapshot(scene, snapshot_id).id;
      repository(scene).createBranch(name, head);
      return { name: name.trim(), head };
    }),
    checkout_project_branch: ({ branch }, scene) => edit(scene, () => {
      const repo = repository(scene);
      repo.checkout(scene, branch);
      return { branch: repo.currentBranch, snapshot: snapshotInfo(repo.head) };
    }),
    compare_project_versions: async (args, scene, limits) => {
      const before = snapshot(scene, args.from_snapshot);
      const after = args.to_snapshot === undefined ? workingVersion(scene) : snapshot(scene, args.to_snapshot);
      const revision = scene.revision;
      return { fromSnapshot: before.id, toSnapshot: args.to_snapshot ?? null, revision,
        ...diffPage(await compareWorkspaces(before, after), args, limits) };
    },
    review_project_merge: async (args, scene, limits) => {
      if ((args.source_branch === undefined) === (args.review_id === undefined)) throw new Error('Supply exactly one of source_branch or review_id.');
      if (args.review_id === undefined) {
        const review = await repository(scene).reviewMerge(scene, args.source_branch);
        reviews.set(scene, { id: crypto.randomUUID(), revision: scene.revision, generation: repository(scene).generation, review });
      }
      const cached = reviewed(scene, args.review_id ?? reviews.get(scene)?.id);
      const { review } = cached;
      return { reviewId: cached.id, base: review.base.id, target: review.target.id, source: review.source.id,
        sourceBranch: review.sourceBranch, ...diffPage(review, args, limits) };
    },
    merge_project_branch: ({ review_id, decisions }, scene) => edit(scene, async () => {
      const { review } = reviewed(scene, review_id);
      if (!decisions || typeof decisions !== 'object' || Array.isArray(decisions)) throw new Error('decisions must map row IDs to explicit choices.');
      const merged = await repository(scene).merge(scene, review, new Map<string, ReviewChoice>(Object.entries(decisions)));
      reviews.delete(scene);
      return { snapshot: snapshotInfo(merged), partial: merged.parents.length === 1 };
    }),
  };
}

export function editorMcp(activeScene: () => BuildScene, editor: EditorApi) {
  const memoryLibrary = new Map<string, ArchitecturalAsset>();
  const getLibraryAssets = (): readonly ArchitecturalAsset[] => editor.libraryAssets ? editor.libraryAssets() : [...memoryLibrary.values()];
  const saveToLibrary = async (asset: ArchitecturalAsset, overwrite: boolean) => {
    const now = Date.now();
    const existing = getLibraryAssets().find(item => item.id === asset.id);
    if (!overwrite && existing) {
      throw new Error(`Global asset library already has "${asset.id}". Set overwrite: true to replace it.`);
    }
    const stored: ArchitecturalAsset = {
      ...structuredClone(asset),
      createdAt: existing?.createdAt ?? asset.createdAt ?? now,
      updatedAt: now,
    };
    if (editor.saveLibraryAsset) await editor.saveLibraryAsset(stored, overwrite);
    else memoryLibrary.set(stored.id, stored);
    return stored;
  };
  const deleteFromLibrary = async (id: string) => {
    if (editor.deleteLibraryAsset) return editor.deleteLibraryAsset(id);
    return memoryLibrary.delete(id);
  };
  const assetRegistryFor = (scene: BuildScene) => createAssetRegistry({
    projectAssets: projectAssetsOf(scene),
    libraryAssets: getLibraryAssets(),
    builtins: BUILTIN_ASSETS,
  });

  const applyPlannedBlocks = async (
    scene: BuildScene,
    plan: ReturnType<typeof planProcedure>,
    catalog: BlockCatalog,
    nextDesign: BuildScene['design'],
  ) => {
    if (plan.blockEntities.size > 0) {
      return scene.setBlocks(
        plan.entries.map(([x, y, z, state]) => {
          const key = `${x},${y},${z}`;
          const entity = plan.blockEntities.get(key);
          return entity !== undefined ? { pos: [x, y, z], state, blockEntity: entity } : { pos: [x, y, z], state };
        }),
        state => catalog.state(state as BlockState),
        nextDesign,
      );
    }
    return scene.setBlockTuples(plan.entries, state => catalog.state(state), nextDesign);
  };

  const summarizePart = (model: BimModel, one: Part, scene: BuildScene) => {
    const isHierarchical = (one.tier && one.tier !== 'primitive') || Boolean(one.parent) || Boolean(one.children?.length);
    return {
      id: one.id,
      op: one.op,
      ...(isHierarchical ? { tier: one.tier ?? 'primitive' } : {}),
      ...(one.assetId ? { assetId: one.assetId } : {}),
      ...(one.parent ? { parent: one.parent } : {}),
      ...(one.children?.length ? { children: one.children } : {}),
      ...(one.transform ? { transform: one.transform } : {}),
      blocks: model.totalBlocks(one),
      ...model.standing(one, scene),
      box: one.box ? [one.box.min, one.box.max] : null,
    };
  };

  const handlers: Record<string, McpHandler> = {
    ...versionHandlers(editor),
    get_scene: (_, scene) => ({
      sitePlan: sitePlanOf(scene) ? { total: sitePlanOf(scene)!.regions.length } : null,
      assets: {
        builtin: BUILTIN_ASSETS.length,
        library: getLibraryAssets().length,
        project: Object.keys(projectAssetsOf(scene)).length,
      },
      ...editor.projectInfo(), blockLimit: scene.blockLimit, language: editor.catalog().locale, bounds: scene.bounds,
      selection: { count: scene.selection.size, bounds: boundsOf(scene.selected) },
      camera: editor.cameraInfo(), resourcePacks: editor.packs(), openProjects: editor.openProjects(),
      access: editor.access(),
    }),
    site_plan: (args, scene) => {
      const action = sitePlanAction(args);
      const current = sitePlanOf(scene)?.regions ?? [];
      if (action === 'list') {
        const offset = args.offset ?? 0;
        const limit = pageLimit(offset, args.limit, 512);
        return { action, total: current.length, offset, regions: current.slice(offset, offset + limit), nextOffset: offset + limit < current.length ? offset + limit : null };
      }
      if (action === 'get') {
        if (typeof args.id !== 'string') throw new Error('get requires a region id.');
        const region = current.find(({ id }) => id === args.id);
        if (!region) throw new Error(`There is no site plan region "${args.id}".`);
        return { action, region };
      }
      if (action === 'add' || action === 'update') {
        if (!args.region || typeof args.region !== 'object') throw new Error(`${action} requires a region object.`);
        const index = action === 'add' ? current.length : current.findIndex(({ id }) => id === args.region.id);
        if (index < 0) throw new Error(`There is no site plan region "${args.region.id}".`);
        const regions = [...current];
        regions[index] = args.region;
        const plan = replaceSitePlan(scene, { regions });
        return { action, region: plan.regions[index], total: plan.regions.length };
      }
      if (action === 'remove') {
        if (typeof args.id !== 'string') throw new Error('remove requires a region id.');
        if (!current.some(({ id }) => id === args.id)) throw new Error(`There is no site plan region "${args.id}".`);
        const regions = current.filter(({ id }) => id !== args.id);
        if (regions.length) replaceSitePlan(scene, { regions });
        else clearSitePlan(scene);
        return { action, removed: args.id, total: regions.length };
      }
      if (action === 'set') {
        const plan = replaceSitePlan(scene, args.plan);
        return { action, total: plan.regions.length, regions: plan.regions };
      }
      if (action === 'clear') {
        clearSitePlan(scene);
        return { action, regions: [], total: 0 };
      }
      throw new Error('site_plan action must be list, get, add, update, remove, set or clear.');
    },
    new_project: args => editor.newProject(args),
    open_project: (args, _, { openPaths }) => {
      const { path, paths } = args;
      if (paths !== undefined && (path !== undefined || !Array.isArray(paths) || !paths.length || paths.length > openPaths ||
        paths.some((file: unknown) => typeof file !== 'string' || !file.trim()))) throw new Error(`Provide 1–${openPaths} file paths in paths, or one path.`);
      return editor.openProject(args);
    },
    save_project: args => editor.saveProject(args),
    import_resource_pack: args => editor.importResourcePack(args),
    list_blocks: ({ from, to, offset = 0, limit }, scene, { listBlocks }) => {
      limit = pageLimit(offset, limit, listBlocks);
      if (from === undefined && to === undefined) {
        const total = scene.blocks.size;
        const items = [];
        if (offset < total) for (const block of scene.blocks.orderedValues(offset)) {
          items.push(block);
          if (items.length === limit) break;
        }
        return { total, offset, items, nextOffset: offset + limit < total ? offset + limit : null };
      }
      const bounds = boxBetween(point(from), point(to));
      const { total, items } = scene.blocks.orderedValuesInBox(bounds, offset, limit);
      return { total, offset, items, nextOffset: offset + limit < total ? offset + limit : null };
    },
    search_palette: ({ query = '', mod_id, offset, limit }, _, { searchPalette, searchQueryLength }) => {
      if (typeof query !== 'string' || Array.from(query).length > searchQueryLength) throw new Error(`query must be a string of at most ${searchQueryLength} characters.`);
      if (mod_id !== undefined && (typeof mod_id !== 'string' || !/^[a-z0-9_.-]+$/.test(mod_id))) {
        throw new Error('mod_id must be a Minecraft resource namespace, e.g. minecraft.');
      }
      const blocks = editor.catalog().find(query, 'all', mod_id);
      return page(blocks.map(({ name, label, state, properties }) => ({ name, label, state, properties })), offset, limit, searchPalette);
    },
    set_blocks: async ({ blocks }, scene, { setBlocks }) => {
      if (!Array.isArray(blocks) || blocks.length > setBlocks) throw new Error(`Provide a blocks array with up to ${setBlocks.toLocaleString('en-US')} entries.`);
      const catalog = editor.catalog();
      const changes = await scene.setBlocks(blocks, state => placementState(catalog, state, 'set_blocks'));
      return { changes, blockCount: scene.blocks.size };
    },
    fill_box: async ({ from, to, state, hollow = false }, scene, { fillVolume }) => {
      if (typeof hollow !== 'boolean') throw new Error('hollow must be a boolean.');
      return { changes: await scene.fillBox(from, to, placementState(editor.catalog(), state, 'fill_box'), hollow, undefined, fillVolume), blockCount: scene.blocks.size };
    },
    remove_box: async ({ from, to }, scene) => ({ changes: await scene.removeBox(from, to), blockCount: scene.blocks.size }),
    select_box: ({ from, to }, scene) => ({ count: scene.selectBox(from, to), bounds: boundsOf(scene.selected) }),
    copy_selection: () => editor.copySelection(),
    paste_selection: async ({ origin }, scene) => ({ changes: await scene.pasteSelection(origin), count: scene.selection.size, bounds: boundsOf(scene.selected) }),
    transform_selection: async (args, scene) => ({ changes: await scene.transform(args), count: scene.selection.size, bounds: boundsOf(scene.selected) }),
    mirror_selection: async (args, scene, { setBlocks }) => ({ changes: await scene.mirrorSelection(args, setBlocks), count: scene.selection.size, bounds: boundsOf(scene.selected) }),
    array_selection: async (args, scene, { setBlocks }) => ({ ...await scene.arraySelection(args, setBlocks), count: scene.selection.size, bounds: boundsOf(scene.selected) }),
    scatter_on_surface: async ({ from, to, density, seed = 0, random_rotation, min_support }, scene, { setBlocks, analyzeCells }) => {
      if (!Number.isSafeInteger(seed)) throw new Error('seed must be a safe integer.');
      const result = await scene.scatterOnSurface({ from, to, density, sample: random(seed), randomRotation: random_rotation, minSupport: min_support }, setBlocks, analyzeCells);
      return { ...result, count: scene.selection.size, bounds: boundsOf(scene.selected) };
    },
    undo_redo: async ({ action }, scene) => {
      if (action !== 'undo' && action !== 'redo') throw new Error('action must be undo or redo.');
      return { applied: await editor.applyHistory(action), blockCount: scene.blocks.size };
    },
    start_recording: () => editor.startRecording(),
    stop_recording: () => editor.stopRecording(),
    export_replay: (input, _, { replayEdge }) => {
      const { max_edge = Math.min(1280, replayEdge), ...args } = input;
      if (!Number.isInteger(max_edge) || max_edge < 256 || max_edge > replayEdge) throw new Error(`max_edge must be an integer between 256 and ${replayEdge}.`);
      return editor.exportReplay({ ...args, max_edge });
    },
    get_replay_export: args => editor.getReplayExport(args),
    set_camera: ({ preset, position, target, projection }) => {
      const explicitPose = position !== undefined || target !== undefined;
      if (preset !== undefined) {
        if (explicitPose) throw new Error('Choose a preset or an explicit camera position and target.');
        editor.frame(preset, projection);
      } else if (explicitPose) {
        editor.setCamera(position, target, projection);
      } else if (projection !== undefined) {
        editor.setProjection(projection);
      } else {
        throw new Error('Provide a preset, projection, or a camera position and target.');
      }
      return editor.cameraInfo();
    },
    capture_screenshot: (args, _, { screenshotEdge }) => {
      const { width = Math.min(1440, screenshotEdge), transparent = false } = args;
      if (typeof transparent !== 'boolean') throw new Error('transparent must be a boolean.');
      if (!Number.isInteger(width) || width < 256 || width > screenshotEdge) throw new Error(`width must be an integer between 256 and ${screenshotEdge}.`);
      return editor.capture(width, { transparent }, screenshotEdge);
    },
    render_block_states: ({ states, follow_camera = false }, _, { renderStates }) => {
      if (!Array.isArray(states) || states.length < 1 || states.length > renderStates) throw new Error(`Provide a states array with 1–${renderStates} entries.`);
      if (typeof follow_camera !== 'boolean') throw new Error('follow_camera must be a boolean.');
      const catalog = editor.catalog();
      const entries = states.map((input: unknown) => {
        const entry = input && typeof input === 'object' && Object.hasOwn(input, 'state') ? input as { state: unknown; blockEntity?: unknown } : { state: input };
        const state = catalog.state(entry.state);
        return { state, blockEntity: blockEntityOf(state, entry.blockEntity) };
      });
      return editor.renderBlockStates(entries, follow_camera);
    },
    export_structure: ({ format }, scene) => editor.exportStructure(scene, format),
    list_build_steps: ({ section, op }: { section?: string; op?: string } = {}) => {
      if (section !== undefined && op !== undefined) throw new Error('Give either a section or an op, not both.');
      if (op !== undefined) {
        if (typeof op !== 'string' || !OPS.has(op)) throw new Error(`There is no build step ${JSON.stringify(op ?? '')}. Steps: ${[...OPS.keys()].join(', ')}.`);
        return withSkill(editor, stepCatalog().find(step => step.op === op)!);
      }
      if (section !== undefined) {
        if (typeof section !== 'string') throw new Error('section must be a string.');
        const found = buildSection(section);
        if (!found) throw new Error(`There is no section ${JSON.stringify(section)}. Sections: ${buildSections().map(entry => entry.section).join(', ')}.`);
        return withSkill(editor, found);
      }
      return withSkill(editor, {
        hierarchy: buildHierarchy(),
        sections: buildSections(),
        note: 'The step library is too long to return in one go, so it comes in sections. Read it one section at a time: call list_build_steps with { section: "<id>" }, starting with "procedure" and "hierarchy" for the syntax and the step sections for the steps you need. A single primitive step can also be read with { op: "<name>" }. Use list_assets to inspect parametric Components and Assemblies.',
      });
    },
    list_assets: ({ id, kind, source, format, category, query, include_definition = false, offset = 0, limit }, scene) => {
      if (typeof include_definition !== 'boolean') throw new Error('include_definition must be a boolean.');
      const registry = assetRegistryFor(scene);
      if (id !== undefined) {
        if (typeof id !== 'string' || !id.trim()) throw new Error('id must be a non-empty asset reference.');
        if (kind !== undefined && kind !== 'component' && kind !== 'assembly') throw new Error('kind must be "component" or "assembly".');
        const found = registry.get(id, kind as AssetKind | undefined);
        if (!found) throw new Error(`There is no asset "${id}". Call list_assets {} to browse available components and assemblies.`);
        return summarizeAsset(found, include_definition);
      }
      if (kind !== undefined && kind !== 'component' && kind !== 'assembly') throw new Error('kind must be "component" or "assembly".');
      if (source !== undefined && !['builtin', 'library', 'project'].includes(source)) throw new Error('source must be "builtin", "library" or "project".');
      if (format !== undefined && format !== 'parametric' && format !== 'voxel') throw new Error('format must be "parametric" or "voxel".');
      const items = registry.list({
        kind: kind as AssetKind | undefined,
        source: source as AssetSource | undefined,
        format: format as AssetFormat | undefined,
        category: typeof category === 'string' ? category : undefined,
        query: typeof query === 'string' ? query : undefined,
      }).map(entry => summarizeAsset(entry, false));
      return {
        hierarchy: buildHierarchy(),
        ...page(items, offset, limit, 256),
      };
    },
    manage_assets: async (args, scene) => {
      const { action, overwrite = false } = args;
      if (typeof overwrite !== 'boolean') throw new Error('overwrite must be a boolean.');
      const registry = assetRegistryFor(scene);

      if (action === 'define') {
        if (!args.asset || typeof args.asset !== 'object') throw new Error('define requires an asset object.');
        const scope = (args.scope ?? 'project') as 'project' | 'library';
        if (scope !== 'project' && scope !== 'library') throw new Error('scope must be "project" or "library".');
        const parsed = parseAsset(args.id !== undefined ? { ...args.asset, id: args.id } : args.asset);
        const saved = scope === 'project'
          ? saveProjectAsset(scene, parsed, overwrite)
          : await saveToLibrary(parsed, overwrite);
        return { action, scope, asset: summarizeAsset({ asset: saved, source: scope }, false) };
      }

      if (action === 'capture') {
        if (typeof args.id !== 'string' || !ASSET_ID_PATTERN.test(args.id)) {
          throw new Error('capture requires id (1–80 letters, digits, "_" or "-").');
        }
        const scope = (args.scope ?? 'library') as 'project' | 'library';
        if (scope !== 'project' && scope !== 'library') throw new Error('scope must be "project" or "library".');
        const source = args.source ?? (scene.selection.size ? 'selection' : 'scene');
        const captured = captureVoxelAsset(scene, {
          id: args.id,
          source,
          from: args.from,
          to: args.to,
          parts: args.parts,
          name: args.name,
          description: args.description,
          category: args.category,
          tags: args.tags,
          defaultFacing: args.default_facing !== undefined ? parseFacing(args.default_facing, 'default_facing') : undefined,
          anchorMode: args.anchor_mode,
          origin: args.origin,
          anchors: args.anchors,
        });
        const saved = scope === 'project'
          ? saveProjectAsset(scene, captured, overwrite)
          : await saveToLibrary(captured, overwrite);
        return { action, scope, asset: summarizeAsset({ asset: saved, source: scope }, false) };
      }

      if (action === 'copy') {
        const ref = args.source_ref ?? args.id;
        if (typeof ref !== 'string' || !ref.trim()) throw new Error('copy requires source_ref.');
        const found = registry.get(ref);
        if (!found) throw new Error(`There is no asset "${ref}".`);
        const scope = (args.scope ?? (found.source === 'project' ? 'library' : 'project')) as 'project' | 'library';
        if (scope !== 'project' && scope !== 'library') throw new Error('scope must be "project" or "library".');
        const nextId = typeof args.id === 'string' && args.source_ref ? args.id : found.asset.id;
        const cloned = parseAsset({
          ...structuredClone(found.asset),
          id: nextId,
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.category !== undefined ? { category: args.category } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
        });
        const saved = scope === 'project'
          ? saveProjectAsset(scene, cloned, overwrite)
          : await saveToLibrary(cloned, overwrite);
        return { action, scope, from: `${found.source}:${found.asset.id}`, asset: summarizeAsset({ asset: saved, source: scope }, false) };
      }

      if (action === 'import') {
        const scope = (args.scope ?? 'library') as 'project' | 'library';
        if (scope !== 'project' && scope !== 'library') throw new Error('scope must be "project" or "library".');
        let imported: ArchitecturalAsset;
        if (args.asset !== undefined) {
          imported = parseAsset(args.id !== undefined ? { ...args.asset, id: args.id } : args.asset);
        } else if (typeof args.path === 'string' && args.path.trim()) {
          if (!editor.importAssetFile) throw new Error('Importing local asset or structure files requires the desktop app.');
          const loaded = await editor.importAssetFile(args.path);
          if (loaded.kind === 'asset') {
            imported = parseAsset(args.id !== undefined ? { ...loaded.asset, id: args.id } : loaded.asset);
          } else {
            const fallbackId = loaded.project.name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'imported_asset';
            imported = voxelAssetFromProject(loaded.project, {
              id: typeof args.id === 'string' ? args.id : fallbackId,
              name: args.name ?? loaded.project.name,
              description: args.description,
              category: args.category,
              tags: args.tags,
              defaultFacing: args.default_facing !== undefined ? parseFacing(args.default_facing, 'default_facing') : undefined,
              anchorMode: args.anchor_mode,
            });
          }
        } else {
          throw new Error('import requires either an asset object or a local file path.');
        }
        const saved = scope === 'project'
          ? saveProjectAsset(scene, imported, overwrite)
          : await saveToLibrary(imported, overwrite);
        return { action, scope, asset: summarizeAsset({ asset: saved, source: scope }, false) };
      }

      if (action === 'export') {
        const ref = args.source_ref ?? args.id;
        if (typeof ref !== 'string' || !ref.trim()) throw new Error('export requires id or source_ref.');
        const found = registry.get(ref);
        if (!found) throw new Error(`There is no asset "${ref}".`);
        if (args.path !== undefined || editor.exportAssetFile) {
          if (args.path !== undefined && !editor.exportAssetFile) {
            throw new Error('Exporting to a local file path requires the desktop app.');
          }
          if (args.path !== undefined) {
            const saved = await editor.exportAssetFile!(found.asset, args.path, overwrite);
            return { action, id: found.asset.id, source: found.source, ...saved };
          }
        }
        return { action, id: found.asset.id, source: found.source, asset: structuredClone(found.asset) };
      }

      if (action === 'delete') {
        const id = args.id;
        if (typeof id !== 'string' || !ASSET_ID_PATTERN.test(id)) throw new Error('delete requires a valid asset id.');
        const scope = args.scope as 'project' | 'library' | undefined;
        if (scope !== undefined && scope !== 'project' && scope !== 'library') throw new Error('scope must be "project" or "library".');
        if (scope === 'project') {
          if (!deleteProjectAsset(scene, id)) throw new Error(`Project has no asset "${id}".`);
          return { action, scope: 'project', deleted: id };
        }
        if (scope === 'library') {
          if (!(await deleteFromLibrary(id))) throw new Error(`Global asset library has no asset "${id}".`);
          return { action, scope: 'library', deleted: id };
        }
        if (deleteProjectAsset(scene, id)) return { action, scope: 'project', deleted: id };
        if (await deleteFromLibrary(id)) return { action, scope: 'library', deleted: id };
        if (BUILTIN_ASSETS.some(item => item.id === id)) throw new Error(`Built-in asset "${id}" cannot be deleted.`);
        throw new Error(`There is no user asset "${id}" in the project or global library.`);
      }

      throw new Error('manage_assets action must be define, capture, copy, import, export or delete.');
    },
    build: async ({ procedure, dry_run = false, only, support_points, max_steps }, scene, limits) => {
      if (typeof dry_run !== 'boolean') throw new Error('dry_run must be a boolean.');
      if (only !== undefined && (!Array.isArray(only) || !only.length || only.some((id: unknown) => typeof id !== 'string'))) throw new Error('only must be a list of part ids.');
      const { buildBlocks } = limits;
      const steps = stepBudget(limits, max_steps);
      let supportPoints: number[][] | undefined;
      if (support_points !== undefined) {
        if (!dry_run || !Array.isArray(support_points) || !support_points.length || support_points.length > buildBlocks) throw new Error('support_points requires dry_run and a non-empty array within the build block limit.');
        supportPoints = support_points.map(pos => point(pos, 'support_points'));
        if (new Set(supportPoints.map(pos => pos.join(','))).size !== supportPoints.length) throw new Error('support_points must be unique.');
      }
      const model = dry_run ? modelOf(scene) : modelOf(scene).copy();
      let plan: ReturnType<typeof planProcedure>;
      try {
        plan = planProcedure(procedure, {
          model,
          scene,
          catalog: editor.catalog(),
          limits: { steps, blocks: buildBlocks },
          only,
          dryRun: dry_run,
          supportPoints,
          sitePlan: sitePlanOf(scene),
          assets: assetRegistryFor(scene),
        });
      } catch (error) {
        throw withStepCeiling(error, stepCeiling(limits));
      }      if (dry_run) return { ...plan.summary(), blockCount: scene.blocks.size };
      const catalog = editor.catalog();
      plan.commit();
      const procedures = [...(scene.design.procedures ?? []), structuredClone({ procedure, only })];
      const changes = await applyPlannedBlocks(scene, plan, catalog, { ...scene.design, model, procedures });
      return { ...plan.summary(), changes, blockCount: scene.blocks.size };
    },
    analyze: (query, scene, { analyzeCells, analyzeView }) => ({
      report: analyze(scene, query, { model: modelOf(scene), limits: { cells: analyzeCells, view: analyzeView } } as Parameters<typeof analyze>[2]),
    }),
    get_model: ({ part, tier, tree = false, export: full = false }, scene) => {
      const model = modelOf(scene);
      if (part !== undefined) {
        if (typeof part !== 'string') throw new Error('part must be the id of a part.');
        const found = model.parts.get(part);
        if (!found) throw new Error(`There is no part "${part}". Parts: ${partIds(model).join(', ') || 'none'}.`);
        return {
          id: found.id,
          op: found.op,
          tier: found.tier ?? 'primitive',
          ...(found.assetId ? { assetId: found.assetId } : {}),
          ...(found.parent ? { parent: found.parent } : {}),
          ...(found.children?.length ? { children: found.children } : {}),
          ...(found.transform ? { transform: found.transform } : {}),
          ...(found.params ? { params: found.params } : {}),
          ...(found.materialMap ? { materialMap: found.materialMap } : {}),
          blocks: model.totalBlocks(found),
          ...model.standing(found, scene),
          box: found.box,
          anchors: found.anchors,
          input: found.input,
          variables: found.variables,
        };
      }
      if (tier !== undefined && !['primitive', 'component', 'assembly'].includes(tier)) {
        throw new Error('tier must be "primitive", "component" or "assembly".');
      }
      if (typeof tree !== 'boolean') throw new Error('tree must be a boolean.');
      let listedParts: Record<string, unknown>[];
      if (tree) {
        const buildNode = (one: Part): Record<string, unknown> => ({
          ...summarizePart(model, one, scene),
          ...(one.children?.length
            ? { children: one.children.map(cid => model.parts.get(cid)).filter((c): c is Part => Boolean(c)).map(buildNode) }
            : {}),
        });
        listedParts = [...model.parts.values()]
          .filter(one => !one.parent && (!tier || (one.tier ?? 'primitive') === tier))
          .map(buildNode);
      } else {
        listedParts = [...model.parts.values()]
          .filter(one => !tier || (one.tier ?? 'primitive') === (tier as AssetTier))
          .map(one => summarizePart(model, one, scene));
      }
      const summary = {
        levels: [...model.levels.values()],
        axes: [...model.axes.values()],
        parts: listedParts,
      };
      return full ? { ...summary, model: serializeModel(model) } : summary;
    },
    edit_model: async (args, scene, limits) => {
      const { action, parts, model: document } = args;
      const { buildBlocks } = limits;
      const model = modelOf(scene);
      if (action === 'clear') {
        const cleared = model.parts.size;
        scene.setDesign({ ...scene.design, model: new BimModel() });
        return { cleared, parts: [] };
      }
      if (action === 'import') {
        const imported = restoreModel(new BimModel(), document);
        scene.setDesign({ ...scene.design, model: imported });
        return { parts: partIds(imported), levels: [...imported.levels.keys()], axes: [...imported.axes.keys()] };
      }
      if (action === 'update') {
        if (typeof args.part !== 'string' || !args.part) throw new Error('update needs part, the id of the part to update.');
        if (args.dry_run !== undefined && typeof args.dry_run !== 'boolean') throw new Error('dry_run must be a boolean.');
        const dryRun = Boolean(args.dry_run);
        const model = modelOf(scene);
        const part = model.parts.get(args.part);
        const primitive = part !== undefined && part.tier !== 'component' && part.tier !== 'assembly';
        if (!primitive && part && args.args !== undefined) {
          throw new Error(`Part "${part.id}" is a ${part.tier}; its parameters are changed with params, not with step arguments.`);
        }
        const workingModel = dryRun ? model : model.copy();
        const options = {
          model: workingModel,
          scene,
          catalog: editor.catalog(),
          limits: { steps: stepBudget(limits, args.max_steps), blocks: buildBlocks },
          dryRun,
          sitePlan: sitePlanOf(scene),
          assets: assetRegistryFor(scene),
        };
        let plan: ReturnType<typeof planPrimitiveUpdate>;
        try {
          plan = primitive && part
            ? planPrimitiveUpdate(args.part, { args: primitiveArgs(args, part) }, options)
            : planPartUpdate(
              args.part,
              {
                params: args.params,
                at: args.at,
                facing: args.facing as Facing | undefined,
                rotation: args.rotation as 0 | 90 | 180 | 270 | undefined,
                mirror: args.mirror as MirrorMode | undefined,
                material_map: args.material_map,
              },
              options,
            );
        } catch (error) {
          throw withStepCeiling(error, stepCeiling(limits));
        }        if (dryRun) return { ...plan.summary(), blockCount: scene.blocks.size };
        const catalog = editor.catalog();
        plan.commit();
        const changes = await applyPlannedBlocks(scene, plan, catalog, { ...scene.design, model: workingModel });
        return { ...plan.summary(), changes, blockCount: scene.blocks.size };
      }
      if (action === 'remove') {
        if (!Array.isArray(parts) || !parts.length || parts.some((id: unknown) => typeof id !== 'string')) throw new Error('remove needs parts, the ids of the parts to take out.');
        const unknown = parts.filter((id: string) => !model.parts.has(id));
        if (unknown.length) throw new Error(`There is no part ${nameParts(unknown)}. Parts: ${partIds(model).join(', ') || 'none'}.`);
        const expanded = new Set<string>();
        for (const id of parts) for (const desc of model.descendantIds(id)) expanded.add(desc);
        const entries: [number, number, number, BlockState | null][] = [];
        for (const [key, state] of model.restoresFor(parts)) {
          const first = key.indexOf(',');
          const second = key.indexOf(',', first + 1);
          const x = Number(key.slice(0, first)), y = Number(key.slice(first + 1, second)), z = Number(key.slice(second + 1));
          const current = scene.blocks.stateAt(x, y, z) ?? null;
          if (!sameState(current, state)) entries.push([x, y, z, state]);
        }
        const catalog = editor.catalog();
        let updated: BimModel;
        if (expanded.size === model.parts.size) {
          updated = new BimModel();
          updated.levels = new Map(model.levels);
          updated.axes = new Map(model.axes);
        } else {
          updated = model.copy();
          for (const id of parts) updated.release(id);
        }
        const changes = await scene.setBlockTuples(entries, state => catalog.state(state), { ...scene.design, model: updated });
        return { removed: parts, changes, parts: partIds(updated) };
      }
      throw new Error('action must be remove, update, import or clear.');
    },
  };
  return async (name: string, args: McpArgs, limits: unknown = defaultLimits) => {
    if (!Object.hasOwn(handlers, name)) throw new Error(`Unknown tool ${name}`);
    const access = editor.access();
    if (access === 'disabled') throw new Error('MCP access is disabled in the editor’s settings.');
    if (access === 'read_only' && !readOnlyTools.has(name)) {
      throw new Error('This tool requires read/write MCP access. The editor is in read-only mode.');
    }
    const scene = activeScene();
    if (!readOnlyTools.has(name)) scene.assertIdle();
    const bounds = limits as McpLimits;
    const run = () => handlers[name](args, scene, bounds);
    if (['set_blocks', 'fill_box', 'remove_box', 'paste_selection', 'transform_selection', 'mirror_selection', 'array_selection', 'scatter_on_surface', 'build', 'edit_model'].includes(name)
      || (name === 'manage_assets' && args?.action !== 'export')
      || (name === 'site_plan' && !['list', 'get'].includes(sitePlanAction(args)))) {
      const revision = scene.revision;
      const result = await (editor.editScene ? editor.editScene(run) : run());
      if (scene.revision !== revision) editor.status('MCP 修改了场景');
      return result;
    }
    return run();
  };
}
