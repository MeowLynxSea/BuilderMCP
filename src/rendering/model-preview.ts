import * as THREE from 'three';
import { applyTexture, buildGeometry, materialKey, tintFor } from './model-geometry.ts';
import type { MaterialSpec } from './model-geometry.ts';
import { stateKey } from '../core/scene.ts';
import type { BlockEntity, BlockState } from '../core/scene.ts';
import { createTexturePlayer } from './texture-animation.ts';
import type { DecodedTexture } from './texture-animation.ts';
import type { DisplayTransform, ItemTint, TransformStep } from './connected-textures.ts';
import type { ModelPart, RenderCatalog } from './types.ts';

const thumbnailSize = 64;
const blockImageSize = 256;
const radians = Math.PI / 180;
const defaultGui: DisplayTransform = { rotation: [30, 225, 0], scale: [0.625, 0.625, 0.625] };
const blockCenter = new THREE.Matrix4().makeTranslation(-0.5, -0.5, -0.5);
const identity = new THREE.Matrix4();
const yieldToUi = () => new Promise(resolve => setTimeout(resolve, 0));

/** The camera a preview is rendered with. */
type PreviewCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera;

/** One rotation of a display transform: four numbers, or an axis and an angle. */
type Rotation = number[] | { angle?: number; axis?: number[] };

/** One batch of geometry, with the image it is drawn with. */
type PreviewBatch = MaterialSpec & { geometry: THREE.BufferGeometry; image: DecodedTexture };

/** One layer of a preview: the geometry and the transform it stands in. */
interface PreviewLayer {
  matrix: THREE.Matrix4;
  batches: PreviewBatch[];
}

function vector(value: unknown, fallback: number[]): number[] {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite) ? value : fallback;
}

function rotation(angles: unknown): THREE.Quaternion {
  const [x, y, z] = vector(angles, [0, 0, 0]);
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(x * radians, y * radians, z * radians, 'XYZ'));
}

function quaternion(value: Rotation | undefined): THREE.Quaternion {
  if (Array.isArray(value) && value.length === 4 && value.every(Number.isFinite)) {
    return new THREE.Quaternion(value[0], value[1], value[2], value[3]).normalize();
  }
  const turned = value as { angle?: number; axis?: number[] } | undefined;
  if (Number.isFinite(turned?.angle)) {
    const [ax, ay, az] = vector(turned?.axis, [0, 1, 0]);
    const axis = new THREE.Vector3(ax, ay, az).normalize();
    return new THREE.Quaternion().setFromAxisAngle(axis, turned!.angle!);
  }
  return new THREE.Quaternion();
}

function itemTransform(value: TransformStep | undefined): THREE.Matrix4 {
  if (Array.isArray(value) && value.length === 16 && value.every(Number.isFinite)) {
    const m = new THREE.Matrix4();
    m.set(value[0], value[1], value[2], value[3], value[4], value[5], value[6], value[7],
      value[8], value[9], value[10], value[11], value[12], value[13], value[14], value[15]);
    return m;
  }
  const display = (value ?? {}) as DisplayTransform;
  const [tx, ty, tz] = vector(display.translation, [0, 0, 0]);
  const [sx, sy, sz] = vector(display.scale, [1, 1, 1]);
  return new THREE.Matrix4().compose(
    new THREE.Vector3(tx, ty, tz),
    quaternion(display.left_rotation),
    new THREE.Vector3(sx, sy, sz),
  ).multiply(new THREE.Matrix4().makeRotationFromQuaternion(quaternion(display.right_rotation)));
}

function guiTransform(gui: DisplayTransform = {}): THREE.Matrix4 {
  const translation = vector(gui.translation, [0, 0, 0]).map(n => THREE.MathUtils.clamp(n / 16, -5, 5));
  const scale = vector(gui.scale, [1, 1, 1]).map(n => THREE.MathUtils.clamp(n, -4, 4));
  return new THREE.Matrix4().compose(
    new THREE.Vector3(translation[0], translation[1], translation[2]),
    rotation(gui.rotation),
    new THREE.Vector3(scale[0], scale[1], scale[2]))
    .multiply(new THREE.Matrix4().makeRotationFromQuaternion(rotation(gui.right_rotation)))
    .multiply(blockCenter);
}

async function itemTint(catalog: RenderCatalog, source: ItemTint): Promise<THREE.Color | null> {
  const type = source?.type?.replace?.(/^minecraft:/, '');
  const value = type === 'constant' ? source.value : source?.default;
  if (typeof value === 'number' && Number.isInteger(value)) return new THREE.Color(value & 0xffffff);
  if (Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)) {
    return new THREE.Color().setRGB(value[0], value[1], value[2], THREE.SRGBColorSpace);
  }
  if (type !== 'grass') return null;
  const colormap = await catalog.image('minecraft:colormap/grass');
  if (!colormap) return tintFor('minecraft:grass_block');
  const { image } = colormap;
  const temperature = THREE.MathUtils.clamp(typeof source.temperature === 'number' && Number.isFinite(source.temperature) ? source.temperature : 0.5, 0, 1);
  const downfall = THREE.MathUtils.clamp(typeof source.downfall === 'number' && Number.isFinite(source.downfall) ? source.downfall : 1, 0, 1) * temperature;
  const x = Math.floor((1 - temperature) * (image.width - 1));
  const y = Math.floor((1 - downfall) * (image.height - 1));
  const [r, g, b] = image.getContext('2d')!.getImageData(x, y, 1, 1).data;
  return new THREE.Color(r << 16 | g << 8 | b);
}

function extendBounds(bounds: THREE.Box3, layers: PreviewLayer[]): THREE.Box3 {
  const transformed = new THREE.Box3();
  for (const { matrix, batches } of layers) {
    for (const { geometry } of batches) {
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      bounds.union(transformed.copy(geometry.boundingBox!).applyMatrix4(matrix));
    }
  }
  return bounds;
}

function frameBlock(camera: PreviewCamera, layers: PreviewLayer[]) {
  const bounds = extendBounds(new THREE.Box3(new THREE.Vector3(), new THREE.Vector3(1, 1, 1)), layers);
  const { center, radius } = bounds.getBoundingSphere(new THREE.Sphere());
  let distance;
  if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
    const orthographic = camera as THREE.OrthographicCamera;
    const halfSpan = radius / 0.9;
    orthographic.left = orthographic.bottom = -halfSpan;
    orthographic.right = orthographic.top = halfSpan;
    distance = 2 * radius;
  } else {
    const halfFov = (camera as THREE.PerspectiveCamera).fov * radians / 2;
    distance = radius / (0.9 * Math.sin(halfFov));
  }
  camera.position.set(0, 0, distance).applyQuaternion(camera.quaternion).add(center);
  camera.near = Math.max(0.01, distance - 2 * radius);
  camera.far = distance + 2 * radius;
  camera.updateProjectionMatrix();
}

export class ModelPreview {
  cache = new Map<string, Promise<HTMLCanvasElement | null>>();
  #canvasDraws = new WeakMap<HTMLCanvasElement, Promise<HTMLCanvasElement | null>>();
  queue: Promise<unknown> = Promise.resolve();
  rendered = 0;
  thumbnailCamera: THREE.OrthographicCamera;
  renderer: THREE.WebGLRenderer | null = null;
  scene: THREE.Scene | null = null;
  renderSize = 0;

  constructor() {
    this.thumbnailCamera = new THREE.OrthographicCamera(-0.56, 0.56, 0.56, -0.56, 0.01, 20);
    this.thumbnailCamera.position.z = 10;
  }

  enqueue(render: () => Promise<HTMLCanvasElement | null>): Promise<HTMLCanvasElement | null> {
    const pending = this.queue.then(render);
    this.queue = pending.catch(() => {});
    return pending;
  }

  async draw(catalog: RenderCatalog, state: BlockState, canvas: HTMLCanvasElement, inventory = false, entity?: BlockEntity) {
    const key = JSON.stringify([inventory, stateKey(state), entity ?? null]);
    const cache = this.cache;
    if (!cache.has(key)) {
      cache.set(key, this.prepare(catalog, state, inventory, entity).then(layers => this.enqueue(() =>
        this.render(layers, this.thumbnailCamera, thumbnailSize, { active: cache === this.cache }))));
    }
    const pending = cache.get(key)!;
    this.#canvasDraws.set(canvas, pending);
    const snapshot = await pending;
    if (!snapshot || cache !== this.cache || this.#canvasDraws.get(canvas) !== pending) return;
    const context = canvas.getContext('2d')!;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(snapshot, 0, 0, canvas.width, canvas.height);
  }

  setCatalog() {
    this.cache = new Map();
  }

  async renderBlockStates(catalog: RenderCatalog, states: { state: BlockState; blockEntity?: BlockEntity }[], camera: PreviewCamera): Promise<(string | undefined)[]> {
    const rendered = new Map<string, string>();
    const images: (string | undefined)[] = [];
    const tick = catalog.animationTick();
    const billboard = new THREE.Matrix4().makeRotationFromQuaternion(camera.quaternion)
      .setPosition(0.5, 0.5, 0.5).multiply(blockCenter);
    for (const { state, blockEntity } of states) {
      const key = JSON.stringify([stateKey(state), blockEntity ?? null]);
      if (!rendered.has(key)) {
        const tint = tintFor(state.name);
        const parts = catalog.parts(state, [0, 0, 0], blockEntity);
        const layers = await Promise.all(parts.map(part => this.prepareLayer(catalog, part, part.marker ? billboard : identity, tint)));
        frameBlock(camera, layers);
        const image = await this.enqueue(() => this.render(layers, camera, blockImageSize, { tick }));
        rendered.set(key, image!.toDataURL('image/png').split(',')[1]);
      }
      images.push(rendered.get(key));
    }
    return images;
  }

  async prepare(catalog: RenderCatalog, state: BlockState, inventory: boolean, entity?: BlockEntity): Promise<PreviewLayer[]> {
    const item = inventory ? catalog.itemParts(state) : [];
    const parts: ModelPart[] = item.length ? item : catalog.parts(state, [0, 0, 0], entity);
    const tint = tintFor(state.name);
    return Promise.all(parts.map(async part => {
      const tints = item.length && Array.isArray(part.tints) ? await Promise.all(part.tints.map(source => itemTint(catalog, source))) : tint;
      const transform = part.transforms?.reduce((combined: THREE.Matrix4, step: TransformStep) => combined.multiply(itemTransform(step)), identity.clone()) ?? identity;
      const gui = part.marker ? {} : item.length ? part.model!.gui ?? (part.model!.generated ? {} : defaultGui) : defaultGui;
      const matrix = guiTransform(gui).multiply(transform);
      const layer = await this.prepareLayer(catalog, part, matrix, tints, Boolean(item.length && part.model!.guiLight === 'front'));
      if (part.fitThumbnail && layer.batches.length) {
        const bounds = extendBounds(new THREE.Box3(), [layer]);
        const center = bounds.getCenter(new THREE.Vector3());
        const size = bounds.getSize(new THREE.Vector3());
        const scale = Math.min(1, 1 / Math.max(size.x, size.y));
        matrix.premultiply(new THREE.Matrix4().makeScale(scale, scale, scale)
          .setPosition(center.multiplyScalar(-scale)));
      }
      return layer;
    }));
  }

  async prepareLayer(catalog: RenderCatalog, part: ModelPart, matrix: THREE.Matrix4, tint: THREE.Color | (THREE.Color | null)[], flatLight = false): Promise<PreviewLayer> {
    const batches = buildGeometry(catalog, part, tint, flatLight);
    try {
      const textured = await Promise.all(batches.map(async batch => ({ ...batch, image: await catalog.textureImage(batch.texture) })));
      return { matrix, batches: textured };
    } catch (error) {
      for (const { geometry } of batches) geometry.dispose();
      throw error;
    }
  }

  async render(layers: PreviewLayer[], camera: PreviewCamera, size: number, { active = true, tick }: { active?: boolean; tick?: number } = {}): Promise<HTMLCanvasElement | null> {
    const meshes = new THREE.Group();
    const materials = new Map<string | symbol, { material: THREE.MeshBasicMaterial; texture: THREE.Texture; forceTranslucent?: boolean; doubleSided?: boolean }>();
    try {
      if (!active) return null;
      if (!this.renderer) {
        this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
        this.scene = new THREE.Scene();
      }
      if (this.renderSize !== size) {
        this.renderer.setSize(size, size, false);
        this.renderSize = size;
      }
      for (const { matrix, batches } of layers) {
        for (const batch of batches) {
          const key = materialKey(batch);
          if (!materials.has(key)) {
            const material = new THREE.MeshBasicMaterial({ vertexColors: true });
            const source = batch.image;
            const player = tick !== undefined && source.animation ? createTexturePlayer(source.animation) : null;
            player?.update(tick!);
            const texture = new THREE.CanvasTexture();
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.magFilter = THREE.NearestFilter;
            texture.minFilter = THREE.NearestMipmapLinearFilter;
            const { forceTranslucent, doubleSided } = batch;
            const entry = { material, texture, forceTranslucent, doubleSided };
            applyTexture(entry, { ...source, image: player?.image ?? source.image });
            materials.set(key, entry);
          }
          const mesh = new THREE.Mesh(batch.geometry, materials.get(key)!.material);
          mesh.matrixAutoUpdate = false;
          mesh.matrix.copy(matrix);
          meshes.add(mesh);
        }
      }
      this.scene!.add(meshes);
      this.renderer!.render(this.scene!, camera);
      const snapshot = document.createElement('canvas');
      snapshot.width = snapshot.height = size;
      snapshot.getContext('2d')!.drawImage(this.renderer!.domElement, 0, 0);
      if (++this.rendered % 12 === 0) await yieldToUi();
      return snapshot;
    } finally {
      this.scene?.remove(meshes);
      for (const { batches } of layers) for (const { geometry } of batches) geometry.dispose();
      for (const { material, texture } of materials.values()) {
        material.dispose();
        texture.dispose();
      }
    }
  }
}
