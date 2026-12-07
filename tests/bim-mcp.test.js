import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editorMcp } from '../src/editor/editor-mcp.ts';
import { blockAt, catalog, sceneOf } from './bim-catalog.mjs';

test('default budgets allow repeated build writes above 300,000 and ASCII views above 12,000 cells', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  const step = { op: 'fill', from: [0, 0, 0], to: [9, 9, 9], material: 'stone' };
  const result = await call('build', { procedure: { steps: Array.from({ length: 301 }, () => step) } });
  assert.equal(result.changes, 1000);
  assert.equal(scene.blocks.size, 1000);
  await call('set_blocks', { blocks: [{ pos: [399, 0, 399], state: 'stone' }] });
  const query = { check: 'plan', at: 0, from: [0, 0, 0], to: [199, 0, 199] };
  const { report } = await call('analyze', query);
  assert.match(report, /Plan at y 0/);
  const rows = report.split('\n').slice(2, 202);
  assert.equal(rows.length, 200);
  rows.forEach((row, z) => {
    assert.equal(row.slice(0, 5).trim(), String(z));
    assert.equal(row.slice(6).length, 200);
  });
  await assert.rejects(call('analyze', query, { analyzeView: 12_000 }), /40,000 cells, over the limit of 12,000/);
  await assert.rejects(call('analyze', { ...query, to: [399, 0, 399] }), /160,000 cells, over the limit of 100,000/);
});

const house = {
  steps: [
    { op: 'levels', levels: { ground: 64 } },
    { op: 'floor', id: 'floor', from: [0, 0], to: [4, 4], y: '@level:ground', material: 'oak_planks' },
    { op: 'walls', id: 'shell', from: [0, 0], to: [4, 4], y: '@level:ground + 1', height: 2, material: 'cobblestone', openings: [{ side: 'north', at: 2 }] },
  ],
};

test('the BIM tools publish the step library, build a procedure as one change, and read, rebuild, export and remove its parts', async () => {
  const scene = sceneOf();
  const statuses = [];
  let access = 'read_write';
  const call = editorMcp(() => scene, { access: () => access, catalog: () => catalog, status: message => statuses.push(message) });

  const library = await call('list_build_steps', {});
  assert.equal(library.steps, undefined);
  assert.ok(library.note.includes('section'));
  const names = library.sections.map(entry => entry.section);
  assert.ok(names.includes('procedure') && names.includes('steps.walls'));
  const loops = await call('list_build_steps', { section: 'loops' });
  assert.ok(loops.syntax.repeat.includes('round'));
  const walls = await call('list_build_steps', { section: 'steps.walls' });
  assert.deepEqual(walls.steps.map(step => step.op), ['wall', 'walls']);
  assert.deepEqual((({ op, args }) => ({ op, material: args.material }))(await call('list_build_steps', { op: 'fill' })), { op: 'fill', material: { type: 'material', required: true, description: 'Block ID, state object, list of them, or a { block: weight } mix.' } });
  await assert.rejects(call('list_build_steps', { op: 'flor' }), /There is no build step "flor"\. Steps: levels, grid, terrain/);
  await assert.rejects(call('list_build_steps', { section: 'steps.nowhere' }), /There is no section "steps.nowhere"/);
  await assert.rejects(call('list_build_steps', { section: 'steps.walls', op: 'wall' }), /not both/);

  // A dry run changes nothing; the real run writes every step as one change and tells the editor so.
  const preview = await call('build', { procedure: house, dry_run: true });
  assert.deepEqual([preview.dryRun, preview.changes, scene.blocks.size], [true, 57, 0]);
  assert.deepEqual(await call('build', { procedure: house }), { dryRun: false, changes: 57, blockCount: 57, steps: [{ op: 'levels', datum: true }, { id: 'floor', op: 'floor', blocks: 25 }, { id: 'shell', op: 'walls', blocks: 32 }], parts: [
    { id: 'floor', op: 'floor', blocks: 25, box: [[0, 64, 0], [4, 64, 4]] },
    { id: 'shell', op: 'walls', blocks: 32, box: [[0, 65, 0], [4, 66, 4]], refs: { door: [2, 65, 0] } },
  ] });
  assert.deepEqual(statuses, ['MCP 修改了场景']);
  assert.deepEqual([blockAt(scene, 2, 64, 0), blockAt(scene, 2, 65, 0), blockAt(scene, 0, 65, 4)], ['oak_planks', 'oak_door', 'cobblestone']);

  const model = await call('get_model', {});
  assert.deepEqual([model.levels, model.axes, model.parts], [[{ name: 'ground', y: 64 }], [], [{ id: 'floor', op: 'floor', blocks: 25, intact: 25, covered: 0, box: [[0, 64, 0], [4, 64, 4]] }, { id: 'shell', op: 'walls', blocks: 32, intact: 32, covered: 0, box: [[0, 65, 0], [4, 66, 4]] }]]);
  const shell = await call('get_model', { part: 'shell' });
  assert.deepEqual([shell.intact, shell.anchors.door, shell.anchors.top_y], [32, [2, 65, 0], 66]);
  await assert.rejects(call('get_model', { part: 'nope' }), /There is no part "nope"\. Parts: floor, shell\./);

  // An audit of what stands, as text.
  const stats = await call('analyze', { check: 'stats', limit: 2 });
  assert.match(stats.report, /57 blocks in 3 kinds; 18 air cells inside the bounds/);
  assert.match(stats.report, /oak_planks\s+25\s+43\.9%/);
  assert.match((await call('analyze', { check: 'enclosure' })).report, /No enclosed air in x 0\.\.4, y 64\.\.66, z 0\.\.4: every air cell connects to the outside\./);
  assert.match((await call('analyze', { check: 'find', blocks: 'oak_door' })).report, /oak_door: 2 blocks, x 2, y 65\.\.66, z 0/);
  await assert.rejects(call('analyze', { check: 'doors' }), /analyze: check must be one of stats, find, plan, section, elevation, enclosure, connected, clearance\./);
  await assert.rejects(call('analyze', { check: 'stats', colour: 'red' }), /analyze: unknown option "colour" for stats/);

  // Rebuilding one part changes nothing when nothing differs; a part that changed since is reported as such.
  assert.equal((await call('build', { procedure: house, only: ['shell'] })).changes, 0);
  scene.blocks.set('1,65,0', { pos: [1, 65, 0], state: catalog.state('granite'), blockEntity: null });
  assert.equal((await call('get_model', { part: 'shell' })).intact, 31);

  // Removing a part puts back what stood before it, and clearing or importing swaps the ledger without touching the scene.
  const exported = (await call('get_model', { export: true })).model;
  assert.deepEqual([exported.parts.map(part => part.id), exported.baseline.length, exported.baseline.every(([, state]) => state === null)], [['floor', 'shell'], 57, true]);
  assert.deepEqual(await call('edit_model', { action: 'remove', parts: ['floor'] }), { removed: ['floor'], changes: 25, parts: ['shell'] });
  assert.equal(blockAt(scene, 2, 64, 0), 'air');
  await assert.rejects(call('edit_model', { action: 'remove', parts: ['floor'] }), /There is no part "floor"\. Parts: shell\./);
  await assert.rejects(call('edit_model', { action: 'remove' }), /remove needs parts, the ids of the parts to take out\./);
  await assert.rejects(call('edit_model', { action: 'nope' }), /action must be remove, import or clear\./);
  assert.deepEqual(await call('edit_model', { action: 'clear' }), { cleared: 1, parts: [] });
  assert.deepEqual(await call('edit_model', { action: 'import', model: exported }), { parts: ['floor', 'shell'], levels: ['ground'], axes: [] });
  assert.equal((await call('get_model', { part: 'floor' })).covered, 0);
  assert.equal((await call('get_model', { part: 'shell' })).intact, 31);

  // What a call may do is limited, and a refused call leaves the scene as it was.
  await assert.rejects(call('build', { procedure: { steps: [{ op: 'fill', from: [0, 70, 0], to: [9, 79, 9], material: 'stone' }] } }, { buildBlocks: 500 }), /more than 500 blocks/);
  await assert.rejects(call('build', { procedure: house }, { buildSteps: 2 }), /more than 2 steps/);
  await assert.rejects(call('build', { procedure: {} }), /A procedure needs steps, an array with at least one step\./);
  await assert.rejects(call('build', { procedure: house, only: 'floor' }), /only must be a list of part ids/);
  await assert.rejects(call('build', { procedure: house, dry_run: 'yes' }), /dry_run must be a boolean/);
  assert.equal(scene.blocks.size, 32);
  access = 'read_only';
  assert.equal((await call('get_model', {})).parts.length, 2);
  await assert.rejects(call('build', { procedure: house }), /read-only/);
  await assert.rejects(call('edit_model', { action: 'clear' }), /read-only/);
  access = 'disabled';
  await assert.rejects(call('analyze', { check: 'stats' }), /disabled/);
  await assert.rejects(call('no_such_tool', {}), /Unknown tool no_such_tool/);
});
