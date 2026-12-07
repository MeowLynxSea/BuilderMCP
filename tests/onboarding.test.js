import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TOUR_STEPS } from '../src/editor/onboarding.ts';
import { mcpPrompt, DEFAULT_MCP_ADDRESS } from '../src/editor/mcp-prompt.ts';

test('every tour step has a unique id, a title and a body', () => {
  const ids = TOUR_STEPS.map(step => step.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const step of TOUR_STEPS) {
    assert.ok(step.title.length > 0, `${step.id} has no title`);
    assert.ok(step.body.length > 0, `${step.id} has no body`);
    assert.ok(['center', 'right', 'left', 'top', 'bottom'].includes(step.placement), `${step.id} has no placement`);
  }
});

test('the tour covers the editor panels, the jar import and the MCP prompt', () => {
  const targets = TOUR_STEPS.map(step => step.target).filter(Boolean);
  for (const target of ['.library', '.inspector', '.statusbar', '#tools', '#viewport', '#mcp-statusbar', '#pack-manager']) {
    assert.ok(targets.includes(target), `the tour never points at ${target}`);
  }
  const jar = TOUR_STEPS.find(step => step.id === 'jar');
  assert.ok(jar, 'the tour has no jar step');
  assert.match(jar.body + (jar.items ?? []).join(''), /Jar/);
  assert.match((jar.items ?? []).join(''), /PCL|HMCL/);
  assert.match((jar.items ?? []).join(''), /versions/);
  const prompt = TOUR_STEPS.find(step => step.id === 'prompt');
  assert.ok(prompt?.prompt, 'the tour has no prompt step');
});

test('the MCP prompt carries the live address and a JSON configuration', () => {
  const address = 'http://127.0.0.1:41234/mcp';
  const text = mcpPrompt(address);
  assert.match(text, /请接入本机的「方块工坊」MCP/);
  assert.match(text, /Streamable HTTP/);
  assert.match(text, new RegExp(address));
  assert.match(text, /如果使用 JSON 配置/);
  assert.match(text, /"mcpServers"/);
  assert.match(text, /"type": "http"/);
  assert.match(text, /这是面向 Minecraft 的三维建筑编辑器。/);
});

test('the MCP prompt falls back to the default address when the service is not running', () => {
  assert.match(mcpPrompt(''), new RegExp(DEFAULT_MCP_ADDRESS.replace(/[/.]/g, '\\$&')));
});
