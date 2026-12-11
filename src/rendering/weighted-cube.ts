import { sheetForFace } from './connected-textures.ts';
import type { CatalogModel, FaceDirection, ModelElement, TextureCatalog } from './connected-textures.ts';

const directions: FaceDirection[] = ['down', 'up', 'north', 'south', 'west', 'east'];
const horizontal: FaceDirection[] = ['north', 'east', 'south', 'west'];
const normals: [number, number, number][] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]];
// Per face: flip U, flip V, swap the two axes (applied before the flips).
const downRotation = [0, 5, 3, 6];
const upRotation = [0, 6, 3, 5];
export interface CubeVariant { weight: number; model: CatalogModel; turns: number }
interface CubeFace { texture: string; tinted: boolean }
export interface CubePattern {
  faces: CubeFace[];
  // Directions with additional model faces must go through the original model if visible.
  layeredMask: number;
  variants: { weight: number; flips: number }[];
}

function fullCube(element: ModelElement) {
  return element && !element.rotation && Array.isArray(element.from) && Array.isArray(element.to) &&
    element.from.length === 3 && element.to.length === 3 && element.from.every(n => n === 0) && element.to.every(n => n === 16);
}

/** Match resource-pack geometry, including tinted and independently textured faces.
 * All variants must have the same opaque base (opacity is checked after decoding). */
export function cubePattern(catalog: TextureCatalog, variants: CubeVariant[]): CubePattern | null {
  const faces: CubeFace[] = [];
  const options: CubePattern['variants'] = [];
  let layeredMask = 0;
  for (const { model, turns, weight } of variants) {
    const [e, ...overlays] = model.elements;
    if (!fullCube(e) || e.shade === false || e.light_emission || !overlays.every(fullCube)) return null;
    let flips = 0;
    for (let d = 0; d < 6; d++) {
      const worldFace = directions[d];
      const source = d < 2 ? worldFace : horizontal[(horizontal.indexOf(worldFace) - turns + 4) % 4];
      const face = e.faces?.[source];
      if (!face || face.cullface !== source || face.rotation) return null;
      const resolved = catalog.textureMaterial(model, face.texture);
      if (!resolved || resolved.forceTranslucent || !catalog.textures.has(resolved.texture)) return null;
      if (catalog.connectedSheets.size && sheetForFace(catalog, model, resolved.texture, normals[d], model.connectedPane)) return null;
      const tinted = Number.isInteger(face.tintindex) && face.tintindex! >= 0;
      if (faces[d] && (faces[d].texture !== resolved.texture || faces[d].tinted !== tinted)) return null;
      faces[d] ??= { texture: resolved.texture, tinted };
      for (const overlay of overlays) {
        const extra = overlay.faces?.[source];
        if (!extra) continue;
        if (extra.cullface !== source) return null;
        layeredMask |= 1 << d;
      }
      if (face.uv !== undefined && (!Array.isArray(face.uv) || face.uv.length !== 4)) return null;
      const [u, v, u1, v1] = face.uv ?? [0, 0, 16, 16];
      if (!((u === 0 && u1 === 16) || (u === 16 && u1 === 0)) ||
          !((v === 0 && v1 === 16) || (v === 16 && v1 === 0))) return null;
      const uvFlip = Number(u === 16) | (Number(v === 16) << 1);
      const rotation = d === 0 ? downRotation[turns] : d === 1 ? upRotation[turns] : 0;
      flips |= (uvFlip ^ rotation) << (3 * d);
    }
    options.push({ weight, flips });
  }
  return faces.length === 6 && layeredMask !== 0x3f ? { faces, layeredMask, variants: options } : null;
}
