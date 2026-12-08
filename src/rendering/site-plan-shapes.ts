import * as THREE from 'three';
import type { Shape as SitePlanShape } from '../bim/site-plan.ts';

/**
 * Curved shapes are drawn with polygons that just touch the analytic surface
 * from outside, so the overlay always covers every cell the conflict check
 * rejects. The excess is under half a percent of the shape's radius.
 */
const CIRCUMSCRIBE = 1 / Math.cos(Math.PI / 32);

/** A wedge of unit size: a triangular prism whose top edge rises from the low X side to the high X side. */
export function wedgeGeometry() {
  const a = [-0.5, -0.5, -0.5], b = [0.5, -0.5, -0.5], c = [0.5, 0.5, -0.5];
  const d = [-0.5, -0.5, 0.5], e = [0.5, -0.5, 0.5], f = [0.5, 0.5, 0.5];
  const triangles = [
    [a, b, e], [a, e, d], [a, c, b], [d, e, f], [b, c, f], [b, f, e], [a, f, c], [a, d, f],
  ];
  const positions = new Float32Array(triangles.flatMap(triangle => triangle.flat()));
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return geometry;
}

/** Geometry and placement for one site plan shape, inscribed in a box of the given size. */
export function sitePlanShape(shape: SitePlanShape, size: [number, number, number]) {
  const [sx, sy, sz] = size;
  switch (shape) {
    case 'cylinder':
      return {
        geometry: new THREE.CylinderGeometry(0.5, 0.5, 1, 32),
        scale: [sx * CIRCUMSCRIBE, sy, sz * CIRCUMSCRIBE] as [number, number, number],
      };
    case 'ellipsoid':
      return {
        geometry: new THREE.SphereGeometry(0.5, 32, 16),
        scale: [sx * CIRCUMSCRIBE, sy * CIRCUMSCRIBE, sz * CIRCUMSCRIBE] as [number, number, number],
      };
    case 'sphere': {
      const diameter = Math.min(sx, sy, sz);
      return {
        geometry: new THREE.SphereGeometry(0.5, 32, 16),
        scale: [diameter * CIRCUMSCRIBE, diameter * CIRCUMSCRIBE, diameter * CIRCUMSCRIBE] as [number, number, number],
      };
    }
    case 'cone': {
      const diameter = Math.min(sx, sz);
      return {
        geometry: new THREE.ConeGeometry(0.5, 1, 32),
        scale: [diameter * CIRCUMSCRIBE, sy, diameter * CIRCUMSCRIBE] as [number, number, number],
      };
    }
    case 'pyramid': {
      const side = Math.min(sx, sz);
      const geometry = new THREE.ConeGeometry(side / 2 * Math.SQRT2, 1, 4);
      geometry.rotateY(Math.PI / 4);
      return { geometry, scale: [1, sy, 1] as [number, number, number] };
    }
    case 'wedge':
      return { geometry: wedgeGeometry(), scale: [sx, sy, sz] as [number, number, number] };
    default:
      return { geometry: new THREE.BoxGeometry(1, 1, 1), scale: [sx, sy, sz] as [number, number, number] };
  }
}
