import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BlockSection } from '../src/core/block-store.ts';
import { decodeNativeProject, encodeNativeProject } from '../src/core/native-project.ts';
import { BuildScene, cellKey, DEFAULT_BLOCK_LIMIT, emptyProject, MAX_COORDINATE } from '../src/core/scene.ts';

test('a nine-million-block box shares one summary and edits without expanding blocks', async () => {
  const scene = new BuildScene(emptyProject());
  const min = [-150, -32, -150];
  const max = [149, 67, 149];
  await scene.fillBox(min, max, 'oak_log[axis=y]');
  scene.blocks.at = () => assert.fail('expanded a selected block');
  let inspector, outline;
  scene.onChange(() => { inspector = scene.selectionSummary; });
  scene.onChange(() => { outline = scene.selectionSummary; });

  assert.equal(scene.selectBox(max, min), 9_000_000);
  assert.equal(inspector, outline);
  assert.deepEqual(inspector.bounds, { min, max, size: [300, 100, 300] });
  assert.equal(inspector.states.size, 1);
  assert.equal(scene.selectCell(min, true), 8_999_999);
  assert.equal(scene.selection.has(cellKey(min)), false);
  assert.equal(scene.copySelection().count, 8_999_999);
  assert.equal(await scene.updateSelectionStates(state => ({ ...state, properties: { axis: 'x' } })), 8_999_999);
  assert.equal(inspector.states.values().next().value.properties.axis, 'x');

  const reopened = await decodeNativeProject(encodeNativeProject(scene));
  assert.equal(reopened.selectionSummary.count, 8_999_999);
  assert.deepEqual(reopened.blocks.stateAt(...min).properties, { axis: 'y' });
  assert.equal(reopened.selection.has(cellKey(min)), false);
  assert.equal(await reopened.removeSelection(), 8_999_999);
  assert.equal(reopened.blocks.size, 1);
  assert.equal(reopened.selectionSummary.bounds, null);
});

test('a clipped box keeps holes, exact bounds and mixed states through edits and project history', async () => {
  const scene = new BuildScene(emptyProject());
  const first = [-19, 0, 1], second = [-18, 0, 2], outside = [-20, 0, 2];
  await scene.setBlocks([
    { pos: first, state: 'oak_log[axis=x]' },
    { pos: second, state: 'oak_log[axis=z]' },
    { pos: outside, state: 'stone' },
  ]);
  scene.selectBox([-19, -1, 0], [-17, 1, 2]);
  assert.deepEqual(scene.selectionSummary.bounds, { min: first, max: second, size: [2, 1, 2] });
  assert.deepEqual([...scene.selectionSummary.states].map(state => state.properties.axis), ['x', 'z']);
  await scene.setBlocks([{ pos: first, state: null }]);
  await scene.setBlocks([{ pos: first, state: 'dirt' }]);
  assert.equal(scene.selectionSummary.single?.state.properties.axis, 'z');
  const reopened = await decodeNativeProject(encodeNativeProject(scene));
  assert.deepEqual([...reopened.selection], [cellKey(second)]);
  assert.equal(await reopened.undo(), true);
  assert.equal(await reopened.undo(), true);
  assert.deepEqual([...reopened.selection].sort(), [cellKey(first), cellKey(second)].sort());
  assert.equal(await reopened.redo(), true);
  assert.deepEqual(reopened.selectionSummary.single?.pos, second);
});

test('a compact clipboard pastes a snapshot across projects and leaves holes untouched', async () => {
  const clipboard = { selection: null };
  const source = new BuildScene(emptyProject(), clipboard);
  let destination = new BuildScene(emptyProject(), clipboard);
  await source.fillBox([0, 0, 0], [31, 31, 31], 'oak_log[axis=y]');
  source.selectAll();
  source.selectCell([0, 0, 0], true);
  source.copySelection();
  await source.paintSelection('glass');
  await destination.setBlocks([{ pos: [-7, 0, 10], state: 'stone' }]);

  assert.equal(await destination.pasteSelection([-7, 0, 10]), 32_767);
  assert.equal(destination.selectionSummary.count, 32_767);
  assert.equal(destination.blocks.stateAt(-7, 0, 10).name, 'minecraft:stone');
  assert.equal(destination.blocks.stateAt(-6, 0, 10).name, 'minecraft:oak_log');
  assert.equal(await destination.pasteSelection([-7, 0, 10]), 0);
  destination = await decodeNativeProject(encodeNativeProject(destination), clipboard);
  assert.equal(await destination.undo(), true);
  assert.equal(destination.blocks.size, 1);
  assert.equal(destination.selection.size, 0);
  assert.equal(await destination.redo(), true);
  assert.equal(destination.selection.size, 32_767);
  const original = destination.selectionSummary.bounds;
  await assert.rejects(destination.transform({ origin: [-8, 0, 10] }), /与 .*处的方块重叠/);
  assert.deepEqual(destination.selectionSummary.bounds, original);
  assert.equal(await destination.transform({ origin: [40, 0, 10] }), 65_534);
  assert.equal(destination.selectionSummary.count, 32_767);
  assert.equal(destination.blocks.stateAt(40, 0, 10), undefined);
  assert.equal(destination.blocks.stateAt(41, 0, 10).name, 'minecraft:oak_log');
  assert.equal(await destination.undo(), true);
  assert.deepEqual(destination.selectionSummary.bounds, original);
});

test('lowering the scene limit allows edits that do not increase the block count', async () => {
  const scene = new BuildScene(emptyProject());
  assert.equal(scene.blockLimit, 2 ** 31);
  await scene.fillBox([0, 0, 0], [2, 0, 0], 'stone');
  scene.blockLimit = 2;

  const revision = scene.revision;
  scene.select(scene.blocks.keys());
  scene.copySelection();
  await assert.rejects(scene.setBlocks([{ pos: [3, 0, 0], state: 'stone' }]), /场景方块上限/);
  await assert.rejects(scene.pasteSelection([4, 0, 0]), /场景方块上限/);
  await assert.rejects(scene.fillBox([2, 0, 0], [3, 0, 0], 'stone'), /场景方块上限/);
  assert.equal(scene.revision, revision);

  assert.equal(await scene.fillBox([0, 0, 0], [2, 0, 0], 'glass'), 3);
  assert.equal(await scene.transform({ origin: [4, 0, 0] }), 6);
  await assert.rejects(scene.transform({ size: [4, 1, 1] }), /场景方块上限/);
  assert.equal(await scene.setBlocks([{ pos: [4, 0, 0], state: null }]), 1);
  await assert.rejects(scene.setBlocks([{ pos: [4, 0, 0], state: 'stone' }]), /场景方块上限/);
  assert.equal(await scene.removeBox([5, 0, 0], [5, 0, 0]), 1);
  assert.equal(await scene.setBlocks([{ pos: [4, 0, 0], state: 'stone' }]), 1);
  assert.equal(scene.blocks.size, 2);
});

test('an over-limit project can load and rejects history operations that would add too many blocks', async () => {
  const original = new BuildScene(emptyProject());
  await original.fillBox([0, 0, 0], [2, 0, 0], 'stone');
  const scene = new BuildScene(original.snapshot(), undefined, 1);
  assert.equal(scene.blocks.size, 3);

  scene.selectBox([1, 0, 0], [2, 0, 0]);
  assert.equal(await scene.removeSelection(), 2);
  await assert.rejects(scene.undo(), /场景方块上限/);
  assert.equal(scene.blocks.size, 1);
  scene.blockLimit = DEFAULT_BLOCK_LIMIT;
  assert.equal(await scene.undo(), true);

  scene.blockLimit = 0;
  assert.equal(await scene.redo(), true);
  assert.equal(scene.blocks.size, 1);
  assert.equal(await scene.removeBox([0, 0, 0], [0, 0, 0]), 1);
  scene.blockLimit = 1;
  await scene.setBlocks([{ pos: [0, 0, 0], state: 'stone' }]);
  assert.equal(await scene.undo(), true);
  scene.blockLimit = 0;
  await assert.rejects(scene.redo(), /场景方块上限/);
  scene.blockLimit = 1;
  assert.equal(await scene.redo(), true);
});

test('pasting a copied sparse selection preserves its states and undoes all edits together', async () => {
  const first = { pos: [-3, 2, 5], state: { name: 'example:stairs', properties: { facing: 'west', half: 'top' } } };
  const second = { pos: [-1, 3, 6], state: { name: 'example:panel' } };
  const replaced = { pos: [8, 0, -4], state: { name: 'example:wall' } };
  const inGap = { pos: [9, 0, -4], state: { name: 'example:beam' } };
  const scene = new BuildScene({ ...emptyProject(), blocks: [first, second, replaced, inGap] });
  const blockAt = pos => scene.blocks.get(cellKey(pos));

  scene.selectBox(first.pos, second.pos);
  const revision = scene.revision;
  assert.deepEqual(scene.copySelection(), { count: 2, size: [3, 2, 2] });
  assert.equal(scene.revision, revision);
  assert.equal(scene.history.length, 0);
  await scene.setBlocks([{ pos: first.pos, state: 'example:edited' }]);

  const pasted = [{ ...first, pos: replaced.pos }, { ...second, pos: [10, 1, -3] }];
  assert.equal(await scene.pasteSelection(replaced.pos), 2);
  assert.deepEqual(scene.selected, pasted);
  assert.deepEqual(blockAt(inGap.pos), inGap);
  assert.equal(blockAt(first.pos).state.name, 'example:edited');

  assert.equal(await scene.undo(), true);
  assert.deepEqual(blockAt(replaced.pos), replaced);
  assert.equal(blockAt(pasted[1].pos), undefined);
  assert.deepEqual(scene.selected.map(({ pos }) => pos), [first.pos, second.pos]);
  assert.equal(await scene.redo(), true);
  assert.deepEqual(scene.selected, pasted);
});

test('the clipboard is reusable across projects and rejects out-of-bounds pastes atomically', async () => {
  const scene = new BuildScene(emptyProject());
  await assert.rejects(scene.pasteSelection([0, 0, 0]), /请先复制/);
  await scene.setBlocks([{ pos: [0, 0, 0], state: 'example:base' }, { pos: [1, 0, 0], state: 'example:cap' }]);
  scene.select(scene.blocks.keys());
  scene.copySelection();
  scene.load(emptyProject());
  assert.throws(() => scene.copySelection(), /请先选择/);

  const revision = scene.revision;
  await assert.rejects(scene.pasteSelection([MAX_COORDINATE, 0, 0]), /粘贴末端/);
  assert.equal(scene.revision, revision);
  assert.equal(scene.blocks.size, 0);
  assert.equal(scene.history.length, 0);

  assert.equal(await scene.pasteSelection([0, 0, 0]), 2);
  assert.equal(await scene.pasteSelection([4, 0, 0]), 2);
  const pastedRevision = scene.revision;
  assert.equal(await scene.pasteSelection([0, 0, 0]), 0);
  assert.equal(scene.revision, pastedRevision);
  assert.equal(scene.history.length, 2);
  assert.deepEqual(scene.selected.map(({ pos }) => pos), [[0, 0, 0], [1, 0, 0]]);
});

test('mirror, array and surface scatter operate as one undoable selection edit', async () => {
  const scene = new BuildScene({ ...emptyProject(), blocks: [
    { pos: [0, 1, 0], state: { name: 'example:lamp', properties: { facing: 'east' } } },
    { pos: [0, 0, 0], state: 'example:base' },
    { pos: [2, 0, 0], state: 'example:base' },
  ] });
  scene.selectBox([0, 0, 0], [0, 1, 0]);
  assert.equal(await scene.mirrorSelection({ axis: 'x', at: 2, copy: true }, 100), 2);
  assert.deepEqual(scene.selected.map(block => block.pos), [[4, 1, 0], [4, 0, 0]]);
  assert.equal(scene.blocks.get('4,1,0').state.properties.facing, 'west');
  assert.equal(await scene.undo(), true);
  assert.equal(scene.blocks.has('4,1,0'), false);

  scene.selectBox([0, 0, 0], [0, 1, 0]);
  const revision = scene.revision;
  await assert.rejects(scene.arraySelection({ from: [0, 0, 0], to: [4, 0, 0], count: 3 }, 100), /重叠/);
  assert.equal(scene.revision, revision);
  const array = await scene.arraySelection({ from: [0, 0, 0], to: [6, 0, 0], count: 3 }, 100);
  assert.deepEqual(array, { changes: 4, instances: 3 });
  assert.equal(scene.blocks.has('3,1,0'), true);
  assert.equal(scene.blocks.has('6,0,0'), true);
  assert.equal(await scene.undo(), true);
  assert.equal(scene.blocks.has('3,1,0'), false);

  await scene.fillBox([0, 0, 2], [4, 0, 2], 'example:roof');
  scene.selectBox([0, 1, 0], [0, 1, 0]);
  const scattered = await scene.scatterOnSurface({ from: [0, 0, 2], to: [4, 1, 2], density: 1, sample: () => 0 }, 100, 1000);
  assert.equal(scattered.instances, 5);
  assert.equal(scene.blocks.has('2,1,2'), true);
  assert.equal(await scene.undo(), true);
  assert.equal(scene.blocks.has('2,1,2'), false);
});

test('scene changes report the block data applied by edits, undo, and redo', async () => {
  const pos = [0, 0, 0];
  const key = cellKey(pos);
  const initial = { pos, state: { name: 'minecraft:red_banner', properties: { rotation: '0' } } };
  const edited = { pos, state: initial.state, blockEntity: { patterns: [{ pattern: 'minecraft:rhombus', color: 'blue' }] } };
  const scene = new BuildScene({ ...emptyProject(), blocks: [initial] });
  const recordedBlocks = [];
  scene.onChange(({ changes, side }) => {
    if (changes?.size) recordedBlocks.push(changes.get(key)[side]);
  });

  await scene.setBlocks([edited]);
  scene.select([key]);
  await scene.setBlocks([edited]);
  await scene.setBlocks([{ pos, state: null }]);
  await scene.undo();
  await scene.undo();
  await scene.redo();

  assert.deepEqual(recordedBlocks, [edited, null, edited, initial, edited]);
});
test('scenes in separate project tabs share the clipboard and keep independent history', async () => {
  const clipboard = { selection: null };
  const first = new BuildScene(emptyProject(), clipboard);
  const second = new BuildScene(emptyProject(), clipboard);
  await first.setBlocks([{ pos: [0, 0, 0], state: 'stone' }]);
  first.selectBox([0, 0, 0], [0, 0, 0]);
  first.copySelection();
  await second.pasteSelection([4, 0, 0]);
  assert.deepEqual(first.selected.map(block => block.pos), [[0, 0, 0]]);
  assert.deepEqual(second.selected.map(block => block.pos), [[4, 0, 0]]);
  assert.equal(await first.undo(), true);
  assert.equal(first.blocks.size, 0);
  assert.equal(second.blocks.size, 1);
  assert.equal(await second.undo(), true);
  assert.equal(second.blocks.size, 0);
  assert.deepEqual(first.clipboardSize, [1, 1, 1]);
});

test('streamed section edits preserve block entities and roll back invalid batches', async () => {
  const scene = new BuildScene(emptyProject());
  const chest = { name: 'minecraft:chest' };
  const stone = { name: 'minecraft:stone' };
  const entity = { lootTable: 'minecraft:chests/simple_dungeon', lootTableSeed: '-987654321012345678' };
  const entries = { length: 2048, *[Symbol.iterator]() {
    for (let i = 0; i < this.length; i++) yield [i, -1, 0, i === 2047 ? chest : stone];
  } };
  const key = '2047,-1,0';
  const revision = scene.revision;
  await assert.rejects(scene.setBlockTuples(entries, undefined, undefined, new Map([[key, { invalid: true }]])), /未知字段/);
  assert.equal(scene.revision, revision);
  assert.equal(scene.blocks.size, 0);
  await scene.setBlockTuples(entries, undefined, undefined, new Map([[key, entity]]));
  assert.deepEqual(scene.blocks.get(key).blockEntity, entity);
  await scene.setBlockTuples(entries);
  assert.deepEqual(scene.blocks.get(key).blockEntity, entity);
  await scene.undo();
  assert.equal(scene.blocks.size, 0);
  await scene.redo();
  assert.equal(scene.blocks.size, 2048);
  assert.deepEqual(scene.blocks.get(key).blockEntity, entity);
});

test('occupied layers follow insertions, removals and independent section copies', () => {
  const section = new BlockSection();
  for (let i = 0; i < 256; i++) section.set(i, 1);
  section.set(15 << 8, 2);
  assert.equal(section.occupiedLayers, 0x8001);
  const copy = section.clone();
  copy.set(15 << 8, 0);
  copy.set(8 << 8, 257);
  assert.equal(copy.occupiedLayers, 0x0101);
  assert.equal([...copy.indices()].length, 257);
  assert.equal(section.occupiedLayers, 0x8001);
  assert.equal(BlockSection.box(1, [-16, -15, -16], [0, -12, 0]).occupiedLayers, 0b1110);
});
