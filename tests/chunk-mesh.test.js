import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { BlockTextureArrays, CHUNK_SIZE, buildChunkMeshData, intersectChunkMeshData, mergeChunkMesh, mergeRegionMesh } from '../src/rendering/chunk-mesh.ts';
import { GreedyMesher } from '../src/rendering/greedy-mesher.ts';
import { BlockCatalog } from '../src/packs/resource-pack.ts';
import { Viewport } from '../src/rendering/viewport.ts';

function quad() {
  const geometry = new THREE.PlaneGeometry(1, 1).translate(0.5, 0.5, 1);
  geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(12).fill(1), 3));
  return geometry;
}

test('mixed sections batch sparse opaque surfaces across regions and detach both batches on edit', () => {
  const view = Object.assign(Object.create(Viewport.prototype), {
    views: new Map(), renderRegions: new Map(), dirtyRenderRegions: new Set(), group: new THREE.Group(),
  });
  const geometry = quad();
  const solid = new THREE.MeshBasicMaterial();
  const glass = new THREE.MeshBasicMaterial({ transparent: true });
  const source = { layer: { index: 0 }, users: 0 };
  function attach(x, includeGlass) {
    const origin = [x, 0, 0];
    const materials = includeGlass ? [solid, glass] : [solid];
    const meshes = materials.map(material => buildChunkMeshData([{ geometry, cells: [origin], source }], material, origin));
    view.attachChunkView(String(x), origin, meshes, null, false);
  }
  function flush() {
    for (const key of view.dirtyRenderRegions) view.updateRenderRegion(key);
    return view.group.children.flatMap(group => group.children);
  }
  attach(-16, true);
  attach(-80, true);
  let draws = flush();
  assert.equal(draws.filter(mesh => mesh.material === solid).length, 1);
  assert.equal(draws.filter(mesh => mesh.material === glass).length, 2);
  assert.equal(source.users, 2);

  view.disposeView(view.views.get('-16'));
  attach(-16, false);
  draws = flush();
  assert.equal(draws.length, 2);
  assert.equal(draws.find(mesh => mesh.material === solid).geometry.index.count, 12);
  assert.equal(draws.find(mesh => mesh.material === glass).geometry.index.count, 6);
  assert.equal(source.users, 2);
  for (const region of view.renderRegions.values()) view.disposeRenderRegionGroup(region.group);
  geometry.dispose();
  solid.dispose();
  glass.dispose();
});

test('distant solid colors are restricted to opaque layers even in a shared texture page', () => {
  const arrays = new BlockTextureArrays({
    getContext: () => ({ getParameter: () => 256 }),
    capabilities: { getMaxAnisotropy: () => 1 },
  });
  const pixels = new Uint8ClampedArray(24 * 8 * 4);
  const image = { width: 24, height: 8, getContext: () => ({ getImageData: () => ({ data: pixels }) }) };
  const { page } = arrays.add(image, true);
  for (let i = 1; i <= 32; i++) {
    const layer = arrays.add(image, true, undefined, false, i === 31 || i === 32);
    assert.equal(layer.page, page);
  }
  assert.deepEqual([...page.opaqueLayers], [0x80000000, 1, 0, 0, 0, 0, 0, 0]);
  assert.equal(page.flatMip, 4);
  assert.equal(arrays.add(image, false, undefined, false, true).page.flatMip, null);
  assert.equal(arrays.add(image, true, pixels, false, true).page.flatMip, null);
  assert.equal(arrays.add(image, true, undefined, true).page.flatMip, null);
  arrays.dispose();
});

test('merged chunk meshes keep texture layers and local cell coordinates for picking', () => {
  const geometry = quad();
  const material = new THREE.MeshBasicMaterial();
  const mesh = mergeChunkMesh([
    { geometry, cells: [[-16, 0, 0]], source: { layer: { index: 3 } } },
    { geometry, cells: [[-10, 1, 2]], source: { layer: { index: 7 } } },
  ], material, [-16, 0, 0]);
  assert.deepEqual([...mesh.geometry.getAttribute('textureLayer').array], [3, 3, 3, 3, 7, 7, 7, 7]);
  assert.deepEqual([...mesh.userData.faceCells], [0, 0, 294, 294]);

  const group = new THREE.Group();
  group.add(mesh);
  group.updateMatrixWorld(true);
  group.userData.bounds = new THREE.Box3().setFromObject(group);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  camera.position.set(-9.5, 1.5, 10);
  const view = {
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }) },
    camera, raycaster: new THREE.Raycaster(), group: { children: [group] }, tileRegions: new Map(),
    updateMarkers() {}, markers: new Set(),
  };
  assert.deepEqual(Viewport.prototype.pick.call(view, 100, 100), { cell: [-10, 1, 2], place: [-10, 1, 3] });
  mesh.geometry.dispose();
  material.dispose();
  geometry.dispose();
});

test('a merged mesh switches to 32-bit indices before the reserved 16-bit index', () => {
  const geometry = quad();
  const cells = Array.from({ length: CHUNK_SIZE ** 3 }, (_, i) => [
    i % CHUNK_SIZE, Math.floor(i / CHUNK_SIZE ** 2), Math.floor(i / CHUNK_SIZE) % CHUNK_SIZE,
  ]);
  const material = new THREE.MeshBasicMaterial();
  const entries = Array.from({ length: 4 }, (_, index) => ({ cells, geometry, source: { layer: { index } } }));
  const mesh = mergeChunkMesh(entries, material, [0, 0, 0]);
  assert.equal(mesh.geometry.getAttribute('position').count, 65_536);
  assert.ok(mesh.geometry.index.array instanceof Uint32Array);
  assert.ok(mesh.geometry.index.array.includes(65_535));
  mesh.geometry.dispose();
  material.dispose();
  geometry.dispose();
});

test('greedy mesher merges coplanar identical faces into minimal tiled quads and keeps distinct specs separate', () => {
  const material = new THREE.MeshBasicMaterial();
  const tiledMaterial = new THREE.MeshBasicMaterial();
  const page = { material, tiledMaterial, capacity: 16, stride: 1024, texture: null, translucent: false, used: 2 };
  const mesher = new GreedyMesher();
  const stoneTop = mesher.getSpec(page, 0, 0.99, 0.99, 0.99, { id: 'stone' });
  const grassTop = mesher.getSpec(page, 1, 0.56, 0.73, 0.34, { id: 'grass' });

  // 4x3 rectangle of stone top faces + 2x3 rectangle of grass top faces at y=0
  for (let z = 0; z < 3; z++) {
    for (let x = 0; x < 4; x++) mesher.addFace(1, x, 0, z, stoneTop.id);
    for (let x = 4; x < 6; x++) mesher.addFace(1, x, 0, z, grassTop.id);
  }
  const chunks = mesher.build([0, 0, 0]);
  assert.equal(chunks.length, 1);
  const [data] = chunks;
  // 18 cells merged into exactly 2 quads (8 vertices, 12 indices)
  assert.equal(data.layers.length, 8);
  assert.equal(data.index.length, 12);
  assert.equal(data.tiled, true);
  assert.equal(data.material, tiledMaterial);
  assert.deepEqual([...data.layers], [0, 0, 0, 0, 1, 1, 1, 1]);

  // Verify picking lands on exact cells inside the merged greedy quad, including negative origins.
  const negMesher = new GreedyMesher();
  const southSpec = negMesher.getSpec(page, 0, 0.73, 0.73, 0.73, { id: 'stone' });
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) negMesher.addFace(3, x, y, 2, southSpec.id);
  }
  const [negData] = negMesher.build([-16, 0, 0]);
  assert.equal(negData.layers.length, 4);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  camera.position.set(-13.5, 2.5, 12);
  camera.lookAt(-13.5, 2.5, 3);
  const chunkView = { meshes: [negData], bounds: negData.bounds.clone(), textureSources: new Set() };
  const region = { origin: [-64, 0, 0], chunks: new Set([chunkView]), group: new THREE.Group(), bounds: negData.bounds.clone() };
  const view = {
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }) },
    camera, raycaster: new THREE.Raycaster(), group: { children: [] }, tileRegions: new Map(),
    renderRegions: new Map([['-1,0,0', region]]),
    updateMarkers() {}, markers: new Set(),
  };
  assert.deepEqual(Viewport.prototype.pick.call(view, 100, 100), { cell: [-14, 2, 2], place: [-14, 2, 3] });

  material.dispose();
  tiledMaterial.dispose();
});

test('region meshing merges multiple chunks into one mesh and supports ray intersection on faceCells', () => {
  const geometry = quad();
  const material = new THREE.MeshBasicMaterial();
  const c1 = buildChunkMeshData([{ geometry, cells: [[0, 0, 0]], source: { layer: { index: 1 } } }], material, [0, 0, 0]);
  const c2 = buildChunkMeshData([{ geometry, cells: [[16, 0, 0]], source: { layer: { index: 2 } } }], material, [16, 0, 0]);
  const single = mergeRegionMesh([c2], material, [0, 0, 0]);
  assert.equal(single.geometry.getAttribute('position').array, c2.position);
  assert.deepEqual(single.position.toArray(), c2.origin);
  assert.deepEqual(single.geometry.boundingBox.clone().translate(single.position), c2.bounds);
  // The bounding box must follow the mesh, including a transformed parent.
  const group = new THREE.Group();
  group.position.x = 100;
  group.add(single);
  group.updateMatrixWorld(true);
  const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4());
  assert.equal(single.intersectsFrustum(frustum), false);
  group.position.x = -16;
  group.updateMatrixWorld(true);
  assert.equal(single.intersectsFrustum(frustum), true);
  single.geometry.dispose();
  const regionMesh = mergeRegionMesh([c1, c2], material, [0, 0, 0]);
  assert.equal(regionMesh.geometry.getAttribute('position').count, 8);
  assert.equal(regionMesh.geometry.index.count, 12);
  assert.deepEqual([...regionMesh.geometry.getAttribute('textureLayer').array], [1, 1, 1, 1, 2, 2, 2, 2]);

  const ray = new THREE.Ray(new THREE.Vector3(16.5, 0.5, 5), new THREE.Vector3(0, 0, -1));
  const hit = intersectChunkMeshData(ray, c2, Infinity);
  assert.ok(hit);
  assert.equal(hit.distance, 4);
  assert.equal(hit.faceCells[hit.faceIndex], 0);

  regionMesh.geometry.dispose();
  material.dispose();
  geometry.dispose();
});

test('BlockCatalog.staticParts caches deterministic blocks and skips weighted multi-variants', () => {
  const catalog = new BlockCatalog();
  const model = { name: 'test:block/a', namespace: 'test', textures: {}, elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: {} }] };
  catalog.models.set('test:block/a', model);
  catalog.states.set('test:static_block', { variants: { '': { model: 'test:block/a' } } });
  catalog.states.set('test:weighted_block', { variants: { '': [{ model: 'test:block/a' }, { model: 'test:block/a', y: 90 }] } });

  const staticState = { name: 'test:static_block' };
  const first = catalog.staticParts(staticState);
  assert.ok(Array.isArray(first) && first.length === 1);
  assert.equal(catalog.staticParts(staticState), first);
  assert.equal(catalog.staticParts({ name: 'test:weighted_block' }), null);
});
