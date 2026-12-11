import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { boxBetween, boundsOf, cellKey, MAX_COORDINATE } from '../core/scene.ts';
import type { Block, BlockState, Box, BuildScene, SceneChange } from '../core/scene.ts';
import { BlockSection, BlockStore, CHUNK_SIZE, chunkIndex, chunkOrigin } from '../core/block-store.ts';
import { applyTexture, buildGeometry, connectedModelFaces, faceMaterial, faceNeighbors, materialKey, modelOcclusion, tintFor } from './model-geometry.ts';
import type { MaterialSpec } from './model-geometry.ts';
import { connectFaces } from './connected-textures.ts';
import type { ConnectedPatch, FaceDirection } from './connected-textures.ts';
import { BlockTextureArrays, buildChunkMeshData, intersectChunkMeshData, mergeRegionMesh } from './chunk-mesh.ts';
import type { ChunkMergeEntry, ChunkMeshData, ChunkRayHit, TextureLayer, TexturePage } from './chunk-mesh.ts';
import { cubePattern, type CubePattern } from './weighted-cube.ts';
import { CARDINAL_SHADE, GreedyMesher } from './greedy-mesher.ts';
import type { GreedyFaceSpec } from './greedy-mesher.ts';
import { createTexturePlayer } from './texture-animation.ts';
import type { DecodedTexture, TexturePlayer } from './texture-animation.ts';
import { SectionPlane } from './section-plane.ts';
import type { SectionState } from './section-plane.ts';
import { sectionAngles } from './section-plane.ts';
import type { ModelPart, RenderCatalog } from './types.ts';
import type { BlockCatalog } from '../packs/resource-pack.ts';
import type { SitePlan } from '../bim/site-plan.ts';
import { sitePlanShape } from './site-plan-shapes.ts';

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
/** Minecraft 式的飞行键位：WASD/方向键沿视线水平方向移动，空格上升，Shift 下降。 */
const FLIGHT_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Space', 'ShiftLeft', 'ShiftRight',
]);
/** 飞行速度按当前视距缩放：拉得越远飞得越快，贴近看时保留一个下限。 */
const FLIGHT_SPEED = 0.5;
const FLIGHT_MIN_VIEW = 8;
const FPS_SAMPLE_MS = 500;
const DETAIL_REGION_SIZE = CHUNK_SIZE * 4;
const WIDE_REGION_SIZE = CHUNK_SIZE * 16;
const MAX_WIDE_BATCH_TRIANGLES_PER_SECTION = 256;
const ALL_FACES = (1 << faceNeighbors.length) - 1;
const DIR_NAMES: readonly FaceDirection[] = ['down', 'up', 'north', 'south', 'west', 'east'];
const CARDINAL_OFFSETS: readonly [number, number, number][] = [
  [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0],
];

function createOpaqueTable(size: number): Uint8Array {
  const table = new Uint8Array(size).fill(0xff);
  table[0] = 0;
  return table;
}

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
  section?: (state: SectionState) => void;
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
  translucentLayer?: TextureLayer | null;
}

/** Cached rendering metadata for one BlockState in the active catalog. */
interface StateRenderInfo {
  // Whether the occlusion mask is valid at every position. Layered variants can
  // have a static mask while still resolving their visible edge model per cell.
  static: boolean;
  pendingCube?: boolean;
  layeredMask?: number;
  parts: ModelPart[];
  surfaces: (ModelSurfaces | null)[];
  tint: THREE.Color;
  tintHex: string;
  opaqueMask: number;
  greedyFaces: (GreedyFaceSpec | null)[] | null;
  waitingSources: TextureSource[] | null;
}

/** One chunk's rendered representation: region-batched CPU meshes and/or direct Three.js meshes. */
interface ChunkView {
  batches: RegionBatch[];
  direct?: THREE.Group;
  textureSources: Set<TextureSource>;
}

interface RegionBatch {
  regionKey: string;
  meshes: ChunkMeshData[];
  bounds: THREE.Box3;
}

/** A spatial batch of chunks sharing a grid size. */
interface RenderRegion {
  origin: [number, number, number];
  chunks: Set<RegionBatch>;
  group: THREE.Group;
  bounds: THREE.Box3;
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

/** 点是否落在被藏起来的那一半里。 */
function sectionHidden(section: SectionPlane | undefined, point: THREE.Vector3 | [number, number, number]): boolean {
  if (!section?.state.enabled) return false;
  const vector = Array.isArray(point) ? new THREE.Vector3(point[0], point[1], point[2]) : point;
  return section.clipPlane.distanceToPoint(vector) < 0;
}

/** 正在拖动的剖切平面或手柄。 */
interface SectionDrag {
  kind: 'move' | 'rotate';
  id: number;
  x: number;
  y: number;
  moved: boolean;
  anchor: THREE.Vector3;
  start: THREE.Vector3;
  offset: number;
  /** 旋转时记下起手方向与当时的法线，转向是相对量，不会突然跳一下。 */
  startDir?: THREE.Vector3;
  startNormal?: THREE.Vector3;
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
  views = new Map<string, ChunkView>();
  models = new Map<string, (MaterialSpec & { geometry: THREE.BufferGeometry })[]>();
  renderRegions = new Map<string, RenderRegion>();
  dirtyRenderRegions = new Set<string>();
  tileRegions = new Map<string, { views: Set<THREE.Group>; group: THREE.Group; bounds: THREE.Box3 }>();
  dirtyTileRegions = new Set<string>();
  stateInfoCache = new WeakMap<BlockState, StateRenderInfo>();
  stateInfoById: (StateRenderInfo | undefined)[] = [];
  opaqueById = createOpaqueTable(64);
  greedyFaceIds = new Int32Array(64 * 6);
  stateInfoStore: BlockStore | null = null;
  greedyMesher = new GreedyMesher();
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
  pointerDirty = false;
  dragging = false;
  pointerStart: { id: number; button: number; x: number; y: number } | null = null;
  samplePointer: [number, number] | null = null;
  /** 当前按住的飞行键位，空格与 Shift 也在其中。 */
  flightKeys = new Set<string>();
  /** 剖切平面：把场景切成两半并藏起其中一半。 */
  section = new SectionPlane();
  /** 建筑材质共用的裁剪平面数组：为空时不裁剪。 */
  sectionPlanes: THREE.Plane[] = [];

  #fpsFrames = 0;
  #fpsSampleStart: number | null = null;
  #flightTime = 0;
  /** 建筑材质原本的渲染状态，剖切时临时改成双面。 */
  #materialState = new WeakMap<THREE.Material, { side: THREE.Side; forceSinglePass: boolean }>();
  /** 导出与回放时暂时关掉裁剪。 */
  #sectionSuspended = 0;
  /** 正在拖动的剖切平面或手柄。 */
  #sectionDrag: SectionDrag | null = null;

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
    // 建筑材质各自带裁剪平面，剖切时由材质自己决定裁不裁。
    this.renderer.localClippingEnabled = true;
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
    this.world.add(this.grid, this.group, this.sitePlanGroup, this.section.group, this.section.handles, this.hoverOutline, this.selectionOutline);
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
      if (!FLIGHT_KEYS.has(event.code) || !this.controls.enabled || this.replaying) return;
      // 飞行键位同时会触发浏览器的滚动与快捷键，先吃掉默认行为。
      event.preventDefault();
      if (!this.flightKeys.size) this.#flightTime = performance.now();
      this.flightKeys.add(event.code);
      this.requestFrame();
    });
    this.canvas.addEventListener('keyup', event => {
      if (!this.flightKeys.delete(event.code)) return;
      if (!this.flightKeys.size) this.#flightTime = 0;
    });
    this.canvas.addEventListener('blur', () => {
      this.flightKeys.clear();
      this.#flightTime = 0;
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
      this.dragSection(event);
      this.hoverSectionHandle(event);
      this.pointerDirty = true;
      this.requestFrame();
    });
    this.canvas.addEventListener('pointerleave', () => {
      this.samplePointer = null;
      this.pointerDirty = false;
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
      if (event.button === 0) this.beginSectionDrag(event);
    });
    this.canvas.addEventListener('pointerup', event => {
      const start = this.pointerStart;
      if (this.#sectionDrag?.id === event.pointerId) this.#sectionDrag = null;
      if (!start || start.id !== event.pointerId) return;
      this.pointerStart = null;
      if (start.button === event.button && Math.hypot(event.clientX - start.x, event.clientY - start.y) <= CLICK_TOLERANCE) {
        if (!this.pendingEdits.length && !this.chunkUpdates.size && !this.dirtyRenderRegions.size) this.callbacks.click?.(this.pick(event.clientX, event.clientY), event);
      }
    });
    this.canvas.addEventListener('pointercancel', event => {
      if (this.pointerStart?.id === event.pointerId) this.pointerStart = null;
      if (this.#sectionDrag?.id === event.pointerId) this.#sectionDrag = null;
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
      if (this.pendingEdits.length || this.chunkUpdates.size || this.dirtyRenderRegions.size) {
        this.processChunkUpdates();
        this.viewDirty = true;
      }
      if (this.applyFlight(now)) this.viewDirty = true;
      const changed = this.advanceTextures(now);
      if ((this.viewDirty || this.pointerDirty) && this.samplePointer && !this.dragging &&
        !this.pendingEdits.length && !this.chunkUpdates.size && !this.dirtyRenderRegions.size) {
        this.pointerDirty = false;
        this.callbacks.hover?.(this.pick(...this.samplePointer));
      }
      if (this.viewDirty) {
        this.viewDirty = false;
        this.render();
      } else if (changed) {
        this.renderer.render(this.world, this.camera);
      }
      if (this.callbacks.fps) this.#sampleFps(now);
      if (this.animatedTextures.size || this.pendingEdits.length || this.chunkUpdates.size || this.dirtyRenderRegions.size || this.callbacks.fps || this.flightKeys.size) this.requestFrame();
    });
  }

  /** Minecraft 式的三维移动：按帧把镜头挪到新的位置，返回是否发生了位移。 */
  applyFlight(now: number): boolean {
    if (!this.flightKeys.size) return false;
    if (!this.controls.enabled || this.replaying) {
      this.flightKeys.clear();
      this.#flightTime = 0;
      return false;
    }
    const last = this.#flightTime || now;
    this.#flightTime = now;
    const dt = Math.min((now - last) / 1000, 0.05);
    if (dt <= 0) return false;

    let forward = 0, strafe = 0, lift = 0;
    for (const code of this.flightKeys) {
      if (code === 'KeyW' || code === 'ArrowUp') forward++;
      else if (code === 'KeyS' || code === 'ArrowDown') forward--;
      else if (code === 'KeyD' || code === 'ArrowRight') strafe++;
      else if (code === 'KeyA' || code === 'ArrowLeft') strafe--;
      else if (code === 'Space') lift++;
      else if (code === 'ShiftLeft' || code === 'ShiftRight') lift--;
    }
    if (!forward && !strafe && !lift) return false;

    // Minecraft 里前后左右只跟偏航角有关，俯仰不影响前进方向。
    const heading = this.flightHeading();
    const right = heading.clone().cross(Y_UP);
    const speed = Math.max(this.viewDistance, FLIGHT_MIN_VIEW) * FLIGHT_SPEED;
    const delta = heading.multiplyScalar(forward).addScaledVector(right, strafe);
    delta.y += lift;
    delta.multiplyScalar(speed * dt);
    // 镜头与注视点一起平移，视线方向保持不变，像 Minecraft 那样推着世界走。
    this.camera.position.add(delta);
    this.controls.target.add(delta);
    this.controls.update();
    return true;
  }

  /** 镜头朝向在水平面上的方向：俯视时朝向落在屏幕上方，视角越平越接近视线方向。 */
  flightHeading(): THREE.Vector3 {
    const forward = new THREE.Vector3();
    this.camera.getWorldDirection(forward);
    const up = Y_UP.clone().applyQuaternion(this.camera.quaternion);
    const cosPitch = up.dot(Y_UP);
    const sinPitch = -forward.dot(Y_UP);
    const heading = forward.multiplyScalar(cosPitch).addScaledVector(up, sinPitch);
    if (heading.lengthSq() < 1e-6) heading.set(0, 0, -1);
    else heading.normalize();
    return heading;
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
    for (const { texture, player, layer, translucentLayer } of this.animatedTextures) {
      if (player!.update(tick)) {
        if (texture.image) texture.needsUpdate = true;
        if (layer) this.textureArrays.update(layer, player!.pixels);
        if (translucentLayer) this.textureArrays.update(translucentLayer, player!.pixels);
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
    this.section.updateView(this.controls.target, distance);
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
    this.greedyMesher.clearSpecs();
    this.invalidateStateCache();
    this.models.clear();
    this.modelSurfaces.clear();
    this.materials.clear();
    this.textures.clear();
    for (const key of this.chunks.sectionKeys()) this.chunkUpdates.add(key);
    this.invalidate();
  }

  invalidateStateCache() {
    this.stateInfoCache = new WeakMap();
    this.stateInfoById.length = 0;
    this.opaqueById.fill(0xff);
    this.opaqueById[0] = 0;
    this.greedyFaceIds.fill(0);
    this.stateInfoStore = null;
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
    const needDiagonals = Boolean(this.catalog.connectedSheets.size || this.catalog.hasFluidTextures);
    let ops = 0;
    if (sections) for (const key of sections.keys()) {
      const first = key.indexOf(',');
      const second = key.indexOf(',', first + 1);
      const cx = Number(key.slice(0, first));
      const cy = Number(key.slice(first + 1, second));
      const cz = Number(key.slice(second + 1));
      if (this.chunks.hasSection(key) || this.views.has(key)) dirty.add(key);
      if (needDiagonals) {
        for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const neighbor = `${cx + dx},${cy + dy},${cz + dz}`;
          if (this.chunks.hasSection(neighbor) || this.views.has(neighbor)) dirty.add(neighbor);
        }
      } else {
        for (let i = 0; i < 6; i++) {
          const [dx, dy, dz] = CARDINAL_OFFSETS[i];
          const neighbor = `${cx + dx},${cy + dy},${cz + dz}`;
          if (this.chunks.hasSection(neighbor) || this.views.has(neighbor)) dirty.add(neighbor);
        }
      }
      if ((++ops & 63) === 0) yield;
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
      if ((++ops & 63) === 0) yield;
    }
  }

  processChunkUpdates() {
    const deadline = performance.now() + 8;
    let steps = 0;
    while (this.pendingEdits.length) {
      if (this.pendingEdits[0].next().done) this.pendingEdits.shift();
      if (++steps % 16 === 0 && performance.now() >= deadline) return;
    }
    for (const key of this.chunkUpdates) {
      this.rebuildChunk(key);
      if (performance.now() >= deadline) break;
    }
    if (this.dirtyRenderRegions?.size) {
      for (const key of this.dirtyRenderRegions) {
        this.updateRenderRegion(key);
        if (performance.now() >= deadline) break;
      }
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
    for (const region of this.renderRegions.values()) this.disposeRenderRegionGroup(region.group);
    this.renderRegions.clear();
    this.dirtyRenderRegions.clear();
    this.tileRegions.clear();
    this.dirtyTileRegions.clear();
    for (const source of this.textures.values()) source.waitingChunks?.clear();
  }

  disposeView(view: ChunkView) {
    for (const source of view.textureSources) {
      if (--source.users === 0) this.animatedTextures.delete(source);
    }
    if (view.direct) {
      for (const mesh of view.direct.children as THREE.InstancedMesh[]) {
        this.markers.delete(mesh);
        if (mesh.userData.ownsGeometry) mesh.geometry.dispose();
        if (mesh.isInstancedMesh) mesh.dispose();
      }
      this.group.remove(view.direct);
    }
    for (const batch of view.batches) {
      const region = this.renderRegions.get(batch.regionKey);
      if (region) {
        region.chunks.delete(batch);
        this.dirtyRenderRegions.add(batch.regionKey);
      }
    }
  }

  disposeRenderRegionGroup(group: THREE.Group) {
    this.group.remove(group);
    for (const mesh of group.children as THREE.Mesh[]) {
      mesh.geometry.dispose();
    }
    group.clear();
  }

  updateRenderRegion(key: string) {
    this.dirtyRenderRegions.delete(key);
    const region = this.renderRegions.get(key);
    if (!region) return;
    this.disposeRenderRegionGroup(region.group);
    if (!region.chunks.size) {
      this.renderRegions.delete(key);
      return;
    }
    const byMaterial = new Map<THREE.Material, ChunkMeshData[]>();
    region.bounds.makeEmpty();
    for (const chunk of region.chunks) {
      region.bounds.union(chunk.bounds);
      for (let i = 0; i < chunk.meshes.length; i++) {
        const data = chunk.meshes[i];
        let list = byMaterial.get(data.material);
        if (!list) byMaterial.set(data.material, list = []);
        list.push(data);
      }
    }
    for (const [material, list] of byMaterial) {
      region.group.add(mergeRegionMesh(list, material, region.origin));
    }
    this.group.add(region.group);
  }

  rebuild(blocks = this.build.blocks) {
    this.clearViews();
    this.pendingEdits.length = 0;
    this.chunks = blocks;
    if (this.stateInfoStore !== blocks) {
      this.stateInfoById.length = 0;
      this.opaqueById.fill(0xff);
      this.opaqueById[0] = 0;
      this.greedyFaceIds.fill(0);
      this.stateInfoStore = blocks;
    }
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

  private textureArrayLayer(source: TextureSource, translucent: boolean): TextureLayer | null {
    if (!source.image) return null;
    let layer: TextureLayer | null;
    if (translucent) {
      if (source.translucentLayer === undefined) {
        source.translucentLayer = this.textureArrays.add(
          source.player?.image ?? source.image.image,
          source.texture.generateMipmaps,
          source.player?.pixels,
          true,
        );
      }
      layer = source.translucentLayer;
    } else {
      if (source.layer === undefined) {
        source.layer = this.textureArrays.add(
          source.player?.image ?? source.image.image,
          source.texture.generateMipmaps,
          source.player?.pixels,
          false,
          source.image.opaque,
        );
      }
      layer = source.layer;
    }
    // 图集页是新建的，剖切平面要补挂到它的材质上。
    if (layer) {
      this.applySectionMaterial(layer.page.material, this.section.state.enabled && !this.#sectionSuspended);
      this.applySectionMaterial(layer.page.tiledMaterial, this.section.state.enabled && !this.#sectionSuspended);
    }
    return layer;
  }

  private resolveCubePattern(pattern: CubePattern, info: StateRenderInfo, key: string) {
    const sources = pattern.faces.map(face => this.textureSource(face.texture));
    const pending = sources.filter(source => !source.image);
    if (pending.length) {
      for (const source of pending) source.waitingChunks?.add(key);
      info.waitingSources = [...new Set([...(info.waitingSources ?? []), ...pending])];
      info.pendingCube = true;
      return;
    }
    if (sources.some(source => !source.opaque)) return;
    const layers = sources.map(source => this.textureArrayLayer(source, false));
    if (layers.some(layer => !layer)) return;
    info.opaqueMask = ALL_FACES;
    info.layeredMask = pattern.layeredMask;
    info.static = true;
    // Keep faces on one material when they share a sprite with a rotated face.
    const rotatedTextures = new Set<string>();
    for (const [dir, face] of pattern.faces.entries()) {
      if (pattern.layeredMask & (1 << dir)) continue;
      if (pattern.variants.some(v => (v.flips >> (3 * dir)) & 7)) rotatedTextures.add(face.texture);
    }
    // Keep a complete cube in one draw when its different textures occupy the same page.
    const first = layers[0]!;
    const batchFaces = !pattern.layeredMask && rotatedTextures.size > 0 && layers.every(layer => layer!.page === first.page);
    const byFace = batchFaces ? layers.map(layer => layer!.index) : undefined;
    const cubePage = byFace ? this.textureArrays.weightedPage(first, pattern, byFace) : null;
    info.greedyFaces = pattern.faces.map(({ texture, tinted }, dir) => {
      if (pattern.layeredMask & (1 << dir)) return null;
      const layer = layers[dir]!;
      const oriented = Boolean(cubePage) || rotatedTextures.has(texture);
      const page = cubePage ?? (oriented ? this.textureArrays.weightedPage(layer, pattern) : layer.page);
      if (oriented) this.applySectionMaterial(page.material, this.section.state.enabled && !this.#sectionSuspended);
      const light = CARDINAL_SHADE[dir];
      return this.greedyMesher.getSpec(page, oriented ? dir : layer.index,
        light * (tinted ? info.tint.r : 1), light * (tinted ? info.tint.g : 1), light * (tinted ? info.tint.b : 1), sources[dir]);
    });
  }

  private getStateInfo(state: BlockState, chunkKey: string): StateRenderInfo {
    let info = this.stateInfoCache.get(state);
    if (info) {
      if (info.waitingSources) {
        for (let i = 0; i < info.waitingSources.length; i++) {
          info.waitingSources[i].waitingChunks?.add(chunkKey);
        }
      }
      return info;
    }
    const parts = this.catalog.staticParts(state);
    const tint = tintFor(state.name);
    const tintHex = tint.getHexString();
    if (parts === null) {
      info = { static: false, parts: [], surfaces: [], tint, tintHex, opaqueMask: 0, greedyFaces: null, waitingSources: null };
      const pattern = this.catalog.weightedCube(state);
      if (pattern) this.resolveCubePattern(pattern, info, chunkKey);
      this.stateInfoCache.set(state, info);
      return info;
    }
    const surfaces = parts.map(part => this.surfacesFor(part));
    let opaqueMask = 0;
    let waitingSources: TextureSource[] | null = null;
    const addWaiting = (source: TextureSource) => {
      source.waitingChunks?.add(chunkKey);
      if (!waitingSources) waitingSources = [source];
      else if (!waitingSources.includes(source)) waitingSources.push(source);
    };
    for (let i = 0; i < surfaces.length; i++) {
      const s = surfaces[i];
      if (!s) continue;
      for (const { mask: coveredFaces, textures } of s.occluders) {
        let opaque = true;
        for (const texture of textures) {
          if (!this.catalog.textures.has(texture)) continue;
          const source = this.textureSource(texture);
          if (!source.image) {
            opaque = false;
            addWaiting(source);
          } else if (!source.opaque) {
            opaque = false;
          }
        }
        if (opaque) opaqueMask |= coveredFaces;
      }
    }

    let pendingCube = false;
    let greedyFaces: (GreedyFaceSpec | null)[] | null = null;
    if (parts.length === 1) {
      const part = parts[0];
      const surf = surfaces[0];
      const element = part.model?.elements.length === 1 ? part.model.elements[0] : undefined;
      if (
        element && !part.fluid && !part.marker && !part.x && !part.y && !part.z &&
        surf && !surf.connected.length && surf.cullMask === ALL_FACES && !surf.hasUnculledFaces &&
        !element.rotation &&
        Array.isArray(element.from) && element.from[0] === 0 && element.from[1] === 0 && element.from[2] === 0 &&
        Array.isArray(element.to) && element.to[0] === 16 && element.to[1] === 16 && element.to[2] === 16
      ) {
        const specs: (GreedyFaceSpec | null)[] = new Array(6).fill(null);
        let eligible = true;
        let pendingFaces = 0;
        const emission = Number.isFinite(element.light_emission) ? Math.min(element.light_emission!, 15) / 15 : 0;
        const unshaded = element.shade === false;
        for (let d = 0; d < 6; d++) {
          const dir = DIR_NAMES[d];
          const face = element.faces?.[dir];
          if (!face || (!part.placeholder && face.cullface !== dir)) { eligible = false; break; }
          if (face.rotation && face.rotation % 360 !== 0) { eligible = false; break; }
          if (face.uv !== undefined && (face.uv[0] !== 0 || face.uv[1] !== 0 || face.uv[2] !== 16 || face.uv[3] !== 16)) {
            eligible = false; break;
          }
          const resolved = faceMaterial(this.catalog, part.model!, face);
          const source = this.textureSource(resolved.texture);
          if (!source.image) {
            addWaiting(source);
            pendingFaces++;
            eligible = false;
            continue;
          }
          const translucent = Boolean(resolved.forceTranslucent || source.image.translucent);
          const layer = this.textureArrayLayer(source, translucent);
          if (!layer) { eligible = false; break; }
          const light = unshaded ? 1 : Math.max(CARDINAL_SHADE[d], emission);
          const tinted = typeof resolved.texture === 'string' && Number.isInteger(face.tintindex) && face.tintindex! >= 0;
          const r = (tinted ? tint.r : 1) * light;
          const g = (tinted ? tint.g : 1) * light;
          const b = (tinted ? tint.b : 1) * light;
          specs[d] = this.greedyMesher.getSpec(layer.page, layer.index, r, g, b, source);
        }
        pendingCube = pendingFaces === 6;
        if (eligible) greedyFaces = specs;
      }
    }

    info = { static: true, pendingCube, parts, surfaces, tint, tintHex, opaqueMask, greedyFaces, waitingSources };
    if (!greedyFaces && parts.length === 1 && !pendingCube) {
      const [part] = parts;
      if (part.model && part.model.elements.length > 1 && !part.fluid && !part.marker && !part.x && !part.y && !part.z && !part.uvlock) {
        const pattern = cubePattern(this.catalog, [{ model: part.model, turns: 0, weight: 1 }]);
        if (pattern) this.resolveCubePattern(pattern, info, chunkKey);
      }
    }
    this.stateInfoCache.set(state, info);
    return info;
  }

  private getStateInfoById(id: number, chunkKey: string): StateRenderInfo {
    if (this.stateInfoStore !== this.chunks) {
      this.stateInfoById.length = 0;
      this.opaqueById.fill(0xff);
      this.opaqueById[0] = 0;
      this.greedyFaceIds.fill(0);
      this.stateInfoStore = this.chunks;
    }
    let info = this.stateInfoById[id];
    if (info) {
      if (info.waitingSources) {
        for (let i = 0; i < info.waitingSources.length; i++) {
          info.waitingSources[i].waitingChunks?.add(chunkKey);
        }
      }
      return info;
    }
    info = this.getStateInfo(this.chunks.stateById(id), chunkKey);
    this.stateInfoById[id] = info;
    if (id >= this.opaqueById.length) {
      let cap = this.opaqueById.length;
      while (cap <= id) cap *= 2;
      const nextOpaque = new Uint8Array(cap).fill(0xff);
      nextOpaque.set(this.opaqueById);
      nextOpaque[0] = 0;
      this.opaqueById = nextOpaque;
      const nextGreedy = new Int32Array(cap * 6);
      nextGreedy.set(this.greedyFaceIds);
      this.greedyFaceIds = nextGreedy;
    }
    this.opaqueById[id] = info.static ? info.opaqueMask : 0x80;
    const gBase = id * 6;
    if (info.greedyFaces && !info.layeredMask) {
      for (let d = 0; d < 6; d++) this.greedyFaceIds[gBase + d] = info.greedyFaces[d]!.id;
    } else {
      this.greedyFaceIds[gBase] = 0;
    }
    return info;
  }

  private tryUniformCuboid(
    key: string,
    origin: [number, number, number],
    cx: number, cy: number, cz: number,
    cuboid: NonNullable<ReturnType<BlockStore['cuboid']>>,
    info: StateRenderInfo,
    neighbors: (BlockSection | undefined)[],
  ): ChunkMeshData[] | null | undefined {
    const greedyFaces = info.greedyFaces;
    if (!greedyFaces) return undefined;
    const { min, max } = cuboid;
    const lx0 = min[0] - origin[0], ly0 = min[1] - origin[1], lz0 = min[2] - origin[2];
    const lx1 = max[0] - origin[0], ly1 = max[1] - origin[1], lz1 = max[2] - origin[2];
    let hidden = 0;
    for (let d = 0; d < 6; d++) {
      const bit = 1 << d;
      const opposite = 1 << (d ^ 1);
      const onBoundary =
        d === 0 ? ly0 === 0 :
        d === 1 ? ly1 === CHUNK_SIZE :
        d === 2 ? lz0 === 0 :
        d === 3 ? lz1 === CHUNK_SIZE :
        d === 4 ? lx0 === 0 : lx1 === CHUNK_SIZE;
      if (!onBoundary) continue;
      const nSec = neighbors[d];
      if (!nSec) continue;
      if (nSec.uniform && !nSec.entities?.size) {
        const nInfo = this.getStateInfoById(nSec.uniform, key);
        if (nInfo.static && (nInfo.opaqueMask & opposite)) hidden |= bit;
        continue;
      }
      if (nSec.cuboid && !nSec.entities?.size) {
        const [dx, dy, dz] = CARDINAL_OFFSETS[d];
        const nOrigin: [number, number, number] = [(cx + dx) * CHUNK_SIZE, (cy + dy) * CHUNK_SIZE, (cz + dz) * CHUNK_SIZE];
        const other = this.chunks.cuboid(`${cx + dx},${cy + dy},${cz + dz}`, nOrigin, nSec)!;
        const axis = d < 2 ? 1 : d < 4 ? 2 : 0;
        const positive = (d & 1) === 1;
        const plane = positive ? max[axis] : min[axis];
        if ((positive ? other.min : other.max)[axis] !== plane) continue;
        if (min.some((n, i) => i !== axis && (other.max[i] <= n || max[i] <= other.min[i]))) continue;
        const nInfo = this.getStateInfoById(nSec.cuboid.id, key);
        if (min.some((n, i) => i !== axis && (n < other.min[i] || max[i] > other.max[i])) || !nInfo.static || !(nInfo.opaqueMask & opposite)) {
          return undefined;
        }
        hidden |= bit;
        continue;
      }
      // Check touching slice of non-uniform neighbor section: if all opaque -> hidden, if none opaque -> visible.
      let opaqueCount = 0;
      let totalCount = 0;
      const nHasEntities = Boolean(nSec.entities?.size);
      if (d < 2) {
        const ny = d === 0 ? 15 : 0;
        const yOff = ny << 8;
        for (let z = lz0; z < lz1; z++) {
          const yzOff = yOff + (z << 4);
          for (let x = lx0; x < lx1; x++) {
            totalCount++;
            const idx = yzOff + x;
            const nid = nSec.id(idx);
            if (!nid) continue;
            if (nHasEntities && nSec.entities!.has(idx)) return undefined;
            const nInfo = this.getStateInfoById(nid, key);
            if (!nInfo.static) return undefined;
            if (nInfo.opaqueMask & opposite) opaqueCount++;
          }
        }
      } else if (d < 4) {
        const nz = d === 2 ? 15 : 0;
        const zOff = nz << 4;
        for (let y = ly0; y < ly1; y++) {
          const yzOff = (y << 8) + zOff;
          for (let x = lx0; x < lx1; x++) {
            totalCount++;
            const idx = yzOff + x;
            const nid = nSec.id(idx);
            if (!nid) continue;
            if (nHasEntities && nSec.entities!.has(idx)) return undefined;
            const nInfo = this.getStateInfoById(nid, key);
            if (!nInfo.static) return undefined;
            if (nInfo.opaqueMask & opposite) opaqueCount++;
          }
        }
      } else {
        const nx = d === 4 ? 15 : 0;
        for (let y = ly0; y < ly1; y++) {
          const yOff = y << 8;
          for (let z = lz0; z < lz1; z++) {
            totalCount++;
            const idx = yOff + (z << 4) + nx;
            const nid = nSec.id(idx);
            if (!nid) continue;
            if (nHasEntities && nSec.entities!.has(idx)) return undefined;
            const nInfo = this.getStateInfoById(nid, key);
            if (!nInfo.static) return undefined;
            if (nInfo.opaqueMask & opposite) opaqueCount++;
          }
        }
      }
      if (opaqueCount === totalCount) hidden |= bit;
      else if (opaqueCount > 0) return undefined;
    }
    if (hidden === ALL_FACES) return null;
    if (info.layeredMask && (info.layeredMask & ~hidden)) return undefined;
    return this.greedyMesher.emitCuboid(origin, lx0, ly0, lz0, lx1, ly1, lz1, hidden, greedyFaces);
  }

  rebuildChunk(key: string) {
    this.chunkUpdates.delete(key);
    const old = this.views.get(key);
    if (old) { this.disposeView(old); this.views.delete(key); }
    const section = this.chunks.section(key);
    if (!section) return;
    const first = key.indexOf(',');
    const second = key.indexOf(',', first + 1);
    const cx = Number(key.slice(0, first));
    const cy = Number(key.slice(first + 1, second));
    const cz = Number(key.slice(second + 1));
    const ox = cx * CHUNK_SIZE, oy = cy * CHUNK_SIZE, oz = cz * CHUNK_SIZE;
    const origin: [number, number, number] = [ox, oy, oz];

    const secDown = this.chunks.section(`${cx},${cy - 1},${cz}`);
    const secUp = this.chunks.section(`${cx},${cy + 1},${cz}`);
    const secNorth = this.chunks.section(`${cx},${cy},${cz - 1}`);
    const secSouth = this.chunks.section(`${cx},${cy},${cz + 1}`);
    const secWest = this.chunks.section(`${cx - 1},${cy},${cz}`);
    const secEast = this.chunks.section(`${cx + 1},${cy},${cz}`);
    const neighborSecs = [secDown, secUp, secNorth, secSouth, secWest, secEast];

    // Fast path for uniform or cuboid sections (emits 0..6 quads directly into render region).
    const cuboid = this.chunks.cuboid(key, origin, section);
    if (cuboid) {
      const info = this.getStateInfo(cuboid.state, key);
      if (info.pendingCube) return;
      const uniformMeshes = this.tryUniformCuboid(key, origin, cx, cy, cz, cuboid, info, neighborSecs);
      if (uniformMeshes !== undefined) {
        if (uniformMeshes && uniformMeshes.length) this.attachChunkView(key, origin, uniformMeshes, null, false);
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
    const blockAt = (x: number, y: number, z: number) => {
      const sameChunk = x >= ox && x < ox + CHUNK_SIZE && y >= oy && y < oy + CHUNK_SIZE && z >= oz && z < oz + CHUNK_SIZE;
      return this.chunks.at(x, y, z, sameChunk ? section : undefined);
    };
    let blockParts: Map<string, ModelPart[]> | null = null;
    const partsFor = (block: Block) => {
      if (!blockParts) blockParts = new Map();
      const id = cellKey(block.pos);
      const cached = blockParts.get(id);
      if (cached) return cached;
      const { state, pos, blockEntity } = block;
      const parts = this.catalog.parts(state, pos, blockEntity, blockAt);
      blockParts.set(id, parts);
      return parts;
    };
    let partMasks: Map<string | undefined, number> | null = null;
    let blockMasks: Map<string, number> | null = null;
    const dynamicOpaqueFaces = (block: Block | undefined) => {
      if (!block) return 0;
      if (!blockMasks) blockMasks = new Map();
      const id = cellKey(block.pos);
      const cached = blockMasks.get(id);
      if (cached !== undefined) return cached;
      if (!partMasks) partMasks = new Map();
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

    const denseCells = section.cells && !(section.cells instanceof Map) ? section.cells : null;
    const mapCells = section.cells instanceof Map ? section.cells : null;
    const hasEntities = Boolean(section.entities?.size);
    const entities = section.entities;
    const mesher = this.greedyMesher;

    const neighborOpaque = (lx: number, ly: number, lz: number, idx: number, dir: number): number => {
      let nSec: BlockSection | undefined;
      let nIdx: number;
      if (dir === 0) {
        if (ly > 0) { nSec = section; nIdx = idx - 256; }
        else { nSec = secDown; nIdx = idx + 3840; }
      } else if (dir === 1) {
        if (ly < 15) { nSec = section; nIdx = idx + 256; }
        else { nSec = secUp; nIdx = idx - 3840; }
      } else if (dir === 2) {
        if (lz > 0) { nSec = section; nIdx = idx - 16; }
        else { nSec = secNorth; nIdx = idx + 240; }
      } else if (dir === 3) {
        if (lz < 15) { nSec = section; nIdx = idx + 16; }
        else { nSec = secSouth; nIdx = idx - 240; }
      } else if (dir === 4) {
        if (lx > 0) { nSec = section; nIdx = idx - 1; }
        else { nSec = secWest; nIdx = idx + 15; }
      } else {
        if (lx < 15) { nSec = section; nIdx = idx + 1; }
        else { nSec = secEast; nIdx = idx - 15; }
      }
      if (!nSec) return 0;
      const nid = nSec === section && denseCells ? denseCells[nIdx] : nSec.id(nIdx);
      if (nid === 0) return 0;
      if (!nSec.entities?.has(nIdx)) {
        const nInfo = this.getStateInfoById(nid, key);
        if (nInfo.static) return nInfo.opaqueMask;
      }
      const [dx, dy, dz] = CARDINAL_OFFSETS[dir];
      return dynamicOpaqueFaces(blockAt(ox + lx + dx, oy + ly + dy, oz + lz + dz));
    };

    const emitCell = (idx: number, id: number) => {
      const lx = idx & 15;
      const ly = idx >> 8;
      const lz = (idx >> 4) & 15;
      const entity = hasEntities ? entities!.get(idx) : undefined;
      const info = this.getStateInfoById(id, key);
      if (!entity && info.pendingCube) return;

      // Fast path: full-cube greedy-meshed block without block entity.
      let checked = 0;
      let hidden = 0;
      if (!entity && info.greedyFaces && info.layeredMask) {
        let visible = 0;
        for (let d = 0; d < 6; d++) {
          if (neighborOpaque(lx, ly, lz, idx, d) & (1 << (d ^ 1))) continue;
          const face = info.greedyFaces[d];
          if (face) mesher.addFace(d, lx, ly, lz, face.id);
          else visible |= 1 << d;
        }
        if (!visible) return;
        // Draw the remaining visible layers together, in their original model order.
        checked = ALL_FACES;
        hidden = ALL_FACES ^ visible;
      } else if (!entity && info.greedyFaces) {
        const faces = info.greedyFaces;
        if ((neighborOpaque(lx, ly, lz, idx, 0) & 2) === 0) mesher.addFace(0, lx, ly, lz, faces[0]!.id);
        if ((neighborOpaque(lx, ly, lz, idx, 1) & 1) === 0) mesher.addFace(1, lx, ly, lz, faces[1]!.id);
        if ((neighborOpaque(lx, ly, lz, idx, 2) & 8) === 0) mesher.addFace(2, lx, ly, lz, faces[2]!.id);
        if ((neighborOpaque(lx, ly, lz, idx, 3) & 4) === 0) mesher.addFace(3, lx, ly, lz, faces[3]!.id);
        if ((neighborOpaque(lx, ly, lz, idx, 4) & 32) === 0) mesher.addFace(4, lx, ly, lz, faces[4]!.id);
        if ((neighborOpaque(lx, ly, lz, idx, 5) & 16) === 0) mesher.addFace(5, lx, ly, lz, faces[5]!.id);
        return;
      }

      const x = ox + lx, y = oy + ly, z = oz + lz;
      const state = this.chunks.stateById(id);
      let parts: ModelPart[];
      let surfacesList: (ModelSurfaces | null)[] | null = null;
      if (!entity && info.parts.length) {
        parts = info.parts;
        surfacesList = info.surfaces;
      } else {
        const block: Block = entity ? { pos: [x, y, z], state, blockEntity: entity } : { pos: [x, y, z], state };
        parts = partsFor(block);
      }
      let pos: number[] | null = null;
      for (let pi = 0; pi < parts.length; pi++) {
        const part = parts[pi];
        const surfaces = surfacesList ? surfacesList[pi] : this.surfacesFor(part);
        const cullMask = surfaces?.cullMask ?? 0;
        const unchecked = cullMask & ~checked;
        if (unchecked) {
          for (let d = 0; d < 6; d++) {
            const bit = 1 << d;
            if ((unchecked & bit) && (neighborOpaque(lx, ly, lz, idx, d) & (1 << (d ^ 1)))) hidden |= bit;
          }
          checked |= unchecked;
        }
        const hiddenMask = hidden & cullMask;
        if (hiddenMask && hiddenMask === cullMask && !surfaces!.hasUnculledFaces) continue;
        if (!pos) pos = [x, y, z];
        const connection = surfaces?.connected.length ? connectFaces(surfaces.connected, state,
          this.catalog.blocks.get(state.name)?.state.properties, pos, blockAt) : null;
        const batchId = `${part.key}|${info.tintHex}|${hiddenMask}${connection ? '|' + connection.key : ''}`;
        let batch = batches.get(batchId);
        if (!batch) {
          batch = { part, tint: info.tint, connection, hiddenMask, surfaces, cells: [] };
          batches.set(batchId, batch);
        }
        batch.cells.push(pos);
      }
    };

    if (denseCells) {
      const occupiedLayers = section.occupiedLayers;
      if (this.stateInfoStore !== this.chunks) {
        this.stateInfoById.length = 0;
        this.opaqueById.fill(0xff);
        this.opaqueById[0] = 0;
        this.greedyFaceIds.fill(0);
        this.stateInfoStore = this.chunks;
      }
      if (!hasEntities) {
        const m0 = mesher.masks[0], m1 = mesher.masks[1], m2 = mesher.masks[2];
        const m3 = mesher.masks[3], m4 = mesher.masks[4], m5 = mesher.masks[5];
        const sBits = mesher.sliceBits;
        let opaque = this.opaqueById;
        let gIds = this.greedyFaceIds;
        const fastOpaque = (nid: number, x: number, y: number, z: number): number => {
          if (nid === 0) return 0;
          let om = nid < opaque.length ? opaque[nid] : 0xff;
          if (om === 0xff) {
            this.getStateInfoById(nid, key);
            opaque = this.opaqueById;
            gIds = this.greedyFaceIds;
            om = opaque[nid];
          }
          return om === 0x80 ? dynamicOpaqueFaces(blockAt(x, y, z)) : om;
        };
        // Fast interior loop: lx, ly, lz in 1..14 (2744 cells) with zero boundary checks.
        for (let ly = 1; ly < 15; ly++) {
          if (!(occupiedLayers & (1 << ly))) continue;
          const yOff = ly << 8;
          const yBit = 1 << ly;
          for (let lz = 1; lz < 15; lz++) {
            const yzOff = yOff + (lz << 4);
            const zBit = 1 << lz;
            for (let lx = 1; lx < 15; lx++) {
              const idx = yzOff + lx;
              const id = denseCells[idx];
              if (id === 0) continue;
              let om = id < opaque.length ? opaque[id] : 0xff;
              if (om === 0xff) {
                this.getStateInfoById(id, key);
                opaque = this.opaqueById;
                gIds = this.greedyFaceIds;
                om = opaque[id];
              }
              const gBase = id * 6;
              const f0 = gIds[gBase];
              if (f0 !== 0) {
                const nDown = denseCells[idx - 256];
                const omDown = nDown < opaque.length ? opaque[nDown] : 0xff;
                if (((omDown < 0x80 ? omDown : fastOpaque(nDown, ox + lx, oy + ly - 1, oz + lz)) & 2) === 0) {
                  m0[yOff + (lz << 4) + lx] = f0;
                  sBits[0] |= yBit;
                }
                const nUp = denseCells[idx + 256];
                const omUp = nUp < opaque.length ? opaque[nUp] : 0xff;
                if (((omUp < 0x80 ? omUp : fastOpaque(nUp, ox + lx, oy + ly + 1, oz + lz)) & 1) === 0) {
                  m1[yOff + (lz << 4) + lx] = gIds[gBase + 1];
                  sBits[1] |= yBit;
                }
                const nNorth = denseCells[idx - 16];
                const omNorth = nNorth < opaque.length ? opaque[nNorth] : 0xff;
                if (((omNorth < 0x80 ? omNorth : fastOpaque(nNorth, ox + lx, oy + ly, oz + lz - 1)) & 8) === 0) {
                  m2[(lz << 8) + (ly << 4) + lx] = gIds[gBase + 2];
                  sBits[2] |= zBit;
                }
                const nSouth = denseCells[idx + 16];
                const omSouth = nSouth < opaque.length ? opaque[nSouth] : 0xff;
                if (((omSouth < 0x80 ? omSouth : fastOpaque(nSouth, ox + lx, oy + ly, oz + lz + 1)) & 4) === 0) {
                  m3[(lz << 8) + (ly << 4) + lx] = gIds[gBase + 3];
                  sBits[3] |= zBit;
                }
                const nWest = denseCells[idx - 1];
                const omWest = nWest < opaque.length ? opaque[nWest] : 0xff;
                if (((omWest < 0x80 ? omWest : fastOpaque(nWest, ox + lx - 1, oy + ly, oz + lz)) & 32) === 0) {
                  m4[(lx << 8) + (ly << 4) + lz] = gIds[gBase + 4];
                  sBits[4] |= 1 << lx;
                }
                const nEast = denseCells[idx + 1];
                const omEast = nEast < opaque.length ? opaque[nEast] : 0xff;
                if (((omEast < 0x80 ? omEast : fastOpaque(nEast, ox + lx + 1, oy + ly, oz + lz)) & 16) === 0) {
                  m5[(lx << 8) + (ly << 4) + lz] = gIds[gBase + 5];
                  sBits[5] |= 1 << lx;
                }
              } else {
                emitCell(idx, id);
                opaque = this.opaqueById;
                gIds = this.greedyFaceIds;
              }
            }
          }
        }
        // Boundary cells (ly in {0,15} or lz in {0,15} or lx in {0,15}): 1352 cells.
        for (let ly = 0; ly < 16; ly++) {
          if (!(occupiedLayers & (1 << ly))) continue;
          const yEdge = ly === 0 || ly === 15;
          const yOff = ly << 8;
          for (let lz = 0; lz < 16; lz++) {
            const yzEdge = yEdge || lz === 0 || lz === 15;
            const yzOff = yOff + (lz << 4);
            if (yzEdge) {
              for (let lx = 0; lx < 16; lx++) {
                const id = denseCells[yzOff + lx];
                if (id !== 0) emitCell(yzOff + lx, id);
              }
            } else {
              const id0 = denseCells[yzOff];
              if (id0 !== 0) emitCell(yzOff, id0);
              const id15 = denseCells[yzOff + 15];
              if (id15 !== 0) emitCell(yzOff + 15, id15);
            }
          }
        }
      } else {
        for (const idx of section.indices()) emitCell(idx, denseCells[idx]);
      }
    } else if (mapCells) {
      for (const [idx, id] of mapCells) emitCell(idx, id);
    } else if (section.uniform) {
      const id = section.uniform;
      const info = this.getStateInfoById(id, key);
      const boundaryOnly = !hasEntities && info.static && info.opaqueMask === ALL_FACES;
      if (boundaryOnly) {
        for (let y = 0; y < 16; y++) {
          const yEdge = y === 0 || y === 15;
          const yOff = y << 8;
          for (let z = 0; z < 16; z++) {
            const yzEdge = yEdge || z === 0 || z === 15;
            const yzOff = yOff + (z << 4);
            if (yzEdge) {
              for (let x = 0; x < 16; x++) emitCell(yzOff + x, id);
            } else {
              emitCell(yzOff, id);
              emitCell(yzOff + 15, id);
            }
          }
        }
      } else {
        for (let idx = 0; idx < 4096; idx++) emitCell(idx, id);
      }
    } else if (section.cuboid) {
      const { id, start, end } = section.cuboid;
      const info = this.getStateInfoById(id, key);
      const boundaryOnly = !hasEntities && info.static && info.opaqueMask === ALL_FACES;
      const sx = start[0], sy = start[1], sz = start[2];
      const ex = end[0], ey = end[1], ez = end[2];
      for (let y = sy; y < ey; y++) {
        const yEdge = !boundaryOnly || y === sy || y === ey - 1;
        const yOff = y << 8;
        for (let z = sz; z < ez; z++) {
          const yzEdge = yEdge || z === sz || z === ez - 1;
          const yzOff = yOff + (z << 4);
          if (yzEdge) {
            for (let x = sx; x < ex; x++) emitCell(yzOff + x, id);
          } else {
            emitCell(yzOff + sx, id);
            if (ex - 1 > sx) emitCell(yzOff + ex - 1, id);
          }
        }
      }
    }

    const regionMeshes = mesher.build(origin);
    let directGroup: THREE.Group | null = null;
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
      if (!directGroup) directGroup = new THREE.Group();
      directGroup.add(mesh);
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
        if (!part.marker && !batch.doubleSided) {
          const translucent = Boolean(batch.forceTranslucent || source.image.translucent);
          const layer = this.textureArrayLayer(source, translucent);
          if (layer) {
            const { page } = layer;
            let list = merged.get(page);
            if (!list) merged.set(page, list = []);
            list.push({ ...batch, cells, source: { layer }, ownsGeometry, _realSource: source } as MergedEntry & { _realSource: TextureSource });
            continue;
          }
        }
        addInstances(batch, cells, source, ownsGeometry, part.marker);
      }
    }
    for (const [page, entries] of merged) {
      const data = buildChunkMeshData(entries, page.material, origin);
      data.textureSources.clear();
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i] as MergedEntry & { _realSource?: TextureSource };
        data.textureSources.add(entry._realSource ?? entry.source);
        if (entry.ownsGeometry) entry.geometry.dispose();
      }
      regionMeshes.push(data);
    }
    if (regionMeshes.length || directGroup) {
      this.attachChunkView(key, origin, regionMeshes, directGroup, hasMarkers);
    }
  }

  attachChunkView(key: string, origin: [number, number, number], meshes: ChunkMeshData[], direct: THREE.Group | null, hasMarkers: boolean) {
    const textureSources = new Set<TextureSource>();
    const byWidth = new Map<number, ChunkMeshData[]>();
    for (const mesh of meshes) {
      for (const source of mesh.textureSources) textureSources.add(source as TextureSource);
      // Glass keeps its original sorting bounds. Complex meshes stay local for
      // culling and edits, while simple opaque surfaces can share wider draws.
      const width = !mesh.material.transparent && mesh.index.length <= 3 * MAX_WIDE_BATCH_TRIANGLES_PER_SECTION
        ? WIDE_REGION_SIZE : DETAIL_REGION_SIZE;
      let list = byWidth.get(width);
      if (!list) byWidth.set(width, list = []);
      list.push(mesh);
    }
    if (direct) {
      for (const mesh of direct.children as THREE.InstancedMesh[]) {
        for (const source of mesh.userData.textureSources as TextureSource[]) textureSources.add(source);
      }
      direct.updateMatrixWorld(true);
      const directBounds = new THREE.Box3().setFromObject(direct);
      if (hasMarkers) {
        directBounds.expandByPoint(new THREE.Vector3(origin[0], origin[1], origin[2]));
        directBounds.expandByPoint(new THREE.Vector3(origin[0] + CHUNK_SIZE, origin[1] + CHUNK_SIZE, origin[2] + CHUNK_SIZE));
      }
      direct.userData.bounds = directBounds;
      this.group.add(direct);
    }
    for (const source of textureSources) {
      source.users++;
      if (source.player) this.animatedTextures.add(source);
    }
    const batches: RegionBatch[] = [];
    for (const [size, list] of byWidth) {
      const rx = Math.floor(origin[0] / size);
      const ry = Math.floor(origin[1] / DETAIL_REGION_SIZE);
      const rz = Math.floor(origin[2] / size);
      const regionKey = `${size}:${rx},${ry},${rz}`;
      let region = this.renderRegions.get(regionKey);
      if (!region) {
        region = {
          origin: [rx * size, ry * DETAIL_REGION_SIZE, rz * size],
          chunks: new Set(),
          group: new THREE.Group(),
          bounds: new THREE.Box3(),
        };
        this.renderRegions.set(regionKey, region);
      }
      const bounds = new THREE.Box3();
      for (const mesh of list) bounds.union(mesh.bounds);
      const batch = { regionKey, meshes: list, bounds };
      region.chunks.add(batch);
      batches.push(batch);
      this.dirtyRenderRegions.add(regionKey);
    }
    this.views.set(key, { batches, direct: direct ?? undefined, textureSources });
  }

  material(batch: { texture: string | symbol; forceTranslucent?: boolean; doubleSided?: boolean }, source: TextureSource) {
    const key = materialKey(batch);
    if (this.materials.has(key)) return this.materials.get(key)!;
    const material = new THREE.MeshBasicMaterial({ vertexColors: true });
    const { forceTranslucent, doubleSided } = batch;
    applyTexture({ material, texture: source.texture, forceTranslucent, doubleSided },
      { ...source.image!, image: source.player?.image ?? source.image!.image });
    this.applySectionMaterial(material, this.section.state.enabled && !this.#sectionSuspended);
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
      this.invalidateStateCache();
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
    let channel: MessageChannel | undefined;
    const hasWork = () => this.pendingEdits.length || this.chunkUpdates.size || this.dirtyRenderRegions.size;
    try {
      while (true) {
        const loading = [...this.textures.values()].filter(source => source.waitingChunks?.size);
        if (loading.length) await Promise.all(loading.map(source => source.ready));
        if (!hasWork()) return;
        this.processChunkUpdates();
        this.invalidate();
        // Small edits finish in the first slice. For large captures, yield a
        // task between slices even when background tabs throttle their timers.
        if (hasWork()) {
          const { port1, port2 } = channel ??= new MessageChannel();
          await new Promise<void>(resolve => {
            port1.onmessage = () => resolve();
            port2.postMessage(null);
          });
        }
      }
    } finally {
      channel?.port1.close();
      channel?.port2.close();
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
    const store = this.build.blocks;
    const states = store.paletteStates();
    const matchById = new Uint8Array(states.length + 1);
    const matchesByName = new Map<string, boolean>();
    let anyMatch = false;
    for (let i = 0; i < states.length; i++) {
      const name = states[i].name;
      let match = matchesByName.get(name);
      if (match === undefined) {
        match = this.searchMatch(name);
        matchesByName.set(name, match);
      }
      if (match) {
        matchById[i + 1] = 1;
        anyMatch = true;
      }
    }
    let count = 0;
    const pushCell = (x: number, y: number, z: number) => {
      if (!cells || count === cells.count) {
        const capacity = Math.max(256, count * 2);
        const positions = new Float32Array(capacity * 3);
        if (cells) positions.set(cells.array as Float32Array);
        cells = new THREE.InstancedBufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
      }
      cells.setXYZ(count++, x, y, z);
    };
    if (anyMatch) {
      for (const key of store.sectionKeys()) {
        const section = store.section(key)!;
        if (section.uniform) {
          if (!matchById[section.uniform]) continue;
          const [ox, oy, oz] = chunkOrigin(key);
          for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) pushCell(ox + x, oy + y, oz + z);
        } else if (section.cuboid) {
          if (!matchById[section.cuboid.id]) continue;
          const { min, max } = section.cuboid;
          for (let y = min[1]; y < max[1]; y++) for (let z = min[2]; z < max[2]; z++) for (let x = min[0]; x < max[0]; x++) pushCell(x, y, z);
        } else if (section.cells instanceof Map) {
          const [ox, oy, oz] = chunkOrigin(key);
          for (const [idx, id] of section.cells) {
            if (matchById[id]) pushCell(ox + (idx & 15), oy + (idx >> 8), oz + ((idx >> 4) & 15));
          }
        } else if (section.cells) {
          const [ox, oy, oz] = chunkOrigin(key);
          const arr = section.cells;
          for (let idx = 0; idx < 4096; idx++) {
            const id = arr[idx];
            if (id && matchById[id]) pushCell(ox + (idx & 15), oy + (idx >> 8), oz + ((idx >> 4) & 15));
          }
        }
      }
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
    const accent = color('--accent');
    this.section.setTheme(fine, accent || major);
    this.callbacks.orientation?.(this.camera.quaternion);
    this.invalidate();
  }

  setHover(a: number[] | null | undefined, b: number[] | null | undefined = a, color = '#d9a13b') {
    const box = a && b ? boxBetween(a, b) : null;
    const wasVisible = this.hoverOutline.visible;
    const prevPx = this.hoverOutline.position.x, prevPy = this.hoverOutline.position.y, prevPz = this.hoverOutline.position.z;
    const prevSx = this.hoverOutline.scale.x, prevSy = this.hoverOutline.scale.y, prevSz = this.hoverOutline.scale.z;
    const prevHex = this.hoverOutline.material.color.getHex();
    showBox(this.hoverOutline, box);
    this.hoverOutline.material.color.set(color);
    if (
      this.hoverOutline.visible !== wasVisible ||
      this.hoverOutline.material.color.getHex() !== prevHex ||
      (this.hoverOutline.visible && (
        this.hoverOutline.position.x !== prevPx || this.hoverOutline.position.y !== prevPy || this.hoverOutline.position.z !== prevPz ||
        this.hoverOutline.scale.x !== prevSx || this.hoverOutline.scale.y !== prevSy || this.hoverOutline.scale.z !== prevSz
      ))
    ) {
      this.invalidate();
    }
  }

  setLayer(layer: number) {
    this.layer = layer;
    this.floor.constant = -layer;
    this.invalidate();
  }

  /** 剖切平面的当前状态。 */
  sectionState(): SectionState {
    return { ...this.section.state };
  }

  /** 更新剖切平面：位置、朝向与藏起哪一半。 */
  setSection(patch: Partial<SectionState>) {
    this.section.set(patch);
    this.syncSection();
    this.callbacks.section?.(this.sectionState());
    this.invalidate();
  }

  /** 导出与回放时临时关掉裁剪，导出完整的建筑。 */
  suspendSectionClipping() {
    this.#sectionSuspended++;
    this.syncSection();
  }

  resumeSectionClipping() {
    this.#sectionSuspended = Math.max(0, this.#sectionSuspended - 1);
    this.syncSection();
  }

  /** 让建筑材质跟着剖切平面走：裁掉一半，并渲染出被剖开的内壁。 */
  private syncSection() {
    const cutting = this.section.state.enabled && this.#sectionSuspended === 0;
    if (cutting && !this.sectionPlanes.length) this.sectionPlanes.push(this.section.clipPlane);
    else if (!cutting && this.sectionPlanes.length) this.sectionPlanes.length = 0;
    this.section.group.visible = this.section.state.enabled;
    this.section.handles.visible = this.section.state.enabled;
    for (const material of this.buildingMaterials()) this.applySectionMaterial(material, cutting);
  }

  /** 建筑用到的全部材质：直绘的实例与纹理图集页。 */
  private buildingMaterials(): THREE.Material[] {
    const list: THREE.Material[] = [...this.materials.values()];
    for (const material of this.textureArrays.materials()) list.push(material);
    return list;
  }

  /** 给一个建筑材质挂上裁剪平面，并在剖切时改成双面以显示内壁。 */
  private applySectionMaterial(material: THREE.Material, cutting: boolean) {
    const mesh = material as THREE.MeshBasicMaterial;
    material.clippingPlanes = this.sectionPlanes;
    let state = this.#materialState.get(material);
    if (!state) {
      state = { side: mesh.side, forceSinglePass: mesh.forceSinglePass };
      this.#materialState.set(material, state);
    }
    const side = cutting ? THREE.DoubleSide : state.side;
    if (mesh.side !== side) {
      mesh.side = side;
      // 单双面会换着色器，得让材质重新编译。
      mesh.needsUpdate = true;
    }
    const singlePass = cutting ? true : state.forceSinglePass;
    if (mesh.forceSinglePass !== singlePass) mesh.forceSinglePass = singlePass;
  }

  /** 屏幕上的点对应的相机射线。 */
  private pointerRay(x: number, y: number): THREE.Ray | null {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const cursor = new THREE.Vector2((x - rect.left) / rect.width * 2 - 1, -(y - rect.top) / rect.height * 2 + 1);
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(cursor, this.camera);
    return this.raycaster.ray;
  }

  /** 与视线平行的拖动平面：鼠标在它上面滑动，剖面就能沿着法线跟手。 */
  private dragPlaneThrough(point: THREE.Vector3): THREE.Plane {
    const view = new THREE.Vector3();
    this.camera.getWorldDirection(view);
    return new THREE.Plane().setFromNormalAndCoplanarPoint(view, point);
  }

  /** 屏幕位置换算成绕锚点的旋转方向：像轨迹球，鼠标离锚点越远转得越多。 */
  private arcballDirection(x: number, y: number): THREE.Vector3 {
    const rect = this.canvas.getBoundingClientRect();
    this.camera.updateMatrixWorld();
    const center = this.section.anchorPoint.clone().project(this.camera);
    const radius = Math.max(1, Math.min(rect.width, rect.height) * 0.5);
    let dx = x - (rect.left + (center.x + 1) / 2 * rect.width);
    let dy = y - (rect.top + (-center.y + 1) / 2 * rect.height);
    const length = Math.hypot(dx, dy);
    if (length > radius) { dx *= radius / length; dy *= radius / length; }
    const depth = Math.sqrt(Math.max(0, 1 - (dx * dx + dy * dy) / (radius * radius)));
    // 相机空间：x 向右、y 向上、z 朝向观众。
    return new THREE.Vector3(dx / radius, -dy / radius, depth).applyQuaternion(this.camera.quaternion).normalize();
  }

  /** 鼠标下是不是压着剖切手柄。 */
  private pickSectionHandle(x: number, y: number): 'move' | 'rotate' | null {
    const ray = this.pointerRay(x, y);
    if (!ray) return null;
    // 手柄刚被拖动过时矩阵还没更新，先算一遍，免得抓到上一帧的位置。
    this.section.handles.updateMatrixWorld(true);
    const hits = this.raycaster.intersectObjects(this.section.handles.children, true);
    for (const hit of hits) {
      let object: THREE.Object3D | null = hit.object;
      while (object) {
        const kind = object.userData?.handle;
        if (kind === 'move' || kind === 'rotate') return kind;
        object = object.parent;
      }
    }
    return null;
  }

  /** 主键按下时准备拖动剖切平面或手柄。 */
  private beginSectionDrag(event: PointerEvent) {
    this.#sectionDrag = null;
    if (!this.section.state.enabled || event.altKey || event.ctrlKey || event.metaKey) return;
    // 只有抓住手柄才动剖面，否则左键还要留给放方块、选方块用。
    const handle = this.pickSectionHandle(event.clientX, event.clientY);
    if (!handle) return;
    const anchor = this.section.anchorPoint.clone();
    const plane = this.dragPlaneThrough(anchor);
    const ray = this.pointerRay(event.clientX, event.clientY);
    const start = ray ? ray.intersectPlane(plane, new THREE.Vector3()) : null;
    if (!start) return;
    const drag: SectionDrag = {
      kind: handle,
      id: event.pointerId, x: event.clientX, y: event.clientY, moved: false,
      anchor, start, offset: this.section.state.offset,
    };
    if (drag.kind === 'rotate') {
      // 记下起手时的轨迹球方向，转向按这个相对量来算。
      drag.startDir = this.arcballDirection(event.clientX, event.clientY);
      drag.startNormal = this.section.normal.clone();
    }
    this.#sectionDrag = drag;
  }

  /** 指针压到手柄上时换个光标，提示这里可以抓。 */
  private hoverSectionHandle(event: PointerEvent) {
    if (!this.section.state.enabled) {
      if (this.canvas.style.cursor) this.canvas.style.cursor = '';
      return;
    }
    this.canvas.style.cursor = this.pickSectionHandle(event.clientX, event.clientY) ? 'grab' : '';
  }

  /** 拖动剖切平面：手柄沿法线滑动，Shift 或旋转球改变朝向。 */
  private dragSection(event: PointerEvent) {
    const drag = this.#sectionDrag;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) <= CLICK_TOLERANCE) return;
    drag.moved = true;
    drag.x = event.clientX;
    drag.y = event.clientY;
    const ray = this.pointerRay(event.clientX, event.clientY);
    if (!ray) return;
    if (drag.kind === 'rotate') {
      // 鼠标在轨迹球上走，把这段相对转动加到法线上。
      const dir = this.arcballDirection(event.clientX, event.clientY);
      if (!drag.startDir || !drag.startNormal) return;
      const turn = new THREE.Quaternion().setFromUnitVectors(drag.startDir, dir);
      const normal = drag.startNormal.clone().applyQuaternion(turn).normalize();
      const angles = sectionAngles(normal);
      this.setSection({ azimuth: angles.azimuth, elevation: angles.elevation });
      return;
    }
    const point = ray.intersectPlane(this.dragPlaneThrough(drag.anchor), new THREE.Vector3());
    if (!point) return;
    const shift = point.sub(drag.start).dot(this.section.normal);
    this.setSection({ offset: drag.offset + shift });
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
      const size: [number, number, number] = [x1 - x0 + 1, y1 - y0 + 1, z1 - z0 + 1];
      const { geometry, scale } = sitePlanShape(region.shape, size);
      const color = region.rule === 'reserve' ? 0x3fb27f : region.rule === 'keep_clear' ? 0xe5534b : region.rule === 'preserve' ? 0xd9a13b : 0x4c8dff;
      const material = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.08, depthWrite: false, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set((x0 + x1 + 1) / 2, (y0 + y1 + 1) / 2, (z0 + z1 + 1) / 2);
      mesh.scale.set(scale[0], scale[1], scale[2]);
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
    const candidates: { group?: THREE.Group; chunk?: RegionBatch; distance: number }[] = [];
    const collectGroup = (view: THREE.Group) => {
      const bounds = view.userData.bounds as THREE.Box3;
      if (ray.intersectBox(bounds, point)) {
        candidates.push({ group: view, distance: bounds.containsPoint(ray.origin) ? 0 : ray.origin.distanceToSquared(point) });
      }
    };
    for (const view of this.group.children) if (view.userData.bounds) collectGroup(view as THREE.Group);
    if (this.tileRegions?.size) {
      for (const region of this.tileRegions.values()) {
        if (ray.intersectsBox(region.bounds)) for (const view of region.views) collectGroup(view);
      }
    }
    if (this.renderRegions?.size) {
      for (const region of this.renderRegions.values()) {
        if (!ray.intersectsBox(region.bounds)) continue;
        for (const chunk of region.chunks) {
          if (ray.intersectBox(chunk.bounds, point)) {
            candidates.push({ chunk, distance: chunk.bounds.containsPoint(ray.origin) ? 0 : ray.origin.distanceToSquared(point) });
          }
        }
      }
    }
    candidates.sort((a, b) => a.distance - b.distance);
    let bestDist = Infinity;
    let groupHit: THREE.Intersection | undefined;
    let meshHit: ChunkRayHit | undefined;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      if (candidate.distance > bestDist * bestDist) break;
      if (candidate.group) {
        // 被剖掉的一半不算命中，接着找下面那一层。
        const first = this.raycaster.intersectObjects(candidate.group.children, false)
          .find(hit => !sectionHidden(this.section, hit.point));
        if (first && first.distance < bestDist) {
          bestDist = first.distance;
          groupHit = first;
          meshHit = undefined;
        }
      } else if (candidate.chunk?.meshes) {
        const meshes = candidate.chunk.meshes;
        for (let m = 0; m < meshes.length; m++) {
          const data = meshes[m];
          if (!ray.intersectsBox(data.bounds)) continue;
          const hit = intersectChunkMeshData(ray, data, bestDist);
          if (hit && hit.distance < bestDist && !sectionHidden(this.section, hit.point)) {
            bestDist = hit.distance;
            meshHit = hit;
            groupHit = undefined;
          }
        }
      }
    }
    if (meshHit) {
      const { point: hp, normal, faceIndex, tiled, faceCells, origin } = meshHit;
      let cell: number[];
      if (tiled) {
        cell = [
          Math.min(origin[0] + CHUNK_SIZE - 1, Math.max(origin[0], Math.floor(hp[0] - normal[0] * 0.01))),
          Math.min(origin[1] + CHUNK_SIZE - 1, Math.max(origin[1], Math.floor(hp[1] - normal[1] * 0.01))),
          Math.min(origin[2] + CHUNK_SIZE - 1, Math.max(origin[2], Math.floor(hp[2] - normal[2] * 0.01))),
        ];
      } else {
        const local = faceCells![faceIndex];
        cell = [
          origin[0] + (local & 15),
          origin[1] + (local >> 8),
          origin[2] + ((local >> 4) & 15),
        ];
      }
      const ax = Math.abs(normal[0]), ay = Math.abs(normal[1]), az = Math.abs(normal[2]);
      const direction = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
      const adjacent = [
        cell[0] + (direction === 0 ? Math.sign(normal[0]) : 0),
        cell[1] + (direction === 1 ? Math.sign(normal[1]) : 0),
        cell[2] + (direction === 2 ? Math.sign(normal[2]) : 0),
      ];
      return { cell, place: adjacent };
    }
    if (groupHit) {
      const { cells, cellOrigin, faceCells } = groupHit.object.userData as { cells?: number[][]; cellOrigin?: number[]; faceCells?: Uint16Array };
      const local = faceCells?.[groupHit.faceIndex!];
      const tiled = groupHit.object.userData.tiled as { min: number[]; max: number[] } | undefined;
      const cell = tiled ? groupHit.point.toArray().map((n, axis) => Math.min(tiled.max[axis] - 1, Math.max(tiled.min[axis], Math.floor(n)))) : cells ? cells[groupHit.instanceId!] : [
        cellOrigin![0] + local! % CHUNK_SIZE,
        cellOrigin![1] + Math.floor(local! / CHUNK_SIZE ** 2),
        cellOrigin![2] + Math.floor(local! / CHUNK_SIZE) % CHUNK_SIZE,
      ];
      const normal = (this.markers.has(groupHit.object as THREE.InstancedMesh)
        ? groupHit.face!.normal.clone().applyQuaternion(this.camera.quaternion)
        : groupHit.face!.normal).toArray();
      const direction = normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
      const adjacent = cell.map((n, i) => n + (i === direction ? Math.sign(normal[i]) : 0));
      return { cell, place: adjacent };
    }
    const floor = this.raycaster.ray.intersectPlane(this.floor, new THREE.Vector3());
    if (!floor || floor.distanceTo(this.camera.position) > 350 && floor.distanceTo(this.controls.target) > this.viewDistance * 2) return null;
    if (sectionHidden(this.section, floor)) return null;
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
    // 导出的是完整的建筑，剖切平面不参与。
    this.suspendSectionClipping();
    try {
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
    } finally {
      this.resumeSectionClipping();
    }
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
      this.suspendSectionClipping();
      try { this.drawBuilding(canvas, camera, '#202934'); }
      finally { this.resumeSectionClipping(); }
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
