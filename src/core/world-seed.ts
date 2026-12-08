// Vanilla-style 64-bit signed world seed utilities and Overworld elevation constants.

export const DEFAULT_PROJECT_SEED = '0';
/** Top block Y of ocean water in vanilla Minecraft Overworld. */
export const VANILLA_SEA_LEVEL = 62;
/** Mean plains surface block Y in vanilla Minecraft Overworld (one block above sea level). */
export const VANILLA_SURFACE_Y = 63;

export const MIN_WORLD_SEED = -9223372036854775808n;
export const MAX_WORLD_SEED = 9223372036854775807n;

const SIGNED_DECIMAL = /^[+-]?\d+$/;

/** Exact Java `String.hashCode()` over UTF-16 code units, matching Minecraft Java Edition. */
export function javaStringHash(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0;
  }
  return hash;
}

/**
 * Parses a vanilla-style world seed into a canonical signed 64-bit decimal string.
 * Accepts signed 64-bit integers (bigint, safe integer number, or decimal string)
 * and arbitrary non-empty strings hashed via Java `String.hashCode()`.
 */
export function parseWorldSeed(input: unknown): string {
  if (typeof input === 'bigint') {
    if (input < MIN_WORLD_SEED || input > MAX_WORLD_SEED) {
      throw new Error('世界种子超出 64 位有符号整数范围。');
    }
    return input.toString();
  }
  if (typeof input === 'number') {
    if (!Number.isSafeInteger(input)) {
      throw new Error('世界种子必须是 64 位整数或非空字符串。');
    }
    return BigInt(input).toString();
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) throw new Error('世界种子不能为空。');
    if (trimmed.length > 120) throw new Error('世界种子长度不能超过 120 个字符。');
    if (SIGNED_DECIMAL.test(trimmed)) {
      const value = BigInt(trimmed);
      if (value >= MIN_WORLD_SEED && value <= MAX_WORLD_SEED) {
        return value.toString();
      }
    }
    return String(javaStringHash(trimmed));
  }
  throw new Error('世界种子必须是 64 位整数或非空字符串。');
}

/** Generates a random signed 64-bit world seed string. */
export function randomWorldSeed(): string {
  const words = new Uint32Array(2);
  crypto.getRandomValues(words);
  const raw = (BigInt(words[1]) << 32n) | BigInt(words[0]);
  return BigInt.asIntN(64, raw).toString();
}

/** Splits any seed value into two unsigned 32-bit words preserving full 64-bit entropy. */
export function worldSeedWords(seed: number | bigint | string): [number, number] {
  let value: bigint;
  if (typeof seed === 'bigint') {
    value = BigInt.asUintN(64, seed);
  } else if (typeof seed === 'number') {
    const whole = Number.isFinite(seed) ? Math.trunc(seed) : 0;
    value = Number.isSafeInteger(whole) ? BigInt.asUintN(64, BigInt(whole)) : 0n;
  } else {
    const trimmed = seed.trim();
    value = trimmed ? BigInt.asUintN(64, BigInt(parseWorldSeed(trimmed))) : 0n;
  }
  return [Number(value & 0xffffffffn), Number((value >> 32n) & 0xffffffffn)];
}
