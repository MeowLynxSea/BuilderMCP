// Groundwork and site steps: the named levels and grid axes other steps count
// from, terrain, boxes, edits to what already stands, and planting.

import { fbm2, hashSeed, noise2 } from '../math.ts';
import { classify, isFullCube, picker } from '../materials.ts';
import { createResolver } from '../resolve.ts';
import { exclusionsOf, holeAt, worldMapper } from '../exclusion.ts';
import { boxBetween } from '../../core/scene.ts';
import { parseWorldSeed, VANILLA_SURFACE_Y } from '../../core/world-seed.ts';
import { boxOf, boxOfPoints, cell, cellsOf, coordinate, count, expand, fraction, integerOf, matches, MATERIAL_DESCRIPTION, namesOf, plan, planOnly, positive, shown } from './common.ts';
import type { ArgSpec, BlockState, Step, StepArgs } from '../types.ts';

const LEVEL: ArgSpec = { type: 'scalar', description: 'Y. "@level:NAME" refers to a named level.' };
const MATERIAL: ArgSpec = { type: 'material', description: MATERIAL_DESCRIPTION };
const NAME = /^[A-Za-z0-9_-]+$/;
const FACES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const SEE_THROUGH = /glass|leaves|ice$|tinted|resin|cactus/;
const GROUND = /farmland|dirt_path|sculk_catalyst|mud$/;

const letters = (index: number): string => {
  let text = '';
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) text = String.fromCharCode(65 + ((rest - 1) % 26)) + text;
  return text;
};

const levels: Step = {
  op: 'levels',
  summary: 'Names the building’s levels so that other steps can count from them: "@level:L2 + 1".',
  datum: true,
  args: {
    levels: { type: 'any', raw: true, required: true, description: '{ NAME: y } or [[NAME, y], …]. A y may count from an earlier one: "= @level:GF + 4".' },
    replace: { type: 'boolean', default: false, description: 'Forget the levels named before this step.' },
  },
  apply(args, model, ctx, variables = {}) {
    const entries = (Array.isArray(args.levels) ? args.levels : Object.entries(args.levels ?? {})).map(([name, value]: [string, unknown]): [string, unknown] => [expand(ctx, name, variables) as string, value]);
    if (!entries.length || entries.some(entry => !Array.isArray(entry) || entry.length !== 2)) throw new Error('levels: give { NAME: y } or [[NAME, y], …].');
    if (args.replace) model.levels.clear();
    for (const [name, value] of entries) {
      if (!NAME.test(name)) throw new Error(`levels: ${shown(name)} is not a usable name. Use letters, digits, "_" and "-".`);
      model.levels.set(name, { name, y: integerOf(ctx, value, `levels.${name}`, variables) });
    }
  },
};

const grid: Step = {
  op: 'grid',
  summary: 'Names the grid axes other steps count from: "@grid:B" is that axis’s coordinate.',
  datum: true,
  args: {
    x: { type: 'any', raw: true, description: 'Axes across x: coordinates [x, …], or [{ label, at }]. Bare coordinates are numbered 1, 2, …' },
    z: { type: 'any', raw: true, description: 'Axes across z: coordinates [z, …], or [{ label, at }]. Bare coordinates are lettered A, B, …' },
    replace: { type: 'boolean', default: false, description: 'Forget the axes named before this step.' },
  },
  apply(args, model, ctx, variables = {}) {
    if (args.x === undefined && args.z === undefined) throw new Error('grid: give x or z axes.');
    if (args.replace) model.axes.clear();
    for (const axis of ['x', 'z'] as const) {
      const given = args[axis];
      const list = given === undefined ? [] : Array.isArray(given) ? given : [given];
      list.forEach((entry, index) => {
        const bare = typeof entry === 'number' || typeof entry === 'string';
        const label = String(bare ? (axis === 'x' ? index + 1 : letters(index)) : expand(ctx, entry?.label, variables));
        if (!NAME.test(label)) throw new Error(`grid: ${shown(entry?.label)} is not a usable label. Use letters, digits, "_" and "-".`);
        model.axes.set(label, { label, at: integerOf(ctx, bare ? entry : entry?.at, `grid.${axis}[${index}]`, variables), axis });
      });
    }
  },
};

/** The rectangles a piece of terrain covers: one from from/to, or several given as regions. */
interface Footprint {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function terrainFootprints(args: StepArgs): Footprint[] {
  const rectangle = (from: unknown, to: unknown, label: string): Footprint => {
    const a = planOnly(from, `${label}.from`);
    const b = planOnly(to, `${label}.to`);
    return { minX: Math.min(a[0], b[0]), maxX: Math.max(a[0], b[0]), minZ: Math.min(a[1], b[1]), maxZ: Math.max(a[1], b[1]) };
  };
  if (args.regions !== undefined) {
    if (args.from !== undefined || args.to !== undefined) throw new Error('terrain: regions is an alternative to from/to. Give only one footprint.');
    const list = Array.isArray(args.regions) ? args.regions : [args.regions];
    if (!list.length) throw new Error('terrain: regions needs at least one rectangle.');
    return list.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`terrain: regions[${index}] must be { from: [x, z], to: [x, z] }.`);
      const record = entry as Record<string, unknown>;
      return rectangle(record.from, record.to, `terrain regions[${index}]`);
    });
  }
  if (args.from === undefined || args.to === undefined) throw new Error('terrain: give from and to for the footprint, or regions for several rectangles.');
  return [rectangle(args.from, args.to, 'terrain')];
}

/** Sweep the rectangle edges and merge X intervals within each band of Z rows. */
function* footprintBands(footprints: Footprint[]) {
  const edges = footprints.flatMap(rect => [
    { z: rect.minZ, rect, starts: true },
    { z: rect.maxZ + 1, rect, starts: false },
  ]).sort((a, b) => a.z - b.z);
  const active = new Set<Footprint>();
  for (let i = 0; i < edges.length;) {
    const start = edges[i].z;
    do {
      const { rect, starts } = edges[i++];
      if (starts) active.add(rect);
      else active.delete(rect);
    } while (i < edges.length && edges[i].z === start);
    if (!active.size) continue;

    const intervals: [number, number][] = [];
    for (const { minX, maxX } of [...active].sort((a, b) => a.minX - b.minX)) {
      const last = intervals.at(-1);
      if (last && minX <= last[1] + 1) last[1] = Math.max(last[1], maxX);
      else intervals.push([minX, maxX]);
    }
    yield { start, end: edges[i].z, intervals };
  }
}

const terrain: Step = {
  op: 'terrain',
  summary: 'A stretch of ground: a height field of noise and an expression, layered like a world, with water and shores. The footprint may be several rectangles, and parts of it may be left out.',
  part: true,
  args: {
    from: { type: 'plan2', description: 'Corner cell [x, z]. With to it is the whole footprint; regions is the alternative.' },
    to: { type: 'plan2', description: 'Opposite corner cell [x, z].' },
    regions: { type: 'any', description: 'The footprint as several rectangles: [{ from: [x, z], to: [x, z] }, …]. They share one height field and one surface, so the ground runs across them without a seam. An alternative to from/to.' },
    exclude: { type: 'any', description: 'Parts of the plan left alone: [{ from: [x, z], to: [x, z], shape?: "box"|"ellipse"|"circle" }, …]. Nothing is written there and nothing above the surface is cleared either. The height field still runs through, so the ground around the hole fits it.' },
    exclude_plan: { type: 'any', description: 'Leave the world-space footprint of site plan regions selected by rule: "preserve", "keep_clear", "reserve", "guide", "all", or a list of those rules.' },
    exclude_regions: { type: 'any', description: 'Leave the footprint of these site plan regions alone, by id: "base" or ["base", "yard"].' },
    y: { ...LEVEL, default: VANILLA_SURFACE_Y, description: 'Mean surface Y (default 63, vanilla Overworld surface above sea level 62). The expression and the noise count from it.' },
    height: { type: 'string', raw: true, description: 'Expression for surface Y before noise: "= y + 4 * v * v". x and z are column centers in the current frame (world at the top level, local inside a component or assembly). u and v run across the footprint’s bounding rectangle in X and Z. y is the base Y. The result is surface Y in the same frame.' },
    noise: { type: 'any', description: 'Relief around it: { amplitude, scale, octaves }. true for amplitude 6 over 24 cells with 4 octaves.' },
    thickness: { type: 'integer', default: 6, description: 'Rows of ground written under the surface. Nothing below them is touched.' },
    layers: { type: 'any', description: '{ surface, filler, deep, filler_depth }. Defaults: grass_block over 3 rows of dirt over stone. Each layer takes a material or a mix; a mix is drawn per cell, so a mixed ground comes out speckled.' },
    cliff: { type: 'material', description: 'Takes the place of the surface where the ground steps by two blocks or more. A mix is drawn per cell, so a mixed cliff comes out speckled.' },
    water: { type: 'scalar', description: 'Sea level Y: the top row of the water (vanilla Overworld sea level is 62). Air up to here becomes water, and ground level with it or just above takes the beach material.' },
    beach: { type: 'material', description: 'Surface material under and beside water. Default sand. A mix is drawn per cell, so a mixed shore comes out speckled.' },
    clear: { type: 'boolean', default: false, description: 'Also remove whatever stands above the surface, up to the highest point of the ground.' },
    seed: { type: 'any', description: '64-bit world seed (integer or string) for the Perlin noise. Leave it empty to use the project seed: the same seed, base Y, expression and noise give the same height at the same world coordinates, in every call and in every project that shares the seed.' },
  },
  plan(args, ctx) {
    const footprints = terrainFootprints(args);
    const { minX, maxX, minZ, maxZ } = footprints.reduce((bounds, rect) => ({
      minX: Math.min(bounds.minX, rect.minX), maxX: Math.max(bounds.maxX, rect.maxX),
      minZ: Math.min(bounds.minZ, rect.minZ), maxZ: Math.max(bounds.maxZ, rect.maxZ),
    }));
    const y = coordinate(args.y, 'y');
    const thickness = count(args.thickness, 'thickness');
    const noise = args.noise === true ? {} : args.noise ?? null;
    const amplitude = noise ? (noise.amplitude ?? 6) : 0;
    const scale = noise?.scale ?? 24;
    const terrainSeed = args.seed === undefined ? ctx.worldSeed : parseWorldSeed(args.seed);
    const layerSeed = args.seed === undefined ? ctx.seed : hashSeed(terrainSeed);
    if (!(amplitude >= 0) || !(scale > 0)) throw new Error('terrain: noise amplitude must be 0 or more and its scale more than 0.');
    const layer = (spec: unknown, fallback: unknown, label: string) => picker(ctx.materials.resolve(spec ?? fallback, `terrain ${label}`), layerSeed);
    const layers = args.layers ?? {};
    const grass = layer(layers.surface, 'grass_block', 'surface');
    const dirt = layer(layers.filler, 'dirt', 'filler');
    const rock = layer(layers.deep, 'stone', 'deep');
    const fillerDepth = count(layers.filler_depth ?? 3, 'layers.filler_depth', 0);
    const cliff = args.cliff ? layer(args.cliff, null, 'cliff') : null;
    const water = args.water === undefined ? null : coordinate(args.water, 'terrain water');
    const beach = water === null ? null : layer(args.beach, 'sand', 'beach');
    const flow = water === null ? null : ctx.materials.resolve('water', 'terrain water')[0].state;
    const holes = exclusionsOf(args, ctx.sitePlan);
    const world = worldMapper(ctx);
    const excluded = (x: number, z: number): boolean => holeAt(holes, x, z, world);
    const preserves = holes.length ? (x: number, z: number) => excluded(x, z) && footprints.some(rect =>
      x >= rect.minX && x <= rect.maxX && z >= rect.minZ && z <= rect.maxZ) : undefined;
    const heightAt = (px: number, pz: number): number => {
      const [u, v] = [(px - minX) / (maxX - minX + 1), (pz - minZ) / (maxZ - minZ + 1)];
      let base: number | number[] = y;
      if (args.height) {
        try { base = ctx.evaluate(args.height, { x: px, z: pz, u, v, y }); } catch (error) { throw new Error(`terrain: in height: ${(error as Error).message}`, { cause: error }); }
      }
      if (typeof base !== 'number' || !Number.isFinite(base)) throw new Error('terrain: the height expression must work out to a number in x, z, u, v and y.');
      return base + (amplitude ? amplitude * fbm2(px / scale, pz / scale, { seed: terrainSeed, octaves: noise.octaves ?? 4 }) : 0);
    };
    const width = maxX - minX + 1;
    // An integer key identifies the column without allocating anything in the gaps.
    const index = (x: number, z: number) => x - minX + (z - minZ) * width;
    const tops = new Map<number, number>();
    const cap = ctx.blockLimit ?? Infinity;
    const checkMinimumWrites = (columns: number) => {
      if (columns * thickness > cap) throw new Error(`the procedure writes more than ${cap.toLocaleString('en-US')} blocks. Split it into several calls.`);
    };
    let highest = -Infinity, lowest = Infinity;
    let west = Infinity, east = -Infinity, north = Infinity, south = -Infinity;
    let skipped = 0;
    for (const { start, end, intervals: band } of footprintBands(footprints)) {
      // A single convex hole covering all four corners covers the whole rectangle.
      const intervals = holes.length ? band.filter(([left, right]) => {
        const covered = holes.some(hole => [left, right].every(x => [start, end - 1].every(z => {
          const [px, pz] = hole.space === 'world' ? world(x, z) : [x, z];
          return hole.contains(px, pz);
        })));
        if (covered) skipped += (right - left + 1) * (end - start);
        return !covered;
      }) : band;
      if (!intervals.length) continue;
      if (!holes.length) {
        const rowWidth = intervals.reduce((size, [left, right]) => size + right - left + 1, 0);
        checkMinimumWrites(tops.size + rowWidth * (end - start));
      }
      for (let z = start; z < end; z++) for (const [left, right] of intervals) {
        for (let x = left; x <= right; x++) {
          if (excluded(x, z)) { skipped++; continue; }
          checkMinimumWrites(tops.size + 1);
          const top = Math.floor(heightAt(x + 0.5, z + 0.5));
          tops.set(index(x, z), top);
          highest = Math.max(highest, top);
          lowest = Math.min(lowest, top);
          west = Math.min(west, x);
          east = Math.max(east, x);
          north = Math.min(north, z);
          south = Math.max(south, z);
        }
      }
    }
    const metrics = { columns: tops.size + skipped, excluded: skipped };
    if (!tops.size) return { box: null, metrics, preserves, emit() {} };

    const beside = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    const inside = (x: number, z: number): boolean => x >= minX && x <= maxX && z >= minZ && z <= maxZ;
    // Pure noise can sample across chunk borders. A neighbor in a gap or a hole still shapes the edge.
    const neighborTop = (x: number, z: number) => (inside(x, z) ? tops.get(index(x, z)) : undefined) ?? Math.floor(heightAt(x + 0.5, z + 0.5));
    const box = boxBetween([west, lowest - thickness + 1, north], [east, Math.max(highest, water ?? -Infinity), south]);
    return {
      box,
      metrics,
      preserves,
      emit({ put }) {
        for (const [key, top] of tops) {
          const x = minX + key % width, z = minZ + Math.floor(key / width);
          const around = args.height ? beside.filter(([dx, dz]) => inside(x + dx, z + dz)) : beside;
          const steep = cliff && around.some(([dx, dz]) => Math.abs(neighborTop(x + dx, z + dz) - top) >= 2);
          // Ground level with the water, or one above it beside such ground, takes the beach material.
          const shore = beach && top <= (water as number) + 1 && (top <= (water as number) || around.some(([dx, dz]) => neighborTop(x + dx, z + dz) <= (water as number)));
          for (let row = 0; row < thickness; row++) {
            put(x, top - row, z, (row > 0 ? row <= fillerDepth ? dirt : rock : steep ? cliff! : shore ? beach! : grass)(x, top - row, z));
          }
          if (args.clear) for (let row = top + 1; row <= highest; row++) put(x, row, z, null);
          if (water !== null) for (let row = top + 1; row <= water; row++) put(x, row, z, flow);
        }
      },
    };
  },
};

const fill: Step = {
  op: 'fill',
  summary: 'A box of one material: solid, hollow like a room, or only its twelve edges.',
  part: true,
  args: {
    from: { type: 'position', required: true, description: 'Corner cell [x, y, z].' },
    to: { type: 'position', required: true, description: 'Opposite corner cell [x, y, z].' },
    mode: { type: 'solid|hollow|frame', default: 'solid', description: 'hollow keeps the shell and clears the inside; frame lays only the edges and leaves the rest.' },
    material: { ...MATERIAL, required: true },
  },
  plan(args, ctx) {
    const box = boxOf(args.from, args.to, 'fill');
    const state = picker(ctx.materials.resolve(args.material, 'fill material'), ctx.seed);
    const { min, max } = box;
    const on = (value: number, axis: number): boolean => value === min[axis] || value === max[axis];
    return {
      box,
      emit({ put }) {
        for (const [x, y, z] of cellsOf(box)) {
          const edges = [on(x, 0), on(y, 1), on(z, 2)];
          if (args.mode === 'frame') { if (edges.filter(Boolean).length < 2) continue; }
          else if (args.mode === 'hollow' && !edges.some(Boolean)) { put(x, y, z, null); continue; }
          put(x, y, z, state(x, y, z));
        }
      },
    };
  },
};

const clear: Step = {
  op: 'clear',
  summary: 'Removes every block in a box, or only those of the given materials.',
  args: {
    from: { type: 'position', required: true, description: 'Corner cell [x, y, z].' },
    to: { type: 'position', required: true, description: 'Opposite corner cell [x, y, z].' },
    only: { type: 'any', description: 'A block ID or a list of them: only those go. Default: everything.' },
  },
  plan(args, ctx) {
    const box = boxOf(args.from, args.to, 'clear');
    const only = args.only === undefined ? null : namesOf(args.only, 'clear only');
    return {
      box,
      emit({ put }) {
        for (const [x, y, z] of cellsOf(box)) if (!only || matches(ctx.view.get(x, y, z), only)) put(x, y, z, null);
      },
    };
  },
};

const replace: Step = {
  op: 'replace',
  summary: 'Swaps blocks in a box for another material: all of them, the exposed or the buried ones, or a weathered share of them.',
  args: {
    from: { type: 'position', required: true, description: 'Corner cell [x, y, z].' },
    to: { type: 'position', required: true, description: 'Opposite corner cell [x, y, z].' },
    find: { type: 'any', description: 'A block ID or a list of them. Default: every block.' },
    with: { ...MATERIAL, required: true },
    exposure: { type: 'any|exposed|buried', default: 'any', description: 'exposed: a face touches air or a see-through block. buried: none does.' },
    amount: { type: 'scalar', description: 'Share of the matching cells to change, from 0 to 1, picked by noise. Default 1, all of them.' },
    scale: { type: 'scalar', default: 4, description: 'Cell size of the noise that picks them.' },
    bias: { type: 'none|low|high', default: 'none', description: 'Change more of the low cells, as damp weathering, or of the high ones.' },
  },
  plan(args, ctx) {
    const box = boxOf(args.from, args.to, 'replace');
    const find = args.find === undefined ? null : namesOf(args.find, 'replace find');
    const state = picker(ctx.materials.resolve(args.with, 'replace with'), ctx.seed);
    const amount = fraction(args.amount ?? 1, 'replace amount');
    const scale = positive(args.scale, 'replace scale');
    const { min, max } = box;
    const span = Math.max(1, max[1] - min[1]);
    const open = (state: BlockState | null | undefined): boolean => !state || !isFullCube(state) || SEE_THROUGH.test(state.name);
    return {
      box,
      emit({ put }) {
        for (const [x, y, z] of cellsOf(box)) {
          const before = ctx.view.get(x, y, z);
          if (!before || find && !matches(before, find)) continue;
          const exposed = FACES.some(([dx, dy, dz]) => open(ctx.view.get(x + dx, y + dy, z + dz)));
          if (args.exposure === 'exposed' ? !exposed : args.exposure === 'buried' ? exposed : false) continue;
          if (amount < 1) {
            const share = (noise2((x + 0.5) / scale + y * 0.618, (z + 0.5) / scale - y * 0.414, ctx.worldSeed) + 1) / 2;
            const lift = args.bias === 'low' ? 1.5 - (y - min[1]) / span : args.bias === 'high' ? 0.5 + (y - min[1]) / span : 1;
            if (share > Math.min(1, amount * lift)) continue;
          }
          put(x, y, z, state(x, y, z));
        }
      },
    };
  },
};

const set: Step = {
  op: 'set',
  summary: 'Writes one material into listed cells.',
  args: {
    cells: { type: 'any', required: true, description: 'Cells [[x, y, z], …] to write.' },
    material: { ...MATERIAL, required: true },
  },
  plan(args, ctx) {
    if (!Array.isArray(args.cells) || !args.cells.length) throw new Error('set: cells must list [x, y, z] cells.');
    const cells = args.cells.map((entry: unknown, index: number) => cell(entry, `set cells[${index}]`));
    const state = picker(ctx.materials.resolve(args.material, 'set material'), ctx.seed);
    return {
      box: boxOfPoints(cells),
      emit({ put }) {
        for (const [x, y, z] of cells) put(x, y, z, state(x, y, z));
      },
    };
  },
};

const scatter: Step = {
  op: 'scatter',
  summary: 'Plants or litter over the ground in an area: a share of the ground cells get a block, gathered in patches.',
  args: {
    from: { type: 'plan2', required: true, description: 'Corner cell [x, z].' },
    to: { type: 'plan2', required: true, description: 'Opposite corner cell [x, z].' },
    y: { ...LEVEL, description: 'Lowest row to search for the surface. Default: the lowest block of the scene.' },
    height: { type: 'integer', description: 'Rows to search above it. Default: up to the highest block.' },
    material: { ...MATERIAL, required: true },
    density: { type: 'scalar', default: 0.2, description: 'Share of the ground cells that get a block, from 0 to 1, patches included.' },
    patch: { type: 'scalar', default: 6, description: 'Cell size of the patches. 0 scatters cell by cell.' },
    on: { type: 'any', description: 'Only on these ground blocks: an ID or a list of them.' },
    offset: { type: 'integer', default: 0, description: 'Rows to move the block down from the cell above the ground. Negative values sink it into the ground, replacing it.' },
  },
  plan(args, ctx) {
    const [a, b] = [planOnly(args.from, 'scatter from'), planOnly(args.to, 'scatter to')];
    const [minX, maxX] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
    const [minZ, maxZ] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
    const state = picker(ctx.materials.resolve(args.material, 'scatter material'), ctx.seed);
    const density = fraction(args.density, 'scatter density');
    const patch = args.patch ?? 6;
    if (!(patch >= 0)) throw new Error('scatter: patch must be 0 or more.');
    const on = args.on === undefined ? null : namesOf(args.on, 'scatter on');
    const bounds = ctx.view.bounds;
    const low = args.y === undefined ? bounds?.min[1] : coordinate(args.y, 'scatter y');
    if (low === undefined) throw new Error('scatter: the scene has no blocks to scatter on. Give y and height.');
    const high = args.height === undefined ? bounds?.max[1] ?? low : low + count(args.height, 'scatter height') - 1;
    // Cells under the threshold of the noise field, a share of them equal to the density wanted.
    const cut = density <= 0 ? -Infinity : density >= 1 ? Infinity : noiseCut(density);
    return {
      box: { min: [minX, low, minZ], max: [maxX, high, maxZ], size: [maxX - minX + 1, high - low + 1, maxZ - minZ + 1] },
      emit({ put }) {
        for (let z = minZ; z <= maxZ; z++) {
          for (let x = minX; x <= maxX; x++) {
            const ground = ctx.view.top(x, z, low, high);
            if (ground === null) continue;
            const soil = ctx.view.get(x, ground, z);
            if (on ? !matches(soil, on) : !bears(soil)) continue;
            const value = (noise2(patch > 0 ? (x + 0.5) / patch : x * 7.31 + 3.1, patch > 0 ? (z + 0.5) / patch : z * 5.77 + 1.7, ctx.worldSeed) + 1) / 2;
            if (value > cut) continue;
            // What stands on the ground goes a row above it; a plant already there is replaced in its cell.
            const target = ground + Number(bears(soil)) + (args.offset ?? 0);
            // Above the ground a full block keeps its cell; at or under it the block is sunk into the ground.
            if (target > ground && isFullCube(ctx.view.get(x, target, z))) continue;
            put(x, target, z, state(x, target, z));
          }
        }
      },
    };
  },
};

const bears = (state: BlockState | null): boolean => isFullCube(state) || GROUND.test(state!.name) || (['slab', 'stairs'] as (string | null)[]).includes(classify(state));

// The noise field, sampled once: the value below which a given share of any stretch of it lies.
let sample: number[] | null = null;
const noiseCut = (share: number): number => {
  sample ??= sampleNoise();
  return sample[Math.min(sample.length - 1, Math.floor(share * sample.length))];
};
function sampleNoise() {
  // Two irrational strides spread the samples over the field without a regular grid for it to alias with.
  const values = Array.from({ length: 4096 }, (_, index) => (noise2(((index * 0.7548776662) % 1) * 64, ((index * 0.5698402909) % 1) * 64, 0) + 1) / 2);
  return values.sort((left, right) => left - right);
}

const TREES: Record<string, string> = { oak: 'round', birch: 'round', spruce: 'cone', jungle: 'umbrella', acacia: 'umbrella', dark_oak: 'round', cherry: 'round', mangrove: 'round' };
const SHAPES: Record<string, number[]> = { round: [5, 2], cone: [7, 3], umbrella: [6, 4], bush: [2, 3] };

const tree: Step = {
  op: 'tree',
  summary: 'A tree of logs and leaves, standing on the ground or from a row you name.',
  part: true,
  args: {
    at: { type: 'plan', required: true, description: 'Trunk cell [x, z]. Without y, the tree stands on the highest block there.' },
    y: { ...LEVEL, description: 'Row of the trunk’s base. Default: one above the ground.' },
    kind: { type: 'oak|birch|spruce|jungle|acacia|dark_oak|cherry|mangrove', default: 'oak', description: 'The wood of the logs and leaves, and the shape where shape is not given.' },
    shape: { type: 'round|cone|umbrella|bush', description: 'round: a broad crown. cone: a spire of tiers. umbrella: a flat, wide crown. bush: a low, broad one.' },
    height: { type: 'integer', description: 'Rows of trunk. Default 5 for round, 7 for a cone, 6 for an umbrella, 2 for a bush.' },
    radius: { type: 'integer', description: 'Radius of the crown in cells. Default 2 for round, 4 for an umbrella, 3 for the others.' },
    log: MATERIAL,
    leaves: MATERIAL,
  },
  plan(args, ctx) {
    const [x, z, given] = plan(args.at, 'tree at');
    const kind = args.kind ?? 'oak';
    if (!Object.hasOwn(TREES, kind)) throw new Error(`tree: kind must be one of ${Object.keys(TREES).join(', ')}.`);
    const shape = args.shape ?? TREES[kind];
    if (!Object.hasOwn(SHAPES, shape)) throw new Error(`tree: shape must be one of ${Object.keys(SHAPES).join(', ')}.`);
    const height = count(args.height ?? SHAPES[shape][0], 'tree height');
    const radius = count(args.radius ?? SHAPES[shape][1], 'tree radius');
    // The trunk starts where at or y says, or one row above whatever stands highest there.
    let base = given ?? (args.y === undefined ? undefined : coordinate(args.y, 'tree y'));
    if (base === undefined) {
      const bounds = ctx.view.bounds;
      const ground = bounds ? ctx.view.top(x, z, bounds.min[1], bounds.max[1]) : null;
      if (ground === null) throw new Error('tree: nothing stands under at to grow on. Give y.');
      base = ground + 1;
    }
    const log = ctx.materials.detail(args.log ?? `${kind}_log`, { axis: 'y' }, 'tree log');
    const leaves = ctx.materials.detail(args.leaves ?? `${kind}_leaves`, { persistent: 'true' }, 'tree leaves');
    const crown = new Map<string, 'log' | 'leaves'>();
    // Logs win over leaves where they share a cell.
    const lay = (cx: number, cy: number, cz: number, what: 'log' | 'leaves') => {
      const key = `${cx},${cy},${cz}`;
      if (what === 'log' || !crown.has(key)) crown.set(key, what);
    };
    for (let row = 0; row < height; row++) lay(x, base + row, z, 'log');
    const top = base + height - 1;
    const ragged = (cx: number, cy: number, cz: number, share: number): boolean => noise2(cx * 3.7 + cy * 0.91, cz * 4.3 - cy * 1.13, ctx.worldSeed) < share;
    const disc = (cy: number, reach: number, trim: boolean) => {
      for (let dz = -reach; dz <= reach; dz++) {
        for (let dx = -reach; dx <= reach; dx++) {
          const ring = Math.max(Math.abs(dx), Math.abs(dz));
          const corner = Math.abs(dx) === ring && Math.abs(dz) === ring;
          // Corners come off the wide rings, and the lowest layer of a crown also thins at its rim.
          if (ring > 1 && corner && ragged(x + dx, cy, z + dz, trim ? 0.9 : 0.4)) continue;
          if (trim && ring === reach && !corner && ragged(z + dz, cy, x + dx, 0.3)) continue;
          lay(x + dx, cy, z + dz, 'leaves');
        }
      }
    };
    if (shape === 'round') {
      for (let dy = -radius; dy <= 1; dy++) disc(top + dy, dy < 0 ? radius : Math.max(1, radius - 1), dy === -radius);
    } else if (shape === 'bush') {
      for (let dy = -1; dy <= 1; dy++) disc(top + dy, Math.max(1, radius - dy - 1), dy === -1);
    } else if (shape === 'cone') {
      lay(x, top + 1, z, 'leaves');
      for (let dy = 1; dy <= height - 2; dy++) {
        const reach = Math.min(radius, dy % 2 ? (dy + 1) / 2 : dy / 2);
        for (let dz = -reach; dz <= reach; dz++) {
          for (let dx = -reach; dx <= reach; dx++) {
            // A spruce hangs its leaves in rings, the corners of the wide ones ragged.
            const corner = Math.abs(dx) === reach && Math.abs(dz) === reach;
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== reach || reach > 1 && corner && ragged(x + dx, top - dy, z + dz, 0.3)) continue;
            lay(x + dx, top - dy, z + dz, 'leaves');
          }
        }
      }
    } else {
      disc(top, radius, true);
      disc(top - 1, radius - 1, false);
    }
    const cells = [...crown].map(([key, what]) => ({ pos: key.split(',').map(Number), state: what === 'log' ? log : leaves }));
    return {
      box: boxOfPoints(cells.map(entry => entry.pos)),
      emit({ put }) {
        for (const { pos: [cx, cy, cz], state } of cells) put(cx, cy, cz, state);
      },
    };
  },
};

const resolve: Step = {
  op: 'resolve',
  summary: 'Settles stair corners and the connections of walls, fences and panes in and around a box, as a block update would in the game.',
  args: {
    from: { type: 'position', required: true, description: 'Corner cell [x, y, z].' },
    to: { type: 'position', required: true, description: 'Opposite corner cell [x, y, z].' },
  },
  plan(args, ctx) {
    const box = boxOf(args.from, args.to, 'resolve');
    const { settle } = createResolver(ctx.view);
    return {
      box,
      emit({ put }) {
        const around = boxOf(box.min.map(value => value - 1), box.max.map(value => value + 1));
        for (const [x, y, z] of cellsOf(around)) {
          const before = ctx.view.get(x, y, z);
          const after = settle(x, y, z, before);
          if (after && after !== before) put(x, y, z, after);
        }
      },
    };
  },
};

export default [levels, grid, terrain, fill, clear, replace, set, scatter, tree, resolve];
