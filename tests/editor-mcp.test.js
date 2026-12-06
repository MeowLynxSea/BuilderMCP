import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editorMcp } from '../src/editor-mcp.js';
import { BuildScene, emptyProject, stateOf } from '../src/scene.js';

test('MCP checks current permissions and targets the active project for every request', async () => {
  const first = new BuildScene(emptyProject());
  const second = new BuildScene(emptyProject());
  let scene = first;
  let access = 'disabled';
  const call = editorMcp(() => scene, {
    access: () => access,
    catalog: () => ({ state: stateOf }),
    status() {},
  });
  const blocks = [{ pos: [0, 0, 0], state: 'minecraft:stone' }];
  await assert.rejects(call('list_blocks', {}), /disabled/);
  access = 'read_only';
  assert.equal((await call('list_blocks', {})).total, 0);
  for (const name of ['set_blocks', 'set_camera', 'select_box', 'open_project', 'save_project', 'export_structure', 'import_resource_pack']) {
    await assert.rejects(call(name, { blocks }), /read-only/);
  }
  assert.equal(first.blocks.size, 0);
  access = 'read_write';
  await call('set_blocks', { blocks });
  scene = second;
  assert.equal((await call('list_blocks', {})).total, 0);
  await call('set_blocks', { blocks: [{ ...blocks[0], state: 'minecraft:glass' }] });
  assert.equal(first.blocks.values().next().value.state.name, 'minecraft:stone');
  assert.equal(second.blocks.values().next().value.state.name, 'minecraft:glass');
});

test('bulk MCP edits yield without exposing partial results and undo as one change', async () => {
  const scene = new BuildScene(emptyProject());
  const notifications = [];
  scene.onChange(change => notifications.push(change));
  const call = editorMcp(() => scene, {
    access: () => 'read_write',
    catalog: () => ({ state: stateOf }),
    applyHistory: action => scene[action](),
    status() {},
  });
  const duringEdit = new Promise(resolve => setTimeout(() => resolve({ size: scene.blocks.size, editing: scene.editing }), 0));
  const fill = call('fill_box', { from: [0, 0, 0], to: [99, 9, 99], state: 'stone' });
  await assert.rejects(call('remove_box', { from: [0, 0, 0], to: [0, 0, 0] }), /批量编辑正在进行/);
  assert.deepEqual(await duringEdit, { size: 0, editing: true });
  assert.deepEqual(await fill, { changes: 100_000, blockCount: 100_000 });
  assert.equal(notifications.length, 1);
  assert.deepEqual(await call('undo_redo', { action: 'undo' }), { applied: true, blockCount: 0 });
  assert.deepEqual(await call('undo_redo', { action: 'redo' }), { applied: true, blockCount: 100_000 });
  const revision = scene.revision;
  await assert.rejects(call('set_blocks', { blocks: [{ pos: [0, 0, 0], state: 'glass' }, { pos: [1, 0, 0], state: '?' }] }), /无效/);
  assert.equal(scene.revision, revision);
  assert.equal(scene.blocks.get('0,0,0').state.name, 'minecraft:stone');
});
