/**
 * 云端文件管理四路由（HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §6 测试 8–14）。
 *
 * 钉住的契约：
 * - 全链路：上传 → 清单 → 下载字节一致 → 删除 → 清单消失（8）；
 * - 路径只在白名单前缀下、拒绝 `..`/绝对路径（9）；
 * - 写面必须会话 + Owner，读面按 canRead，字节按 §3.4 定案分级（10）；
 * - 限额与 MIME 白名单在函数边界拒（11）；
 * - 同 path 覆盖：旧行 superseded、新行 ready、下载得新字节（12）；
 * - 引用保护宁可误拒不可误删（13）；
 * - 本地无 _qoder/storage.mjs → 探针降级 db 底座，capability 与行内 backend 如实（14）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { application } from '../routes.ts';
import type { SiteContext } from '../routes.ts';
import { createFakeDb } from '../dev/fake-db.ts';
import { ensureSession, withSession } from '../dev/test-session.ts';

const MIGRATION = new URL('../../migrations/0009_cloud_file.sql', import.meta.url);

async function build() {
  const fake = createFakeDb();
  const owner = fake.seed('cloud_owner', { email: 'owner-files', display_name: null });
  const stranger = fake.seed('cloud_owner', { email: 'stranger-files', display_name: null });
  const project = fake.seed('cloud_project', {
    owner_id: owner.id,
    external_id: 'prj-files',
    title: '文件项目',
    question: null,
    strategy: null,
    autonomy: null,
    visibility: 'private',
    archived_at: null,
    last_sync_at: null,
  });
  const listed = fake.seed('cloud_project', {
    owner_id: owner.id,
    external_id: 'prj-listed-files',
    title: '公开项目',
    question: null,
    strategy: null,
    autonomy: null,
    visibility: 'listed',
    archived_at: null,
    last_sync_at: null,
  });

  const handle = application({
    db: fake.db,
    BackendError: fake.BackendError,
    getUser: () => null,
    upgradeWebSocket: () => {
      throw new Error('本用例不测握手');
    },
  });
  const cookies = new Map<string, string>();
  const as = (user: string | null) =>
    user
      ? withSession(handle, async () => {
          const cached = cookies.get(user);
          if (cached) return cached;
          const fixture = await ensureSession(fake.db, user);
          cookies.set(user, fixture.cookie);
          return fixture.cookie;
        })
      : handle;

  return { fake, as, owner, stranger, project, listed };
}

interface CallResult {
  status: number;
  raw: string;
  json: Record<string, unknown>;
  code: string;
}

async function call(handle: (ctx: SiteContext) => Promise<Response>, path: string, init?: RequestInit): Promise<CallResult> {
  try {
    const response = await handle({ request: new Request(`https://site.test/functions/v1/app${path}`, init), requestId: 'test' });
    const raw = await response.text();
    return {
      status: response.status,
      raw,
      json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      code: raw ? String((JSON.parse(raw) as Record<string, unknown>).code ?? '') : '',
    };
  } catch (error) {
    const code = (error as { code?: string }).code ?? 'internal';
    const status = (error as { status?: number }).status ?? 500;
    return { status, raw: '', json: {}, code };
  }
}

async function callBinary(
  handle: (ctx: SiteContext) => Promise<Response>,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; bytes: Uint8Array; headers: Headers }> {
  // 与 call() 同款边界：路由抛 BackendError，测试入口没有平台的 errorResponse。
  try {
    const response = await handle({ request: new Request(`https://site.test/functions/v1/app${path}`, init), requestId: 'test' });
    const buffer = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, bytes: buffer, headers: response.headers };
  } catch (error) {
    const status = (error as { status?: number }).status ?? 500;
    return { status, bytes: new Uint8Array(), headers: new Headers() };
  }
}

function multipartBody(fields: Record<string, { value?: string; file?: { name: string; type: string; bytes: Uint8Array } }>): FormData {
  const form = new FormData();
  for (const [name, entry] of Object.entries(fields)) {
    if (entry.file) {
      form.append(name, new Blob([entry.file.bytes as unknown as BlobPart], { type: entry.file.type }), entry.file.name);
    } else {
      form.append(name, entry.value ?? '');
    }
  }
  return form;
}

async function upload(
  handle: (ctx: SiteContext) => Promise<Response>,
  externalId: string,
  fileName: string,
  bytes: Uint8Array,
  type: string,
  path?: string,
): Promise<CallResult> {
  const fields: Record<string, { value?: string; file?: { name: string; type: string; bytes: Uint8Array } }> = {
    file: { file: { name: fileName, type, bytes } },
  };
  if (path) fields.path = { value: path };
  return call(handle, `/projects/${externalId}/files`, { method: 'POST', body: multipartBody(fields) });
}

test('8 全链路：上传 → 清单可见 → 下载字节一致 → 删除后清单消失', async () => {
  const { as } = await build();
  const owner = as('owner-files');
  const payload = new TextEncoder().encode('hello file pipeline');

  const up = await upload(owner, 'prj-files', 'hello.txt', payload, 'text/plain');
  assert.equal(up.status, 200, up.raw);
  assert.equal((up.json.file as Record<string, unknown>).path, 'papers/hello.txt');
  assert.equal((up.json.file as Record<string, unknown>).storage_backend, 'db', '本地无 storage 模块，底座如实为 db');

  const list = await call(owner, '/views/files?external_id=prj-files');
  assert.equal(list.status, 200, list.raw);
  const files = list.json.files as Array<Record<string, unknown>>;
  assert.equal(files.length, 1);
  assert.equal(files[0]!.path, 'papers/hello.txt');
  const capability = list.json.capability as Record<string, unknown>;
  assert.equal(capability.storage_backend, 'db');
  assert.equal(capability.max_file_bytes, 1024 * 1024, 'db 底座 capability 是 1 MiB');

  const down = await callBinary(owner, '/files/papers%2Fhello.txt?external_id=prj-files');
  assert.equal(down.status, 200);
  assert.deepEqual([...down.bytes], [...payload], '下载字节必须与上传逐字节一致');
  assert.equal(down.headers.get('content-type'), 'text/plain');
  assert.match(down.headers.get('content-disposition') ?? '', /^attachment;/);
  assert.equal(down.headers.get('x-content-type-options'), 'nosniff');

  const del = await call(owner, '/files/papers%2Fhello.txt?external_id=prj-files', { method: 'DELETE' });
  assert.equal(del.status, 200, del.raw);
  assert.equal(del.json.bytes_cleanup_complete, true);

  const after = await call(owner, '/views/files?external_id=prj-files');
  assert.equal((after.json.files as unknown[]).length, 0, '删除后清单不得再见该文件');
  const gone = await callBinary(owner, '/files/papers%2Fhello.txt?external_id=prj-files');
  assert.equal(gone.status, 404, '删除后下载必须 404');
});

test('9 路径安全：../、绝对路径、白名单外前缀都在入库前拒掉', async () => {
  const { as } = await build();
  const owner = as('owner-files');
  const payload = new TextEncoder().encode('x');

  for (const bad of ['../evil.pdf', '/etc/passwd', 'other/x.pdf', 'papers/../secret.pdf']) {
    const up = await upload(owner, 'prj-files', 'x.pdf', payload, 'application/pdf', bad);
    assert.equal(up.status, 400, `路径 ${bad} 应被拒，实得 ${up.status} ${up.raw}`);
    assert.equal(up.code, 'invalid_input:file.path');
  }

  // octet-stream 降级路同样过这道门。
  const octet = await call(owner, '/projects/prj-files/files', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-file-path': '../octet.pdf' },
    body: payload,
  });
  assert.equal(octet.status, 400);
  assert.equal(octet.code, 'invalid_input:file.path');

  const list = await call(owner, '/views/files?external_id=prj-files');
  assert.equal((list.json.files as unknown[]).length, 0, '被拒的路径不得留下任何行');
});

test('10 权限：匿名 401、非 Owner 写面 403、读面按 canRead、字节按分级', async () => {
  const { as, fake } = await build();
  const anon = as(null);
  const owner = as('owner-files');
  const stranger = as('stranger-files');
  const payload = new TextEncoder().encode('secret bytes');

  // 写面：匿名 401，非 Owner 403（存在性已由列表口径决定，登录者给 403）。
  const anonUp = await upload(anon, 'prj-files', 'a.txt', payload, 'text/plain');
  assert.equal(anonUp.status, 401);
  const strangerUp = await upload(stranger, 'prj-files', 'a.txt', payload, 'text/plain');
  assert.equal(strangerUp.status, 403);
  assert.equal(strangerUp.code, 'no_access');

  await upload(owner, 'prj-files', 'a.txt', payload, 'text/plain');
  const strangerDel = await call(stranger, '/files/papers%2Fa.txt?external_id=prj-files', { method: 'DELETE' });
  assert.equal(strangerDel.status, 403);

  // 读面：private 项目对匿名 404（不确认存在性）、对登录陌生人 403；对 Owner 200。
  const anonList = await call(anon, '/views/files?external_id=prj-files');
  assert.equal(anonList.status, 404);
  const strangerList = await call(stranger, '/views/files?external_id=prj-files');
  assert.equal(strangerList.status, 403);
  const ownerList = await call(owner, '/views/files?external_id=prj-files');
  assert.equal(ownerList.status, 200);

  // 字节分级定案（§3.4/§8-4）：listed 项目里**被引用**的文件，只读角色可下载。
  await upload(owner, 'prj-listed-files', 'ref.txt', payload, 'text/plain');
  const beforeRef = await call(stranger, '/files/papers%2Fref.txt?external_id=prj-listed-files');
  assert.equal(beforeRef.status, 403, 'listed 但未被引用：只给元数据不给字节');
  markReferenced(fake, 'papers/ref.txt');
  const afterRef = await callBinary(stranger, '/files/papers%2Fref.txt?external_id=prj-listed-files');
  assert.equal(afterRef.status, 200, 'listed 且被引用：只读角色应能下载（成果陈列落地件）');
  assert.deepEqual([...afterRef.bytes], [...payload]);
});

// 引用计数由写路径维护，这里直接改行模拟"已被成果陈列引用"的终态。
function markReferenced(fake: Awaited<ReturnType<typeof build>>['fake'], path: string): void {
  const row = fake.rowsOf('cloud_file').find((candidate) => candidate.path === path && candidate.status === 'ready');
  assert.ok(row, `找不到待标记的行 ${path}`);
  row.referenced_count = 1;
}

test('11 限额与类型：超 1 MiB 与 MIME 白名单外都在函数边界拒', async () => {
  const { as } = await build();
  const owner = as('owner-files');

  const tooBig = await call(owner, '/projects/prj-files/files', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-file-path': 'papers/big.txt', 'x-file-mime': 'text/plain' },
    body: new Uint8Array(1024 * 1024 + 1),
  });
  assert.equal(tooBig.status, 400, tooBig.raw);
  assert.equal(tooBig.code, 'invalid_input:file.too_large');

  const badMime = await upload(owner, 'prj-files', 'pic.png', new Uint8Array([137, 80]), 'image/png');
  assert.equal(badMime.status, 400);
  assert.equal(badMime.code, 'invalid_input:file.mime');

  // 空 MIME 靠扩展名兜底：浏览器对 .pdf 偶尔不给 type。
  const inferred = await upload(owner, 'prj-files', 'paper.pdf', new TextEncoder().encode('%PDF-1.4'), '');
  assert.equal(inferred.status, 200, inferred.raw);
  assert.equal((inferred.json.file as Record<string, unknown>).mime_type, 'application/pdf');

  // 非白名单 content-type 整条拒。
  const wrongCt = await call(owner, '/projects/prj-files/files', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(wrongCt.status, 400);
  assert.equal(wrongCt.code, 'invalid_input:file.content_type');
});

test('12 覆盖语义：同 path 再上传 → 旧行 superseded、新行 ready、下载得新字节', async () => {
  const { as, fake } = await build();
  const owner = as('owner-files');
  const v1 = new TextEncoder().encode('version-1');
  const v2 = new TextEncoder().encode('version-2-longer');

  const first = await upload(owner, 'prj-files', 'doc.txt', v1, 'text/plain');
  assert.equal(first.status, 200, first.raw);
  const second = await upload(owner, 'prj-files', 'doc.txt', v2, 'text/plain');
  assert.equal(second.status, 200, second.raw);
  assert.equal(second.json.replaced, 1, '覆盖应把旧行置 superseded 并如实计数');

  const table = fake.rowsOf('cloud_file').filter((row) => row.path === 'papers/doc.txt');
  assert.equal(table.length, 2, '覆盖保留历史行（审计），不物理删除');
  assert.equal(table.filter((row) => row.status === 'ready').length, 1, '同一路径任意时刻至多一行 ready');
  assert.equal(table.filter((row) => row.status === 'superseded').length, 1);

  const down = await callBinary(owner, '/files/papers%2Fdoc.txt?external_id=prj-files');
  assert.equal(down.status, 200);
  assert.deepEqual([...down.bytes], [...v2], '下载必须得新字节');

  const list = await call(owner, '/views/files?external_id=prj-files');
  const files = list.json.files as Array<Record<string, unknown>>;
  assert.equal(files.length, 1, '清单只列 ready 行');
  assert.equal(files[0]!.size, v2.byteLength);
});

test('13 引用保护：referenced_count>0 或材料指向该文件 → 409，行与字节都不动', async () => {
  const { as, fake } = await build();
  const owner = as('owner-files');
  const payload = new TextEncoder().encode('referenced');

  await upload(owner, 'prj-files', 'cited.txt', payload, 'text/plain');
  const row = fake.rowsOf('cloud_file').find((candidate) => candidate.path === 'papers/cited.txt');
  assert.ok(row);

  // 计数口径（写路径维护的权威信号）。
  row.referenced_count = 2;
  const byCount = await call(owner, '/files/papers%2Fcited.txt?external_id=prj-files', { method: 'DELETE' });
  assert.equal(byCount.status, 409);
  assert.equal(byCount.code, 'invalid_input:file_referenced');

  // 实际引用口径（无触发器，删前重查——计数为 0 也不能放过真引用）。
  row.referenced_count = 0;
  fake.seed('cloud_material', {
    project_id: row.project_id,
    external_material_id: 'mat-ref0001',
    kind: 'paper_text',
    title: null,
    content: 'x',
    content_bytes: 1,
    content_hash: 'hash-ref',
    status: 'pending',
    consumed_task_id: null,
    source_file_id: row.id,
    created_by: row.created_by,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const byActual = await call(owner, '/files/papers%2Fcited.txt?external_id=prj-files', { method: 'DELETE' });
  assert.equal(byActual.status, 409, '宁可误拒不可误删');
  assert.equal(fake.rowsOf('cloud_file').find((candidate) => candidate.path === 'papers/cited.txt')!.status, 'ready');

  // 材料撤回（软删）后指针保留但不再阻拦：否则引用过一次的文件永远删不掉。
  const material = fake.rowsOf('cloud_material').find((candidate) => candidate.source_file_id === row.id)!;
  material.status = 'superseded';
  const afterWithdraw = await call(owner, '/files/papers%2Fcited.txt?external_id=prj-files', { method: 'DELETE' });
  assert.equal(afterWithdraw.status, 200, afterWithdraw.raw);
  assert.equal(fake.rowsOf('cloud_file').find((candidate) => candidate.path === 'papers/cited.txt')!.status, 'superseded');
});

test('14 octet-stream 降级路：X-File-Path 传元数据，全链路可用', async () => {
  const { as } = await build();
  const owner = as('owner-files');
  const payload = new TextEncoder().encode('octet-stream-bytes');

  const up = await call(owner, '/projects/prj-files/files', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-file-path': 'reports/octet.txt', 'x-file-mime': 'text/plain' },
    body: payload,
  });
  assert.equal(up.status, 200, up.raw);
  const file = up.json.file as Record<string, unknown>;
  assert.equal(file.path, 'reports/octet.txt');
  assert.equal(file.size, payload.byteLength);

  const down = await callBinary(owner, '/files/reports%2Foctet.txt?external_id=prj-files');
  assert.equal(down.status, 200);
  assert.deepEqual([...down.bytes], [...payload]);

  // 缺 X-File-Path 的 octet-stream 没有可校验的路径 → 400。
  const noPath = await call(owner, '/projects/prj-files/files', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: payload,
  });
  assert.equal(noPath.status, 400);
  assert.equal(noPath.code, 'invalid_input:file.path');
});

test('0009 迁移与写路径列名一致（真库语义核对，fake-db 不校验 schema）', () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  const columns = new Set(
    [...sql.matchAll(/^\s{2}(\w+)\s+(uuid|text|integer|bigint|timestamptz)/gm)].map((match) => match[1]),
  );
  for (const column of [
    'id',
    'project_id',
    'external_file_id',
    'path',
    'original_name',
    'size',
    'content_hash',
    'mime_type',
    'storage_backend',
    'storage_key',
    'status',
    'referenced_count',
    'created_by',
    'created_at',
  ]) {
    assert.ok(columns.has(column), `0009 cloud_file 缺少列 ${column}`);
  }
  assert.ok(sql.includes('CREATE TABLE app.cloud_file_blob'), '0009 必须含 db 底座的字节表');
  // 列定义层面禁 bytea（注释里允许提及该读数）：字节列必须落 text。
  const blobTable = sql.slice(sql.indexOf('CREATE TABLE app.cloud_file_blob'));
  assert.match(blobTable, /data\s+text/, '字节列必须是 text（bytea 被受管 DDL 拒收的 spike 读数）');
  assert.ok(!/data\s+bytea/.test(blobTable), 'bytea 已被实测拒收，迁移列定义不得再写');
});
