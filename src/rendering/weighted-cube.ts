import { sheetForFace } from './connected-textures.ts';
import type { CatalogModel, FaceDirection, TextureCatalog } from './connected-textures.ts';

const directions: FaceDirection[] = ['down', 'up', 'north', 'south', 'west', 'east'];
const horizontal: FaceDirection[] = ['north', 'east', 'south', 'west'];
const normals: [number, number, number][] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]];
// Per face: flip U, flip V, swap the two axes (applied before the flips).
const downRotation = [0, 5, 3, 6];
const upRotation = [0, 6, 3, 5];
export interface CubeVariant { weight: number; model: CatalogModel; turns: number }
export interface CubePattern { texture: string; variants: { weight: number; flips: number }[] }

/** Recognize variants whose only visible difference is the orientation of one
 * opaque sprite. Everything else goes through the ordinary model renderer. */
export function cubePattern(catalog: TextureCatalog, variants: CubeVariant[]): CubePattern | null {
  let texture: string | undefined;
  const options: CubePattern['variants'] = [];
  for (const { model, turns, weight } of variants) {
    const e = model.elements[0];
    if (model.elements.length !== 1 || !e || e.rotation || e.shade === false || e.light_emission ||
         !Array.isArray(e.from) || !Array.isArray(e.to) || e.from.length !== 3 || e.to.length !== 3 || !e.from.every(n => n === 0) || !e.to.every(n => n === 16)) return null;
    let flips = 0;
    for (let d = 0; d < 6; d++) {
      const worldFace = directions[d];
      const source = d < 2 ? worldFace : horizontal[(horizontal.indexOf(worldFace) - turns + 4) % 4];
      const face = e.faces?.[source];
      if (!face || face.cullface !== source || face.rotation || (face.tintindex ?? -1) >= 0) return null;
      const resolved = catalog.textureMaterial(model, face.texture);
      if (!resolved || resolved.forceTranslucent || !catalog.textures.has(resolved.texture) ||
          (texture !== undefined && texture !== resolved.texture)) return null;
      if (catalog.connectedSheets.size && sheetForFace(catalog, model, resolved.texture, normals[d], model.connectedPane)) return null;
      texture = resolved.texture;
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
  return texture === undefined ? null : { texture, variants: options };
}
