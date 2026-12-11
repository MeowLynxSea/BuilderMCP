import * as THREE from 'three';
import type { ChunkMeshData, TexturePage } from './chunk-mesh.ts';

/** Exact cardinal face shade values matching model-geometry.ts `buildGeometry`. */
export const CARDINAL_SHADE = [
  0.48, // 0: down  (0, -1, 0)
  0.99, // 1: up    (0,  1, 0)
  0.56, // 2: north (0,  0, -1)
  0.73, // 3: south (0,  0,  1)
  0.61, // 4: west  (-1, 0, 0)
  0.61, // 5: east  ( 1, 0, 0)
] as const;

/** A resolved face appearance for greedy meshing of full-cube blocks. */
export interface GreedyFaceSpec {
  id: number;
  page: TexturePage;
  layerIndex: number;
  r: number;
  g: number;
  b: number;
  source: unknown;
}

class PageBuilder {
  pos: Float32Array;
  col: Float32Array;
  uv: Float32Array;
  lay: Uint8Array;
  vCount = 0;
  qCount = 0;
  minX = Infinity;
  minY = Infinity;
  minZ = Infinity;
  maxX = -Infinity;
  maxY = -Infinity;
  maxZ = -Infinity;
  sources = new Set<unknown>();

  constructor(initialQuads = 64) {
    const verts = initialQuads * 4;
    this.pos = new Float32Array(verts * 3);
    this.col = new Float32Array(verts * 3);
    this.uv = new Float32Array(verts * 2);
    this.lay = new Uint8Array(verts);
  }

  reset() {
    this.vCount = 0;
    this.qCount = 0;
    this.minX = this.minY = this.minZ = Infinity;
    this.maxX = this.maxY = this.maxZ = -Infinity;
    this.sources.clear();
  }

  #ensure(extraVerts: number) {
    const needed = this.vCount + extraVerts;
    if (needed <= this.lay.length) return;
    let cap = this.lay.length;
    while (cap < needed) cap *= 2;
    const pos = new Float32Array(cap * 3);
    pos.set(this.pos.subarray(0, this.vCount * 3));
    this.pos = pos;
    const col = new Float32Array(cap * 3);
    col.set(this.col.subarray(0, this.vCount * 3));
    this.col = col;
    const uv = new Float32Array(cap * 2);
    uv.set(this.uv.subarray(0, this.vCount * 2));
    this.uv = uv;
    const lay = new Uint8Array(cap);
    lay.set(this.lay.subarray(0, this.vCount));
    this.lay = lay;
  }

  pushQuad(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    x2: number, y2: number, z2: number,
    x3: number, y3: number, z3: number,
    w: number, h: number,
    spec: GreedyFaceSpec,
  ) {
    this.#ensure(4);
    const v = this.vCount;
    const p = v * 3;
    const pos = this.pos;
    pos[p] = x0; pos[p + 1] = y0; pos[p + 2] = z0;
    pos[p + 3] = x1; pos[p + 4] = y1; pos[p + 5] = z1;
    pos[p + 6] = x2; pos[p + 7] = y2; pos[p + 8] = z2;
    pos[p + 9] = x3; pos[p + 10] = y3; pos[p + 11] = z3;

    const minX = Math.min(x0, x1, x2, x3);
    const maxX = Math.max(x0, x1, x2, x3);
    const minY = Math.min(y0, y1, y2, y3);
    const maxY = Math.max(y0, y1, y2, y3);
    const minZ = Math.min(z0, z1, z2, z3);
    const maxZ = Math.max(z0, z1, z2, z3);
    if (minX < this.minX) this.minX = minX;
    if (maxX > this.maxX) this.maxX = maxX;
    if (minY < this.minY) this.minY = minY;
    if (maxY > this.maxY) this.maxY = maxY;
    if (minZ < this.minZ) this.minZ = minZ;
    if (maxZ > this.maxZ) this.maxZ = maxZ;

    const col = this.col;
    const { r, g, b, layerIndex, source } = spec;
    col[p] = r; col[p + 1] = g; col[p + 2] = b;
    col[p + 3] = r; col[p + 4] = g; col[p + 5] = b;
    col[p + 6] = r; col[p + 7] = g; col[p + 8] = b;
    col[p + 9] = r; col[p + 10] = g; col[p + 11] = b;

    const u = v * 2;
    const uv = this.uv;
    uv[u] = 0; uv[u + 1] = h;
    uv[u + 2] = 0; uv[u + 3] = 0;
    uv[u + 4] = w; uv[u + 5] = 0;
    uv[u + 6] = w; uv[u + 7] = h;

    const lay = this.lay;
    lay[v] = layerIndex;
    lay[v + 1] = layerIndex;
    lay[v + 2] = layerIndex;
    lay[v + 3] = layerIndex;

    this.sources.add(source);
    this.vCount = v + 4;
    this.qCount++;
  }

  finish(page: TexturePage, origin: [number, number, number]): ChunkMeshData {
    const vCount = this.vCount;
    const iCount = this.qCount * 6;
    const index = vCount > 65_535 ? new Uint32Array(iCount) : new Uint16Array(iCount);
    for (let q = 0, vi = 0, ii = 0; q < this.qCount; q++, vi += 4, ii += 6) {
      index[ii] = vi;
      index[ii + 1] = vi + 1;
      index[ii + 2] = vi + 2;
      index[ii + 3] = vi;
      index[ii + 4] = vi + 2;
      index[ii + 5] = vi + 3;
    }
    const ox = origin[0], oy = origin[1], oz = origin[2];
    return {
      position: this.pos.slice(0, vCount * 3),
      color: this.col.slice(0, vCount * 3),
      uv: this.uv.slice(0, vCount * 2),
      layers: this.lay.slice(0, vCount),
      index,
      tiled: true,
      material: page.tiledMaterial,
      origin,
      bounds: new THREE.Box3(
        new THREE.Vector3(ox + this.minX, oy + this.minY, oz + this.minZ),
        new THREE.Vector3(ox + this.maxX, oy + this.maxY, oz + this.maxZ),
      ),
      textureSources: new Set(this.sources),
    };
  }
}

/**
 * Reusable zero-GC greedy mesher for 16x16x16 chunks.
 * Merges coplanar full-cube faces sharing identical texture layer and vertex color
 * into minimal tiled quads using DataArrayTexture tiledMaterial.
 */
export class GreedyMesher {
  readonly masks: Int32Array[] = Array.from({ length: 6 }, () => new Int32Array(4096));
  readonly sliceBits = new Int32Array(6);
  #specs: (GreedyFaceSpec | undefined)[] = [undefined];
  #specByKey = new Map<string, GreedyFaceSpec>();
  #builders = new Map<TexturePage, PageBuilder>();
  #activePages: TexturePage[] = [];

  clearSpecs() {
    this.#specs.length = 1;
    this.#specByKey.clear();
    this.#builders.clear();
    this.#activePages.length = 0;
  }

  getSpec(page: TexturePage, layerIndex: number, r: number, g: number, b: number, source: unknown): GreedyFaceSpec {
    const key = `${page.material.id}|${layerIndex}|${Math.round(r * 1000)},${Math.round(g * 1000)},${Math.round(b * 1000)}`;
    let spec = this.#specByKey.get(key);
    if (!spec) {
      const id = this.#specs.length;
      spec = { id, page, layerIndex, r, g, b, source };
      this.#specs.push(spec);
      this.#specByKey.set(key, spec);
    }
    return spec;
  }

  #builderFor(page: TexturePage): PageBuilder {
    let builder = this.#builders.get(page);
    if (!builder) {
      builder = new PageBuilder();
      this.#builders.set(page, builder);
    }
    if (builder.qCount === 0) this.#activePages.push(page);
    return builder;
  }

  /** Record a visible face at chunk-local (x, y, z) in direction dir (0..5). */
  addFace(dir: number, x: number, y: number, z: number, specId: number) {
    let slice: number, u: number, v: number;
    if (dir < 2) {
      // down (0) / up (1): slice=y, u=x, v=z
      slice = y; u = x; v = z;
    } else if (dir < 4) {
      // north (2) / south (3): slice=z, u=x, v=y
      slice = z; u = x; v = y;
    } else {
      // west (4) / east (5): slice=x, u=z, v=y
      slice = x; u = z; v = y;
    }
    this.masks[dir][(slice << 8) + (v << 4) + u] = specId;
    this.sliceBits[dir] |= 1 << slice;
  }

  /** Emit merged greedy quads for all recorded faces and reset scratch masks. */
  build(origin: [number, number, number]): ChunkMeshData[] {
    const activePages = this.#activePages;
    activePages.length = 0;
    const specs = this.#specs;

    for (let dir = 0; dir < 6; dir++) {
      let bits = this.sliceBits[dir];
      if (!bits) continue;
      this.sliceBits[dir] = 0;
      const mask = this.masks[dir];
      for (let slice = 0; bits; slice++, bits >>>= 1) {
        if ((bits & 1) === 0) continue;
        const base = slice << 8;
        for (let v = 0; v < 16; v++) {
          const rowBase = base + (v << 4);
          let u = 0;
          while (u < 16) {
            const id = mask[rowBase + u];
            if (id === 0) { u++; continue; }
            let w = 1;
            while (u + w < 16 && mask[rowBase + u + w] === id) w++;
            let h = 1;
            outer: while (v + h < 16) {
              const nextRow = base + ((v + h) << 4) + u;
              for (let k = 0; k < w; k++) {
                if (mask[nextRow + k] !== id) break outer;
              }
              h++;
            }
            for (let dv = 0; dv < h; dv++) {
              const clearRow = base + ((v + dv) << 4) + u;
              for (let du = 0; du < w; du++) mask[clearRow + du] = 0;
            }
            const spec = specs[id]!;
            const builder = this.#builderFor(spec.page);
            this.#emitFaceQuad(builder, dir, slice, u, v, w, h, spec);
            u += w;
          }
        }
      }
    }

    if (!activePages.length) return [];
    const results: ChunkMeshData[] = [];
    for (let i = 0; i < activePages.length; i++) {
      const page = activePages[i];
      const builder = this.#builders.get(page)!;
      results.push(builder.finish(page, origin));
      builder.reset();
    }
    activePages.length = 0;
    return results;
  }

  /** Directly emit up to 6 faces for a uniform cuboid in chunk-local coordinates [lx0..lx1, ly0..ly1, lz0..lz1]. */
  emitCuboid(
    origin: [number, number, number],
    lx0: number, ly0: number, lz0: number,
    lx1: number, ly1: number, lz1: number,
    hiddenMask: number,
    faces: readonly (GreedyFaceSpec | null)[],
  ): ChunkMeshData[] {
    const activePages = this.#activePages;
    activePages.length = 0;
    const dx = lx1 - lx0;
    const dy = ly1 - ly0;
    const dz = lz1 - lz0;

    // 0: down (-Y)
    if ((hiddenMask & 1) === 0 && faces[0]) {
      this.#emitFaceQuad(this.#builderFor(faces[0].page), 0, ly0, lx0, lz0, dx, dz, faces[0]);
    }
    // 1: up (+Y)
    if ((hiddenMask & 2) === 0 && faces[1]) {
      this.#emitFaceQuad(this.#builderFor(faces[1].page), 1, ly1 - 1, lx0, lz0, dx, dz, faces[1]);
    }
    // 2: north (-Z)
    if ((hiddenMask & 4) === 0 && faces[2]) {
      this.#emitFaceQuad(this.#builderFor(faces[2].page), 2, lz0, lx0, ly0, dx, dy, faces[2]);
    }
    // 3: south (+Z)
    if ((hiddenMask & 8) === 0 && faces[3]) {
      this.#emitFaceQuad(this.#builderFor(faces[3].page), 3, lz1 - 1, lx0, ly0, dx, dy, faces[3]);
    }
    // 4: west (-X)
    if ((hiddenMask & 16) === 0 && faces[4]) {
      this.#emitFaceQuad(this.#builderFor(faces[4].page), 4, lx0, lz0, ly0, dz, dy, faces[4]);
    }
    // 5: east (+X)
    if ((hiddenMask & 32) === 0 && faces[5]) {
      this.#emitFaceQuad(this.#builderFor(faces[5].page), 5, lx1 - 1, lz0, ly0, dz, dy, faces[5]);
    }

    if (!activePages.length) return [];
    const results: ChunkMeshData[] = [];
    for (let i = 0; i < activePages.length; i++) {
      const page = activePages[i];
      const builder = this.#builders.get(page)!;
      results.push(builder.finish(page, origin));
      builder.reset();
    }
    activePages.length = 0;
    return results;
  }

  #emitFaceQuad(
    builder: PageBuilder,
    dir: number,
    slice: number,
    u: number,
    v: number,
    w: number,
    h: number,
    spec: GreedyFaceSpec,
  ) {
    switch (dir) {
      case 0: // down (-Y): slice=y, u=x, v=z
        builder.pushQuad(
          u, slice, v + h,
          u, slice, v,
          u + w, slice, v,
          u + w, slice, v + h,
          w, h, spec,
        );
        break;
      case 1: // up (+Y): slice=y, u=x, v=z
        builder.pushQuad(
          u, slice + 1, v,
          u, slice + 1, v + h,
          u + w, slice + 1, v + h,
          u + w, slice + 1, v,
          w, h, spec,
        );
        break;
      case 2: // north (-Z): slice=z, u=x, v=y
        builder.pushQuad(
          u + w, v + h, slice,
          u + w, v, slice,
          u, v, slice,
          u, v + h, slice,
          w, h, spec,
        );
        break;
      case 3: // south (+Z): slice=z, u=x, v=y
        builder.pushQuad(
          u, v + h, slice + 1,
          u, v, slice + 1,
          u + w, v, slice + 1,
          u + w, v + h, slice + 1,
          w, h, spec,
        );
        break;
      case 4: // west (-X): slice=x, u=z, v=y
        builder.pushQuad(
          slice, v + h, u,
          slice, v, u,
          slice, v, u + w,
          slice, v + h, u + w,
          w, h, spec,
        );
        break;
      case 5: // east (+X): slice=x, u=z, v=y
        builder.pushQuad(
          slice + 1, v + h, u + w,
          slice + 1, v, u + w,
          slice + 1, v, u,
          slice + 1, v + h, u,
          w, h, spec,
        );
        break;
    }
  }
}
