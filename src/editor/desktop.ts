import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import { JAVA_STRUCTURE_FORMATS } from '../core/scene.ts';
import type { Project, BuildScene, Clipboard } from '../core/scene.ts';
import { packStructure, unpackStructureToScene } from '../core/structure-ipc.ts';
import { decodeNativeProject, encodeNativeProject, NATIVE_PROJECT_FORMAT } from '../core/native-project.ts';
import { parseAsset } from '../bim/assets.ts';
import type { ArchitecturalAsset } from '../bim/types.ts';

export const desktop = isTauri();
export const PACK_ARCHIVE_FORMATS = ['zip', 'jar'];
export const STRUCTURE_FORMATS: string[] = desktop ? [...JAVA_STRUCTURE_FORMATS, 'mcstructure'] : JAVA_STRUCTURE_FORMATS as unknown as string[];
export const PROJECT_FORMATS = [...STRUCTURE_FORMATS, NATIVE_PROJECT_FORMAT];

/** A resource pack the editor finds on disk. */
export interface DiskPack {
  id: string;
  name: string;
  kind: string;
  path?: string;
}

/** A structure file the editor opens. */
export interface OpenedStructure {
  path: string;
  format: string;
  project: Project;
}

export interface OpenedProject {
  path: string | null;
  format: string;
  scene: BuildScene;
}

/** A structure file the editor writes. */
export interface SavedStructure {
  path: string;
  format: string;
  bytes: number;
}

/** A replay video the editor writes. */
export interface SavedReplay {
  path: string;
  bytes: number;
}

/** The state of the MCP server. */
export interface McpStatus {
  url: string;
  error: string | null;
  port: number;
  access: 'disabled' | 'read_only' | 'read_write' | null;
  allowPackImport: boolean | null;
  limits: unknown;
}

/** The translations of one Minecraft language. */
export interface Translations {
  locales: string[];
  labels: Record<string, string>;
  unavailable: boolean;
}

const types: Record<string, string> = {
  nbt: 'Minecraft Java 原版结构',
  litematic: 'Litematica 投影',
  mcstructure: 'Minecraft 基岩版结构',
  png: 'PNG 图片',
  builder: 'Builder 原生工程',
};

export function safeFilename(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'build';
}

export function fileInfo(path: string) {
  const filename = path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)!;
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return { filename, name: filename, extension: '' };
  return { filename, name: filename.slice(0, dot), extension: filename.slice(dot + 1).toLowerCase() };
}

export function structureFileInfo(path: string) {
  if (typeof path !== 'string') throw new Error('请提供结构文件路径。');
  const { name, extension } = fileInfo(path);
  if (!STRUCTURE_FORMATS.includes(extension)) {
    throw new Error(`请选择 ${STRUCTURE_FORMATS.map(format => '.' + format).join('、')} 文件。`);
  }
  return { name, format: extension };
}

export function projectFileInfo(path: string) {
  if (typeof path !== 'string') throw new Error('请提供工程文件路径。');
  const { name, extension } = fileInfo(path);
  if (!PROJECT_FORMATS.includes(extension)) {
    throw new Error(`请选择 ${PROJECT_FORMATS.map(format => '.' + format).join('、')} 文件。`);
  }
  return { name, format: extension };
}

export async function readBrowserStructureFile(file: File, clipboard?: Clipboard, blockLimit?: number) {
  const { name, format } = structureFileInfo(file.name);
  const { decodeStructureToScene } = await import('../core/structure.ts');
  const scene = await decodeStructureToScene(new Uint8Array(await file.arrayBuffer()), format, name, clipboard, blockLimit);
  return { path: null, format, scene } satisfies OpenedProject;
}

async function* fileChunks(file: File) {
  const reader = file.stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
}

export async function readBrowserProjectFile(file: File, clipboard?: Clipboard, blockLimit?: number) {
  const { format } = projectFileInfo(file.name);
  if (format !== NATIVE_PROJECT_FORMAT) return readBrowserStructureFile(file, clipboard, blockLimit);
  const scene = await decodeNativeProject(fileChunks(file), clipboard, blockLimit);
  return { path: null, format, scene } satisfies OpenedProject;
}

export async function chooseStructureFiles(): Promise<string[] | File[]> {
  if (desktop) {
    return (await open({ multiple: true, filters: [{ name: 'Builder 工程与 Minecraft 结构文件', extensions: PROJECT_FORMATS }] })) ?? [];
  }
  return new Promise<File[]>(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = PROJECT_FORMATS.map(extension => '.' + extension).join(',');
    input.addEventListener('change', () => resolve([...(input.files as FileList)]));
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}

function chooseSavePath(name: string, extension: string) {
  return save({ defaultPath: `${name}.${extension}`, filters: [{ name: types[extension], extensions: [extension] }] });
}

export async function chooseStructureSavePath(name: string, format: string) {
  const path = await chooseSavePath(safeFilename(name), format);
  if (path && structureFileInfo(path).format !== format) throw new Error('文件扩展名需要与保存格式一致。');
  return path;
}

export async function chooseProjectSavePath(name: string, format: string) {
  const path = await chooseSavePath(safeFilename(name), format);
  if (path && projectFileInfo(path).format !== format) throw new Error('文件扩展名需要与保存格式一致。');
  return path;
}

function downloadFile(bytes: Uint8Array | Blob, name: string, extension: string) {
  const url = URL.createObjectURL(bytes instanceof Blob ? bytes : new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name}.${extension}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return link.download;
}

export async function saveFile(bytes: Uint8Array, name: string, extension: string) {
  if (!desktop) return downloadFile(bytes, name, extension);
  const path = await chooseSavePath(name, extension);
  if (!path) return null;
  await writeFile(bytes, path);
  return path;
}

export async function writeFile(bytes: Uint8Array, path: string) {
  if (desktop) await invoke('save_document', { path, data: encodeBase64(bytes) });
  else downloadFile(bytes, safeFilename(fileInfo(path).name), fileInfo(path).extension);
  return path;
}

export async function saveNativeProject(scene: BuildScene, path: string | null, overwrite = true, fileName?: string) {
  if (desktop) {
    const iter = encodeNativeProject(scene);
    const first = iter.next();
    if (first.done) throw new Error('The project file is empty.');
    const second = iter.next();
    if (second.done) {
      return saveBinary<SavedStructure>('save_project_file', first.value, { path, overwrite });
    }
    const id = await invoke<string>('begin_project_save', { path, overwrite });
    const sendChunk = (chunk: Uint8Array) =>
      invoke<void>('write_project_chunk', chunk, { headers: { 'X-Builder-Save-Session': id } });
    try {
      let pending = sendChunk(first.value);
      let nextChunk: Uint8Array | undefined = second.value;
      while (nextChunk) {
        const current = nextChunk;
        const step = iter.next();
        nextChunk = step.done ? undefined : step.value;
        await pending;
        pending = sendChunk(current);
      }
      await pending;
      return await invoke<SavedStructure>('finish_project_save', { id });
    } catch (error) {
      await invoke<void>('abort_project_save', { id }).catch(() => {});
      throw error;
    }
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (const chunk of encodeNativeProject(scene)) { chunks.push(chunk); bytes += chunk.byteLength; }
  const savedPath = downloadFile(new Blob(chunks as Uint8Array<ArrayBuffer>[]), safeFilename(fileName ?? scene.name), NATIVE_PROJECT_FORMAT);
  return { path: savedPath, format: NATIVE_PROJECT_FORMAT, bytes };
}

export async function readStructureFile(path: string, clipboard?: Clipboard, blockLimit?: number) {
  const buffer = await invoke<ArrayBuffer>('read_structure_file', { path });
  return unpackStructureToScene(new Uint8Array(buffer), clipboard, blockLimit) satisfies OpenedProject;
}

const READ_PROJECT_CHUNK_BYTES = 16 * 1024 * 1024;

async function* projectChunks(path: string) {
  let offset = 0;
  let next: Promise<ArrayBuffer> | null = invoke<ArrayBuffer>('read_project_chunk', { path, offset });
  while (next) {
    const chunk: ArrayBuffer = await next;
    const bytes = new Uint8Array(chunk);
    if (!bytes.length) return;
    offset += bytes.length;
    next = bytes.length === READ_PROJECT_CHUNK_BYTES
      ? invoke<ArrayBuffer>('read_project_chunk', { path, offset })
      : null;
    yield bytes;
  }
}

export async function readProjectFile(path: string, clipboard?: Clipboard, blockLimit?: number) {
  const { format } = projectFileInfo(path);
  if (format !== NATIVE_PROJECT_FORMAT) return readStructureFile(path, clipboard, blockLimit);
  const scene = await decodeNativeProject(projectChunks(path), clipboard, blockLimit);
  return { path, format, scene } satisfies OpenedProject;
}

export async function saveStructureFile(scene: BuildScene, path: string | null, format: string, overwrite: boolean, { preserveOrigin = true, fileName }: { preserveOrigin?: boolean; fileName?: string } = {}) {
  const project = { version: 1 as const, name: scene.name, dataVersion: scene.dataVersion, seed: scene.seed, blocks: scene.blocks };
  if (desktop && format !== 'litematic') {
    return saveBinary<SavedStructure>('save_structure_file', packStructure(project), { path, format, overwrite, preserveOrigin });
  }
  const { encodeLitematic, encodeLitematicRaw, encodeStructure } = await import('../core/structure.ts');
  const options = { preserveOrigin, softwareVersion: __BUILDER_MCP_VERSION__ };
  if (desktop && format === 'litematic') {
    const raw = encodeLitematicRaw(project, options);
    return saveBinary<SavedStructure>('save_structure_file', raw, { path, format, overwrite, preserveOrigin, rawNbt: true });
  }
  const bytes = format === 'litematic'
    ? encodeLitematic(project, options)
    : encodeStructure(project, format, options);
  if (desktop) return saveBinary<SavedStructure>('save_structure_file', bytes, { path, format, overwrite, preserveOrigin, encoded: true });
  const name = safeFilename(fileName ?? scene.name);
  return { path: downloadFile(bytes, name, format), format, bytes: bytes.length };
}

export async function saveReplayFile(buffer: Uint8Array | ArrayBuffer, path: string, overwrite: boolean) {
  return saveBinary<SavedReplay>('save_replay_file', buffer, { path, overwrite });
}

function saveBinary<T>(command: string, bytes: Uint8Array | ArrayBuffer, options: Record<string, unknown>) {
  const metadata = new TextEncoder().encode(JSON.stringify(options));
  return invoke<T>(command, bytes, { headers: { 'X-Builder-Save-Options': encodeBase64(metadata) } });
}

export const packsOnDisk = {
  list: () => invoke<DiskPack[]>('list_resource_packs'),
  setOrder: (ids: string[]) => invoke<void>('set_resource_pack_order', { ids }),
  read: async (id: string) => new Uint8Array(await invoke<ArrayBuffer>('read_resource_pack', { id })),
  remove: (id: string) => invoke<void>('remove_resource_pack', { id }),
  async choose(kind: string): Promise<string[]> {
    if (kind === 'folder' || kind === 'archive-folder') {
      const folder = await open({ directory: true });
      if (!folder) return [];
      if (kind === 'folder') return [folder];
      const archives = await invoke('list_resource_pack_archives', { path: folder }) as string[];
      if (!archives.length) throw new Error('所选文件夹中没有 ZIP 或 JAR 文件。');
      return archives;
    }
    return await open({
      multiple: true,
      filters: [{ name: '资源包 ZIP / Minecraft JAR', extensions: PACK_ARCHIVE_FORMATS }],
    }) ?? [];
  },
  import: (path: string) => invoke<DiskPack>('import_resource_pack', { path }),
};

const BROWSER_ASSETS_KEY = 'buildermcp.assetLibrary';

function readBrowserAssets(): ArchitecturalAsset[] {
  try {
    const raw = JSON.parse(localStorage.getItem(BROWSER_ASSETS_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    const out: ArchitecturalAsset[] = [];
    for (const item of raw) {
      try { out.push(parseAsset(item)); } catch { /* Skip corrupted entry. */ }
    }
    return out;
  } catch { return []; }
}

function writeBrowserAssets(assets: ArchitecturalAsset[]) {
  localStorage.setItem(BROWSER_ASSETS_KEY, JSON.stringify(assets));
}

export interface SavedAssetFile {
  path: string;
  bytes: number;
}

export const assetsOnDisk = {
  async list(): Promise<ArchitecturalAsset[]> {
    if (!desktop) return readBrowserAssets();
    const raw = await invoke<unknown[]>('list_library_assets');
    const out: ArchitecturalAsset[] = [];
    for (const item of raw) {
      try { out.push(parseAsset(item)); } catch { /* Skip invalid asset file on disk. */ }
    }
    return out;
  },
  async save(asset: ArchitecturalAsset, overwrite: boolean): Promise<string> {
    if (!desktop) {
      const list = readBrowserAssets();
      const idx = list.findIndex(item => item.id === asset.id);
      if (idx >= 0 && !overwrite) {
        throw new Error(`Global asset library already has "${asset.id}". Set overwrite to true to replace it.`);
      }
      if (idx >= 0) list[idx] = asset;
      else list.push(asset);
      writeBrowserAssets(list);
      return `local:${asset.id}`;
    }
    return invoke<string>('save_library_asset', { id: asset.id, asset, overwrite });
  },
  async remove(id: string): Promise<boolean> {
    if (!desktop) {
      const list = readBrowserAssets();
      const next = list.filter(item => item.id !== id);
      if (next.length === list.length) return false;
      writeBrowserAssets(next);
      return true;
    }
    return invoke<boolean>('delete_library_asset', { id });
  },
  async readFile(path: string): Promise<string> {
    if (!desktop) throw new Error('Reading local asset paths requires the desktop app.');
    return invoke<string>('read_asset_file', { path });
  },
  async writeFile(asset: ArchitecturalAsset, path: string | null, overwrite: boolean): Promise<SavedAssetFile> {
    const data = JSON.stringify(asset, null, 2);
    if (!desktop) {
      const bytes = new TextEncoder().encode(data);
      const savedPath = downloadFile(bytes, safeFilename(asset.id), 'builder-asset.json');
      return { path: savedPath, bytes: bytes.byteLength };
    }
    return invoke<SavedAssetFile>('write_asset_file', { path, id: asset.id, data, overwrite });
  },
  async chooseImportFiles(): Promise<string[] | File[]> {
    const extensions = ['json', ...STRUCTURE_FORMATS];
    if (desktop) {
      return (await open({
        multiple: true,
        filters: [{ name: '建筑资产 (.json) 与结构文件', extensions }],
      })) ?? [];
    }
    return new Promise<File[]>(resolve => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.accept = extensions.map(ext => '.' + ext).join(',');
      input.addEventListener('change', () => resolve([...(input.files as FileList)]));
      input.addEventListener('cancel', () => resolve([]));
      input.click();
    });
  },
  async chooseExportPath(id: string): Promise<string | null> {
    if (!desktop) return null;
    return save({
      defaultPath: `${safeFilename(id)}.builder-asset.json`,
      filters: [{ name: 'Builder 建筑资产 JSON', extensions: ['json'] }],
    });
  },
};

export const minecraftTranslations = (version: string, locale: string) => invoke<Translations>('minecraft_translations', { version, locale });

/** The request an MCP client sends to the editor. */
interface McpRequest {
  id: unknown;
  name: string;
  arguments: unknown;
  limits: unknown;
}

export async function connectMcp(dispatch: (name: string, args: unknown, limits: unknown) => unknown) {
  let queue: Promise<void> = Promise.resolve();
  await listen('builder-mcp-request', event => {
    const { id, name, arguments: args, limits } = event.payload as McpRequest;
    queue = queue.then(async () => {
      let reply;
      try { reply = { value: await dispatch(name, args, limits) }; }
      catch (error) { reply = { error: error instanceof Error ? error.message : String(error) }; }
      await invoke('mcp_reply', { id, ...reply });
    }).catch(error => console.error('MCP reply failed', error));
  });
  return invoke<McpStatus>('mcp_ready');
}

export const configureMcp = (update: unknown) => invoke<McpStatus>('configure_mcp', { update });

/** The directory of the skill the app ships with, unpacked when the app started. */
export const mcpSkillDir = () => invoke<string | null>('mcp_skill_dir');

export function encodeBase64(bytes: Uint8Array): string {
  const modern = bytes as Uint8Array & { toBase64?: () => string };
  if (typeof modern.toBase64 === 'function') return modern.toBase64();
  const parts = [];
  for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  return btoa(parts.join(''));
}

export function decodeBase64(data: string): Uint8Array {
  const modern = Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array };
  return modern.fromBase64 ? modern.fromBase64(data) : Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
}
