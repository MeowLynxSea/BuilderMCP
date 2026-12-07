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
export const STEP = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] };
const across = facing => FACINGS[(FACINGS.indexOf(facing) + 2) % 4];
const leftOf = facing => FACINGS[(FACINGS.indexOf(facing) + 3) % 4];

/**
 * The corner a stair takes once placed, as StairBlock reads its neighbours: a
 * stair of its half and another facing in front of it turns it into an outer
 * corner, and one behind it into an inner corner, the left or right by which
 * side that stair lies on; unless a stair of its own facing and half stands at
 * the side, the turn does not happen. `front` and `behind` are the facings of
 * the stairs there, or null, and `beside` tells whether a stair of its own
 * facing and half stands in a direction.
 */
export function stairCorner(facing, front, behind, beside) {
  const turn = (other, outer) => {
    if (!other || other === facing || across(other) === facing) return null;
    if (beside(outer ? across(other) : other)) return null;
    return `${outer ? 'outer' : 'inner'}_${leftOf(facing) === other ? 'left' : 'right'}`;
  };
  return turn(front, true) ?? turn(behind, false) ?? 'straight';
}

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

// The rank of every shape under a profile, and the shapes a cell may take for a set of options, read once each.
const RANKS = new Map();
const ranks = profile => RANKS.get(profile) ?? RANKS.set(profile, Float64Array.from(SHAPES, shape => rank(shape.id, profile))).get(profile);
const PERMITTED = new Map();
// Whether a cell may take each shape for a set of options: an upright cell takes no slab and no stair, and a wall only when asked for.
const permitted = (slab, stairs, wall, upright) => {
  const key = `${slab}${stairs}${wall}${upright}`;
  let allowed = PERMITTED.get(key);
  if (!allowed) {
    allowed = Uint8Array.from(SHAPES, shape => Number(!(shape.kind === 'slab' ? !slab || upright : shape.kind === 'stairs' ? !stairs || upright : shape.kind === 'wall' && (!wall || !upright))));
    PERMITTED.set(key, allowed);
  }
  return allowed;
};
// Every shape as the fitter reads it in a loop, by shape id: whether it is a wall, its mask, its sub-cube fill
// and volume, and the height of its top and of its underside in each plan quadrant.
const IS_WALL = Uint8Array.from(SHAPES, shape => Number(shape.kind === 'wall'));
const MASKS = Uint8Array.from(SHAPES, shape => shape.mask);
const FILLS = new Float64Array(SHAPES.length * 8);
const VOLUMES = new Float64Array(SHAPES.length);
const TOPS = new Float64Array(SHAPES.length * 4);
const BOTTOMS = new Float64Array(SHAPES.length * 4);
for (const shape of SHAPES) {
  for (let index = 0; index < 8; index++) FILLS[shape.id * 8 + index] = shape.fill[index];
  for (let quadrant = 0; quadrant < 4; quadrant++) {
    TOPS[shape.id * 4 + quadrant] = shape.top[quadrant];
    BOTTOMS[shape.id * 4 + quadrant] = shape.bottom[quadrant];
  }
  VOLUMES[shape.id] = shape.fill.reduce((sum, value) => sum + value, 0);
}

// What one call of the fitter found for each shape, by shape id: whether it is a candidate, the id of the shape
// it settles to, what that costs the cell, and how far it misses the surface. A shape is a candidate of a call
// when its mark is the call's number.
const MARK = new Float64Array(SHAPES.length);
const SETTLED = new Float64Array(SHAPES.length);
const COST = new Float64Array(SHAPES.length);
const MISS = new Float64Array(SHAPES.length);
let call = 0;

/** The straight stair, of the half a cell is fitted by, whose visible side climbs the way the surface does. */
function toward(target, profile) {
  const eastWest = target[1] + target[3] - target[0] - target[2];
  const southNorth = target[2] + target[3] - target[0] - target[1];
  if (Math.max(Math.abs(eastWest), Math.abs(southNorth)) < SLOPE_TOLERANCE) return -1;
  const alongX = Math.abs(eastWest) >= Math.abs(southNorth);
  const [high, low] = alongX ? [eastWest > 0 ? 'east' : 'west', eastWest > 0 ? 'west' : 'east'] : [southNorth > 0 ? 'south' : 'north', southNorth > 0 ? 'north' : 'south'];
  return stairId(profile === 'top' ? 'bottom' : 'top', profile === 'top' ? high : low, 'straight');
}

/** Whether a shape, by id, fills every sub-cube of a mask. A wall fills the middle of the cell at every height. */
const holds = (id, mask) => IS_WALL[id] || !(mask & ~MASKS[id]);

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
 * required is a mask of sub-cubes the cell has to fill, to close a seam to a
 * neighbour; the best fit stands while it holds them, and otherwise gives way
 * to the best fit that does. placed maps a shape to the one it is once placed,
 * a stair that takes a corner beside its neighbours; every shape is fitted,
 * and read, as that one.
 */
export function fitShape(fractions, { slab = true, stairs = true, wall = false, preferred = [], envelope, required = 0, placed } = {}) {
  const as = placed ? shape => placed(shape) : shape => shape;
  const natural = choose(fractions, { slab, stairs, wall, preferred, envelope, as });
  if (!required || holds(as(SHAPES[natural.best]).id, required)) return natural;
  // The fitter hands `keep` the shape as it would be placed, and the mask is read off that shape as it would be placed in turn.
  return choose(fractions, { slab, stairs, wall, preferred, envelope, as }, placed => holds(as(placed).id, required));
}

function choose(fractions, { slab, stairs, wall, preferred, envelope, as }, keep) {
  const upright = [0, 1, 2, 3].every(quadrant => Math.abs(fractions[quadrant] - fractions[quadrant + 4]) <= LEVEL_TOLERANCE);
  const allowed = permitted(slab, stairs, wall, upright);
  call++;
  // A shape's cost is at least how far its volume is off the cell's, and nothing that costs more than the best
  // shape other than air, plus the margin the surface may overrule by, is read below: neither within a hair of
  // the best, nor in the order the surface picks from. So each is scored only while it can still come that
  // close, less a hair's breadth for the rounding of the two sums.
  const volume = fractions[0] + fractions[1] + fractions[2] + fractions[3] + fractions[4] + fractions[5] + fractions[6] + fractions[7];
  let best = Infinity;
  let solidBest = Infinity;
  let reach = Infinity;
  for (let id = 0; id < SHAPES.length; id++) {
    if (!allowed[id]) continue;
    const settled = as(SHAPES[id]).id;
    if (keep && !keep(SHAPES[settled])) continue;
    if (Math.abs(VOLUMES[settled] - volume) > reach) continue;
    const fill = settled * 8;
    let cost = 0;
    for (let index = 0; index < 8 && cost <= reach; index++) cost += Math.abs(FILLS[fill + index] - fractions[index]);
    if (cost > reach) continue;
    MARK[id] = call;
    SETTLED[id] = settled;
    COST[id] = cost;
    if (cost < best) best = cost;
    if (id !== AIR && cost < solidBest) { solidBest = cost; reach = solidBest + COST_MARGIN + 1e-9; }
  }
  // The shapes within a hair of the best cost, and those that are not air, each in the order of SHAPES, which every tie below is broken by.
  const tied = [];
  const solids = [];
  let air = -1;
  for (let id = 0; id < SHAPES.length; id++) {
    if (MARK[id] !== call) continue;
    if (COST[id] <= best + EPSILON) tied.push(id);
    if (id === AIR) air = id;
    else solids.push(id);
  }
  const ofKind = kind => tied.find(id => SHAPES[id].kind === kind);
  if (upright) {
    // A thin sheet reads as a wall, a face with substance behind it as a full block, and little else as air.
    const sheet = fractions.slice(0, 4).reduce((sum, value) => sum + value, 0);
    const chosen = sheet >= 2 - EPSILON ? ofKind('full') ?? ofKind('wall') : ofKind('wall');
    return { best: chosen ?? ofKind('air') ?? tied[0], error: best };
  }
  // Air has to be plainly the better account of the cell's substance; a tie goes to material.
  if (air >= 0 && COST[air] < solidBest - EPSILON) return { best: AIR, error: COST[air] };
  const profile = envelope?.role === 'soffit' ? 'bottom' : 'top';
  const target = envelope?.[profile];
  const rankOf = ranks(profile);
  const byRank = (left, right) => rankOf[right] - rankOf[left];
  let chosen;
  if (target) {
    // How far a shape's visible side, top or underside, lies from the surface's.
    const side = profile === 'top' ? TOPS : BOTTOMS;
    for (const id of solids) {
      const at = SETTLED[id] * 4;
      let total = 0;
      for (let quadrant = 0; quadrant < 4; quadrant++) total += Math.abs(side[at + quadrant] - target[quadrant]);
      MISS[id] = total;
    }
    // The surface may overrule volume, but not by a wide margin: a shape that misstates the cell's substance is out.
    const order = solids.filter(id => COST[id] <= solidBest + COST_MARGIN);
    order.sort((a, b) => MISS[a] - MISS[b] || COST[a] - COST[b]);
    const near = order.filter(id => MISS[id] <= MISS[order[0]] + 1 / 64);
    const cheapest = Math.min(...near.map(id => COST[id]));
    const group = near.filter(id => COST[id] <= cheapest + EPSILON);
    chosen = near.find(id => id === toward(target, profile)) ?? group.find(id => preferred.includes(id)) ?? group.slice().sort(byRank)[0];
  } else {
    chosen = tied.find(id => preferred.includes(id)) ?? tied.slice().sort(byRank)[0];
  }
  return { best: chosen, error: COST[chosen] };
}

/** Resolves a fitted wall code into a run direction using its neighbours. */
export function wallCode(neighbours) {
  if (neighbours.east || neighbours.west) return neighbours.north || neighbours.south ? WALL_POST : WALL_X;
  return neighbours.north || neighbours.south ? WALL_Z : WALL_POST;
}
