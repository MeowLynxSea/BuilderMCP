// Minecraft's sub-block vocabulary for one cell. A cell is split into eight
// half-size cubes: four plan quadrants (bit 0 = east half, bit 1 = south half)
// in a lower and an upper layer. Every full block, slab and stair state maps to
// exactly one of these masks.
//
// Stair geometry follows the vanilla models and StairBlock's collision shapes:
// facing is the direction of the full-height side, straight stairs keep one
// half raised, inner corners raise three quadrants and outer corners one.

export const AIR = 0;
export const FULL = 1;
export const SLAB_BOTTOM = 2;
export const SLAB_TOP = 3;
export const WALL_X = 44;
export const WALL_Z = 45;
export const WALL_POST = 46;

export const FACINGS = ['east', 'south', 'west', 'north'];
export const STAIR_SHAPES = ['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right'];
const NEXT_QUADRANT = [1, 3, 0, 2];
const RAISED = { straight: [1, 3], inner: [1, 3, 2], outer: [3] };
const toBits = quadrants => quadrants.reduce((mask, quadrant) => mask | (1 << quadrant), 0);

function raisedQuadrants(facingIndex, shape) {
  const family = shape.startsWith('inner') ? 'inner' : shape.startsWith('outer') ? 'outer' : 'straight';
  const turns = (facingIndex + (shape.endsWith('_left') ? 3 : 0)) % 4;
  let quadrants = RAISED[family];
  for (let turn = 0; turn < turns; turn++) quadrants = quadrants.map(quadrant => NEXT_QUADRANT[quadrant]);
  return quadrants;
}

export const stairId = (half, facing, shape) =>
  4 + Number(half === 'top') * 20 + FACINGS.indexOf(facing) * 5 + STAIR_SHAPES.indexOf(shape);

export const SHAPES = [
  { id: AIR, kind: 'air', mask: 0 },
  { id: FULL, kind: 'full', mask: 0xff },
  { id: SLAB_BOTTOM, kind: 'slab', half: 'bottom', mask: 0x0f },
  { id: SLAB_TOP, kind: 'slab', half: 'top', mask: 0xf0 },
];
for (const half of ['bottom', 'top']) {
  for (const [facingIndex, facing] of FACINGS.entries()) {
    for (const shape of STAIR_SHAPES) {
      const raised = toBits(raisedQuadrants(facingIndex, shape));
      SHAPES[stairId(half, facing, shape)] = {
        id: stairId(half, facing, shape), kind: 'stairs', half, facing, shape, raised,
        mask: half === 'bottom' ? 0x0f | (raised << 4) : 0xf0 | raised,
      };
    }
  }
}
// A wall post fills the central half of the plan across the full height.
SHAPES[WALL_X] = { id: WALL_X, kind: 'wall', mask: 0 };
SHAPES[WALL_Z] = { id: WALL_Z, kind: 'wall', mask: 0 };
SHAPES[WALL_POST] = { id: WALL_POST, kind: 'wall', mask: 0 };
// Every shape also gets the height of its top and bottom surface in each plan
// quadrant, which is what a cell is fitted by once volume has had its say.
const HEIGHTS = { air: [0, 1], full: [1, 0] };
for (const shape of SHAPES) {
  shape.fill = Float64Array.from({ length: 8 }, (_, index) => shape.kind === 'wall' ? 0.5 : (shape.mask >> index) & 1);
  const [top, bottom] = shape.kind === 'slab' ? (shape.half === 'bottom' ? [0.5, 0] : [1, 0.5]) : HEIGHTS[shape.kind] ?? [0, 0];
  shape.top = Float64Array.from({ length: 4 }, (_, quadrant) => (shape.kind === 'stairs' ? (shape.half === 'bottom' ? ((shape.raised >> quadrant) & 1 ? 1 : 0.5) : 1) : top));
  shape.bottom = Float64Array.from({ length: 4 }, (_, quadrant) => (shape.kind === 'stairs' ? (shape.half === 'top' ? ((shape.raised >> quadrant) & 1 ? 0 : 0.5) : 0) : bottom));
}

export function popcount(value) {
  let count = 0;
  for (; value; value &= value - 1) count++;
  return count;
}

const EPSILON = 1e-6;
const LEVEL_TOLERANCE = 0.25;
const SLOPE_TOLERANCE = 0.5;
const COST_MARGIN = 2;

function rank(id, profile) {
  const shape = SHAPES[id];
  const half = profile === 'top' ? 'bottom' : 'top';
  if (shape.kind === 'slab') return shape.half === half ? 6 : 2;
  if (shape.kind === 'stairs') return shape.half === half ? (shape.shape === 'straight' ? 5 : 3) : 1;
  return shape.kind === 'full' ? 4 : shape.kind === 'wall' ? 2.5 : 0;
}

/** The straight stair, of the half a cell is fitted by, whose visible side climbs the way the surface does. */
function toward(target, profile) {
  const eastWest = target[1] + target[3] - target[0] - target[2];
  const southNorth = target[2] + target[3] - target[0] - target[1];
  if (Math.max(Math.abs(eastWest), Math.abs(southNorth)) < SLOPE_TOLERANCE) return -1;
  const alongX = Math.abs(eastWest) >= Math.abs(southNorth);
  const [high, low] = alongX ? [eastWest > 0 ? 'east' : 'west', eastWest > 0 ? 'west' : 'east'] : [southNorth > 0 ? 'south' : 'north', southNorth > 0 ? 'north' : 'south'];
  return stairId(profile === 'top' ? 'bottom' : 'top', profile === 'top' ? high : low, 'straight');
}

/**
 * Picks the shape for one cell of a surface. Volume alone cannot tell a 45°
 * ramp from a flat cell, nor which way up a thin band lies, so the decision is
 * layered. A vertical face becomes whole blocks, because no stair or slab can
 * express it. Whether the cell holds material at all is settled by volume,
 * with the surface through the cell breaking ties. Among the shapes that do
 * hold it, the one whose visible side, top or underside, follows that surface
 * most closely wins; equal fits go to a neighbour's shape, then to the stair
 * that climbs with the slope.
 *
 * envelope: { role: 'top' | 'soffit', top: [4], bottom: [4] }, the mean height
 * of the surface's upper and lower side in each plan quadrant of the cell.
 */
export function fitShape(fractions, { slab = true, stairs = true, wall = false, preferred = [], envelope } = {}) {
  const upright = [0, 1, 2, 3].every(quadrant => Math.abs(fractions[quadrant] - fractions[quadrant + 4]) <= LEVEL_TOLERANCE);
  const candidates = [];
  for (const shape of SHAPES) {
    const unusable = shape.kind === 'slab' ? !slab || upright : shape.kind === 'stairs' ? !stairs || upright : shape.kind === 'wall' && (!wall || !upright);
    if (unusable) continue;
    let cost = 0;
    for (let index = 0; index < 8; index++) cost += Math.abs(shape.fill[index] - fractions[index]);
    candidates.push({ shape, cost });
  }
  const best = Math.min(...candidates.map(entry => entry.cost));
  const tied = candidates.filter(entry => entry.cost <= best + EPSILON);
  const ofKind = kind => tied.find(entry => entry.shape.kind === kind);
  if (upright) {
    // A thin sheet reads as a wall, a face with substance behind it as a full block, and little else as air.
    const volume = fractions.slice(0, 4).reduce((sum, value) => sum + value, 0);
    const chosen = volume >= 2 - EPSILON ? ofKind('full') ?? ofKind('wall') : ofKind('wall');
    return { best: (chosen ?? ofKind('air') ?? tied[0]).shape.id, error: best };
  }
  const solids = candidates.filter(entry => entry.shape.kind !== 'air');
  const air = candidates.find(entry => entry.shape.kind === 'air');
  const solidBest = Math.min(...solids.map(entry => entry.cost));
  // Air has to be plainly the better account of the cell's substance; a tie goes to material.
  if (air && air.cost < solidBest - EPSILON) return { best: AIR, error: air.cost };
  const profile = envelope?.role === 'soffit' ? 'bottom' : 'top';
  const target = envelope?.[profile];
  const miss = shape => {
    let total = 0;
    for (let quadrant = 0; quadrant < 4; quadrant++) total += Math.abs(shape[profile][quadrant] - target[quadrant]);
    return total;
  };
  const byRank = (left, right) => rank(right.shape.id, profile) - rank(left.shape.id, profile);
  let chosen;
  if (target) {
    // The surface may overrule volume, but not by a wide margin: a shape that misstates the cell's substance is out.
    const order = solids.filter(entry => entry.cost <= solidBest + COST_MARGIN).sort((a, b) => miss(a.shape) - miss(b.shape) || a.cost - b.cost);
    const near = order.filter(entry => miss(entry.shape) <= miss(order[0].shape) + 1 / 64);
    const cheapest = Math.min(...near.map(entry => entry.cost));
    const group = near.filter(entry => entry.cost <= cheapest + EPSILON);
    chosen = near.find(entry => entry.shape.id === toward(target, profile)) ?? group.find(entry => preferred.includes(entry.shape.id)) ?? group.slice().sort(byRank)[0];
  } else {
    chosen = tied.find(entry => preferred.includes(entry.shape.id)) ?? tied.slice().sort(byRank)[0];
  }
  return { best: chosen.shape.id, error: chosen.cost };
}

/** Resolves a fitted wall code into a run direction using its neighbours. */
export function wallCode(neighbours) {
  if (neighbours.east || neighbours.west) return neighbours.north || neighbours.south ? WALL_POST : WALL_X;
  return neighbours.north || neighbours.south ? WALL_Z : WALL_POST;
}
