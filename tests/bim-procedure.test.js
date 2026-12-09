// Procedural tool calling: the procedure language, the ledger of parts, and what the build steps lay.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BimModel, anchorsOf, modelOf, partOf, restoreModel, serializeModel } from '../src/bim/model.ts';
import { OPS, applyStep, planStep } from '../src/bim/ops/index.ts';
import { blockAt, build, catalog, plan, rowsOf, sceneOf } from './bim-catalog.mjs';

const fill = (id, from, to, material, extra = {}) => ({ op: 'fill', ...(id ? { id } : {}), from, to, material, ...extra });
const properties = (scene, x, y, z) => scene.blocks.get(`${x},${y},${z}`)?.state.properties ?? {};
const around = ['north', 'east', 'south', 'west'];
const storey = { params: ['name', 'rise'], steps: [
  { op: 'levels', levels: { '{{name}}': '= @level:ground + {{rise}}' } },
  { op: 'floor', id: 'floor_{{name}}', from: '@shell.min_xz', to: '@shell.max_xz', y: '@level:{{name}} - 1', material: 'spruce_planks' },
] };

test('one call builds a house: named levels and axes, a floor, walls with a door and a window, an upper floor from a template, and a roof', async () => {
  const scene = sceneOf();
  const report = await build(scene, {
    seed: 7,
    templates: { storey },
    steps: [
      { op: 'levels', levels: { ground: 64 } },
      { op: 'grid', x: [10, 14, 18], z: [20, { label: 'mid', at: 24 }] },
      { op: 'floor', id: 'ground_floor', from: [10, 20], to: [18, 28], y: '@level:ground', material: 'oak_planks' },
      { op: 'walls', id: 'shell', from: '@ground_floor.min_xz', to: '@ground_floor.max_xz', y: '= @level:ground + 1', height: 8, material: 'cobblestone', openings: [
        { side: 'north', at: { x: '@grid:2' }, kind: 'door' },
        { side: 'east', at: 6, kind: 'window' },
      ] },
      { use: 'storey', args: { name: 'upper', rise: 5 } },
      { op: 'roof', id: 'roof', from: '@shell.min_xz', to: '@shell.max_xz', y: '= @shell.top_y + 1', material: 'oak_planks', overhang: 1 },
    ],
  });
  // The door stands on the floor, a leaf to a row; the window holds glass a row above the floor, in the wall's second and third rows.
  assert.deepEqual([64, 65, 66].map(y => blockAt(scene, 14, y, 20)), ['oak_planks', 'oak_door', 'oak_door']);
  assert.deepEqual([65, 66].map(y => properties(scene, 14, y, 20).half), ['lower', 'upper']);
  assert.deepEqual([blockAt(scene, 18, 65, 27), blockAt(scene, 18, 66, 27), blockAt(scene, 18, 67, 27)], ['cobblestone', 'glass_pane', 'glass_pane']);
  // The upper floor lies over the ring of the walls, and the roof closes over the top.
  assert.deepEqual([blockAt(scene, 12, 65, 24), blockAt(scene, 12, 68, 24), blockAt(scene, 14, 68, 20)], ['air', 'spruce_planks', 'spruce_planks']);
  assert.deepEqual([blockAt(scene, 10, 72, 20), blockAt(scene, 10, 73, 20), blockAt(scene, 14, 77, 24), blockAt(scene, 14, 78, 24)], ['cobblestone', 'oak_stairs', 'oak_slab', 'air']);
  const model = modelOf(scene);
  assert.deepEqual([...model.levels.values()], [{ name: 'ground', y: 64 }, { name: 'upper', y: 69 }]);
  assert.deepEqual(model.axes.get('mid'), { label: 'mid', at: 24, axis: 'z' });
  assert.deepEqual(model.parts.get('shell').anchors.door, [14, 65, 20]);
  // Of the walls' own blocks, the 32 under the upper floor are covered and the other 224 stand as built.
  assert.deepEqual(model.standing(model.parts.get('shell'), scene), { intact: 224, covered: 32 });
  assert.deepEqual(report.parts.map(part => [part.id, part.op, part.blocks]), [['ground_floor', 'floor', 81], ['shell', 'walls', 256], ['floor_upper', 'floor', 81], ['roof', 'roof', 121]]);
  assert.deepEqual(report.steps.map(step => [step.id ?? step.op, step.datum ? 'datum' : step.blocks]), [
    ['levels', 'datum'], ['grid', 'datum'], ['ground_floor', 81], ['shell', 256], ['levels', 'datum'], ['floor_upper', 81], ['roof', 121],
  ]);
});

test('loops nest and take lists, a template binds its params and repeats, and ids and arguments count from rounds and from earlier parts', async () => {
  const scene = sceneOf();
  const report = await build(scene, {
    templates: {
      pier: { params: ['z'], steps: [{ op: 'columns', id: 'pier_{{round}}', at: ['= 12 + {{i}} * 2', '{{z}}'], repeat: 3, y: '@level:ground + 1', height: 2, material: 'stone_bricks' }] },
    },
    steps: [
      { op: 'levels', levels: { ground: 10 } },
      { op: 'grid', x: [0, 8], z: [0, { label: 'C', at: 6 }] },
      fill('base', [0, '@level:ground', 0], [8, '@level:ground', 6], 'stone'),
      { op: 'columns', id: 'col_{{x}}_{{z}}', repeat: [{ var: 'x', in: ['@grid:1', '@grid:2'] }, { var: 'z', in: ['@grid:A', '@grid:C'] }], at: ['{{x}}', '{{z}}'], y: '= @level:ground + 1', height: 2, material: 'granite' },
      fill('beam', '@col_0_0.min', ['@col_8_0.max_x', '@col_0_0.top_y', '@col_0_0.max_z'], 'oak_planks'),
      { use: 'pier', args: { z: '@grid:C' } },
    ],
  });
  // The first loop is the outermost, and the round's number tells the rounds of a repeated template call apart.
  assert.deepEqual(report.steps.map(step => [step.id ?? step.op, step.datum ? 'datum' : step.blocks]), [
    ['levels', 'datum'], ['grid', 'datum'], ['base', 63], ['col_0_0', 2], ['col_0_6', 2], ['col_8_0', 2], ['col_8_6', 2], ['beam', 18], ['pier_0', 2], ['pier_1', 2], ['pier_2', 2],
  ]);
  assert.deepEqual([[0, 12, 6], [8, 12, 6]].map(at => blockAt(scene, ...at)), ['granite', 'granite']);
  // The beam runs from the top of the first column to the far side of the last on its line.
  assert.deepEqual([[4, 11, 0], [4, 12, 0], [4, 11, 1], [4, 12, 6], [4, 13, 0]].map(at => blockAt(scene, ...at)), ['oak_planks', 'oak_planks', 'air', 'air', 'air']);
  assert.deepEqual(modelOf(scene).parts.get('beam').box, { min: [0, 11, 0], max: [8, 12, 0], size: [9, 2, 1] });
  assert.deepEqual([12, 14, 16].map(x => blockAt(scene, x, 12, 6)), ['stone_bricks', 'stone_bricks', 'stone_bricks']);
  assert.equal(blockAt(scene, 18, 12, 6), 'air');
});

test('a dry run reports a procedure without touching the scene or the ledger, and only runs the steps that name the parts asked for', async () => {
  const scene = sceneOf([[0, 0, 0, 'gold_block']]);
  const steps = [fill('pad', [0, 0, 0], [1, 0, 1], 'stone'), { op: 'levels', levels: { low: 3 } }, fill(null, [5, 5, 5], [5, 5, 5], 'granite')];
  const preview = await build(scene, { steps }, { dryRun: true });
  assert.deepEqual(preview, {
    dryRun: true,
    terrain: {
      replaced: 1, replacedExamples: [[0, 0, 0]], contacts: 5, supported: 0, unsupported: 5,
      maxGap: null, noSupportWithinDepth: 5, scanDepth: 32,
      gapExamples: [[0, 0, 0], [1, 0, 0], [0, 0, 1], [1, 0, 1], [5, 5, 5]].map(pos => ({ pos, gap: null })),
    },
    steps: [{ id: 'pad', op: 'fill', blocks: 4 }, { op: 'levels', datum: true }, { op: 'fill', blocks: 1 }],
    parts: [{ id: 'pad', op: 'fill', blocks: 4, box: [[0, 0, 0], [1, 0, 1]] }],
    changes: 5,
  });
  assert.equal(blockAt(scene, 0, 0, 0), 'gold_block');
  assert.equal(modelOf(scene).parts.size, 0);
  await build(scene, { steps }, { only: ['pad'] });
  assert.equal(blockAt(scene, 0, 0, 0), 'stone');
  assert.deepEqual([scene.blocks.has('5,5,5'), modelOf(scene).levels.size], [false, 0]);
  // What the part covered before is still what taking it away gives back.
  assert.equal(modelOf(scene).restoresFor(['pad']).get('0,0,0').name, 'minecraft:gold_block');
});

test('a dry run names every block the catalog does not have, with the closest names it knows', async () => {
  const scene = sceneOf();
  const error = await build(scene, { steps: [
    fill(null, [0, 0, 0], [1, 0, 1], 'minecraft:chain'),
    fill(null, [0, 1, 0], [1, 1, 1], 'granite_wall'),
    fill(null, [0, 2, 0], [1, 2, 1], 'qqqqqqqqqqqqqqqqqqqq'),
  ] }, { dryRun: true }).then(() => null, (failure) => failure);
  // Every block the catalog lacks is named at once, each with the step that asked for it.
  assert.match(error.message, /Unknown blocks in this procedure \(3\)/);
  assert.match(error.message, /steps\[0\]: Unknown block "minecraft:chain" for fill material\./);
  assert.match(error.message, /steps\[1\]: Unknown block "minecraft:granite_wall" for fill material\./);
  assert.match(error.message, /steps\[2\]: Unknown block "minecraft:qqqqqqqqqqqqqqqqqqqq" for fill material\./);
  // The closest names the catalog knows are offered, so the block can be put right in one go.
  assert.match(error.message, /Unknown block "minecraft:granite_wall" for fill material\. Did you mean "minecraft:granite"/);
  assert.match(error.message, /Unknown block "minecraft:qqqqqqqqqqqqqqqqqqqq" for fill material\. No close match in the loaded resource pack/);
  // Nothing was written, and the ledger is as it was.
  assert.equal(scene.blocks.size, 0);
  assert.equal(modelOf(scene).parts.size, 0);
  // A step that faults for another reason still says which blocks were found before it.
  const faulted = await build(scene, { steps: [
    fill(null, [0, 0, 0], [1, 0, 1], 'minecraft:chain'),
    fill(null, [0, 1, 0], [1, 1, 1], 'stone', { colour: 'red' }),
  ] }, { dryRun: true }).then(() => null, (failure) => failure);
  assert.match(faulted.message, /steps\[1\]: fill: unknown argument "colour"/);
  assert.match(faulted.message, /Unknown block "minecraft:chain" for fill material/);
  // A build that writes is still stopped by the first block the catalog does not have.
  await assert.rejects(build(scene, { steps: [
    fill(null, [0, 0, 0], [1, 0, 1], 'minecraft:chain'),
    fill(null, [0, 1, 0], [1, 1, 1], 'no_such_block'),
  ] }), /steps\[0\]: Unknown block "minecraft:chain" for fill material\. Search for it with search_palette\./);
  assert.equal(scene.blocks.size, 0);
});

test('a dry run continues past unknown slab, stair, and fence materials', async () => {
  const scene = sceneOf();
  const steps = [
    { op: 'columns', at: [0, 0], y: 10, material: 'missing_marble', base: 'slab' },
    { op: 'band', from: [0, 0], to: [2, 0], y: 20, profile: 'cornice', material: 'missing_bricks' },
    { op: 'wall', from: [0, 30, 0], to: [2, 30, 0], material: 'stone', cap: 'fence', cap_material: 'missing_timber' },
    fill(null, [0, 40, 0], [1, 40, 1], 'missing_tiles'),
  ];
  await assert.rejects(build(scene, { steps }, { dryRun: true }), error => {
    assert.match(error.message, /Unknown blocks in this procedure \(4\)/);
    for (const [index, name] of ['missing_marble', 'missing_bricks', 'missing_timber', 'missing_tiles'].entries()) {
      assert.match(error.message, new RegExp(`steps\\[${index}\\]: Unknown block "minecraft:${name}"`));
    }
    return true;
  });
  await assert.rejects(build(scene, { steps }), /steps\[0\]: Unknown block "minecraft:missing_marble"/);
  await assert.rejects(build(scene, { steps: [{ ...steps[0], material: 'stone' }] }, { dryRun: true }), /base "slab" needs a material family/);
  assert.equal(scene.blocks.size, 0);
});

test('a dry run keeps unknown block diagnostics when unfolding a later template fails', () => {
  const scene = sceneOf();
  assert.throws(() => plan(scene, { steps: [
    fill(null, [0, 0, 0], [0, 0, 0], 'missing_tiles'),
    { use: 'missing_template' },
  ] }, { dryRun: true }), error => {
    assert.match(error.message, /template "missing_template"/i);
    assert.equal(error.message.match(/Unknown blocks in this procedure/g)?.length, 1);
    assert.match(error.message, /steps\[0\]: Unknown block "minecraft:missing_tiles"/);
    return true;
  });
});

test('a dry run searches the catalog once per missing block ID', () => {
  let searches = 0;
  class CountingBlocks extends Map {
    keys() {
      searches++;
      return super.keys();
    }
  }
  const previewCatalog = { ...catalog, blocks: new CountingBlocks(catalog.blocks) };
  const steps = Array.from({ length: 20 }, (_, x) => fill(null, [x, 0, 0], [x, 0, 0], 'granite_wall'));
  assert.throws(() => plan(sceneOf(), { steps }, { catalog: previewCatalog, dryRun: true }), error => {
    assert.equal(error.message.match(/Unknown block "minecraft:granite_wall"/g)?.length, 20);
    assert.match(error.message, /Did you mean "minecraft:granite"/);
    return true;
  });
  assert.equal(searches, 1);
});

test('a named clear followed by a build into the cleared cells commits without null states in the part ledger', async () => {
  const scene = sceneOf(Array.from({ length: 216 }, (_, index) => [index % 6, Math.floor(index / 36), Math.floor(index / 6) % 6, 'stone']));
  await build(scene, { steps: [
    { op: 'clear', id: 'hall', from: [0, 0, 0], to: [5, 5, 5] },
    fill('waterfall', [2, 0, 2], [2, 3, 2], 'water'),
  ] });
  assert.equal(blockAt(scene, 2, 0, 2), 'water');
  assert.equal(modelOf(scene).parts.get('hall').at.size, 0);
  assert.equal(modelOf(scene).parts.get('waterfall').at.size, 4);
});

test('a fault in any step leaves the scene and the ledger as they were, and says which step, template and round went wrong', async () => {
  const scene = sceneOf();
  await assert.rejects(
    build(scene, { steps: [fill('a', [0, 0, 0], [2, 0, 2], 'stone'), fill(null, [0, 0, 0], [0, 0, 0], 'no_such_block')] }),
    /steps\[1\]: Unknown block "minecraft:no_such_block" for fill material/,
  );
  await assert.rejects(build(scene, {
    templates: { pier: { params: ['x'], steps: [{ op: 'columns', at: ['{{x}}', 0], y: 5, height: '= 2 - {{i}}', material: 'stone' }] } },
    steps: [{ use: 'pier', args: { x: 3 }, repeat: 4 }],
  }), /steps\[0\] › pier\[0\] with x=3, i=2, round=2: height must be an integer of at least 1, got 0\./);
  await assert.rejects(build(scene, { steps: [fill(null, [0, 0, 0], [1, 1, 1], 'stone', { colour: 'red' })] }), /steps\[0\]: fill: unknown argument "colour"\. Accepted: from, to, mode, material\./);
  assert.equal(scene.blocks.size, 0);
  assert.deepEqual([modelOf(scene).parts.size, modelOf(scene).levels.size], [0, 0]);
  // The limits count what a procedure unfolds into and what it writes.
  await assert.rejects(build(scene, { steps: [fill(null, [0, 0, 0], [9, 9, 9], 'stone')] }, { limits: { blocks: 500 } }), /steps\[0\]: the procedure writes more than 500 blocks\. Split it into several calls\./);
  await assert.rejects(build(scene, { steps: [fill(null, [0, 0, 0], [0, 0, 0], 'stone', { repeat: 6 })] }, { limits: { steps: 5 } }), /The procedure unfolds into more than 5 steps\. Split it into several calls\./);
  // A door a later step builds over is refused: its other leaf would hang in the air.
  await assert.rejects(build(scene, { steps: [
    { op: 'walls', from: [0, 0], to: [4, 4], y: 10, material: 'cobblestone', openings: [{ side: 'north', at: 2 }] },
    { op: 'floor', from: [0, 0], to: [4, 4], y: 10, material: 'oak_planks' },
  ] }), /steps\[0\]: a later step builds over the door at \[2, 10, 0\]\. Lay the floor first and start the wall one row above it, or lift the door with sill\./);
  assert.equal(scene.blocks.size, 0);
});

test('the procedure language refuses what it cannot read, and names what there is', () => {
  const scene = sceneOf();
  const pier = { params: ['x'], steps: [{ op: 'columns', at: '{{x}}', y: 5, material: 'stone' }] };
  const one = (repeat) => plan(scene, { steps: [fill(null, [0, 0, 0], [0, 0, 0], 'stone', { repeat })] });
  assert.throws(() => plan(scene, {}), /A procedure needs steps, an array with at least one step\./);
  assert.throws(() => plan(scene, { steps: [] }), /A procedure needs steps/);
  assert.throws(() => plan(scene, { steps: ['fill'] }), /steps\[0\]: a step must be an object\./);
  assert.throws(() => plan(scene, { steps: [{ id: 'x' }] }), /steps\[0\]: a step needs op, component, assembly, or use to fill in a template\./);
  assert.throws(() => one({ var: 'i' }), /the "i" loop needs an integer to, got undefined/);
  assert.throws(() => one({ var: 'i', from: 0, to: 2, step: 0 }), /the "i" loop needs a step other than 0\./);
  assert.throws(() => one({ var: 'i', in: 3 }), /the "i" loop needs in: \[values\]\./);
  assert.throws(() => one({ var: 'i', from: 0, to: 2.5 }), /the "i" loop needs an integer to, got 2\.5/);
  assert.throws(() => one('3'), /repeat must be a count, a list of values, or loops/);
  assert.throws(() => plan(scene, { steps: [fill('a', [0, 0, 0], [0, 0, 0], 'stone'), fill('a', [1, 0, 0], [1, 0, 0], 'stone')] }), /the id "a" is used twice\. A repeated step needs an id with \{\{ … \}\}/);
  assert.throws(() => plan(scene, { steps: [fill('a', [0, 0, 0], [0, 0, 0], 'stone', { repeat: 2 })] }), /the id "a" is used twice/);
  assert.throws(() => plan(scene, { steps: [fill('a b', [0, 0, 0], [0, 0, 0], 'stone')] }), /the id "a b" cannot appear in a reference\. Use letters, digits, "_" and "-"\./);
  assert.throws(() => plan(scene, { steps: [fill('a', [0, 0, 0], [0, 0, 0], 'stone'), fill(null, '@b.min', [0, 0, 0], 'stone')] }), /there is no part "b" to count from\. Named so far: a\./);
  assert.throws(() => plan(scene, { steps: [fill(null, ['{{k}}', 0, 0], [0, 0, 0], 'stone')] }), /steps\[0\]: Unknown name "k" in "k"\. Loop variables must be declared with "var"\./);
  assert.throws(() => plan(scene, { steps: [{ use: 'nope' }] }), /steps\[0\]: there is no template "nope"\. Defined: none\./);
  assert.throws(() => plan(scene, { templates: { pier }, steps: [{ use: 'pier' }] }), /steps\[0\]: "pier" needs "x" in args\./);
  assert.throws(() => plan(scene, { templates: { pier }, steps: [{ use: 'pier', args: { x: 1, y: 2 } }] }), /steps\[0\]: "pier" takes no "y" in args\./);
  assert.throws(() => plan(scene, { templates: { pier: { params: ['a b'], steps: pier.steps } }, steps: pier.steps }), /Template "pier" needs an optional params array of names, and steps, a non-empty array\./);
  assert.throws(() => plan(scene, { steps: [fill(null, [0, 0, 0], [0, 0, 0], null)] }), /steps\[0\]: fill: material is required\. Block ID, state object, list of them, or a \{ block: weight \} mix\./);
});

test('parts remember what they covered: a rebuild touches only its own cells, a hand edit is left alone, and a removal puts back what stood before', async () => {
  const scene = sceneOf([[2, 0, 2, 'gold_block']]);
  const model = modelOf(scene);
  await build(scene, { steps: [fill('plinth', [0, 0, 0], [4, 0, 4], 'stone'), fill('tower', [1, 0, 1], [3, 3, 3], 'oak_planks')] });
  assert.equal(blockAt(scene, 2, 0, 2), 'oak_planks');
  // The tower built over nine cells of the plinth, which are still listed under it as covered.
  assert.deepEqual(['plinth', 'tower'].map(id => model.standing(model.parts.get(id), scene)), [{ intact: 16, covered: 9 }, { intact: 36, covered: 0 }]);
  scene.blocks.set('0,0,0', { pos: [0, 0, 0], state: catalog.state('granite'), blockEntity: null });
  assert.deepEqual(model.standing(model.parts.get('plinth'), scene), { intact: 15, covered: 9 });

  await build(scene, { steps: [fill('tower', [1, 0, 1], [3, 5, 3], 'oak_planks')] }, { only: ['tower'] });
  assert.deepEqual([blockAt(scene, 1, 5, 1), blockAt(scene, 0, 0, 0), blockAt(scene, 2, 0, 2)], ['oak_planks', 'granite', 'oak_planks']);
  assert.deepEqual(model.standing(model.parts.get('tower'), scene), { intact: 54, covered: 0 });
  // Built lower, the cells the tower no longer reaches are back to what lay under them: the plinth where it had one, air above it.
  await build(scene, { steps: [fill('tower', [1, 0, 1], [3, 1, 3], 'oak_planks')] }, { only: ['tower'] });
  assert.deepEqual([blockAt(scene, 1, 2, 1), blockAt(scene, 1, 0, 1)], ['air', 'oak_planks']);
  assert.deepEqual(model.standing(model.parts.get('plinth'), scene), { intact: 15, covered: 9 });

  // With the tower gone, its bottom row gives back the plinth and its top row the air that was there first.
  const gone = model.restoresFor(['tower']);
  assert.equal(gone.size, 18);
  assert.deepEqual([gone.get('2,0,2').name, gone.get('1,1,1')], ['minecraft:stone', null]);
  const all = model.restoresFor(['plinth', 'tower']);
  assert.equal(all.size, 34);
  // The gold that stood before any part claimed its cell is what both parts going gives back, and only there.
  assert.deepEqual([all.get('2,0,2').name, all.get('0,0,0'), all.get('1,1,1'), all.has('4,0,4')], ['minecraft:gold_block', null, null, true]);
  assert.equal(model.release('tower').size, 18);
  assert.equal(model.parts.size, 1);
});

test('a model survives a round trip through the document get_model exports, and drops when the scene loads anew', async () => {
  const scene = sceneOf();
  await build(scene, { steps: [{ op: 'levels', levels: { ground: 5 } }, { op: 'grid', z: [{ label: 'C', at: 4 }] }, { op: 'walls', id: 'shell', from: [0, 0], to: [6, 6], y: 5, material: 'cobblestone', openings: [{ side: 'west', at: 3 }] }, fill('slab', [0, 4, 0], [6, 4, 6], 'stone')] });
  const model = modelOf(scene);
  const saved = JSON.parse(JSON.stringify(serializeModel(model)));
  const back = restoreModel(new BimModel(), saved);
  assert.deepEqual([...back.levels.values()], [...model.levels.values()]);
  assert.deepEqual([...back.axes.values()], [...model.axes.values()]);
  assert.deepEqual(back.restoresFor(['slab', 'shell']), model.restoresFor(['slab', 'shell']));
  for (const id of ['shell', 'slab']) {
    assert.deepEqual(back.parts.get(id).anchors, model.parts.get(id).anchors);
    assert.deepEqual(back.standing(back.parts.get(id), scene), model.standing(model.parts.get(id), scene));
  }
  assert.throws(() => restoreModel(new BimModel(), null), /The model document is not one get_model exported\./);
  assert.throws(() => restoreModel(new BimModel(), { parts: 'shell' }), /The model document is not one get_model exported\./);
  assert.throws(() => restoreModel(new BimModel(), { parts: [{ id: 'shell', palette: [], cells: [0, 0], indices: [] }] }), /The model document is not one get_model exported\./);
  // A scene loaded over drops its model with its blocks.
  const loaded = sceneOf();
  const before = modelOf(loaded);
  loaded.load(loaded.snapshot());
  assert.notEqual(modelOf(loaded), before);
});

test('anchors come from a part’s box, with a component for each axis, and a part with no blocks has none', () => {
  assert.deepEqual(anchorsOf({ min: [0, 0, 0], max: [4, 2, 8] }), {
    min: [0, 0, 0], max: [4, 2, 8], size: [5, 3, 9], center: [2, 0, 4], mid: [2, 1, 4], top_center: [2, 2, 4],
    bottom_y: 0, top_y: 2, width: 5, height: 3, depth: 9, min_xz: [0, 0], max_xz: [4, 8], center_xz: [2, 4],
  });
  // A part keeps one entry per state and cell, whichever way round they were written.
  const stone = catalog.state('stone');
  const part = partOf({ id: 'a', op: 'fill', input: {}, variables: {}, box: { min: [0, 0, 0], max: [2, 0, 0] }, entries: [[0, 0, 0, stone], [1, 0, 0, catalog.state('granite')], [2, 0, 0, stone]], refs: { door: [1, 0, 0] } });
  assert.deepEqual([part.palette.map(state => state.name), [...part.indices], [...part.cells], [...part.at]], [['minecraft:stone', 'minecraft:granite'], [0, 1, 0], [0, 0, 0, 1, 0, 0, 2, 0, 0], [['0,0,0', 0], ['1,0,0', 1], ['2,0,0', 2]]]);
  assert.deepEqual([part.anchors.door, part.anchors.width], [[1, 0, 0], 3]);
  // A part that placed nothing has no box, and only the anchors its step gave.
  const empty = partOf({ id: 'a', op: 'clear', input: {}, variables: {}, entries: [], refs: { door: [0, 0, 0] } });
  assert.deepEqual([empty.box, empty.anchors, empty.palette, empty.at.size], [null, { door: [0, 0, 0] }, [], 0]);
  // A datum step places nothing and a build step names none.
  assert.throws(() => planStep('levels', { levels: { a: 1 } }, {}), /levels names datums; it places no blocks\./);
  assert.throws(() => applyStep('fill', {}, {}, {}), /fill is a build step; it names no datums\./);
});

test('fill lays a box solid, hollow or as its edges; clear and replace pick what they touch; set writes listed cells', async () => {
  assert.equal(plan(sceneOf(), { steps: [fill(null, [2, 2, 2], [0, 0, 0], 'stone')] }).entries.length, 27);
  const dirt = () => sceneOf(rowsOf([0, 0, 0], [2, 2, 2], 'dirt'));
  const hollow = dirt();
  await build(hollow, { steps: [fill(null, [0, 0, 0], [2, 2, 2], 'stone', { mode: 'hollow' })] });
  assert.deepEqual([[0, 0, 0], [1, 1, 1]].map(at => blockAt(hollow, ...at)), ['stone', 'air']);
  const frame = dirt();
  await build(frame, { steps: [fill(null, [0, 0, 0], [2, 2, 2], 'stone', { mode: 'frame' })] });
  // Only the cells on two faces of the box at once are edges; every other cell keeps what it held.
  assert.deepEqual([[0, 0, 1], [1, 0, 0], [1, 1, 1], [1, 1, 0]].map(at => blockAt(frame, ...at)), ['stone', 'stone', 'dirt', 'dirt']);
  assert.equal([...frame.blocks.values()].filter(block => block.state.name === 'minecraft:stone').length, 20);

  const mixed = sceneOf([...rowsOf([0, 0, 0], [2, 0, 2], 'stone'), [3, 0, 0, 'dirt'], [3, 0, 1, 'dirt']]);
  await build(mixed, { steps: [{ op: 'clear', from: [0, 0, 0], to: [3, 0, 3], only: 'dirt' }] });
  assert.deepEqual([mixed.blocks.size, blockAt(mixed, 0, 0, 0), blockAt(mixed, 3, 0, 0)], [9, 'stone', 'air']);

  const cube = () => sceneOf(rowsOf([0, 0, 0], [2, 2, 2], 'stone'));
  const weathered = cube();
  await build(weathered, { steps: [{ op: 'replace', from: [0, 0, 0], to: [2, 2, 2], exposure: 'exposed', with: 'granite' }] });
  assert.deepEqual([blockAt(weathered, 0, 0, 0), blockAt(weathered, 1, 1, 1)], ['granite', 'stone']);
  const cored = cube();
  await build(cored, { steps: [{ op: 'replace', from: [0, 0, 0], to: [2, 2, 2], exposure: 'buried', with: 'gold_block' }] });
  assert.deepEqual([blockAt(cored, 1, 1, 1), blockAt(cored, 0, 0, 0)], ['gold_block', 'stone']);
  const kept = cube();
  await build(kept, { steps: [{ op: 'replace', from: [0, 0, 0], to: [2, 2, 2], find: 'dirt', with: 'granite' }, { op: 'replace', from: [0, 0, 0], to: [2, 2, 2], with: 'granite', amount: 0 }] });
  assert.equal([...kept.blocks.values()].every(block => block.state.name === 'minecraft:stone'), true);

  const set = sceneOf();
  await build(set, { steps: [{ op: 'set', cells: [[0, 0, 0], [2, 0, 0]], material: { name: 'oak_stairs', properties: { facing: 'north' } } }, { op: 'set', cells: [[4, 0, 0]], material: { oak_planks: 3, spruce_planks: 1 } }] });
  assert.deepEqual(properties(set, 0, 0, 0), { facing: 'north', half: 'bottom', shape: 'straight', waterlogged: 'false' });
  assert.deepEqual([blockAt(set, 2, 0, 0), blockAt(set, 1, 0, 0)], ['oak_stairs', 'air']);
  assert.ok(['oak_planks', 'spruce_planks'].includes(blockAt(set, 4, 0, 0)));
});

test('terrain lays a slope in layers with water, beach and cliff; scatter plants a share of the ground; trees stand on it', async () => {
  const scene = sceneOf();
  await build(scene, { steps: [
    { op: 'terrain', from: [0, 0], to: [4, 4], y: 64, height: '= y + x - 2.5', thickness: 5, water: 63 },
    { op: 'terrain', from: [10, 0], to: [14, 4], y: 64, height: '= y + floor((x - 10) / 2) * 3', cliff: 'cobblestone' },
  ] });
  // The slope climbs one row a cell. Ground level with the water or one row above it beside such ground takes the beach material.
  assert.deepEqual([0, 1, 2, 3, 4].map(x => blockAt(scene, x, 62 + x, 2)), ['sand', 'sand', 'sand', 'grass_block', 'grass_block']);
  assert.deepEqual([blockAt(scene, 0, 63, 2), blockAt(scene, 1, 64, 2)], ['water', 'air']);
  assert.deepEqual([61, 60, 59, 58, 57].map(y => blockAt(scene, 0, y, 2)), ['dirt', 'dirt', 'dirt', 'stone', 'air']);
  // Where the ground steps by two rows or more, the cliff material takes the place of the surface.
  assert.deepEqual([64, 64, 67, 67, 70].map((top, index) => blockAt(scene, index + 10, top, 2)), ['grass_block', 'cobblestone', 'cobblestone', 'cobblestone', 'cobblestone']);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'terrain', from: [0, 0], to: [4, 4], y: 64, height: '= y + k' }] }), /steps\[0\]: terrain: in height: Unknown name "k" in "y \+ k"\. Loop variables must be declared with "var"\./);

  const lawn = sceneOf(rowsOf([0, 60, 0], [79, 60, 79], 'grass_block'));
  await build(lawn, { seed: 3, steps: [{ op: 'scatter', from: [0, 0], to: [79, 79], material: 'poppy', density: 0.25, patch: 0 }] });
  const poppies = [...lawn.blocks.values()].filter(block => block.state.name === 'minecraft:poppy').length;
  assert.ok(poppies > 6400 * 0.2 && poppies < 6400 * 0.3, `${poppies} poppies over 6400 cells`);
  assert.equal(blockAt(lawn, 0, 60, 0), 'grass_block');
  await build(lawn, { steps: [{ op: 'scatter', from: [0, 0], to: [79, 79], material: 'dandelion', on: 'stone' }] });
  assert.equal([...lawn.blocks.values()].some(block => block.state.name === 'minecraft:dandelion'), false);
  // A negative offset sinks the block into the ground, replacing it.
  const bareX = Array.from({ length: 40 }, (_, x) => x).find(x => blockAt(lawn, x, 61, 39) === 'air');
  assert.notEqual(bareX, undefined);
  await build(lawn, { seed: 5, steps: [{ op: 'scatter', from: [0, 0], to: [39, 39], material: 'short_grass', density: 1, patch: 0, offset: -1 }] });
  assert.equal(blockAt(lawn, bareX, 60, 39), 'short_grass');
  assert.equal([...lawn.blocks.values()].filter(block => block.state.name === 'minecraft:short_grass').length, 1600);

  const wood = sceneOf([[0, 10, 0, 'grass_block'], [5, 10, 5, 'dirt']]);
  await build(wood, { steps: [{ op: 'tree', at: [0, 0] }, { op: 'tree', at: [5, 5], kind: 'spruce', y: 11 }, { op: 'tree', at: [9, 0], shape: 'bush', height: 2, radius: 3, y: 11 }] });
  assert.deepEqual([11, 12, 13, 14, 15].map(y => blockAt(wood, 0, y, 0)), Array(5).fill('oak_log'));
  assert.deepEqual([blockAt(wood, 0, 10, 0), blockAt(wood, 0, 16, 0), blockAt(wood, 0, 17, 0), blockAt(wood, 2, 14, 0), blockAt(wood, 0, 15, 1), blockAt(wood, 1, 16, 0), blockAt(wood, 2, 16, 0)], ['grass_block', 'oak_leaves', 'air', 'oak_leaves', 'oak_leaves', 'oak_leaves', 'air']);
  assert.deepEqual([properties(wood, 0, 11, 0).axis, properties(wood, 2, 14, 0).persistent], ['y', 'true']);
  // A spruce is a spire of rings with a leaf on the top.
  assert.deepEqual([blockAt(wood, 5, 17, 5), blockAt(wood, 5, 18, 5), blockAt(wood, 6, 16, 5), blockAt(wood, 5, 19, 5), blockAt(wood, 5, 10, 5)], ['spruce_log', 'spruce_leaves', 'spruce_leaves', 'air', 'dirt']);
  assert.equal(blockAt(wood, 9, 11, 0), 'oak_log');
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'tree', at: [0, 0] }] }), /steps\[0\]: tree: nothing stands under at to grow on\. Give y\./);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'tree', at: [0, 0], y: 1, kind: 'palm' }] }), /steps\[0\]: tree\.kind must be one of oak, birch, spruce, jungle, acacia, dark_oak, cherry, mangrove, got "palm"\./);
});

test('fences, panes and walls settle as a block update would settle them, in a procedure and on what already stands', async () => {
  const scene = sceneOf();
  await build(scene, { steps: [
    { op: 'railing', from: [0, 5, 0], to: [2, 5, 0], material: 'oak_planks', posts: 3 },
    { op: 'railing', from: [5, 5, 0], to: [8, 5, 0], material: 'oak_fence' },
    { op: 'railing', footprint: [10, 0, 12, 2], y: 5, material: 'cobblestone' },
  ] });
  // A post every third cell stands a row taller than the fence, and the fence beside it joins the post as a sturdy block.
  assert.deepEqual([blockAt(scene, 0, 5, 0), blockAt(scene, 0, 6, 0), blockAt(scene, 1, 5, 0)], ['oak_planks', 'oak_planks', 'oak_fence']);
  assert.deepEqual(around.map(side => properties(scene, 1, 5, 0)[side]), ['false', 'true', 'false', 'true']);
  // The end of a run joins only toward the run.
  assert.deepEqual(around.map(side => properties(scene, 5, 5, 0)[side]), ['false', 'true', 'false', 'false']);
  // A ring of walls stands as posts in the corners and as a low run between them.
  assert.equal(blockAt(scene, 11, 5, 0), 'cobblestone_wall');
  assert.deepEqual([properties(scene, 10, 5, 0), properties(scene, 11, 5, 0)].map(state => [state.up, state.north, state.east, state.south, state.west].join(' ')), ['true none low low none', 'false none low none low']);

  // What was placed unconnected is settled by the resolve step, neighbours included.
  const old = sceneOf([[0, 0, 0, 'oak_fence'], [1, 0, 0, 'oak_fence'], [3, 0, 0, 'cobblestone_wall'], [4, 0, 0, 'cobblestone_wall']]);
  await build(old, { steps: [{ op: 'resolve', from: [0, 0, 0], to: [1, 0, 0] }, { op: 'resolve', from: [3, 0, 0], to: [4, 0, 0] }] });
  assert.deepEqual([properties(old, 0, 0, 0).east, properties(old, 3, 0, 0).east], ['true', 'low']);
});

test('a straight wall takes a plinth, a framed window and a coping; a ring of walls takes posts at its corners', async () => {
  const scene = sceneOf();
  await build(scene, { steps: [{ op: 'wall', id: 'garden', from: [0, 10, 0], to: [3, 10, 0], height: 3, material: 'stone_bricks', base: { height: 1, material: 'granite' }, cap: 'slab', cap_material: 'oak_planks', openings: [{ at: 2, kind: 'window', frame: 'cobblestone' }] }] });
  assert.deepEqual([0, 1, 2, 3, 4].map(y => blockAt(scene, 0, 10 + y, 0)), ['granite', 'stone_bricks', 'stone_bricks', 'oak_slab', 'air']);
  assert.deepEqual([0, 1, 2, 3].map(x => blockAt(scene, x, 11, 0)), ['stone_bricks', 'cobblestone', 'glass_pane', 'glass_pane']);
  assert.deepEqual([blockAt(scene, 2, 10, 0), blockAt(scene, 1, 10, 0), properties(scene, 0, 13, 0).type], ['cobblestone', 'cobblestone', 'bottom']);
  assert.deepEqual(modelOf(scene).parts.get('garden').box, { min: [0, 10, 0], max: [3, 13, 0], size: [4, 4, 1] });

  await build(scene, { steps: [{ op: 'walls', footprint: [[0, 0], [4, 0], [4, 2], [2, 2], [2, 4], [0, 4]], y: 60, height: 1, material: 'cobblestone', posts: 'oak_log' }] });
  for (const [x, z] of [[0, 0], [4, 0], [4, 2], [2, 2], [2, 4], [0, 4]]) assert.equal(blockAt(scene, x, 60, z), 'oak_log', `${x},${z} is a corner`);
  assert.deepEqual([blockAt(scene, 1, 60, 0), blockAt(scene, 3, 60, 2), blockAt(scene, 0, 60, 3), properties(scene, 0, 60, 0).axis], ['cobblestone', 'cobblestone', 'cobblestone', 'y']);
  assert.equal([...scene.blocks.values()].filter(block => block.pos[1] === 60).length, 16);
  // An opening on a ring needs its side, and lies in the wall, clear of the corner cells two walls share.
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'walls', from: [0, 0], to: [4, 4], y: 60, material: 'stone', openings: [{ at: 2 }] }] }), /walls openings\[0\] needs side: north, east, south or west, or the index of a footprint edge/);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'walls', from: [0, 0], to: [4, 4], y: 60, material: 'stone', openings: [{ side: 'east', at: 0 }] }] }), /walls openings\[0\] lies outside the wall, which is 5 long, or reaches a corner cell, which two walls share/);
});

test('floors take a pattern and fill; columns a base and a capital; a colonnade a beam and arches', async () => {
  const scene = sceneOf();
  await build(scene, { steps: [
    { op: 'floor', from: [0, 0], to: [3, 3], y: 10, material: 'oak_planks', accent: 'spruce_planks', pattern: 'checker' },
    { op: 'floor', from: [0, 5], to: [3, 8], y: 10, material: 'stone', accent: 'gold_block', pattern: 'border', thickness: 2, fill: 'granite' },
    { op: 'columns', at: [[0, 0], [4, 0]], y: 5, height: 2, material: 'quartz_block', base: 'block', base_material: 'granite', capital: 'slab', capital_material: 'stone_bricks' },
    { op: 'colonnade', from: [0, 0], to: [12, 0], y: 20, height: 3, spacing: 6, material: 'stone', beam: true, arches: 'round' },
  ] });
  assert.deepEqual([[0, 10, 0], [1, 10, 0], [0, 10, 1], [3, 10, 3]].map(at => blockAt(scene, ...at)), ['oak_planks', 'spruce_planks', 'spruce_planks', 'oak_planks']);
  assert.deepEqual([[0, 10, 5], [1, 10, 6], [0, 10, 8], [3, 10, 6]].map(at => blockAt(scene, ...at)), ['gold_block', 'stone', 'gold_block', 'gold_block']);
  assert.deepEqual([[1, 9, 6], [0, 9, 5]].map(at => blockAt(scene, ...at)), ['granite', 'granite']);
  assert.equal(blockAt(scene, 1, 8, 6), 'air');
  assert.deepEqual([[0, 5, 0], [0, 6, 0], [1, 4, 1], [-1, 4, -1], [0, 7, 0], [1, 7, 0]].map(at => blockAt(scene, ...at)), ['quartz_block', 'quartz_block', 'granite', 'granite', 'stone_brick_slab', 'air']);
  assert.equal(properties(scene, 0, 7, 0).type, 'bottom');
  // Three columns carry a beam; between neighbours a round arch springs from their tops: one row open at its ends and two in the middle.
  assert.deepEqual([[0, 22, 0], [6, 23, 0], [12, 23, 0], [1, 21, 0], [3, 21, 0], [3, 22, 0], [3, 20, 0], [1, 20, 0]].map(at => blockAt(scene, ...at)), ['stone', 'stone', 'stone', 'stone', 'air', 'stone', 'air', 'air']);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'floor', from: [0, 0], to: [1, 1], y: 1, material: 'stone', pattern: 'checker' }] }), /steps\[0\]: floor: pattern "checker" needs accent\./);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'columns', y: 1, material: 'stone' }] }), /steps\[0\]: Give at, or grid\./);
});

test('a band runs round a footprint with an overhang that steps away from it, and a railing round one', async () => {
  const scene = sceneOf();
  await build(scene, { steps: [
    { op: 'band', footprint: [0, 0, 2, 2], y: 5, profile: 'cornice', overhang: 1, material: 'oak_planks' },
    { op: 'band', from: [0, 5, 10], to: [4, 5, 10], profile: 'stairs', overhang: 1, side: 'left', material: 'oak_planks' },
    { op: 'band', from: [0, 5, 20], to: [4, 5, 20], profile: 'slab', thickness: 2, material: 'granite' },
  ] });
  // Two rows of whole blocks on the course; under the upper row the overhang steps up toward the course.
  assert.deepEqual([blockAt(scene, 1, 5, 0), blockAt(scene, 1, 6, 0), blockAt(scene, 1, 4, 0)].map(name => name), ['oak_planks', 'oak_planks', 'air']);
  assert.deepEqual([properties(scene, -1, 5, 1).half, properties(scene, -1, 5, 1).facing, blockAt(scene, -1, 6, 1)], ['top', 'east', 'oak_planks']);
  assert.deepEqual([properties(scene, 1, 5, -1).half, properties(scene, 1, 5, -1).facing], ['top', 'south']);
  assert.equal(blockAt(scene, -2, 5, 1), 'air');
  // A stair overhang steps down away from its course, on the side asked for.
  assert.deepEqual([blockAt(scene, 2, 5, 10), blockAt(scene, 2, 5, 9), blockAt(scene, 2, 5, 11)].map(name => name), ['oak_planks', 'oak_stairs', 'air']);
  assert.deepEqual([properties(scene, 2, 5, 9).half, properties(scene, 2, 5, 9).facing], ['bottom', 'south']);
  // A flat band is height rows thick, and a slab band as wide as its course.
  assert.deepEqual([blockAt(scene, 2, 5, 20), blockAt(scene, 2, 5, 19), blockAt(scene, 2, 5, 21), blockAt(scene, 2, 6, 20)].map(name => name), ['granite_slab', 'granite_slab', 'air', 'air']);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'band', from: [0, 0, 0], to: [2, 0, 2], y: 5, profile: 'stairs', overhang: 1, material: 'oak_planks' }] }), /steps\[0\]: band: overhang needs an axis-aligned band, or a footprint\./);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'band', from: [0, 0], to: [2, 0], y: 5, profile: 'cornice', material: 'stone' }] }), /steps\[0\]: band: profile "cornice" needs a material family with a stairs block\./);
});

test('an opening is cut through existing blocks on the spot named, whatever its width, sill and depth', async () => {
  const wall = () => sceneOf(rowsOf([0, 0, 0], [8, 5, 0], 'stone_bricks'));
  const round = wall();
  await build(round, { steps: [{ op: 'opening', at: [4, 0, 0], facing: 'south', width: 5, kind: 'hole', arch: 'round', height: 3 }] });
  // Centred on the cell named: the arch narrows by a cell at each end in its top row.
  assert.deepEqual([2, 3, 4, 5, 6].map(x => blockAt(round, x, 2, 0)), ['stone_bricks', 'air', 'air', 'air', 'stone_bricks']);
  assert.deepEqual([2, 3, 4, 5, 6].map(x => blockAt(round, x, 1, 0)), Array(5).fill('air'));
  assert.deepEqual([blockAt(round, 1, 0, 0), blockAt(round, 7, 0, 0), blockAt(round, 4, 3, 0)], ['stone_bricks', 'stone_bricks', 'stone_bricks']);
  const window = wall();
  await build(window, { steps: [{ op: 'opening', at: [4, 0, 0], facing: 'south', width: 4, kind: 'window', frame: 'cobblestone' }] });
  // A window of even width is centred on the seam just after the cell named, sits a row up on its sill, and its frame rings it.
  assert.deepEqual([2, 3, 4, 5, 6, 7].map(x => blockAt(window, x, 1, 0)), ['cobblestone', 'glass_pane', 'glass_pane', 'glass_pane', 'glass_pane', 'cobblestone']);
  assert.deepEqual([4, 4, 4].map((x, index) => blockAt(window, x, [0, 2, 3][index], 0)), ['cobblestone', 'glass_pane', 'cobblestone']);
  // A pair of doors in a wall two cells thick: the hole goes through, the doors stand in the first layer, and each leaf hinges on its own side.
  const doors = sceneOf(rowsOf([0, 0, 0], [1, 5, 8], 'stone_bricks'));
  await build(doors, { steps: [{ op: 'opening', at: [0, 0, 4], facing: 'east', width: 4, kind: 'door', door: 'spruce', depth: 2 }] });
  assert.deepEqual([[0, 0, 4], [0, 1, 4], [0, 0, 5], [0, 1, 5], [0, 1, 3], [0, 1, 6], [1, 0, 4], [1, 1, 6], [0, 2, 3]].map(at => blockAt(doors, ...at)), ['spruce_door', 'spruce_door', 'spruce_door', 'spruce_door', 'air', 'air', 'air', 'air', 'stone_bricks']);
  assert.deepEqual([properties(doors, 0, 0, 4).half, properties(doors, 0, 1, 4).half, properties(doors, 0, 0, 4).facing, properties(doors, 0, 1, 4).hinge, properties(doors, 0, 1, 5).hinge], ['lower', 'upper', 'east', 'left', 'right']);
});

test('a surface height expression works in world x and z, with u and v counted from at', async () => {
  const tops = (scene, xs, z) => xs.map(x => {
    let top = -Infinity;
    for (const [key] of scene.blocks) {
      const [bx, by, bz] = key.split(',').map(Number);
      if (bx === x && bz === z) top = Math.max(top, by);
    }
    return top;
  });
  // A ramp in u rises the same way wherever the surface stands, so u counts from at and not from the world.
  const near = sceneOf();
  await build(near, { steps: [{ op: 'surface', at: [10, 60, 10], size: [4, 4], height: '= u * 3', material: 'stone' }] });
  const far = sceneOf();
  await build(far, { steps: [{ op: 'surface', at: [1000, 60, 1000], size: [4, 4], height: '= u * 3', material: 'stone' }] });
  const shapeOf = (scene, at) => [...scene.blocks.values()]
    .map(block => [block.pos[0] - at[0], block.pos[1] - at[1], block.pos[2] - at[2]])
    .sort((left, right) => left[1] - right[1] || left[0] - right[0] || left[2] - right[2]);
  assert.deepEqual(shapeOf(far, [1000, 60, 1000]), shapeOf(near, [10, 60, 10]));
  // u is 0 at at and grows by 1/size[0] a cell, so the ramp climbs a row a cell along +x.
  assert.deepEqual(tops(near, [11, 12, 13], 10), [60, 61, 62]);
  // x is a world coordinate: the same expression at another place gives another height.
  const world = sceneOf();
  await build(world, { steps: [{ op: 'surface', at: [200, 60, 200], size: [4, 4], height: '= x', material: 'stone' }] });
  assert.deepEqual(tops(world, [200, 201, 202, 203], 200), [260, 261, 262, 263]);

  const local = sceneOf();
  await build(local, {
    components: { ramp: { steps: [{ op: 'surface', at: [0, 60, 0], size: [4, 4], height: '= x', material: 'stone' }] } },
    steps: [{ component: 'ramp', at: [200, 0, 200] }],
  });
  assert.deepEqual(tops(local, [200, 201, 202, 203], 200), [60, 61, 62, 63]);
  // The height is relative to the Y of at, not an absolute Y.
  const relative = sceneOf();
  await build(relative, { steps: [{ op: 'surface', at: [0, 60, 0], size: [4, 4], height: '= 5 + u * 4', material: 'stone' }] });
  assert.deepEqual(tops(relative, [0, 1, 2, 3], 0), [65, 66, 67, 68]);
  // A surface height expression with no name in it says which names it knows.
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'surface', at: [0, 0, 0], size: [4, 4], height: '= w', material: 'stone' }] }), /Unknown name "w"/);
});

test('every build step runs', async () => {
  const procedures = {
    levels: [{ op: 'levels', levels: { a: 1, b: '= @level:a + 3' }, replace: true }],
    grid: [{ op: 'grid', x: [0, 4], z: [{ label: 'C', at: 4 }], replace: true }],
    terrain: [{ op: 'terrain', from: [0, 0], to: [12, 12], y: 64, noise: true, water: 63, cliff: 'cobblestone', clear: true }],
    grade_site: [{ op: 'grade_site', from: [0, 0], to: [3, 3], y: 61 }],
    import_heightmap: [{ op: 'import_heightmap', from: [0, 0], heights: [[61, 62]], thickness: 1 }],
    fill: [fill(null, [0, 61, 0], [3, 63, 3], 'stone', { mode: 'frame' })],
    clear: [{ op: 'clear', from: [0, 58, 0], to: [3, 60, 3], only: 'stone' }],
    replace: [{ op: 'replace', from: [0, 58, 0], to: [3, 60, 3], find: 'stone', with: 'granite', amount: 0.5, bias: 'low' }],
    set: [{ op: 'set', cells: [[0, 65, 0]], material: 'oak_stairs' }],
    scatter: [{ op: 'scatter', from: [0, 0], to: [12, 12], material: 'short_grass', density: 0.2 }],
    tree: [{ op: 'tree', at: [0, 0] }, { op: 'tree', at: [5, 5], kind: 'spruce' }, { op: 'tree', at: [10, 10], y: 61, shape: 'bush', height: 2 }],
    resolve: [{ op: 'resolve', from: [0, 61, 0], to: [1, 61, 0] }],
    array: [{ op: 'array', from: [0, 60, 0], to: [1, 60, 1], mode: 'linear', count: 3, step: [3, 0, 0] }],
    wall: [{ op: 'wall', from: [0, 61, 0], to: [6, 61, 0], material: 'cobblestone', cap: 'wall', openings: [{ at: 3 }] }],
    walls: [{ op: 'walls', from: [0, 0], to: [6, 6], y: 61, material: 'stone_bricks', cap: 'slab', openings: [{ side: 'west', at: 3 }] }],
    floor: [{ op: 'floor', from: [0, 0], to: [6, 6], y: 60, material: 'oak_planks', accent: 'spruce_planks', pattern: 'planks', spacing: 3 }],
    columns: [{ op: 'columns', at: [0, 0], grid: { x: [0, 4], z: [0, 4] }, y: 61, base: 'slab', capital: 'block', material: 'quartz_block' }],
    colonnade: [{ op: 'colonnade', from: [0, 0], to: [12, 0], y: 61, count: 4, beam: true, beam_height: 2, arches: 'flat', material: 'stone' }],
    band: [{ op: 'band', footprint: [[0, 0], [6, 0], [6, 6], [0, 6]], y: 64, profile: 'stairs', overhang: 1, material: 'oak_planks' }],
    railing: [{ op: 'railing', from: [0, 61, 0], to: [6, 61, 0], material: 'oak_planks', posts: 3, post_material: 'cobblestone_wall' }],
    opening: [{ op: 'opening', at: [3, 61, 0], facing: 'north', arch: 'corbel', kind: 'hole' }],
    roof: [{ op: 'roof', from: [0, 0], to: [8, 6], y: 65, kind: 'hip', overhang: 1, gables: true, material: 'oak_planks' }],
    dome: [{ op: 'dome', at: [12, 12], y: 61, radius: 4, sides: 8, material: 'quartz_block' }],
    vault: [{ op: 'vault', from: [0, 10], to: [6, 14], y: 66, fill: true, top: 68, material: 'stone_bricks' }],
    arch: [{ op: 'arch', at: [3, 61, 0], facing: 'north', span: 5, legs: 2, fill: 'cobblestone', clear: true, material: 'stone' }],
    stairs: [{ op: 'stairs', from: [0, 61, 4], facing: 'east', rise: 6, width: 3, landing: 2, railing: 'oak_planks', material: 'stone' }],
    tower: [{ op: 'tower', at: [14, 14], y: 61, height: 6, radius: 3, shape: 'square', floors: 1, battlement: 'crenellation', material: 'cobblestone' }],
    solid: [{ op: 'solid', kind: 'cylinder', at: [20, 61, 2], radius: 2, height: 3, material: 'stone' }, { op: 'solid', kind: 'wedge', at: [20, 61, 8], size: [4, 3, 4], material: 'granite', surface: true }],
    surface: [{ op: 'surface', at: [0, 70, 16], rows: [[0, 0, 0], [1, 0, 0], [0, 0, 2], [1, 2, 0]], material: 'quartz_block' }],
    curve: [{ op: 'curve', points: [[0, 66, 8], [6, 66, 8]], kind: 'catenary', sag: 2, radius: 0.5, material: 'stone' }],
  };
  assert.deepEqual(Object.keys(procedures).sort(), [...OPS.keys()].sort());
  for (const [op, steps] of Object.entries(procedures)) {
    const scene = sceneOf(rowsOf([-8, 60, -8], [24, 60, 24], 'stone'));
    const report = await build(scene, steps);
    assert.equal(report.steps.length, steps.length, op);
  }
});
