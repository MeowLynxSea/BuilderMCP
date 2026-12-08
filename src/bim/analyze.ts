// Looking at what stands. The audits of the analyze tool report a build as
// text an agent can read: counts, where blocks are, plans, sections and
// elevations drawn in ASCII, and checks a builder would make by eye: whether a
// room is closed, whether the build hangs together, whether there is room to walk.

import limitSettings from '../mcp-limits.json' with { type: 'json' };
import type { BuildScene } from '../core/scene.ts';
import type { BlockState, Box, Model } from './types.ts';

const CHECKS = ['stats', 'find', 'plan', 'section', 'elevation', 'slope', 'enclosure', 'connected', 'clearance'];
const SHARED = ['check', 'from', 'to', 'part', 'limit'];
const FIELDS: Record<string, string[]> = {
  stats: [], find: ['blocks'], plan: ['at'], section: ['axis', 'at'], elevation: ['view'], slope: [],
  enclosure: ['at'], connected: [], clearance: ['at', 'height'],
};
// What a player, light or weather passes through: air, fluids, plants, rails and the other thin or loose blocks.
const PASSABLE = /(?:^|:)air$|water$|lava$|bubble_column|powder_snow|_grass$|short_grass|tall_grass|(?:^|:)fern$|(?:^|:)bush$|_flower$|tulip|orchid|dandelion|allium|azure_bluet|oxeye_daisy|cornflower|wither_rose|_seed$|_sapling$|mushroom$|dead_bush|lily_pad|nether_sprouts|leaf_litter|petals$|wildflowers|eyeblossom|_roots$|_vines$|vines?$|spore_blossom|glow_lichen|sculk_vein|torch$|_rail$|snow_layer|carpet|ladder|scaffolding|tripwire|_pressure_plate$|button$|lever$|sign$|banner$|flower_pot|amethyst_cluster|amethyst_bud|pointed_dripstone|dripleaf|frogspawn|_egg$|_light$|end_rod|string$|cobweb$|sweet_berry/;
const FAMILIES: [RegExp, string][] = [[/_stairs$/, 'stairs'], [/_slab$/, 'slab'], [/_wall$/, 'wall'], [/_fence$/, 'fence'], [/_(pane|bars)$/, 'pane'], [/_door$/, 'door'], [/trapdoor$/, 'trapdoor'], [/_gate$/, 'gate'], [/glass$/, 'glass'], [/_leaves$/, 'leaves'], [/_log$|_wood$/, 'log'], [/^minecraft:(water|bubble_column)$/, 'water'], [/^minecraft:lava$/, 'lava']];
const PLAIN: Record<string, string> = { wall: '+', fence: 'f', pane: ':', gate: 'G', trapdoor: 'T', glass: 'g', leaves: '@', log: 'L', water: '~', lava: '%' };
const STRAIGHT: { facing: Record<string, string>; upper: Record<string, string> } = { facing: { north: '^', south: 'v', west: '<', east: '>' }, upper: { north: 'k', south: 'j', west: 'h', east: 'l' } };
// Letters for everything else, most of them left for the blocks of a build.
const POOL = 'abcdefghijklmnopqrstuvwxyABCDEFGHIJKLMNOPQRSUZ0123456789$&*?';
const SELF_EVIDENT = /_stairs$|_slab$|_door$|_wall$|_fence$|_(pane|bars)$/;
const NEIGHBOURS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const number = (value: number): string => value.toLocaleString('en-US');
const span = (min: number, max: number): string => min === max ? `${min}` : `${min}..${max}`;
const cellText = (min: number[], max: number[]): string => `x ${span(min[0], max[0])}, y ${span(min[1], max[1])}, z ${span(min[2], max[2])}`;
const many = (count: number, word: string): string => `${number(count)} ${word}${count === 1 ? '' : 's'}`;

/** The options of one check, as they arrive: every field unchecked. */
interface AnalyzeQuery {
  check?: unknown;
  blocks?: unknown;
  at?: unknown;
  axis?: unknown;
  view?: unknown;
  part?: unknown;
  from?: unknown;
  to?: unknown;
  limit?: unknown;
  height?: unknown;
}

function fail(message: string): never {
  throw new Error(message);
}

/** One character for each block, the same across a build. Stairs, slabs and doors say which way they face. */
function marks(): (state: BlockState | null) => string {
  const plain = new Map<string, string>();
  const cache = new WeakMap<BlockState, string>();
  const used = new Set<string>([...Object.values(PLAIN), 'D', 'd', '-', '_', '=', 'x', 'X', 'S', ...Object.values(STRAIGHT.facing), ...Object.values(STRAIGHT.upper)]);
  return (state: BlockState | null): string => {
    if (!state) return '.';
    const cached = cache.get(state);
    if (cached !== undefined) return cached;
    const properties = state.properties ?? {};
    const family = FAMILIES.find(([pattern]) => pattern.test(state.name))?.[1];
    let result: string;
    if (family === 'stairs') {
      if (properties.shape && properties.shape !== 'straight') result = properties.shape.startsWith('inner') ? 'x' : 'X';
      else result = (properties.half === 'top' ? STRAIGHT.upper : STRAIGHT.facing)[properties.facing] ?? 'S';
    } else if (family === 'slab') result = ({ bottom: '-', top: '_', double: '=' } as Record<string, string>)[properties.type] ?? '=';
    else if (family === 'door') result = properties.half === 'upper' ? 'd' : 'D';
    else if (family) result = PLAIN[family];
    else {
      const mark = plain.get(state.name);
      if (mark !== undefined) result = mark;
      else {
        const chosen = [...POOL].find(candidate => !used.has(candidate)) ?? '?';
        used.add(chosen);
        plain.set(state.name, chosen);
        result = chosen;
      }
    }
    cache.set(state, result);
    return result;
  };
}

const passableCache = new WeakMap<BlockState, boolean>();
const isPassable = (state: BlockState | null): boolean => {
  if (!state) return true;
  let cached = passableCache.get(state);
  if (cached === undefined) {
    cached = PASSABLE.test(state.name);
    passableCache.set(state, cached);
  }
  return cached;
};

/**
 * Runs one audit over the scene, or over a box or a part of it, and returns it as text.
 */
export function analyze(scene: BuildScene, query: unknown, { limits = {}, model }: { limits?: Record<string, number>; model?: Model } = {}): string {
  if (!query || typeof query !== 'object' || Array.isArray(query)) fail('analyze needs a check and its options.');
  const q = query as AnalyzeQuery;
  const check = q.check as string;
  if (!CHECKS.includes(check)) fail(`analyze: check must be one of ${CHECKS.join(', ')}.`);
  const unknown = Object.keys(q).filter(field => !SHARED.includes(field) && !FIELDS[check].includes(field));
  if (unknown.length) fail(`analyze: unknown option ${unknown.map(field => `"${field}"`).join(', ')} for ${check}. Accepted: ${[...SHARED, ...FIELDS[check]].join(', ')}.`);
  if (!scene.blocks.size) fail('The scene has no blocks to analyze.');
  const limit = Number(q.limit ?? 12);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('analyze: limit must be an integer from 1 to 100.');
  const blocks = scene.blocks;
  const at = (x: number, y: number, z: number): BlockState | null => blocks.stateAt(x, y, z) ?? null;
  const name = (state: BlockState): string => state.name.replace(/^minecraft:/, '');
  const lines: string[] = [];

  let box = scene.bounds as Box;
  if (q.part !== undefined) {
    const part = model?.parts.get(String(q.part));
    if (!part?.box) fail(`analyze: there is no part "${q.part}" with blocks. model(action: "list") names the parts.`);
    box = part.box;
  }
  if (q.from !== undefined || q.to !== undefined) {
    const corner = (value: unknown, label: string): number[] => {
      if (!Array.isArray(value) || value.length !== 3 || value.some(n => !Number.isInteger(n))) fail(`analyze: ${label} must be [x, y, z] with three integers.`);
      return value;
    };
    const from = q.from === undefined ? box.min : corner(q.from, 'from');
    const to = q.to === undefined ? box.max : corner(q.to, 'to');
    box = { min: from.map((n, axis) => Math.max(n, box.min[axis])), max: to.map((n, axis) => Math.min(n, box.max[axis])) } as Box;
  }
  if (box.min.some((n, axis) => n > box.max[axis])) fail('analyze: the box lies outside the scene, or outside the part.');
  const size = box.min.map((n, axis) => box.max[axis] - n + 1);
  const within = (pos: number[]): boolean => pos.every((n, axis) => n >= box.min[axis] && n <= box.max[axis]);

  if (check === 'stats') {
    const kinds = blocks.countByNameInBox(box);
    const total = [...kinds.values()].reduce((sum, count) => sum + count, 0);
    const ranked = [...kinds].sort((left, right) => right[1] - left[1]);
    const volume = size[0] * size[1] * size[2];
    lines.push(`${cellText(box.min, box.max)}: ${size.join(' × ')}`, `${many(total, 'block')} in ${many(kinds.size, 'kind')}; ${many(volume - total, 'air cell')} inside the bounds, ${(100 * total / volume).toFixed(1)}% filled.`, 'Materials:');
    ranked.slice(0, limit).forEach(([block, count]) => lines.push(`  ${name({ name: block }).padEnd(36)}${number(count).padStart(8)}  ${(100 * count / total).toFixed(1)}%`));
    const rest = ranked.slice(limit);
    if (rest.length) lines.push(`  … and ${many(rest.length, 'more kind')} with ${many(rest.reduce((sum, [, count]) => sum + count, 0), 'block')}`);
    return lines.join('\n');
  }

  if (check === 'find') {
    if (q.blocks === undefined || q.blocks === null) fail('analyze: find needs blocks, a block ID or a list of them.');
    const wanted = (Array.isArray(q.blocks) ? q.blocks : [q.blocks]).map(block => String(typeof block === 'string' ? block : (block as { name?: unknown } | undefined)?.name ?? '').replace(/^(?!minecraft:)(?![a-z0-9_.-]+:)/, 'minecraft:'));
    if (wanted.some(block => !/^minecraft:[a-z0-9_.-]+$/.test(block))) fail(`analyze: find needs block IDs such as "oak_door", got ${wanted.filter(block => !/^minecraft:[a-z0-9_.-]+$/.test(block)).join(', ')}.`);
    const found = new Map<string, { count: number; low: number[]; high: number[]; sample: string[] }>(
      wanted.map(block => [block, { count: 0, low: [Infinity, Infinity, Infinity], high: [-Infinity, -Infinity, -Infinity], sample: [] }])
    );
    for (const sectionKey of blocks.keysInBox(box)) {
      const cuboid = blocks.cuboid(sectionKey);
      if (cuboid && !found.has(cuboid.state.name)) continue;
      for (const { pos, state } of blocks.sectionValues(sectionKey)) {
        const entry = found.get(state.name);
        if (!entry || !within(pos)) continue;
        entry.count++;
        if (pos[0] < entry.low[0]) entry.low[0] = pos[0];
        if (pos[1] < entry.low[1]) entry.low[1] = pos[1];
        if (pos[2] < entry.low[2]) entry.low[2] = pos[2];
        if (pos[0] > entry.high[0]) entry.high[0] = pos[0];
        if (pos[1] > entry.high[1]) entry.high[1] = pos[1];
        if (pos[2] > entry.high[2]) entry.high[2] = pos[2];
        if (entry.sample.length < limit) entry.sample.push(`${pos[0]},${pos[1]},${pos[2]}`);
      }
    }
    for (const [block, entry] of found) {
      if (!entry.count) { lines.push(`${name({ name: block })}: none`); continue; }
      lines.push(`${name({ name: block })}: ${many(entry.count, 'block')}, ${cellText(entry.low, entry.high)}`, `  ${entry.sample.map(key => `[${key}]`).join(' ')}${entry.count > limit ? ` … and ${number(entry.count - limit)} more` : ''}`);
    }
    return lines.join('\n');
  }

  if (check === 'connected') {
    const seen = new Set<string>();
    const pieces: { count: number; low: number[]; high: number[] }[] = [];
    for (const start of blocks.keys()) {
      if (seen.has(start)) continue;
      seen.add(start);
      const queue = [start];
      const low = [Infinity, Infinity, Infinity];
      const high = [-Infinity, -Infinity, -Infinity];
      let count = 0;
      for (let index = 0; index < queue.length; index++) {
        const key = queue[index];
        const first = key.indexOf(',');
        const second = key.indexOf(',', first + 1);
        const x = Number(key.slice(0, first)), y = Number(key.slice(first + 1, second)), z = Number(key.slice(second + 1));
        if (x < box.min[0] || x > box.max[0] || y < box.min[1] || y > box.max[1] || z < box.min[2] || z > box.max[2]) continue;
        count++;
        if (x < low[0]) low[0] = x;
        if (y < low[1]) low[1] = y;
        if (z < low[2]) low[2] = z;
        if (x > high[0]) high[0] = x;
        if (y > high[1]) high[1] = y;
        if (z > high[2]) high[2] = z;
        for (const [dx, dy, dz] of NEIGHBOURS) {
          const nx = x + dx, ny = y + dy, nz = z + dz;
          if (!blocks.hasAt(nx, ny, nz)) continue;
          const next = `${nx},${ny},${nz}`;
          if (!seen.has(next)) { seen.add(next); queue.push(next); }
        }
      }
      if (count) pieces.push({ count, low, high });
    }
    pieces.sort((left, right) => right.count - left.count);
    if (pieces.length === 1) return `One piece of ${many(pieces[0].count, 'block')}, ${cellText(pieces[0].low, pieces[0].high)}.`;
    lines.push(`${many(pieces.length, 'piece')}. The largest has ${many(pieces[0].count, 'block')}, ${cellText(pieces[0].low, pieces[0].high)}. Separate from it:`);
    pieces.slice(1, limit + 1).forEach(piece => lines.push(`  ${number(piece.count).padStart(7)} blocks  ${cellText(piece.low, piece.high)}`));
    if (pieces.length > limit + 1) lines.push(`  … and ${number(pieces.length - limit - 1)} more`);
    return lines.join('\n');
  }

  if (check === 'slope' || (check === 'elevation' && q.view === undefined)) {
    const area = size[0] * size[2];
    const cap = limits.view ?? limitSettings.analyzeView.default;
    if (area > cap) fail(`analyze: the terrain covers ${number(area)} columns, over the limit of ${number(cap)}. Give from and to for a smaller box.`);
    const tops = new Map<string, number>();
    for (const section of scene.blocks.keysInBox(box)) for (const { pos, state } of scene.blocks.sectionValues(section)) {
      if (!within(pos) || isPassable(state)) continue;
      const [x, y, z] = pos;
      const key = `${x},${z}`;
      if (y > (tops.get(key) ?? -Infinity)) tops.set(key, y);
    }
    lines.push(`${check === 'slope' ? 'Terrain slope' : 'Terrain elevation'}: ${cellText(box.min, box.max)}.`, `${many(tops.size, 'sampled column')}; ${many(area - tops.size, 'column')} without surface data.`);
    if (!tops.size) return lines.join('\n');
    if (check === 'elevation') {
      const histogram = new Map<number, number>();
      let sum = 0;
      for (const y of tops.values()) { histogram.set(y, (histogram.get(y) ?? 0) + 1); sum += y; }
      const rows = [...histogram].sort(([a], [b]) => a - b);
      lines.push(`Surface Y: min ${rows[0][0]}, max ${rows.at(-1)![0]}, mean ${(sum / tops.size).toFixed(2)}.`, 'Elevation distribution:');
      const bins = Math.min(limit, rows.length);
      for (let i = 0; i < bins; i++) {
        const group = rows.slice(Math.floor(i * rows.length / bins), Math.floor((i + 1) * rows.length / bins));
        lines.push(`  Y ${span(group[0][0], group.at(-1)![0])}: ${many(group.reduce((total, [, n]) => total + n, 0), 'column')}`);
      }
      return lines.join('\n');
    }
    const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    const aspects = Array<number>(8).fill(0);
    const slopes: { x: number; z: number; angle: number; aspect: number | null }[] = [];
    const delta = (before: number | undefined, y: number, after: number | undefined) => before === undefined ? (after === undefined ? undefined : after - y) : (after === undefined ? y - before : (after - before) / 2);
    let flat = 0, sum = 0;
    for (const [key, y] of tops) {
      const [x, z] = key.split(',').map(Number);
      const dx = delta(tops.get(`${x - 1},${z}`), y, tops.get(`${x + 1},${z}`));
      const dz = delta(tops.get(`${x},${z - 1}`), y, tops.get(`${x},${z + 1}`));
      if (dx === undefined && dz === undefined) continue;
      const angle = Math.atan(Math.hypot(dx ?? 0, dz ?? 0)) * 180 / Math.PI;
      const aspect = angle ? (Math.atan2(-(dx ?? 0), dz ?? 0) * 180 / Math.PI + 360) % 360 : null;
      if (aspect === null) flat++;
      else aspects[Math.round(aspect / 45) % 8]++;
      sum += angle;
      slopes.push({ x, z, angle, aspect });
    }
    lines.push(`${many(slopes.length, 'slope sample')}; ${many(tops.size - slopes.length, 'isolated column')}.`);
    if (!slopes.length) return lines.join('\n');
    slopes.sort((a, b) => b.angle - a.angle || a.z - b.z || a.x - b.x);
    lines.push(`Slope: min ${slopes.at(-1)!.angle.toFixed(2)}°, max ${slopes[0].angle.toFixed(2)}°, mean ${(sum / slopes.length).toFixed(2)}°.`, `Downhill aspect (0° north, clockwise): ${directions.map((dir, i) => `${dir} ${aspects[i]}`).join(', ')}, flat ${flat}.`, 'Steepest samples:');
    for (const { x, z, angle, aspect } of slopes.slice(0, limit)) lines.push(`  [${x}, ${z}]: ${angle.toFixed(2)}°, ${aspect === null ? 'flat' : `${(Math.round(aspect * 100) / 100 % 360).toFixed(2)}° ${directions[Math.round(aspect / 45) % 8]}`}`);
    return lines.join('\n');
  }

  const mark = marks();
  // What each mark stood for, to list under a view: a mark may serve two blocks, as doors of different woods.
  const seen = new Map<string, Map<string, number>>();
  const labelCache = new WeakMap<BlockState, string>();
  const labelOf = (state: BlockState): string => {
    let label = labelCache.get(state);
    if (label === undefined) {
      const detail = state.properties && !SELF_EVIDENT.test(state.name) ? ` {${Object.entries(state.properties).map(pair => pair.join('=')).join(',')}}` : '';
      label = `${name(state)}${detail}`;
      labelCache.set(state, label);
    }
    return label;
  };
  const recordCell = (state: BlockState | null): string => {
    const glyph = mark(state);
    if (state) {
      const label = labelOf(state);
      let map = seen.get(glyph);
      if (!map) seen.set(glyph, map = new Map());
      map.set(label, (map.get(label) ?? 0) + 1);
    }
    return glyph;
  };
  const row = (cells: number[][]): string => {
    let out = '';
    for (let i = 0; i < cells.length; i++) {
      const p = cells[i];
      out += recordCell(at(p[0], p[1], p[2]));
    }
    return out;
  };
  // A view is a grid of single characters with its coordinates on each row and a ruler above.
  const frame = (title: string, columns: number, rows: number, { from, step, name: axis }: { from: number; step: number; name: string }): void => {
    const cap = limits.view ?? limitSettings.analyzeView.default;
    if (columns * rows > cap) fail(`analyze: the ${check} would be ${columns} × ${rows} = ${number(columns * rows)} cells, over the limit of ${number(cap)}. Give from and to for a smaller box.`);
    const last = from + step * (columns - 1);
    lines.push(title, `     ${Array.from({ length: columns }, (_, index) => index % 10 ? ' ' : String(from + step * index).at(-1)).join('')}   (${axis} ${span(Math.min(from, last), Math.max(from, last))})`);
  };
  const legend = (): string[] => {
    const entry = ([glyph, blocks]: [string, Map<string, number>]): { total: number; text: string } => {
      const total = [...blocks.values()].reduce((sum, count) => sum + count, 0);
      const list = [...blocks].sort((left, right) => right[1] - left[1]).map(([block, count]) => (blocks.size > 1 ? `${block} (${count})` : block)).join(', ');
      return { total, text: `  ${glyph}  ${String(total).padStart(7)}  ${list}` };
    };
    return ['Legend:', ...[...seen].map(entry).sort((left, right) => right.total - left.total).map(entry => entry.text)];
  };

  if (check === 'plan' || check === 'clearance') {
    if (!Number.isInteger(q.at)) fail(`analyze: ${check} needs at, the Y of the row.`);
    const height = Math.max(1, Math.floor((q.height ?? 2) as number));
    if (q.height !== undefined && (!Number.isInteger(q.height) || (q.height as number) < 1)) fail('analyze: height must be an integer of at least 1.');
    const y = q.at as number;
    if (y < box.min[1] || y > box.max[1]) fail(`analyze: at ${y} is outside the box, y ${span(box.min[1], box.max[1])}.`);
    if (check === 'plan') {
      frame(`Plan at y ${y}: rows are z, columns are x; air is ".".`, size[0], size[2], { from: box.min[0], step: 1, name: 'x' });
      for (let z = box.min[2]; z <= box.max[2]; z++) {
        let out = `${String(z).padStart(5)} `;
        for (let x = box.min[0]; x <= box.max[0]; x++) out += recordCell(at(x, y, z));
        lines.push(out);
      }
      return [...lines, ...legend()].join('\n');
    }
    frame(`Headroom of ${height} rows from y ${y}: o stands on a block, . is clear air with nothing under it, # is blocked. Rows are z, columns are x.`, size[0], size[2], { from: box.min[0], step: 1, name: 'x' });
    let free = 0;
    for (let z = box.min[2]; z <= box.max[2]; z++) {
      let line = `${String(z).padStart(5)} `;
      for (let x = box.min[0]; x <= box.max[0]; x++) {
        const blocked = Array.from({ length: height }, (_, step) => y + step).some(rowY => !isPassable(at(x, rowY, z)));
        if (!blocked) free++;
        line += blocked ? '#' : at(x, y - 1, z) ? 'o' : '.';
      }
      lines.push(line);
    }
    lines.push(`${many(free, 'cell')} of ${number(size[0] * size[2])} are clear, ${(100 * free / (size[0] * size[2])).toFixed(1)}%.`);
    return lines.join('\n');
  }

  if (check === 'section') {
    if (q.axis !== 'x' && q.axis !== 'z') fail('analyze: section needs axis, x or z: the one the cut holds.');
    if (!Number.isInteger(q.at)) fail('analyze: section needs at, the coordinate the section cuts at.');
    const axis = q.axis === 'x' ? 0 : 2;
    const across = axis === 0 ? 2 : 0;
    const cut = q.at as number;
    if (cut < box.min[axis] || cut > box.max[axis]) fail(`analyze: at ${cut} is outside the box, ${q.axis} ${span(box.min[axis], box.max[axis])}.`);
    frame(`Section at ${q.axis} = ${cut}: rows are y from the top, columns are ${'xyz'[across]}; air is ".".`, size[across], size[1], { from: box.min[across], step: 1, name: 'xyz'[across] });
    for (let y = box.max[1]; y >= box.min[1]; y--) {
      const cells = Array.from({ length: size[across] }, (_, index) => { const pos = [0, y, 0]; pos[axis] = cut; pos[across] = box.min[across] + index; return pos; });
      lines.push(`${String(y).padStart(5)} ${row(cells)}`);
    }
    return [...lines, ...legend()].join('\n');
  }

  if (check === 'elevation') {
    // Seen from the named side: which axis the sight lines run along, where they start, which axis the columns follow and which way.
    const views: Record<string, [number, 'min' | 'max', number, number]> = { south: [2, 'max', 0, 1], north: [2, 'min', 0, -1], east: [0, 'max', 2, 1], west: [0, 'min', 2, -1] };
    const side = q.view as string;
    if (!Object.hasOwn(views, side)) fail('analyze: elevation needs view, the side you look at: south, north, east or west.');
    const [along, near, across, step] = views[side];
    frame(`Elevation from the ${side}: the nearest block along each line of sight. Rows are y from the top, columns are ${'xyz'[across]}; air is ".".`, size[across], size[1], { from: step > 0 ? box.min[across] : box.max[across], step, name: 'xyz'[across] });
    for (let y = box.max[1]; y >= box.min[1]; y--) {
      const cells = Array.from({ length: size[across] }, (_, index) => {
        const pos = [0, y, 0];
        pos[across] = step > 0 ? box.min[across] + index : box.max[across] - index;
        for (let depth = 0; depth < size[along] && !at(pos[0], pos[1], pos[2]); depth++) pos[along] = near === 'max' ? box.max[along] - depth : box.min[along] + depth;
        return pos;
      });
      lines.push(`${String(y).padStart(5)} ${row(cells)}`);
    }
    return [...lines, ...legend()].join('\n');
  }

  // Enclosure: air the outside cannot reach. The box gets a margin of air all round, the flood starts at its
  // surface, and every open cell it never reaches is indoors. Cells are numbered inside this margin.
  const origin = box.min.map(n => n - 1);
  const [wide, tall, deep] = size.map(n => n + 2);
  const cap = limits.cells ?? 500_000;
  if (wide * tall * deep > cap) fail(`analyze: the box with its margin holds ${number(wide * tall * deep)} cells, over the limit of ${number(cap)}. Give from and to for a smaller box.`);
  const code = (x: number, y: number, z: number): number => x - origin[0] + wide * (y - origin[1] + tall * (z - origin[2]));
  const inside = (x: number, y: number, z: number): boolean => x >= origin[0] && x < origin[0] + wide && y >= origin[1] && y < origin[1] + tall && z >= origin[2] && z < origin[2] + deep;
  const reached = new Uint8Array(wide * tall * deep);
  const queue: number[] = [];
  for (let z = origin[2]; z < origin[2] + deep; z++) {
    for (let y = origin[1]; y < origin[1] + tall; y++) {
      for (let x = origin[0]; x < origin[0] + wide; x++) {
        if ((x === origin[0] || x === origin[0] + wide - 1 || y === origin[1] || y === origin[1] + tall - 1 || z === origin[2] || z === origin[2] + deep - 1) && isPassable(at(x, y, z))) {
          reached[code(x, y, z)] = 1;
          queue.push(code(x, y, z));
        }
      }
    }
  }
  for (let index = 0; index < queue.length; index++) {
    const first = queue[index];
    const [x, y, z] = [first % wide + origin[0], Math.floor(first / wide) % tall + origin[1], Math.floor(first / (wide * tall)) + origin[2]];
    for (const [dx, dy, dz] of NEIGHBOURS) {
      const next = code(x + dx, y + dy, z + dz);
      if (!reached[next] && inside(x + dx, y + dy, z + dz) && isPassable(at(x + dx, y + dy, z + dz))) { reached[next] = 1; queue.push(next); }
    }
  }
  if (q.at !== undefined) {
    if (!Array.isArray(q.at) || q.at.length !== 3 || q.at.some(n => !Number.isInteger(n))) fail('analyze: enclosure at must be a cell [x, y, z] inside the space in question.');
    const [x, y, z] = q.at as [number, number, number];
    if (!within(q.at)) fail(`analyze: at [${x}, ${y}, ${z}] is outside the box, ${cellText(box.min, box.max)}.`);
    const state = at(x, y, z);
    if (!isPassable(state)) fail(`analyze: [${x}, ${y}, ${z}] holds ${name(state as BlockState)}; name an air cell inside the space.`);
    if (reached[code(x, y, z)]) return `[${x}, ${y}, ${z}] is open to the outside: air has a way from it to beyond ${cellText(box.min, box.max)}.`;
    // The one space that matters: flood it from the cell to measure it.
    const air = [code(x, y, z)];
    const done = new Set(air);
    const low = [x, y, z];
    const high = [x, y, z];
    for (let index = 0; index < air.length; index++) {
      const here = air[index];
      const pos = [here % wide + origin[0], Math.floor(here / wide) % tall + origin[1], Math.floor(here / (wide * tall)) + origin[2]];
      pos.forEach((n, axis) => { low[axis] = Math.min(low[axis], n); high[axis] = Math.max(high[axis], n); });
      for (const [dx, dy, dz] of NEIGHBOURS) {
        const next = code(pos[0] + dx, pos[1] + dy, pos[2] + dz);
        if (!done.has(next) && !reached[next] && isPassable(at(pos[0] + dx, pos[1] + dy, pos[2] + dz)) && within([pos[0] + dx, pos[1] + dy, pos[2] + dz])) { done.add(next); air.push(next); }
      }
    }
    return `[${x}, ${y}, ${z}] is enclosed: a space of ${many(air.length, 'air cell')}, ${cellText(low, high)}, floor at y ${low[1] - 1} and ceiling at y ${high[1] + 1}.`;
  }
  const rooms: { count: number; low: number[]; high: number[] }[] = [];
  for (let z = box.min[2]; z <= box.max[2]; z++) {
    for (let y = box.min[1]; y <= box.max[1]; y++) {
      for (let x = box.min[0]; x <= box.max[0]; x++) {
        const start = code(x, y, z);
        if (reached[start] || !isPassable(at(x, y, z))) continue;
        // Mark the room as reached as it is measured, so each is walked once.
        reached[start] = 1;
        const air = [start];
        const low = [x, y, z];
        const high = [x, y, z];
        for (let index = 0; index < air.length; index++) {
          const here = air[index];
          const pos = [here % wide + origin[0], Math.floor(here / wide) % tall + origin[1], Math.floor(here / (wide * tall)) + origin[2]];
          pos.forEach((n, axis) => { low[axis] = Math.min(low[axis], n); high[axis] = Math.max(high[axis], n); });
          for (const [dx, dy, dz] of NEIGHBOURS) {
            const next = code(pos[0] + dx, pos[1] + dy, pos[2] + dz);
            if (!reached[next] && within([pos[0] + dx, pos[1] + dy, pos[2] + dz]) && isPassable(at(pos[0] + dx, pos[1] + dy, pos[2] + dz))) { reached[next] = 1; air.push(next); }
          }
        }
        rooms.push({ count: air.length, low, high });
      }
    }
  }
  if (!rooms.length) return `No enclosed air in ${cellText(box.min, box.max)}: every air cell connects to the outside.`;
  lines.push(`${many(rooms.length, 'enclosed space')}, ${many(rooms.reduce((sum, room) => sum + room.count, 0), 'air cell')} in all. Floor and ceiling are the block rows below and above:`);
  rooms.sort((left, right) => right.count - left.count).slice(0, limit).forEach(room => lines.push(`  ${number(room.count).padStart(7)} cells  ${cellText(room.low, room.high)}  floor y ${room.low[1] - 1}, ceiling y ${room.high[1] + 1}`));
  if (rooms.length > limit) lines.push(`  … and ${number(rooms.length - limit)} more`);
  return lines.join('\n');
}

export { CHECKS as ANALYZE_CHECKS };
