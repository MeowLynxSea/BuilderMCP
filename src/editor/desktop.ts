import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import { JAVA_STRUCTURE_FORMATS } from '../core/scene.ts';
import type { Project } from '../core/scene.ts';
import { packStructure } from '../core/structure-ipc.ts';

export const desktop = isTauri();
export const PACK_ARCHIVE_FORMATS = ['zip', 'jar'];
export const STRUCTURE_FORMATS: string[] = desktop ? [...JAVA_STRUCTURE_FORMATS, 'mcstructure'] : JAVA_STRUCTURE_FORMATS as unknown as string[];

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

export async function readBrowserStructureFile(file: File) {
  const { name, format } = structureFileInfo(file.name);
  const { decodeStructure } = await import('../core/structure.ts');
  const project = await decodeStructure(new Uint8Array(await file.arrayBuffer()), format, name);
  return { path: null, format, project };
}

export async function chooseStructureFiles(): Promise<string[] | File[]> {
  if (desktop) {
    return (await open({ multiple: true, filters: [{ name: 'Minecraft 结构文件', extensions: STRUCTURE_FORMATS }] })) ?? [];
  }
  return new Promise<File[]>(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = STRUCTURE_FORMATS.map(extension => '.' + extension).join(',');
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

function downloadFile(bytes: Uint8Array, name: string, extension: string) {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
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
  await invoke('save_document', { path, data: encodeBase64(bytes) });
  return path;
}

export async function readStructureFile(path: string) {
  return invoke<OpenedStructure>('read_structure_file', { path });
}

export async function saveStructureFile(project: Project, path: string | null, format: string, overwrite: boolean, { preserveOrigin = true }: { preserveOrigin?: boolean } = {}) {
  if (desktop) return saveBinary<SavedStructure>('save_structure_file', packStructure(project), { path, format, overwrite, preserveOrigin });
  const { encodeStructure } = await import('../core/structure.ts');
  const bytes = encodeStructure(project, format, { preserveOrigin, softwareVersion: __BUILDER_MCP_VERSION__ });
  const name = safeFilename(project.name ?? 'build');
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
