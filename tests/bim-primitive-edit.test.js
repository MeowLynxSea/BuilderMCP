import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editorMcp } from '../src/editor/editor-mcp.ts';
import { blockAt, catalog, sceneOf } from './bim-catalog.mjs';

// A wedge: full height on the side its facing names, tapering to nothing on the other.
const wedge = (id, facing, extra = {}) => ({
  op: 'solid', id, kind: 'wedge', at: [0, 64, 0], size: [3, 2, 3], facing, material: 'stone', ...extra,
});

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
