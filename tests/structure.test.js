import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'fflate';
import { dataVersionFor } from '../src/core/minecraft-versions.ts';
import { defaultJigsaw, writeBlockEntity } from '../src/core/block-entities.ts';
import { readNbt } from '../src/core/nbt.ts';
import { BuildScene } from '../src/core/scene.ts';
import { decodeStructure, encodeLitematic, encodeStructure } from '../src/core/structure.ts';

test('Java structures retain sparse coordinates and state properties through a round trip', async () => {
  const project = {
    version: 1, name: 'Original', dataVersion: 3465, seed: '0',
    blocks: [
      { pos: [-8, 5, 9], state: { name: 'minecraft:oak_stairs', properties: { facing: 'west', half: 'top' } } },
      { pos: [-5, 9, 3], state: { name: 'example:tile' } },
    ],
  };
  const encoded = encodeStructure(project, 'nbt');
  const expected = {
    ...project, name: 'Fixture',
    blocks: project.blocks.map(block => ({ ...block, pos: [block.pos[0] + 8, block.pos[1] - 5, block.pos[2] - 3] })),
  };
  assert.deepEqual(await decodeStructure(encoded, 'nbt', 'Fixture'), expected);
  assert.deepEqual(await decodeStructure(gunzipSync(encoded), 'nbt', 'Fixture'), expected);
});

test('Litematica carries three-bit palette indices across long boundaries', async () => {
  const blocks = [];
  for (let y = 0; y < 2; y++) {
    for (let z = 0; z < 5; z++) {
      for (let x = 0; x < 9; x++) {
        if (x === 2 && z === 2) continue;
        const index = ((y * 5 + z) * 9 + x) % 5;
        blocks.push({ pos: [x, y, z], state: { name: 'example:panel', properties: { level: String(index) } } });
      }
    }
  }
  const project = { version: 1, name: '测试 🧱', dataVersion: 3955, seed: '0', blocks };
  const decoded = await decodeStructure(encodeStructure(project, 'litematic'), 'litematic', 'Fixture');
  assert.deepEqual(new BuildScene(decoded).snapshot(), project);
});

test('section-based Litematica export round-trips bounds above the previous volume limit', async () => {
  const scene = new BuildScene({ version: 1, name: 'Large export', dataVersion: 3955, blocks: [] });
  await scene.fillBox([-17, -2, 3], [15, 15, 35], 'stone');
  await scene.setBlocks([{ pos: [256, 256, 256], state: 'dirt' }]);
  const expected = scene.snapshot();
  assert.ok(scene.bounds.size.reduce((volume, size) => volume * size, 1) > 16_000_000);
  const bytes = encodeLitematic({ ...expected, blocks: scene.blocks }, { preserveOrigin: true });
  const loaded = await decodeStructure(bytes, 'litematic');
  assert.deepEqual(new BuildScene(loaded).snapshot().blocks.sort(byPosition), expected.blocks.sort(byPosition));

  function byPosition({ pos: a }, { pos: b }) {
    return a[1] - b[1] || a[2] - b[2] || a[0] - b[0];
  }
});

test('structure imports reject truncated NBT, damaged gzip and incompatible file types', async () => {
  const project = {
    version: 1, name: 'Fixture', dataVersion: 3955,
    blocks: [{ pos: [0, 0, 0], state: { name: 'example:tile' } }],
  };
  const bytes = encodeStructure(project, 'nbt');
  await assert.rejects(decodeStructure(bytes.subarray(0, -3), 'nbt'), /GZIP/);
  await assert.rejects(decodeStructure(gunzipSync(bytes).subarray(0, -1), 'nbt'), /不完整/);
  await assert.rejects(decodeStructure(bytes, 'litematic'), /Litematica/);
});

test('direct saves retain the Litematica origin and only translate negative axes for Java NBT', async () => {
  const project = {
    version: 1, name: 'Saved building', dataVersion: 3955, seed: '0',
    blocks: [
      { pos: [-5, 4, 3], state: { name: 'example:tile' } },
      { pos: [-2, 5, 8], state: { name: 'example:panel' } },
    ],
  };
  const options = { preserveOrigin: true };
  assert.deepEqual(await decodeStructure(encodeStructure(project, 'litematic', options), 'litematic'), project);
  const savedNbt = await decodeStructure(encodeStructure(project, 'nbt', options), 'nbt', project.name);
  assert.deepEqual(savedNbt.blocks.map(({ pos }) => pos), [[0, 4, 3], [3, 5, 8]]);
  const empty = { ...project, blocks: [] };
  for (const format of ['nbt', 'litematic']) {
    assert.deepEqual(await decodeStructure(encodeStructure(empty, format, options), format, empty.name), empty);
  }
});

test('Sponge v3 exports sparse states and block entities in local YZX order', async () => {
  const scene = new BuildScene({
    version: 1, name: '原理图 🧱', dataVersion: 3955,
    blocks: [
      { pos: [-15, 2, 17], state: { name: 'minecraft:trapped_chest' }, blockEntity: { lootTable: 'example:chests/test', lootTableSeed: '9223372036854775807' } },
      { pos: [-17, 1, 17], state: { name: 'example:stairs', properties: { half: 'top', facing: 'east' } } },
      { pos: [-15, 1, 16], state: { name: 'minecraft:stone' } },
    ],
  });
  const project = { ...scene.snapshot(), blocks: scene.blocks };
  const bytes = encodeStructure(project, 'schem', { preserveOrigin: true, softwareVersion: '1.2.3' });
  assert.deepEqual([...bytes.subarray(0, 2)], [0x1f, 0x8b]);
  const root = await readNbt(bytes);
  const schem = root.Schematic;
  const ints = bytes => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Array.from({ length: bytes.byteLength / 4 }, (_, i) => view.getInt32(i * 4));
  };
  assert.equal(schem.Version, 3);
  assert.equal(schem.DataVersion, 3955);
  assert.equal(schem.Metadata.Name, scene.name);
  assert.deepEqual([schem.Width, schem.Height, schem.Length], [3, 2, 2]);
  assert.deepEqual(ints(schem.Offset), [-17, 1, 16]);
  assert.deepEqual({ ...schem.Blocks.Palette }, {
    'minecraft:air': 0, 'minecraft:stone': 1, 'example:stairs[facing=east,half=top]': 2, 'minecraft:trapped_chest': 3,
  });
  assert.deepEqual([...schem.Blocks.Data], [0, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0, 3]);
  assert.equal(schem.Blocks.BlockEntities.length, 1);
  const [entity] = schem.Blocks.BlockEntities;
  assert.equal(entity.Id, 'minecraft:trapped_chest');
  assert.deepEqual(ints(entity.Pos), [2, 1, 1]);
  assert.deepEqual({ ...entity.Data }, { LootTable: 'example:chests/test', LootTableSeed: 9223372036854775807n });
  assert.equal(root.BuilderMCP.SoftwareVersion, '1.2.3');
  assert.deepEqual(root.BuilderMCP.BlockNamespaces, ['example', 'minecraft']);

  const rebased = (await readNbt(encodeStructure(project, 'schem'))).Schematic;
  assert.deepEqual(ints(rebased.Offset), [0, 0, 0]);
  assert.deepEqual(rebased.Blocks, schem.Blocks);
});

test('Sponge schematics encode multibyte palette IDs and reject oversized regions', async () => {
  const project = {
    version: 1, name: 'Fixture', dataVersion: 3955,
    blocks: Array.from({ length: 128 }, (_, x) => ({ pos: [x, 0, 0], state: { name: `example:block_${x}` } })),
  };
  const { Schematic: { Blocks } } = await readNbt(encodeStructure(project, 'schem'));
  assert.equal(Blocks.Palette['example:block_127'], 128);
  assert.deepEqual([...Blocks.Data], [...Array.from({ length: 128 }, (_, i) => i + 1), 1]);
  const empty = { ...project, blocks: [] };
  const { Schematic: emptySchem } = await readNbt(encodeStructure(empty, 'schem'));
  assert.deepEqual([emptySchem.Width, emptySchem.Height, emptySchem.Length], [1, 1, 1]);
  assert.deepEqual([...emptySchem.Blocks.Data], [0]);
  const distant = pos => ({ ...project, blocks: [project.blocks[0], { ...project.blocks[1], pos }] });
  assert.throws(() => encodeStructure(distant([65535, 0, 0]), 'schem'), /65,535/);
  assert.throws(() => encodeStructure(distant([511, 511, 511]), 'schem'), /大小/);
});

test('browser exports use the selected release for the palette and schematic version', async () => {
  const blocks = [{ pos: [0, 0, 0], state: { name: 'minecraft:furnace', properties: { facing: 'east' } } }];
  const project = { version: 1, name: 'Fixture', dataVersion: dataVersionFor('26.3'), blocks };
  const nbt = await readNbt(encodeStructure(project, 'nbt'));
  assert.equal(nbt.DataVersion, 5023);
  assert.equal(nbt.palette[0].id, 'minecraft:furnace');
  assert.equal(nbt.palette[0].properties.facing, 'east');

  const projection = await readNbt(encodeStructure(project, 'litematic'));
  assert.equal(projection.MinecraftDataVersion, 5023);
  assert.equal(projection.Version, 7);
  assert.equal(projection.Regions.Main.BlockStatePalette[1].id, 'minecraft:furnace');

  const legacy = await readNbt(encodeStructure({ ...project, dataVersion: dataVersionFor('1.12.2') }, 'litematic'));
  assert.equal(legacy.MinecraftDataVersion, 1343);
  assert.equal(legacy.Version, 4);
  assert.equal(legacy.Metadata.TotalBlocks, 1n);
  assert.equal(legacy.Regions.Main.BlockStatePalette[1].Name, 'minecraft:furnace');
});

test('browser exports record the software version and unique placed block namespaces', async () => {
  const project = {
    version: 1, name: 'Fixture', dataVersion: 3955,
    blocks: ['create:casing', 'example:tile', 'create:shaft'].map((name, x) => ({ pos: [x, 0, 0], state: { name } })),
  };
  for (const format of ['nbt', 'litematic']) {
    const root = await readNbt(encodeStructure(project, format, { softwareVersion: '1.2.3' }));
    assert.equal(root.BuilderMCP.SoftwareVersion, '1.2.3');
    assert.deepEqual(root.BuilderMCP.BlockNamespaces, ['create', 'example']);
  }
});
test('Java structure formats retain per-block banner layers and jigsaw settings', async () => {
  const banner = { name: 'minecraft:red_wall_banner', properties: { facing: 'north' } };
  const jigsaw = { name: 'minecraft:jigsaw', properties: { orientation: 'up_north' } };
  const project = {
    version: 1, name: 'Fixture', dataVersion: 3955, seed: '0',
    blocks: [
      { pos: [2, 1, 0], state: banner, blockEntity: { patterns: [{ pattern: 'minecraft:stripe_top', color: 'blue' }] } },
      { pos: [3, 1, 0], state: banner, blockEntity: { patterns: [{ pattern: 'minecraft:rhombus', color: 'yellow' }] } },
      { pos: [4, 2, 0], state: jigsaw, blockEntity: { ...defaultJigsaw(jigsaw), pool: 'fixture:hall', selection_priority: 2 } },
    ],
  };
  for (const dataVersion of [3465, 3955, 5023]) {
    for (const format of ['nbt', 'litematic']) {
      const expected = { ...project, dataVersion };
      const encoded = encodeStructure(expected, format, { preserveOrigin: true });
      assert.deepEqual(await decodeStructure(encoded, format, project.name), expected);
      const tags = await readNbt(encoded);
      const bannerTag = format === 'nbt' ? tags.blocks[0].nbt : tags.Regions.Main.TileEntities[0];
      if (dataVersion < 3837) {
        assert.equal(bannerTag.Patterns[0].Pattern, 'ts');
        assert.equal(bannerTag.Patterns[0].Color, 11);
      } else {
        assert.equal(bannerTag.patterns[0].pattern, 'minecraft:stripe_top');
        assert.equal(bannerTag.patterns[0].color, 'blue');
      }
    }
  }
});

test('chest loot tables round-trip with signed NBT long seeds and the matching entity IDs', async () => {
  const lootTable = 'example:chests/treasure';
  const project = {
    version: 1, name: 'Chests', dataVersion: 5023, seed: '0',
    blocks: [
      { pos: [0, 0, 0], state: { name: 'minecraft:chest' }, blockEntity: { lootTable } },
      { pos: [1, 0, 0], state: { name: 'minecraft:trapped_chest' }, blockEntity: { lootTable, lootTableSeed: '-9223372036854775808' } },
      { pos: [2, 0, 0], state: { name: 'minecraft:waxed_oxidized_copper_chest' }, blockEntity: { lootTable, lootTableSeed: '9223372036854775807' } },
      { pos: [3, 0, 0], state: { name: 'minecraft:chest' } },
    ],
  };
  for (const format of ['nbt', 'litematic']) {
    const bytes = encodeStructure(project, format);
    const root = await readNbt(bytes);
    const tags = format === 'nbt' ? root.blocks.map(block => block.nbt).filter(Boolean) : root.Regions.Main.TileEntities;
    assert.deepEqual(tags.map(({ id, LootTable, LootTableSeed }) => [id, LootTable, LootTableSeed]), [
      ['minecraft:chest', lootTable, undefined],
      ['minecraft:trapped_chest', lootTable, -9223372036854775808n],
      ['minecraft:chest', lootTable, 9223372036854775807n],
    ]);
    const reopened = new BuildScene(await decodeStructure(bytes, format, project.name)).snapshot();
    assert.deepEqual(reopened, project);
  }

  const trapped = project.blocks[1];
  assert.equal(writeBlockEntity(trapped.state, trapped.blockEntity, 1343).id, 'minecraft:chest');
  assert.equal(writeBlockEntity(trapped.state, trapped.blockEntity, 512).id, 'Chest');
  assert.throws(() => writeBlockEntity(trapped.state, { lootTable, lootTableSeed: '9223372036854775808' }, 5023), /64 位/);
});
