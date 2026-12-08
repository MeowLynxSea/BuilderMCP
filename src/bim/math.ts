// Deterministic maths shared by the build steps: nothing here may depend on
// Math.random so that the same procedure always produces the same blocks.

import { worldSeedWords } from '../core/world-seed.ts';
import type { Facing } from './types.ts';

/** How a curve runs between its points. */
export type CurveKind = 'polyline' | 'catenary' | 'bezier' | 'spline';

/** Accepted seed types for deterministic noise. */
export type NoiseSeed = number | bigint | string;

/** The options of the fractal noise. */
export interface FbmOptions {
  seed?: NoiseSeed;
  octaves?: number;
  lacunarity?: number;
  gain?: number;
}

/** A point in space, as [x, y, z]. */
export type Point3 = number[];

export const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export function smoothstep(low: number, high: number, value: number) {
  const t = clamp((value - low) / (high - low), 0, 1);
  return t * t * (3 - 2 * t);
}

export function hashSeed(seed: unknown) {
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(String(seed))) hash = Math.imul(hash ^ byte, 16777619);
  return hash >>> 0;
}

/** mulberry32: small, fast and good enough for scattering and terrain. */
export function random(seed: unknown) {
  let state = hashSeed(seed) || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// 16 evenly-spaced unit gradient vectors on the unit circle for isotropic 2D Perlin noise.
const GRAD_X = Float64Array.from({ length: 16 }, (_, i) => Math.cos((i * Math.PI) / 8));
const GRAD_Z = Float64Array.from({ length: 16 }, (_, i) => Math.sin((i * Math.PI) / 8));

/** Quintic fade curve 6t^5 - 15t^4 + 10t^3 (C^2 continuous at lattice boundaries). */
function fade(t: number) {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function grad2(ix: number, iz: number, dx: number, dz: number, s0: number, s1: number) {
  let hash = Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263) ^ Math.imul(s0, 1442695041) ^ Math.imul(s1, 2246822519);
  hash = Math.imul(hash ^ (hash >>> 13), 1274126177);
  const index = ((hash ^ (hash >>> 16)) >>> 0) & 15;
  return GRAD_X[index] * dx + GRAD_Z[index] * dz;
}

function perlin2(x: number, z: number, s0: number, s1: number) {
  const x0 = Math.floor(x);
  const z0 = Math.floor(z);
  const fx = x - x0;
  const fz = z - z0;
  const u = fade(fx);
  const v = fade(fz);
  const n00 = grad2(x0, z0, fx, fz, s0, s1);
  const n10 = grad2(x0 + 1, z0, fx - 1, fz, s0, s1);
  const n01 = grad2(x0, z0 + 1, fx, fz - 1, s0, s1);
  const n11 = grad2(x0 + 1, z0 + 1, fx - 1, fz - 1, s0, s1);
  return clamp(lerp(lerp(n00, n10, u), lerp(n01, n11, u), v) * Math.SQRT2, -1, 1) + 0;
}

/** Improved 2D Perlin gradient noise normalized to [-1, 1]. */
export function noise2(x: number, z: number, seed: NoiseSeed = 0) {
  const [s0, s1] = worldSeedWords(seed);
  return perlin2(x, z, s0, s1);
}

export function fbm2(x: number, z: number, { seed = 0, octaves = 4, lacunarity = 2, gain = 0.5 }: FbmOptions = {}) {
  const [s0, s1] = worldSeedWords(seed);
  let sum = 0;
  let amplitude = 1;
  let frequency = 1;
  let norm = 0;
  for (let octave = 0; octave < octaves; octave++) {
    const o0 = (s0 + Math.imul(octave, 0x9e3779b9)) >>> 0;
    const o1 = (s1 ^ Math.imul(octave, 0x85ebca6b)) >>> 0;
    sum += perlin2(x * frequency, z * frequency, o0, o1) * amplitude;
    norm += amplitude;
    amplitude *= gain;
    frequency *= lacunarity;
  }
  return sum / norm;
}

function distance(a: number[], b: number[]) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** Evaluates any supported curve kind at t in [0, 1]. */
export function curvePoint(points: number[][], kind: CurveKind | string, t: number, sag = 0): number[] {
  const last = points.length - 1;
  if (last === 0) return [...points[0]];
  if (kind === 'polyline' || last === 1) {
    const position = clamp(t, 0, 1) * last;
    const index = Math.min(last - 1, Math.floor(position));
    return points[index].map((value, axis) => lerp(value, points[index + 1][axis], position - index));
  }
  if (kind === 'catenary') {
    const [from, to] = [points[0], points[last]];
    const droop = 4 * t * (1 - t) * sag;
    return from.map((value, axis) => lerp(value, to[axis], t) - (axis === 1 ? droop : 0));
  }
  if (kind === 'bezier') {
    // de Casteljau over every control point.
    let work = points.map(point => [...point]);
    for (let level = 1; level <= last; level++) {
      for (let index = 0; index <= last - level; index++) {
        work[index] = work[index].map((value, axis) => lerp(value, work[index + 1][axis], t));
      }
    }
    return work[0];
  }
  // Uniform Catmull-Rom with clamped end tangents.
  const position = clamp(t, 0, 1) * last;
  const index = Math.min(last - 1, Math.floor(position));
  const s = position - index;
  const at = (i: number) => points[clamp(i, 0, last)];
  const [p0, p1, p2, p3] = [at(index - 1), at(index), at(index + 1), at(index + 2)];
  return p1.map((_, axis) => 0.5 * ((2 * p1[axis]) + (-p0[axis] + p2[axis]) * s +
    (2 * p0[axis] - 5 * p1[axis] + 4 * p2[axis] - p3[axis]) * s * s +
    (-p0[axis] + 3 * p1[axis] - 3 * p2[axis] + p3[axis]) * s * s * s));
}

/** One sample of a curve: where it is, how far along it is, and the way it runs there. */
export interface CurveSample {
  pos: number[];
  t: number;
  tangent: number[];
}

/** Samples a curve evenly by arc length; each sample carries its position and tangent. */
export function sampleCurve(points: number[][], kind: CurveKind | string, step: number, sag = 0) {
  const fine = 400;
  const dense = Array.from({ length: fine + 1 }, (_, i) => curvePoint(points, kind, i / fine, sag));
  const lengths = [0];
  for (let i = 1; i < dense.length; i++) lengths.push(lengths[i - 1] + distance(dense[i - 1], dense[i]));
  const total = lengths[fine];
  const samples: CurveSample[] = [];
  const count = Math.max(1, Math.ceil(total / step));
  for (let i = 0; i <= count; i++) {
    const length = (total * i) / count;
    let index = 1;
    while (index < fine && lengths[index] < length) index++;
    const span = lengths[index] - lengths[index - 1] || 1;
    const local = (length - lengths[index - 1]) / span;
    const pos = dense[index - 1].map((value, axis) => lerp(value, dense[index][axis], local));
    const before = dense[Math.max(0, index - 2)];
    const after = dense[Math.min(fine, index + 1)];
    const tangent = after.map((value, axis) => value - before[axis]);
    const norm = Math.hypot(...tangent) || 1;
    samples.push({ pos, t: total ? length / total : 0, tangent: tangent.map(value => value / norm) });
  }
  return { samples, length: total };
}

/** Lists every cell a 2D segment passes through, including both end points. */
export function line2D(from: number[], to: number[]) {
  const cells: number[][] = [];
  let [x, z] = from;
  const [x1, z1] = to;
  const dx = Math.abs(x1 - x);
  const dz = Math.abs(z1 - z);
  const sx = x < x1 ? 1 : -1;
  const sz = z < z1 ? 1 : -1;
  let error = dx - dz;
  while (true) {
    cells.push([x, z]);
    if (x === x1 && z === z1) break;
    const doubled = 2 * error;
    if (doubled > -dz) { error -= dz; x += sx; }
    if (doubled < dx) { error += dx; z += sz; }
  }
  return cells;
}

const DIRECTIONS: Record<Facing, [number, number]> = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] };

export function directionVector(name: string) {
  return DIRECTIONS[name as Facing];
}

export const DIRECTION_NAMES = Object.keys(DIRECTIONS);
export const COUNTER_CLOCKWISE: Record<Facing, Facing> = { north: 'west', west: 'south', south: 'east', east: 'north' };
export const OPPOSITE: Record<Facing, Facing> = { north: 'south', south: 'north', east: 'west', west: 'east' };
