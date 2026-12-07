// Materials for build steps. A step may name one block, an exact state, a
// weighted mix, or a material family: "oak_planks" also provides oak_stairs and
// oak_slab, so a curved part can be compiled into stairs and slabs of the same
// material. Everything is checked against the block catalog while planning.

import { FULL, SHAPES, SLAB_BOTTOM, SLAB_TOP } from './shapes.ts';
import { stateKey } from '../core/scene.ts';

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
const PROPERTY_SIGNATURE = {
  stairs: ['facing', 'half'],
  slab: ['type'],
  wall: ['north', 'east', 'south', 'west'],
  fence: ['north', 'east', 'south', 'west'],
  pane: ['north', 'east', 'south', 'west'],
  gate: ['facing', 'open'],
};

const withNamespace = name => (name.includes(':') ? name : `minecraft:${name}`);

export function isFullCube(state) {
  return Boolean(state) && !NOT_FULL_CUBE.test(state.name) && !classify(state);
}

export function isWooden(state) {
  return new RegExp(`:(?:${WOODS})_`).test(state.name);
}

/** Names the vanilla block family a state belongs to, or null for plain blocks. */
export function classify(state) {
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

export function isExceptionForConnection(state) {
  return EXCEPTION_FOR_CONNECTION.test(state.name);
}

export function createMaterials(catalog) {
  const families = new Map();
  const relationalNames = new Map();
  const optionsOf = name => catalog.stateProperties?.(name) ?? null;
  const known = name => !catalog.blocks || catalog.blocks.has(name);
  const signature = (name, kind) => {
    const options = optionsOf(name);
    return !options || PROPERTY_SIGNATURE[kind].every(key => options[key]);
  };
  const base = (input, label) => {
    const name = withNamespace(input);
    if (!known(name)) throw new Error(`Unknown block "${name}" for ${label}. Search for it with search_palette.`);
    return catalog.state(name);
  };
  const exact = (input, label) => {
    const name = withNamespace(input.name);
    if (!known(name)) throw new Error(`Unknown block "${name}" for ${label}. Search for it with search_palette.`);
    const options = optionsOf(name);
    for (const [key, value] of Object.entries(input.properties ?? {})) {
      if (options && (!options[key] || !options[key].includes(value))) {
        throw new Error(`Block ${name} has no state ${key}=${value} for ${label}. Allowed: ${Object.keys(options).map(property => `${property}=${options[property].join('/')}`).join(', ')}.`);
      }
    }
    return catalog.state({ name, properties: input.properties });
  };

  function resolve(spec, label = 'material') {
    const single = input => (typeof input === 'string' ? base(input, label) : exact(input, label));
    if (typeof spec === 'string' || (spec && typeof spec.name === 'string')) return [{ state: single(spec), weight: 1 }];
    if (Array.isArray(spec) && spec.length) {
      if (spec.every(entry => typeof entry === 'string' || entry?.name)) return spec.map(entry => ({ state: single(entry), weight: 1 }));
    } else if (spec && typeof spec === 'object') {
      const entries = Object.entries(spec);
      if (entries.length && entries.every(([, weight]) => typeof weight === 'number' && weight > 0)) {
        return entries.map(([name, weight]) => ({ state: base(name, label), weight }));
      }
    }
    throw new Error(`${label} must be a block ID, a state object, a list of them, or a { block: weight } map.`);
  }

  function family(input) {
    if (typeof input !== 'string') input = input.name;
    let result = families.get(input);
    if (result) return result;
    const id = withNamespace(input);
    const split = id.indexOf(':') + 1;
    const namespace = id.slice(0, split);
    const stem = id.slice(split).replace(/_(fence_gate|stairs|slab|wall|fence|pane|bars)$/, '');
    const bare = stem.replace(/_planks$/, '').replace(/_block$/, '');
    const forms = [...new Set([stem, bare, stem.replace(/s$/, ''), `${stem}_planks`, `${stem}_block`])];
    const member = (suffix, kind) => {
      for (const form of forms) {
        const name = `${namespace}${form}_${suffix}`;
        if (known(name) && signature(name, kind)) return name;
      }
      return null;
    };
    // The plain block of the family when there is one, so oak_fence brings oak_planks as its full block.
    result = { base: forms.map(form => `${namespace}${form}`).find(known) ?? id, stairs: member('stairs', 'stairs'), slab: member('slab', 'slab'), wall: member('wall', 'wall'), fence: member('fence', 'fence') };
    families.set(input, result);
    return result;
  }

  /** One state per compiler shape for this family; unsupported kinds fall back to plainer shapes. */
  function shapeStates(input) {
    const fam = family(input);
    const pick = (name, properties) => catalog.state({ name, properties: Object.fromEntries(Object.entries(properties).filter(([key, value]) => {
      const allowed = optionsOf(name)?.[key];
      return allowed === undefined || allowed.includes(value);
    })) });
    const states = [];
    states[FULL] = base(fam.base, 'material');
    states[SLAB_BOTTOM] = fam.slab ? pick(fam.slab, { type: 'bottom' }) : states[FULL];
    states[SLAB_TOP] = fam.slab ? pick(fam.slab, { type: 'top' }) : states[FULL];
    for (const [index, shape] of SHAPES.entries()) {
      if (shape.kind === 'stairs') states[index] = fam.stairs ? pick(fam.stairs, { facing: shape.facing, half: shape.half, shape: shape.shape }) : null;
      else if (shape.kind === 'wall') states[index] = fam.wall ? pick(fam.wall, { up: 'true', north: 'none', east: 'none', south: 'none', west: 'none' }) : null;
    }
    return { family: fam, states, slab: Boolean(fam.slab), stairs: Boolean(fam.stairs), wall: Boolean(fam.wall) };
  }

  /** A state with whichever of the given properties the block has, for details such as persistent leaves or a log's axis. */
  function detail(input, properties, label = 'material') {
    const name = withNamespace(typeof input === 'string' ? input : input.name);
    if (!known(name)) throw new Error(`Unknown block "${name}" for ${label}. Search for it with search_palette.`);
    const options = optionsOf(name);
    return catalog.state({ name, properties: Object.fromEntries(Object.entries(properties ?? {}).filter(([key, value]) => !options || options[key]?.includes(value))) });
  }

  function relational(state) {
    let flag = relationalNames.get(state.name);
    if (flag === undefined) relationalNames.set(state.name, flag = RELATIONAL.test(state.name) && Boolean(classify(state)));
    return flag;
  }

  return { resolve, family, shapeStates, relational, detail, has: known };
}

/** Deterministic weighted choice per cell, so a mix lays out the same way every run. */
export function picker(mix, salt = 0) {
  if (mix.length === 1) return () => mix[0].state;
  const total = mix.reduce((sum, entry) => sum + entry.weight, 0);
  return (x, y, z) => {
    let seed = Math.imul(x, 73428767) ^ Math.imul(y, 912931) ^ Math.imul(z, 438289) ^ Math.imul(salt + 1, 2654435761);
    seed = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
    let bucket = ((seed ^ (seed >>> 16)) >>> 0) % Math.round(total * 1000);
    for (const entry of mix) {
      bucket -= entry.weight * 1000;
      if (bucket < 0) return entry.state;
    }
    return mix.at(-1).state;
  };
}

export { stateKey };
