import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editorMcp } from '../src/editor/editor-mcp.ts';
import { hashSeed } from '../src/bim/math.ts';
import { modelOf } from '../src/bim/model.ts';
import { decodeNativeProject, encodeNativeProject } from '../src/core/native-project.ts';
import { blockAt, catalog, sceneOf } from './bim-catalog.mjs';

// A wedge: full height on the side its facing names, tapering to nothing on the other.
const wedge = (id, facing, extra = {}) => ({
  op: 'solid', id, kind: 'wedge', at: [0, 64, 0], size: [3, 2, 3], facing, material: 'stone', ...extra,
});

/** The highest block of every column of a scene, as the ground it stands on. */
const surfaceOf = scene => {
  const tops = new Map();
  for (const key of scene.blocks.keys()) {
    const [x, y, z] = key.split(',').map(Number);
    const column = `${x},${z}`;
    tops.set(column, Math.max(tops.get(column) ?? y, y));
  }
  return [...tops.entries()].sort();
};

test('a primitive part is patched in place by its id, with the one argument that changed', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: [wedge('wedge', 'east')] });
  // The high side of the wedge stands at the east, and the taper runs down to the west.
  assert.deepEqual([blockAt(scene, 2, 65, 0), blockAt(scene, 1, 64, 0), blockAt(scene, 0, 65, 0)], ['stone', 'stone', 'air']);
  const before = await call('get_model', { part: 'wedge' });
  assert.deepEqual([before.op, before.tier, before.input.facing], ['solid', 'primitive', 'east']);

  // A dry run leaves the scene as it was.
  const preview = await call('edit_model', { action: 'update', part: 'wedge', args: { facing: 'south' }, dry_run: true });
  assert.ok(preview.changes > 0);
  assert.equal(blockAt(scene, 2, 65, 0), 'stone');

  // The wedge turns its high side to the south, and the blocks it left are put back.
  const updated = await call('edit_model', { action: 'update', part: 'wedge', args: { facing: 'south' } });
  assert.ok(updated.changes > 0);
  assert.deepEqual([blockAt(scene, 0, 65, 2), blockAt(scene, 0, 64, 1), blockAt(scene, 2, 65, 0), blockAt(scene, 0, 65, 0)], ['stone', 'stone', 'air', 'air']);
  const after = await call('get_model', { part: 'wedge' });
  assert.deepEqual([after.id, after.op, after.tier, after.input.facing], ['wedge', 'solid', 'primitive', 'south']);
  assert.deepEqual([after.intact, after.covered], [9, 0]);
  assert.deepEqual((await call('get_model', {})).parts.map(part => part.id), ['wedge']);

  // The part takes the material it is patched with, and keeps the arguments it is not.
  await call('edit_model', { action: 'update', part: 'wedge', args: { material: 'oak_planks' } });
  assert.deepEqual([blockAt(scene, 0, 65, 2), (await call('get_model', { part: 'wedge' })).input.material], ['oak_planks', 'oak_planks']);
  assert.equal((await call('get_model', { part: 'wedge' })).input.facing, 'south');

  // Taking the part out puts back what stood before it.
  assert.equal((await call('edit_model', { action: 'remove', parts: ['wedge'] })).changes, 9);
  assert.equal(blockAt(scene, 0, 65, 2), 'air');
});

test('a primitive patch says what it will not take, and a dry run writes nothing', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: [wedge('wedge', 'east'), { op: 'fill', id: 'slab', from: [5, 64, 0], to: [6, 64, 1], material: 'stone' }] });

  // The step decides which arguments it has.
  await assert.rejects(call('edit_model', { action: 'update', part: 'wedge', args: { nope: 1 } }), /solid takes kind, at, size.*it has no nope\./);
  // A primitive has no parameters, no placement and no material overrides.
  await assert.rejects(call('edit_model', { action: 'update', part: 'wedge', params: { width: 2 } }), /params does not apply to it/);
  await assert.rejects(call('edit_model', { action: 'update', part: 'wedge', rotation: 90 }), /rotation does not apply to it/);
  await assert.rejects(call('edit_model', { action: 'update', part: 'wedge', material_map: { stone: 'oak_planks' } }), /material_map does not apply to it/);
  // The facing of a step is its own, and the shorthand reaches it.
  await call('edit_model', { action: 'update', part: 'wedge', facing: 'north' });
  assert.equal((await call('get_model', { part: 'wedge' })).input.facing, 'north');
  // A step that has no facing says so.
  await assert.rejects(call('edit_model', { action: 'update', part: 'slab', facing: 'north' }), /fill takes from, to, mode, material; it has no facing\./);
  await assert.rejects(call('edit_model', { action: 'update', part: 'wedge', args: [] }), /args must be an object/);
  await assert.rejects(call('edit_model', { action: 'update', part: 'nope', args: {} }), /There is no part "nope"/);
});

test('a primitive patched in place keeps the id, the place and the ledger it had', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  // A loop names its steps, and the arguments of the step count from the loop.
  await call('build', { procedure: [{ op: 'solid', id: 'post_{{i}}', kind: 'box', at: ['{{i * 4}}', 64, 0], size: [1, 3, 1], material: 'stone', repeat: 3 }] });
  const posts = (await call('get_model', {})).parts.map(part => part.id).sort();
  assert.deepEqual(posts, ['post_0', 'post_1', 'post_2']);

  // The loop variable is still there, so the step counts from it as it did.
  await call('edit_model', { action: 'update', part: 'post_1', args: { size: [1, 5, 1] } });
  assert.deepEqual([blockAt(scene, 4, 68, 0), blockAt(scene, 4, 69, 0), blockAt(scene, 0, 66, 0), blockAt(scene, 0, 67, 0)], ['stone', 'air', 'stone', 'air']);
  assert.equal((await call('get_model', { part: 'post_1' })).input.size[1], 5);
  assert.deepEqual((await call('get_model', {})).parts.map(part => part.id).sort(), posts);
});

test('a primitive moved to another place leaves what it stood on as it was', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: [{ op: 'solid', id: 'block', kind: 'box', at: [0, 64, 0], size: [2, 1, 2], material: 'stone' }] });
  assert.equal(blockAt(scene, 0, 64, 0), 'stone');

  await call('edit_model', { action: 'update', part: 'block', at: [10, 64, 10] });
  assert.deepEqual([blockAt(scene, 0, 64, 0), blockAt(scene, 10, 64, 10)], ['air', 'stone']);
  assert.deepEqual((await call('get_model', { part: 'block' })).input.at, [10, 64, 10]);
});

test('a primitive patch is one undoable change', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {}, applyHistory: action => scene[action]() });
  await call('build', { procedure: [{ op: 'solid', id: 'wedge', kind: 'wedge', at: [0, 64, 0], size: [3, 2, 3], facing: 'east', material: 'stone' }] });
  await call('edit_model', { action: 'update', part: 'wedge', args: { facing: 'south' } });
  assert.equal(blockAt(scene, 0, 65, 2), 'stone');

  await call('undo_redo', { action: 'undo' });
  assert.deepEqual([blockAt(scene, 0, 65, 2), blockAt(scene, 2, 65, 0)], ['air', 'stone']);
  await call('undo_redo', { action: 'redo' });
  assert.deepEqual([blockAt(scene, 0, 65, 2), blockAt(scene, 2, 65, 0)], ['stone', 'air']);
});

test('a primitive rebuilt on its own keeps the seed its run had', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  // A mix of blocks is drawn per cell, and the seed of the run decides which block goes where.
  await call('build', { procedure: { seed: 42, steps: [
    { op: 'fill', id: 'mixed', from: [0, 64, 0], to: [5, 64, 5], material: { stone: 1, oak_planks: 1 } },
  ] } });
  const before = [...scene.blocks.keys()].sort();
  assert.ok(before.length > 1);

  // Rebuilding the same step on its own draws the same blocks, so nothing changes.
  const updated = await call('edit_model', { action: 'update', part: 'mixed', args: { from: [0, 64, 0], to: [5, 64, 5] } });
  assert.equal(updated.changes, 0);
  assert.deepEqual([...scene.blocks.keys()].sort(), before);
});

test('a primitive holds its own place in the ledger, and the part above it measures it again', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  // A component that stands at the world origin, holding a step of its own.
  await call('build', { procedure: {
    components: { post: { steps: [{ op: 'solid', id: 'shaft', kind: 'box', at: [0, 0, 0], size: [1, 4, 1], material: 'stone' }] } },
    steps: [{ component: 'post', id: 'lamp', at: [0, 0, 0] }],
  } });
  const tree = await call('get_model', { tree: true });
  const child = tree.parts[0].children[0];
  assert.deepEqual([child.id, child.parent], ['lamp__shaft', 'lamp']);
  assert.equal(blockAt(scene, 0, 3, 0), 'stone');

  // The step inside the component is written in the space of the component, which stands at the
  // world origin, so it is patched in place like any other primitive.
  const updated = await call('edit_model', { action: 'update', part: child.id, args: { size: [1, 6, 1] } });
  assert.ok(updated.changes > 0);
  assert.deepEqual([blockAt(scene, 0, 5, 0), blockAt(scene, 0, 6, 0)], ['stone', 'air']);
  const patched = await call('get_model', { part: child.id });
  assert.deepEqual([patched.parent, patched.input.size], ['lamp', [1, 6, 1]]);
  // The part above it measures what it holds now.
  const box = (await call('get_model', { part: 'lamp' })).box;
  assert.deepEqual([box.min[1] + 0, box.max[1], box.size[1]], [0, 5, 6]);
});

test('a primitive that is written in the space of a placed part is not patched on its own', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: {
    components: { post: { steps: [{ op: 'solid', id: 'shaft', kind: 'box', at: [0, 0, 0], size: [1, 4, 1], material: 'stone' }] } },
    steps: [{ component: 'post', id: 'lamp', at: [10, 64, 10] }],
  } });
  const child = (await call('get_model', { tree: true })).parts[0].children[0];
  await assert.rejects(
    call('edit_model', { action: 'update', part: child.id, args: { size: [1, 6, 1] } }),
    /is written in the space of "lamp".*update "lamp" instead/,
  );
});

test('a part that is patched in place keeps the parts that stand over it', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: [
    { op: 'fill', id: 'base', from: [0, 64, 0], to: [0, 64, 0], material: 'stone' },
    { op: 'fill', id: 'upper', from: [0, 64, 0], to: [0, 64, 0], material: 'gold_block' },
  ] });
  assert.equal(blockAt(scene, 0, 64, 0), 'gold_block');

  // The same patch again changes nothing: the part that stands over it is still the one that shows.
  const updated = await call('edit_model', { action: 'update', part: 'base', args: { material: 'stone' } });
  assert.equal(updated.changes, 0);
  assert.equal(blockAt(scene, 0, 64, 0), 'gold_block');
  // The order of the claims is kept: base stays under upper.
  assert.deepEqual(scene.design.model.claims.get('0,64,0'), ['base', 'upper']);

  // The part below is patched with another material: the part above still shows.
  await call('edit_model', { action: 'update', part: 'base', args: { material: 'cobblestone' } });
  assert.equal(blockAt(scene, 0, 64, 0), 'gold_block');
  assert.deepEqual(scene.design.model.claims.get('0,64,0'), ['base', 'upper']);

  // Taking the part above away puts back what the part below holds.
  await call('edit_model', { action: 'remove', parts: ['upper'] });
  assert.equal(blockAt(scene, 0, 64, 0), 'cobblestone');
});

test('a part that is patched in place is planned on its own, without the blocks it wrote before', async () => {
  const scene = sceneOf([[0, 64, 0, 'stone']]);
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: [
    { op: 'replace', id: 'r', from: [0, 64, 0], to: [0, 64, 0], find: 'stone', with: 'oak_planks' },
  ] });
  assert.equal(blockAt(scene, 0, 64, 0), 'oak_planks');

  // The step does not see the blocks it wrote before, so it finds none of them,
  // and the cell goes back to the stone that stood under it.
  const updated = await call('edit_model', { action: 'update', part: 'r', args: { find: 'oak_planks', with: 'cobblestone' } });
  assert.equal(updated.changes, 1);
  assert.equal(blockAt(scene, 0, 64, 0), 'stone');
});

test('a part keeps the world seed and the material seed apart, and finds the same ground again', async () => {
  let scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: { seed: '9223372036854775807', steps: [
    { op: 'terrain', id: 'land', from: [0, 0], to: [5, 5], y: 64, noise: { amplitude: 4, scale: 8 } },
  ] } });
  scene = await decodeNativeProject(encodeNativeProject(scene));

  const part = (await call('get_model', { export: true })).model.parts.find(one => one.id === 'land');
  assert.equal(part.worldSeed, '9223372036854775807');
  assert.equal(part.seed, hashSeed('9223372036854775807'));
  const ground = surfaceOf(scene);

  // The part is built again with the seed it had: the ground is the same ground.
  await call('edit_model', { action: 'update', part: 'land', args: { thickness: 3 } });
  assert.deepEqual(surfaceOf(scene), ground);
  const again = (await call('get_model', { export: true })).model.parts.find(one => one.id === 'land');
  assert.equal(again.worldSeed, '9223372036854775807');
  assert.equal(again.seed, hashSeed('9223372036854775807'));
});

test('a component the procedure defined itself can be patched in place', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: {
    components: { post: {
      params: { height: { type: 'integer', default: 3 } },
      steps: [{ op: 'solid', id: 'shaft', kind: 'box', at: [0, 0, 0], size: [1, '{{height}}', 1], material: 'stone' }],
    } },
    steps: [{ component: 'post', id: 'lamp', at: [0, 64, 0], params: { height: 4 } }],
  } });
  assert.equal(blockAt(scene, 0, 67, 0), 'stone');

  // The definition the procedure gave is kept with the part, so the part is
  // built again from the very same definition.
  const updated = await call('edit_model', { action: 'update', part: 'lamp', params: { height: 6 } });
  assert.ok(updated.changes > 0);
  assert.equal(blockAt(scene, 0, 69, 0), 'stone');
  assert.equal(blockAt(scene, 0, 70, 0), 'air');
});

test('an old inline instance can still update through its same-named project asset', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  const definition = { steps: [{ op: 'set', cells: [[0, 0, 0]], material: 'stone' }] };
  await call('manage_assets', { action: 'define', scope: 'project', asset: { id: 'post', kind: 'component', ...definition } });
  await call('build', { procedure: {
    components: { post: definition }, steps: [{ component: 'post', id: 'lamp', at: [0, 64, 0] }],
  } });
  delete modelOf(scene).parts.get('lamp').definition;
  await call('edit_model', { action: 'update', part: 'lamp', at: [2, 64, 0] });
  assert.equal(blockAt(scene, 0, 64, 0), 'air');
  assert.equal(blockAt(scene, 2, 64, 0), 'stone');
});

test('a build says the same box as the model does', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  const built = await call('build', { procedure: [{ op: 'clear', id: 'hall', from: [0, 64, 0], to: [2, 64, 2] }] });
  const part = await call('get_model', { part: 'hall' });
  assert.deepEqual(built.parts[0].box, [part.box.min, part.box.max]);
});

test('the blocks the catalog lacks are named once, with the error that stopped the run', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await assert.rejects(call('build', {
    procedure: {
      components: { post: { steps: [
        { op: 'fill', from: [0, 64, 0], to: [0, 64, 0], material: 'no_such_block' },
        { op: 'fill', from: [0, 64, 0], to: [0, 64, 0], material: 'stone', colour: 'red' },
      ] } },
      steps: [{ component: 'post', id: 'lamp' }],
    },
    dry_run: true,
  }), error => {
    // The summary is named once, and the blocks found before the fault are named with it.
    assert.equal((error.message.match(/Unknown blocks in this procedure/g) ?? []).length, 1);
    assert.match(error.message, /unknown argument "colour"/);
    assert.match(error.message, /Unknown block "minecraft:no_such_block"/);
    return true;
  });
});

test('a step inside a component counts from its neighbours and takes the material overrides of the part that holds it', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: {
    components: { bench: { steps: [
      { op: 'solid', id: 'leg', kind: 'box', at: [0, 0, 0], size: [1, 2, 1], material: 'stone' },
      { op: 'solid', id: 'top', kind: 'box', at: ['@leg.max_x + 1', 2, 0], size: [2, 1, 1], material: 'stone' },
    ] } },
    steps: [{ component: 'bench', id: 'seat', at: [0, 0, 0], material_map: { stone: 'oak_planks' } }],
  } });
  // The top sits beside the leg, and takes the material of the instance.
  assert.equal(blockAt(scene, 1, 2, 0), 'oak_planks');

  // The step is patched in place: it counts from its neighbour again, and the
  // material overrides of the part that holds it still apply.
  const updated = await call('edit_model', { action: 'update', part: 'seat__top', args: { size: [3, 1, 1] } });
  assert.ok(updated.changes > 0);
  assert.equal(blockAt(scene, 3, 2, 0), 'oak_planks');
  assert.equal(blockAt(scene, 1, 2, 0), 'oak_planks');
});

test('parent anchors follow an updated child and undo after reopening the native project', async () => {
  let scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: {
    components: { bench: {
      anchors: { peak: '= @leg.max_y' },
      steps: [
        { op: 'solid', id: 'leg', kind: 'box', at: [0, 0, 0], size: [1, 2, 1], material: 'stone' },
        { op: 'solid', id: 'top', kind: 'box', at: ['@leg.max_x + 1', 2, 0], size: [2, 1, 1], material: 'stone' },
      ],
    } },
    steps: [{ component: 'bench', id: 'seat', at: [0, 0, 0] }],
  } });
  const refs = async () => (await call('get_model', { export: true })).model.parts.find(part => part.id === 'seat').refs;
  assert.equal((await refs()).peak, 1);
  await call('edit_model', { action: 'update', part: 'seat__leg', args: { size: [1, 5, 1] } });
  assert.equal((await refs()).peak, 4);
  scene = await decodeNativeProject(encodeNativeProject(scene));
  assert.equal(modelOf(scene).parts.get('seat').box.max[1], 4);
  await scene.undo();
  assert.equal(modelOf(scene).parts.get('seat').box.max[1], 2);
  assert.equal((await refs()).peak, 1);
  assert.equal(blockAt(scene, 0, 4, 0), 'air');
});

test('a part built before the seeds were kept finds its seed in the runs the project kept', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('build', { procedure: { seed: '987654321', steps: [
    { op: 'terrain', id: 'land', from: [0, 0], to: [5, 5], y: 64, noise: { amplitude: 4, scale: 8 } },
  ] } });
  const ground = surfaceOf(scene);

  // An old project: the part does not keep the world seed yet.
  const model = modelOf(scene);
  const part = model.parts.get('land');
  const old = { ...part };
  delete old.worldSeed;
  model.parts.set('land', old);

  // The seed of the run that built it is found in the runs the project kept, so
  // the ground is the same ground.
  await call('edit_model', { action: 'update', part: 'land', args: { thickness: 3 } });
  assert.deepEqual(surfaceOf(scene), ground);
  assert.equal(modelOf(scene).parts.get('land').worldSeed, '987654321');
});

test('a component keeps the footprint of an anonymous clear in the model', async () => {
  const scene = sceneOf([[10, 64, 0, 'stone']]);
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  const result = await call('build', { procedure: {
    components: { hall: { steps: [
      { op: 'set', id: 'post', cells: [[0, 64, 0]], material: 'stone' },
      { op: 'clear', from: [10, 64, 0], to: [10, 64, 0] },
    ] } },
    steps: [{ component: 'hall', id: 'hall' }],
  } });
  assert.deepEqual(result.parts[0].box, [[0, 64, 0], [10, 64, 0]]);
  assert.deepEqual(modelOf(scene).parts.get('hall').box.max, [10, 64, 0]);
});

test('parts built in separate calls keep their claims and allow later anonymous writes', async () => {
  let scene = sceneOf([[0, 64, 0, 'dirt']]);
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  for (const [id, material] of [['base', 'stone'], ['upper', 'gold_block']]) {
    await call('build', { procedure: [{ op: 'set', id, cells: [[0, 64, 0]], material }] });
  }
  await call('edit_model', { action: 'update', part: 'base', args: { material: 'cobblestone' } });
  scene = await decodeNativeProject(encodeNativeProject(scene));
  assert.deepEqual(modelOf(scene).claims.get('0,64,0'), ['base', 'upper']);
  assert.equal(blockAt(scene, 0, 64, 0), 'gold_block');
  await call('build', { procedure: [{ op: 'clear', from: [0, 64, 0], to: [0, 64, 0] }] });
  assert.equal(blockAt(scene, 0, 64, 0), 'air');
  await call('edit_model', { action: 'remove', parts: ['upper'] });
  assert.equal(blockAt(scene, 0, 64, 0), 'cobblestone');
  await call('edit_model', { action: 'remove', parts: ['base'] });
  assert.equal(blockAt(scene, 0, 64, 0), 'dirt');
});
