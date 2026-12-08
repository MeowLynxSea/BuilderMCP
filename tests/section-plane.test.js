import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { SectionPlane, sectionDirection, sectionNormalComponents } from '../src/rendering/section-plane.ts';

test('the section normal follows the azimuth and elevation', () => {
  const up = sectionNormalComponents(0, 90);
  assert.ok(Math.abs(up[0]) < 1e-9 && Math.abs(up[1] - 1) < 1e-9 && Math.abs(up[2]) < 1e-9);
  const east = sectionNormalComponents(90, 0);
  assert.ok(Math.abs(east[0] - 1) < 1e-9 && Math.abs(east[1]) < 1e-9 && Math.abs(east[2]) < 1e-9);
  const south = sectionNormalComponents(0, 0);
  assert.ok(Math.abs(south[0]) < 1e-9 && Math.abs(south[1]) < 1e-9 && Math.abs(south[2] - 1) < 1e-9);
  const tilted = sectionNormalComponents(45, 30);
  assert.ok(Math.abs(Math.hypot(...tilted) - 1) < 1e-9);
});

test('the clipping plane keeps the half it points at', () => {
  const section = new SectionPlane();
  section.set({ enabled: true, azimuth: 0, elevation: 90, offset: 10, hidePositive: true });
  // 法线朝上时藏起上半边，保留下半边。
  assert.ok(section.clipPlane.distanceToPoint(new THREE.Vector3(0, 5, 0)) > 0);
  assert.ok(section.clipPlane.distanceToPoint(new THREE.Vector3(0, 15, 0)) < 0);
  section.set({ hidePositive: false });
  assert.ok(section.clipPlane.distanceToPoint(new THREE.Vector3(0, 15, 0)) > 0);
  assert.ok(section.clipPlane.distanceToPoint(new THREE.Vector3(0, 5, 0)) < 0);
});

test('a tilted plane cuts across the scene along its own normal', () => {
  const section = new SectionPlane();
  section.set({ enabled: true, azimuth: 90, elevation: 0, offset: 4, hidePositive: false });
  assert.ok(Math.abs(section.normal.x - 1) < 1e-9);
  assert.ok(section.clipPlane.distanceToPoint(new THREE.Vector3(8, 0, 0)) > 0);
  assert.ok(section.clipPlane.distanceToPoint(new THREE.Vector3(0, 0, 0)) < 0);
  assert.ok(Math.abs(section.distance(new THREE.Vector3(6, 0, 0)) - 2) < 1e-9);
});

test('the drawn grid sits on the offset along the normal', () => {
  const section = new SectionPlane();
  section.set({ enabled: true, azimuth: 0, elevation: 90, offset: 7 });
  assert.ok(Math.abs(section.mesh.position.y - 7) < 1e-9);
  assert.ok(Math.abs(section.mesh.quaternion.z) < 1e-9);
  section.set({ azimuth: 90, elevation: 0, offset: 3 });
  assert.ok(Math.abs(section.mesh.position.x - 3) < 1e-9);
});

test('the hidden side is named after the direction it points at', () => {
  assert.equal(sectionDirection(0, 90), '上');
  assert.equal(sectionDirection(0, -90), '下');
  assert.equal(sectionDirection(90, 0), '+X');
  assert.equal(sectionDirection(270, 0), '-X');
  assert.equal(sectionDirection(0, 0), '+Z');
  assert.equal(sectionDirection(180, 0), '-Z');
});

test('the anchor always lies on the plane', () => {
  const section = new SectionPlane();
  section.set({ enabled: true, azimuth: 30, elevation: 20, anchor: [2, 5, -1] });
  assert.ok(Math.abs(section.distance(section.anchorPoint)) < 1e-9);
  assert.ok(Math.abs(section.state.offset - section.normal.dot(section.anchorPoint)) < 1e-9);
  // 锚点就在平面上，所以它到平面的距离是零。
  assert.ok(Math.abs(section.clipPlane.distanceToPoint(section.anchorPoint)) < 1e-9);
});

test('setting the offset slides the anchor along the normal', () => {
  const section = new SectionPlane();
  section.set({ enabled: true, azimuth: 0, elevation: 90, anchor: [1, 2, 3], offset: 5 });
  assert.deepEqual(section.state.anchor, [1, 5, 3]);
  // 改朝向时锚点不动，平面绕着它转。
  section.set({ azimuth: 90, elevation: 0 });
  assert.deepEqual(section.state.anchor, [1, 5, 3]);
  assert.ok(Math.abs(section.distance(new THREE.Vector3(1, 5, 3))) < 1e-9);
});

test('the grips sit on the anchor and the arrow points at the half that stays', () => {
  const section = new SectionPlane();
  section.set({ enabled: true, azimuth: 0, elevation: 90, anchor: [4, 3, 2], hidePositive: true });
  assert.deepEqual(section.handles.position.toArray(), [4, 3, 2]);
  // 藏起正半边时，箭头指向留下的一半，也就是法线的反方向。
  const arrow = new THREE.Vector3(0, 0, 1).applyQuaternion(section.moveHandle.quaternion);
  assert.ok(Math.abs(arrow.y + 1) < 1e-9);
  section.set({ hidePositive: false });
  const kept = new THREE.Vector3(0, 0, 1).applyQuaternion(section.moveHandle.quaternion);
  assert.ok(Math.abs(kept.y - 1) < 1e-9);
});
