import assert from 'node:assert/strict';
import { test } from 'node:test';

const store = new Map();
globalThis.localStorage = {
  getItem: key => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, value),
};
// 存档要在导入前就位：模块在导入时读一次存储。
store.set('buildermcp.panelWidths', JSON.stringify({ left: 9999, right: 10 }));

const layout = await import('../src/editor/layout.ts');
const { PANEL_MAX, PANEL_MIN, VIEWPORT_MIN, fitPanelWidths, breakpointScale } = layout;

test('saved widths are clamped into the allowed range', () => {
  assert.deepEqual(layout.getPanelWidths(), { left: PANEL_MAX, right: PANEL_MIN });
});

test('a wide window keeps the requested widths untouched', () => {
  const desired = { left: 300, right: 368 };
  const fitted = fitPanelWidths(desired, 1440);
  assert.deepEqual({ left: fitted.left, right: fitted.right }, desired);
  assert.equal(fitted.scale, 1);
});

test('a narrow window shrinks the panels and keeps room for the canvas', () => {
  const desired = { left: 300, right: 368 };
  const fitted = fitPanelWidths(desired, 800);
  assert.ok(fitted.left < desired.left);
  assert.ok(fitted.right < desired.right);
  assert.ok(fitted.left + fitted.right + VIEWPORT_MIN <= 800 + 1, 'the canvas must keep its minimum width');
});

test('the narrow breakpoints shrink the panels proportionally', () => {
  assert.equal(breakpointScale(1440), 1);
  assert.equal(breakpointScale(1000), 0.93);
  assert.equal(breakpointScale(700), 0.7);
});
