// Terrain that leaves parts of its own footprint alone: holes written by hand,
// rectangles that share one height field, and the footprints the site plan protects.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSitePlan } from '../src/bim/site-plan.ts';
import { blockAt, build, plan, sceneOf } from './bim-catalog.mjs';

/** The blocks a scene holds at a plan cell, from the surface down. */
const column = (scene, x, z, from, to) => {
  const rows = [];
  for (let y = from; y <= to; y++) rows.push(blockAt(scene, x, y, z));
  return rows;
};

test('terrain leaves a hole alone and keeps the ground around it continuous', async () => {
  const open = sceneOf();
  await build(open, { steps: [{ op: 'terrain', from: [0, 0], to: [8, 8], y: 64, height: '= y + x - 2.5', thickness: 3 }] });

  const holed = sceneOf();
  await build(holed, { steps: [{ op: 'terrain', from: [0, 0], to: [8, 8], y: 64, height: '= y + x - 2.5', thickness: 3, exclude: [{ from: [3, 3], to: [5, 5] }] }] });

  // The hole is empty: nothing is written in it, and nothing above the surface is cleared either.
  assert.deepEqual(column(holed, 4, 4, 60, 70), Array(11).fill('air'));
  // The ground around the hole is the same ground as without the hole, so it fits the hole.
  for (const [x, z] of [[2, 2], [2, 4], [6, 4], [4, 6], [0, 0], [8, 8]]) {
    assert.deepEqual(column(holed, x, z, 55, 70), column(open, x, z, 55, 70), `column at ${x},${z} differs`);
  }
  // The rows under the hole are untouched as well: the ground does not dive under it.
  assert.deepEqual(column(holed, 4, 4, 55, 59), Array(5).fill('air'));
});

test('terrain takes a hole of a shape, and clears nothing inside it', async () => {
  const scene = sceneOf([[2, 66, 2, 'stone'], [2, 67, 2, 'stone']]);
  await build(scene, { steps: [{ op: 'terrain', from: [0, 0], to: [8, 8], y: 64, height: '= y', thickness: 3, clear: true, exclude: [{ from: [0, 0], to: [8,  8], shape: 'ellipse' }] }] });
  // The ellipse covers the middle of the box and leaves the corners of it.
  assert.equal(blockAt(scene, 4, 64, 4), 'air');
  assert.equal(blockAt(scene, 0, 64, 0), 'grass_block');
  // What stands inside the hole is left standing: clear does not reach into it.
  assert.equal(blockAt(scene, 2, 66, 2), 'stone');
  assert.equal(blockAt(scene, 2, 67, 2), 'stone');
});

test('terrain over several rectangles shares one height field', async () => {
  const single = sceneOf();
  await build(single, { steps: [{ op: 'terrain', from: [0, 0], to: [9, 3], y: 64, height: '= y + floor(x / 3) * 3', thickness: 3, cliff: 'cobblestone' }] });

  const split = sceneOf();
  await build(split, { steps: [{ op: 'terrain', regions: [{ from: [0, 0], to: [3, 3] }, { from: [6, 0], to: [9, 3] }], y: 64, height: '= y + floor(x / 3) * 3', thickness: 3, cliff: 'cobblestone' }] });

  // The gap between the rectangles holds no ground, but the ground either side of it is one surface: the cliff at the step reads the same as it does in one piece.
  assert.deepEqual(column(split, 4, 0, 55, 80), Array(26).fill('air'));
  for (const x of [0, 3, 6, 9]) {
    assert.deepEqual(column(split, x, 1, 55, 80), column(single, x, 1, 55, 80), `column at ${x},1 differs`);
  }
  assert.equal(blockAt(split, 3, 67, 1), 'cobblestone');
  assert.equal(blockAt(single, 3, 67, 1), 'cobblestone');
});

test('terrain leaves the footprints the site plan protects alone', async () => {
  const sitePlan = parseSitePlan({
    regions: [
      { id: 'base', from: [-2, 60, -2], to: [2, 70, 2], rule: 'preserve' },
      { id: 'yard', from: [6, 60, 0], to: [9, 70, 3], rule: 'keep_clear' },
    ],
  });
  const steps = [{ op: 'terrain', from: [-4, -4], to: [10, 4], y: 64, height: '= y', thickness: 3 }];

  // Without the holes the terrain would write into the protected volumes, and the plan stops it.
  assert.throws(() => plan(sceneOf(), { steps }, { sitePlan }), /space plan conflict in \d+ cells; region "base" \(preserve\)/);

  // The preserved volume is left alone, and the yard is still written over: a keep_clear volume asks to be kept clear, not preserved, so it still has to be named.
  assert.throws(() => plan(sceneOf(), { steps: [{ ...steps[0], exclude_plan: 'preserve' }] }, { sitePlan }), /space plan conflict in \d+ cells; region "yard" \(keep_clear\)/);

  // Both are left alone when both are asked for, by rule or by name.
  const both = sceneOf();
  await build(both, { steps: [{ ...steps[0], exclude_plan: ['preserve', 'keep_clear'] }] }, { sitePlan });
  assert.equal(blockAt(both, 0, 64, 0), 'air');
  assert.equal(blockAt(both, 7, 64, 1), 'air');
  assert.equal(blockAt(both, -4, 64, -4), 'grass_block');

  const byId = sceneOf();
  await build(byId, { steps: [{ ...steps[0], exclude_regions: ['base', 'yard'] }] }, { sitePlan });
  assert.equal(blockAt(byId, 0, 64, 0), 'air');
  assert.equal(blockAt(byId, 7, 64, 1), 'air');
  assert.equal(blockAt(byId, -4, 64, -4), 'grass_block');
});

test('terrain names the holes it cannot find', () => {
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'terrain', from: [0, 0], to: [4, 4], exclude_plan: 'preserve' }] }), /exclude_plan needs a site plan/);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'terrain', from: [0, 0], to: [4, 4], exclude_regions: 'base' }] }), /exclude_regions names "base", but the project has no site plan/);
  const sitePlan = parseSitePlan({ regions: [{ id: 'base', from: [0, 60, 0], to: [2, 70, 2], rule: 'preserve' }] });
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'terrain', from: [0, 0], to: [4, 4], exclude_regions: 'yard' }] }, { sitePlan }), /exclude_regions names "yard", which the site plan does not have/);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'terrain', from: [0, 0], to: [4, 4], exclude: [{ from: [0, 0], to: [4, 4], shape: 'hexagon' }] }] }), /exclude\[0\]\.shape must be box, ellipse, circle/);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'terrain', y: 64 }] }), /terrain: give from and to for the footprint, or regions for several rectangles/);
});

test('terrain counts the columns it leaves out', async () => {
  const result = await build(sceneOf(), { steps: [{ op: 'terrain', from: [0, 0], to: [8, 8], y: 64, height: '= y', thickness: 2, exclude: [{ from: [3, 3], to: [5, 5] }] }] });
  assert.deepEqual(result.steps[0].metrics, { columns: 81, excluded: 9 });
});

test('a heightmap leaves the same holes alone', async () => {
  const scene = sceneOf();
  await build(scene, { steps: [{ op: 'import_heightmap', from: [0, 0], heights: [[64, 64, 64], [64, 64, 64], [64, 64, 64]], thickness: 2, exclude: [{ from: [1, 1], to: [1, 1] }] }] });
  assert.equal(blockAt(scene, 1, 64, 1), 'air');
  assert.equal(blockAt(scene, 1, 63, 1), 'air');
  assert.equal(blockAt(scene, 0, 64, 0), 'grass_block');
  assert.equal(blockAt(scene, 2, 64, 2), 'grass_block');
});

test('a blank seed is the project seed, and the height field is the same in every call', async () => {
  const recipe = { y: 64, height: '= y + x * 0.5', noise: { amplitude: 4, scale: 16 }, thickness: 2 };
  const surface = (scene, x, z) => {
    for (let y = 120; y >= 20; y--) if (blockAt(scene, x, y, z) !== 'air') return y;
    return null;
  };
  // Every project carries its own seed, and a blank seed is that seed.
  const project = seed => { const scene = sceneOf(); scene.seed = seed; return scene; };

  // One piece of ground, and the same ground drawn in two calls that leave a gap between them.
  const one = project('4242');
  await build(one, { steps: [{ op: 'terrain', from: [0, 0], to: [50, 50], ...recipe }] });
  const two = project('4242');
  await build(two, { steps: [
    { op: 'terrain', from: [0, 0], to: [20, 20], ...recipe },
    { op: 'terrain', from: [30, 30], to: [50, 50], ...recipe },
  ] });
  for (const [x, z] of [[10, 10], [35, 35], [42, 47]]) {
    assert.equal(surface(two, x, z), surface(one, x, z), `height at ${x},${z} differs`);
  }

  // The base is drawn first, then the ground around it: the hole keeps the base, and the ground around it stands exactly where the field puts it.
  const base = project('4242');
  await build(base, { steps: [{ op: 'terrain', from: [0, 0], to: [20, 20], ...recipe }] });
  await build(base, { steps: [{ op: 'terrain', from: [-20, -20], to: [40, 40], ...recipe, exclude: [{ from: [0, 0], to: [20, 20] }] }] });
  for (const [x, z] of [[0, 0], [10, 10], [20, 20], [5, 15]]) {
    assert.equal(surface(base, x, z), surface(one, x, z), `height at ${x},${z} differs`);
  }

  // Another project seed is another world: the same recipe lands on other heights.
  const other = project('999');
  await build(other, { steps: [{ op: 'terrain', from: [0, 0], to: [20, 20], ...recipe }] });
  assert.notEqual(surface(other, 10, 10), surface(one, 10, 10));
});
