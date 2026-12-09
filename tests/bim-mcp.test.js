import assert from 'node:assert/strict';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { decodeNativeProject, encodeNativeProject } from '../src/core/native-project.ts';
import { editorMcp } from '../src/editor/editor-mcp.ts';
import specification from '../src/mcp-tools.json' with { type: 'json' };
import { blockAt, catalog, sceneOf } from './bim-catalog.mjs';

test('selective rebuild of a rotated terrain component preserves both local and site-plan holes', async () => {
  const scene = sceneOf([[30, 64, 40, 'stone'], [30, 64, 42, 'stone']]);
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  const land = { op: 'terrain', id: 'land', from: [0, 0], to: [3, 0], y: 0, thickness: 1 };
  const procedure = terrain => ({
    components: { pad: { steps: [terrain] } },
    steps: [{ component: 'pad', id: 'terrace', at: [30, 64, 40], rotation: 90 }],
  });
  await call('build', { procedure: procedure(land) });
  await call('site_plan', { action: 'set', plan: { regions: [
    { id: 'existing', from: [30, 60, 42], to: [30, 70, 42], rule: 'preserve' },
  ] } });
  const next = procedure({
    ...land, y: 1,
    exclude: [{ from: [0, 0], to: [0, 0] }],
    exclude_plan: 'preserve',
  });

  await call('build', { procedure: next, only: ['terrace'] });
  for (const z of [40, 42]) {
    assert.equal(blockAt(scene, 30, 64, z), 'grass_block');
    assert.equal(blockAt(scene, 30, 65, z), 'air');
  }
  for (const z of [41, 43]) {
    assert.equal(blockAt(scene, 30, 64, z), 'air');
    assert.equal(blockAt(scene, 30, 65, z), 'grass_block');
  }

  const excluded = procedure({ ...land, y: 2, exclude: [{ from: [0, 0], to: [3, 0] }] });
  const frozen = await call('build', { procedure: excluded, only: ['terrace'] });
  assert.equal(frozen.changes, 0);
  assert.equal(frozen.parts.find(part => part.id === 'terrace').box, null);
});

test('the tools warn that a weighted material mix is drawn per cell', () => {
  const description = name => specification.tools.find(tool => tool.name === name).description;
  assert.match(description('build'), /mix is drawn per cell/);
  assert.match(description('build'), /speckled/);
  assert.match(description('list_build_steps'), /speckled/);
});

test('site plans reserve future space, support geometric regions and can be cleared', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('site_plan', { action: 'set', plan: { regions: [
    { id: 'road', from: [0, 64, 0], to: [2, 66, 2], rule: 'reserve', allow_parts: ['road'], shape: 'box' },
    { id: 'tower', from: [5, 64, 5], to: [9, 72, 9], rule: 'keep_clear', shape: 'ellipsoid' },
  ] } });
  assert.equal((await call('site_plan', { action: 'list', limit: 1 })).nextOffset, 1);
  assert.equal((await call('site_plan', { action: 'get', id: 'tower' })).region.shape, 'ellipsoid');
  const guide = { id: 'guide', from: [10, 60, 10], to: [12, 64, 12], rule: 'guide' };
  assert.equal((await call('site_plan', { action: 'add', region: guide })).total, 3);
  await assert.rejects(call('site_plan', { action: 'add', region: guide }), /unique name/);
  const updated = await call('site_plan', { action: 'update', region: { ...guide, shape: 'cylinder' } });
  assert.equal(updated.region.shape, 'cylinder');
  assert.deepEqual((await call('site_plan', {})).regions.map(region => region.id), ['road', 'tower', 'guide']);
  assert.equal((await call('site_plan', { action: 'remove', id: 'guide' })).total, 2);
  await assert.rejects(call('site_plan', { action: 'get', id: 'guide' }), /no site plan region/);
  await assert.rejects(call('build', { procedure: [{ op: 'fill', id: 'house', from: [0, 64, 0], to: [0, 64, 0], material: 'stone' }], dry_run: true }), /space plan conflict/);
  const road = await call('build', { procedure: [{ op: 'fill', id: 'road', from: [0, 64, 0], to: [0, 64, 0], material: 'stone' }], dry_run: true });
  assert.equal(road.space.ok, true);
  const tower = await call('site_plan', { action: 'get', id: 'tower' });
  const fill = { op: 'fill', from: [7, 68, 7], to: [7, 68, 7], material: 'stone' };
  await assert.rejects(call('build', { procedure: [fill] }), /space plan conflict/);
  await call('site_plan', { action: 'update', region: { ...tower.region, rule: 'guide' } });
  assert.equal((await call('build', { procedure: [fill] })).changes, 1);
  const cleared = await call('site_plan', { action: 'clear' });
  assert.deepEqual([cleared.regions, cleared.total], [[], 0]);
  for (const action of ['show', 'hide']) {
    await assert.rejects(call('site_plan', { action }), /site_plan action must be/);
  }
});

test('site plan regions take solid shapes that are inscribed in their box', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  const region = { id: 'volume', from: [0, 64, 0], to: [8, 72, 8], rule: 'keep_clear' };
  let probes = 0;
  const place = (pos) => call('build', { procedure: [{ op: 'fill', id: `probe${probes++}`, from: pos, to: pos, material: 'stone' }] });
  const inside = async (shape, pos) => {
    await call('site_plan', { action: 'set', plan: { regions: [{ ...region, shape }] } });
    await assert.rejects(place(pos), /space plan conflict/);
  };
  const outside = async (shape, pos) => {
    await call('site_plan', { action: 'set', plan: { regions: [{ ...region, shape }] } });
    assert.equal((await place(pos)).changes, 1);
    await call('site_plan', { action: 'clear' });
  };
  await inside('sphere', [4, 68, 4]);
  await outside('sphere', [0, 68, 0]);
  await inside('cone', [4, 64, 4]);
  await outside('cone', [8, 64, 8]);
  await inside('pyramid', [4, 64, 4]);
  await outside('pyramid', [0, 72, 0]);
  await inside('wedge', [4, 68, 4]);
  await outside('wedge', [4, 72, 0]);
  await inside('cylinder', [4, 64, 4]);
  await outside('cylinder', [8, 72, 8]);
  await inside('box', [0, 64, 0]);
  await assert.rejects(call('site_plan', { action: 'set', plan: { regions: [{ ...region, shape: 'torus' }] } }), /shape must be/);
});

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

test('a call runs on a budget of unfolded steps and asks for more with max_steps', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  const windows = { steps: [{ op: 'fill', from: [0, 0, 0], to: [0, 0, 0], material: 'stone', repeat: 12 }] };
  const limits = { buildSteps: 4, buildStepCeiling: 20 };
  // The budget holds the call back until it asks for more steps.
  await assert.rejects(call('build', { procedure: windows }, limits), /unfolds into more than 4 steps\. Split it into several calls\. A single call may run up to 20 steps; ask for that with max_steps\./);
  const more = await call('build', { procedure: windows, max_steps: 12 }, limits);
  assert.equal(more.steps.length, 12);
  // The ceiling is where a single call stops, whatever it asks for.
  await assert.rejects(call('build', { procedure: windows, max_steps: 21 }, limits), /max_steps 21 is above the hard ceiling of 20 steps/);
  await assert.rejects(call('build', { procedure: windows, max_steps: 0 }, limits), /max_steps must be a positive integer/);
  await assert.rejects(call('build', { procedure: windows, max_steps: 2.5 }, limits), /max_steps must be a positive integer/);
  // The ceiling only caps the budget while it is lower than the configured value.
  const lowered = { buildSteps: 12, buildStepCeiling: 5 };
  await assert.rejects(call('build', { procedure: windows }, lowered), /unfolds into more than 5 steps/);
  const raised = { ...lowered, buildStepCeiling: 20 };
  assert.equal((await call('build', { procedure: windows }, raised)).steps.length, 12);
});

test('build previews slope gaps and replacement, with optional post contacts and grading', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('set_blocks', { blocks: [
    { pos: [0, 60, 0], state: 'stone' },
    { pos: [1, 64, 0], state: 'stone' },
    { pos: [2, 64, 0], state: 'stone' },
    { pos: [2, 65, 0], state: 'stone' },
    { pos: [3, 30, 0], state: 'stone' },
  ] });
  const floor = { op: 'floor', id: 'deck', from: [0, 0], to: [3, 0], y: 65, material: 'oak_planks' };
  const preview = options => call('build', { procedure: [floor], dry_run: true, ...options });
  assert.deepEqual((await preview()).terrain, {
    replaced: 1, replacedExamples: [[2, 65, 0]], contacts: 4, supported: 2, unsupported: 2,
    maxGap: 4, noSupportWithinDepth: 1, scanDepth: 32,
    gapExamples: [{ pos: [0, 65, 0], gap: 4 }, { pos: [3, 65, 0], gap: null }],
  });
  const posts = await preview({ support_points: [[1, 65, 0], [2, 65, 0]] });
  assert.deepEqual([posts.terrain.contacts, posts.terrain.unsupported, posts.terrain.replaced], [2, 0, 1]);
  await assert.rejects(preview({ support_points: [[0, 64, 0]] }), /not a planned construction block/);
  assert.equal(blockAt(scene, 2, 65, 0), 'stone');
  const grade = { op: 'grade_site', id: 'pad', from: [0, 0], to: [3, 0], y: 64 };
  const graded = await preview({ procedure: [grade, floor] });
  assert.deepEqual([graded.terrain.replaced, graded.terrain.supported, graded.terrain.unsupported], [0, 4, 0]);
  await call('build', { procedure: [grade, floor] });
  assert.equal(blockAt(scene, 0, 64, 0), 'dirt');
  assert.equal(blockAt(scene, 2, 65, 0), 'oak_planks');
  assert.equal((await preview({ only: ['deck'] })).terrain.replaced, 0);
});

test('a dry run names every block the catalog does not have, with the closest names it knows', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  const error = await call('build', { procedure: [
    { op: 'fill', from: [0, 0, 0], to: [1, 0, 1], material: 'minecraft:chain' },
    { op: 'fill', from: [0, 1, 0], to: [1, 1, 1], material: 'minecraft:granite_wall' },
  ], dry_run: true }).then(() => null, (failure) => failure);
  // One round names every block the catalog lacks, each with the step that asked for it.
  assert.match(error.message, /Unknown blocks in this procedure \(2\)/);
  assert.match(error.message, /steps\[0\]: Unknown block "minecraft:chain" for fill material\./);
  assert.match(error.message, /steps\[1\]: Unknown block "minecraft:granite_wall" for fill material\. Did you mean "minecraft:granite"/);
  // A dry run writes nothing.
  assert.equal(scene.blocks.size, 0);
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
  const fill = await call('list_build_steps', { op: 'fill' });
  assert.deepEqual([fill.op, fill.args.material.type, fill.args.material.required], ['fill', 'material', true]);
  // A mix is drawn per cell, so the library warns that a mixed surface comes out speckled.
  assert.match(fill.args.material.description, /mix is drawn per cell/);
  assert.match(fill.args.material.description, /speckled/);
  assert.match((await call('list_build_steps', { section: 'materials' })).syntax.materials, /mix is drawn per cell.*speckled/);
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
  await assert.rejects(call('analyze', { check: 'doors' }), /analyze: check must be one of stats, find, plan, section, elevation, slope, enclosure, connected, clearance\./);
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
  await assert.rejects(call('edit_model', { action: 'nope' }), /action must be remove, update, import or clear\./);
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

test('the step library answers every request with the directory of the skill the app ships with', async () => {
  const scene = sceneOf();
  const directory = '/tmp/builder-mcp-skill-abc123';
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {}, skillDir: () => directory });
  // The hint travels with the table of contents, with a section and with a single step.
  for (const args of [{}, { section: 'steps.walls' }, { op: 'fill' }]) {
    const answer = await call('list_build_steps', args);
    assert.equal(answer.skill.directory, directory);
    assert.match(answer.skill.hint, /Read the skill files/);
    assert.ok(answer.skill.hint.includes(directory));
  }
  // Without a skill unpacked the library answers as it always did.
  const plain = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  assert.equal((await plain('list_build_steps', {})).skill, undefined);
});

test('MCP imports and analyzes a slope, previews grading, and restores the original terrain', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {}, applyHistory: action => scene[action]() });
  const terrain = await call('list_build_steps', { section: 'steps.terrain' });
  assert.ok(terrain.steps.some(step => step.op === 'grade_site'));
  assert.ok(terrain.steps.some(step => step.op === 'import_heightmap'));
  const source = { op: 'import_heightmap', from: [0, 0], heights: [[0, 1, 2, 3], [0, 1, 2, 3]], base: 0 };
  assert.deepEqual((await call('build', { procedure: [source] })).steps[0].metrics, { samples: 8, no_data: 0, excluded: 0 });
  assert.match((await call('analyze', { check: 'slope' })).report, /max 45\.00°.*\n.*W 8/);
  assert.match((await call('analyze', { check: 'elevation', limit: 2 })).report, /min 0, max 3, mean 1\.50.*\n.*\n.*Y 0\.\.1: 4 columns/);
  assert.match((await call('analyze', { check: 'elevation', view: 'north' })).report, /Elevation from the north/);
  await assert.rejects(call('analyze', { check: 'slope' }, { analyzeView: 4 }), /8 columns, over the limit of 4/);
  const grade = { op: 'grade_site', id: 'pad', from: [2, 30, 1], to: [0, -5, 0], y: 1 };
  const before = scene.blocks.size;
  const preview = await call('build', { procedure: [grade], dry_run: true });
  assert.deepEqual(preview.steps[0].metrics, { cut: 2, fill: 2 });
  assert.equal(scene.blocks.size, before);
  assert.deepEqual((await call('get_model', {})).parts, []);
  assert.equal((await call('build', { procedure: [grade] })).changes, 4);
  assert.deepEqual([blockAt(scene, 0, 1, 0), blockAt(scene, 2, 2, 0), blockAt(scene, 3, 3, 0)], ['dirt', 'air', 'grass_block']);
  const rebuild = await call('build', { procedure: [grade], only: ['pad'] });
  assert.equal(rebuild.changes, 0);
  assert.deepEqual(rebuild.steps[0].metrics, preview.steps[0].metrics);
  assert.match((await call('analyze', { check: 'slope', part: 'pad' })).report, /max 0\.00°.*\n.*flat 6/);
  const { model } = await call('get_model', { export: true });
  await call('edit_model', { action: 'import', model: JSON.parse(JSON.stringify(model)) });
  assert.equal((await call('get_model', { part: 'pad' })).intact, 4);
  assert.equal((await call('edit_model', { action: 'remove', parts: ['pad'] })).changes, 4);
  assert.deepEqual([blockAt(scene, 0, 1, 0), blockAt(scene, 2, 2, 0), blockAt(scene, 3, 3, 0)], ['air', 'grass_block', 'grass_block']);
  const unnamed = { ...grade, id: undefined };
  await call('build', { procedure: [unnamed] });
  await call('undo_redo', { action: 'undo' });
  assert.equal(blockAt(scene, 2, 2, 0), 'grass_block');
});

test('MCP imports ASCII DEM and interpolates contour lines, preserving no-data columns and rejecting invalid sites', async () => {
  const scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  const dem = { op: 'import_heightmap', from: [-2, 0], thickness: 1, offset: -10, scale: 2,
    dem: 'NCOLS 2\nNROWS 2\nXLLCORNER 45\nYLLCORNER 50\nCELLSIZE 25\nNODATA_value -9999\n5 -9999\n6 7' };
  const contours = { op: 'import_heightmap', from: [1, 0], width: 3, depth: 3, thickness: 1,
    contours: [{ y: 2, points: [[0, 0], [0, 2]] }, { y: 6, points: [[2, 0], [2, 2]] }] };
  const grade = { op: 'grade_site', from: [1, 1], to: [2, 1], y: 3 };
  const result = await call('build', { procedure: [dem, contours, grade] });
  assert.deepEqual(result.steps.map(step => step.metrics), [{ samples: 3, no_data: 1, excluded: 0 }, { samples: 9, no_data: 0, excluded: 0 }, { cut: 1, fill: 2 }]);
  assert.deepEqual([[-2, 0, 0], [-1, 4, 0], [-2, 2, 1], [-1, 4, 1], [1, 2, 0], [2, 4, 0], [3, 6, 0], [2, 4, 1]].map(pos => blockAt(scene, ...pos)), ['grass_block', 'air', 'grass_block', 'grass_block', 'grass_block', 'grass_block', 'grass_block', 'air']);
  const before = scene.blocks.size;
  await assert.rejects(call('build', { procedure: [grade, { op: 'import_heightmap', from: [0, 0], heights: [[1], [2, 3]] }] }), /same width/);
  await assert.rejects(call('build', { procedure: [{ ...dem, dem: dem.dem.replace('6 7', '6') }] }), /need 2 samples/);
  await assert.rejects(call('build', { procedure: [{ ...grade, to: [1_000_000, 1_000_000] }] }), /columns exceed the limit/);
  await assert.rejects(call('build', { procedure: [{ ...grade, from: [99, 99], to: [99, 99], base: -5 }] }, { buildBlocks: 5 }), /more than 5 blocks/);
  assert.equal(scene.blocks.size, before);
});

test('native projects reopen the design program, model, site plan, manual blocks and both history stacks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'builder-native-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, '学校.builder');
  let scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  await call('set_blocks', { blocks: [{ pos: [-2, 64, 0], state: 'dirt' }] });
  const plan = { regions: [{ id: 'courtyard', from: [-2, 64, 0], to: [2, 66, 2], rule: 'guide' }] };
  await call('site_plan', { plan });
  const slab = id => ({ op: 'fill', id, from: [-2, 64, 0], to: [-1, 64, 0], material: id === 'base' ? 'stone' : 'oak_planks' });
  const procedure = { seed: 7, templates: { cover: { steps: [slab('top')] } }, steps: [
    { op: 'levels', levels: { ground: 64 } }, { op: 'grid', x: [-2, 0, 2] }, slab('base'), { use: 'cover' },
  ] };
  await call('build', { procedure, dry_run: true });
  assert.equal(scene.design.procedures?.length ?? 0, 0);
  await call('build', { procedure });
  assert.equal((await call('get_model', { part: 'base' })).covered, 2);
  assert.equal(scene.design.model.baseline.get('-2,64,0').name, 'minecraft:dirt');
  const pos = [-3, 64, 0];
  const blockEntity = { lootTable: 'example:chests/treasure', lootTableSeed: '-9223372036854775808' };
  await scene.setBlocks([{ pos, state: 'chest', blockEntity }, { pos: [-2, 64, 0], state: 'air' }]);
  scene.select([pos.join(',')]);
  await scene.fillBox([16, 0, 0], [31, 15, 15], 'glass');
  await scene.removeBox([16, 0, 0], [31, 15, 15]);
  assert.equal(await scene.undo(), true);
  const before = scene.snapshot();
  const model = await call('get_model', { export: true });
  const site = await call('site_plan', {});
  const revisions = [scene.revision, scene.lastRevision];
  await pipeline(encodeNativeProject(scene), createWriteStream(path));
  scene = await decodeNativeProject(createReadStream(path, { highWaterMark: 57 }));
  assert.deepEqual(scene.snapshot(), before);
  assert.deepEqual(scene.design.procedures.map(run => run.procedure), [procedure]);
  assert.deepEqual(await call('get_model', { export: true }), model);
  assert.deepEqual(await call('site_plan', {}), site);
  assert.deepEqual([...scene.selection], [pos.join(',')]);
  assert.deepEqual([scene.revision, scene.lastRevision], revisions);
  assert.equal(await scene.redo(), true);
  assert.equal(scene.blocks.has('16,0,0'), false);
  assert.equal(await scene.undo(), true);
  assert.equal(scene.blocks.get('16,0,0').state.name, 'minecraft:glass');
  await scene.undo();
  await scene.undo();
  assert.equal(scene.blocks.get('-2,64,0').state.name, 'minecraft:oak_planks');
  assert.equal(scene.blocks.has(pos.join(',')), false);
  await scene.undo();
  assert.deepEqual((await call('get_model', {})).parts, []);
  assert.equal(scene.blocks.get('-2,64,0').state.name, 'minecraft:dirt');
  assert.equal(scene.design.procedures?.length ?? 0, 0);
  await scene.undo();
  assert.equal((await call('site_plan', {})).total, 0);
  await scene.redo();
  await scene.redo();
  await scene.redo();
  assert.deepEqual(scene.blocks.get(pos.join(',')).blockEntity, blockEntity);
  assert.deepEqual(await call('get_model', { export: true }), model);
});

test('native projects stream files beyond 128 MiB and open volumes beyond the edit limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'builder-large-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'large.builder');
  const scene = sceneOf();
  await scene.fillBox([-200, 0, -250], [199, 499, 249], 'stone');
  // Also test legacy NDJSON v3 streaming > 128 MiB for backward compatibility.
  const encoder = new TextEncoder();
  const padding = ' '.repeat(60 * 1024);
  const headerLine = JSON.stringify({
    type: 'buildermcp.project', version: 3, name: scene.name, dataVersion: scene.dataVersion,
    revision: scene.revision, lastRevision: scene.lastRevision, selection: [],
  });
  function* paddedLegacyRecords() {
    yield encoder.encode(headerLine + '\n');
    let count = 0;
    for (const key of scene.blocks.sectionKeys()) {
      const box = scene.blocks.cuboid(key);
      const line = JSON.stringify({ type: 'section', key, data: box });
      yield encoder.encode(line + (count++ < 2200 ? padding : '') + '\n');
    }
    yield encoder.encode(JSON.stringify({ type: 'design' }) + '\n');
    yield encoder.encode(JSON.stringify({ type: 'end', blocks: scene.blocks.size }) + '\n');
  }
  await pipeline(paddedLegacyRecords(), createWriteStream(path));
  assert.ok((await stat(path)).size > 128 * 1024 ** 2);
  const loadedLegacy = await decodeNativeProject(createReadStream(path, { highWaterMark: 1024 * 1024 }), undefined, 1);
  assert.equal(loadedLegacy.blockLimit, 1);
  assert.equal(loadedLegacy.blocks.size, 100_000_000);
  assert.deepEqual(loadedLegacy.blocks.bounds, scene.blocks.bounds);
  assert.equal(loadedLegacy.blocks.get('-200,499,249').state.name, 'minecraft:stone');

  // Binary v5 round-trip of 100M blocks.
  const binPath = join(dir, 'large-v5.builder');
  await pipeline(encodeNativeProject(scene), createWriteStream(binPath));
  const loaded = await decodeNativeProject(createReadStream(binPath, { highWaterMark: 1024 * 1024 }), undefined, 1);
  assert.equal(loaded.blockLimit, 1);
  assert.equal(loaded.blocks.size, 100_000_000);
  assert.deepEqual(loaded.blocks.bounds, scene.blocks.bounds);
  assert.equal(loaded.blocks.get('-200,499,249').state.name, 'minecraft:stone');
});

test('native projects reject incomplete files and unsupported versions', async () => {
  const bytes = Buffer.concat([...encodeNativeProject(sceneOf())]);
  await assert.rejects(decodeNativeProject([bytes.subarray(0, -2)]), /不完整/);
  const badVersion = Uint8Array.from(bytes);
  badVersion[5] = 42;
  await assert.rejects(decodeNativeProject([badVersion]), /版本不受支持/);
  const encoder = new TextEncoder();
  await assert.rejects(decodeNativeProject([encoder.encode('{"type":"buildermcp.project","version":42}\n')]), /版本不受支持/);
});
