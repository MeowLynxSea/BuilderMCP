import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BuildScene, emptyProject } from '../src/core/scene.ts';
import { decodeNativeProject, encodeNativeProject } from '../src/core/native-project.ts';
import { compareWorkspaces, ProjectVersions } from '../src/core/project-versions.ts';
import { evaluate, evaluateCondition } from '../src/bim/expression.ts';
import { createMaterials } from '../src/bim/materials.ts';
import {
  composeTransforms, createMaterialMapper, FACINGS, inverseTransformBlockState, inverseTransformPoint,
  resolveTransform, transformBlockState, transformPoint,
} from '../src/bim/transform.ts';
import { BUILTIN_ASSEMBLIES, BUILTIN_ASSETS, BUILTIN_COMPONENTS } from '../src/bim/library/builtins.ts';
import { captureVoxelAsset, createAssetRegistry, parseAsset, projectAssetsOf, saveProjectAsset } from '../src/bim/assets.ts';
import { modelOf } from '../src/bim/model.ts';
import { planPartUpdate, planProcedure } from '../src/bim/procedure.ts';
import { editorMcp } from '../src/editor/editor-mcp.ts';
import { BlockCatalog } from '../src/packs/resource-pack.ts';

// Strict vanilla block catalog covering all blocks referenced by primitives, built-in components & assemblies.
const horizontal = ['north', 'south', 'west', 'east'];
const stairs = { facing: horizontal, half: ['bottom', 'top'], shape: ['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right'], waterlogged: ['false', 'true'] };
const slab = { type: ['bottom', 'top', 'double'], waterlogged: ['false', 'true'] };
const walls = { up: ['true', 'false'], ...Object.fromEntries(horizontal.map(side => [side, ['none', 'low', 'tall']])), waterlogged: ['false', 'true'] };
const cross = { ...Object.fromEntries(horizontal.map(side => [side, ['false', 'true']])), waterlogged: ['false', 'true'] };
const log = { axis: ['y', 'x', 'z'] };
const door = { facing: horizontal, half: ['lower', 'upper'], hinge: ['left', 'right'], open: ['false', 'true'], powered: ['false', 'true'] };
const trapdoor = { facing: horizontal, half: ['bottom', 'top'], open: ['false', 'true'], powered: ['false', 'true'], waterlogged: ['false', 'true'] };
const fenceGate = { facing: horizontal, open: ['false', 'true'], powered: ['false', 'true'], in_wall: ['false', 'true'] };
const lantern = { hanging: ['false', 'true'], waterlogged: ['false', 'true'] };
const chest = { facing: horizontal, type: ['single', 'left', 'right'], waterlogged: ['false', 'true'] };
const banner = { rotation: Array.from({ length: 16 }, (_, i) => String(i)) };
const woods = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'cherry'];

const defs = {
  stone: {}, cobblestone: {}, stone_bricks: {}, mossy_stone_bricks: {}, cracked_stone_bricks: {}, chiseled_stone_bricks: {},
  granite: {}, polished_granite: {}, andesite: {}, polished_andesite: {}, diorite: {}, polished_diorite: {},
  deepslate: {}, cobbled_deepslate: {}, deepslate_bricks: {}, deepslate_tiles: {}, polished_deepslate: {},
  bricks: {}, smooth_sandstone: {}, sandstone: {}, quartz_block: {}, smooth_quartz: {},
  white_concrete: {}, light_gray_concrete: {}, gray_concrete: {}, terracotta: {},
  dirt: {}, grass_block: { snowy: ['false', 'true'] }, gravel: {}, sand: {}, clay: {}, glass: {}, gold_block: {},
  iron_bars: cross, glass_pane: cross, white_stained_glass_pane: cross,
  cobblestone_wall: walls, stone_brick_wall: walls, brick_wall: walls, deepslate_tile_wall: walls, deepslate_brick_wall: walls, cobbled_deepslate_wall: walls,
  cobblestone_stairs: stairs, stone_brick_stairs: stairs, brick_stairs: stairs, deepslate_tile_stairs: stairs, deepslate_brick_stairs: stairs, cobbled_deepslate_stairs: stairs, smooth_sandstone_stairs: stairs, quartz_stairs: stairs, granite_stairs: stairs,
  cobblestone_slab: slab, stone_brick_slab: slab, brick_slab: slab, deepslate_tile_slab: slab, deepslate_brick_slab: slab, cobbled_deepslate_slab: slab, smooth_sandstone_slab: slab, quartz_slab: slab, granite_slab: slab,
  lantern, soul_lantern: lantern,
  campfire: { facing: horizontal, lit: ['true', 'false'], signal_fire: ['false', 'true'], waterlogged: ['false', 'true'] },
  chain: { axis: ['y', 'x', 'z'], waterlogged: ['false', 'true'] },
  torch: {},
  chest, trapped_chest: chest, white_banner: banner,
};
for (const wood of woods) {
  defs[`${wood}_planks`] = {};
  defs[`${wood}_log`] = log;
  defs[`stripped_${wood}_log`] = log;
  defs[`${wood}_wood`] = log;
  defs[`${wood}_stairs`] = stairs;
  defs[`${wood}_slab`] = slab;
  defs[`${wood}_fence`] = cross;
  defs[`${wood}_fence_gate`] = fenceGate;
  defs[`${wood}_door`] = door;
  defs[`${wood}_trapdoor`] = trapdoor;
}

const fullCatalog = {
  blocks: new Map(Object.keys(defs).map(name => [`minecraft:${name}`, {}])),
  state(input) {
    const name = (typeof input === 'string' ? input : input.name).replace(/^minecraft:/, '');
    if (!defs[name]) throw new Error(`Unknown block ${name}`);
    const properties = {};
    for (const [key, values] of Object.entries(defs[name])) properties[key] = values[0];
    if (typeof input === 'object' && input.properties) {
      for (const [key, value] of Object.entries(input.properties)) {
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

function makeScene(rows = []) {
  const scene = new BuildScene(emptyProject());
  for (const [x, y, z, state, blockEntity = null] of rows) {
    scene.blocks.set(`${x},${y},${z}`, {
      pos: [x, y, z],
      state: typeof state === 'string' ? fullCatalog.state(state) : fullCatalog.state(state),
      blockEntity,
    });
  }
  return scene;
}

function makeMcp(scene, extra = {}) {
  let access = 'read_write';
  const call = editorMcp(() => scene, {
    access: () => access,
    catalog: () => fullCatalog,
    projectInfo: () => ({ name: scene.name, blockCount: scene.blocks.size }),
    openProjects: () => [],
    cameraInfo: () => null,
    packs: () => [],
    status() {},
    ...extra,
  });
  return { call, setAccess: next => { access = next; } };
}

const blockAt = (scene, x, y, z) => scene.blocks.get(`${x},${y},${z}`)?.state.name.replace(/^minecraft:/, '') ?? 'air';

test('expressions support strings, booleans, comparisons, logical operators and when conditions', () => {
  const vars = { stories: 2, roof_kind: 'gable', has_porch: true, empty: false };
  const scope = { variable: name => vars[name], reference: () => undefined, datum: () => undefined };
  const evalFn = expr => evaluate(expr.trim().replace(/^=\s*/, ''), scope);
  assert.equal(evaluate('stories >= 2 && has_porch', scope), true);
  assert.equal(evaluate('stories == 1 || roof_kind == "gable"', scope), true);
  assert.equal(evaluate("roof_kind != 'hip' && !empty", scope), true);
  assert.equal(evaluate('stories < 2', scope), false);
  assert.equal(evaluate('!has_porch || stories == 3', scope), false);
  assert.equal(evaluate('1 + 2 * 3 == 7', scope), true);
  assert.equal(evaluateCondition('stories >= 2 && roof_kind == "gable"', evalFn), true);
  assert.equal(evaluateCondition('stories > 2', evalFn), false);
  assert.equal(evaluateCondition(true, evalFn), true);
  assert.equal(evaluateCondition(false, evalFn), false);
  assert.equal(evaluateCondition(undefined, evalFn), true);
});

test('D4 transforms, inverse transforms, composeTransforms and family-aware material_map are algebraically exact', () => {
  const mirrors = ['none', 'x', 'z'];
  const rotations = [0, 90, 180, 270];
  const samplePoints = [[0, 0, 0], [3, 2, -5], [-4, 7, 1], [1, -2, 6]];
  const sampleStates = [
    fullCatalog.state({ name: 'oak_stairs', properties: { facing: 'east', half: 'top', shape: 'outer_left' } }),
    fullCatalog.state({ name: 'oak_door', properties: { facing: 'south', half: 'lower', hinge: 'left' } }),
    fullCatalog.state({ name: 'cobblestone_wall', properties: { north: 'tall', east: 'low', south: 'none', west: 'none' } }),
    fullCatalog.state({ name: 'oak_log', properties: { axis: 'x' } }),
  ];

  // Round-trip every transform with its inverse.
  for (const mirror of mirrors) {
    for (const rotation of rotations) {
      const tx = resolveTransform({ at: [10, 64, -20], rotation, mirror });
      for (const p of samplePoints) {
        const world = transformPoint(p, tx);
        assert.deepEqual(inverseTransformPoint(world, tx), p);
      }
      for (const state of sampleStates) {
        const worldState = transformBlockState(state, tx);
        assert.deepEqual(inverseTransformBlockState(worldState, tx), state);
      }
    }
  }

  // Exhaustive D4 composition check: composeTransforms(outer, inner) == outer(inner(p)) for all 12x12 pairs.
  for (const m1 of mirrors) {
    for (const r1 of rotations) {
      const outer = resolveTransform({ at: [7, 12, -3], rotation: r1, mirror: m1 });
      for (const m2 of mirrors) {
        for (const r2 of rotations) {
          const inner = resolveTransform({ at: [-2, 4, 5], rotation: r2, mirror: m2 });
          const composed = composeTransforms([outer, inner]);
          for (const p of samplePoints) {
            const sequential = transformPoint(transformPoint(p, inner), outer);
            const direct = transformPoint(p, composed);
            assert.deepEqual(direct, sequential, `outer=(${m1},${r1}) inner=(${m2},${r2}) point=${p}`);
          }
          for (const state of sampleStates) {
            const sequential = transformBlockState(transformBlockState(state, inner), outer);
            const direct = transformBlockState(state, composed);
            assert.deepEqual(direct, sequential, `state outer=(${m1},${r1}) inner=(${m2},${r2}) ${state.name}`);
          }
        }
      }
    }
  }

  // Family-aware material mapper replaces planks, stairs, slabs, fences, doors, trapdoors, logs and masonry variants.
  const mapper = createMaterialMapper({ oak_planks: 'spruce_planks', cobblestone: 'stone_bricks' }, createMaterials(fullCatalog), fullCatalog);
  assert.equal(mapper(fullCatalog.state('oak_planks')).name, 'minecraft:spruce_planks');
  const mappedStairs = mapper(fullCatalog.state({ name: 'oak_stairs', properties: { facing: 'north', half: 'top' } }));
  assert.equal(mappedStairs.name, 'minecraft:spruce_stairs');
  assert.equal(mappedStairs.properties.facing, 'north');
  assert.equal(mappedStairs.properties.half, 'top');
  assert.equal(mapper(fullCatalog.state('oak_slab')).name, 'minecraft:spruce_slab');
  assert.equal(mapper(fullCatalog.state('oak_fence')).name, 'minecraft:spruce_fence');
  assert.equal(mapper(fullCatalog.state('oak_door')).name, 'minecraft:spruce_door');
  assert.equal(mapper(fullCatalog.state('oak_trapdoor')).name, 'minecraft:spruce_trapdoor');
  assert.equal(mapper(fullCatalog.state('oak_log')).name, 'minecraft:spruce_log');
  assert.equal(mapper(fullCatalog.state('cobblestone_stairs')).name, 'minecraft:stone_brick_stairs');
  assert.equal(mapper(fullCatalog.state('cobblestone_wall')).name, 'minecraft:stone_brick_wall');
  assert.equal(mapper(fullCatalog.state('glass_pane')).name, 'minecraft:glass_pane');
});

test('array primitive supports linear, grid, radial modes, part source, rotation, mirror_alternate and material_map', async () => {
  const scene = makeScene();
  const { call } = makeMcp(scene);

  // Linear array from a named part with step_rotation and material_map.
  const linear = await call('build', {
    procedure: {
      steps: [
        { op: 'set', id: 'seed_stair', cells: [[0, 0, 0]], material: { name: 'oak_stairs', properties: { facing: 'south' } } },
        { op: 'array', id: 'stair_row', part: 'seed_stair', mode: 'linear', count: 4, step: [3, 0, 0], step_rotation: 90, include_source: false, material_map: { oak_planks: 'spruce_planks' } },
      ],
    },
  });
  assert.equal(linear.parts.length, 2);
  assert.equal(blockAt(scene, 0, 0, 0), 'oak_stairs');
  assert.equal(blockAt(scene, 3, 0, 0), 'spruce_stairs');
  assert.equal(scene.blocks.get('3,0,0').state.properties.facing, 'west');
  assert.equal(scene.blocks.get('6,0,0').state.properties.facing, 'north');
  assert.equal(scene.blocks.get('9,0,0').state.properties.facing, 'east');

  // Grid array from a box.
  await call('build', {
    procedure: {
      steps: [
        { op: 'fill', from: [0, 5, 0], to: [0, 5, 0], material: 'stone_bricks' },
        { op: 'array', id: 'pillar_grid', from: [0, 5, 0], to: [0, 5, 0], mode: 'grid', counts: [3, 1, 2], spacing: [4, 0, 4], include_source: false },
      ],
    },
  });
  assert.equal(blockAt(scene, 8, 5, 4), 'stone_bricks');
  assert.equal(blockAt(scene, 4, 5, 4), 'stone_bricks');

  // Radial array around a center.
  await call('build', {
    procedure: {
      steps: [
        { op: 'fill', id: 'post', from: [0, 10, 0], to: [0, 11, 0], material: 'cobblestone' },
        { op: 'array', id: 'ring', part: 'post', mode: 'radial', count: 4, center: [20, 10, 20], radius: 5, rotate_instances: true },
      ],
    },
  });
  const ringPart = await call('get_model', { part: 'ring' });
  assert.equal(ringPart.blocks, 8);
});

test('array copies a source round a center keeping its own phase, four ways and eight', async () => {
  const shape = [[2, 10, 1], [3, 10, 1], [2, 10, 2]];
  const cellsOf = scene => [...scene.blocks.values()]
    .filter(block => block.pos[1] === 10)
    .map(block => `${block.pos[0]},${block.pos[2]}`)
    .sort();
  // The four quarter turns of a point about the origin, and the four mirrors with them.
  const turns = (x, z) => [[x, z], [-z, x], [-x, -z], [z, -x]];
  const orbit = (x, z) => [...turns(x, z), ...turns(x, -z)];

  // radial with preserve_phase: the source keeps its angle and distance, and the
  // copies are that source turned about the center.
  const scene = makeScene();
  const { call } = makeMcp(scene);
  await call('build', {
    procedure: {
      steps: [
        { op: 'set', id: 'seed', cells: shape, material: 'stone_bricks' },
        { op: 'array', id: 'quad', part: 'seed', mode: 'radial', preserve_phase: true, center: [0, 0], count: 4, sweep: 360 },
      ],
    },
  });
  assert.deepEqual(cellsOf(scene), [
    '-1,2', '-1,3', '-2,-1', '-2,-2', '-2,2', '-3,-1',
    '1,-2', '1,-3', '2,-2', '2,1', '2,2', '3,1',
  ]);
  // Every cell stands where the source stands turned about the center.
  for (const [x, z] of cellsOf(scene).map(cell => cell.split(',').map(Number))) {
    for (const [tx, tz] of turns(x, z)) assert.ok(cellsOf(scene).includes(`${tx},${tz}`), `${x},${z} misses ${tx},${tz}`);
  }

  // symmetry mode, four ways: the same copies, from the mode of its own.
  const quad = makeScene();
  const { call: quadCall } = makeMcp(quad);
  await quadCall('build', {
    procedure: {
      steps: [
        { op: 'set', id: 'seed', cells: shape, material: 'stone_bricks' },
        { op: 'array', id: 'quad', part: 'seed', mode: 'symmetry', folds: 4, center: [0, 0] },
      ],
    },
  });
  assert.deepEqual(cellsOf(quad), cellsOf(scene));

  // symmetry mode, eight ways: the mirrors come with the turns.
  const eight = makeScene();
  const { call: eightCall } = makeMcp(eight);
  await eightCall('build', {
    procedure: {
      steps: [
        { op: 'set', id: 'seed', cells: shape, material: 'stone_bricks' },
        { op: 'array', id: 'eight', part: 'seed', mode: 'symmetry', folds: 8, center: [0, 0] },
      ],
    },
  });
  const eightCells = cellsOf(eight);
  assert.equal(eightCells.length, 20);
  for (const [x, z] of eightCells.map(cell => cell.split(',').map(Number))) {
    for (const [tx, tz] of orbit(x, z)) assert.ok(eightCells.includes(`${tx},${tz}`), `${x},${z} misses ${tx},${tz}`);
  }

  // A square center that is not the origin, and a source that is not square.
  const off = makeScene();
  const { call: offCall } = makeMcp(off);
  await offCall('build', {
    procedure: {
      steps: [
        { op: 'fill', id: 'hall', from: [11, 10, 11], to: [13, 10, 12], material: 'cobblestone' },
        { op: 'array', id: 'quad', part: 'hall', mode: 'symmetry', folds: 4, center: [10, 10] },
      ],
    },
  });
  // The hall turns about the center, so its 3×2 footprint becomes 2×3.
  assert.ok(off.blocks.has('9,10,11'));
  assert.ok(off.blocks.has('8,10,13'));
  assert.ok(off.blocks.has('11,10,9'));
  assert.ok(off.blocks.has('12,10,7'));
  assert.ok(off.blocks.has('7,10,8'));

  // Arguments that do not fit the mode are refused with the reason.
  await assert.rejects(call('build', {
    procedure: { steps: [{ op: 'set', id: 'seed', cells: shape, material: 'stone_bricks' }, { op: 'array', part: 'seed', mode: 'radial', preserve_phase: true, center: [0, 0], count: 4, radius: 8 }] },
  }), /radius does not apply/);
  await assert.rejects(call('build', {
    procedure: { steps: [{ op: 'set', id: 'seed', cells: shape, material: 'stone_bricks' }, { op: 'array', part: 'seed', mode: 'radial', preserve_phase: true, center: [0, 0], count: 8, sweep: 360 }] },
  }), /whole quarter turn/);
  await assert.rejects(call('build', {
    procedure: { steps: [{ op: 'set', id: 'seed', cells: shape, material: 'stone_bricks' }, { op: 'array', part: 'seed', mode: 'symmetry', folds: 4, center: [0, 0], count: 4 }] },
  }), /count, radius, start_angle and sweep do not apply/);
  await assert.rejects(call('build', {
    procedure: { steps: [{ op: 'set', id: 'seed', cells: shape, material: 'stone_bricks' }, { op: 'array', part: 'seed', mode: 'symmetry', folds: 4, center: [0, 0], folds: 6 }] },
  }), /folds must be one of 4, 8/);
});

test('overlapping symmetry copies preserve source blocks and give solid cells precedence over air', async () => {
  const scene = makeScene();
  const { call } = makeMcp(scene);
  await call('build', { procedure: [
    { op: 'set', id: 'seed', cells: [[-1, 10, -1], [1, 10, 1]], material: 'stone' },
    { op: 'array', part: 'seed', mode: 'symmetry', center: [0, 0], skip_air: false },
  ] });
  assert.deepEqual([...scene.blocks.keys()].sort(), ['-1,10,-1', '-1,10,1', '1,10,-1', '1,10,1']);
  for (const x of [-1, 1]) for (const z of [-1, 1]) assert.equal(blockAt(scene, x, 10, z), 'stone');

  const destination = makeScene([[0, 10, 2, 'glass']]);
  await makeMcp(destination).call('build', { procedure: [
    { op: 'set', id: 'seed', cells: [[-2, 10, -1], [2, 10, 1]], material: 'stone' },
    { op: 'array', part: 'seed', mode: 'symmetry', center: [0, 0], skip_air: false },
  ] });
  assert.equal(blockAt(destination, 0, 10, 2), 'air');
  assert.deepEqual([...destination.blocks.keys()].sort(), ['-1,10,2', '-2,10,-1', '1,10,-2', '2,10,1']);
});

test('radial preserve_phase honors signed and multi-turn sweeps', async () => {
  const signed = async sweep => {
    const scene = makeScene([[-1, 10, -1, 'stone'], [1, 10, 1, 'gold_block']]);
    await makeMcp(scene).call('build', { procedure: [{
      op: 'array', from: [-1, 10, -1], to: [1, 10, 1], mode: 'radial', preserve_phase: true, center: [0, 0], count: 4, sweep,
    }] });
    return scene;
  };
  assert.equal(blockAt(await signed(360), 1, 10, -1), 'gold_block');
  assert.equal(blockAt(await signed(-360), 1, 10, -1), 'stone');
  const twice = await signed(720);
  assert.deepEqual([...twice.blocks.keys()].sort(), ['-1,10,-1', '1,10,1']);
});

test('all 10 built-in components and 5 built-in assemblies instantiate cleanly across orientations, mirrors and branches', async () => {
  assert.equal(BUILTIN_COMPONENTS.length, 10);
  assert.equal(BUILTIN_ASSEMBLIES.length, 5);

  for (const comp of BUILTIN_COMPONENTS) {
    const scene = makeScene();
    const { call } = makeMcp(scene);
    const res = await call('build', {
      procedure: { steps: [{ component: comp.id, id: `inst_${comp.id}`, at: [0, 64, 0] }] },
    });
    assert.ok(scene.blocks.size > 0, `Built-in component "${comp.id}" should place blocks`);
    const part = await call('get_model', { part: `inst_${comp.id}` });
    assert.equal(part.tier, 'component');
    assert.equal(part.assetId, `builtin:${comp.id}`);
    assert.ok(part.children.length > 0, `Component "${comp.id}" should have child primitive parts`);
    assert.equal(res.parts.length, 1);
    assert.equal(res.parts[0].tier, 'component');
  }

  for (const asm of BUILTIN_ASSEMBLIES) {
    const scene = makeScene();
    const { call } = makeMcp(scene);
    await call('build', {
      procedure: { steps: [{ assembly: asm.id, id: `inst_${asm.id}`, at: [0, 64, 0] }] },
    });
    assert.ok(scene.blocks.size > 0, `Built-in assembly "${asm.id}" should place blocks`);
    const part = await call('get_model', { part: `inst_${asm.id}` });
    assert.equal(part.tier, 'assembly');
    assert.equal(part.assetId, `builtin:${asm.id}`);
    assert.ok(part.children.length > 0, `Assembly "${asm.id}" should have children`);
  }

  // Orientation & mirror invariance on timber_cottage.
  const counts = [];
  for (const facing of FACINGS) {
    const scene = makeScene();
    const { call } = makeMcp(scene);
    await call('build', {
      procedure: { steps: [{ assembly: 'timber_cottage', id: 'cottage', at: [0, 64, 0], facing }] },
    });
    counts.push(scene.blocks.size);
  }
  assert.equal(new Set(counts).size, 1, `timber_cottage block count should be invariant across facings: ${counts}`);

  // Conditional branches & material_map on timber_cottage.
  const compactScene = makeScene();
  const { call: callCompact } = makeMcp(compactScene);
  await callCompact('build', {
    procedure: {
      steps: [{
        assembly: 'timber_cottage',
        id: 'small_house',
        at: [0, 64, 0],
        mirror: 'x',
        params: { wall_height: 4, has_porch: false, has_chimney: false, has_dormer: false },
        material_map: { oak_planks: 'birch_planks', cobblestone: 'stone_bricks' },
      }],
    },
  });
  const smallInfo = await callCompact('get_model', { part: 'small_house' });
  assert.ok(!smallInfo.children.includes('small_house__porch'));
  assert.ok(!smallInfo.children.includes('small_house__chimney'));
  assert.ok(compactScene.blocks.size < counts[0]);
  const blockNames = new Set([...compactScene.blocks.values()].map(b => b.state.name));
  assert.ok(!blockNames.has('minecraft:oak_planks'), 'material_map should replace oak_planks');
  assert.ok(blockNames.has('minecraft:birch_planks'), 'material_map should produce birch_planks');

  const doorwayScene = makeScene();
  const { call: buildDoorway } = makeMcp(doorwayScene);
  await buildDoorway('build', { procedure: { steps: [{ component: 'arched_doorway', id: 'portal', at: [0, 64, 0] }] } });
  const doorwayDoors = [...doorwayScene.blocks.values()].filter(block => block.state.name === 'minecraft:oak_door');
  assert.deepEqual(doorwayDoors.map(block => block.pos).sort((a, b) => a[1] - b[1]), [[0, 64, -2], [0, 65, -2]]);
  assert.equal(blockAt(doorwayScene, 0, 64, -1), 'air', 'the front arch opening should stay clear in front of the recessed door');
  assert.equal(blockAt(doorwayScene, 0, 65, -1), 'air', 'the arch opening above the door should not be bridged by a lintel');
  assert.equal(blockAt(doorwayScene, 0, 64, -2), 'oak_door');

  const pavilionScene = makeScene();
  const { call: buildPavilion } = makeMcp(pavilionScene);
  await buildPavilion('build', { procedure: { steps: [{ assembly: 'courtyard_pavilion', id: 'garden_pavilion', at: [0, 64, 0] }] } });
  for (const [x, z] of [[-4, -4], [4, -4], [-4, 4], [4, 4]]) {
    assert.equal(blockAt(pavilionScene, x, 65, z), 'stone_bricks', `column footing should sit on the plinth at ${x},${z}`);
    assert.equal(blockAt(pavilionScene, x, 66, z), 'oak_log', `column shaft should start above the footing at ${x},${z}`);
    assert.equal(blockAt(pavilionScene, x, 70, z), 'oak_log', `capital should meet the eave beam at ${x},${z}`);
  }
  assert.ok([...pavilionScene.blocks.values()].some(({ pos, state }) => pos[1] === 71 && state.name === 'minecraft:deepslate_tile_stairs'), 'the roof should begin directly above the eave beam');

  const pointedWindowScene = makeScene();
  const { call: buildPointedWindow } = makeMcp(pointedWindowScene);
  await buildPointedWindow('build', {
    procedure: { steps: [{ component: 'framed_window', id: 'wide_pointed', at: [0, 64, 0], params: { width: 9, height: 2, arch: 'pointed' } }] },
  });
  assert.ok(pointedWindowScene.blocks.size > 0);

  const chimneyScene = makeScene();
  const { call: buildChimney } = makeMcp(chimneyScene);
  await buildChimney('build', { procedure: { steps: [{ component: 'chimney', id: 'smoke_test', at: [0, 64, 0] }] } });
  assert.equal(blockAt(chimneyScene, 0, 70, 0), 'cobblestone');
  assert.equal(blockAt(chimneyScene, 0, 72, 0), 'air');
  assert.equal(blockAt(chimneyScene, -1, 72, -1), 'stone_bricks');

  const lampScene = makeScene();
  const { call: buildLamp } = makeMcp(lampScene);
  await buildLamp('build', { procedure: { steps: [{ component: 'lamp_post', id: 'street_lamp', at: [0, 64, 0] }] } });
  assert.equal(blockAt(lampScene, -1, 64, -1), 'stone_bricks');
  assert.equal(blockAt(lampScene, 0, 68, 0), 'lantern');

  // Watchtower cap enum branches ('cone', 'dome', 'flat', 'none').
  for (const cap of ['cone', 'dome', 'flat', 'none']) {
    const s = makeScene();
    const { call } = makeMcp(s);
    await call('build', {
      procedure: { steps: [{ assembly: 'watchtower', id: 'wt', at: [0, 64, 0], params: { cap, has_buttresses: cap === 'cone' } }] },
    });
    assert.ok(s.blocks.size > 0, `watchtower cap=${cap} should place blocks`);
  }
});

test('three-tier rules enforce strict hierarchy, scope precedence, custom inline components and world-transformed anchors', async () => {
  const scene = makeScene();
  const { call } = makeMcp(scene);

  // Component cannot instantiate an Assembly.
  await assert.rejects(
    call('build', {
      procedure: {
        components: {
          bad_comp: {
            steps: [{ assembly: 'timber_cottage' }],
          },
        },
        steps: [{ component: 'bad_comp' }],
      },
    }),
    /cannot instantiate assembly/,
  );

  // Cyclic recursion is rejected cleanly.
  await assert.rejects(
    call('build', {
      procedure: {
        components: {
          loop_a: { steps: [{ component: 'loop_b' }] },
          loop_b: { steps: [{ component: 'loop_a' }] },
        },
        steps: [{ component: 'loop_a' }],
      },
    }),
    /maximum depth of 8/,
  );

  // Custom inline component with typed params, when condition, material interpolation and local anchors rotated to east.
  await call('build', {
    procedure: {
      components: {
        pedestal: {
          name: 'Stone Pedestal',
          defaultFacing: 'south',
          params: {
            height: { type: 'integer', default: 3, min: 1, max: 10 },
            mat: { type: 'material', default: 'stone_bricks' },
            cap: { type: 'boolean', default: true },
          },
          steps: [
            { op: 'fill', id: 'shaft', from: [0, 0, 0], to: [0, '= height - 1', 2], material: '{{mat}}' },
            { op: 'set', id: 'crown', when: 'cap', cells: [[0, '= height', 2]], material: 'gold_block' },
          ],
          anchors: {
            tip: [0, '= height', 2],
          },
        },
      },
      steps: [
        { component: 'pedestal', id: 'p1', at: [10, 64, 10], facing: 'east', params: { height: 4, mat: 'quartz_block', cap: true } },
        // Local [0, 4, 2] rotated from south (+Z) to east (+X) -> [12, 68, 10]; place a lantern right above @p1.tip.
        { op: 'set', id: 'beacon', cells: [['= @p1.tip_x', '= @p1.tip_y + 1', '= @p1.tip_z']], material: 'lantern' },
      ],
    },
  });
  assert.equal(blockAt(scene, 12, 68, 10), 'gold_block');
  assert.equal(blockAt(scene, 12, 69, 10), 'lantern');

  // Scope precedence: project overrides library, inline overrides project, explicit builtin: bypasses all.
  await call('manage_assets', {
    action: 'define',
    scope: 'library',
    asset: {
      id: 'lamp_post',
      kind: 'component',
      name: 'Library Lamp',
      steps: [{ op: 'set', cells: [[0, 0, 0]], material: 'gold_block' }],
    },
  });
  await call('manage_assets', {
    action: 'define',
    scope: 'project',
    asset: {
      id: 'lamp_post',
      kind: 'component',
      name: 'Project Lamp',
      steps: [{ op: 'set', cells: [[0, 0, 0]], material: 'stone_bricks' }],
    },
  });

  const scopeScene = makeScene();
  const { call: callScope } = makeMcp(scopeScene, {
    libraryAssets: () => [parseAsset({ id: 'lamp_post', kind: 'component', steps: [{ op: 'set', cells: [[0, 0, 0]], material: 'gold_block' }] })],
  });
  await callScope('manage_assets', {
    action: 'define',
    scope: 'project',
    asset: { id: 'lamp_post', kind: 'component', steps: [{ op: 'set', cells: [[0, 0, 0]], material: 'quartz_block' }] },
  });
  await callScope('build', {
    procedure: {
      steps: [
        { component: 'lamp_post', id: 'from_project', at: [0, 0, 0] },
        { component: 'library:lamp_post', id: 'from_library', at: [5, 0, 0] },
        { component: 'builtin:lamp_post', id: 'from_builtin', at: [10, 0, 0] },
      ],
    },
  });
  assert.equal(blockAt(scopeScene, 0, 0, 0), 'quartz_block');
  assert.equal(blockAt(scopeScene, 5, 0, 0), 'gold_block');
  assert.notEqual(blockAt(scopeScene, 10, 0, 0), 'gold_block');
  assert.ok((await callScope('get_model', { part: 'from_builtin' })).blocks > 3);
});

test('hierarchical model tree, site_plan ancestor allow_parts, live edit_model(update) and recursive remove work cleanly', async () => {
  // Lay down ground baseline + an unrelated manual marker block.
  const ground = [];
  for (let x = -5; x <= 25; x++) for (let z = -5; z <= 25; z++) ground.push([x, 63, z, 'grass_block']);
  ground.push([22, 64, 22, 'gold_block']);
  const scene = makeScene(ground);
  const { call } = makeMcp(scene);

  // Reserve a site_plan zone allowing only the assembly id "my_cottage" (not its inner child IDs).
  await call('site_plan', {
    action: 'set',
    plan: {
      regions: [
        { id: 'cottage_lot', from: [-2, 64, -2], to: [18, 82, 18], rule: 'reserve', allow_parts: ['my_cottage'], shape: 'box' },
      ],
    },
  });

  // Unrelated part inside cottage_lot is rejected.
  await assert.rejects(
    call('build', { procedure: [{ op: 'fill', id: 'intruder', from: [2, 64, 2], to: [2, 64, 2], material: 'stone' }] }),
    /space plan conflict/,
  );

  // Assembly "my_cottage" and all its child components/primitives pass ancestor allow_parts check!
  await call('build', {
    procedure: {
      steps: [{
        assembly: 'timber_cottage',
        id: 'my_cottage',
        at: [2, 64, 2],
        facing: 'south',
        params: { width: 9, depth: 7, wall_height: 4, has_porch: true, has_chimney: false, has_dormer: false },
      }],
    },
  });

  // Check tree view & tier filtering on get_model.
  const treeModel = await call('get_model', { tree: true });
  assert.equal(treeModel.parts.length, 1);
  assert.equal(treeModel.parts[0].id, 'my_cottage');
  assert.equal(treeModel.parts[0].tier, 'assembly');
  assert.ok(treeModel.parts[0].children.some(c => c.tier === 'component'));

  const compsOnly = await call('get_model', { tier: 'component' });
  assert.ok(compsOnly.parts.length > 0);
  assert.ok(compsOnly.parts.every(p => p.tier === 'component'));

  // Dry-run parametric update should not mutate scene or model.
  const beforeCount = scene.blocks.size;
  const preview = await call('edit_model', {
    action: 'update',
    part: 'my_cottage',
    facing: 'east',
    params: { width: 11, wall_height: 5, has_chimney: true },
    dry_run: true,
  });
  assert.equal(scene.blocks.size, beforeCount);
  assert.ok(preview.parts.length > 0);

  // Live parametric update mutates assembly in-place, adds chimney child, rotates to east, and keeps unrelated gold_block intact.
  const updated = await call('edit_model', {
    action: 'update',
    part: 'my_cottage',
    facing: 'east',
    params: { width: 11, wall_height: 5, has_chimney: true },
  });
  assert.ok(updated.changes > 0);
  const afterInfo = await call('get_model', { part: 'my_cottage' });
  assert.equal(afterInfo.transform.facing, 'east');
  assert.equal(afterInfo.params.wall_height, 5);
  assert.ok(afterInfo.children.includes('my_cottage__chimney'));
  assert.equal(blockAt(scene, 22, 64, 22), 'gold_block');

  // Update a nested child component directly (my_cottage__chimney) using composed world transform!
  const chimneyBefore = await call('get_model', { part: 'my_cottage__chimney' });
  await call('edit_model', {
    action: 'update',
    part: 'my_cottage__chimney',
    params: { height: chimneyBefore.params.height + 2 },
  });
  const chimneyAfter = await call('get_model', { part: 'my_cottage__chimney' });
  assert.equal(chimneyAfter.params.height, chimneyBefore.params.height + 2);
  assert.equal(chimneyAfter.parent, 'my_cottage');

  // A component is not patched with step arguments; its parameters are named.
  await assert.rejects(
    call('edit_model', { action: 'update', part: 'my_cottage__chimney', args: { height: 4 } }),
    /is a component; its parameters are changed with params/,
  );

  // Recursive remove tears down entire subtree and restores baseline (and leaves unrelated gold_block untouched).
  const removed = await call('edit_model', { action: 'remove', parts: ['my_cottage'] });
  assert.deepEqual(removed.parts, []);
  assert.equal(blockAt(scene, 22, 64, 22), 'gold_block');
  assert.equal(blockAt(scene, 4, 64, 4), 'air');
  assert.equal(blockAt(scene, 4, 63, 4), 'grass_block');
});

test('a part is worked on in the space its ancestor was given', async () => {
  const ground = [];
  for (let x = -5; x <= 25; x++) for (let z = -5; z <= 25; z++) ground.push([x, 63, z, 'grass_block']);
  const scene = makeScene(ground);
  const { call } = makeMcp(scene);
  await call('site_plan', {
    action: 'set',
    plan: { regions: [{ id: 'cottage_lot', from: [-2, 64, -2], to: [18, 82, 18], rule: 'reserve', allow_parts: ['my_cottage'], shape: 'box' }] },
  });
  await call('build', { procedure: { steps: [{ assembly: 'timber_cottage', id: 'my_cottage', at: [2, 64, 2] }] } });

  // The lot is reserved for the cottage, so the parts it holds may be worked on inside it.
  const chimney = await call('get_model', { part: 'my_cottage__chimney' });
  assert.deepEqual(chimney.box.min, [7, 64, 1]);
  await call('edit_model', { action: 'update', part: 'my_cottage__chimney', params: { height: chimney.params.height + 2 } });
  assert.equal((await call('get_model', { part: 'my_cottage__chimney' })).params.height, chimney.params.height + 2);

  // Another part may not build there.
  await assert.rejects(
    call('build', { procedure: [{ op: 'fill', id: 'intruder', from: [2, 64, 2], to: [2, 64, 2], material: 'stone' }] }),
    /space plan conflict/,
  );
});

test('a dry run reports unloaded block IDs in a project voxel assembly', async () => {
  const scene = makeScene();
  const name = 'example:ornate_bricks';
  scene.blocks.set('0,0,0', { pos: [0, 0, 0], state: { name }, blockEntity: null });
  const catalog = new BlockCatalog();
  const { call } = makeMcp(scene, { catalog: () => catalog });
  await call('manage_assets', { action: 'capture', id: 'ornate', scope: 'project', source: 'scene' });
  const procedure = [{ assembly: 'project:ornate', id: 'copy', at: [4, 0, 0] }];
  await assert.rejects(call('build', { procedure, dry_run: true }), /Unknown block "example:ornate_bricks" for voxel asset "ornate"/);
  assert.equal(scene.blocks.size, 1);
  assert.equal((await call('build', { procedure })).changes, 1);
  assert.equal(blockAt(scene, 4, 0, 0), name);
});

test('voxel asset capture, blockEntity preservation, transform placement, manage_assets and list_assets work end-to-end', async () => {
  const bannerEntity = { patterns: [{ pattern: 'minecraft:stripe_top', color: 'red' }] };
  const chestEntity = { lootTable: 'minecraft:chests/simple_dungeon', lootTableSeed: '42' };
  const scene = makeScene([
    [0, 0, 0, 'oak_planks'],
    [1, 0, 0, { name: 'oak_stairs', properties: { facing: 'south', half: 'bottom' } }],
    [0, 1, 0, { name: 'chest', properties: { facing: 'south' } }, chestEntity],
    [1, 1, 0, { name: 'white_banner', properties: { rotation: '0' } }, bannerEntity],
  ]);
  scene.select(['0,0,0', '1,0,0', '0,1,0', '1,1,0']);

  const { call, setAccess } = makeMcp(scene);

  // Capture selection into global library.
  const captured = await call('manage_assets', {
    action: 'capture',
    id: 'market_stall',
    name: 'Market Stall',
    source: 'selection',
    scope: 'library',
    anchor_mode: 'min',
    default_facing: 'south',
  });
  assert.equal(captured.scope, 'library');
  assert.equal(captured.asset.format, 'voxel');
  assert.equal(captured.asset.blockCount, 4);

  // List & inspect via list_assets (also permitted in read_only mode).
  setAccess('read_only');
  const listed = await call('list_assets', { query: 'market_stall' });
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0].source, 'library');
  const detail = await call('list_assets', { id: 'library:market_stall', include_definition: true });
  assert.equal(detail.definition.voxel.blockEntities.length, 2);
  await assert.rejects(call('manage_assets', { action: 'delete', id: 'market_stall', scope: 'library' }), /read-only/);
  setAccess('read_write');

  // Copy into project scope and export JSON.
  const copied = await call('manage_assets', { action: 'copy', source_ref: 'library:market_stall', scope: 'project', id: 'stall_copy' });
  assert.equal(copied.scope, 'project');
  const exported = await call('manage_assets', { action: 'export', id: 'project:stall_copy' });
  assert.equal(exported.asset.id, 'stall_copy');

  // Place captured voxel assembly rotated east (+90° CCW/CW: south -> east is 270° CW, so local [1,0,0] -> [0,0,-1]) with material_map!
  await call('build', {
    procedure: {
      steps: [{
        assembly: 'project:stall_copy',
        id: 'placed_stall',
        at: [10, 0, 10],
        facing: 'east',
        material_map: { oak_planks: 'spruce_planks' },
      }],
    },
  });

  // Origin [0,0,0] -> [10,0,10]; local [0,1,0] (chest facing south -> east) -> [10,1,10].
  assert.equal(blockAt(scene, 10, 0, 10), 'spruce_planks');
  const placedChest = scene.blocks.get('10,1,10');
  assert.equal(placedChest.state.name, 'minecraft:chest');
  assert.equal(placedChest.state.properties.facing, 'east');
  assert.deepEqual(placedChest.blockEntity, chestEntity);

  // Local [1,0,0] rotated 270° CW (south->east) is [0,0,-1] -> [10,0,9]; banner at [10,1,9].
  const placedStairs = scene.blocks.get('10,0,9');
  assert.equal(placedStairs.state.name, 'minecraft:spruce_stairs');
  assert.equal(placedStairs.state.properties.facing, 'east');
  const placedBanner = scene.blocks.get('10,1,9');
  assert.equal(placedBanner.state.name, 'minecraft:white_banner');
  assert.deepEqual(placedBanner.blockEntity, bannerEntity);

  // Delete project asset and library asset; cannot delete builtin.
  assert.equal((await call('manage_assets', { action: 'delete', id: 'stall_copy', scope: 'project' })).deleted, 'stall_copy');
  assert.equal((await call('manage_assets', { action: 'delete', id: 'market_stall', scope: 'library' })).deleted, 'market_stall');
  await assert.rejects(call('manage_assets', { action: 'delete', id: 'timber_cottage', scope: 'builtin' }), /scope must be/);

  // list_build_steps exposes 3-tier hierarchy metadata and the new array op.
  const toc = await call('list_build_steps', {});
  assert.deepEqual(Object.keys(toc.hierarchy).sort(), ['assembly', 'component', 'primitive']);
  assert.ok(toc.sections.some(s => s.section === 'hierarchy'));
  const arrayDoc = await call('list_build_steps', { op: 'array' });
  assert.equal(arrayDoc.tier, 'primitive');
});

test('native .builder format and project-versions persist, diff and merge project assets and 3-tier model hierarchy', async () => {
  const scene = makeScene();
  const { call } = makeMcp(scene);

  // Define a project-scoped parametric component and place both it and a built-in assembly.
  await call('manage_assets', {
    action: 'define',
    scope: 'project',
    asset: {
      id: 'garden_pillar',
      kind: 'component',
      name: 'Garden Pillar',
      params: {
        height: { type: 'integer', default: 3, min: 1, max: 10 },
        material: { type: 'material', default: 'stone_bricks' },
      },
      steps: [
        { op: 'fill', id: 'shaft', from: [0, 0, 0], to: [0, '= height - 1', 0], material: '{{material}}' },
        { op: 'set', id: 'lamp', cells: [[0, '= height', 0]], material: 'lantern' },
      ],
    },
  });
  await call('build', {
    procedure: {
      steps: [
        { component: 'project:garden_pillar', id: 'pillar_1', at: [0, 0, 0], params: { height: 4 } },
        { assembly: 'vaulted_room', id: 'room_1', at: [10, 0, 10], facing: 'west' },
      ],
    },
  });

  // Round-trip through binary native .builder format.
  const chunks = [...encodeNativeProject(scene)];
  const reopened = await decodeNativeProject((async function* () { for (const chunk of chunks) yield chunk; })());

  assert.ok(projectAssetsOf(reopened).garden_pillar, 'Project asset must survive .builder round-trip');
  assert.equal(projectAssetsOf(reopened).garden_pillar.name, 'Garden Pillar');

  const reopenedModel = modelOf(reopened);
  const pillar = reopenedModel.parts.get('pillar_1');
  const room = reopenedModel.parts.get('room_1');
  assert.equal(pillar.tier, 'component');
  assert.equal(pillar.assetId, 'project:garden_pillar');
  assert.deepEqual(pillar.params, { height: 4, material: 'stone_bricks' });
  assert.deepEqual(pillar.children, ['pillar_1__shaft', 'pillar_1__lamp']);
  assert.equal(room.tier, 'assembly');
  assert.equal(room.transform.facing, 'west');
  assert.ok(room.children.length > 0);

  // Live parametric update STILL works cleanly on the reopened scene!
  const { call: callReopened } = makeMcp(reopened);
  await callReopened('edit_model', { action: 'update', part: 'pillar_1', params: { height: 6 } });
  assert.equal(blockAt(reopened, 0, 6, 0), 'lantern');
  assert.equal(blockAt(reopened, 0, 5, 0), 'stone_bricks');

  // Project versions: snapshot, branch, add a second asset on feature branch, compare, review & merge back!
  const baseSnap = ProjectVersions.saveSnapshot(reopened, 'initial with pillar');
  const repo = reopened.versions;
  const mainBranch = repo.currentBranch;
  repo.createBranch('asset-branch', baseSnap.id);
  repo.checkout(reopened, 'asset-branch');
  await callReopened('manage_assets', {
    action: 'define',
    scope: 'project',
    asset: {
      id: 'stone_bench',
      kind: 'component',
      name: 'Stone Bench',
      steps: [{ op: 'fill', from: [0, 0, 0], to: [2, 0, 0], material: 'stone_brick_slab' }],
    },
  });
  const branchSnap = ProjectVersions.saveSnapshot(reopened, 'added stone bench asset');

  const diff = await compareWorkspaces(baseSnap, branchSnap);
  const assetsRow = diff.rows.find(row => row.id === 'assets');
  assert.ok(assetsRow, 'compareWorkspaces should report an "assets" design diff row');

  repo.checkout(reopened, mainBranch);
  assert.equal(projectAssetsOf(reopened).stone_bench, undefined);
  const review = await repo.reviewMerge(reopened, 'asset-branch');
  const mergeAssetsRow = review.rows.find(row => row.id === 'assets');
  assert.ok(mergeAssetsRow);
  await repo.merge(reopened, review, new Map(review.rows.map(row => [row.id, 'source'])), 'merge stone bench asset');
  assert.ok(projectAssetsOf(reopened).stone_bench, 'Merged branch asset should now exist on main');
});
