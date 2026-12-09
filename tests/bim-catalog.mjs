// A block catalog with the vanilla state properties the build steps rely on, and scenes built from rows.
import { BuildScene, emptyProject } from '../src/core/scene.ts';
import { planProcedure } from '../src/bim/procedure.ts';
import { modelOf } from '../src/bim/model.ts';

const horizontal = ['north', 'south', 'west', 'east'];
const stairs = { facing: horizontal, half: ['bottom', 'top'], shape: ['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right'], waterlogged: ['false', 'true'] };
const slab = { type: ['bottom', 'top', 'double'], waterlogged: ['false', 'true'] };
const walls = { up: ['true', 'false'], ...Object.fromEntries(horizontal.map(side => [side, ['none', 'low', 'tall']])), waterlogged: ['false', 'true'] };
const cross = { ...Object.fromEntries(horizontal.map(side => [side, ['false', 'true']])), waterlogged: ['false', 'true'] };
// Defaults follow the game's, so a log stands upright and a door faces north unless a step says otherwise.
const log = { axis: ['y', 'x', 'z'] };
const leaves = { persistent: ['true', 'false'], distance: ['1', '2', '3', '4', '5', '6', '7'] };
const door = { facing: horizontal, half: ['lower', 'upper'], hinge: ['left', 'right'], open: ['false', 'true'], powered: ['false', 'true'] };
const woods = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'cherry'];
const defs = {
  oak_planks: {}, spruce_planks: {}, cobblestone: {}, stone_bricks: {}, stone: {}, granite: {}, smooth_sandstone: {}, quartz_block: {}, glass: {}, gold_block: {},
  dirt: {}, grass_block: { snowy: ['true', 'false'] }, sand: {}, gravel: {}, clay: {}, snow_block: {}, deepslate: {},
  water: { level: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15'] },
  short_grass: {}, fern: {}, poppy: {}, dandelion: {}, torch: {},
  oak_fence: cross, spruce_fence: cross, nether_brick_fence: cross, glass_pane: cross, iron_bars: cross,
  cobblestone_wall: walls, stone_brick_wall: walls, oak_door: door, spruce_door: door,
  oak_fence_gate: { facing: horizontal, open: ['false', 'true'], powered: ['false', 'true'], in_wall: ['false', 'true'] },
};
for (const wood of woods) {
  defs[`${wood}_log`] = log;
  defs[`${wood}_leaves`] = leaves;
  defs[`${wood}_stairs`] = stairs;
  defs[`${wood}_slab`] = slab;
}
Object.assign(defs, { cobblestone_stairs: stairs, stone_brick_stairs: stairs, smooth_sandstone_stairs: stairs, granite_stairs: stairs, quartz_stairs: stairs, cobblestone_slab: slab, stone_brick_slab: slab, granite_slab: slab, quartz_slab: slab, sandstone_slab: slab });

/** Rejects unknown blocks and unknown states, as the editor's catalog does. */
export const catalog = {
  blocks: new Map(Object.keys(defs).map(name => [`minecraft:${name}`, {}])),
  state(input) {
    const name = (typeof input === 'string' ? input : input.name).replace(/^minecraft:/, '');
    if (!defs[name]) throw new Error(`Unknown block ${name}`);
    const properties = {};
    for (const [key, values] of Object.entries(defs[name])) properties[key] = values[0];
    if (typeof input === 'object') {
      for (const [key, value] of Object.entries(input.properties ?? {})) {
        if (!defs[name][key]) throw new Error(`Block minecraft:${name} has no state ${key}`);
        if (!defs[name][key].includes(value)) throw new Error(`Block minecraft:${name} has no state ${key}=${value}`);
        properties[key] = value;
      }
    }
    return Object.keys(properties).length ? { name: `minecraft:${name}`, properties } : { name: `minecraft:${name}` };
  },
  stateProperties(name) {
    return defs[name.replace(/^minecraft:/, '')] ?? null;
  },
};

/** A scene holding [x, y, z, block] rows. */
export function sceneOf(rows = []) {
  const scene = new BuildScene(emptyProject());
  for (const [x, y, z, name] of rows) scene.blocks.set(`${x},${y},${z}`, { pos: [x, y, z], state: typeof name === 'string' ? catalog.state(name) : name, blockEntity: null });
  return scene;
}

/** Rows for every cell of a box, corners included. */
export function rowsOf([x0, y0, z0], [x1, y1, z1], name) {
  const rows = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) rows.push([x, y, z, name]);
  return rows;
}

/** Plans a procedure against a scene without writing anything. */
export function plan(scene, procedure, options = {}) {
  return planProcedure(procedure, { model: modelOf(scene), scene, catalog, ...options });
}

/** Runs a procedure the way the build tool does: planned, written as one change, then taken into the ledger. */
export async function build(scene, procedure, { only, dryRun, limits, sitePlan } = {}) {
  const result = plan(scene, procedure, { only, dryRun, limits, sitePlan });
  if (!dryRun) {
    result.commit();
    await scene.setBlocks(result.entries.map(([x, y, z, state]) => ({ pos: [x, y, z], state })), state => catalog.state(state));
  }
  return result.summary();
}

/** The block name at a cell, or air. */
export const blockAt = (scene, x, y, z) => scene.blocks.get(`${x},${y},${z}`)?.state.name.replace(/^minecraft:/, '') ?? 'air';

/** The states a plan writes, keyed by cell. */
export const statesOf = entries => new Map(entries.map(([x, y, z, state]) => [`${x},${y},${z}`, state]));

