import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { shapeMeasure } from '../src/bim/site-plan.ts';
import { sitePlanShape } from '../src/rendering/site-plan-shapes.ts';

const min = [0, 64, 0];
const max = [8, 72, 8];
const size = [max[0] - min[0] + 1, max[1] - min[1] + 1, max[2] - min[2] + 1];
const center = min.map((n, axis) => (min[axis] + max[axis] + 1) / 2);
const BAND = 0.02;

/** Volume of a triangle soup, in world units. */
function volumeOf(geometry, scale) {
  const position = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const count = index ? index.count : position.count;
  let total = 0;
  for (let i = 0; i < count; i += 3) {
    const point = j => {
      const k = index ? index.getX(i + j) : i + j;
      return new THREE.Vector3(position.getX(k) * scale[0], position.getY(k) * scale[1], position.getZ(k) * scale[2]);
    };
    const [a, b, c] = [point(0), point(1), point(2)];
    total += a.dot(b.clone().cross(c)) / 6;
  }
  return Math.abs(total);
}

function boundsOf(geometry, scale) {
  const position = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const count = index ? index.count : position.count;
  const box = new THREE.Box3();
  const point = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    const k = index ? index.getX(i) : i;
    box.expandByPoint(point.set(position.getX(k) * scale[0], position.getY(k) * scale[1], position.getZ(k) * scale[2]));
  }
  return box;
}

/** A point is inside a closed convex mesh when the first hit faces along the ray. */
function insideMesh(geometry, scale, world) {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const local = new THREE.Vector3(
    (world[0] - center[0]) / scale[0],
    (world[1] - center[1]) / scale[1],
    (world[2] - center[2]) / scale[2],
  );
  const direction = new THREE.Vector3(0.37, 0.81, 0.45).normalize();
  const raycaster = new THREE.Raycaster(local, direction);
  const hit = raycaster.intersectObject(mesh, false)[0];
  return Boolean(hit && hit.face && hit.face.normal.dot(direction) > 0);
}

test('the site plan overlay matches the checked volume away from its surface', () => {
  for (const shape of ['box', 'cylinder', 'sphere', 'ellipsoid', 'cone', 'pyramid', 'wedge']) {
    const { geometry, scale } = sitePlanShape(shape, size);
    for (let x = min[0]; x <= max[0]; x++) {
      for (let y = min[1]; y <= max[1]; y++) {
        for (let z = min[2]; z <= max[2]; z++) {
          const measure = shapeMeasure(shape, min, max, x, y, z);
          if (Math.abs(measure) <= BAND) continue;
          const drawn = insideMesh(geometry, scale, [x + 0.5, y + 0.5, z + 0.5]);
          assert.equal(drawn, measure <= 0, `${shape} disagrees at [${x}, ${y}, ${z}]`);
        }
      }
    }
  }
});

test('the site plan overlay keeps each shape inside its box', () => {
  const box = [10, 6, 8];
  const expectations = {
    box: [10, 6, 8],
    cylinder: [10, 6, 8],
    sphere: [6, 6, 6],
    ellipsoid: [10, 6, 8],
    cone: [8, 6, 8],
    pyramid: [8, 6, 8],
    wedge: [10, 6, 8],
  };
  for (const [shape, expected] of Object.entries(expectations)) {
    const { geometry, scale } = sitePlanShape(shape, box);
    const bounds = boundsOf(geometry, scale);
    const actual = [bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y, bounds.max.z - bounds.min.z];
    expected.forEach((span, axis) => {
      assert.ok(actual[axis] >= span - 0.01, `${shape} is smaller than ${span} in ${axis}`);
      assert.ok(actual[axis] <= span * 1.006 + 0.01, `${shape} reaches past its box in ${axis}`);
    });
  }
  const volumes = {
    box: 480,
    cylinder: Math.PI * 5 * 4 * 6,
    sphere: (4 / 3) * Math.PI * 27,
    ellipsoid: (4 / 3) * Math.PI * 5 * 3 * 4,
    cone: (1 / 3) * Math.PI * 16 * 6,
    pyramid: (1 / 3) * 64 * 6,
    wedge: 0.5 * 480,
  };
  for (const [shape, expected] of Object.entries(volumes)) {
    const { geometry, scale } = sitePlanShape(shape, box);
    const volume = volumeOf(geometry, scale);
    assert.ok(Math.abs(volume - expected) / expected < 0.02, `${shape} has volume ${volume}, expected about ${expected}`);
  }
});
