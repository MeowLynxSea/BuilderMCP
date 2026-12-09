import limits from '../../mcp-limits.json' with { type: 'json' };
import { isAir, MAX_COORDINATE } from '../../core/scene.ts';
import { picker } from '../materials.ts';
import { exclusionsOf, holeAt, worldMapper } from '../exclusion.ts';
import { boxOf, coordinate, count, plan, positive } from './common.ts';
import type { BlockState, Step } from '../types.ts';

function checkArea(width: number, depth: number, op: string, cap: number) {
  if (!Number.isSafeInteger(width * depth) || width * depth > cap) throw new Error(`${op}: ${width} × ${depth} columns exceed the limit of ${cap}. Use a smaller site.`);
}

const gradeSite: Step = {
  op: 'grade_site',
  summary: 'Cuts and fills the XZ footprint of a building box to a level surface. Reports actual cut and fill block counts.',
  part: true,
  args: {
    from: { type: 'plan', required: true, description: 'Inclusive corner [x, z] or [x, y, z]. Only X and Z define the footprint.' },
    to: { type: 'plan', required: true, description: 'Opposite inclusive corner [x, z] or [x, y, z]. Can be a part reference such as @floor.max.' },
    y: { type: 'integer', required: true, description: 'Y of the top block after grading. Everything above this row in the footprint is cut.' },
    base: { type: 'integer', description: 'Lowest row to fill in empty columns. By default empty columns receive just the surface row. Existing columns fill from their highest block at or below y.' },
    material: { type: 'material', default: 'dirt', description: 'Material used only for new fill. Existing blocks at or below the target are kept. A mix is drawn per cell, so a mixed fill comes out speckled.' },
  },
  plan(args, ctx) {
    const [ax, az] = plan(args.from, 'grade_site.from');
    const [bx, bz] = plan(args.to, 'grade_site.to');
    const y = coordinate(args.y, 'grade_site.y');
    const base = args.base === undefined ? y : coordinate(args.base, 'grade_site.base');
    if (base > y) throw new Error('grade_site: base must be at or below y.');
    const box = boxOf([ax, y, az], [bx, y, bz]);
    const { min, max, size } = box;
    checkArea(size[0], size[2], 'grade_site', ctx.blockLimit ?? limits.buildBlocks.default);
    const mix = ctx.materials.resolve(args.material, 'grade_site material');
    if (mix.some(({ state }) => isAir(state.name))) throw new Error('grade_site: fill material cannot be air.');
    const material = picker(mix, ctx.seed);
    const index = (x: number, z: number) => x - min[0] + size[0] * (z - min[2]);
    const tops = new Map<number, number>();
    const cuts: [number, number, number][] = [];
    for (const [x, by, z, state] of ctx.view.inBox([min[0], -MAX_COORDINATE, min[2]], [max[0], MAX_COORDINATE, max[2]])) {
      if (!state || isAir(state.name)) continue;
      if (by > y) cuts.push([x, by, z]);
      else {
        const key = index(x, z);
        if (by > (tops.get(key) ?? -Infinity)) tops.set(key, by);
      }
    }
    const metrics = { cut: cuts.length, fill: 0 };
    return {
      box, metrics, refs: { surface_y: y },
      emit({ put }) {
        for (const [x, by, z] of cuts) put(x, by, z, null);
        for (let z = min[2]; z <= max[2]; z++) for (let x = min[0]; x <= max[0]; x++) {
          const top = tops.get(index(x, z));
          for (let by = top === undefined ? base : top + 1; by <= y; by++) {
            put(x, by, z, material(x, by, z));
            metrics.fill++;
          }
        }
      },
    };
  },
};

function asciiDem(text: string, cap: number): (number | null)[][] {
  const header = new Map<string, number>();
  const lines = text.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let start = 0;
  for (const line of lines) {
    const [key, raw, extra] = line.toLowerCase().split(/\s+/);
    if (!/^(ncols|nrows|[xy]ll(?:corner|center)|cellsize|nodata_value)$/.test(key)) break;
    if (!raw || extra !== undefined || !Number.isFinite(Number(raw)) || header.has(key)) throw new Error(`import_heightmap: invalid ASCII DEM header ${key}.`);
    header.set(key, Number(raw));
    start++;
  }
  const width = count(header.get('ncols') ?? NaN, 'ASCII DEM ncols');
  const depth = count(header.get('nrows') ?? NaN, 'ASCII DEM nrows');
  checkArea(width, depth, 'import_heightmap', cap);
  if (!(header.has('xllcorner') && header.has('yllcorner') || header.has('xllcenter') && header.has('yllcenter')) || !(Number(header.get('cellsize')) > 0)) throw new Error('import_heightmap: ASCII DEM needs a lower-left origin and positive cellsize.');
  if (lines.length - start !== depth) throw new Error(`import_heightmap: ASCII DEM needs ${depth} data rows.`);
  const nodata = header.get('nodata_value') ?? -9999;
  return lines.slice(start).map(line => {
    const cells = line.split(/\s+/).map(Number);
    if (cells.length !== width) throw new Error(`import_heightmap: ASCII DEM data rows need ${width} samples.`);
    return cells.map(value => value === nodata ? null : value);
  });
}

function contourGrid(input: unknown, width: number, depth: number, cap: number): number[][] {
  checkArea(width, depth, 'import_heightmap', cap);
  if (!Array.isArray(input) || !input.length) throw new Error('import_heightmap: contours must be a nonempty list of { y, points }.');
  let segments = 0;
  const lines = input.map((line, index) => {
    if (!Number.isFinite(line?.y) || !Array.isArray(line.points) || line.points.length < 2) throw new Error(`import_heightmap: contour ${index + 1} needs finite y and at least two [x, z] points.`);
    segments += line.points.length - 1;
    if (width * depth * segments > 10_000_000) throw new Error('import_heightmap: contour interpolation exceeds 10,000,000 segment checks. Simplify the lines or use a smaller grid.');
    const points = line.points.map((point: unknown) => {
      if (!Array.isArray(point) || point.length !== 2 || point.some(n => !Number.isFinite(n) || Math.abs(n) > MAX_COORDINATE)) throw new Error('import_heightmap: contour points must be finite [x, z] offsets within the coordinate limit.');
      return point as [number, number];
    });
    return { y: line.y as number, points: points as [number, number][] };
  });
  return Array.from({ length: depth }, (_, z) => Array.from({ length: width }, (_, x) => {
    let sum = 0;
    let weights = 0;
    for (const { y, points } of lines) {
      let distance = Infinity;
      for (let i = 1; i < points.length; i++) {
        const [ax, az] = points[i - 1];
        const [bx, bz] = points[i];
        const dx = bx - ax, dz = bz - az;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
        distance = Math.min(distance, (x - ax - t * dx) ** 2 + (z - az - t * dz) ** 2);
      }
      if (distance < 1e-12) return y;
      sum += y / distance;
      weights += 1 / distance;
    }
    return sum / weights;
  }));
}

const importHeightmap: Step = {
  op: 'import_heightmap',
  summary: 'Builds layered ground from a height matrix (including Minecraft Y samples), ESRI ASCII DEM text, or contour polylines.',
  part: true,
  args: {
    from: { type: 'plan2', required: true, description: 'Northwest placement corner [x, z]. Samples increase east within a row and south between rows.' },
    heights: { type: 'any', raw: true, description: 'Rectangular matrix of numeric heights, with null for no data. For Minecraft, pass surface block Y (subtract 1 if your samples are first-air Y).' },
    dem: { type: 'string', raw: true, description: 'Inline ESRI ASCII grid text. Each sample maps to one block column; the DEM origin and cellsize are not used to georeference or resample.' },
    contours: { type: 'any', raw: true, description: 'List of { y, points: [[x, z], …] } with local offsets from from. Interpolates by inverse squared distance to each polyline; do not cross lines of different heights.' },
    width: { type: 'integer', description: 'Number of X columns for contours only.' },
    depth: { type: 'integer', description: 'Number of Z rows for contours only.' },
    offset: { type: 'scalar', default: 0, description: 'Vertical offset. Surface Y is round(offset + height × scale).' },
    scale: { type: 'scalar', default: 1, description: 'Positive vertical multiplier (e.g. meters to blocks).' },
    thickness: { type: 'integer', default: 6, description: 'Number of blocks per column including the surface, unless base is given.' },
    base: { type: 'integer', description: 'Fixed lowest written Y, inclusive, instead of thickness. Must not be above any sampled surface.' },
    layers: { type: 'any', description: '{ surface, filler, deep, filler_depth }. Defaults: grass_block over 3 dirt rows over stone. Each layer takes a material or a mix; a mix is drawn per cell, so a mixed ground comes out speckled.' },
    exclude: { type: 'any', description: 'Parts of the plan left alone: [{ from: [x, z], to: [x, z], shape?: "box"|"ellipse"|"circle" }, …]. The columns inside them are not written.' },
    exclude_plan: { type: 'any', description: 'Leave the world-space footprint of site plan regions selected by rule: "preserve", "keep_clear", "reserve", "guide", "all", or a list of those rules.' },
    exclude_regions: { type: 'any', description: 'Leave the footprint of these site plan regions alone, by id: "base" or ["base", "yard"].' },
  },
  plan(args, ctx) {
    const sources = [args.heights, args.dem, args.contours].filter(source => source !== undefined);
    if (sources.length !== 1) throw new Error('import_heightmap: give exactly one of heights, dem, or contours.');
    if (args.contours === undefined && (args.width !== undefined || args.depth !== undefined)) throw new Error('import_heightmap: width and depth are only for contours.');
    const cap = ctx.blockLimit ?? limits.buildBlocks.default;
    const grid: unknown = args.heights ?? (args.dem !== undefined ? asciiDem(args.dem, cap) : contourGrid(args.contours, count(args.width, 'width'), count(args.depth, 'depth'), cap));
    if (!Array.isArray(grid) || !grid.length || !Array.isArray(grid[0]) || !grid[0].length) throw new Error('import_heightmap: heights must be a nonempty rectangular matrix.');
    const [x0, z0] = args.from as number[];
    const width = grid[0].length;
    checkArea(width, grid.length, 'import_heightmap', cap);
    coordinate(x0 + width - 1, 'import_heightmap max X');
    coordinate(z0 + grid.length - 1, 'import_heightmap max Z');
    const scale = positive(args.scale, 'import_heightmap.scale');
    const thickness = count(args.thickness, 'import_heightmap.thickness');
    const base = args.base === undefined ? undefined : coordinate(args.base, 'import_heightmap.base');
    let low = Infinity, high = -Infinity, skipped = 0;
    let west = Infinity, east = -Infinity, north = Infinity, south = -Infinity;
    const holes = exclusionsOf(args, ctx.sitePlan);
    const world = worldMapper(ctx);
    const excluded = (x: number, z: number): boolean => holeAt(holes, x, z, world);
    const preserves = holes.length ? (x: number, z: number) =>
      typeof grid[z - z0]?.[x - x0] === 'number' && excluded(x, z) : undefined;
    const columns: [number, number, number, number][] = [];
    for (const [row, values] of grid.entries()) {
      if (!Array.isArray(values) || values.length !== width) throw new Error('import_heightmap: all data rows must have the same width.');
      for (const [col, value] of values.entries()) {
        if (value === null) continue;
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`import_heightmap: sample [${col}, ${row}] must be a finite number or null.`);
        const top = coordinate(Math.round(args.offset + value * scale), `import_heightmap sample [${col}, ${row}]`);
        const bottom = base ?? coordinate(top - thickness + 1, 'import_heightmap column base');
        if (bottom > top) throw new Error(`import_heightmap: base is above sample [${col}, ${row}].`);
        if (excluded(x0 + col, z0 + row)) { skipped++; continue; }
        columns.push([x0 + col, z0 + row, bottom, top]);
        low = Math.min(low, bottom);
        high = Math.max(high, top);
        west = Math.min(west, x0 + col);
        east = Math.max(east, x0 + col);
        north = Math.min(north, z0 + row);
        south = Math.max(south, z0 + row);
      }
    }
    if (!columns.length && !skipped) throw new Error('import_heightmap: no elevation samples.');
    const layers = args.layers ?? {};
    const layer = (spec: unknown, fallback: string): ((x: number, y: number, z: number) => BlockState) => picker(ctx.materials.resolve(spec ?? fallback, 'import_heightmap layers'), ctx.seed);
    const surface = layer(layers.surface, 'grass_block');
    const filler = layer(layers.filler, 'dirt');
    const deep = layer(layers.deep, 'stone');
    const fillerDepth = count(layers.filler_depth ?? 3, 'layers.filler_depth', 0);
    return {
      box: columns.length ? boxOf([west, low, north], [east, high, south]) : null,
      metrics: { samples: columns.length, no_data: width * grid.length - columns.length - skipped, excluded: skipped },
      preserves,
      emit({ put }) {
        for (const [x, z, bottom, top] of columns) for (let y = bottom; y <= top; y++) {
          put(x, y, z, (y === top ? surface : top - y <= fillerDepth ? filler : deep)(x, y, z));
        }
      },
    };
  },
};

export default [gradeSite, importHeightmap];
