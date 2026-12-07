// Mirrors the vanilla neighbour rules so that placed blocks end up in the state
// they would settle to in a live world: StairBlock.getStairsShape, and the
// connection booleans of WallBlock, FenceBlock and IronBarsBlock. The view is
// whatever the caller is about to write, so relations are correct at commit time.

import { OPPOSITE } from './math.ts';
import { stairCorner, STEP } from './shapes.ts';
import { classify, isExceptionForConnection, isFullCube, isWooden } from './materials.ts';
import type { BlockFamily } from './materials.ts';
import type { BlockState, Facing, View } from './types.ts';

const CLOCKWISE: Record<Facing, Facing> = { north: 'east', east: 'south', south: 'west', west: 'north' };
const SIDES: Facing[] = ['north', 'east', 'south', 'west'];
const POST_OVERRIDE = /sign|banner/;
const kindOf = (state: BlockState | null, kind: BlockFamily) => classify(state) === kind;
const gateAxis = (state: BlockState): 'x' | 'z' => (state.properties!.facing === 'east' || state.properties!.facing === 'west' ? 'x' : 'z');
const axisOf = (name: Facing): 'x' | 'z' => (name === 'north' || name === 'south' ? 'z' : 'x');

/** What the resolver settles a cell to. */
export interface Resolver {
  settle(x: number, y: number, z: number, state?: BlockState | null): BlockState | undefined;
}

export function createResolver(view: View): Resolver {
  const at = (x: number, y: number, z: number) => view.get(x, y, z);

  function stair(state: BlockState, x: number, y: number, z: number): BlockState {
    const { facing, half } = state.properties!;
    const [fx, fz] = STEP[facing as Facing];
    const reads = (dx: number, dz: number): Facing | null => {
      const other = at(x + dx, y, z + dz);
      return kindOf(other, 'stairs') && other!.properties!.half === half ? other!.properties!.facing as Facing : null;
    };
    const own = (name: Facing) => {
      const [dx, dz] = STEP[name];
      const other = at(x + dx, y, z + dz);
      return kindOf(other, 'stairs') && other!.properties!.facing === facing && other!.properties!.half === half;
    };
    // The corner a stair was given stands while no stair beside it turns it another way.
    const corner = stairCorner(facing as Facing, reads(fx, fz), reads(-fx, -fz), own);
    const shape = corner === 'straight' ? state.properties!.shape : corner;
    return shape === state.properties!.shape ? state : { name: state.name, properties: { ...state.properties, shape } };
  }

  // Whether the lowest layer of the block above covers a wall's side or its post, as WallBlock reads its downward face.
  function covers(above: BlockState | null, region: string) {
    if (!above) return false;
    const kind = classify(above);
    if (isFullCube(above) || kind === 'slab') return true;
    if (kind === 'stairs') return above.properties!.half === 'bottom';
    if (kind === 'wall' || kind === 'fence' || kind === 'pane') {
      // The post is always there and every arm reaches it, so only an arm decides its side.
      if (region === 'post') return true;
      return ['true', 'low', 'tall'].includes(above.properties![region]);
    }
    return false;
  }

  function wall(state: BlockState, x: number, y: number, z: number): BlockState {
    const above = at(x, y + 1, z);
    const side = (name: Facing) => {
      const [dx, dz] = STEP[name];
      const neighbor = at(x + dx, y, z + dz);
      if (!neighbor || !connected(state, neighbor, name)) return 'none';
      return covers(above, name) ? 'tall' : 'low';
    };
    const sides = Object.fromEntries(SIDES.map(name => [name, side(name)])) as Record<Facing, string>;
    const open = SIDES.filter(name => sides[name] === 'none').length;
    const straight = (sides.north === 'none') === (sides.south === 'none') && (sides.east === 'none') === (sides.west === 'none');
    let up = true;
    if (!(kindOf(above, 'wall') && above!.properties!.up === 'true')) {
      if (open === 4 || !straight) up = true;
      else {
        const braced = (sides.north === 'tall' && sides.south === 'tall') || (sides.east === 'tall' && sides.west === 'tall');
        up = braced ? false : Boolean(above) && (POST_OVERRIDE.test(above!.name) || covers(above, 'post'));
      }
    }
    return { name: state.name, properties: { ...state.properties, ...sides, up: String(up) } };
  }

  function connected(state: BlockState, neighbor: BlockState | null, name: Facing): boolean {
    if (!neighbor) return false;
    const kind = classify(neighbor);
    const own = classify(state);
    const sturdy = !isExceptionForConnection(neighbor) && isFullCube(neighbor);
    // Panes join panes and walls, walls join walls and panes, and a fence only a fence of the same wood or stock.
    const joined = kind === 'pane' ? own === 'pane' || own === 'wall'
      : kind === 'wall' ? own === 'pane' || own === 'wall'
      : kind === 'fence' ? own === 'fence' && isWooden(neighbor) === isWooden(state)
      : false;
    // A gate carries a run on across it, and a pane does not take gates.
    const gate = kind === 'gate' && own !== 'pane' && gateAxis(neighbor) === axisOf(CLOCKWISE[OPPOSITE[name]]);
    return sturdy || joined || gate;
  }

  function cross(state: BlockState, x: number, y: number, z: number): BlockState {
    const flags = Object.fromEntries(SIDES.map(name => {
      const [dx, dz] = STEP[name];
      return [name, String(connected(state, at(x + dx, y, z + dz), name))];
    })) as Record<Facing, string>;
    return { name: state.name, properties: { ...state.properties, ...flags } };
  }

  /** The state this cell settles to, or undefined when it takes no part in relations. */
  function settle(x: number, y: number, z: number, state: BlockState | null = at(x, y, z)): BlockState | undefined {
    if (!state) return undefined;
    const kind = classify(state);
    if (kind === 'stairs') return 'shape' in (state.properties ?? {}) ? stair(state, x, y, z) : undefined;
    if (kind === 'wall') return wall(state, x, y, z);
    if (kind === 'fence' || kind === 'pane') return cross(state, x, y, z);
    return undefined;
  }

  return { settle };
}

/**
 * Recomputes every relational cell that a set of changed cells can influence,
 * including existing neighbours the way a vanilla block update would.
 * Yields [x, y, z, state] for each cell whose settled state differs.
 */
export function* resolveRelations(view: View, seeds: number[][]): Generator<[number, number, number, BlockState]> {
  const { settle } = createResolver(view);
  const queue = [...seeds];
  const seen = new Set<string>();
  for (let index = 0; index < queue.length; index++) {
    const [x, y, z] = queue[index];
    for (const [dx, dy, dz] of [[0, 0, 0], ...Object.values(STEP).map(([sx, sz]) => [sx, 0, sz]), [0, -1, 0]]) {
      const key = `${x + dx},${y + dy},${z + dz}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const before = view.get(x + dx, y + dy, z + dz);
      const after = settle(x + dx, y + dy, z + dz, before);
      if (after && after !== before) {
        yield [x + dx, y + dy, z + dz, after];
        queue.push([x + dx, y + dy, z + dz]);
      }
    }
  }
}

export { SIDES, STEP, CLOCKWISE };
