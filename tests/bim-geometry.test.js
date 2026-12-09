import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileField, emitShapes } from '../src/bim/surface.ts';
import { SHAPES } from '../src/bim/shapes.ts';
import { evaluate } from '../src/bim/expression.ts';
import { anchorValue } from '../src/bim/model.ts';
import { expand, OPS, catalog } from '../src/bim/ops/index.ts';
import { fillPolygon } from '../src/bim/ops/common.ts';
import { createResolver } from '../src/bim/resolve.ts';
import { blockAt, build, plan, sceneOf, statesOf } from './bim-catalog.mjs';
import { stateKey } from '../src/core/scene.ts';

const describe = compiled => [...emitShapes(compiled)].map(({ pos, shape }) => [pos.join(','), SHAPES[shape]].map(part => typeof part === 'string' ? part : [part.kind, part.half, part.facing, part.shape].filter(Boolean).join('/')).join(':'));

test('expressions count from parts, levels and grid axes, with functions and component references', () => {
  const parts = { walls: { top_y: 68, door: [7, 65, 14], width: 9 }, stairs: { landing: [3, 70] } };
  const scope = {
    reference: (subject, name) => anchorValue(parts[subject], name),
    datum: (kind, name) => (kind === 'level' ? { L2: 69 }[name] : { 1: 0, B: 6 }[name]),
    variable: name => ({ i: 3, x: 10 }[name]),
  };
  // An anchor is read whole, or as one component of a point.
  assert.equal(anchorValue(parts.walls, 'width'), 9);
  assert.equal(anchorValue(parts.walls, 'door_z'), 14);
  assert.equal(anchorValue(parts.walls, 'roof_y'), undefined);
  assert.equal(anchorValue(parts.walls, 'top_x'), undefined);
  assert.equal(evaluate('@walls.top_y + 1', scope), 69);
  assert.equal(evaluate('@level:L2 - 2 * @grid:B', scope), 57);
  // x axes are numbered by default, so a reference may be all digits.
  assert.equal(evaluate('@grid:1 + 4', scope), 4);
  assert.deepEqual(evaluate('@walls.door', scope), [7, 65, 14]);
  assert.equal(evaluate('@walls.door_z + 2', scope), 16);
  assert.equal(evaluate('@stairs.landing_x', scope), 3);
  assert.equal(evaluate('clamp(-5, 0, 3) + hypot(3, 4) + min(i, 1) + max(i, x) + floor(2.9) + ceil(2.1) + abs(-1) + round(2.5) + sqrt(16) + sign(-3)', scope), 0 + 5 + 1 + 10 + 2 + 3 + 1 + 3 + 4 - 1);
  assert.equal(evaluate('2 ^ 3 ^ 2', scope), 512);
  assert.equal(evaluate('round(pi() * 100) / 100', scope), 3.14);
  assert.throws(() => evaluate('@walls.roof_y', scope), /Unknown reference "@walls.roof_y"/);
  assert.throws(() => evaluate('j + 1', scope), /Unknown name "j"/);
  assert.throws(() => evaluate('1 +', scope), /ends unexpectedly/);
  assert.throws(() => evaluate('sin(@walls.door)', scope), /is a point/);
  assert.throws(() => evaluate('1 / 0', scope), /not a finite number/);
});

test('argument values take templates, expressions and arithmetic left by templates', () => {
  const variables = { i: 2, n: 3 };
  const scope = { reference: (subject, name) => anchorValue({ top_y: 69, door: [3, 64, 14] }, name), datum: () => 1, variable: name => variables[name] };
  const ctx = { evaluate: (text, vars = {}) => evaluate(text.trimStart().replace(/^=/, ''), { ...scope, variable: name => vars[name] }) };
  assert.equal(expand(ctx, '{{i}} * 4 + 1', variables), 9);
  assert.equal(expand(ctx, '= @walls.top_y - 2', {}), 67);
  assert.equal(expand(ctx, '@grid:1 + {{i}} * 3', { i: 2 }), 7);
  assert.deepEqual(expand(ctx, ['{{i}}', '@walls.door_z', [1, '{{n}}']], variables), [2, 14, [1, 3]]);
  assert.deepEqual(expand(ctx, { at: { x: '{{i}} + 1' }, kind: 'door_{{i}}', state: { name: 'oak_stairs', properties: { facing: 'north' } } }, variables), { at: { x: 3 }, kind: 'door_2', state: { name: 'oak_stairs', properties: { facing: 'north' } } });
  assert.deepEqual(expand(ctx, { name: 'oak_{{i}}', properties: { facing: 'north' } }, variables), { name: 'oak_{{i}}', properties: { facing: 'north' } });
  // Text with a template inside stays text, and a state object is left alone for what reads its properties.
  assert.equal(expand(ctx, 'floor_{{i}}', variables), 'floor_2');
  assert.equal(expand(ctx, 'oak_planks', variables), 'oak_planks');
  assert.equal(expand(ctx, 7, variables), 7);
});

test('a footprint includes its outline cells, so floors fill the ring their walls stand on', () => {
  assert.equal(fillPolygon([[0, 0], [10, 0], [10, 14], [0, 14]]).length, 11 * 15);
  assert.deepEqual(fillPolygon([[2, 2], [2, 2], [2, 2]]), [[2, 2]]);
  assert.equal(fillPolygon([[0, 0], [6, 0], [0, 6]]).length, 28);
  assert.equal(fillPolygon([[0, 0], [6, 0], [6, 3], [3, 3], [3, 6], [0, 6]]).length, 7 * 4 + 4 * 3);
  assert.equal(fillPolygon([[4, 0], [8, 4], [4, 8], [0, 4]]).length, 41);
  // Winding does not matter, and the cells come row by row from the north west.
  assert.deepEqual(fillPolygon([[0, 1], [2, 1], [2, 0], [0, 0]]), [[0, 0], [1, 0], [2, 0], [0, 1], [1, 1], [2, 1]]);
});

test('the surface compiler turns slopes into stairs and slabs instead of whole blocks', () => {
  // A 45° roof: one straight stair per step, its high side uphill.
  const roof = compileField({ bounds: { min: [0, 0, 0], max: [4, 4, 0] }, column: px => [Math.floor(px) - 1, px - 1] });
  assert.deepEqual(describe(roof), ['1,0,0:stairs/bottom/east/straight', '2,1,0:stairs/bottom/east/straight', '3,2,0:stairs/bottom/east/straight', '4,3,0:stairs/bottom/east/straight']);
  assert.deepEqual(roof.stats, { cells: 4, full: 0, slabs: 0, stairs: 4, walls: 0 });

  // A 1:2 slope: a slab under a stair, the stair under a full block.
  assert.deepEqual(describe(compileField({ bounds: { min: [0, 0, 0], max: [3, 1, 0] }, column: px => [0, px / 2] })), [
    '0,0,0:slab/bottom', '1,0,0:stairs/bottom/east/straight', '2,0,0:full', '2,1,0:slab/bottom', '3,0,0:full', '3,1,0:stairs/bottom/east/straight',
  ]);
  // The same slope as a ceiling shows its underside: top slabs and top stairs.
  assert.deepEqual(describe(compileField({ bounds: { min: [0, 0, 0], max: [3, 1, 0] }, column: px => [2 - px / 2, 2] })), [
    '0,1,0:slab/top', '1,1,0:stairs/top/east/straight', '2,0,0:slab/top', '2,1,0:full', '3,0,0:stairs/top/east/straight', '3,1,0:full',
  ]);
  // A family without stairs still lays the slope, in slabs and whole blocks: each stair gives way to the slab under it.
  const plain = compileField({ bounds: { min: [0, 0, 0], max: [3, 1, 0] }, column: px => [0, px / 2] }, { stairs: false });
  assert.deepEqual(describe(plain), ['0,0,0:slab/bottom', '1,0,0:slab/bottom', '2,0,0:full', '2,1,0:slab/bottom', '3,0,0:full', '3,1,0:slab/bottom']);
  assert.throws(() => compileField({ bounds: { min: [0, 0, 0], max: [3, 1, 0] }, column: px => [0, px / 2] }, { detail: 5 }), /detail must be 2, 4 or 6/);
});

test('a compiled sphere is whole blocks deep inside, air far outside, and closer to the ball than sampling cell centres', () => {
  const scene = sceneOf();
  const { entries } = plan(scene, { steps: [{ op: 'solid', kind: 'sphere', at: [0, 0, 0], radius: 4, surface: true, material: 'quartz_block' }] });
  const placed = statesOf(entries);
  const centre = [0.5, 0.5, 0.5];
  const radius = 4.5;
  const distance = (x, y, z) => Math.hypot(x - centre[0], y - centre[1], z - centre[2]);
  const inside = Math.sqrt(3) / 2;
  let partial = 0;
  for (let x = -5; x <= 5; x++) {
    for (let y = -5; y <= 5; y++) {
      for (let z = -5; z <= 5; z++) {
        const state = placed.get(`${x},${y},${z}`);
        const middle = distance(x + 0.5, y + 0.5, z + 0.5);
        if (middle + inside <= radius) assert.equal(state?.name, 'minecraft:quartz_block', `${x},${y},${z} lies inside and must be whole`);
        else if (middle - inside > radius) assert.equal(state, undefined, `${x},${y},${z} lies outside and must be air`);
        else partial++;
        if (state) assert.ok(middle - inside <= radius, `${x},${y},${z} stands outside the ball`);
      }
    }
  }
  // More than a quarter of the shell is stairs and slabs rather than whole blocks.
  const shapes = [...placed.values()].filter(state => state.properties);
  assert.ok(shapes.length > placed.size * 0.25, `${shapes.length} shaped blocks over ${placed.size} placed`);
  assert.ok(shapes.some(state => state.name === 'minecraft:quartz_slab'));
  assert.ok(shapes.some(state => state.name === 'minecraft:quartz_stairs'));

  // The mean gap between each half-size cube of the build and of the ball, against the same for whole blocks picked by cell centres.
  const gap = maskAt => {
    let total = 0;
    let count = 0;
    for (let x = -5; x <= 5; x++) for (let y = -5; y <= 5; y++) for (let z = -5; z <= 5; z++) {
      const mask = maskAt(x, y, z);
      for (let sub = 0; sub < 8; sub++) {
        let hits = 0;
        for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) for (let c = 0; c < 4; c++) {
          if (distance(x + (sub & 1) * 0.5 + (a + 0.5) / 8, y + (sub >> 2) * 0.5 + (b + 0.5) / 8, z + ((sub >> 1) & 1) * 0.5 + (c + 0.5) / 8) <= radius) hits++;
        }
        total += Math.abs(hits / 64 - ((mask >> sub) & 1));
        count++;
      }
    }
    return total / count;
  };
  const maskOf = state => {
    if (!state) return 0;
    const { half, facing, shape, type } = state.properties ?? {};
    if (state.name.endsWith('_slab')) return type === 'bottom' ? 0x0f : type === 'top' ? 0xf0 : 0xff;
    if (state.name.endsWith('_stairs')) return SHAPES[SHAPES.findIndex(entry => entry.kind === 'stairs' && entry.half === half && entry.facing === facing && entry.shape === shape)].mask;
    return 0xff;
  };
  const compiled = gap((x, y, z) => maskOf(placed.get(`${x},${y},${z}`)));
  const sampled = gap((x, y, z) => (distance(x + 0.5, y + 0.5, z + 0.5) <= radius ? 0xff : 0));
  assert.ok(compiled < sampled * 0.85, `compiled ${compiled.toFixed(4)} against ${sampled.toFixed(4)}`);
});

test('a dome shell closes all round, stands only around its curve and leaves the inside hollow', async () => {
  const scene = sceneOf();
  await build(scene, { steps: [{ op: 'dome', at: [0, 0], y: 10, radius: 6, material: 'quartz_block' }] });
  const centre = [0.5, 10.5, 0.5];
  const radius = 6;
  const corners = (x, y, z) => [0, 1].flatMap(a => [0, 1].flatMap(b => [0, 1].map(c => Math.hypot(x + a - centre[0], y + b - centre[1], z + c - centre[2]))));
  for (const [key] of scene.blocks) {
    const [x, y, z] = key.split(',').map(Number);
    const reach = corners(x, y, z);
    assert.ok(Math.min(...reach) <= radius + 0.5 + 1e-3, `${key} stands outside the shell`);
    assert.ok(Math.max(...reach) >= radius - 0.5 - 1e-3, `${key} stands inside the hollow`);
  }
  assert.equal(blockAt(scene, 0, 10, 0), 'air');
  // The ring at the springing has no gap in it, and the cap closes over the top.
  for (let step = 0; step < 720; step++) {
    const angle = (step / 720) * Math.PI * 2;
    const [x, z] = [Math.floor(centre[0] + radius * Math.cos(angle)), Math.floor(centre[2] + radius * Math.sin(angle))];
    assert.ok(scene.blocks.has(`${x},10,${z}`) || scene.blocks.has(`${x},11,${z}`), `the ring is open toward ${angle.toFixed(2)} at ${x},${z}`);
  }
  assert.equal(blockAt(scene, 0, 16, 0), 'quartz_slab');
  assert.ok([...scene.blocks.keys()].every(key => Number(key.split(',')[1]) <= 16));
});

test('a curve takes fractional control points and rounds every sample to the nearest cell', async () => {
  // A whole coordinate names a cell; half a cell over sits between two of them, as the middle of an
  // even-width run does, and each sample settles into the nearer cell.
  const scene = sceneOf();
  await build(scene, { steps: [{ op: 'curve', points: [[1.5, 66, 0], [4.5, 66, 0]], material: 'stone' }] });
  const blocks = [...scene.blocks.keys()].map(key => key.split(',').map(Number));
  assert.deepEqual(blocks.map(([x]) => x).sort((a, b) => a - b), [2, 3, 4, 5]);
  assert.ok(blocks.every(([, y, z]) => y === 66 && z === 0));
  // Whole points still name the very cells they did before.
  const whole = sceneOf();
  await build(whole, { steps: [{ op: 'curve', points: [[1, 66, 0], [4, 66, 0]], material: 'stone' }] });
  assert.deepEqual([...whole.blocks.keys()].map(key => Number(key.split(',')[0])).sort((a, b) => a - b), [1, 2, 3, 4]);
  // A bezier over fractional control points keeps its shape, rounding as it lays the blocks.
  const smooth = sceneOf();
  await build(smooth, { steps: [{ op: 'curve', kind: 'bezier', points: [[1.5, 66, 0], [2.5, 72, 0], [3.5, 78, 0]], material: 'stone' }] });
  const curved = [...smooth.blocks.keys()].map(key => key.split(',').map(Number));
  const ys = curved.map(([, y]) => y);
  assert.equal(Math.min(...ys), 66);
  assert.equal(Math.max(...ys), 78);
  assert.ok(curved.every(([x]) => x >= 2 && x <= 4), 'the curve stays between its ends');
  await assert.rejects(() => build(sceneOf(), { steps: [{ op: 'curve', points: [[1, 66, 0], ['half', 66, 0]], material: 'stone' }] }), /three numbers/);
});

test('relations follow the vanilla rules for stair corners, walls, fences and panes', () => {
  const stair = (facing, half = 'bottom') => ({ name: 'minecraft:oak_stairs', properties: { facing, half, shape: 'straight' } });
  const scene = new Map();
  const put = (x, y, z, state) => scene.set(`${x},${y},${z}`, state);
  const { settle } = createResolver({ get: (x, y, z) => scene.get(`${x},${y},${z}`) ?? null });

  // A stair turning a corner takes a corner shape: in front, the side it turns to says left or right; behind, the other side does.
  // Neighbours go east of the stair in front and west of it behind.
  const corner = (front, back, half = 'bottom') => {
    scene.clear();
    put(0, 0, 0, stair('east'));
    if (front) put(1, 0, 0, stair(front, half));
    if (back) put(-1, 0, 0, stair(back, half));
    return settle(0, 0, 0).properties.shape;
  };
  assert.equal(corner('north'), 'outer_left');
  assert.equal(corner('south'), 'outer_right');
  assert.equal(corner(null, 'north'), 'inner_left');
  assert.equal(corner(null, 'south'), 'inner_right');
  // A stair in line with ours, or on the other half, makes no corner.
  assert.equal(corner('east'), 'straight');
  assert.equal(corner('west'), 'straight');
  assert.equal(corner('north', null, 'top'), 'straight');
  assert.equal(corner(null, 'north', 'top'), 'straight');
  // A stair of our own kind and facing beside us, toward the side a corner would turn to, has taken that corner: ours stays straight.
  // The other half does not.
  corner('north');
  put(0, 0, 1, stair('east'));
  assert.equal(settle(0, 0, 0).properties.shape, 'straight');
  put(0, 0, 1, stair('east', 'top'));
  assert.equal(settle(0, 0, 0).properties.shape, 'outer_left');
  corner(null, 'north');
  put(0, 0, -1, stair('east'));
  assert.equal(settle(0, 0, 0).properties.shape, 'straight');

  // Walls join to walls and to sturdy blocks, stand as posts on their own, and rise under a wall above.
  scene.clear();
  const wall = { name: 'minecraft:cobblestone_wall', properties: { up: 'true', north: 'none', east: 'none', south: 'none', west: 'none', waterlogged: 'false' } };
  const sides = state => Object.entries(state.properties).filter(([key]) => ['up', 'north', 'east', 'south', 'west'].includes(key)).map(pair => pair.join('=')).join(' ');
  put(0, 0, 0, wall);
  assert.equal(sides(settle(0, 0, 0)), 'up=true north=none east=none south=none west=none');
  put(1, 0, 0, wall);
  put(2, 0, 0, wall);
  assert.equal(sides(settle(0, 0, 0)), 'up=true north=none east=low south=none west=none');
  // A straight run between low connections carries no post.
  assert.equal(sides(settle(1, 0, 0)), 'up=false north=none east=low south=none west=low');
  put(3, 0, 0, { name: 'minecraft:stone' });
  assert.equal(sides(settle(2, 0, 0)), 'up=false north=none east=low south=none west=low');
  // A slab above the post braces it: the run between two braced ends drops its posts.
  for (const x of [0, 1, 2]) put(x, 1, 0, { name: 'minecraft:oak_slab', properties: { type: 'bottom' } });
  assert.equal(sides(settle(1, 0, 0)), 'up=false north=none east=tall south=none west=tall');
  for (const x of [0, 1, 2]) scene.delete(`${x},1,0`);
  // A top slab and a bottom stair cover the wall as a bottom slab does. A top stair rests on its high half only, so it covers nothing.
  put(1, 1, 0, { name: 'minecraft:oak_slab', properties: { type: 'top' } });
  assert.equal(sides(settle(1, 0, 0)), 'up=false north=none east=tall south=none west=tall');
  put(1, 1, 0, { name: 'minecraft:oak_stairs', properties: { facing: 'north', half: 'bottom', shape: 'straight' } });
  assert.equal(sides(settle(1, 0, 0)), 'up=false north=none east=tall south=none west=tall');
  put(1, 1, 0, { name: 'minecraft:oak_stairs', properties: { facing: 'north', half: 'top', shape: 'straight' } });
  assert.equal(sides(settle(1, 0, 0)), 'up=false north=none east=low south=none west=low');
  // A pane across the run covers the post and no side, so the post rises under it.
  put(1, 1, 0, { name: 'minecraft:glass_pane', properties: { north: 'true', east: 'false', south: 'true', west: 'false' } });
  assert.equal(sides(settle(1, 0, 0)), 'up=true north=none east=low south=none west=low');
  // A wall above with a post of its own raises the post under it.
  put(1, 1, 0, wall);
  assert.equal(sides(settle(1, 0, 0)), 'up=true north=none east=low south=none west=low');
  assert.equal(settle(3, 0, 0), undefined);

  // A fence joins fences of its own stock, wooden with any wood, and sturdy blocks.
  scene.clear();
  const fence = { name: 'minecraft:oak_fence', properties: { north: 'false', east: 'false', south: 'false', west: 'false', waterlogged: 'false' } };
  const brick = { name: 'minecraft:nether_brick_fence', properties: fence.properties };
  put(0, 0, 0, fence);
  put(1, 0, 0, fence);
  put(0, 0, 1, { name: 'minecraft:spruce_fence', properties: fence.properties });
  put(0, 0, -1, { name: 'minecraft:stone' });
  put(-1, 0, 0, brick);
  put(-2, 0, 0, { name: 'minecraft:nether_brick_fence', properties: fence.properties });
  assert.deepEqual(['north', 'east', 'south', 'west'].map(side => settle(0, 0, 0).properties[side]), ['true', 'true', 'true', 'false']);
  assert.equal(settle(0, 0, 1).properties.north, 'true');
  assert.deepEqual(['east', 'west'].map(side => settle(-1, 0, 0).properties[side]), ['false', 'true']);

  // Panes join panes of any kind, walls and sturdy blocks, never fences or gates; walls join panes and gates in line with a run.
  scene.clear();
  const pane = { name: 'minecraft:glass_pane', properties: fence.properties };
  const gate = facing => ({ name: 'minecraft:oak_fence_gate', properties: { facing, open: 'false' } });
  put(0, 0, 0, pane);
  put(1, 0, 0, { name: 'minecraft:iron_bars', properties: fence.properties });
  put(0, 0, 1, wall);
  put(-1, 0, 0, fence);
  put(0, 0, -1, gate('east'));
  assert.deepEqual(['north', 'east', 'south', 'west'].map(side => settle(0, 0, 0).properties[side]), ['false', 'true', 'true', 'false']);
  assert.equal(settle(0, 0, 1).properties.north, 'low');
  scene.clear();
  put(1, 0, 0, fence);
  put(1, 0, 2, wall);
  put(1, 0, 1, gate('east'));
  assert.equal(settle(1, 0, 0).properties.south, 'true');
  assert.equal(settle(1, 0, 2).properties.north, 'low');
  put(1, 0, 1, gate('south'));
  assert.equal(settle(1, 0, 0).properties.south, 'false');
  assert.equal(settle(1, 0, 2).properties.north, 'none');
});

test('state keys do not depend on the order properties were written in', () => {
  assert.equal(stateKey({ name: 'minecraft:glass_pane', properties: { north: 'false', east: 'true' } }), stateKey({ name: 'minecraft:glass_pane', properties: { east: 'true', north: 'false' } }));
  assert.equal(stateKey({ name: 'minecraft:stone', properties: {} }), stateKey({ name: 'minecraft:stone' }));
});

test('every published step names its arguments, and each argument says what it takes', () => {
  const steps = catalog();
  assert.equal(steps.length, OPS.size);
  for (const step of steps) {
    assert.ok(step.op && step.summary, step.op);
    for (const [name, spec] of Object.entries(step.args)) {
      assert.ok(spec.type && spec.description, `${step.op}.${name}`);
      assert.ok(!spec.required || spec.default === undefined, `${step.op}.${name} cannot be required and defaulted`);
    }
    if (!step.datum) assert.equal(typeof OPS.get(step.op).plan, 'function', step.op);
  }
  // Unknown steps and arguments are refused by name, with what there is.
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'flor' }] }), /Unknown build step "flor". Available: levels, grid, terrain/);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'fill', from: [0, 0, 0], to: [1, 1, 1], material: 'stone', colour: 'red' }] }), /fill: unknown argument "colour". Accepted: from, to, mode, material/);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'fill', from: [0, 0, 0], to: [1, 1, 1] }] }), /fill: material is required/);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'fill', from: [0, 0], to: [1, 1, 1], material: 'stone' }] }), /fill.from must be \[x, y, z\] with three integers, got \[0,0\]/);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'fill', from: [0, 0, 0], to: [1, 1, 1], material: 'granite_wall' }] }), /Unknown block "minecraft:granite_wall" for fill material/);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'fill', from: [0, 0, 0], to: [1, 1, 1], material: { name: 'oak_stairs', properties: { facing: 'up' } } }] }), /oak_stairs has no state facing=up/);
  // A datum step places nothing itself; the steps after it count from what it named.
  const datum = plan(sceneOf(), { steps: [{ op: 'levels', levels: { ground: 64 } }, { op: 'fill', from: [0, '@level:ground + 1', 0], to: [1, '@level:ground + 1', 0], material: 'stone' }] });
  assert.deepEqual(datum.summary().steps.map(step => (step.datum ? step : step.blocks)), [{ op: 'levels', datum: true }, 2]);
  assert.throws(() => plan(sceneOf(), { steps: [{ op: 'fill', from: [0, '@level:ground', 0], to: [0, '@level:ground', 0], material: 'stone' }] }), /Unknown reference "@level:ground"/);
});

test('a facing names the high side of a wedge and of a shed roof', async () => {
  // For each column along the slope: how many blocks it holds, and the row of its highest.
  const columns = async (step, along) => {
    const scene = sceneOf();
    await build(scene, { steps: [step] });
    const rows = [];
    for (let i = 0; i < 4; i++) {
      const x = along === 'x' ? i : 2;
      const z = along === 'x' ? 2 : i;
      let count = 0;
      let top = -1;
      for (let y = 60; y < 80; y++) if (blockAt(scene, x, y, z) !== 'air') { count++; top = y; }
      rows.push([count, top]);
    }
    return rows;
  };
  // A wedge: `at` is the min corner, so the box runs from it toward +X and +Z. Facing east, the
  // wedge is tallest at the east edge and tapers away to the west, where it comes to nothing.
  const wedge = (facing, along) => columns({ op: 'solid', kind: 'wedge', at: [0, 64, 0], size: [4, 4, 4], facing, material: 'stone' }, along);
  assert.deepEqual((await wedge('east', 'x')).map(([count]) => count), [0, 1, 2, 3]);
  assert.deepEqual((await wedge('west', 'x')).map(([count]) => count), [3, 2, 1, 0]);
  assert.deepEqual((await wedge('north', 'z')).map(([count]) => count), [3, 2, 1, 0]);
  assert.deepEqual((await wedge('south', 'z')).map(([count]) => count), [0, 1, 2, 3]);
  // A shed roof: the same, its high side at the named edge.
  const shed = (facing, along) => columns({ op: 'roof', kind: 'shed', from: [0, 0], to: [3, 3], y: 64, facing, pitch: 1, material: 'stone' }, along);
  assert.deepEqual((await shed('east', 'x')).map(([, top]) => top), [64, 65, 66, 67]);
  assert.deepEqual((await shed('west', 'x')).map(([, top]) => top), [67, 66, 65, 64]);
  assert.deepEqual((await shed('north', 'z')).map(([, top]) => top), [67, 66, 65, 64]);
  assert.deepEqual((await shed('south', 'z')).map(([, top]) => top), [64, 65, 66, 67]);
});
