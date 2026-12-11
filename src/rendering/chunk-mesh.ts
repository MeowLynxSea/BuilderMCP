import type { CubePattern } from './weighted-cube.ts';
import * as THREE from 'three';

import { CHUNK_SIZE } from '../core/block-store.ts';
export { CHUNK_SIZE } from '../core/block-store.ts';
const MAX_ARRAY_BYTES = 4 * 1024 * 1024;

/** One page of a texture array: the layers it holds and the materials that draw them. */
export interface TexturePage {
  capacity: number;
  stride: number;
  texture: THREE.DataArrayTexture;
  material: THREE.MeshBasicMaterial;
  tiledMaterial: THREE.MeshBasicMaterial;
  translucent: boolean;
  // One eligibility bit per array layer; cutouts can share draws with opaque cubes.
  opaqueLayers: Uint32Array;
  flatMip: number | null;
  used: number;
}

/** One layer of a texture array: the page it lives in and its index there. */
export interface TextureLayer {
  page: TexturePage;
  index: number;
}

/** One merged chunk entry: the geometry of a batch and the cells it stands in. */
export interface ChunkMergeEntry {
  geometry: THREE.BufferGeometry;
  cells: number[][];
  source: { layer?: { index: number } | null };
  texture?: string | symbol;
  forceTranslucent?: boolean;
  doubleSided?: boolean;
}

/** CPU-side geometry buffer for one chunk's contribution to a render region. */
export interface ChunkMeshData {
  position: Float32Array;
  color: Float32Array;
  uv: Float32Array;
  layers: Uint8Array;
  index: Uint16Array | Uint32Array;
  faceCells?: Uint16Array;
  tiled: boolean;
  material: THREE.Material;
  origin: [number, number, number];
  bounds: THREE.Box3;
  textureSources: Set<unknown>;
}

/** Result of intersecting a ray against a chunk's CPU-side mesh data. */
export interface ChunkRayHit {
  distance: number;
  point: [number, number, number];
  normal: [number, number, number];
  faceIndex: number;
  tiled: boolean;
  faceCells?: Uint16Array;
  origin: [number, number, number];
}

export class BlockTextureArrays {
  layers: number;
  anisotropy: number;
  #pages = new Map<string, TexturePage[]>();
  #weighted = new Map<string, TexturePage>();

  constructor(renderer: THREE.WebGLRenderer) {
    const gl = renderer.getContext();
    this.layers = Math.min(256, gl.getParameter((gl as WebGL2RenderingContext).MAX_ARRAY_TEXTURE_LAYERS));
    this.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 4);
  }

  add(image: HTMLCanvasElement, mipmaps: boolean, animatedPixels?: Uint8ClampedArray, translucent = false, opaque = false): TextureLayer | null {
    const { width, height } = image;
    if (width < 1 || height < 1 || Math.max(width, height) > 128) return null;
    const pixels = animatedPixels ?? image.getContext?.('2d')?.getImageData(0, 0, width, height).data;
    if (!pixels) return null;
    const key = `${width},${height},${mipmaps},${Boolean(animatedPixels)},${translucent}`;
    let pages = this.#pages.get(key);
    if (!pages) this.#pages.set(key, pages = []);
    let page = pages.at(-1);
    if (!page || page.used === page.capacity) {
      const stride = width * height * 4;
      const capacity = Math.min(this.layers, Math.floor(MAX_ARRAY_BYTES / stride));
      const texture = new THREE.DataArrayTexture(new Uint8Array(stride * capacity), width, height, capacity);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.generateMipmaps = mipmaps;
      texture.minFilter = mipmaps ? THREE.NearestMipmapLinearFilter : THREE.NearestFilter;
      texture.anisotropy = this.anisotropy;
      const baseProps = translucent
        ? { map: texture, vertexColors: true, transparent: true, alphaTest: 0.04, depthWrite: false }
        : { map: texture, vertexColors: true, alphaTest: 0.5 };
      const material = new THREE.MeshBasicMaterial(baseProps);
      material.onBeforeCompile = useTextureArray;
      material.customProgramCacheKey = () => 'texture-array';
      const tiledMaterial = new THREE.MeshBasicMaterial(baseProps);
      const opaqueLayers = new Uint32Array(8);
      const flatMip = mipmaps && !translucent && !animatedPixels ? Math.floor(Math.log2(Math.max(width, height))) : null;
      tiledMaterial.onBeforeCompile = shader => useTiledTextureArray(shader, flatMip, opaqueLayers);
      tiledMaterial.customProgramCacheKey = () => `texture-array-tiled:${flatMip}`;
      page = { capacity, stride, texture, material, tiledMaterial, translucent, opaqueLayers, flatMip, used: 0 };
      pages.push(page);
    }
    const layer = { page, index: page.used++ };
    if (opaque) page.opaqueLayers[layer.index >>> 5] |= 1 << (layer.index & 31);
    this.update(layer, pixels);
    return layer;
  }

  // The face attribute holds a direction (0..5), so a merged cube can use
  // different texture layers and coordinate-dependent UV flips in a single draw.
  weightedPage(layer: TextureLayer, pattern: CubePattern, byFace?: number[]): TexturePage {
    const faceLayers = byFace?.some(index => index !== layer.index) ? byFace : undefined;
    const key = `${layer.page.material.id}:${faceLayers?.join(',') ?? layer.index}:${JSON.stringify(pattern.variants)}`;
    let page = this.#weighted.get(key);
    if (page) return page;
    // The source material may already be double-sided for an active section cut.
    const material = new THREE.MeshBasicMaterial({ map: layer.page.texture, vertexColors: true, alphaTest: 0.5 });
    const opaque = (faceLayers ?? [layer.index]).every(index => layer.page.opaqueLayers[index >>> 5] & (1 << (index & 31)));
    material.onBeforeCompile = shader => useWeightedCube(shader, layer.index, pattern, opaque ? layer.page.flatMip : null, faceLayers);
    material.customProgramCacheKey = () => `weighted-cube:${key}`;
    page = { ...layer.page, material, tiledMaterial: material };
    this.#weighted.set(key, page);
    return page;
  }

  update({ page, index }: TextureLayer, pixels: Uint8ClampedArray) {
    const { texture, stride } = page;
    texture.image.data!.set(pixels, index * stride);
    texture.addLayerUpdate(index);
    texture.needsUpdate = true;
  }

  dispose() {
    for (const page of this.#weighted.values()) page.material.dispose();
    this.#weighted.clear();
    for (const pages of this.#pages.values()) {
      for (const page of pages) {
        page.material.dispose();
        page.tiledMaterial.dispose();
        page.texture.dispose();
      }
    }
    this.#pages.clear();
  }

  /** Every material the pages draw with, so the editor can clip them. */
  materials(): THREE.Material[] {
    const list: THREE.Material[] = [];
    for (const pages of this.#pages.values()) {
      for (const page of pages) list.push(page.material, page.tiledMaterial);
    }
    for (const page of this.#weighted.values()) list.push(page.material);
    return list;
  }
}

function arrayMap(shader: THREE.WebGLProgramParametersWithUniforms, sample: string) {
  shader.vertexShader = shader.vertexShader
    .replace('#include <uv_pars_vertex>', '#include <uv_pars_vertex>\nattribute float textureLayer;\nflat varying float vTextureLayer;')
    .replace('#include <uv_vertex>', '#include <uv_vertex>\nvTextureLayer = textureLayer;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <map_pars_fragment>', 'uniform highp sampler2DArray map;\nflat varying float vTextureLayer;')
    .replace('#include <map_fragment>', sample);
}

function useTextureArray(shader: THREE.WebGLProgramParametersWithUniforms) {
  arrayMap(shader, 'diffuseColor *= texture(map, vec3(vMapUv.x, 1.0 - vMapUv.y, vTextureLayer));');
}

// One unwrapped UV unit spans one complete block face. Inverting the local UV
// Jacobian gives its longest projected edge, including at grazing angles.
// Keep normal filtering above 12 framebuffer pixels and use the single-texel
// mip at 4 pixels. At that level rotating or flipping a sprite has no effect.
function sampleBlockFace(flatMip: number | null, layer: string, orientUV = '', checkLayer = false) {
  const sample = `uv = fract(uv);\n${orientUV}\n    diffuseColor *= textureGrad(map, vec3(uv, ${layer}), dx, dy);`;
  const gradients = `vec2 uv = vec2(vMapUv.x, -vMapUv.y);
    vec2 dx = dFdx(uv), dy = dFdy(uv);`;
  if (flatMip === null) return `${gradients}\n${sample}`;
  return `${gradients}
    vec2 axes = dx * dx + dy * dy;
    float det = dx.x * dy.y - dx.y * dy.x;
    float footprint2 = det * det / max(max(axes.x, axes.y), 1e-20);
    ${checkLayer ? 'if (vOpaqueLayer == 0u) footprint2 = 0.0;' : ''}
    if (footprint2 >= 1.0 / 16.0) {
      diffuseColor *= texelFetch(map, ivec3(0, 0, int(${layer})), ${flatMip});
    } else {
      float biasScale = 1.0 + 5.0 * smoothstep(1.0 / 144.0, 1.0 / 16.0, footprint2);
      dx *= biasScale;
      dy *= biasScale;
      ${sample}
    }`;
}

function useTiledTextureArray(shader: THREE.WebGLProgramParametersWithUniforms, flatMip: number | null, opaqueLayers: Uint32Array) {
  arrayMap(shader, sampleBlockFace(flatMip, 'vTextureLayer', '', true));
  if (flatMip === null) return;
  shader.uniforms.opaqueLayers = { value: opaqueLayers };
  shader.vertexShader = `uniform highp uint opaqueLayers[8]; flat varying highp uint vOpaqueLayer;\n` + shader.vertexShader;
  shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
    uint layer = uint(textureLayer);
    vOpaqueLayer = (opaqueLayers[layer >> 5u] >> (layer & 31u)) & 1u;`);
  shader.fragmentShader = `flat varying highp uint vOpaqueLayer;\n` + shader.fragmentShader;
}

// Same unsigned 32-bit coordinate hash and cumulative weights as chooseWeighted
// (single variant selector, salt 0). Interpolate region-local coordinates so
// texture selection stays precise far from the world origin.
function useWeightedCube(shader: THREE.WebGLProgramParametersWithUniforms, layer: number, pattern: CubePattern, flatMip: number | null, faceLayers?: number[]) {
  shader.vertexShader = `varying vec3 cubeLocal; flat varying highp ivec3 cubeOrigin;\n` + shader.vertexShader;
  shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
    cubeLocal = position;
    cubeOrigin = ivec3(modelMatrix[3].xyz);`);
  let total = 0;
  const cases = pattern.variants.map(({ weight, flips }) => {
    total += weight;
    return `if (bucket < ${total}u) return ${flips}u;`;
  });
  shader.fragmentShader = `varying vec3 cubeLocal; flat varying highp ivec3 cubeOrigin;
    highp uint cubeFlips(highp ivec3 pos) {
      highp uvec3 p = uvec3(pos);
      highp uint seed = (p.x * 73428767u) ^ (p.y * 912931u) ^ (p.z * 438289u);
      seed = (seed ^ (seed >> 16u)) * 0x45d9f3bu;
      highp uint bucket = (seed ^ (seed >> 16u)) % ${total}u;
      ${cases.join('\n')}
      return 0u;
    }\n` + shader.fragmentShader;
  if (faceLayers) {
    shader.fragmentShader = `const int faceLayers[6] = int[6](${faceLayers.join(', ')});\n` + shader.fragmentShader;
  }
  const textureLayer = faceLayers ? 'float(faceLayers[int(vTextureLayer)])' : `${layer}.0`;
  arrayMap(shader, sampleBlockFace(flatMip, textureLayer, `
    int dir = int(vTextureLayer);
    vec3 pos = cubeLocal;
    int axis = dir < 2 ? 1 : dir < 4 ? 2 : 0;
    pos[axis] += (dir % 2 == 0) ? 0.5 : -0.5;
    uint flags = cubeFlips(cubeOrigin + ivec3(floor(pos))) >> uint(dir * 3);
    if ((flags & 4u) != 0u) { uv = uv.yx; dx = dx.yx; dy = dy.yx; }
    vec2 flip = vec2(float(flags & 1u), float((flags >> 1u) & 1u));
    vec2 signUV = 1.0 - 2.0 * flip;
    uv = flip + signUV * uv;
    dx *= signUV;
    dy *= signUV;`));
}

export function buildChunkMeshData(entries: ChunkMergeEntry[], material: THREE.Material, origin: [number, number, number]): ChunkMeshData {
  let vertices = 0;
  let indices = 0;
  for (const { geometry, cells } of entries) {
    vertices += geometry.attributes.position.count * cells.length;
    indices += geometry.index!.count * cells.length;
  }
  const position = new Float32Array(vertices * 3);
  const color = new Float32Array(vertices * 3);
  const uv = new Float32Array(vertices * 2);
  const layers = new Uint8Array(vertices);
  const index = vertices > 65_535 ? new Uint32Array(indices) : new Uint16Array(indices);
  const faceCells = new Uint16Array(indices / 3);
  let vertexOffset = 0;
  let indexOffset = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const textureSources = new Set<unknown>();
  const ox = origin[0], oy = origin[1], oz = origin[2];
  for (const { geometry, cells, source } of entries) {
    const { position: template, uv: templateUv, color: templateColor } = geometry.attributes;
    const tPos = template.array;
    const tCol = templateColor.array;
    const tUv = templateUv.array;
    const tCount = template.count;
    const templateIndex = geometry.index!.array;
    const tIdxLen = templateIndex.length;
    const layerIdx = source.layer!.index;
    textureSources.add(source);
    for (let c = 0; c < cells.length; c++) {
      const cell = cells[c];
      const x = cell[0] - ox;
      const y = cell[1] - oy;
      const z = cell[2] - oz;
      let offset = vertexOffset * 3;
      for (let i = 0; i < tPos.length; i += 3) {
        const px = x + tPos[i];
        const py = y + tPos[i + 1];
        const pz = z + tPos[i + 2];
        position[offset++] = px;
        position[offset++] = py;
        position[offset++] = pz;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        if (pz < minZ) minZ = pz;
        if (pz > maxZ) maxZ = pz;
      }
      color.set(tCol, vertexOffset * 3);
      uv.set(tUv, vertexOffset * 2);
      layers.fill(layerIdx, vertexOffset, vertexOffset + tCount);
      for (let i = 0; i < tIdxLen; i++) index[indexOffset + i] = vertexOffset + templateIndex[i];
      const localCell = x + CHUNK_SIZE * (z + CHUNK_SIZE * y);
      faceCells.fill(localCell, indexOffset / 3, (indexOffset + tIdxLen) / 3);
      indexOffset += tIdxLen;
      vertexOffset += tCount;
    }
  }
  const bounds = new THREE.Box3(
    new THREE.Vector3(ox + minX, oy + minY, oz + minZ),
    new THREE.Vector3(ox + maxX, oy + maxY, oz + maxZ),
  );
  return { position, color, uv, layers, index, faceCells, tiled: false, material, origin, bounds, textureSources };
}

export function mergeChunkMesh(entries: ChunkMergeEntry[], material: THREE.Material, origin: number[]): THREE.Mesh {
  const data = buildChunkMeshData(entries, material, origin as [number, number, number]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(data.position, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(data.color, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(data.uv, 2));
  geometry.setAttribute('textureLayer', new THREE.BufferAttribute(data.layers, 1));
  geometry.setIndex(new THREE.BufferAttribute(data.index, 1));
  geometry.computeBoundingBox();
  geometry.boundingSphere = geometry.boundingBox!.getBoundingSphere(new THREE.Sphere());
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.fromArray(origin);
  mesh.userData.faceCells = data.faceCells;
  mesh.userData.cellOrigin = origin;
  mesh.userData.textureSources = data.textureSources;
  mesh.userData.ownsGeometry = true;
  return mesh;
}

function regionBuffers(chunks: ChunkMeshData[], regionOrigin: [number, number, number]) {
  let vertices = 0;
  let indices = 0;
  for (let i = 0; i < chunks.length; i++) {
    vertices += chunks[i].layers.length;
    indices += chunks[i].index.length;
  }
  const position = new Float32Array(vertices * 3);
  const color = new Float32Array(vertices * 3);
  const uv = new Float32Array(vertices * 2);
  const layers = new Uint8Array(vertices);
  const index = vertices > 65_535 ? new Uint32Array(indices) : new Uint16Array(indices);
  const rx = regionOrigin[0], ry = regionOrigin[1], rz = regionOrigin[2];
  let vertexOffset = 0;
  let indexOffset = 0;
  for (let c = 0; c < chunks.length; c++) {
    const chunk = chunks[c];
    const cPos = chunk.position;
    const cIdx = chunk.index;
    const vCount = chunk.layers.length;
    const dx = chunk.origin[0] - rx;
    const dy = chunk.origin[1] - ry;
    const dz = chunk.origin[2] - rz;
    if (dx === 0 && dy === 0 && dz === 0) {
      position.set(cPos, vertexOffset * 3);
    } else {
      let dst = vertexOffset * 3;
      for (let i = 0; i < cPos.length; i += 3) {
        position[dst++] = cPos[i] + dx;
        position[dst++] = cPos[i + 1] + dy;
        position[dst++] = cPos[i + 2] + dz;
      }
    }
    color.set(chunk.color, vertexOffset * 3);
    uv.set(chunk.uv, vertexOffset * 2);
    layers.set(chunk.layers, vertexOffset);
    if (vertexOffset === 0) {
      index.set(cIdx, indexOffset);
    } else {
      for (let i = 0; i < cIdx.length; i++) index[indexOffset + i] = cIdx[i] + vertexOffset;
    }
    vertexOffset += vCount;
    indexOffset += cIdx.length;
  }
  return { position, color, uv, layers, index, origin: regionOrigin };
}

const worldBox = new THREE.Box3();

class RegionMesh extends THREE.Mesh {
  override intersectsFrustum(frustum: THREE.Frustum | THREE.FrustumArray): boolean {
    // A sphere around a flat region extends far above and below the surface.
    return frustum.intersectsBox(worldBox.copy(this.geometry.boundingBox!).applyMatrix4(this.matrixWorld));
  }
}

export function mergeRegionMesh(chunks: ChunkMeshData[], material: THREE.Material, regionOrigin: [number, number, number]): THREE.Mesh {
  const { position, color, uv, layers, index, origin } = chunks.length === 1 ? chunks[0] : regionBuffers(chunks, regionOrigin);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geometry.setAttribute('textureLayer', new THREE.BufferAttribute(layers, 1));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  const bounds = new THREE.Box3();
  for (const chunk of chunks) bounds.union(chunk.bounds);
  geometry.boundingBox = bounds.translate(new THREE.Vector3(...origin).negate());
  geometry.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());
  const mesh = new RegionMesh(geometry, material);
  mesh.position.fromArray(origin);
  mesh.userData.ownsGeometry = true;
  return mesh;
}

export function intersectChunkMeshData(ray: THREE.Ray, data: ChunkMeshData, maxDistance: number): ChunkRayHit | null {
  const { position, index, origin } = data;
  const ox = ray.origin.x - origin[0];
  const oy = ray.origin.y - origin[1];
  const oz = ray.origin.z - origin[2];
  const dx = ray.direction.x;
  const dy = ray.direction.y;
  const dz = ray.direction.z;
  let bestT = maxDistance;
  let bestFace = -1;
  let bestNx = 0, bestNy = 0, bestNz = 0;
  const len = index.length;
  for (let i = 0; i < len; i += 3) {
    const i0 = index[i] * 3;
    const i1 = index[i + 1] * 3;
    const i2 = index[i + 2] * 3;
    const ax = position[i0], ay = position[i0 + 1], az = position[i0 + 2];
    const e1x = position[i1] - ax, e1y = position[i1 + 1] - ay, e1z = position[i1 + 2] - az;
    const e2x = position[i2] - ax, e2y = position[i2 + 1] - ay, e2z = position[i2 + 2] - az;
    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det <= 1e-8) continue;
    const invDet = 1 / det;
    const tx = ox - ax, ty = oy - ay, tz = oz - az;
    const u = (tx * px + ty * py + tz * pz) * invDet;
    if (u < 0 || u > 1) continue;
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * invDet;
    if (v < 0 || u + v > 1) continue;
    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (t < 0 || t >= bestT) continue;
    bestT = t;
    bestFace = i / 3;
    bestNx = e1y * e2z - e1z * e2y;
    bestNy = e1z * e2x - e1x * e2z;
    bestNz = e1x * e2y - e1y * e2x;
  }
  if (bestFace < 0) return null;
  const nLen = Math.hypot(bestNx, bestNy, bestNz) || 1;
  return {
    distance: bestT,
    point: [ray.origin.x + dx * bestT, ray.origin.y + dy * bestT, ray.origin.z + dz * bestT],
    normal: [bestNx / nLen, bestNy / nLen, bestNz / nLen],
    faceIndex: bestFace,
    tiled: data.tiled,
    faceCells: data.faceCells,
    origin,
  };
}
