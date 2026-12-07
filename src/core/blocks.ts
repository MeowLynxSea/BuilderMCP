// The block entry the palette lists and the catalog holds: the resource ID, the
// label it is shown under, the category it is filed in, the states it may take
// and the one it stands for by default.

import type { BlockState } from './scene.ts';

export interface BlockEntry {
  name: string;
  label: string;
  category: string;
  properties: Record<string, string[]>;
  state: BlockState;
}
