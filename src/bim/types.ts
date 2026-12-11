import type { Coordinates, PaletteIndices, PartIndex } from './part-index.ts';
import type { CellMap } from './cell-map.ts';
// The vocabulary the build step library shares: the geometry it works in, the
// blocks it writes, and the context every step is planned and applied against.

export type { BlockEntity, BlockState, Box, Position } from '../core/scene.ts';

import type { BlockEntity, BlockState, Box, Position } from '../core/scene.ts';
import type { SitePlan } from './site-plan.ts';

/** A cell in block space, as [x, y, z]. */
export type Cell = Position;

/** A plan point in block space, as [x, z]. */
export type PlanCell = number[];

/** What an anchor may hold: a number, or a point. */
export type AnchorValue = number | number[];

/** The anchors a part exposes by name. */
export interface Anchors {
  [name: string]: AnchorValue;
}

/** The extra anchors a step adds to its part, such as the cell a door stands on. */
export type Refs = Record<string, AnchorValue>;

/** The three architectural hierarchy tiers. */
export type AssetTier = 'primitive' | 'component' | 'assembly';

/** Reusable architectural asset kinds (Tier 2 and Tier 3). */
export type AssetKind = 'component' | 'assembly';

/** How an architectural asset is defined. */
export type AssetFormat = 'parametric' | 'voxel';

/** Where an architectural asset lives. */
export type AssetSource = 'builtin' | 'library' | 'project';

/** Supported typed parameter kinds for parametric components and assemblies. */
export type ParamType = 'integer' | 'scalar' | 'boolean' | 'string' | 'material' | 'enum' | 'position' | 'plan2';

/** Declaration of one typed parameter on a component or assembly. */
export interface ParamSpec {
  type: ParamType;
  default?: unknown;
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  description?: string;
}

/** Mirror mode when placing a component or assembly. */
export type MirrorMode = 'none' | 'x' | 'z';

/** Placement transform for a component or assembly instance. */
export interface AssetTransform {
  at: [number, number, number];
  rotation: 0 | 90 | 180 | 270;
  facing?: Facing;
  mirror?: MirrorMode;
}

/** One block entity attached to a voxel inside a voxel architectural asset. */
export interface VoxelBlockEntityEntry {
  index: number;
  blockEntity: BlockEntity;
}

/** Sparse normalized voxel payload for reusable architectural resources. */
export interface VoxelAssetData {
  size: [number, number, number];
  palette: BlockState[];
  /** Flat tuples [x, y, z, paletteIndex, ...] in local space relative to asset origin [0, 0, 0]. */
  voxels: number[];
  blockEntities?: VoxelBlockEntityEntry[];
}

/** A reusable parametric Component (Tier 2) or parametric/voxel Assembly (Tier 3). */
export interface ArchitecturalAsset {
  version: 1;
  id: string;
  kind: AssetKind;
  format: AssetFormat;
  name: string;
  description: string;
  category: string;
  tags: string[];
  defaultFacing: Facing;
  params?: Record<string, ParamSpec>;
  anchors?: Record<string, unknown>;
  steps?: Record<string, unknown>[];
  voxel?: VoxelAssetData;
  createdAt?: number;
  updatedAt?: number;
}

/** An architectural asset annotated with where it was loaded from. */
export interface ResolvedAsset {
  asset: ArchitecturalAsset;
  source: AssetSource | 'inline';
}

/** Lookup interface used by procedures and MCP tools to resolve components and assemblies. */
export interface AssetResolver {
  get(id: string, kind?: AssetKind): ResolvedAsset | undefined;
  list(filter?: { kind?: AssetKind; source?: AssetSource; format?: AssetFormat; category?: string; query?: string }): ResolvedAsset[];
}

/** A named storey of the building, at a height. */
export interface Level {
  name: string;
  y: number;
}

/** A named axis of the ground grid, at a coordinate. */
export interface Axis {
  label: string;
  at: number;
  axis: 'x' | 'z';
}

/** The datums a step may name: the levels and the grid axes. */
export interface DatumModel {
  levels: Map<string, Level>;
  axes: Map<string, Axis>;
}

/** A part of the ledger: what one step, component or assembly wrote, and where. */
export interface Part {
  id: string;
  op: string;
  tier?: AssetTier;
  assetId?: string;
  parent?: string;
  children?: string[];
  transform?: AssetTransform;
  params?: Record<string, unknown>;
  materialMap?: Record<string, string>;
  /** The seed of the run that built it, so a part rebuilt on its own stays what it was. */
  seed?: number;
  /** The 64-bit world seed of that run, kept apart from the material seed above. */
  worldSeed?: string;
  /** The asset definition, when the run defined the asset in the procedure itself. */
  definition?: ArchitecturalAsset;
  input: unknown;
  variables: Variables;
  palette: (BlockState | null)[];
  cells: Coordinates;
  indices: PaletteIndices;
  at: PartIndex;
  refs: Refs;
  box: Box | null;
  anchors: Anchors;
}

/** The whole ledger of a scene: its parts, the cells they claim, and what stood before them. */
export interface Model extends DatumModel {
  parts: Map<string, Part>;
  claims: CellMap<readonly string[]>;
  baseline: CellMap<BlockState | null>;
}

/** The block families a material may name. */
export type ShapeKind = 'air' | 'full' | 'slab' | 'stairs' | 'wall';
export type StairHalf = 'bottom' | 'top';
export type StairShape = 'straight' | 'inner_left' | 'inner_right' | 'outer_left' | 'outer_right';
export type Facing = 'north' | 'east' | 'south' | 'west';

/** One sub-block shape: a full block, a slab, a stair state or a wall. */
export type Shape =
  | { id: number; kind: 'air' | 'full'; mask: number; fill: Float64Array; top: Float64Array; bottom: Float64Array }
  | { id: number; kind: 'slab'; half: StairHalf; mask: number; fill: Float64Array; top: Float64Array; bottom: Float64Array }
  | { id: number; kind: 'stairs'; half: StairHalf; facing: Facing; shape: StairShape; raised: number; mask: number; fill: Float64Array; top: Float64Array; bottom: Float64Array }
  | { id: number; kind: 'wall'; mask: number; fill: Float64Array; top: Float64Array; bottom: Float64Array };

/** A state a step may name exactly, with its properties. */
export interface StateSpec {
  name: string;
  properties?: Record<string, string>;
}

/** The blocks of a family a material stands for. */
export interface Family {
  base: string;
  stairs: string | null;
  slab: string | null;
  wall: string | null;
  fence: string | null;
}

/** One state of a mix, with the share of the cells that take it. */
export interface MixEntry {
  state: BlockState;
  weight: number;
}

/** The states of a family, one per compiler shape. */
export interface ShapeStates {
  family: Family;
  states: (BlockState | null)[];
  slab: boolean;
  stairs: boolean;
  wall: boolean;
}

/** The materials a step may name, and the families they stand for. */
export interface Materials {
  resolve(spec: unknown, label?: string): MixEntry[];
  family(input: string | StateSpec): Family;
  shapeStates(input: string | StateSpec): ShapeStates;
  relational(state: BlockState | null): boolean;
  detail(input: string | StateSpec, properties?: Record<string, string>, label?: string): BlockState;
  has(name: string): boolean;
}

/** The block catalog a step checks its materials against. */
export interface Catalog {
  blocks?: Map<string, unknown> | Set<string>;
  state(input: unknown): BlockState;
  stateProperties?(name: string): Record<string, string[]> | null | undefined;
}

/** What the scene looks like while a procedure is planned: the blocks standing, and the ones a step has written. */
export interface View {
  bounds: Box | null;
  get(x: number, y: number, z: number): BlockState | null;
  top(x: number, z: number, low: number, high: number): number | null;
  inBox(low: number[], high: number[]): [number, number, number, BlockState][];
}

/** The values a step's expressions and parameters are worked out in. */
export type VariableValue = number | number[] | string | boolean | Record<string, unknown> | unknown[];
export type Variables = Record<string, any>;

/** What an expression may read: the anchors of a part, the datums of the model, and the loop/parameter variables. */
export interface Scope {
  reference(id: string, name: string): AnchorValue | undefined;
  datum(kind: string, name: string): number | undefined;
  variable(name: string): VariableValue | undefined;
}

/** The context every step is planned and applied against. */
export interface Ctx {
  materials: Materials;
  catalog?: Catalog;
  seed: number;
  worldSeed: string;
  blockLimit?: number;
  /** The project's site plan, for the steps that leave its regions alone. */
  sitePlan?: SitePlan;
  view: View;
  evaluate(text: string, variables?: Variables): any;
  partBox?(id: string): Box | null | undefined;
  /** The point of the current frame in world space, for the steps that place by it. */
  toWorldPoint?(point: readonly number[]): readonly number[];
}

/** The type an argument declares. */
export type ArgType =
  | 'any'
  | 'material'
  | 'integer'
  | 'scalar'
  | 'boolean'
  | 'string'
  | 'position'
  | 'plan'
  | 'plan2';

/** What a step declares about one of its arguments. */
export interface ArgSpec {
  type: ArgType | (string & {});
  raw?: boolean;
  required?: boolean;
  default?: unknown;
  description?: string;
}

/**
 * The checked arguments of a step. Each one holds the type its declaration
 * names, so a step reads it as that type; the library hands them over before a
 * step has looked at any of them.
 */
export type StepArgs = Record<string, any>;

/** How a step writes a block into the scene. */
export interface Emit {
  put(x: number, y: number, z: number, state: BlockState | null): void;
}

/** What a step plans: the box it claims, and the blocks it writes. */
export interface Plan {
  box?: Box | null;
  refs?: Refs;
  metrics?: Record<string, number>;
  guards?: [number, number, number, BlockState][];
  /** The columns of the footprint the step leaves alone, in its own local cells. */
  preserves?(x: number, z: number): boolean;
  emit(emit: Emit): void;
}

/** One step of the library. */
export interface Step {
  op: string;
  tier?: AssetTier;
  summary: string;
  datum?: boolean;
  part?: boolean;
  args: Record<string, ArgSpec>;
  plan?(args: StepArgs, ctx: Ctx): Plan;
  apply?(args: StepArgs, model: DatumModel, ctx: Ctx, variables?: Variables): void;
}

/** The continuous field a surface is compiled from. */
export interface SurfaceField {
  bounds: { min: number[]; max: number[] };
  /** The Y intervals of the vertical line through a plan point, as [lo, hi, lo, hi, …]. */
  column?(px: number, pz: number): number[] | undefined;
  /** The surface height at a plan point, for a solid below a height. */
  height?(px: number, pz: number): number;
  /** The base of a solid below a height. */
  base?(px: number, pz: number): number;
  /** How thick a solid below a height is. */
  thickness?: number;
  /** Whether the plan point is inside the room the field stands over. */
  room?(px: number, pz: number): boolean;
  /** What the build places by, where the column reads more than it places. */
  own?(px: number, pz: number): number[] | null | undefined;
}

/** The options a field is compiled with. */
export interface CompileOptions {
  detail?: number;
  minFill?: number;
  slab?: boolean;
  stairs?: boolean;
  wall?: boolean;
  face?: 'top' | 'bottom';
  shell?: boolean;
}

/** What the sample columns leave in one row of a cell. */
export interface MeasuredCell {
  covered: number;
  fractions: Float64Array;
  role: 'top' | 'soffit';
  top: number[];
  bottom: number[];
}

/** The bands of material a seam is read against, as [lo, hi] pairs. */
export type Bands = number[][];

/** The bands of one side of a seam, one per sample line. */
export type BandLines = Bands[];

/** What is kept of a row for as long as its column's stamp stands. */
export interface KeptRow {
  stamp: number;
  corners: (StairShape | undefined)[];
  fits: ({ best: number; error: number } | undefined)[];
  shape?: Shape;
}

/** The planes between the rows that the material of a column crosses. */
export interface Crossing {
  quarters: number;
  low: number;
  high: number;
}

/** One column of a compiled surface. */
export interface CompiledColumn {
  x: number;
  z: number;
  yLow: number;
  codes: Uint8Array;
  needs: Uint8Array;
  limits: BandLines[];
  edges: BandLines[];
  stamp: number;
  kept: Map<number, KeptRow>;
  crossing: Map<number, Crossing>;
  samples: number[][] | null;
  ownLines: number[][] | null;
  cells: Map<number, MeasuredCell> | null;
  peers: (CompiledColumn | null)[];
}

/** What a compiled surface holds: its bounds, its columns and how much it fills. */
export interface CompiledSurface {
  min: number[];
  max: number[];
  width: number;
  depth: number;
  columns: Map<number, CompiledColumn>;
  stats: { cells: number; full: number; slabs: number; stairs: number; walls: number };
  wall: boolean;
}

/** One solid cell of a compiled surface, with the shape it takes. */
export interface EmittedShape {
  pos: number[];
  shape: number;
  soffit: boolean;
}
