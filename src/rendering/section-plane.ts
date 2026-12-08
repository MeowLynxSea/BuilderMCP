import * as THREE from 'three';

/** A point on the section plane: the spot the plane pivots around. */
export type SectionAnchor = [number, number, number];

/** The section plane's parameters: how it is placed and which half it hides. */
export interface SectionState {
  /** Whether the scene is cut at all. */
  enabled: boolean;
  /** The normal's azimuth in degrees, measured around the Y axis from +Z. */
  azimuth: number;
  /** The normal's elevation in degrees: 90 points up, -90 points down. */
  elevation: number;
  /** The distance from the origin along the normal, in blocks. */
  offset: number;
  /** The point the plane pivots around; it always lies on the plane. */
  anchor: SectionAnchor;
  /** Whether the half on the normal's side is the hidden one. */
  hidePositive: boolean;
  /** How opaque the drawn grid is, from 0 to 1. */
  gridOpacity: number;
}

/** The section plane starts as a horizontal cut through the origin. */
export const DEFAULT_SECTION: SectionState = {
  enabled: false, azimuth: 0, elevation: 90, offset: 0, anchor: [0, 0, 0], hidePositive: true, gridOpacity: 1,
};

/** The plane a piece of geometry is drawn on: its normal is +Z. */
const PLANE_NORMAL = new THREE.Vector3(0, 0, 1);

/** The normal a pair of angles describes, as plain numbers. */
export function sectionNormalComponents(azimuth: number, elevation: number): [number, number, number] {
  const az = THREE.MathUtils.degToRad(azimuth);
  const el = THREE.MathUtils.degToRad(elevation);
  const flat = Math.cos(el);
  return [flat * Math.sin(az), Math.sin(el), flat * Math.cos(az)];
}

/** The normal a pair of angles describes. */
export function sectionNormal(azimuth: number, elevation: number): THREE.Vector3 {
  const [x, y, z] = sectionNormalComponents(azimuth, elevation);
  return new THREE.Vector3(x, y, z);
}

/** The pair of angles a normal describes. */
export function sectionAngles(normal: THREE.Vector3): { azimuth: number; elevation: number } {
  const length = normal.length() || 1;
  const y = THREE.MathUtils.clamp(normal.y / length, -1, 1);
  return {
    azimuth: (THREE.MathUtils.radToDeg(Math.atan2(normal.x, normal.z)) + 360) % 360,
    elevation: THREE.MathUtils.radToDeg(Math.asin(y)),
  };
}

/** A short name for the direction a normal points at, e.g. 上 / +X. */
export function sectionDirection(azimuth: number, elevation: number): string {
  const [x, y, z] = sectionNormalComponents(azimuth, elevation);
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (ay >= ax && ay >= az) return y >= 0 ? '上' : '下';
  if (ax >= az) return x >= 0 ? '+X' : '-X';
  return z >= 0 ? '+Z' : '-Z';
}

/** The infinite grid the section plane is drawn with. */
function sectionGrid(): THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> {
  const geometry = new THREE.PlaneGeometry(2, 2);
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    uniforms: {
      scale: { value: 100 }, distance: { value: 100 }, anchor: { value: new THREE.Vector3() },
      opacity: { value: 1 },
      fine: { value: new THREE.Color('#6b6e77') }, major: { value: new THREE.Color('#4c8dff') },
    },
    vertexShader: `
      uniform float scale;
      varying vec2 point;
      varying vec3 world;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        world = w.xyz;
        point = position.xy * scale;
        gl_Position = projectionMatrix * viewMatrix * w;
      }
    `,
    fragmentShader: `
      varying vec2 point;
      varying vec3 world;
      uniform float distance;
      uniform float opacity;
      uniform vec3 anchor;
      uniform vec3 fine;
      uniform vec3 major;
      float lineGrid(vec2 p, float stepSize) {
        vec2 coord = p / stepSize;
        vec2 pixel = max(vec2(0.00001), fwidth(coord));
        vec2 edges = abs(fract(coord - 0.5) - 0.5) / pixel;
        return (1.0 - clamp(min(edges.x, edges.y), 0.0, 1.0)) * (1.0 - smoothstep(0.28, 0.85, max(pixel.x, pixel.y)));
      }
      void main() {
        float detail = lineGrid(point, 1.0) * 0.42;
        float emphasis = lineGrid(point, 8.0) * 0.82;
        float fade = 1.0 - smoothstep(distance * 0.28, distance, length(world - anchor));
        float alpha = max(detail, emphasis) * fade * opacity;
        if (alpha < 0.012) discard;
        gl_FragColor = vec4(mix(fine, major, emphasis), alpha);
        #include <colorspace_fragment>
      }
    `,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 2;
  // The plane is far larger than the scene; it must never be culled by its bounds.
  mesh.frustumCulled = false;
  return mesh;
}

/** A grip the user can grab: an arrow that slides the plane, a ball that turns it. */
function handleMaterial(color: string): THREE.MeshBasicMaterial {
  // 透明队列里排在网格之后，手柄不会被网格线盖住。
  return new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 1, depthTest: false, depthWrite: false, toneMapped: false,
  });
}

/**
 * An infinite plane that cuts the scene in half. The plane keeps the half its
 * clipping normal points at and hides the other one. It pivots around an
 * anchor point that always lies on the plane.
 */
export class SectionPlane {
  readonly state: SectionState = { ...DEFAULT_SECTION };
  /** The clipping plane: its normal points at the half that stays. */
  readonly clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
  /** The plane's own normal, pointing at the half that gets hidden. */
  readonly normal = new THREE.Vector3(0, 1, 0);
  /** The drawn grid. */
  readonly group = new THREE.Group();
  /** The grips: an arrow to slide the plane, a ball to turn it. */
  readonly handles = new THREE.Group();
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  /** The arrow: dragging it slides the plane along the normal. */
  readonly moveHandle = new THREE.Group();
  /** The ball: dragging it turns the plane around the anchor. */
  readonly rotateHandle = new THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  /** The anchor the plane pivots around. */
  readonly anchorPoint = new THREE.Vector3();

  constructor() {
    this.mesh = sectionGrid();
    this.group.add(this.mesh);
    this.group.visible = false;

    const material = handleMaterial('#4c8dff');
    // 箭杆从锚点旁边开始，免得盖住旋转球。
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1.6, 10).rotateX(Math.PI / 2).translate(0, 0, 1.1), material);
    const cone = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.34, 16).rotateX(Math.PI / 2).translate(0, 0, 2.05), material);
    shaft.renderOrder = 20;
    cone.renderOrder = 20;
    this.moveHandle.add(shaft, cone);
    this.moveHandle.userData.handle = 'move';
    // 隐形的大靶子：手柄本身太细，不好点中。
    const movePicker = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 1.9, 8).rotateX(Math.PI / 2).translate(0, 0, 1.35), new THREE.MeshBasicMaterial());
    movePicker.visible = false;
    this.moveHandle.add(movePicker);

    this.rotateHandle = new THREE.Mesh(new THREE.SphereGeometry(0.12, 20, 14), material);
    this.rotateHandle.renderOrder = 21;
    this.rotateHandle.userData.handle = 'rotate';
    const rotatePicker = new THREE.Mesh(new THREE.SphereGeometry(0.34, 12, 8), new THREE.MeshBasicMaterial());
    rotatePicker.visible = false;
    this.rotateHandle.add(rotatePicker);

    this.handles.add(this.moveHandle, this.rotateHandle);
    this.handles.visible = false;
    this.update();
  }

  /** Applies a partial state and refreshes the plane. */
  set(patch: Partial<SectionState>) {
    if (patch.enabled !== undefined) this.state.enabled = patch.enabled;
    if (patch.azimuth !== undefined) this.state.azimuth = patch.azimuth;
    if (patch.elevation !== undefined) this.state.elevation = patch.elevation;
    if (patch.hidePositive !== undefined) this.state.hidePositive = patch.hidePositive;
    if (patch.gridOpacity !== undefined) {
      this.state.gridOpacity = THREE.MathUtils.clamp(patch.gridOpacity, 0, 1);
      this.mesh.material.uniforms.opacity.value = this.state.gridOpacity;
    }
    if (patch.anchor) this.state.anchor = [patch.anchor[0], patch.anchor[1], patch.anchor[2]];
    // 先按新朝向落位，再把锚点滑到想要的偏移上。
    const normal = sectionNormal(this.state.azimuth, this.state.elevation);
    if (patch.offset !== undefined) {
      const current = normal.dot(this.anchorPoint.set(...this.state.anchor));
      const delta = patch.offset - current;
      this.state.anchor = [
        this.state.anchor[0] + normal.x * delta,
        this.state.anchor[1] + normal.y * delta,
        this.state.anchor[2] + normal.z * delta,
      ];
    }
    this.update();
  }

  /** Recomputes the normal, the clipping plane and the drawn grid. */
  update() {
    const { azimuth, elevation, hidePositive } = this.state;
    this.normal.copy(sectionNormal(azimuth, elevation));
    this.anchorPoint.set(...this.state.anchor);
    this.state.offset = this.normal.dot(this.anchorPoint);
    // The kept side is the one the clipping normal points at.
    const keep = hidePositive ? -1 : 1;
    this.clipPlane.normal.copy(this.normal).multiplyScalar(keep);
    this.clipPlane.constant = -keep * this.state.offset;
    this.mesh.position.copy(this.anchorPoint);
    this.mesh.quaternion.setFromUnitVectors(PLANE_NORMAL, this.normal);
    this.handles.position.copy(this.anchorPoint);
    // The arrow points at the half that stays, so it never hides behind the cut.
    this.moveHandle.quaternion.setFromUnitVectors(PLANE_NORMAL, this.normal.clone().multiplyScalar(keep));
  }

  /** Keeps the drawn plane and the grips covering the area the camera looks at. */
  updateView(target: THREE.Vector3, viewDistance: number) {
    const scale = Math.max(64, viewDistance * 2.4);
    this.mesh.scale.setScalar(scale);
    this.mesh.material.uniforms.scale.value = scale;
    this.mesh.material.uniforms.distance.value = scale;
    this.mesh.material.uniforms.anchor.value.copy(target);
    // 手柄按视距缩放，屏幕上始终差不多大，好抓。
    this.handles.scale.setScalar(THREE.MathUtils.clamp(viewDistance * 0.12, 0.5, 8));
  }

  /** Follows the editor theme's grid colors. */
  setTheme(fine: string, major: string) {
    this.mesh.material.uniforms.fine.value.set(fine);
    this.mesh.material.uniforms.major.value.set(major);
    for (const material of [this.rotateHandle.material]) material.color.set(major);
    for (const child of this.moveHandle.children) (child as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>).material.color.set(major);
  }

  /** The signed distance from a point to the plane, positive on the normal's side. */
  distance(point: THREE.Vector3): number {
    return this.normal.dot(point.clone().sub(this.anchorPoint));
  }
}
