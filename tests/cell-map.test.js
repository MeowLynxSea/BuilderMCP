import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CellMap } from '../src/bim/cell-map.ts';
import { PartIndex } from '../src/bim/part-index.ts';

// Exercise dense pages, sparse sections, negative boundaries and a partial
// last page with a value absent from all other pages.
test('voxel maps preserve ordered Map semantics across history branches', () => {
  const cells = new CellMap();
  const reference = new Map();
  for (let n = 0; n < 8337; n++) {
    const key = `${(n & 31) - 23},${(n >> 10) - 2},${(n >> 5) & 31}`;
    const value = n < 4096 ? null : n % 5;
    reference.set(key, value);
    cells.set(key, value);
  }
  const branch = cells.copy();
  const expected = new Map(reference);
  const baseline = branch.withValue(null);
  let index = 0;
  for (const key of reference.keys()) {
    if (index++ % 3) { assert.equal(branch.delete(key), expected.delete(key)); }
    else { branch.set(key, undefined); expected.set(key, undefined); }
  }
  branch.compact();
  for (const key of ['-23,-2,0', '2147483647,0,-2147483648', '-1,0,32']) {
    branch.set(key, 7); expected.set(key, 7);
    baseline.set(key, 42);
  }
  cells.set('0,0,0', 123); reference.set('0,0,0', 123);
  assert.deepEqual([...cells], [...reference]);
  assert.deepEqual([...branch], [...expected]);
  for (const [key, value] of expected) {
    assert.ok(branch.has(key));
    assert.equal(branch.get(key), value);
  }
  assert.equal(baseline.get('-23,-2,0'), 42);
  assert.equal(baseline.get('-22,-2,0'), null);
});

test('a strided section detaches for holes and preserves reinsertion order', () => {
  const cells = new CellMap();
  for (let y = -16; y < 0; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) cells.setAt(x, y, z, 'stone');
  const copy = cells.copy();
  for (const [key] of copy) if (key.endsWith(',2')) copy.delete(key);
  copy.set('0,-16,2', 'brick');
  assert.equal(copy.size, 4096 - 256 + 1);
  assert.deepEqual([...copy].at(-1), ['0,-16,2', 'brick']);
  assert.equal(cells.get('0,-16,2'), 'stone');
  assert.equal([...cells].length, 4096);
});

test('part lookups keep the first position in order and the last duplicate index', () => {
  for (const positions of [
    [[1, 9, 3], [1, 9, 2], [1, 9, 1]],
    [[0, 0, 0], [50, 0, 1], [-1, -16, 4], [50, 0, 1], [2, -5, 1]],
    [[-2147483648, -4, 4], [2147483647, 4, -4]],
  ]) {
    const index = new PartIndex(Int32Array.from(positions.flat()));
    const reference = new Map(positions.map((pos, i) => [pos.join(','), i]));
    assert.deepEqual([...index], [...reference]);
    assert.equal(index.size, reference.size);
    for (const [key, slot] of reference) assert.equal(index.get(key), slot);
    for (const key of ['4294967296,0,0', 'bad', '050,0,1', '-1.4,-16,4']) assert.equal(index.get(key), undefined);
  }
});

test('invalid coordinates cannot wrap onto existing cells', () => {
  const cells = new CellMap();
  cells.setAt(0, 0, 0, 'stone');
  for (const key of ['4294967296,0,0', 'bad,0,0', '0,0', '0.1,0,0', '00,0,0']) {
    assert.equal(cells.has(key), false);
    assert.equal(cells.get(key), undefined);
    assert.equal(cells.delete(key), false);
    assert.throws(() => cells.set(key, 'air'), RangeError);
  }
  assert.equal(cells.getAt(0, 0, 0), 'stone');
});
