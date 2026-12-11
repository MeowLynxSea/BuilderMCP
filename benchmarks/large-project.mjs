// Run each measurement in a fresh process on the same machine and runtime:
// node --expose-gc benchmarks/large-project.mjs build
// node --expose-gc benchmarks/large-project.mjs open path/to/project.builder
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { performance } from 'node:perf_hooks';

const [mode, file] = process.argv.slice(2);
const start = performance.now();
let scene;
if (mode === 'open' && file) {
  const { decodeNativeProject } = await import('../src/core/native-project.ts');
  scene = await decodeNativeProject(createReadStream(file, { highWaterMark: 1024 * 1024 }));
} else if (mode === 'build') {
  const { catalog, sceneOf } = await import('../tests/bim-catalog.mjs');
  const { editorMcp } = await import('../src/editor/editor-mcp.ts');
  scene = sceneOf();
  const call = editorMcp(() => scene, { access: () => 'read_write', catalog: () => catalog, status() {} });
  for (let i = 0; i < 10; i++) {
    await call('build', { procedure: { steps: [{
      op: 'fill', id: `solid${i}`, material: i % 2 ? 'stone' : 'granite',
      from: [100 * i, 0, 0], to: [100 * i + 99, 99, 99],
    }] } });
    assert.equal(scene.blocks.size, (i + 1) * 1_000_000);
  }
} else {
  throw new Error('Use build or open <project.builder>');
}
const elapsedMs = Math.round(performance.now() - start);
global.gc?.();
console.log({ blocks: scene.blocks.size, parts: scene.design.model?.parts.size, history: scene.history.length,
  elapsedMs, peakRssMiB: process.resourceUsage().maxRSS / 1024 });
