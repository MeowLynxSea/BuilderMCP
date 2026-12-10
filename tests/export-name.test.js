import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PROJECT_NAME, exportBaseName } from '../src/core/scene.ts';

test('导出的文件名沿用已保存的 .builder 文件名', () => {
  // 项目没有配置名称时，用已保存的工程文件名作为导出基准。
  assert.equal(exportBaseName(DEFAULT_PROJECT_NAME, '我的城堡'), '我的城堡');
  assert.equal(exportBaseName('', '我的城堡'), '我的城堡');
  assert.equal(exportBaseName('   ', '我的城堡'), '我的城堡');
  // 项目配置了名称时用项目名称。
  assert.equal(exportBaseName('大厅', '我的城堡'), '大厅');
});

test('没有工程文件时回退到项目名称或默认名称', () => {
  assert.equal(exportBaseName(DEFAULT_PROJECT_NAME, null), DEFAULT_PROJECT_NAME);
  assert.equal(exportBaseName(DEFAULT_PROJECT_NAME, '  '), DEFAULT_PROJECT_NAME);
  assert.equal(exportBaseName('', null), DEFAULT_PROJECT_NAME);
  assert.equal(exportBaseName('大厅', null), '大厅');
});
