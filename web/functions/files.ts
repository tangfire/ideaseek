/**
 * 云端文件管理四路由（HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §3.4，切片 2）。
 *
 * 平台无事务（CLOUD_NATIVE_REFACTOR_PLAN.md:113）：覆盖与删除都拆成
 * "先读快照 → 写新行/置终态 → 按快照 id 逐行 CAS（带返回行核对，硬规则 2）"。
 * 快照在插入**之前**读：只清比自己老的行，并发同路径上传不会互相清掉
 * （否则两败俱伤、路径下一行不剩）；两步之间崩溃最多留下两行 ready，
 * 下载按 created_at 最新取胜、下次上传自愈——宁可短暂重复，绝不凭空丢行。
 *
 * 字节与元数据分离：存储寻址一律用服务端生成的 storage_key（FileStore.put 返回），
 * 用户 path 只进 cloud_file.path 一行，不参与存储寻址（§5）。
 * 下载按 (project_id, path) 精确查行，不做任何文件系统拼接。
 */
import type { BackendErrorLike, Db } from './deps.ts';
import { rows } from './deps.ts';
import { byExternalId, canRead, deniesAsAbsent, type Viewer } from './views.ts';
import { auditWrite, isSafeRelativePath } from './commands.ts';
import { fileStore, openStoreFor, type FileStore } from './storage.ts';

const ALLOWED_PREFIXES = ['papers/', 'datasets/', 'reports/'];
const ALLOWED_MIME = new Set(['application/pdf', 'text/plain', 'text/csv', 'application/json']);
const EXT_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
};
const MAX_LIST = 100;

interface FileRow {
  id: string;
  project_id: string;
  external_file_id: string;
  path: string;
  original_name: string;
  size: number;
  content_hash: string;
  mime_type: string | null;
  storage_backend: string;
  storage_key: string;
  status: string;
  referenced_count: number;
  created_by: string;
  created_at: string;
}

function fileCard(row: FileRow): Record<string, unknown> {
  return {
    external_file_id: row.external_file_id,
    path: row.path,
    original_name: row.original_name,
    size: row.size,
    mime_type: row.mime_type,
    storage_backend: row.storage_backend,
    status: row.status,
    referenced_count: row.referenced_count,
    created_at: row.created_at,
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/** 缺省路径 `papers/<name>`：只做结构消毒（真实文件名保留在 original_name 里展示）。 */
function defaultUploadPath(originalName: string): string {
  const base = originalName.split(/[\\/]/).pop() ?? '';
  const safe = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 160);
  return `papers/${safe || 'file'}`;
}

/**
 * MIME 白名单判定：声明值在白名单 → 用声明；否则按扩展名兜底（浏览器对
 * `.csv` 常报 `application/vnd.ms-excel` 或空串）；两者都不中 → null（400）。
 * 服务侧永远按这里落库的值回包，且下载强制 attachment + nosniff。
 */
function effectiveMime(declared: string | null, path: string): string | null {
  const normalized = (declared ?? '').split(';')[0]!.trim().toLowerCase();
  if (ALLOWED_MIME.has(normalized)) return normalized;
  const dot = path.lastIndexOf('.');
  const inferred = dot >= 0 ? EXT_MIME[path.slice(dot).toLowerCase()] : undefined;
  return inferred ?? null;
}

/** 有界读取：超过 cap 直接中止并返回 null（不把超限请求体读进内存）。 */
async function readBodyBounded(request: Request, cap: number): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function requireOwnedProject(
  db: Db,
  viewer: Viewer,
  externalId: string,
  BackendError: BackendErrorLike,
) {
  if (!viewer.ownerId) throw new BackendError('login_required', 401);
  const project = await byExternalId(db, externalId, BackendError);
  if (!project) throw new BackendError('not_found', 404);
  if (project.owner_id !== viewer.ownerId) {
    throw new BackendError(deniesAsAbsent(viewer) ? 'not_found' : 'no_access', deniesAsAbsent(viewer) ? 404 : 403);
  }
  return project;
}

function decodeStoredPath(raw: string, BackendError: BackendErrorLike): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new BackendError('invalid_input:file.path', 400);
  }
}

/** `GET /projects/{external_id}/files`：Owner 上传（multipart 主路 + octet-stream 降级）。 */
export async function fileUploadView(
  db: Db,
  viewer: Viewer,
  store: FileStore,
  externalId: string,
  request: Request,
  BackendError: BackendErrorLike,
): Promise<Response> {
  const project = await requireOwnedProject(db, viewer, externalId, BackendError);

  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  let bytes: Uint8Array;
  let originalName: string;
  let declaredMime: string | null = null;
  let explicitPath: string | null = null;

  if (contentType.startsWith('multipart/form-data')) {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      throw new BackendError('invalid_input:file.body', 400);
    }
    const entry = form.get('file');
    if (!entry || typeof entry === 'string' || typeof (entry as Blob).arrayBuffer !== 'function') {
      throw new BackendError('invalid_input:file', 400);
    }
    const file = entry as File;
    bytes = new Uint8Array(await file.arrayBuffer());
    originalName = file.name || 'upload';
    declaredMime = file.type || null;
    const pathField = form.get('path');
    explicitPath = typeof pathField === 'string' && pathField.trim() ? pathField.trim() : null;
  } else if (contentType.startsWith('application/octet-stream')) {
    const bounded = await readBodyBounded(request, store.maxFileBytes);
    if (bounded === null) throw new BackendError('invalid_input:file.too_large', 400);
    bytes = bounded;
    explicitPath = request.headers.get('x-file-path');
    if (!explicitPath) throw new BackendError('invalid_input:file.path', 400);
    originalName = explicitPath.split('/').pop() || 'upload';
    declaredMime = request.headers.get('x-file-mime');
  } else {
    throw new BackendError('invalid_input:file.content_type', 400);
  }

  if (bytes.byteLength > store.maxFileBytes) throw new BackendError('invalid_input:file.too_large', 400);

  const path = explicitPath ?? defaultUploadPath(originalName);
  if (!isSafeRelativePath(path) || !ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    throw new BackendError('invalid_input:file.path', 400);
  }
  const mime = effectiveMime(declaredMime, path);
  if (!mime) throw new BackendError('invalid_input:file.mime', 400);

  // 先字节后行：store.put 失败时一行未写（旧行原样可下载）；行失败只留孤儿字节。
  const storageKey = await store.put(bytes, mime);

  // 快照必须在插入前读：只清"比我老的行"，并发上传互不相残（见文件头注释）。
  const olderReady = rows<{ id: string }>(
    await db
      .from<{ id: string }>('cloud_file')
      .select('id')
      .eq('project_id', project.id)
      .eq('path', path)
      .eq('status', 'ready')
      .limit(50),
    BackendError,
  );

  const now = new Date().toISOString();
  const externalFileId = `file-${crypto.randomUUID().slice(0, 8)}`;
  const inserted = rows<FileRow>(
    await db
      .from<FileRow>('cloud_file')
      .insert({
        project_id: project.id,
        external_file_id: externalFileId,
        path,
        original_name: originalName.slice(0, 200),
        size: bytes.byteLength,
        content_hash: await sha256Hex(bytes),
        mime_type: mime,
        storage_backend: store.backend,
        storage_key: storageKey,
        status: 'ready',
        referenced_count: 0,
        created_by: viewer.ownerId!,
        created_at: now,
      })
      .select('*'),
    BackendError,
  );
  let row = inserted[0];
  if (!row) {
    // 受管 SDK 的 insert 成功也可能不返回行（cloud_task_lease 同款前科）：按唯一键读回。
    row = rows<FileRow>(
      await db
        .from<FileRow>('cloud_file')
        .select('*')
        .eq('project_id', project.id)
        .eq('external_file_id', externalFileId)
        .limit(1),
      BackendError,
    )[0];
  }
  if (!row) throw new BackendError('write_failed', 500);

  let replaced = 0;
  for (const older of olderReady) {
    if (older.id === row.id) continue;
    const done = rows<{ id: string }>(
      await db
        .from<{ id: string }>('cloud_file')
        .update({ status: 'superseded' })
        .eq('id', older.id)
        .eq('status', 'ready')
        .select('id'),
      BackendError,
    );
    if (done.length > 0) replaced += 1;
  }

  return Response.json({ ok: true, file: fileCard(row), replaced });
}

/** `GET /views/files?external_id=`：清单 + capability；只读角色可见元数据（§3.4）。 */
export async function fileListView(
  db: Db,
  viewer: Viewer,
  store: FileStore,
  externalId: string,
  BackendError: BackendErrorLike,
): Promise<Response> {
  const project = await byExternalId(db, externalId, BackendError);
  if (!project) throw new BackendError('not_found', 404);
  if (!canRead(viewer, project)) {
    throw new BackendError(deniesAsAbsent(viewer) ? 'not_found' : 'no_access', deniesAsAbsent(viewer) ? 404 : 403);
  }
  const files = rows<FileRow>(
    await db
      .from<FileRow>('cloud_file')
      .select('*')
      .eq('project_id', project.id)
      .eq('status', 'ready')
      .order('created_at', { ascending: false })
      .limit(MAX_LIST + 1),
    BackendError,
  );
  return Response.json({
    ok: true,
    capability: { max_file_bytes: store.maxFileBytes, storage_backend: store.backend },
    files: files.slice(0, MAX_LIST).map(fileCard),
    truncated: files.length > MAX_LIST,
  });
}

/** 取该路径当前 ready 的那一行（并发覆盖留下多行时按最新取胜，与下载同口径）。 */
async function latestReadyFile(db: Db, projectId: string, path: string, BackendError: BackendErrorLike): Promise<FileRow | undefined> {
  return rows<FileRow>(
    await db
      .from<FileRow>('cloud_file')
      .select('*')
      .eq('project_id', projectId)
      .eq('path', path)
      .eq('status', 'ready')
      .order('created_at', { ascending: false })
      .limit(1),
    BackendError,
  )[0];
}

async function storeForRow(db: Db, row: FileRow, current: FileStore, BackendError: BackendErrorLike): Promise<FileStore> {
  if (row.storage_backend === current.backend) return current;
  const other = await openStoreFor(db, BackendError, row.storage_backend as 'qoder_storage' | 'db');
  if (!other) throw new BackendError('storage_unavailable', 503);
  return other;
}

/** `GET /files/{path}?external_id=`：字节下载（会话头鉴权，前端 fetch→blob，不能用 `<a>` 直链）。 */
export async function fileDownloadView(
  db: Db,
  viewer: Viewer,
  store: FileStore,
  externalId: string,
  rawPath: string,
  BackendError: BackendErrorLike,
): Promise<Response> {
  const project = await byExternalId(db, externalId, BackendError);
  if (!project) throw new BackendError('not_found', 404);
  // 能读项目才谈得上下载；到这一步存在性已经由清单披露，拒绝一律 403 不再装 404。
  if (!canRead(viewer, project)) {
    throw new BackendError(deniesAsAbsent(viewer) ? 'not_found' : 'no_access', deniesAsAbsent(viewer) ? 404 : 403);
  }
  const path = decodeStoredPath(rawPath, BackendError);
  const row = await latestReadyFile(db, project.id, path, BackendError);
  if (!row) throw new BackendError('not_found', 404);

  // 字节分级（§8 开放问题 4 定案）：Owner 全量；非 Owner 仅 listed 项目里
  // **被引用**的文件（成果陈列的落地件），其余角色只见元数据。
  const isOwner = viewer.ownerId !== null && viewer.ownerId === project.owner_id;
  if (!isOwner && !(project.visibility === 'listed' && row.referenced_count > 0)) {
    throw new BackendError('no_access', 403);
  }

  const rowStore = await storeForRow(db, row, store, BackendError);
  let bytes: Uint8Array;
  try {
    bytes = await rowStore.get(row.storage_key);
  } catch {
    // 行在、字节不在：如实报存储不可读，不返回空字节冒充成功。
    throw new BackendError('storage_unavailable', 503);
  }

  const asciiName = (row.original_name || 'download').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encodedName = encodeURIComponent(row.original_name || 'download').replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return new Response(bytes, {
    headers: {
      'content-type': row.mime_type ?? 'application/octet-stream',
      'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

/** `DELETE /files/{path}?external_id=`：Owner 删除；引用保护宁可误拒不可误删（§3.5）。 */
export async function fileDeleteView(
  db: Db,
  viewer: Viewer,
  store: FileStore,
  externalId: string,
  rawPath: string,
  BackendError: BackendErrorLike,
): Promise<Response> {
  const project = await requireOwnedProject(db, viewer, externalId, BackendError);
  const path = decodeStoredPath(rawPath, BackendError);

  const ready = rows<FileRow>(
    await db
      .from<FileRow>('cloud_file')
      .select('*')
      .eq('project_id', project.id)
      .eq('path', path)
      .eq('status', 'ready')
      .limit(50),
    BackendError,
  );
  if (ready.length === 0) throw new BackendError('not_found', 404);

  for (const row of ready) {
    if (row.referenced_count > 0) throw new BackendError('invalid_input:file_referenced', 409);
    // 无触发器维护计数：删前重查实际引用（cloud_material.source_file_id 是当前唯一引用面）。
    // 撤回（软删）的材料不再消费文件——指针保留作历史，但不构成删除阻拦，
    // 否则引用过一次的文件永远删不掉（部署态实测出的死端）。
    const refs = rows<{ id: string; status: string }>(
      await db.from<{ id: string; status: string }>('cloud_material').select('id,status').eq('source_file_id', row.id).limit(50),
      BackendError,
    );
    if (refs.some((ref) => ref.status !== 'superseded')) throw new BackendError('invalid_input:file_referenced', 409);
  }

  const survivors: FileRow[] = [];
  let bytesDeleted = 0;
  for (const row of ready) {
    const done = rows<{ id: string }>(
      await db
        .from<{ id: string }>('cloud_file')
        .update({ status: 'superseded' })
        .eq('id', row.id)
        .eq('status', 'ready')
        .select('id'),
      BackendError,
    );
    if (done.length === 0) continue; // 并发下已被别的请求删掉，跳过即可
    try {
      const rowStore = await storeForRow(db, row, store, BackendError);
      await rowStore.delete(row.storage_key);
      bytesDeleted += 1;
    } catch {
      // 行已终态、字节清理失败：如实计数，不把垃圾回收失败报成删除失败。
    }
    survivors.push({ ...row, status: 'superseded' });
  }
  if (survivors.length === 0) throw new BackendError('not_found', 404);

  await auditWrite(
    db,
    viewer.ownerId!,
    project.id,
    'file_delete',
    { external_file_id: survivors[0]!.external_file_id, path, rows: survivors.length },
    BackendError,
  );
  return Response.json({
    ok: true,
    files: survivors.map(fileCard),
    bytes_deleted: bytesDeleted,
    bytes_cleanup_complete: bytesDeleted === survivors.length,
  });
}
