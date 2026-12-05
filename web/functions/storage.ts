/**
 * FileStore 适配器（HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §3.5）。
 *
 * 两个底座，能力如实下发：
 * - `qoder_storage`：平台注入的 `_qoder/storage.mjs`（部署期注入，同 backend.mjs），
 *   `maxFileBytes = 7 MiB`（请求体 8 MiB 安全线，CLOUD_NATIVE_REFACTOR_PLAN.md:216）；
 * - `db`：字节存 `cloud_file_blob` 行，`maxFileBytes = 1 MiB`。
 *
 * **spike 读数（2026-11-29，切片 0b）**：受管 DDL 拒收 `bytea` 列
 * （`sites_migration_rejected: unsupported_type`，hint 列出的白名单不含 bytea），
 * `text` 对照计划 validated —— 所以 db 底座的 data 列用 **base64 text**，
 * 不是设计稿里先写的 bytea。1 MiB 文件 ≈ 1.4 MB 文本，仍在请求体安全线内。
 *
 * 与设计稿 §3.5 接口的一处细化：`put` 由适配器**内部生成 storage_key 并返回**，
 * 而不是调用方传 key。两个底座的 key 形状不同（storage 是 bucket 相对路径、
 * db 是 blob 行 uuid），调用方不该知道底座细节；`cloud_file.storage_key`
 * 记录的就是这个返回值（设计稿原文："平台存储 key 或 db 行引用"）。
 */
import type { Db, BackendErrorLike } from './deps.ts';
import { rows } from './deps.ts';

/** 平台注入的 storage 模块形状（storage.md 的 Methods and results）。 */
export interface StorageModule {
  upload(objectPath: string, bytes: Uint8Array, options?: { contentType?: string; upsert?: boolean }): Promise<unknown>;
  download(objectPath: string): Promise<Response>;
  remove(objectPaths: string[]): Promise<unknown>;
}

export interface FileStore {
  /** 写入字节，返回记录进 `cloud_file.storage_key` 的不透明键。 */
  put(bytes: Uint8Array, mime: string): Promise<string>;
  get(key: string): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
  backend: 'qoder_storage' | 'db';
  /** 下发给 `/views/files` 的 capability；前端据此显示限额，不写死。 */
  maxFileBytes: number;
}

export const STORAGE_MAX_FILE_BYTES = 7 * 1024 * 1024;
export const DB_MAX_FILE_BYTES = 1024 * 1024;

export interface CreateFileStoreOptions {
  /**
   * 测试注入缝（平台 storage.md：本地测试注入无凭据的 storage fake）。
   * 传 `null` = 明确"没有 storage 模块"；不传 = 部署期动态 import。
   */
  storageModule?: StorageModule | null;
}

async function loadStorageModule(options: CreateFileStoreOptions): Promise<StorageModule | null> {
  if ('storageModule' in options) return options.storageModule ?? null;
  try {
    // 动态 import：模块缺失（未分配 storage 能力）只让本函数返回 null，
    // 不影响站点 boot——与 routes.ts 的 /probe/storage 同一条理由。
    const mod = (await import('./_qoder/storage.mjs')) as { storage?: StorageModule };
    return mod.storage ?? null;
  } catch {
    return null;
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

function dbFileStore(db: Db, BackendError: BackendErrorLike): FileStore {
  return {
    backend: 'db',
    maxFileBytes: DB_MAX_FILE_BYTES,
    async put(bytes) {
      if (bytes.byteLength > DB_MAX_FILE_BYTES) {
        // 路由层先按 capability 拦（400）；这里再拒是防线，触发即编程错误 → 500 如实报。
        throw new Error(`file exceeds db backend limit of ${DB_MAX_FILE_BYTES} bytes`);
      }
      const key = crypto.randomUUID();
      rows(
        await db.from('cloud_file_blob').insertIfAbsent({ file_id: key, data: toBase64(bytes) }, { onConflict: 'file_id' }),
        BackendError,
      );
      return key;
    },
    async get(key) {
      const found = rows<{ data: string }>(await db.from('cloud_file_blob').select('data').eq('file_id', key).limit(1), BackendError);
      const row = found[0];
      if (!row) throw new BackendError('not_found', 404);
      return fromBase64(row.data);
    },
    async delete(key) {
      rows(await db.from('cloud_file_blob').delete().eq('file_id', key), BackendError);
    },
  };
}

function storageFileStore(module: StorageModule): FileStore {
  return {
    backend: 'qoder_storage',
    maxFileBytes: STORAGE_MAX_FILE_BYTES,
    async put(bytes, mime) {
      if (bytes.byteLength > STORAGE_MAX_FILE_BYTES) {
        throw new Error(`file exceeds storage backend limit of ${STORAGE_MAX_FILE_BYTES} bytes`);
      }
      const key = `files/${crypto.randomUUID()}`;
      await module.upload(key, bytes, { contentType: mime, upsert: false });
      return key;
    },
    async get(key) {
      const file = await module.download(key);
      if (!file.ok) throw new Error(`storage download failed with status ${file.status}`);
      return new Uint8Array(await file.arrayBuffer());
    },
    async delete(key) {
      await module.remove([key]);
    },
  };
}

/**
 * 探针建底座：模块注入 + 最小 put/get/remove 往返都成立 → storage 底座；
 * 任一失败 → db 底座并如实标注（设计稿："spike 未过则全量走 db 底座"）。
 * 每个隔离体只探一次（`fileStore()` 缓存），探针自带临时 key，成功后清理。
 */
export async function createFileStore(db: Db, BackendError: BackendErrorLike, options: CreateFileStoreOptions = {}): Promise<FileStore> {
  const module = await loadStorageModule(options);
  if (!module) {
    console.log('[filestore] backend=db reason=no_module');
    return dbFileStore(db, BackendError);
  }
  const probeKey = `probe/${crypto.randomUUID()}`;
  const payload = new TextEncoder().encode(`filestore-probe-${Date.now()}`);
  try {
    await module.upload(probeKey, payload, { contentType: 'text/plain', upsert: false });
    const file = await module.download(probeKey);
    const got = new Uint8Array(await file.arrayBuffer());
    const matched = got.byteLength === payload.byteLength && got.every((byte, index) => byte === payload[index]!);
    await module.remove([probeKey]);
    if (!matched) throw new Error('probe content mismatch');
  } catch (error) {
    console.log(`[filestore] backend=db reason=probe_failed:${(error as { name?: string }).name ?? 'unknown'}`);
    return dbFileStore(db, BackendError);
  }
  console.log('[filestore] backend=qoder_storage');
  return storageFileStore(module);
}

// 按 db 实例缓存：生产只有一个 db（等价单例，探针每隔离体只跑一次）；
// 测试每个用例换 fake db，各拿各的底座，不互相污染字节行。
const storeCache = new WeakMap<Db, Promise<FileStore>>();

/** 探针结果按 db 定一次（设计稿："探针结果在启动时确定一次并写日志"）。 */
export function fileStore(db: Db, BackendError: BackendErrorLike): Promise<FileStore> {
  let cached = storeCache.get(db);
  if (!cached) {
    cached = createFileStore(db, BackendError);
    storeCache.set(db, cached);
  }
  return cached;
}

/**
 * 按**行内** backend 取底座（设计稿 §3.5："读写始终按行内 backend 分派，
 * 允许迁移期两种底座并存"）。当前探针结果与行一致时调用方应直接用当前实例，
 * 只有不一致才走到这里。storage 底座但模块不可用 → null，调用方如实报 503，
 * 不把"读不到"降级成空内容。
 */
export async function openStoreFor(
  db: Db,
  BackendError: BackendErrorLike,
  backend: 'qoder_storage' | 'db',
  options: CreateFileStoreOptions = {},
): Promise<FileStore | null> {
  if (backend === 'db') return dbFileStore(db, BackendError);
  if (backend !== 'qoder_storage') return null;
  const module = await loadStorageModule(options);
  return module ? storageFileStore(module) : null;
}
