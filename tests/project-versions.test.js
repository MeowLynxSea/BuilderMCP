import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BimModel } from '../src/bim/model.ts';
import { decodeNativeProject, encodeNativeProject } from '../src/core/native-project.ts';
import { compareWorkspaces, ProjectVersions, sectionDifferences, workingVersion } from '../src/core/project-versions.ts';
import { BuildScene, emptyProject } from '../src/core/scene.ts';

const put = (scene, x, state, blockEntity) => scene.setBlock({ pos: [x, 0, 0], state, blockEntity });
const block = (scene, x) => scene.blocks.at(x, 0, 0)?.state.name;
const save = (scene, message) => ProjectVersions.saveSnapshot(scene, message);
const reopen = scene => decodeNativeProject(encodeNativeProject(scene));

function project() {
  const scene = new BuildScene(emptyProject());
  put(scene, 0, 'stone');
  save(scene, '初始设计');
  scene.versions.createBranch('方案', 1);
  return scene;
}

test('partial review survives file reopen and can finish without repeating finalized decisions', async () => {
  let scene = project();
  let repo = scene.versions;
  repo.checkout(scene, '方案');
  put(scene, 0, 'glass');
  put(scene, 1, 'gold_block');
  put(scene, -1, 'oak_planks');
  scene.setMetadata('方案名称', scene.dataVersion);
  const source = save(scene, '外墙和项目名称');
  repo.checkout(scene, '主分支');
  put(scene, 0, 'bricks');
  put(scene, 2, 'andesite');
  const target = save(scene, '主分支墙体');

  const review = await repo.reviewMerge(scene, '方案');
  assert.equal(review.base.id, 1);
  assert.equal(review.rows.find(row => row.id === 'blocks:0,0,0').conflicts, 1);
  const partial = await repo.merge(scene, review, new Map([['blocks:0,0,0', 'clean'], ['name', 'target']]));
  assert.deepEqual(partial.parents, [target.id]);
  assert.equal(block(scene, 0), 'minecraft:bricks');
  assert.equal(block(scene, 1), 'minecraft:gold_block');
  assert.equal(block(scene, -1), undefined);

  scene = await reopen(scene);
  repo = scene.versions;
  assert.equal(repo.currentBranch, '主分支');
  assert.equal(repo.isClean(scene), true);
  assert.deepEqual(repo.head.merge.decisions, partial.merge.decisions);
  const pending = await repo.reviewMerge(scene, '方案');
  assert.deepEqual(new Set(pending.rows.map(row => row.id)), new Set(['blocks:0,0,0', 'blocks:-1,0,0']));
  const merged = await repo.merge(scene, pending, new Map([['blocks:0,0,0', 'source'], ['blocks:-1,0,0', 'source']]));
  assert.deepEqual(merged.parents, [partial.id, source.id]);
  assert.equal(block(scene, 0), 'minecraft:glass');
  assert.equal(block(scene, 2), 'minecraft:andesite');
  assert.equal(block(scene, -1), 'minecraft:oak_planks');
  assert.equal(scene.name, target.name);
  await assert.rejects(repo.reviewMerge(scene, '方案'), /已包含/);
  assert.equal(block(repo.snapshotAt(1), 0), 'minecraft:stone');
  assert.equal(block(repo.snapshotAt(target.id), 0), 'minecraft:bricks');
});

test('versioned file keeps working edits, design, deletion and undo distinct from snapshots', async () => {
  let scene = project();
  const model = new BimModel();
  model.levels.set('upper', { name: 'upper', y: 12 });
  await scene.setBlocks([{ pos: [17, 0, 0], state: 'chest', blockEntity: { lootTable: 'minecraft:chests/simple_dungeon' } }], undefined,
    { model, procedures: [{ procedure: { steps: [] } }] });
  const design = save(scene, '楼层和宝箱');
  await scene.removeBox([0, 0, 0], [0, 0, 0]);
  const deleted = save(scene, '删除石材');
  put(scene, 18, 'glass');
  scene = await reopen(scene);
  const repo = scene.versions;
  assert.equal(repo.isClean(scene), false);
  assert.throws(() => repo.checkout(scene, '方案'), /建立快照/);
  const comparison = await compareWorkspaces(repo.snapshotAt(1), workingVersion(scene));
  assert.deepEqual(new Set(comparison.rows.map(row => row.id)), new Set(['model', 'procedures', 'blocks:0,0,0', 'blocks:1,0,0']));
  const chest = [...sectionDifferences(comparison, '1,0,0')].find(cell => cell.pos[0] === 17);
  assert.equal(chest.source.blockEntity.lootTable, 'minecraft:chests/simple_dungeon');
  assert.equal(repo.snapshotAt(design.id).design.model.levels.get('upper').y, 12);
  assert.equal(repo.snapshotAt(deleted.id).blocks.has('0,0,0'), false);
  scene.undo();
  assert.equal(repo.isClean(scene), true);
  repo.checkout(scene, '方案');
  assert.equal(block(scene, 0), 'minecraft:stone');
  assert.deepEqual(scene.history, []);
  assert.equal(scene.design.model, undefined);
});

test('stale reviews and merges above the block limit leave history and working tree intact', async () => {
  const scene = project();
  const repo = scene.versions;
  repo.checkout(scene, '方案');
  put(scene, 16, 'glass');
  save(scene, '新增玻璃');
  repo.checkout(scene, '主分支');
  const stale = await repo.reviewMerge(scene, '方案');
  repo.createBranch('备份', 1);
  const approval = new Map([['blocks:1,0,0', 'source']]);
  await assert.rejects(repo.merge(scene, stale, approval), /已过期/);
  const fresh = await repo.reviewMerge(scene, '方案');
  scene.blockLimit = 1;
  await assert.rejects(repo.merge(scene, fresh, approval), /数量上限/);
  assert.equal(repo.head.id, 1);
  assert.equal(scene.blocks.size, 1);
  assert.equal(repo.isClean(scene), true);
});

test('versioned native files reject invalid ancestry and duplicate snapshot sections', async () => {
  const scene = project();
  const raw = Buffer.concat([...encodeNativeProject(scene)]);
  // Parse binary v5 records to mutate snapshot ancestry and duplicate snapshot-section records.
  const records = [];
  for (let off = 8; off < raw.length;) {
    const type = raw[off];
    const len = raw.readUInt32LE(off + 1);
    records.push({ type, payload: raw.subarray(off + 5, off + 5 + len) });
    off += 5 + len;
  }
  const encodeRecords = list => {
    const parts = [raw.subarray(0, 8)];
    for (const { type, payload } of list) {
      const hdr = Buffer.alloc(5);
      hdr[0] = type;
      hdr.writeUInt32LE(payload.length, 1);
      parts.push(hdr, payload);
    }
    return Buffer.concat(parts);
  };
  const badAncestry = records.map(rec => rec.type === 7
    ? { type: rec.type, payload: Buffer.from(rec.payload.toString().replace('"parents":[]', '"parents":[1]')) }
    : rec);
  await assert.rejects(decodeNativeProject([encodeRecords(badAncestry)]), /无效/);
  const secIdx = records.findIndex(rec => rec.type === 8);
  assert.ok(secIdx >= 0);
  const dupSection = [...records.slice(0, secIdx + 1), records[secIdx], ...records.slice(secIdx + 1)];
  await assert.rejects(decodeNativeProject([encodeRecords(dupSection)]), /无效/);
});

test('repeated dense sections share cells after reopen and detach on edit and undo', async () => {
  const scene = new BuildScene(emptyProject());
  await scene.fillBox([0, 0, 0], [31, 15, 15], 'stone');
  await scene.fillBox([0, 7, 0], [31, 7, 15], 'dirt');
  const loaded = await reopen(scene);
  assert.equal(loaded.blocks.section('0,0,0').cells, loaded.blocks.section('1,0,0').cells);
  await loaded.setBlock({ pos: [1, 7, 1], state: null });
  assert.equal(loaded.blocks.stateAt(17, 7, 1).name, 'minecraft:dirt');
  assert.equal(loaded.blocks.stateAt(1, 7, 1), undefined);
  await loaded.undo();
  assert.equal(loaded.blocks.stateAt(1, 7, 1).name, 'minecraft:dirt');
});
