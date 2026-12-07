import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { boxBetween, boundsOf, cellKey, MAX_COORDINATE } from '../core/scene.ts';
import type { Block, BlockState, Box, BuildScene, SceneChange } from '../core/scene.ts';
import { BlockStore, CHUNK_SIZE, chunkIndex, chunkKey, chunkOrigin } from '../core/block-store.ts';
import { applyTexture, buildGeometry, connectedModelFaces, faceNeighbors, materialKey, modelOcclusion, tintFor } from './model-geometry.ts';
import type { MaterialSpec } from './model-geometry.ts';
import { connectFaces } from './connected-textures.ts';
import type { ConnectedPatch, ConnectedTexture } from './connected-textures.ts';
import { BlockTextureArrays, mergeChunkMesh } from './chunk-mesh.ts';
import type { ChunkMergeEntry, TextureLayer, TexturePage } from './chunk-mesh.ts';
import { createTexturePlayer } from './texture-animation.ts';
import type { DecodedTexture, TexturePlayer } from './texture-animation.ts';
import type { ModelPart, RenderCatalog } from './types.ts';
import type { BlockCatalog } from '../packs/resource-pack.ts';
import type { SitePlan } from '../bim/site-plan.ts';

const Y_UP = new THREE.Vector3(0, 1, 0);
const ZERO = new THREE.Vector3();
export const DEFAULT_CAMERA_PRESET = 'angled';
const VIEWS: Record<string, number[]> = {
  angled: [1.32, 1.02, 1.65], isometric: [1, 1, 1],
  front: [0, 0, 1], right: [1, 0, 0], top: [0, 1, 0.0002],
};
const FIELD_OF_VIEW = 35;
const HALF_FOV_TANGENT = Math.tan(THREE.MathUtils.degToRad(FIELD_OF_VIEW / 2));
const MIN_CAMERA_DISTANCE = 0.75;
const MAX_CAMERA_DISTANCE = 4_000_000;
const CLICK_TOLERANCE = 5;
const KEY_PAN_STEP = 10;
const PAN_KEYS: Record<string, [number, number]> = {
  KeyW: [0, 1], ArrowUp: [0, 1], KeyA: [1, 0], ArrowLeft: [1, 0],
  KeyS: [0, -1], ArrowDown: [0, -1], KeyD: [-1, 0], ArrowRight: [-1, 0],
};
const FPS_SAMPLE_MS = 500;
const TILE_REGION_SIZE = CHUNK_SIZE * 8;
const ALL_FACES = (1 << faceNeighbors.length) - 1;

/** Whether a camera draws orthographically. */
function isOrthographic(camera: THREE.Camera): camera is THREE.OrthographicCamera {
  return (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
}

/** The cell the user picked, and the cell a block would go to. */
export interface ViewportHit {
  cell: number[] | null;
  place: number[];
}

/** What the viewport tells the editor as the user moves and clicks. */
export interface ViewportCallbacks {
  hover?: (hit: ViewportHit | null) => void;
  click?: (hit: ViewportHit | null, event: PointerEvent) => void;
  fps?: (fps: number) => void;
  orientation?: (quaternion: THREE.Quaternion) => void;
}

/** One texture the viewport draws with: its GPU texture, its player and how many meshes use it. */
interface TextureSource {
  texture: THREE.CanvasTexture;
  users: number;
  player: TexturePlayer | null;
  image: DecodedTexture | null;
  opaque: boolean;
  waitingChunks: Set<string> | null;
  ready: Promise<DecodedTexture | null>;
  layer?: TextureLayer | null;
}

/** The connected faces and the occlusion a model part has. */
interface ModelSurfaces {
  connected: ReturnType<typeof connectedModelFaces>;
  cullFaces: Map<number, number>;
  cullMask: number;
  hasUnculledFaces: boolean;
  occluders: { mask: number; textures: Set<string> }[];
}

/** One merged chunk entry: the geometry of a batch, the cells it stands in and its texture. */
type MergedEntry = Omit<ChunkMergeEntry, 'source'> & {
  ownsGeometry: boolean;
  source: TextureSource;
  texture: string | symbol;
  forceTranslucent?: boolean;
  doubleSided?: boolean;
};

/** The colors the viewport draws its guides with. */
interface ViewportTheme {
  center: string;
  edge: string;
  label: string;
}

function presetDirection(preset: string): THREE.Vector3 {
  if (!Object.hasOwn(VIEWS, preset)) throw new Error('未知视角。');
  const [x, y, z] = VIEWS[preset];
  return new THREE.Vector3(x, y, z).normalize();
}

function workGrid(): THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> {
  const geometry = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    uniforms: {
      anchor: { value: new THREE.Vector2() }, distance: { value: 26 },
      fine: { value: new THREE.Color('#55555a') }, major: { value: new THREE.Color('#7a7a80') },
    },
    vertexShader: `
      varying vec2 point;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        point = world.xz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: `
      varying vec2 point;
      uniform vec2 anchor;
      uniform float distance;
      uniform vec3 fine;
      uniform vec3 major;
      float lineGrid(vec2 p, float stepSize) {
        vec2 coord = p / stepSize;
        vec2 pixel = max(vec2(0.00001), fwidth(coord));
        vec2 edges = abs(fract(coord - 0.5) - 0.5) / pixel;
        return (1.0 - clamp(min(edges.x, edges.y), 0.0, 1.0)) * (1.0 - smoothstep(0.28, 0.85, max(pixel.x, pixel.y)));
      }
      void main() {
        float detail = lineGrid(point, 1.0) * 0.56;
        float emphasis = lineGrid(point, 5.0) * 0.73;
        float fade = 1.0 - smoothstep(distance * 0.32, distance, length(point - anchor));
        gl_FragColor = vec4(mix(fine, major, emphasis), max(detail, emphasis) * fade);
        #include <colorspace_fragment>
      }
    `,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 1;
  return mesh;
}

function outline(color: string): THREE.LineSegments<THREE.EdgesGeometry, THREE.LineBasicMaterial> {
  const cube = new THREE.BoxGeometry(1, 1, 1);
  const geometry = new THREE.EdgesGeometry(cube);
  cube.dispose();
  const material = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.94, depthTest: false, depthWrite: false });
  const line = new THREE.LineSegments(geometry, material);
  line.visible = false;
  line.renderOrder = 4;
  return line;
}

function searchOutline(position: THREE.BufferAttribute): THREE.LineSegments<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute('position', position.clone());
  geometry.instanceCount = 0;
  const material = new THREE.ShaderMaterial({
    uniforms: { color: { value: new THREE.Color('#9eb4ff') } },
    transparent: true, depthTest: false, depthWrite: false,
    vertexShader: `
      attribute vec3 cell;
      void main() {
        vec3 point = position * 1.024 + cell + vec3(0.5);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(point, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 color;
      void main() {
        gl_FragColor = vec4(color, 0.85);
        #include <colorspace_fragment>
      }
    `,
  });
  const lines = new THREE.LineSegments(geometry, material);
  lines.renderOrder = 3;
  // The box geometry's bounds do not include the instance offsets.
  lines.frustumCulled = false;
  return lines;
}

function showBox(object: THREE.Object3D, box: Box | null) {
  object.visible = Boolean(box);
  if (!box) return;
  object.position.fromArray(box.min.map((min, i) => min + box.size[i] / 2));
  object.scale.fromArray(box.size.map(n => n + 0.014));
}

export class Viewport {
  host: HTMLElement;
  build: BuildScene;
  catalog: BlockCatalog;
  callbacks: ViewportCallbacks;
  world: THREE.Scene;
  perspectiveCamera: THREE.PerspectiveCamera;
  orthographicCamera: THREE.OrthographicCamera;
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  renderer: THREE.WebGLRenderer;
  canvas: HTMLCanvasElement;
  controls: OrbitControls;
  grid: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  sitePlanGroup = new THREE.Group();
  sitePlanVisible = true;
  group: THREE.Group;
  hoverOutline: THREE.LineSegments<THREE.EdgesGeometry, THREE.LineBasicMaterial>;
  selectionOutline: THREE.LineSegments<THREE.EdgesGeometry, THREE.LineBasicMaterial>;
  searchOutline: THREE.LineSegments<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> | null = null;
  searchMatch: ((name: string) => boolean) | null = null;
  searchHighlightDirty = false;
  chunks: BlockStore;
  views = new Map<string, THREE.Group>();
  models = new Map<string, (MaterialSpec & { geometry: THREE.BufferGeometry })[]>();
  cubeParts = new WeakMap<BlockState, ModelPart | null>();
  tileRegions = new Map<string, { views: Set<THREE.Group>; group: THREE.Group; bounds: THREE.Box3 }>();
  dirtyTileRegions = new Set<string>();
  tiledMaterials = new Map<TextureSource, THREE.MeshBasicMaterial>();
  modelSurfaces = new Map<string | undefined, ModelSurfaces>();
  chunkUpdates = new Set<string>();
  pendingEdits: Generator<void, void, unknown>[] = [];
  materials = new Map<string | symbol, THREE.MeshBasicMaterial>();
  textures = new Map<string | symbol, TextureSource>();
  textureArrays: BlockTextureArrays;
  animatedTextures = new Set<TextureSource>();
  markers = new Set<THREE.InstancedMesh>();
  markerRotation = new THREE.Quaternion(0, 0, 0, 0);
  replaying = false;
  layer = 0;
  raycaster = new THREE.Raycaster();
  floor = new THREE.Plane(Y_UP, 0);
  theme: ViewportTheme | null = null;
  unsubscribeBuild: (() => void) | undefined;
  observer: ResizeObserver;
  nextFrame: number | null = null;
  viewDirty = false;
  dragging = false;
  pointerStart: { id: number; button: number; x: number; y: number } | null = null;
  samplePointer: [number, number] | null = null;

  #fpsFrames = 0;
  #fpsSampleStart: number | null = null;

  constructor(host: HTMLElement, build: BuildScene, catalog: BlockCatalog, callbacks: ViewportCallbacks) {
    this.host = host;
    this.build = build;
    this.chunks = build.blocks;
    this.catalog = catalog;
    this.callbacks = callbacks;
    this.world = new THREE.Scene();
    this.perspectiveCamera = new THREE.PerspectiveCamera(FIELD_OF_VIEW, 1, 0.05, 4096);
    this.orthographicCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.05, 4096);
    this.camera = this.perspectiveCamera;
    this.camera.position.set(14, 10, 17);
    this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.canvas = this.renderer.domElement;
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('aria-label', '3D 方块场景');
    host.prepend(this.canvas);
    this.canvas.addEventListener('pointerdown', event => {
      if (!this.controls.enabled) return;
      this.canvas.focus({ preventScroll: true });
      if (event.button === 0) {
        this.controls.mouseButtons.LEFT = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey ? THREE.MOUSE.ROTATE : null;
      }
    });
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.PAN };
    this.controls.enableDamping = false;
    this.controls.zoomToCursor = true;
    this.controls.minDistance = MIN_CAMERA_DISTANCE;
    this.controls.maxDistance = MAX_CAMERA_DISTANCE;
    this.controls.minZoom = 1 / (MAX_CAMERA_DISTANCE * HALF_FOV_TANGENT);
    this.controls.maxZoom = 1 / (MIN_CAMERA_DISTANCE * HALF_FOV_TANGENT);
    this.controls.addEventListener('change', () => this.invalidate());
    this.controls.addEventListener('start', () => { this.dragging = true; this.hoverOutline.visible = false; this.invalidate(); });
    this.controls.addEventListener('end', () => { this.dragging = false; this.invalidate(); });

    this.grid = workGrid();
    this.group = new THREE.Group();
    this.hoverOutline = outline('#ff9f0a');
    this.selectionOutline = outline('#4c8dff');
    this.sitePlanGroup.renderOrder = 2;
    this.world.add(this.grid, this.group, this.sitePlanGroup, this.hoverOutline, this.selectionOutline);
    this.textureArrays = new BlockTextureArrays(this.renderer);

    let pinchScale: number | null = null;
    this.canvas.addEventListener('gesturestart', event => {
      event.preventDefault();
      pinchScale = (event as Event & { scale: number }).scale;
    });
    this.canvas.addEventListener('gesturechange', event => {
      event.preventDefault();
      const scale = (event as Event & { scale: number }).scale;
      if (this.controls.enabled && pinchScale && scale > 0) this.controls.dollyIn(pinchScale / scale);
      pinchScale = scale;
    });
    this.canvas.addEventListener('gestureend', () => { pinchScale = null; });
    this.canvas.addEventListener('wheel', event => {
      if (pinchScale !== null) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (!this.controls.enabled || event.ctrlKey || event.metaKey || this.dragging) return;
      if (event.deltaMode !== 0 || (event.deltaX === 0 && Math.abs(event.deltaY) >= 50)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.deltaX) this.controls.rotateLeft(-event.deltaX * 0.004);
      if (event.deltaY) this.controls.rotateUp(-event.deltaY * 0.004);
    }, { capture: true, passive: false });
    this.canvas.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      const movement = PAN_KEYS[event.code];
      if (!movement || !this.controls.enabled || this.replaying) return;
      event.preventDefault();
      this.controls.pan(movement[0] * KEY_PAN_STEP, movement[1] * KEY_PAN_STEP);
    });
    this.canvas.addEventListener('contextmenu', event => event.preventDefault());
    this.canvas.addEventListener('pointermove', event => {
      this.samplePointer = [event.clientX, event.clientY];
      const start = this.pointerStart;
      if (start?.button === 1 && start.id === event.pointerId) {
        // Keep OrbitControls from moving the camera until this is a drag.
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= CLICK_TOLERANCE) event.stopPropagation();
        else this.pointerStart = null;
      }
      this.invalidate();
    });
    this.canvas.addEventListener('pointerleave', () => {
      this.samplePointer = null;
      this.hoverOutline.visible = false;
      this.callbacks.hover?.(null);
      this.invalidate();
    });
    this.canvas.addEventListener('pointerdown', event => {
      if (!this.controls.enabled || (event.button !== 0 && event.button !== 1)) return;
      if (event.button === 0 && this.controls.mouseButtons.LEFT === THREE.MOUSE.ROTATE) {
        this.pointerStart = null;
        event.preventDefault();
        return;
      }
      if (event.button === 1) event.preventDefault();
      this.pointerStart = { id: event.pointerId, button: event.button, x: event.clientX, y: event.clientY };
    });
    this.canvas.addEventListener('pointerup', event => {
      const start = this.pointerStart;
      if (!start || start.id !== event.pointerId) return;
      this.pointerStart = null;
      if (start.button === event.button && Math.hypot(event.clientX - start.x, event.clientY - start.y) <= CLICK_TOLERANCE) {
        if (!this.pendingEdits.length && !this.chunkUpdates.size && !this.dirtyTileRegions.size) this.callbacks.click?.(this.pick(event.clientX, event.clientY), event);
      }
    });
    this.canvas.addEventListener('pointercancel', event => {
      if (this.pointerStart?.id === event.pointerId) this.pointerStart = null;
    });

    if (callbacks.fps) {
      host.ownerDocument.addEventListener('visibilitychange', () => { this.#fpsSampleStart = null; });
    }
    this.resize();
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(host);
    this.setBuild(build);
    this.frame(DEFAULT_CAMERA_PRESET);
  }

  setBuild(build: BuildScene) {
    this.unsubscribeBuild?.();
    this.build = build;
    this.unsubscribeBuild = build.onChange(change => this.sceneChanged(change));
    this.pointerStart = null;
    this.hoverOutline.visible = false;
    this.rebuild();
  }

  resize() {
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    this.renderer.setSize(width, height, false);
    const aspect = width / height;
    this.perspectiveCamera.aspect = aspect;
    this.perspectiveCamera.updateProjectionMatrix();
    this.orthographicCamera.left = -aspect;
    this.orthographicCamera.right = aspect;
    this.orthographicCamera.updateProjectionMatrix();
    this.invalidate();
  }

  invalidate() {
    this.viewDirty = true;
    this.requestFrame();
  }

  requestFrame() {
    if (this.nextFrame) return;
    this.nextFrame = requestAnimationFrame(now => {
      this.nextFrame = null;
      if (this.pendingEdits.length || this.chunkUpdates.size || this.dirtyTileRegions.size) {
        this.processChunkUpdates();
        this.viewDirty = true;
      }
      const changed = this.advanceTextures(now);
      if (this.viewDirty) {
        this.viewDirty = false;
        if (this.samplePointer && !this.dragging && !this.pendingEdits.length && !this.chunkUpdates.size && !this.dirtyTileRegions.size) {
          this.callbacks.hover?.(this.pick(...this.samplePointer));
        }
        this.render();
      } else if (changed) {
        this.renderer.render(this.world, this.camera);
      }
      if (this.callbacks.fps) this.#sampleFps(now);
      if (this.animatedTextures.size || this.pendingEdits.length || this.chunkUpdates.size || this.dirtyTileRegions.size || this.callbacks.fps) this.requestFrame();
    });
  }

  #sampleFps(now: number) {
    if (this.#fpsSampleStart === null) {
      this.#fpsSampleStart = now;
      this.#fpsFrames = 0;
      return;
    }
    this.#fpsFrames++;
    const elapsed = now - this.#fpsSampleStart;
    if (elapsed < FPS_SAMPLE_MS) return;
    this.callbacks.fps!(Math.round(this.#fpsFrames * 1000 / elapsed));
    this.#fpsSampleStart = now;
    this.#fpsFrames = 0;
  }

  advanceTextures(now?: number): boolean {
    if (!this.animatedTextures.size) return false;
    const tick = this.catalog.animationTick(now);
    let changed = false;
    for (const { texture, player, layer } of this.animatedTextures) {
      if (player!.update(tick)) {
        if (texture.image) texture.needsUpdate = true;
        if (layer) this.textureArrays.update(layer, player!.pixels);
        changed = true;
      }
    }
    return changed;
  }

  updateClippingPlanes(distance: number = this.controls.getDistance()) {
    const near = isOrthographic(this.camera) ? 0.025 : Math.max(0.025, distance / 1000);
    const far = Math.max(4096, distance * 12);
    if (near !== this.camera.near || far !== this.camera.far) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
    }
  }

  get viewDistance(): number {
    return isOrthographic(this.camera) ? 1 / (this.camera.zoom * HALF_FOV_TANGENT) : this.controls.getDistance();
  }

  render() {
    this.updateClippingPlanes();
    this.updateMarkers();
    this.updateSearchOutline();
    const distance = this.viewDistance;
    this.grid.position.set(this.controls.target.x, this.layer - 0.009, this.controls.target.z);
    this.grid.scale.setScalar(Math.max(25, distance * 1.25));
    this.grid.material.uniforms.anchor.value.set(this.grid.position.x, this.grid.position.z);
    this.grid.material.uniforms.distance.value = this.grid.scale.x;
    this.renderer.render(this.world, this.camera);
    this.callbacks.orientation?.(this.camera.quaternion);
  }

  setCatalog(catalog: BlockCatalog) {
    this.catalog = catalog;
    this.clearViews();
    for (const geometries of this.models.values()) for (const { geometry } of geometries) geometry.dispose();
    for (const material of this.materials.values()) material.dispose();
    for (const { texture } of this.textures.values()) texture.dispose();
    this.textureArrays.dispose();
    for (const material of this.tiledMaterials.values()) material.dispose();
    this.tiledMaterials.clear();
    this.cubeParts = new WeakMap();
    this.models.clear();
    this.modelSurfaces.clear();
    this.materials.clear();
    this.textures.clear();
    for (const key of this.chunks.sectionKeys()) this.chunkUpdates.add(key);
    this.invalidate();
  }

  sceneChanged(change: SceneChange) {
    if (this.replaying) return;
    if (change.reset) {
      this.rebuild();
      return;
    }
    this.chunks = this.build.blocks;
    if (change.changes?.size || change.sections?.size) {
      this.pendingEdits.push(this.indexChanges(change, this.chunkUpdates));
      this.searchHighlightDirty = true;
    }
    this.updateSelection();
  }

  *indexChanges({ changes, sections }: SceneChange, dirty: Set<string>): Generator<void, void, unknown> {
    if (sections) for (const key of sections.keys()) {
      const [x, y, z] = chunkOrigin(key);
      for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        const neighbor = chunkKey(x + dx * CHUNK_SIZE, y + dy * CHUNK_SIZE, z + dz * CHUNK_SIZE);
        if (this.chunks.hasSection(neighbor) || this.views.has(neighbor)) dirty.add(neighbor);
      }
      yield;
    }
    const reach = this.catalog.connectedSheets.size ? 2 : 1;
    if (changes) for (const change of changes.values()) {
      const [x, y, z] = (change.before ?? change.after)!.pos;
      for (let cx = chunkIndex(x - reach); cx <= chunkIndex(x + reach); cx++) {
        for (let cy = chunkIndex(y - reach); cy <= chunkIndex(y + reach); cy++) {
          for (let cz = chunkIndex(z - reach); cz <= chunkIndex(z + reach); cz++) {
            const key = `${cx},${cy},${cz}`;
            if (this.chunks.hasSection(key) || this.views.has(key)) dirty.add(key);
          }
        }
      }
      yield;
    }
  }

  processChunkUpdates() {
    const deadline = performance.now() + 8;
    let steps = 0;
    while (this.pendingEdits.length) {
      if (this.pendingEdits[0].next().done) this.pendingEdits.shift();
      if (++steps % 128 === 0 && performance.now() >= deadline) return;
    }
    for (const key of this.chunkUpdates) {
      this.rebuildChunk(key);
      if (performance.now() >= deadline) break;
    }
    for (const key of this.dirtyTileRegions) {
      this.updateTileRegion(key);
      if (performance.now() >= deadline) break;
    }
  }

  startReplay(blocks: BlockStore) {
    this.replaying = true;
    this.host.inert = true;
    this.controls.enabled = false;
    this.dragging = false;
    this.pointerStart = this.samplePointer = null;
    this.hoverOutline.visible = false;
    this.rebuild(blocks.copy());
  }

  replayStep(change: SceneChange) {
    if (change.sections) this.chunks.replaceSections(change.sections);
    if (change.changes) for (const { before, after } of change.changes.values()) this.chunks.write((after ?? before)!.pos, after);
    this.pendingEdits.push(this.indexChanges(change, this.chunkUpdates));
    this.invalidate();
  }

  stopReplay() {
    this.replaying = false;
    this.host.inert = false;
    this.controls.enabled = true;
    this.rebuild();
  }

  clearViews() {
    for (const view of this.views.values()) this.disposeView(view);
    this.views.clear();
    this.chunkUpdates.clear();
    for (const region of this.tileRegions.values()) this.disposeTileBatch(region.group);
    this.tileRegions.clear();
    this.dirtyTileRegions.clear();
    for (const source of this.textures.values()) source.waitingChunks?.clear();
  }

  disposeView(view: THREE.Group) {
    for (const mesh of view.children as THREE.InstancedMesh[]) {
      this.markers.delete(mesh);
      for (const source of mesh.userData.textureSources as TextureSource[]) {
        if (--source.users === 0) this.animatedTextures.delete(source);
      }
      if (mesh.userData.ownsGeometry) mesh.geometry.dispose();
      if (mesh.isInstancedMesh) mesh.dispose();
    }
    const regionKey = view.userData.tileRegion as string | undefined;
    if (regionKey !== undefined) {
      this.tileRegions.get(regionKey)!.views.delete(view);
      this.dirtyTileRegions.add(regionKey);
    } else this.group.remove(view);
  }

  disposeTileBatch(group: THREE.Group) {
    this.group.remove(group);
    for (const mesh of group.children as THREE.InstancedMesh[]) mesh.dispose();
    group.clear();
  }

  updateTileRegion(key: string) {
    this.dirtyTileRegions.delete(key);
    const region = this.tileRegions.get(key)!;
    this.disposeTileBatch(region.group);
    if (!region.views.size) {
      this.tileRegions.delete(key);
      return;
    }
    const batches = new Map<string, { mesh: THREE.Mesh; positions: THREE.Vector3[] }>();
    region.bounds.makeEmpty();
    for (const view of region.views) {
      region.bounds.union(view.userData.bounds);
      for (const mesh of view.children as THREE.Mesh<THREE.BufferGeometry, THREE.Material>[]) {
        const id = `${mesh.geometry.id},${mesh.material.id}`;
        let batch = batches.get(id);
        if (!batch) batches.set(id, batch = { mesh, positions: [] });
        batch.positions.push(view.position);
      }
    }
    const matrix = new THREE.Matrix4();
    for (const { mesh, positions } of batches.values()) {
      const batch = new THREE.InstancedMesh(mesh.geometry, mesh.material, positions.length);
      positions.forEach((position, index) => batch.setMatrixAt(index, matrix.makeTranslation(position.x, position.y, position.z)));
      batch.computeBoundingSphere();
      region.group.add(batch);
    }
    this.group.add(region.group);
  }

  rebuild(blocks = this.build.blocks) {
    this.clearViews();
    this.pendingEdits.length = 0;
    this.chunks = blocks;
    for (const key of blocks.sectionKeys()) this.chunkUpdates.add(key);
    this.searchHighlightDirty = true;
    this.updateSelection();
  }

  surfacesFor(part: ModelPart): ModelSurfaces | null {
    if (part.fluid || part.marker) return null;
    if (!this.modelSurfaces.has(part.key)) {
      const connected = connectedModelFaces(this.catalog, part);
      this.modelSurfaces.set(part.key, { connected, ...modelOcclusion(this.catalog, part, connected) });
    }
    return this.modelSurfaces.get(part.key) ?? null;
  }

  uniformCube(state: BlockState, key: string) {
    let part = this.cubeParts.get(state);
    if (part === undefined) {
      part = this.catalog.uniformPart(state);
      const element = part?.model?.elements[0];
      const surfaces = part && this.surfacesFor(part);
      if (!element || part!.model!.elements.length !== 1 || element.rotation ||
        !Array.isArray(element.from) || !element.from.every(n => n === 0) ||
        !Array.isArray(element.to) || !element.to.every(n => n === 16) ||
        !Object.values(element.faces ?? {}).every(face => face?.uv === undefined || Array.isArray(face.uv) && face.uv.join(',') === '0,0,16,16') ||
        !surfaces || surfaces.connected.length || surfaces.cullMask !== ALL_FACES || surfaces.hasUnculledFaces ||
        !surfaces.occluders.some(({ mask }) => mask === ALL_FACES)) part = null;
      this.cubeParts.set(state, part);
    }
    if (!part) return null;
    for (const { textures } of this.surfacesFor(part)!.occluders) for (const texture of textures) {
      if (!this.catalog.textures.has(texture)) continue;
      const source = this.textureSource(texture);
      source.waitingChunks?.add(key);
      if (!source.opaque) return null;
    }
    return part;
  }

  uniformView(key: string, origin: number[], part: ModelPart, { state, min, max }: NonNullable<ReturnType<BlockStore['cuboid']>>) {
    let hidden = 0;
    for (const { offset, bit } of faceNeighbors) {
      const axis = offset.findIndex(Boolean);
      const positive = offset[axis] > 0;
      const plane = positive ? max[axis] : min[axis];
      if (plane !== origin[axis] + (positive ? CHUNK_SIZE : 0)) continue;
      const neighbor = chunkKey(origin[0] + offset[0] * CHUNK_SIZE, origin[1] + offset[1] * CHUNK_SIZE, origin[2] + offset[2] * CHUNK_SIZE);
      if (!this.chunks.hasSection(neighbor)) continue;
      const other = this.chunks.cuboid(neighbor);
      if (!other) return undefined;
      if ((positive ? other.min : other.max)[axis] !== plane) continue;
      if (min.some((n, i) => i !== axis && (other.max[i] <= n || max[i] <= other.min[i]))) continue;
      if (min.some((n, i) => i !== axis && (n < other.min[i] || max[i] > other.max[i])) || !this.uniformCube(other.state, key)) return undefined;
      hidden |= bit;
    }
    if (hidden === ALL_FACES) return null;
    const size = max.map((n, axis) => n - min[axis]);
    const id = `tiled|${state.name}|${part.key}|${hidden}|${size.join(',')}`;
    let batches = this.models.get(id);
    if (!batches) {
      const patches = new Map<number, false>();
      faceNeighbors.forEach(({ bit }, index) => { if (hidden & bit) patches.set(index, false); });
      batches = buildGeometry(this.catalog, part, tintFor(state.name), false, patches, size);
      this.models.set(id, batches);
    }
    const view = new THREE.Group();
    view.position.fromArray(min);
    view.userData.tiled = true;
    for (const batch of batches) {
      const source = this.textureSource(batch.texture);
      if (!source.image) { source.waitingChunks?.add(key); continue; }
      let material = this.tiledMaterials.get(source);
      if (!material) {
        material = this.material(batch, source).clone();
        material.onBeforeCompile = shader => {
          shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>',
            'diffuseColor *= textureGrad(map, fract(vMapUv), dFdx(vMapUv), dFdy(vMapUv));');
        };
        this.tiledMaterials.set(source, material);
      }
      const mesh = new THREE.Mesh(batch.geometry, material);
      mesh.userData.tiled = { min, max };
      mesh.userData.textureSources = [source];
      view.add(mesh);
    }
    return view;
  }

  rebuildChunk(key: string) {
    this.chunkUpdates.delete(key);
    const old = this.views.get(key);
    if (old) { this.disposeView(old); this.views.delete(key); }
    const section = this.chunks.section(key);
    if (!section) return;
    const origin = chunkOrigin(key);
    const cuboid = this.chunks.cuboid(key, origin);
    const cube = cuboid && this.uniformCube(cuboid.state, key);
    if (cube && cuboid) {
      const view = this.uniformView(key, origin, cube, cuboid);
      if (view !== undefined) {
        if (view) this.attachView(key, view, origin, false);
        return;
      }
    }
    const batches = new Map<string, {
      part: ModelPart;
      tint: THREE.Color;
      connection: { patches: Map<number, ConnectedPatch | false>; key: string } | null;
      hiddenMask: number;
      surfaces: ModelSurfaces | null;
      cells: number[][];
    }>();
    const [minX, minY, minZ] = origin;
    const blockAt = (x: number, y: number, z: number) => {
      const sameChunk = x >= minX && x < minX + CHUNK_SIZE && y >= minY && y < minY + CHUNK_SIZE && z >= minZ && z < minZ + CHUNK_SIZE;
      return this.chunks.at(x, y, z, sameChunk ? section : undefined);
    };
    const blockParts = new Map<string, ModelPart[]>();
    const partsFor = (block: Block) => {
      const id = cellKey(block.pos);
      const cached = blockParts.get(id);
      if (cached) return cached;
      const { state, pos, blockEntity } = block;
      const parts = this.catalog.parts(state, pos, blockEntity, blockAt);
      blockParts.set(id, parts);
      return parts;
    };
    const partMasks = new Map<string | undefined, number>();
    const blockMasks = new Map<string, number>();
    const opaqueFaces = (block: Block | undefined) => {
      if (!block) return 0;
      const id = cellKey(block.pos);
      const cached = blockMasks.get(id);
      if (cached !== undefined) return cached;
      let mask = 0;
      for (const part of partsFor(block)) {
        let partMask = partMasks.get(part.key);
        if (partMask === undefined) {
          partMask = 0;
          const surfaces = this.surfacesFor(part);
          for (const { mask: coveredFaces, textures } of surfaces?.occluders ?? []) {
            let opaque = true;
            for (const texture of textures) {
              if (!this.catalog.textures.has(texture)) continue; // The checkerboard is opaque.
              const source = this.textureSource(texture);
              if (!source.opaque) opaque = false;
              source.waitingChunks?.add(key);
            }
            if (opaque) partMask |= coveredFaces;
          }
          partMasks.set(part.key, partMask);
        }
        mask |= partMask;
      }
      blockMasks.set(id, mask);
      return mask;
    };
    for (const block of this.chunks.sectionValues(key, Boolean(cube && section.size === CHUNK_SIZE ** 3))) {
      const { pos, state } = block;
      const [x, y, z] = pos;
      let checked = 0;
      let hidden = 0;
      for (const part of partsFor(block)) {
        const surfaces = this.surfacesFor(part);
        const cullMask = surfaces?.cullMask ?? 0;
        const unchecked = cullMask & ~checked;
        if (unchecked) {
          for (const { offset: [dx, dy, dz], bit, opposite } of faceNeighbors) {
            if ((unchecked & bit) && (opaqueFaces(blockAt(x + dx, y + dy, z + dz)) & opposite)) hidden |= bit;
          }
          checked |= unchecked;
        }
        const hiddenMask = hidden & cullMask;
        if (hiddenMask && hiddenMask === cullMask && !surfaces!.hasUnculledFaces) continue;
        const connection = surfaces?.connected.length ? connectFaces(surfaces.connected, state,
          this.catalog.blocks.get(state.name)?.state.properties, pos, blockAt) : null;
        const tint = tintFor(state.name);
        const id = `${part.key}|${tint.getHexString()}|${hiddenMask}${connection ? '|' + connection.key : ''}`;
        if (!batches.has(id)) batches.set(id, { part, tint, connection, hiddenMask, surfaces, cells: [] });
        batches.get(id)!.cells.push(pos);
      }
    }
    const view = new THREE.Group();
    const merged = new Map<TexturePage, MergedEntry[]>();
    const matrix = new THREE.Matrix4();
    let hasMarkers = false;
    const addInstances = (batch: MaterialSpec & { geometry: THREE.BufferGeometry }, cells: number[][], source: TextureSource, ownsGeometry: boolean, marker: boolean | undefined) => {
      const mesh = new THREE.InstancedMesh(batch.geometry, this.material(batch, source), cells.length);
      cells.forEach((pos, index) => mesh.setMatrixAt(index, matrix.makeTranslation(pos[0], pos[1], pos[2])));
      mesh.userData.cells = cells;
      mesh.userData.textureSources = [source];
      mesh.userData.ownsGeometry = ownsGeometry;
      if (marker) {
        hasMarkers = true;
        this.markers.add(mesh);
        this.markerRotation.set(0, 0, 0, 0);
      }
      view.add(mesh);
    };
    for (const [id, { part, tint, connection, hiddenMask, surfaces, cells }] of batches) {
      const ownsGeometry = Boolean(connection || part.fluid);
      let geometries = this.models.get(id);
      if (ownsGeometry || !geometries) {
        const patches: Map<number, ConnectedPatch | false> = connection?.patches ?? (hiddenMask ? new Map() : undefined as unknown as Map<number, ConnectedPatch | false>);
        if (hiddenMask) {
          for (const [face, bit] of surfaces!.cullFaces) if (bit & hiddenMask) patches.set(face, false);
        }
        geometries = buildGeometry(this.catalog, part, tint, false, patches);
        if (!ownsGeometry) this.models.set(id, geometries);
      }
      for (const batch of geometries) {
        const source = this.textureSource(batch.texture);
        if (!source.image) {
          source.waitingChunks!.add(key);
          if (ownsGeometry) batch.geometry.dispose();
          continue;
        }
        if (!part.marker && !batch.doubleSided && !batch.forceTranslucent && !source.image.translucent) {
          if (source.layer === undefined) {
            source.layer = this.textureArrays.add(source.player?.image ?? source.image.image, source.texture.generateMipmaps, source.player?.pixels);
          }
          if (source.layer) {
            const { page } = source.layer;
            if (!merged.has(page)) merged.set(page, []);
            merged.get(page)!.push({ ...batch, cells, source, ownsGeometry });
            continue;
          }
        }
        addInstances(batch, cells, source, ownsGeometry, part.marker);
      }
    }
    for (const [page, entries] of merged) {
      if (entries.length === 1) {
        const [entry] = entries;
        addInstances(entry, entry.cells, entry.source, entry.ownsGeometry, false);
        continue;
      }
      view.add(mergeChunkMesh(entries, page.material, origin));
      for (const { geometry, ownsGeometry } of entries) if (ownsGeometry) geometry.dispose();
    }
    this.attachView(key, view, origin, hasMarkers);
  }

  attachView(key: string, view: THREE.Group, origin: number[], hasMarkers: boolean) {
    if (view.children.length) {
      for (const mesh of view.children as THREE.InstancedMesh[]) {
        for (const source of mesh.userData.textureSources as TextureSource[]) {
          source.users++;
          if (source.player) this.animatedTextures.add(source);
        }
      }
      this.views.set(key, view);
      if (view.userData.tiled) {
        const regionKey = origin.map(n => Math.floor(n / TILE_REGION_SIZE)).join(',');
        let region = this.tileRegions.get(regionKey);
        if (!region) this.tileRegions.set(regionKey, region = { views: new Set(), group: new THREE.Group(), bounds: new THREE.Box3() });
        region.views.add(view);
        view.userData.tileRegion = regionKey;
        this.dirtyTileRegions.add(regionKey);
      } else this.group.add(view);
      view.updateMatrixWorld(true);
      view.userData.bounds = new THREE.Box3().setFromObject(view);
      if (hasMarkers) {
        // The billboard can rotate anywhere inside its block cell.
        view.userData.bounds.expandByPoint(new THREE.Vector3(...origin));
        view.userData.bounds.expandByPoint(new THREE.Vector3(...origin.map(n => n + CHUNK_SIZE)));
      }
    }
  }

  material(batch: { texture: string | symbol; forceTranslucent?: boolean; doubleSided?: boolean }, source: TextureSource) {
    const key = materialKey(batch);
    if (this.materials.has(key)) return this.materials.get(key)!;
    const material = new THREE.MeshBasicMaterial({ vertexColors: true });
    const { forceTranslucent, doubleSided } = batch;
    applyTexture({ material, texture: source.texture, forceTranslucent, doubleSided },
      { ...source.image!, image: source.player?.image ?? source.image!.image });
    this.materials.set(key, material);
    return material;
  }

  textureSource(key: string | symbol): TextureSource {
    if (this.textures.has(key)) return this.textures.get(key)!;
    const catalog = this.catalog;
    const texture = new THREE.CanvasTexture();
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.magFilter = THREE.NearestFilter;
    const atlas = catalog.connectedSheets.has(key as string);
    texture.generateMipmaps = !atlas;
    texture.minFilter = atlas ? THREE.NearestFilter : THREE.NearestMipmapLinearFilter;
    texture.anisotropy = Math.min(this.renderer.capabilities.getMaxAnisotropy(), 4);
    const source: TextureSource = { texture, users: 0, player: null, image: null, opaque: false, waitingChunks: new Set(), ready: Promise.resolve(null) };
    source.ready = catalog.textureImage(key).then(image => {
      if (this.textures.get(key) !== source) return null;
      source.image = image;
      source.opaque = image.opaque === true || image.missing === true;
      for (const chunk of source.waitingChunks!) this.chunkUpdates.add(chunk);
      if (source.waitingChunks!.size) this.requestFrame();
      source.waitingChunks = null;
      if (image.animation) {
        source.player = createTexturePlayer(image.animation);
        source.player.update(catalog.animationTick());
        if (source.users) this.animatedTextures.add(source);
      }
      return image;
    });
    this.textures.set(key, source);
    return source;
  }

  async finishChunkUpdates() {
    while (true) {
      const loading = [...this.textures.values()].filter(source => source.waitingChunks?.size);
      if (!loading.length && !this.pendingEdits.length && !this.chunkUpdates.size && !this.dirtyTileRegions.size) return;
      if (loading.length) await Promise.all(loading.map(source => source.ready));
      if (this.pendingEdits.length || this.chunkUpdates.size || this.dirtyTileRegions.size) {
        await new Promise(resolve => setTimeout(resolve, 0));
        this.processChunkUpdates();
        this.invalidate();
      }
    }
  }

  updateSelection() {
    showBox(this.selectionOutline, this.replaying ? null : boundsOf(this.build.selected));
    this.invalidate();
  }

  setSearchHighlight(match: ((name: string) => boolean) | null) {
    if (match === this.searchMatch) return;
    this.searchMatch = match;
    this.searchHighlightDirty = true;
    this.invalidate();
  }

  updateSearchOutline() {
    if (!this.searchHighlightDirty) return;
    this.searchHighlightDirty = false;
    if (!this.searchMatch || this.replaying) {
      if (this.searchOutline) this.searchOutline.visible = false;
      return;
    }
    if (!this.searchOutline) {
      this.searchOutline = searchOutline(this.selectionOutline.geometry.getAttribute('position') as THREE.BufferAttribute);
      this.world.add(this.searchOutline);
    }

    const geometry = this.searchOutline.geometry;
    const previousCells = geometry.getAttribute('cell');
    let cells = previousCells as THREE.InstancedBufferAttribute | undefined;
    const matches = new Map<string, boolean>();
    let count = 0;
    for (const { pos, state: { name } } of this.build.blocks.values()) {
      let match = matches.get(name);
      if (match === undefined) {
        match = this.searchMatch(name);
        matches.set(name, match);
      }
      if (!match) continue;
      if (!cells || count === cells.count) {
        const capacity = Math.max(256, count * 2);
        const positions = new Float32Array(capacity * 3);
        if (cells) positions.set(cells.array as Float32Array);
        cells = new THREE.InstancedBufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
      }
      cells.setXYZ(count++, pos[0], pos[1], pos[2]);
    }
    if (cells !== previousCells) {
      // Release the old GPU buffer and reset Three.js's cached instance capacity.
      geometry.dispose();
      geometry.setAttribute('cell', cells!);
    }
    geometry.instanceCount = count;
    this.searchOutline.visible = count > 0;
    if (count) {
      cells!.clearUpdateRanges();
      cells!.addUpdateRange(0, count * 3);
      cells!.needsUpdate = true;
    }
  }

  /** 跟随应用主题重取视口内的实色（主题 token 是 styles.css 里的 --vp-* 十六进制值）。 */
  setTheme() {
    const style = getComputedStyle(document.documentElement);
    const color = (name: string) => style.getPropertyValue(name).trim();
    const theme = { center: color('--vp-center'), edge: color('--vp-edge'), label: color('--vp-label') };
    const fine = color('--vp-grid-fine');
    const major = color('--vp-grid-major');
    if (!theme.center || !theme.edge || !theme.label || !fine || !major) return;
    this.theme = theme;
    this.grid.material.uniforms.fine.value.set(fine);
    this.grid.material.uniforms.major.value.set(major);
    this.callbacks.orientation?.(this.camera.quaternion);
    this.invalidate();
  }

  setHover(a: number[] | null | undefined, b: number[] | null | undefined = a, color = '#d9a13b') {
    showBox(this.hoverOutline, a && b ? boxBetween(a, b) : null);
    this.hoverOutline.material.color.set(color);
  }

  setLayer(layer: number) {
    this.layer = layer;
    this.floor.constant = -layer;
    this.invalidate();
  }

  toggleGrid() {
    this.grid.visible = !this.grid.visible;
    this.invalidate();
    return this.grid.visible;
  }

  setSitePlan(plan: SitePlan | undefined) {
    for (const child of [...this.sitePlanGroup.children]) {
      child.traverse(object => {
        if (object instanceof THREE.Mesh || object instanceof THREE.LineSegments) {
          object.geometry.dispose();
          if (Array.isArray(object.material)) object.material.forEach(material => material.dispose());
          else object.material.dispose();
        }
      });
      this.sitePlanGroup.remove(child);
    }
    if (plan) for (const region of plan.regions) {
      const [x0, y0, z0] = region.from;
      const [x1, y1, z1] = region.to;
      const size = [x1 - x0 + 1, y1 - y0 + 1, z1 - z0 + 1];
      const geometry = region.shape === 'cylinder'
        ? new THREE.CylinderGeometry(0.5, 0.5, 1, 32)
        : region.shape === 'ellipsoid' ? new THREE.SphereGeometry(0.5, 24, 12) : new THREE.BoxGeometry(1, 1, 1);
      const color = region.rule === 'reserve' ? 0x3fb27f : region.rule === 'keep_clear' ? 0xe5534b : region.rule === 'preserve' ? 0xd9a13b : 0x4c8dff;
      const material = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.08, depthWrite: false });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set((x0 + x1 + 1) / 2, (y0 + y1 + 1) / 2, (z0 + z1 + 1) / 2);
      mesh.scale.set(size[0], size[1], size[2]);
      if (region.shape === 'cylinder') mesh.scale.set(size[0], size[1], size[2]);
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.75, depthWrite: false }));
      edges.position.copy(mesh.position);
      edges.scale.copy(mesh.scale);
      this.sitePlanGroup.add(mesh, edges);
    }
    this.sitePlanGroup.visible = this.sitePlanVisible && Boolean(plan);
    this.invalidate();
  }

  toggleSitePlan() {
    this.sitePlanVisible = !this.sitePlanVisible;
    this.sitePlanGroup.visible = this.sitePlanVisible;
    this.invalidate();
    return this.sitePlanVisible;
  }

  updateMarkers() {
    const rotation = this.camera.quaternion;
    if (!this.markers.size || this.markerRotation.equals(rotation)) return;
    this.markerRotation.copy(rotation);
    const offset = new THREE.Vector3(0.5, 0.5, 0.5);
    offset.sub(new THREE.Vector3(0.5, 0.5, 0.5).applyQuaternion(rotation));
    const matrix = new THREE.Matrix4().makeRotationFromQuaternion(rotation);
    for (const mesh of this.markers) {
      (mesh.userData.cells as number[][]).forEach(([x, y, z], index) => {
        mesh.setMatrixAt(index, matrix.setPosition(x + offset.x, y + offset.y, z + offset.z));
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.boundingSphere = null;
    }
  }

  pick(x: number, y: number): ViewportHit | null {
    const rect = this.canvas.getBoundingClientRect();
    const cursor = new THREE.Vector2((x - rect.left) / rect.width * 2 - 1, -(y - rect.top) / rect.height * 2 + 1);
    this.camera.updateMatrixWorld();
    this.updateMarkers();
    this.raycaster.setFromCamera(cursor, this.camera);
    const { ray } = this.raycaster;
    const point = new THREE.Vector3();
    const candidates: { view: THREE.Group; distance: number }[] = [];
    const collect = (view: THREE.Group) => {
      const bounds = view.userData.bounds as THREE.Box3;
      if (ray.intersectBox(bounds, point)) candidates.push({ view, distance: bounds.containsPoint(ray.origin) ? 0 : ray.origin.distanceToSquared(point) });
    };
    for (const view of this.group.children) if (view.userData.bounds) collect(view as THREE.Group);
    for (const region of this.tileRegions.values()) {
      if (ray.intersectsBox(region.bounds)) for (const view of region.views) collect(view);
    }
    candidates.sort((a, b) => a.distance - b.distance);
    let hit: THREE.Intersection | undefined;
    for (const { view, distance } of candidates) {
      if (hit && distance > hit.distance ** 2) break;
      const first = this.raycaster.intersectObjects(view.children, false)[0];
      if (first && (!hit || first.distance < hit.distance)) hit = first;
    }
    if (hit) {
      const { cells, cellOrigin, faceCells } = hit.object.userData as { cells?: number[][]; cellOrigin?: number[]; faceCells?: Uint16Array };
      const local = faceCells?.[hit.faceIndex!];
      const tiled = hit.object.userData.tiled as { min: number[]; max: number[] } | undefined;
      const cell = tiled ? hit.point.toArray().map((n, axis) => Math.min(tiled.max[axis] - 1, Math.max(tiled.min[axis], Math.floor(n)))) : cells ? cells[hit.instanceId!] : [
        cellOrigin![0] + local! % CHUNK_SIZE,
        cellOrigin![1] + Math.floor(local! / CHUNK_SIZE ** 2),
        cellOrigin![2] + Math.floor(local! / CHUNK_SIZE) % CHUNK_SIZE,
      ];
      const normal = (this.markers.has(hit.object as THREE.InstancedMesh)
        ? hit.face!.normal.clone().applyQuaternion(this.camera.quaternion)
        : hit.face!.normal).toArray();
      const direction = normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
      const adjacent = cell.map((n, i) => n + (i === direction ? Math.sign(normal[i]) : 0));
      return { cell, place: adjacent };
    }
    const floor = this.raycaster.ray.intersectPlane(this.floor, new THREE.Vector3());
    if (!floor || floor.distanceTo(this.camera.position) > 350 && floor.distanceTo(this.controls.target) > this.viewDistance * 2) return null;
    const place = [Math.floor(floor.x), this.layer, Math.floor(floor.z)];
    return place.every(n => Math.abs(n) <= MAX_COORDINATE) ? { cell: null, place } : null;
  }

  get projection(): 'orthographic' | 'perspective' {
    return isOrthographic(this.camera) ? 'orthographic' : 'perspective';
  }

  setProjection(projection: string) {
    if (this.replaying) throw new Error('回放期间相机视角固定。');
    if (projection !== 'perspective' && projection !== 'orthographic') throw new Error('未知投影方式。');
    if (projection === this.projection) return;

    // Match the visible height at the orbit target when switching projection.
    const distance = this.viewDistance;
    const offset = this.camera.position.clone().sub(this.controls.target);
    const orthographic = projection === 'orthographic';
    this.camera = orthographic ? this.orthographicCamera : this.perspectiveCamera;
    this.camera.position.copy(this.controls.target).add(offset.setLength(distance));
    if (orthographic) this.camera.zoom = 1 / (distance * HALF_FOV_TANGENT);
    this.camera.updateProjectionMatrix();
    this.controls.object = this.camera;
    this.controls.update();
    this.invalidate();
  }

  rotateToPreset(preset: string) {
    if (this.replaying) throw new Error('回放期间相机视角固定。');
    const direction = presetDirection(preset);
    const distance = this.controls.getDistance();
    this.camera.position.copy(this.controls.target).addScaledVector(direction, distance);
    this.controls.update();
    this.invalidate();
  }

  frame(preset?: string, projection: string = preset === 'isometric' ? 'orthographic' : this.projection) {
    const eye = preset === undefined
      ? this.camera.position.clone().sub(this.controls.target).normalize()
      : presetDirection(preset);
    this.setProjection(projection);
    const bounds = this.build.bounds ?? { min: [-3, -1, -3], max: [3, 2, 3], size: [7, 4, 7] };
    const target = new THREE.Vector3(...bounds.min.map((n, i) => n + bounds.size[i] / 2));
    const right = Y_UP.clone().cross(eye).normalize();
    const up = eye.clone().cross(right);
    const aspect = this.perspectiveCamera.aspect;
    const orthographic = isOrthographic(this.camera);
    let distance = 3;
    let halfHeight = distance * HALF_FOV_TANGENT;
    for (const x of [bounds.min[0], bounds.max[0] + 1]) {
      for (const y of [bounds.min[1], bounds.max[1] + 1]) {
        for (const z of [bounds.min[2], bounds.max[2] + 1]) {
          const corner = new THREE.Vector3(x, y, z).sub(target);
          const widthFit = Math.abs(corner.dot(right)) / (aspect * 0.91);
          const heightFit = Math.abs(corner.dot(up)) / 0.83;
          const extent = Math.max(widthFit, heightFit);
          halfHeight = Math.max(halfHeight, extent);
          const requiredDistance = orthographic ? corner.length() + 1 : corner.dot(eye) + extent / HALF_FOV_TANGENT;
          distance = Math.max(distance, requiredDistance);
        }
      }
    }
    if (orthographic) {
      this.camera.zoom = 1 / halfHeight;
      this.camera.updateProjectionMatrix();
    }
    this.camera.position.copy(target).addScaledVector(eye, distance);
    this.controls.target.copy(target);
    this.controls.update();
    this.invalidate();
  }

  setCamera(position: unknown, target: unknown, projection: string = this.projection) {
    for (const vector of [position, target]) {
      if (!Array.isArray(vector) || vector.length !== 3 || vector.some(n => !Number.isFinite(n) || Math.abs(n) > 5_000_000)) throw new Error('相机需要有效的三维坐标。');
    }
    const camera = new THREE.Vector3(...(position as number[]));
    const lookAt = new THREE.Vector3(...(target as number[]));
    const distance = camera.distanceTo(lookAt);
    if (distance < MIN_CAMERA_DISTANCE) throw new Error('相机距离目标至少 0.75 格。');
    this.setProjection(projection);
    if (isOrthographic(this.camera)) {
      this.camera.zoom = 1 / (Math.min(distance, MAX_CAMERA_DISTANCE) * HALF_FOV_TANGENT);
      this.camera.updateProjectionMatrix();
    }
    this.camera.position.copy(camera);
    this.controls.target.copy(lookAt);
    this.controls.update();
    this.invalidate();
  }

  cameraInfo() {
    return {
      position: this.camera.position.toArray(), target: this.controls.target.toArray(), projection: this.projection,
      ...(isOrthographic(this.camera) ? { height: 2 / this.camera.zoom } : { fov: (this.camera as THREE.PerspectiveCamera).fov }),
    };
  }

  blockPreviewCamera(followCamera: boolean): THREE.PerspectiveCamera | THREE.OrthographicCamera {
    const camera = followCamera && isOrthographic(this.camera)
      ? new THREE.OrthographicCamera()
      : new THREE.PerspectiveCamera(FIELD_OF_VIEW, 1);
    if (followCamera) {
      camera.quaternion.copy(this.camera.quaternion);
    } else {
      camera.position.fromArray(VIEWS[DEFAULT_CAMERA_PRESET]);
      camera.lookAt(ZERO);
    }
    return camera;
  }

  async capture(maxWidth = 1440, { transparent = false }: { transparent?: boolean } = {}, maxEdge = 1920) {
    if (!Number.isInteger(maxWidth) || maxWidth < 256 || maxWidth > maxEdge) throw new Error(`截图宽度需要是 256 至 ${maxEdge} 的整数。`);
    await this.finishChunkUpdates();
    this.advanceTextures();
    if (transparent) return this.captureBuilding(maxWidth);
    this.hoverOutline.visible = false;
    this.render();
    const scale = Math.min(1, maxWidth / this.canvas.width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(this.canvas.width * scale));
    canvas.height = Math.max(1, Math.round(this.canvas.height * scale));
    const ctx = canvas.getContext('2d')!;
    const [w, h] = [canvas.width, canvas.height];
    const bg = ctx.createRadialGradient(w * 0.53, h * 0.44, 0, w * 0.5, h * 0.5, Math.hypot(w, h) * 0.62);
    bg.addColorStop(0, this.theme?.center ?? '#1f2125');
    bg.addColorStop(1, this.theme?.edge ?? '#0e0f11');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(this.canvas, 0, 0, w, h);
    this.invalidate();
    return { data: canvas.toDataURL('image/png').split(',')[1], width: w, height: h };
  }

  captureBuilding(maxEdge: number) {
    const { x: width, y: height } = this.renderer.getSize(new THREE.Vector2());
    const scale = maxEdge / Math.max(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    this.updateClippingPlanes();
    this.drawBuilding(canvas, this.camera);
    return { data: canvas.toDataURL('image/png').split(',')[1], width: canvas.width, height: canvas.height };
  }

  createReplayCapture(maxEdge: number) {
    const { x: width, y: height } = this.renderer.getSize(new THREE.Vector2());
    const evenEdge = maxEdge - maxEdge % 2;
    const scale = evenEdge / Math.max(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(2, 2 * Math.round(width * scale / 2));
    canvas.height = Math.max(2, 2 * Math.round(height * scale / 2));
    this.updateClippingPlanes();
    const camera = this.camera.clone();
    const start = performance.now();
    const draw = async (elapsed: number, signal: AbortSignal) => {
      await this.finishChunkUpdates();
      signal.throwIfAborted();
      this.advanceTextures(start + elapsed);
      this.drawBuilding(canvas, camera, '#202934');
    };
    return { canvas, draw };
  }

  drawBuilding(canvas: HTMLCanvasElement, camera: THREE.Camera, background?: string) {
    const { x: width, y: height } = this.renderer.getSize(new THREE.Vector2());
    const pixelRatio = this.renderer.getPixelRatio();
    // Render the building group directly to preserve alpha and exclude editor guides.
    this.renderer.setDrawingBufferSize(canvas.width, canvas.height, 1);
    for (const mesh of this.markers) mesh.visible = false;
    try {
      this.renderer.render(this.group, camera);
      const context = canvas.getContext('2d')!;
      if (background) {
        context.fillStyle = background;
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      context.drawImage(this.canvas, 0, 0);
    } finally {
      for (const mesh of this.markers) mesh.visible = true;
      this.renderer.setDrawingBufferSize(width, height, pixelRatio);
      this.invalidate();
    }
  }
}

/** 坐标轴字母的底色：由视口在主题变化时同步（--vp-label）。 */
let compassLabel = '#1a1c1f';

export function drawCompass(canvas: HTMLCanvasElement, quaternion: THREE.Quaternion, endpoints: Map<string, HTMLElement>, label = compassLabel) {
  compassLabel = label;
  const context = canvas.getContext('2d')!;
  const size = canvas.width;
  const center = size / 2;
  const axes: [string, string, string, THREE.Vector3][] = [
    ['right', 'X', '#e5534b', new THREE.Vector3(1, 0, 0)],
    ['top', 'Y', '#3fb27f', Y_UP.clone()],
    ['front', 'Z', '#4c8dff', new THREE.Vector3(0, 0, 1)],
  ];
  const inverse = quaternion.clone().invert();
  axes.forEach(([, , , vector]) => vector.applyQuaternion(inverse));
  axes.sort((a, b) => a[3].z - b[3].z);
  context.clearRect(0, 0, size, size);
  context.lineWidth = 2;
  for (const [index, [view, label, color, { x, y, z }]] of axes.entries()) {
    const dx = center + x * size * 0.34;
    const dy = center - y * size * 0.34;
    const endpoint = endpoints.get(view)!;
    endpoint.style.left = `${dx / size * 100}%`;
    endpoint.style.top = `${dy / size * 100}%`;
    endpoint.style.zIndex = String(index + 1);
    context.globalAlpha = z < -0.01 ? 0.54 : 1;
    context.strokeStyle = color;
    context.fillStyle = color;
    context.beginPath();
    context.moveTo(center, center);
    context.lineTo(dx, dy);
    context.stroke();
    context.beginPath();
    context.arc(dx, dy, 8, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = label;
    context.font = '600 10px "JetBrains Mono Variable", ui-monospace, monospace';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(label, dx, dy + 0.5);
  }
  context.globalAlpha = 1;
}
