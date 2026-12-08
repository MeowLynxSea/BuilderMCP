import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editorMcp } from '../src/editor/editor-mcp.ts';
import { BuildScene, emptyProject, stateOf } from '../src/core/scene.ts';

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
  for (const name of ['set_blocks', 'open_project', 'save_project', 'export_structure', 'import_resource_pack']) {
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

test('read-only mode keeps the low-risk view tools available', async () => {
  const scene = new BuildScene({ ...emptyProject(), blocks: [{ pos: [0, 0, 0], state: 'minecraft:stone' }] });
  let framed = null;
  const call = editorMcp(() => scene, {
    access: () => 'read_only',
    catalog: () => ({ state: stateOf }),
    frame: preset => { framed = preset; },
    cameraInfo: () => ({ preset: framed }),
    copySelection: () => scene.copySelection(),
    status() {},
  });
  assert.equal((await call('select_box', { from: [0, 0, 0], to: [0, 0, 0] })).count, 1);
  assert.equal((await call('copy_selection', {})).count, 1);
  assert.deepEqual(await call('set_camera', { preset: 'top' }), { preset: 'top' });
  assert.equal(scene.blocks.size, 1);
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

test('a hundred million cells can be filled and edited without expanding uniform sections', async () => {
  const scene = new BuildScene(emptyProject());
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => ({ state: stateOf }), status() {} });
  const from = [-16, -16, -16];
  const to = [383, 383, 608];
  assert.deepEqual(await call('fill_box', { from, to, state: 'stone' }), { changes: 100_000_000, blockCount: 100_000_000 });
  assert.deepEqual(scene.bounds, { min: from, max: to, size: [400, 400, 625] });
  assert.equal(scene.blocks.sectionCount, 25_000);
  assert.equal(scene.blocks.cuboid('-1,-1,-1').state.name, 'minecraft:stone');
  const lastPage = await call('list_blocks', { offset: 99_999_999, limit: 1 });
  assert.equal(lastPage.total, 100_000_000);
  assert.deepEqual(lastPage.items[0].pos, to);
  assert.equal(lastPage.nextOffset, null);
  const snapshot = scene.blocks.copy();
  const edited = [382, 383, 608];
  assert.equal(await scene.setBlock({ pos: edited, state: null }), 1);
  assert.equal(scene.blocks.get(edited.join(',')), undefined);
  assert.equal(snapshot.get(edited.join(',')).state.name, 'minecraft:stone');
  const page = await call('list_blocks', { from: edited, to });
  assert.equal(page.total, 1);
  assert.deepEqual(page.items[0].pos, to);
  assert.equal(await scene.undo(), true);
  assert.equal(scene.blocks.size, 100_000_000);
  assert.equal(await scene.removeBox(from, to), 100_000_000);
  assert.equal(scene.bounds, null);
});

test('MCP applies custom limits to each request and uses larger limits by default', async () => {
  const scene = new BuildScene(emptyProject());
  const call = editorMcp(() => scene, {
    access: () => 'read_write',
    catalog: () => ({ state: stateOf }),
    openProject: ({ paths }) => paths.length,
    renderBlockStates: states => states.length,
    capture: width => width,
    exportReplay: ({ max_edge }) => max_edge,
    status() {},
  });
  const limits = { setBlocks: 1, fillVolume: 3, listBlocks: 1, openPaths: 2, renderStates: 2, screenshotEdge: 512, replayEdge: 512 };
  const blocks = [0, 1].map(x => ({ pos: [x, 0, 0], state: 'stone' }));
  await assert.rejects(call('set_blocks', { blocks }, limits), /up to 1 entries/);
  assert.equal((await call('set_blocks', { blocks })).changes, 2);
  await assert.rejects(call('fill_box', { from: [0, 0, 0], to: [3, 0, 0], state: 'stone' }, limits), /超过 3 格/);
  const listed = await call('list_blocks', {}, limits);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.nextOffset, 1);
  await assert.rejects(call('list_blocks', { limit: 2 }, limits), /limit must be 1–1/);
  const paths = Array.from({ length: 33 }, (_, i) => `/structure-${i}.nbt`);
  await assert.rejects(call('open_project', { paths }, limits), /1–2 file paths/);
  assert.equal(await call('open_project', { paths }), 33);
  const states = Array(33).fill('stone');
  await assert.rejects(call('render_block_states', { states }, limits), /1–2 entries/);
  assert.equal(await call('render_block_states', { states }), 33);
  assert.equal(await call('capture_screenshot', {}, limits), 512);
  assert.equal(await call('capture_screenshot', { width: 3840 }), 3840);
  assert.equal(await call('export_replay', {}, limits), 512);
  assert.equal(await call('export_replay', { max_edge: 3840 }), 3840);
});

test('MCP scatter skips unsupported platforms and checks only a lamp foot', async () => {
  const scene = new BuildScene(emptyProject());
  const call = editorMcp(() => scene, {
    access: () => 'read_write', catalog: () => ({ state: stateOf }), applyHistory: action => scene[action](), status() {},
  });
  await call('set_blocks', { blocks: [
    ...[-5, -4, -3].map(x => ({ pos: [x, 0, 0], state: 'stone' })),
    { pos: [0, 2, 0], state: 'stone' },
    { pos: [1, 1, 0], state: 'stone' },
    { pos: [-5, 1, 2], state: 'stone' },
    { pos: [-5, 2, 2], state: 'glass' },
    { pos: [-4, 2, 2], state: 'glass' },
  ] });
  await call('select_box', { from: [-5, 0, 0], to: [-3, 0, 0] });
  const args = { from: [0, 2, 0], to: [0, 2, 0], density: 1 };
  const skipped = await call('scatter_on_surface', args);
  assert.deepEqual([skipped.instances, skipped.skipped, skipped.skippedUnsupported, skipped.changes], [0, 1, 1, 0]);
  const accepted = await call('scatter_on_surface', { ...args, min_support: 0 });
  assert.equal(accepted.instances, 1);
  assert.equal((await call('undo_redo', { action: 'undo' })).applied, true);
  await call('select_box', { from: [-5, 1, 2], to: [-4, 2, 2] });
  const lamp = await call('scatter_on_surface', { ...args, min_support: 1 });
  assert.equal(lamp.instances, 1);
  assert.equal(scene.blocks.has('1,4,0'), true);
});

test('MCP mirrors a prop, spaces copies and scatters them on a stepped roof', async () => {
  const scene = new BuildScene(emptyProject());
  const call = editorMcp(() => scene, {
    access: () => 'read_write', catalog: () => ({ state: stateOf }),
    editScene: run => run(scene), applyHistory: action => scene[action](), status() {},
  });
  const prop = { pos: [-5, 0, 0], state: 'red_banner[rotation=4]', blockEntity: { patterns: [{ pattern: 'minecraft:rhombus', color: 'blue' }] } };
  await call('set_blocks', { blocks: [prop,
    { pos: [0, 2, 0], state: 'stone' }, { pos: [0, 3, 0], state: 'stone' },
    { pos: [1, 2, 0], state: 'stone' }, { pos: [3, 2, 0], state: 'stone' },
    { pos: [3, 3, 0], state: 'glass' },
  ] });
  await call('select_box', { from: prop.pos, to: prop.pos });
  const mirrored = await call('mirror_selection', { plane: 'yz', at: -4.5 });
  assert.equal(mirrored.changes, 2);
  assert.equal(scene.blocks.has('-5,0,0'), false);
  assert.equal(scene.blocks.get('-4,0,0').state.properties.rotation, '12');
  assert.deepEqual(scene.blocks.get('-4,0,0').blockEntity, prop.blockEntity);
  const array = await call('array_selection', { from: [-4, 0, 0], to: [3, 0, 0], spacing: 2 });
  assert.equal(array.instances, 4);
  assert.deepEqual(scene.selected.map(block => block.pos[0]), [-4, -2, 0, 2]);
  await call('select_box', { from: [-4, 0, 0], to: [-4, 0, 0] });
  const args = { from: [0, 2, 0], to: [3, 3, 0], density: 1, seed: 42, random_rotation: true };
  const scatter = await call('scatter_on_surface', args);
  assert.equal(scatter.instances, 3);
  assert.deepEqual(scene.selected.map(block => block.pos), [[0, 4, 0], [1, 3, 0], [3, 4, 0]]);
  const placed = scene.selected;
  assert.deepEqual(placed[0].blockEntity, prop.blockEntity);
  assert.equal((await call('undo_redo', { action: 'undo' })).applied, true);
  assert.deepEqual(await call('scatter_on_surface', args), scatter);
  assert.deepEqual(scene.selected, placed);
});

test('MCP version tools review, apply and persist partial and full merges', async () => {
  let scene = new BuildScene(emptyProject());
  let access = 'read_write';
  const call = editorMcp(() => scene, {
    access: () => access,
    catalog: () => ({ state: stateOf }),
    editVersions: async action => action(scene),
    status() {},
  });
  const set = (x, state) => call('set_blocks', { blocks: [{ pos: [x, 0, 0], state }] });
  const commit = message => call('create_project_snapshot', { message });
  const checkout = branch => call('checkout_project_branch', { branch });
  const review = source_branch => call('review_project_merge', { source_branch });
  const merge = (review_id, decisions) => call('merge_project_branch', { review_id, decisions });
  const list = args => call('list_project_versions', args);

  assert.equal((await list({})).head, null);
  await set(0, 'stone');
  assert.equal((await commit('Base')).id, 1);
  await call('create_project_branch', { name: 'option', snapshot_id: 1 });
  await checkout('option');
  await set(0, 'glass');
  await set(16, 'gold_block');
  assert.equal((await commit('Option')).id, 2);
  await checkout('主分支');
  await set(0, 'bricks');
  await assert.rejects(checkout('option'), /建立快照/);
  await commit('Target');

  access = 'read_only';
  const difference = await call('compare_project_versions', { from_snapshot: 1, to_snapshot: 2, limit: 1 });
  assert.equal(difference.total, 2);
  assert.equal(difference.nextOffset, 1);
  const first = await review('option');
  assert.equal(first.total, 2);
  const detail = await call('review_project_merge', { review_id: first.reviewId, row_id: 'blocks:0,0,0' });
  assert.equal(detail.cells.items[0].conflict, true);
  assert.equal(detail.cells.items[0].source.state.name, 'minecraft:glass');
  await assert.rejects(merge(first.reviewId, { 'blocks:1,0,0': 'source' }), /read-only/);
  assert.equal((await list({})).head, 3);

  access = 'read_write';
  assert.equal((await merge(first.reviewId, { 'blocks:1,0,0': 'source' })).partial, true);
  await assert.rejects(merge(first.reviewId, {}), /stale/);
  assert.deepEqual((await list({ snapshot_id: 4 })).decisions.items, [['blocks:1,0,0', 'source']]);
  const { encodeNativeProject, decodeNativeProject } = await import('../src/core/native-project.ts');
  scene = await decodeNativeProject(encodeNativeProject(scene));
  const next = await review('option');
  assert.deepEqual(next.items.map(item => item.id), ['blocks:0,0,0']);
  const result = await merge(next.reviewId, { 'blocks:0,0,0': 'source' });
  assert.equal(result.partial, false);
  assert.deepEqual(result.snapshot.parents, [4, 2]);
  assert.equal(scene.blocks.at(0, 0, 0).state.name, 'minecraft:glass');
  assert.equal(scene.blocks.at(16, 0, 0).state.name, 'minecraft:gold_block');
});
