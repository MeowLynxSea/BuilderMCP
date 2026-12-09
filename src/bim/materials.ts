// Materials for build steps. A step may name one block, an exact state, a
// weighted mix, or a material family: "oak_planks" also provides oak_stairs and
// oak_slab, so a curved part can be compiled into stairs and slabs of the same
// material. Everything is checked against the block catalog while planning.

import { FULL, SHAPES, SLAB_BOTTOM, SLAB_TOP } from './shapes.ts';
import { stateKey, stateOf, validateStateProperties } from '../core/scene.ts';
import type { BlockState, Catalog, Family, Materials, MixEntry, ShapeStates, StateSpec } from './types.ts';

const WOODS = 'oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo|crimson|warped';
const NOT_FULL_CUBE = new RegExp([
  '_leaves$', 'sapling', '_flower$', '_tulip$', '_orchid$', 'dandelion', 'allium', 'azure_bluet', 'cornflower', 'lily_of_the_valley',
  'oxeye_daisy', 'with_rose', 'lily_pad', 'seagrass', 'tall_grass', 'short_grass', ':grass$', 'fern', 'dead_bush', ':brown_mushroom$',
  ':red_mushroom$', 'fungus', 'nether_sprouts', 'torch', '_rail$', 'snow_layer', 'carpet', 'ladder', 'scaffolding', 'brewing_stand',
  ':cake$', 'candle', 'sea_pickle', 'turtle_egg', 'sniffer_egg', 'frogspawn', 'tripwire', 'stonecutter', 'enchanting_table', 'farmland',
  'dirt_path', 'soul_sand', 'honey_block', 'slime_block', ':mud$', 'repeater', 'comparator', ':lever', 'daylight_detector', ':hopper$',
  'sculk_sensor', 'decorated_pot', 'amethyst_cluster', 'amethyst_bud', 'pointed_dripstone', 'lightning_rod', ':bell$', '_chain$', ':cocoa$',
  'sweet_berry_bush', 'cave_vines', 'spore_blossom', 'hanging_roots', 'glow_lichen', 'sculk_vein', 'sculk_catalyst', 'dripleaf',
  'wither_rose', '_bed$', 'respawn_anchor', '_door$', 'trapdoor', ':button', 'pressure_plate', 'sign', 'banner', 'flower_pot',
  'end_rod', ':bamboo$', 'sugar_cane', ':kelp$', ':kelp_plant$', ':cactus$', 'pink_petals', 'wildflowers', 'leaf_litter', 'bush',
  'dry_grass', 'eye_blossom', 'torchflower', 'pitcher_plant', 'vines?$', ':string$', ':cobweb$', ':light$', '_light$', '_head$',
  '_skull$', 'dragon_egg', 'attached_', ':roots$', ':cocoa',
].join('|'));
const RELATIONAL = /_stairs$|_slab$|_wall$|_fence$|_pane$|_bars$/;
const EXCEPTION_FOR_CONNECTION = /_leaves$|:barrier$|carved_pumpkin|jack_o_lantern|:melon$|:pumpkin$|:mud$/;
const PROPERTY_SIGNATURE: Record<string, string[]> = {
  stairs: ['facing', 'half'],
  slab: ['type'],
  wall: ['north', 'east', 'south', 'west'],
  fence: ['north', 'east', 'south', 'west'],
  pane: ['north', 'east', 'south', 'west'],
  gate: ['facing', 'open'],
};

/** The vanilla block family a state belongs to, or null for plain blocks. */
export type BlockFamily = 'stairs' | 'slab' | 'wall' | 'gate' | 'fence' | 'pane';

const withNamespace = (name: string) => (name.includes(':') ? name : `minecraft:${name}`);

export function isFullCube(state: BlockState | null | undefined): boolean {
  if (!state) return false;
  return !NOT_FULL_CUBE.test(state.name) && !classify(state);
}

export function isWooden(state: BlockState): boolean {
  return new RegExp(`:(?:${WOODS})_`).test(state.name);
}

/** Names the vanilla block family a state belongs to, or null for plain blocks. */
export function classify(state: BlockState | null | undefined): BlockFamily | null {
  if (!state) return null;
  const { name, properties = {} } = state;
  if (properties.facing && properties.half && properties.shape !== undefined) return 'stairs';
  if (properties.type === 'bottom' || properties.type === 'top' || properties.type === 'double') return 'slab';
  if (name.endsWith('_wall') || (properties.up !== undefined && properties.north === 'none')) return 'wall';
  if (name.endsWith('_fence_gate')) return 'gate';
  if (name.endsWith('_fence')) return 'fence';
  if (name.endsWith('_pane') || name.endsWith('_bars')) return 'pane';
  return null;
}

export function isExceptionForConnection(state: BlockState): boolean {
  return EXCEPTION_FOR_CONNECTION.test(state.name);
}

/**
 * Collects the blocks a procedure asks for that the catalog does not have.
 *
 * A dry run hands one of these to the materials, so a block the catalog has
 * never heard of is written down and the run carries on, and every one of them
 * can be named at the end instead of only the first.
 */
export interface BlockIssues {
  /** Writes down a block the catalog does not have, with the step that asked for it. */
  record(id: string, label: string): void;
}

export function createMaterials(catalog: Catalog, issues?: BlockIssues): Materials {
  const families = new Map<string, Family>();
  const relationalNames = new Map<string, boolean>();
  const optionsOf = (name: string) => catalog.stateProperties?.(name) ?? null;
  const known = (name: string) => !catalog.blocks || catalog.blocks.has(name);
  const signature = (name: string, kind: string) => {
    const options = optionsOf(name);
    return !options || PROPERTY_SIGNATURE[kind].every(key => options[key]);
  };
  const exact = (input: string | StateSpec, label: string) => {
    const state = stateOf(input);
    if (!known(state.name)) {
      if (!issues) throw new Error(`Unknown block "${state.name}" for ${label}. Search for it with search_palette.`);
      // A block the catalog lacks is written down and planned as it was named,
      // so the rest of the procedure still runs and can be looked at as well.
      issues.record(state.name, label);
      return state;
    }
    validateStateProperties(state, optionsOf(state.name), label);
    return catalog.state(state);
  };

  function resolve(spec: unknown, label = 'material'): MixEntry[] {
    const single = (input: string | StateSpec) => exact(input, label);
    if (typeof spec === 'string') return [{ state: single(spec), weight: 1 }];
    if (spec && typeof (spec as { name?: unknown }).name === 'string') {
      return [{ state: single(spec as StateSpec), weight: 1 }];
    }
    if (Array.isArray(spec) && spec.length) {
      if (spec.every(entry => typeof entry === 'string' || Boolean((entry as { name?: unknown } | null | undefined)?.name))) {
        return spec.map(entry => ({ state: single(entry as string | StateSpec), weight: 1 }));
      }
    } else if (spec && typeof spec === 'object') {
      const entries = Object.entries(spec);
      if (entries.length && entries.every(([, weight]) => typeof weight === 'number' && weight > 0)) {
        return entries.map(([name, weight]) => ({ state: exact(name, label), weight: weight as number }));
      }
    }
    throw new Error(`${label} must be a block ID, a state object, a list of them, or a { block: weight } map.`);
  }

  function family(input: string | StateSpec): Family {
    const { name } = stateOf(input);
    let result = families.get(name);
    if (result) return result;
    const id = withNamespace(name);
    const split = id.indexOf(':') + 1;
    const namespace = id.slice(0, split);
    const stem = id.slice(split).replace(/_(fence_gate|stairs|slab|wall|fence|pane|bars)$/, '');
    const bare = stem.replace(/_planks$/, '').replace(/_block$/, '');
    const forms = [...new Set([stem, bare, stem.replace(/s$/, ''), `${stem}_planks`, `${stem}_block`])];
    const member = (suffix: string, kind: string) => {
      for (const form of forms) {
        const name = `${namespace}${form}_${suffix}`;
        if (known(name) && signature(name, kind)) return name;
      }
      return null;
    };
    // The plain block of the family when there is one, so oak_fence brings oak_planks as its full block.
    result = { base: forms.map(form => `${namespace}${form}`).find(known) ?? id, stairs: member('stairs', 'stairs'), slab: member('slab', 'slab'), wall: member('wall', 'wall'), fence: member('fence', 'fence') };
    families.set(name, result);
    return result;
  }

  /** One state per compiler shape for this family; unsupported kinds fall back to plainer shapes. */
  function shapeStates(input: string | StateSpec): ShapeStates {
    const fam = family(input);
    const base = exact(fam.base, 'material');
    if (issues && !known(fam.base)) {
      // A dry run can place the missing block as a stand-in for each shape.
      // An unsupported shape from a registered family still fails normally.
      const states = SHAPES.map(shape => shape.kind === 'air' ? null : base);
      return { family: fam, states, slab: true, stairs: true, wall: true };
    }
    const pick = (name: string, properties: Record<string, string>) => catalog.state({ name, properties: Object.fromEntries(Object.entries(properties).filter(([key, value]) => {
      const allowed = optionsOf(name)?.[key];
      return allowed === undefined || allowed.includes(value);
    })) });
    const states: (BlockState | null)[] = [];
    states[FULL] = base;
    states[SLAB_BOTTOM] = fam.slab ? pick(fam.slab, { type: 'bottom' }) : states[FULL];
    states[SLAB_TOP] = fam.slab ? pick(fam.slab, { type: 'top' }) : states[FULL];
    for (const [index, shape] of SHAPES.entries()) {
      if (shape.kind === 'stairs') states[index] = fam.stairs ? pick(fam.stairs, { facing: shape.facing, half: shape.half, shape: shape.shape }) : null;
      else if (shape.kind === 'wall') states[index] = fam.wall ? pick(fam.wall, { up: 'true', north: 'none', east: 'none', south: 'none', west: 'none' }) : null;
    }
    return { family: fam, states, slab: Boolean(fam.slab), stairs: Boolean(fam.stairs), wall: Boolean(fam.wall) };
  }

  function detail(input: string | StateSpec, properties?: Record<string, string>, label = 'material'): BlockState {
    const state = stateOf(input);
    return exact({ name: state.name, properties: { ...properties, ...state.properties } }, label);
  }

  function relational(state: BlockState | null): boolean {
    if (!state) return false;
    let flag = relationalNames.get(state.name);
    if (flag === undefined) relationalNames.set(state.name, flag = RELATIONAL.test(state.name) && Boolean(classify(state)));
    return flag;
  }

  return { resolve, family, shapeStates, relational, detail, has: known };
}

/** Deterministic weighted choice per cell, so a mix lays out the same way every run. */
export function picker(mix: MixEntry[], salt = 0) {
  if (mix.length === 1) return () => mix[0].state;
  const total = mix.reduce((sum, entry) => sum + entry.weight, 0);
  return (x: number, y: number, z: number) => {
    let seed = Math.imul(x, 73428767) ^ Math.imul(y, 912931) ^ Math.imul(z, 438289) ^ Math.imul(salt + 1, 2654435761);
    seed = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
    let bucket = ((seed ^ (seed >>> 16)) >>> 0) % Math.round(total * 1000);
    for (const entry of mix) {
      bucket -= entry.weight * 1000;
      if (bucket < 0) return entry.state;
    }
    return mix.at(-1)!.state;
  };
}

export { stateKey };
export type { StateSpec };
