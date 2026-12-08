import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fbm2, noise2 } from '../src/bim/math.ts';
import { encodeNativeProject, decodeNativeProject } from '../src/core/native-project.ts';
import { ProjectVersions } from '../src/core/project-versions.ts';
import { BuildScene, emptyProject } from '../src/core/scene.ts';
import {
  DEFAULT_PROJECT_SEED,
  javaStringHash,
  MAX_WORLD_SEED,
  MIN_WORLD_SEED,
  parseWorldSeed,
  randomWorldSeed,
  VANILLA_SEA_LEVEL,
  VANILLA_SURFACE_Y,
} from '../src/core/world-seed.ts';
import { build, sceneOf } from './bim-catalog.mjs';

function blockMap(scene) {
  return new Map([...scene.blocks.values()].map(({ pos, state }) => [pos.join(','), state.name]));
}

test('Perlin noise2 and fbm2 satisfy gradient noise properties, range, continuity and 64-bit seed sensitivity', () => {
  // Exact Perlin property: zero at all integer lattice points.
  for (let x = -8; x <= 8; x += 4) {
    for (let z = -8; z <= 8; z += 4) {
      assert.equal(noise2(x, z, '1234567890123456789'), 0);
    }
  }

  // Range strictly within [-1, 1] and non-trivial variance across positive and negative coordinates.
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < 1000; i++) {
    const x = (i - 500) * 0.37;
    const z = (500 - i) * 0.29;
    const n = noise2(x, z, '-4242424242424242');
    const f = fbm2(x / 16, z / 16, { seed: '-4242424242424242', octaves: 4 });
    assert.ok(n >= -1 && n <= 1, `noise2 out of [-1, 1]: ${n}`);
    assert.ok(f >= -1 && f <= 1, `fbm2 out of [-1, 1]: ${f}`);
    min = Math.min(min, n);
    max = Math.max(max, n);
  }
  assert.ok(min < -0.5 && max > 0.5, `expected broad [-1, 1] spread, got [${min}, ${max}]`);

  // Continuity across chunk/lattice boundaries (e.g. x = 16, z = -16).
  const eps = 1e-4;
  assert.ok(Math.abs(noise2(16 - eps, 5.3, '99') - noise2(16 + eps, 5.3, '99')) < 1e-3);
  assert.ok(Math.abs(fbm2(-16 - eps, 16 + eps, { seed: '99' }) - fbm2(-16 + eps, 16 - eps, { seed: '99' })) < 1e-2);

  // Equivalent seed representations match, and 1-octave fbm2 equals noise2.
  assert.equal(noise2(3.25, -7.75, 42), noise2(3.25, -7.75, '42'));
  assert.equal(noise2(3.25, -7.75, 42), noise2(3.25, -7.75, 42n));
  assert.equal(fbm2(3.25, -7.75, { seed: '42', octaves: 1 }), noise2(3.25, -7.75, '42'));

  // Full 64-bit entropy: two seeds sharing identical low 32 bits must differ.
  const lowOnly = '123456';
  const highBitDiff = String((1n << 40n) + 123456n);
  const samplesA = Array.from({ length: 8 }, (_, i) => noise2(i * 1.3 + 0.5, i * 0.7 - 0.3, lowOnly));
  const samplesB = Array.from({ length: 8 }, (_, i) => noise2(i * 1.3 + 0.5, i * 0.7 - 0.3, highBitDiff));
  assert.notDeepEqual(samplesA, samplesB);
});

test('parseWorldSeed and randomWorldSeed follow vanilla Minecraft 64-bit seed rules', () => {
  assert.equal(parseWorldSeed(0), '0');
  assert.equal(parseWorldSeed(-0), '0');
  assert.equal(parseWorldSeed('  +0042  '), '42');
  assert.equal(parseWorldSeed(MIN_WORLD_SEED), '-9223372036854775808');
  assert.equal(parseWorldSeed(MAX_WORLD_SEED), '9223372036854775807');
  assert.equal(parseWorldSeed('-9223372036854775808'), '-9223372036854775808');
  assert.equal(parseWorldSeed('9223372036854775807'), '9223372036854775807');
  // Java String.hashCode("hello") === 99162322
  assert.equal(javaStringHash('hello'), 99162322);
  assert.equal(parseWorldSeed('hello'), '99162322');
  // Overflowing 64-bit numeric string falls back to Java String.hashCode, matching Minecraft Java Edition.
  assert.equal(parseWorldSeed('99999999999999999999'), String(javaStringHash('99999999999999999999')));

  assert.throws(() => parseWorldSeed('   '), /不能为空/);
  assert.throws(() => parseWorldSeed(1.5), /64 位整数/);
  assert.throws(() => parseWorldSeed(MAX_WORLD_SEED + 1n), /64 位有符号整数范围/);

  const generated = new Set(Array.from({ length: 8 }, () => randomWorldSeed()));
  assert.ok(generated.size >= 6);
  for (const seed of generated) {
    assert.equal(parseWorldSeed(seed), seed);
  }
});

test('project seed persists through metadata edits, undo/redo, native files and version snapshots', async () => {
  const first = emptyProject();
  const second = emptyProject();
  assert.equal(parseWorldSeed(first.seed), first.seed);
  assert.notEqual(first.seed, second.seed);

  const scene = new BuildScene(emptyProject(undefined, '123456789012345'));
  assert.equal(scene.seed, '123456789012345');
  ProjectVersions.saveSnapshot(scene, '初始版本');
  scene.versions.createBranch('新种子', 1);

  scene.setMetadata(scene.name, scene.dataVersion, 'BuilderMCP');
  assert.equal(scene.seed, String(javaStringHash('BuilderMCP')));
  await scene.undo();
  assert.equal(scene.seed, '123456789012345');
  await scene.redo();
  assert.equal(scene.seed, String(javaStringHash('BuilderMCP')));

  ProjectVersions.saveSnapshot(scene, '修改种子');
  const bytes = [...encodeNativeProject(scene)];
  const reopened = await decodeNativeProject(bytes);
  assert.equal(reopened.seed, String(javaStringHash('BuilderMCP')));
  assert.equal(reopened.versions.snapshotAt(1).seed, '123456789012345');
  assert.equal(reopened.versions.snapshotAt(2).seed, String(javaStringHash('BuilderMCP')));

  // Legacy scenes loaded without seed fall back to DEFAULT_PROJECT_SEED.
  const legacy = new BuildScene({ version: 1, name: 'Legacy', dataVersion: scene.dataVersion, blocks: [] });
  assert.equal(legacy.seed, DEFAULT_PROJECT_SEED);
});

test('terrain defaults to vanilla Overworld elevation, inherits project seed, and is repeatable and seamless across chunks', async () => {
  const seed = '-7382910462819374651';

  // 1. Default y aligns with vanilla Overworld surface height (Y = 63, sea level 62).
  const flat = new BuildScene(emptyProject(undefined, seed));
  await build(flat, { steps: [{ op: 'terrain', from: [0, 0], to: [3, 3] }] });
  assert.equal(flat.blocks.stateAt(0, VANILLA_SURFACE_Y, 0)?.name, 'minecraft:grass_block');
  assert.equal(flat.blocks.stateAt(0, VANILLA_SURFACE_Y + 1, 0), undefined);

  // 2. Repeated generation of the same chunk with the same project seed is 100% identical (0 changes on rerun).
  const chunkOnce = new BuildScene(emptyProject(undefined, seed));
  const chunkStep = {
    op: 'terrain',
    from: [0, 0],
    to: [15, 15],
    noise: true,
    water: VANILLA_SEA_LEVEL,
    cliff: 'cobblestone',
    thickness: 8,
  };
  await build(chunkOnce, { steps: [chunkStep] });
  const firstRunBlocks = blockMap(chunkOnce);
  const rerun = await build(chunkOnce, { steps: [chunkStep] });
  assert.equal(rerun.changes, 0);
  assert.deepEqual(blockMap(chunkOnce), firstRunBlocks);

  // Fresh project with the same seed produces the exact same chunk.
  const chunkFresh = new BuildScene(emptyProject(undefined, seed));
  await build(chunkFresh, { steps: [chunkStep] });
  assert.deepEqual(blockMap(chunkFresh), firstRunBlocks);

  // Different project seed produces different terrain.
  const differentSeed = new BuildScene(emptyProject(undefined, '987654321098765432'));
  await build(differentSeed, { steps: [chunkStep] });
  assert.notDeepEqual(blockMap(differentSeed), firstRunBlocks);

  // 3. Seamless chunk boundaries: 2x2 chunks generated individually match one contiguous 32x32 generation bit-for-bit.
  const combined = new BuildScene(emptyProject(undefined, seed));
  await build(combined, {
    steps: [{
      op: 'terrain',
      from: [-16, -16],
      to: [15, 15],
      noise: { amplitude: 8, scale: 20, octaves: 4 },
      water: VANILLA_SEA_LEVEL,
      cliff: 'cobblestone',
      thickness: 8,
    }],
  });

  const chunked = new BuildScene(emptyProject(undefined, seed));
  const chunks = [
    [[-16, -16], [-1, -1]],
    [[0, -16], [15, -1]],
    [[-16, 0], [-1, 15]],
    [[0, 0], [15, 15]],
  ];
  for (const [from, to] of chunks) {
    await build(chunked, {
      steps: [{
        op: 'terrain',
        from,
        to,
        noise: { amplitude: 8, scale: 20, octaves: 4 },
        water: VANILLA_SEA_LEVEL,
        cliff: 'cobblestone',
        thickness: 8,
      }],
    });
  }
  assert.deepEqual(blockMap(chunked), blockMap(combined));
});
