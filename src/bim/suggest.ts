// Near matches for a block the catalog does not have. A procedure written
// against a newer resource pack names blocks this one has never heard of, and
// the closest names the catalog does know are the shortest way back to a
// procedure that runs.

import type { Catalog } from './types.ts';

/** The block IDs the catalog holds, as it lists them. */
export function catalogBlockIds(catalog: Catalog): string[] {
  const blocks = catalog.blocks;
  if (!blocks) return [];
  return blocks instanceof Map ? [...blocks.keys()] : [...blocks];
}

/** How many single edits turn one name into another. */
function edits(from: string, to: string): number {
  if (from === to) return 0;
  if (!from.length) return to.length;
  if (!to.length) return from.length;
  let row = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (let i = 1; i <= from.length; i++) {
    const next = [i];
    for (let j = 1; j <= to.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (from[i - 1] === to[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[to.length];
}

/**
 * The blocks of the catalog that look most like `id`, closest first.
 *
 * A name that holds the wanted one, such as copper_chain for chain, is close
 * by; the same block under another namespace is closer still, since that is
 * usually the block that was meant.
 */
export function suggestBlockIds(catalog: Catalog, id: string, limit = 3): string[] {
  const names = catalogBlockIds(catalog);
  if (!names.length) return [];
  const cut = id.indexOf(':');
  const namespace = cut < 0 ? 'minecraft' : id.slice(0, cut);
  const path = cut < 0 ? id : id.slice(cut + 1);
  const words = path.split('_');
  const reach = Math.max(2, Math.ceil(path.length * 0.6));
  const scored: { name: string; score: number }[] = [];
  for (const name of names) {
    if (name === id) continue;
    const at = name.indexOf(':');
    const otherNamespace = at < 0 ? 'minecraft' : name.slice(0, at);
    const other = at < 0 ? name : name.slice(at + 1);
    // A name that holds the wanted one is close by however long it is; any
    // other name of another length is too far to be worth the measuring.
    const holds = other.includes(path) || path.includes(other);
    if (!holds && Math.abs(other.length - path.length) > reach) continue;
    let score = edits(path, other);
    if (other === path) score = -1;
    else if (holds) score = Math.min(score, 1 + 0.1 * Math.abs(other.length - path.length));
    for (const word of other.split('_')) if (words.includes(word)) score -= 0.75;
    if (otherNamespace !== namespace) score += 0.25;
    scored.push({ name, score });
  }
  return scored
    .filter(entry => entry.score <= reach)
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(entry => entry.name);
}
