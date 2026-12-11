import { cubePattern } from '../rendering/weighted-cube.ts';
import type { CubeVariant } from '../rendering/weighted-cube.ts';
import { strFromU8, unzip } from 'fflate';
import { DEFAULT_LOCALE, ENGLISH_LOCALE, normalizeLocale } from './locales.ts';
import { isAir, stateOf } from '../core/scene.ts';
import type { BlockEntity, BlockState, Position } from '../core/scene.ts';
import type { BlockEntry } from '../core/blocks.ts';
import { specialBlockPart, specialBlockProperties } from './special-blocks.ts';
import { decodeTexture, TEXTURE_TICK_MS } from '../rendering/texture-animation.ts';
import type { DecodedTexture, TextureMetadata } from '../rendering/texture-animation.ts';
import { readConnectedSheet } from '../rendering/connected-textures.ts';
import type { CatalogModel, ConnectedTextureSheet, ModelElement, TextureMaterial, TransformStep } from '../rendering/connected-textures.ts';
import { fluidPart, fluidProperties, fluidState, vanillaLiquidType } from '../rendering/fluids.ts';
import { fluidOcclusion } from '../rendering/model-geometry.ts';
import type { BlockAt, FluidSprites, ModelPart, TextureResource } from '../rendering/types.ts';

/** A JSON document of a resource pack: its shape is up to the pack that ships it. */
export type JsonObject = Record<string, any>;

/** The progress a pack reports while it is unpacked and indexed. */
export interface PackProgress {
  stage: string;
  processed?: number;
  total?: number;
}

/** A resource pack as it was unpacked: its files, indexed by resource ID. */
export interface ResourcePack {
  states: Map<string, JsonObject>;
  models: Map<string, JsonObject>;
  items: Map<string, JsonObject>;
  textures: Map<string, Uint8Array>;
  connectedSheets: Map<string, ConnectedTextureSheet & { textures?: Map<string, Uint8Array> }>;
  animation: Map<string, TextureMetadata | null | undefined>;
  languages: Map<string, Map<string, string>>;
  bannerPatterns: Map<string, string>;
  lootTables: Map<string, boolean>;
  minecraftVersion: string | null;
}

/** What the fluid of a cell covers, as the occlusion code reads it. */
export interface FluidOcclusion {
  faces: Record<string, number>;
  solid: boolean;
  overlay: boolean;
}

/** The placeholder a catalog shows for a block it has no model for. */
const missingBlockPart: ModelPart = {
  key: 'missing-block',
  placeholder: true,
  model: {
    textures: {},
    elements: [{
      from: [0, 0, 0], to: [16, 16, 16],
      faces: Object.fromEntries(['down', 'up', 'north', 'south', 'west', 'east'].map(face => [face, { texture: '#missing' }])),
    }],
  },
};

const assetPath = /^(?:[^/]+\/)*?assets\/([a-z0-9_.-]+)\/(blockstates|models|items|textures|lang)\/(.+)$/;
const bannerPatternPath = /^(?:[^/]+\/)*?data\/([a-z0-9_.-]+)\/banner_pattern\/([a-z0-9_./-]+)\.json$/;
const lootTablePath = /^(?:[^/]+\/)*?(?:data|assets)\/([a-z0-9_.-]+)\/loot_tables?\/([a-z0-9_./-]+)\.json$/;
const patternTexturePath = /^([a-z0-9_.-]+):entity\/banner\/([a-z0-9_./-]+)$/;
const MAX_EXPANDED_BYTES = 384 * 1024 * 1024;
const preferred = ['north', 'y', 'bottom', 'straight', 'false', 'single', 'none', '0'];

/** The checkerboard a missing texture is drawn with. */
interface Checkerboard {
  image: HTMLCanvasElement;
  translucent: boolean;
  missing: boolean;
}

let checkerboard: Checkerboard | undefined;

function missingTextureImage(): Checkerboard {
  if (!checkerboard) {
    const image = document.createElement('canvas');
    image.width = image.height = 16;
    const ctx = image.getContext('2d')!;
    ctx.fillStyle = '#130c1c';
    ctx.fillRect(0, 0, 16, 16);
    ctx.fillStyle = '#df29d7';
    ctx.fillRect(0, 0, 8, 8);
    ctx.fillRect(8, 8, 8, 8);
    checkerboard = { image, translucent: false, missing: true };
  }
  return checkerboard;
}

function parseJson(bytes: Uint8Array): JsonObject | null {
  try {
    const value = JSON.parse(strFromU8(bytes).replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function supported(file: string): boolean {
  if (file === 'version.json' || bannerPatternPath.test(file) || lootTablePath.test(file)) return true;
  const match = assetPath.exec(file);
  const kind = match?.[2];
  const path = match?.[3] ?? '';
  if (kind === 'blockstates' || kind === 'models' || kind === 'items') return path.endsWith('.json');
  if (kind === 'textures') return /\.png(?:\.mcmeta)?$/.test(path);
  return kind === 'lang' && Boolean(languageFile(path));
}

function languageFile(path: string): { locale: string; legacy: boolean } | null {
  const match = /^([a-z0-9_-]+)\.(json|lang)$/i.exec(path);
  const locale = normalizeLocale(match?.[1]);
  return locale ? { locale, legacy: match?.[2]?.toLowerCase() === 'lang' } : null;
}

function translations(data: Uint8Array, legacy: boolean): [string, string][] {
  if (!legacy) return Object.entries(parseJson(data) ?? {}) as [string, string][];
  const text = strFromU8(data).replace(/^\uFEFF/, '');
  return text.split(/\r?\n/).flatMap(line => {
    const split = line.indexOf('=');
    return split > 0 && !line.startsWith('#') ? [[line.slice(0, split), line.slice(split + 1)]] : [];
  });
}

export async function loadArchive(bytes: Uint8Array, progress?: (update: PackProgress) => void): Promise<ResourcePack> {
  const yieldToUi = () => new Promise(resolve => setTimeout(resolve, 0));
  if (progress) {
    progress({ stage: 'unpack' });
    await yieldToUi();
  }
  let expanded = 0;
  const files = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    unzip(bytes, {
      filter(file) {
        if (!supported(file.name)) return false;
        expanded += file.originalSize;
        if (expanded > MAX_EXPANDED_BYTES) throw new Error('资源包的可加载内容超过 384 MiB。');
        return true;
      },
    }, (error, data) => error ? reject(error) : resolve(data));
  });
  const pack: ResourcePack = { states: new Map(), models: new Map(), items: new Map(), textures: new Map(), connectedSheets: new Map(), animation: new Map(), languages: new Map(), bannerPatterns: new Map(), lootTables: new Map(), minecraftVersion: null };
  const languageEntries: { locale?: string; legacy?: boolean; data: Uint8Array }[] = [];
  const entries = Object.entries(files);
  const total = entries.length;
  let processed = 0;
  let lastUpdate = -Infinity;
  let deadline = performance.now() + 8;
  async function pauseIndex() {
    const now = performance.now();
    if (progress && now - lastUpdate >= 50) {
      progress({ stage: 'index', processed, total });
      lastUpdate = now;
    }
    await yieldToUi();
    deadline = performance.now() + 8;
  }
  if (progress) await pauseIndex();
  for (const [filename, data] of entries) {
    if (performance.now() >= deadline) await pauseIndex();
    if (filename === 'version.json') {
      const version = parseJson(data);
      if (version && Number.isInteger(version.world_version) && typeof version.id === 'string' && /^[a-z0-9][a-z0-9._+-]{0,79}$/i.test(version.id)) {
        pack.minecraftVersion = version.id;
      }
      processed++;
      continue;
    }
    const banner = bannerPatternPath.exec(filename);
    if (banner) {
      const definition = parseJson(data);
      if (typeof definition?.asset_id === 'string' && /^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(definition.asset_id)) {
        pack.bannerPatterns.set(banner[1] + ':' + banner[2], qualify(definition.asset_id, 'minecraft'));
      }
      processed++;
      continue;
    }
    const loot = lootTablePath.exec(filename);
    if (loot) {
      const [, namespace, path] = loot;
      const definition = parseJson(data);
      const id = `${namespace}:${path}`;
      if (definition && id.length <= 256) {
        const { type } = definition;
        pack.lootTables.set(id, type === 'minecraft:chest' || type === 'chest' ||
          (type === undefined && path.startsWith('chests/')));
      }
      processed++;
      continue;
    }
    const asset = assetPath.exec(filename);
    const namespace = asset![1];
    const kind = asset![2];
    const path = asset![3];
    const id = (suffix: string) => `${namespace}:${path.slice(0, -suffix.length)}`;
    if (kind === 'lang') {
      languageEntries.push({ ...languageFile(path), data });
      continue;
    }
    processed++;
    if (kind === 'textures') {
      if (path.endsWith('.png')) {
        const key = id('.png');
        pack.textures.set(key, data);
        if (path.endsWith('_connected.png')) {
          const sheet = await readConnectedSheet(data);
          if (sheet) pack.connectedSheets.set(key, sheet);
          else pack.connectedSheets.delete(key);
        }
      } else pack.animation.set(id('.png.mcmeta'), parseJson(data)?.animation);
      continue;
    }
    const value = parseJson(data);
    if (!value) continue;
    if (kind === 'blockstates') pack.states.set(id('.json'), value);
    if (kind === 'models') pack.models.set(id('.json'), value);
    if (kind === 'items') pack.items.set(id('.json'), value);
  }
  languageEntries.sort((a, b) => Number(b.legacy) - Number(a.legacy));
  for (const { locale, legacy, data } of languageEntries) {
    if (performance.now() >= deadline) await pauseIndex();
    const entries = pack.languages.get(locale!) ?? new Map();
    for (const [key, value] of translations(data, Boolean(legacy))) {
      if (performance.now() >= deadline) await pauseIndex();
      if ((key.startsWith('block.') || key.startsWith('item.')) && typeof value === 'string' && value.trim()) entries.set(key, value);
    }
    if (entries.size) pack.languages.set(locale!, entries);
    processed++;
  }
  if (!pack.states.has('minecraft:stone') || !pack.languages.get(ENGLISH_LOCALE)?.has('block.minecraft.stone')) pack.minecraftVersion = null;
  if (!pack.states.size && !pack.models.size && !pack.items.size && !pack.textures.size && !pack.animation.size && !pack.languages.size && !pack.bannerPatterns.size && !pack.lootTables.size) {
    throw new Error('资源包中没有找到可用的方块数据、纹理、译名或战利品表。');
  }
  progress?.({ stage: 'index', processed, total });
  return pack;
}

const qualify = (id: string, namespace?: string) => id.includes(':') ? id : `${namespace}:${id}`;
const namespaceOf = (id: string) => id.split(':', 1)[0];
const variantsOf = (definition: JsonObject | null | undefined) => Object.entries(definition?.variants ?? {}) as [string, JsonObject][];
const partsOf = (definition: JsonObject | null | undefined) => (Array.isArray(definition?.multipart) ? definition.multipart : []) as JsonObject[];

/** One model an item definition points at, with the transforms and tints it was given. */
interface InventoryEntry {
  reference: string;
  tints?: JsonObject[];
  transforms: TransformStep[];
}

function inventoryEntries(node: JsonObject | undefined, properties: Record<string, string> | undefined, inherited: TransformStep[] = [], depth = 0): InventoryEntry[] {
  if (typeof node?.type !== 'string' || depth >= 32) return [];
  const transforms = node.transformation ? [...inherited, node.transformation] : inherited;
  const resolve = (child: JsonObject | undefined) => inventoryEntries(child, properties, transforms, depth + 1);
  switch (qualify(node.type, 'minecraft')) {
    case 'minecraft:model':
      return typeof node.model === 'string' ? [{ reference: node.model, tints: node.tints, transforms }] : [];
    case 'minecraft:composite':
      return Array.isArray(node.models) ? node.models.flatMap(resolve) : [];
    case 'minecraft:select': {
      const selection = node.property === 'minecraft:display_context' ? 'gui'
        : node.property === 'minecraft:block_state' ? properties?.[node.block_state_property] : undefined;
      const match = selection === undefined || !Array.isArray(node.cases) ? null : node.cases.find((entry: JsonObject) =>
        [entry?.when].flat().some(value => value === selection || value === `minecraft:${selection}`));
      return resolve(match?.model ?? node.fallback);
    }
    case 'minecraft:condition': return resolve(node.on_false);
    case 'minecraft:range_dispatch': return resolve(node.fallback);
    default: return [];
  }
}

function generatedLayers(textures: Record<string, unknown>): JsonObject[] {
  const elements: JsonObject[] = [];
  for (let layer = 0; layer < 5; layer++) {
    const slot = `layer${layer}`;
    if (!Object.hasOwn(textures, slot)) break;
    const face = { texture: `#${slot}`, tintindex: layer, uv: [0, 0, 16, 16] };
    elements.push({
      from: [0, 0, 7.5 - layer * 0.01], to: [16, 16, 8.5 + layer * 0.01], shade: false,
      faces: { south: face, north: { ...face, uv: [16, 0, 0, 16] } },
    });
  }
  return elements;
}

function variantCondition(key: string): Record<string, string> {
  return Object.fromEntries(key.split(',').map(part => part.split('=')).filter(([k, v]) => k && v));
}

function accepts(condition: JsonObject | undefined, properties: Record<string, string>): boolean {
  if (!condition || typeof condition !== 'object') return !condition;
  return Object.entries(condition).every(([key, value]) => {
    if (key === 'OR') return Array.isArray(value) && value.some(part => accepts(part, properties));
    if (key === 'AND') return Array.isArray(value) && value.every(part => accepts(part, properties));
    if (typeof value !== 'string' || properties[key] === undefined) return false;
    if (value.startsWith('!')) return !value.slice(1).split('|').includes(properties[key]);
    return value.split('|').includes(properties[key]);
  });
}

function propertyOptions(definition: JsonObject): Record<string, string[]> {
  const options = new Map<string, Set<string>>();
  function add(condition: JsonObject | undefined) {
    if (!condition || typeof condition !== 'object') return;
    for (const [key, value] of Object.entries(condition)) {
      if ((key === 'AND' || key === 'OR') && Array.isArray(value)) value.forEach(add);
      if (typeof value !== 'string') continue;
      if (!options.has(key)) options.set(key, new Set());
      const result = options.get(key)!;
      for (const candidate of value.replace(/^!/, '').split('|')) if (candidate) result.add(candidate);
      if (result.has('true') || result.has('false')) ['true', 'false'].forEach(v => result.add(v));
    }
  }
  for (const [key] of variantsOf(definition)) add(variantCondition(key));
  for (const part of partsOf(definition)) add(part?.when);
  const defaultsFirst = (a: string, b: string) => (preferred.includes(a) ? preferred.indexOf(a) : preferred.length) -
    (preferred.includes(b) ? preferred.indexOf(b) : preferred.length) || a.localeCompare(b, undefined, { numeric: true });
  return Object.fromEntries([...options].map(([key, values]) => [key, [...values].sort(defaultsFirst)]).filter(([, values]) => values.length));
}

function categoryOf(name: string): string {
  const path = name.split(':')[1];
  if (/planks|(?:^|_)log$|(?:^|_)wood$|bamboo|(?:spruce|oak|birch|jungle|acacia|mangrove|crimson|warped|cherry|pale_oak)_(?!leaves|sapling)/.test(path)) return 'wood';
  if (/leaves|sapling|flower|grass|moss|dirt|vine|fern|coral|roots|mushroom/.test(path)) return 'nature';
  if (/stone|sandstone|brick|tuff|slate|cobble|andesite|diorite|granite|calcite|basalt|obsidian|blackstone/.test(path)) return 'stone';
  return 'decor';
}

const variantWeight = (entry: JsonObject) => Number.isSafeInteger(entry.weight) && entry.weight > 0 ? Math.min(entry.weight, 100_000) : 1;

function chooseWeighted(value: unknown, pos: [number, number, number], salt: number): JsonObject | undefined {
  if (!Array.isArray(value)) return value as JsonObject;
  const candidates = value.filter(entry => typeof (entry as JsonObject)?.model === 'string') as JsonObject[];
  const total = candidates.reduce((sum, entry) => sum + variantWeight(entry), 0);
  const [x, y, z] = pos;
  let seed = Math.imul(x, 73428767) ^ Math.imul(y, 912931) ^ Math.imul(z, 438289) ^ salt;
  seed = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
  let bucket = ((seed ^ (seed >>> 16)) >>> 0) % total;
  return candidates.find(entry => (bucket -= variantWeight(entry)) < 0);
}

export class BlockCatalog {
  states: Map<string, JsonObject>;
  models: Map<string, JsonObject>;
  items: Map<string, JsonObject>;
  textures: Map<string, TextureResource>;
  connectedSheets: Map<string, ConnectedTextureSheet & { textures?: Map<string, Uint8Array> }>;
  languages: Map<string, Map<string, string>>;
  bannerPatterns: Map<string, string>;
  lootTables: Map<string, boolean>;
  locale: string;
  officialLanguages: Map<string, Map<string, string>>;
  blocks: Map<string, BlockEntry>;
  compiled: Map<string, CatalogModel | null>;
  images: Map<string, Promise<DecodedTexture | null>>;

  #blocksByNamespace = new Map<string, BlockEntry[]>();
  #connectedPanes = new Map<string, boolean>();
  #fluidSprites = new Map<string, FluidSprites>();
  #fluidShapes = new Map<string, FluidOcclusion>();
  #staticParts = new WeakMap<BlockState, ModelPart[] | null>();
  #animationStart = performance.now();

  constructor(packs: ResourcePack[] = [], locale: string = DEFAULT_LOCALE, officialLanguages: Map<string, Map<string, string>> = new Map()) {
    this.states = new Map();
    this.models = new Map();
    this.items = new Map();
    this.textures = new Map();
    this.connectedSheets = new Map();
    this.languages = new Map();
    this.bannerPatterns = new Map();
    this.lootTables = new Map();
    this.locale = locale;
    this.officialLanguages = officialLanguages;
    this.blocks = new Map();
    this.compiled = new Map();
    this.images = new Map();
    for (const pack of packs) {
      for (const [key, value] of pack.states) this.states.set(key, value);
      for (const [key, value] of pack.models) this.models.set(key, value);
      for (const [key, value] of pack.items ?? []) this.items.set(key, value);
      for (const [key, value] of pack.bannerPatterns ?? []) this.bannerPatterns.set(key, value);
      for (const [key, value] of pack.lootTables ?? []) this.lootTables.set(key, value);
      for (const [key, bytes] of pack.textures) {
        this.textures.set(key, { bytes });
        const sheet = pack.connectedSheets?.get(key);
        if (sheet) this.connectedSheets.set(key, { ...sheet, textures: pack.textures });
        else this.connectedSheets.delete(key);
      }
      for (const [key, animation] of pack.animation) {
        const texture = this.textures.get(key);
        if (texture) texture.animation = animation;
      }
      for (const [code, labels] of pack.languages) {
        if (!this.languages.has(code)) this.languages.set(code, new Map());
        const layer = this.languages.get(code)!;
        for (const [key, value] of labels) layer.set(key, value);
      }
    }
    for (const name of ['minecraft:water', 'minecraft:lava']) this.#registerFluid(name);
    const hasModFluidTextures = [...this.textures.keys()].some(texture => !texture.startsWith('minecraft:') &&
      texture.endsWith('_still') && this.textures.has(texture.slice(0, -6) + '_flow'));
    for (const [name, definition] of this.states) {
      try {
        if (hasModFluidTextures && !name.startsWith('minecraft:')) this.#registerFluid(name);
        const properties = { ...propertyOptions(definition), ...specialBlockProperties(name), ...this.#fluidProperties(name) };
        const defaults = Object.fromEntries(Object.entries(properties).map(([key, values]) => [key, values[0]]));
        const block = { name, label: this.label(name), category: categoryOf(name), properties, state: stateOf({ name, properties: defaults }) };
        this.blocks.set(name, block);
        const namespace = namespaceOf(name);
        if (!this.#blocksByNamespace.has(namespace)) this.#blocksByNamespace.set(namespace, []);
        this.#blocksByNamespace.get(namespace)!.push(block);
      } catch { /* Skip out-of-format resource IDs and state properties. */ }
    }
  }

  get namespaces(): string[] {
    return [...this.#blocksByNamespace.keys()].sort();
  }

  setLocale(locale: string) {
    this.locale = locale;
    for (const block of this.blocks.values()) block.label = this.label(block.name);
  }

  label(name: string, locale: string = this.locale): string {
    const suffix = name.replace(':', '.').replaceAll('/', '.');
    const blockKey = `block.${suffix}`;
    const itemKey = `item.${suffix}`;
    const lookup = (code: string) => {
      const local = this.languages.get(code);
      const official = this.officialLanguages.get(code);
      return local?.get(blockKey) ?? official?.get(blockKey) ?? local?.get(itemKey) ?? official?.get(itemKey);
    };
    return lookup(locale) ?? (locale === ENGLISH_LOCALE ? undefined : lookup(ENGLISH_LOCALE)) ?? blockKey;
  }

  searchMatcher(query = '', category = 'all', namespace = '') {
    const text = query.trim().toLocaleLowerCase();
    const prefix = namespace ? namespace + ':' : '';
    return (name: string, block: BlockEntry | undefined = this.blocks.get(name)) => name.startsWith(prefix) &&
      (category === 'all' || category === (block?.category ?? categoryOf(name))) &&
      (name.includes(text) || (block?.label ?? this.label(name)).toLowerCase().includes(text) ||
        this.label(name, ENGLISH_LOCALE).toLowerCase().includes(text));
  }

  find(query = '', category = 'all', namespace = ''): BlockEntry[] {
    const candidates: Iterable<BlockEntry> = namespace ? this.#blocksByNamespace.get(namespace) ?? [] : this.blocks.values();
    const matches = this.searchMatcher(query, category);
    return [...candidates].filter(block => matches(block.name, block));
  }

  #stateStringCache = new Map<string, BlockState>();
  #stateObjectCache = new WeakMap<object, BlockState>();

  state(input: unknown): BlockState {
    if (typeof input === 'string') {
      const cached = this.#stateStringCache.get(input);
      if (cached) return cached;
      const state = stateOf(input);
      const base = this.blocks.get(state.name)?.state;
      const properties = { ...base?.properties, ...state.properties };
      if (this.#fluidProperties(state.name) && state.properties?.liquid_depth !== undefined && state.properties.level === undefined) delete properties.level;
      const resolved = stateOf({ name: state.name, properties });
      if (this.#stateStringCache.size >= 8192) this.#stateStringCache.clear();
      this.#stateStringCache.set(input, resolved);
      return resolved;
    }
    if (input && typeof input === 'object') {
      const cached = this.#stateObjectCache.get(input);
      if (cached) return cached;
      const state = stateOf(input);
      const base = this.blocks.get(state.name)?.state;
      const properties = { ...base?.properties, ...state.properties };
      if (this.#fluidProperties(state.name) && state.properties?.liquid_depth !== undefined && state.properties.level === undefined) delete properties.level;
      const resolved = stateOf({ name: state.name, properties });
      this.#stateObjectCache.set(input, resolved);
      return resolved;
    }
    const state = stateOf(input);
    const base = this.blocks.get(state.name)?.state;
    const properties = { ...base?.properties, ...state.properties };
    if (this.#fluidProperties(state.name) && state.properties?.liquid_depth !== undefined && state.properties.level === undefined) delete properties.level;
    return stateOf({ name: state.name, properties });
  }

  stateProperties(name: string): Record<string, string[]> | undefined {
    return this.blocks.get(name)?.properties ?? this.#fluidProperties(name) ?? specialBlockProperties(name);
  }

  selectionProperties(blocks: { state: BlockState }[]): { key: string; value: string | undefined; options: string[] | undefined }[] {
    const common = new Map<string, { key: string; value: string | undefined; options: string[] | undefined }>();
    const definitions = new Map<string, Record<string, string[]>>();
    for (const [index, { state }] of blocks.entries()) {
      const firstOfType = !definitions.has(state.name);
      if (firstOfType) definitions.set(state.name, this.stateProperties(state.name)!);
      const definition = definitions.get(state.name)!;
      const stored = state.properties ?? {};
      if (index === 0) {
        for (const key of [...Object.keys(definition), ...Object.keys(stored)]) {
          common.set(key, { key, value: undefined, options: undefined });
        }
      }
      for (const property of common.values()) {
        const { key, options } = property;
        const allowed = Object.hasOwn(definition, key) ? definition[key] : undefined;
        const value = Object.hasOwn(stored, key) ? stored[key] : allowed?.[0];
        if (value === undefined) {
          common.delete(key);
          continue;
        }
        if (firstOfType && allowed) {
          property.options = options ? options.filter(choice => allowed.includes(choice)) : allowed;
          if (!property.options.length) {
            common.delete(key);
            continue;
          }
        }
        if (index === 0) property.value = value;
        else if (property.value !== value) property.value = undefined;
      }
      if (!common.size) break;
    }
    return [...common.values()];
  }

  bannerPatternTexture(pattern: string): string | null {
    const [namespace, name] = (this.bannerPatterns.get(pattern) ?? pattern).split(':');
    const texture = namespace + ':entity/banner/' + name;
    return this.textures.has(texture) ? texture : null;
  }

  bannerPatternIds(): string[] {
    const ids = new Set(this.bannerPatterns.keys());
    for (const texture of this.textures.keys()) {
      const match = patternTexturePath.exec(texture);
      if (match && match[2] !== 'banner_base') ids.add(match[1] + ':' + match[2]);
    }
    return [...ids].sort();
  }

  chestLootTableIds(): string[] {
    const ids: string[] = [];
    for (const [id, isChest] of this.lootTables) if (isChest) ids.push(id);
    return ids.sort();
  }

  model(name: string, visiting: Set<string> = new Set()): CatalogModel | null {
    if (this.compiled.has(name)) return this.compiled.get(name)!;
    if (visiting.has(name) || visiting.size >= 64) return null;
    const definition = this.models.get(name);
    if (name === 'minecraft:builtin/generated' || (name === 'minecraft:item/generated' && !definition)) {
      const model: CatalogModel = { name, textures: {}, elements: [], generated: true, guiLight: 'front' };
      this.compiled.set(name, model);
      return model;
    }
    if (!definition) {
      this.compiled.set(name, null);
      return null;
    }
    const namespace = namespaceOf(name);
    visiting.add(name);
    const parent = typeof definition.parent === 'string' ? this.modelRef(definition.parent, namespace, visiting) : null;
    visiting.delete(name);
    const textures: Record<string, string | TextureMaterial> = Object.assign(Object.create(null), parent?.textures);
    for (const [key, value] of Object.entries(definition.textures ?? {}) as [string, string | JsonObject][]) {
      if (typeof value === 'string') textures[key] = value.startsWith('#') ? value : { texture: this.textureRef(value, namespace), forceTranslucent: false };
      else if (typeof value?.sprite === 'string') textures[key] = { texture: this.textureRef(value.sprite, namespace), forceTranslucent: value.force_translucent === true };
    }
    const ownElements = Array.isArray(definition.elements);
    const model: CatalogModel = {
      name, textures, elements: ownElements ? definition.elements as ModelElement[] : parent?.elements ?? [],
      generated: !ownElements && Boolean(parent?.generated),
      namespace: ownElements ? namespace : parent?.namespace ?? namespace,
      connectedPane: /(?:^|\/)connected_glass_pane\//.test(name) || parent?.connectedPane === true,
      gui: definition.display?.gui ?? parent?.gui,
      guiLight: definition.gui_light ?? parent?.guiLight,
    };
    this.compiled.set(name, model);
    return model;
  }

  modelRef(reference: string, namespace: string, visiting: Set<string> = new Set()): CatalogModel | null {
    const standard = qualify(reference, 'minecraft');
    const local = qualify(reference, namespace);
    return this.model(standard, visiting) ?? (local === standard ? null : this.model(local, visiting));
  }

  textureRef(reference: string, namespace?: string): string {
    const standard = qualify(reference, 'minecraft');
    if (reference.includes(':') || this.textures.has(standard)) return standard;
    const local = qualify(reference, namespace);
    return this.textures.has(local) ? local : standard;
  }

  textureMaterial(model: CatalogModel, value: string | undefined): TextureMaterial | null {
    if (typeof value !== 'string') return null;
    const seen = new Set<string>();
    let current: string | TextureMaterial | undefined = value;
    while (typeof current === 'string') {
      const slot: string = current.startsWith('#') ? current.slice(1) : current;
      if (!current.startsWith('#') && !Object.hasOwn(model.textures, slot)) {
        return { texture: this.textureRef(current, model.namespace), forceTranslucent: false };
      }
      if (seen.has(slot)) return null;
      seen.add(slot);
      current = model.textures[slot];
    }
    return typeof (current as TextureMaterial | undefined)?.texture === 'string' ? current as TextureMaterial : null;
  }

  itemParts({ name, properties }: BlockState): ModelPart[] {
    if (isAir(name)) return [];
    const [namespace, path] = name.split(':');
    const definition = this.items.get(name);
    const entries = definition ? inventoryEntries(definition.model, properties) : [{ reference: `${namespace}:item/${path}`, transforms: [] }];
    return entries.flatMap(({ reference, tints, transforms }) => {
      const model = this.modelRef(reference, namespace);
      if (!model) return [];
      const elements = model.generated ? generatedLayers(model.textures) : model.elements;
      return elements.length ? [{ model: { ...model, elements }, tints, transforms }] : [];
    });
  }

  get hasFluidTextures(): boolean {
    return this.#fluidSprites.size > 0;
  }

  #liquidType(name: string): string | null {
    return vanillaLiquidType(name) ?? (this.#fluidSprites.has(name) ? name : null);
  }

  #fluidProperties(name: string): Record<string, string[]> | undefined {
    return this.#liquidType(name) ? fluidProperties : undefined;
  }

  #registerFluid(name: string) {
    const [namespace, path] = name.split(':');
    const vanilla = namespace === 'minecraft';
    const location = `${namespace}:block/${path}`;
    const definition = this.states.get(name);
    if (!vanilla && partsOf(definition).length) return;
    const variants = variantsOf(definition);
    const choice = variants.find(([key]) => key === 'level=0' || !key)?.[1] ?? variants[0]?.[1];
    const reference = chooseWeighted(choice, [0, 0, 0], 0)?.model;
    const model = (typeof reference === 'string' ? this.modelRef(reference, namespace) : null) ?? this.model(location);
    const particle = model && this.textureMaterial(model, '#particle');
    const forceTranslucent = name === 'minecraft:water' || particle?.forceTranslucent === true;
    const texture = particle?.texture;
    if (vanilla) {
      const still = [texture, location + '_still', location + '_flow'].find(key => key !== undefined && this.textures.has(key));
      if (!still) return;
      const flow = this.textures.has(location + '_flow') ? location + '_flow' : still;
      const overlay = name === 'minecraft:water' && this.textures.has(location + '_overlay') ? location + '_overlay' : null;
      this.#fluidSprites.set(name, { still, flow, overlay, forceTranslucent });
    } else if (model?.elements.length === 0 && !model.generated && texture?.endsWith('_still') && !texture.startsWith('minecraft:')) {
      // Mods can expose a liquid through a particle-only model and matching sprites.
      const flow = texture.slice(0, -6) + '_flow';
      if (this.textures.has(texture) && this.textures.has(flow)) this.#fluidSprites.set(name, { still: texture, flow, forceTranslucent });
    }
  }

  #fluidOf = (state: BlockState | undefined) => state && !isAir(state.name) ? fluidState(state, this.#liquidType(state.name)) : null;

  #fluidOcclusionAt = (block: { state: BlockState; pos: Position; blockEntity?: BlockEntity } | undefined) => {
    if (!block) return null;
    const { state, pos, blockEntity } = block;
    return this.#fluidShape(state, this.#modelParts(state, pos, blockEntity));
  };

  #fluidShape(state: BlockState, parts: ModelPart[]): FluidOcclusion {
    const key = JSON.stringify([state.name, ...parts.map(part => part.key)]);
    if (!this.#fluidShapes.has(key)) this.#fluidShapes.set(key, fluidOcclusion(this, state.name, parts));
    return this.#fluidShapes.get(key)!;
  }

  staticParts(state: BlockState): ModelPart[] | null {
    const cached = this.#staticParts.get(state);
    if (cached !== undefined) return cached;
    const computed = this.#computeStaticParts(state);
    this.#staticParts.set(state, computed);
    return computed;
  }

  #computeStaticParts(state: BlockState): ModelPart[] | null {
    if (isAir(state.name)) return [];
    if (this.hasFluidTextures && this.#fluidOf(state)) return null;
    const { name, properties = {} } = state;
    const definition = this.states.get(name);
    if (definition) {
      const variants = variantsOf(definition);
      const multipart = partsOf(definition);
      const namespace = namespaceOf(name);
      if (this.connectedSheets.size && multipart.length) {
        if (!this.#connectedPanes.has(name)) {
          const pane = multipart.some(part => [part?.apply].flat().some((choice: JsonObject) =>
            typeof choice?.model === 'string' && this.modelRef(choice.model, namespace)?.connectedPane));
          this.#connectedPanes.set(name, pane);
        }
        if (this.#connectedPanes.get(name)) return null;
      }
      const completed: Record<string, string> = { ...this.blocks.get(name)?.state.properties, ...properties };
      const match = variants.find(([key]) => key && accepts(variantCondition(key), completed)) ?? variants.find(([key]) => !key) ?? variants[0];
      const choices: unknown[] = match ? [match[1]] : [];
      for (const part of multipart) if (part?.apply && accepts(part.when, completed)) choices.push(part.apply);
      for (const choice of choices) {
        if (Array.isArray(choice) && choice.length > 1) return null;
      }
    }
    return this.#modelParts(state, [0, 0, 0]);
  }

  weightedCube(state: BlockState) {
    const def = this.states.get(state.name);
    if (!def || partsOf(def).length || (this.hasFluidTextures && this.#fluidOf(state))) return null;
    const choices = variantsOf(def);
    const props = { ...this.blocks.get(state.name)?.state.properties, ...state.properties };
    const choice = choices.find(([key]) => key && accepts(variantCondition(key), props)) ?? choices.find(([key]) => !key) ?? choices[0];
    const candidates = choice?.[1];
    if (!Array.isArray(candidates) || candidates.length < 2 || candidates.length > 16) return null;
    const variants: CubeVariant[] = [];
    for (const candidate of candidates) {
      if (typeof candidate?.model !== 'string' || candidate.x || candidate.z || candidate.uvlock || ![0, 90, 180, 270].includes(candidate.y ?? 0)) return null;
      const model = this.modelRef(candidate.model, namespaceOf(state.name));
      if (!model) return null;
      variants.push({ model, turns: (candidate.y ?? 0) / 90, weight: variantWeight(candidate) });
    }
    return cubePattern(this, variants);
  }

  uniformPart(state: BlockState) {
    const parts = this.staticParts(state);
    if (!parts || parts.length !== 1) return null;
    const [part] = parts;
    if (!part || part.fluid || part.marker || part.x || part.y || part.z) return null;
    return part;
  }

  parts(state: BlockState, pos: Position, entity?: BlockEntity, blockAt?: BlockAt): ModelPart[] {
    if (!entity) {
      const cached = this.staticParts(state);
      if (cached !== null) return cached;
    }
    const fluid = this.hasFluidTextures ? this.#fluidOf(state) : null;
    const sprites = fluid && this.#fluidSprites.get(fluid.type);
    const parts: ModelPart[] = fluid?.standalone && sprites ? [] : this.#modelParts(state, pos, entity, blockAt);
    if (sprites) {
      const self = parts.length ? this.#fluidShape(state, parts) : null;
      const part = fluidPart(fluid, sprites, pos as [number, number, number], blockAt, this.#fluidOf, this.#fluidOcclusionAt, self);
      if (part) parts.push(part);
    }
    return parts;
  }

  #modelParts(state: BlockState, pos: Position, entity?: BlockEntity, blockAt?: BlockAt): ModelPart[] {
    const { name, properties = {} } = state;
    if (isAir(name)) return [];
    const definition = this.states.get(name);
    const completed: Record<string, string> = { ...this.blocks.get(name)?.state.properties, ...properties };
    let particle: string | undefined;
    if (definition) {
      const variants = variantsOf(definition);
      const multipart = partsOf(definition);
      const namespace = namespaceOf(name);
      if (blockAt && this.connectedSheets.size && multipart.length) {
        if (!this.#connectedPanes.has(name)) {
          const pane = multipart.some(part => [part?.apply].flat().some((choice: JsonObject) =>
            typeof choice?.model === 'string' && this.modelRef(choice.model, namespace)?.connectedPane));
          this.#connectedPanes.set(name, pane);
        }
        if (this.#connectedPanes.get(name)) {
          const [x, y, z] = pos;
          const neighbors = { north: [x, y, z - 1], east: [x + 1, y, z], south: [x, y, z + 1], west: [x - 1, y, z] };
          for (const [direction, cell] of Object.entries(neighbors)) {
            if (blockAt(...cell as [number, number, number])?.state.name === name) completed[direction] = 'true';
          }
        }
      }
      const match = variants.find(([key]) => key && accepts(variantCondition(key), completed)) ?? variants.find(([key]) => !key) ?? variants[0];
      const choices: unknown[] = match ? [match[1]] : [];
      for (const part of multipart) if (part?.apply && accepts(part.when, completed)) choices.push(part.apply);
      const parts = choices.flatMap((choice, i) => {
        const selected = chooseWeighted(choice, pos as [number, number, number], i);
        if (typeof selected?.model !== 'string') return [];
        const model = this.modelRef(selected.model, namespace);
        if (model && !particle) particle = this.textureMaterial(model, '#particle')?.texture;
        const x = Number.isFinite(selected.x) ? selected.x : 0;
        const y = Number.isFinite(selected.y) ? selected.y : 0;
        const z = Number.isFinite(selected.z) ? selected.z : 0;
        const uvlock = selected.uvlock === true;
        return model?.elements.length ? [{ key: `${model.name}:${x}:${y}:${z}:${uvlock}`, model, x, y, z, uvlock }] : [];
      });
      if (parts.length) return parts;
    }

    const [namespace, path] = name.split(':');
    const key = `${namespace}:block/${path}`;
    const model = this.model(key);
    if (model?.elements.length) return [{ key, model }];
    if (model && !particle) particle = this.textureMaterial(model, '#particle')?.texture;
    return [specialBlockPart(this, { name, properties: completed }, entity, particle) ?? missingBlockPart];
  }

  image(key: string | symbol): Promise<DecodedTexture | null> {
    const name = key as string;
    const resource = this.textures.get(name);
    if (!resource) return Promise.resolve(null);
    if (!this.images.has(name)) {
      const decoded = resource.load ? resource.load() : decodeTexture(resource.bytes!, resource.animation);
      this.images.set(name, decoded.catch(() => null));
    }
    return this.images.get(name)!;
  }

  animationTick(now: number = performance.now()): number {
    return Math.max(0, Math.floor((now - this.#animationStart) / TEXTURE_TICK_MS));
  }

  async textureImage(key: string | symbol): Promise<DecodedTexture> {
    return (await this.image(key)) ?? missingTextureImage();
  }
}
