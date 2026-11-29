/**
 * FileStore 适配器（HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §3.5，切片 1 的"测试 14（降级）"）。
 *
 * 钉住的契约：
 * - 探针决定底座：模块缺失或往返失败 → db 底座，**如实标注**（不假装 storage 可用）；
 * - 两个底座的 capability 不同（storage 7 MiB / db 1 MiB），且 put 超限必拒——
 *   限额由底座决定并下发，前端不写死（§9.1 硬伤 3）；
 * - db 底座字节走 base64 text（spike 0b 实测 bytea 被受管 DDL 拒收）；
 * - storage 底座 key 形状是 `files/<uuid>`，db 底座是 blob 行 uuid——调用方不感知底座。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFileStore, fileStore, DB_MAX_FILE_BYTES, STORAGE_MAX_FILE_BYTES } from '../storage.ts';
import type { StorageModule } from '../storage.ts';
import { createFakeDb } from '../dev/fake-db.ts';

interface FakeStorage extends StorageModule {
  uploads: Array<{ path: string; bytes: Uint8Array; contentType?: string }>;
  removed: string[];
}

function fakeStorage(overrides: Partial<StorageModule> = {}): FakeStorage {
  const objects = new Map<string, Uint8Array>();
  const uploads: FakeStorage['uploads'] = [];
  const removed: string[] = [];
  return {
    uploads,
    removed,
    async upload(path, bytes, options) {
      uploads.push({ path, bytes, contentType: options?.contentType });
      objects.set(path, bytes);
      return { ok: true };
    },
    async download(path) {
      const bytes = objects.get(path);
      if (!bytes) return new Response('not found', { status: 404 });
      return new Response(bytes);
    },
    async remove(paths) {
      for (const path of paths) {
        objects.delete(path);
        removed.push(path);
      }
      return { ok: true };
    },
    ...overrides,
  };
}

test('没有 storage 模块 → db 底座，capability 如实是 1 MiB', async () => {
  const fake = createFakeDb();
  const store = await createFileStore(fake.db, fake.BackendError, { storageModule: null });
  assert.equal(store.backend, 'db');
  assert.equal(store.maxFileBytes, DB_MAX_FILE_BYTES);
  assert.equal(DB_MAX_FILE_BYTES, 1024 * 1024);
});

test('模块注入且探针往返成功 → storage 底座，capability 7 MiB，探针 key 被清理', async () => {
  const fake = createFakeDb();
  const storage = fakeStorage();
  const store = await createFileStore(fake.db, fake.BackendError, { storageModule: storage });
  assert.equal(store.backend, 'qoder_storage');
  assert.equal(store.maxFileBytes, STORAGE_MAX_FILE_BYTES);
  assert.equal(STORAGE_MAX_FILE_BYTES, 7 * 1024 * 1024);
  // 探针用的是 probe/ 前缀的一次性 key，成功后必须删掉，不留残骸。
  assert.equal(storage.removed.length, 1, '探针对象应被清理');
  assert.match(storage.removed[0]!, /^probe\//);
  // 探针自己的上传不算业务写入。
  assert.equal(storage.uploads.length, 1);
});

test('模块注入但探针往返失败 → 降级 db 底座，不假装 storage 可用', async () => {
  const fake = createFakeDb();
  const broken = fakeStorage({
    async download() {
      throw new Error('gateway unavailable');
    },
  });
  const store = await createFileStore(fake.db, fake.BackendError, { storageModule: broken });
  assert.equal(store.backend, 'db', '往返失败必须降级');
  assert.equal(store.maxFileBytes, DB_MAX_FILE_BYTES);
});

test('db 底座 put/get/delete 往返字节一致，key 不透明', async () => {
  const fake = createFakeDb();
  const store = await createFileStore(fake.db, fake.BackendError, { storageModule: null });
  const payload = new Uint8Array([0, 1, 2, 253, 254, 255, 128]);
  const key = await store.put(payload, 'application/pdf');
  assert.equal(typeof key, 'string');
  assert.ok(key.length > 0);
  const got = await store.get(key);
  assert.deepEqual([...got], [...payload], 'base64 text 往返必须逐字节一致');
  await store.delete(key);
  await assert.rejects(() => store.get(key), (error: { code?: string }) => error?.code === 'not_found');
});

test('db 底座 put 超 1 MiB 直接拒，不写半截行', async () => {
  const fake = createFakeDb();
  const store = await createFileStore(fake.db, fake.BackendError, { storageModule: null });
  const tooBig = new Uint8Array(DB_MAX_FILE_BYTES + 1);
  await assert.rejects(() => store.put(tooBig, 'application/pdf'), /exceeds db backend limit/);
  assert.equal(fake.rowsOf('cloud_file_blob').length, 0, '超限不得留下任何行');
});

test('storage 底座：key 带 files/ 前缀、带 contentType，get 走 download，delete 走 remove', async () => {
  const fake = createFakeDb();
  const storage = fakeStorage();
  const store = await createFileStore(fake.db, fake.BackendError, { storageModule: storage });
  const payload = new TextEncoder().encode('paper-bytes');
  const key = await store.put(payload, 'text/plain');
  assert.match(key, /^files\//, 'storage key 必须在 files/ 前缀下（服务端构造，不信任浏览器路径）');
  const lastUpload = storage.uploads.at(-1)!;
  assert.equal(lastUpload.contentType, 'text/plain');
  const got = await store.get(key);
  assert.deepEqual([...got], [...payload]);
  await store.delete(key);
  assert.ok(storage.removed.includes(key));
});

test('storage 底座 get 对不存在的 key 报错，不返回空字节冒充成功', async () => {
  const fake = createFakeDb();
  const store = await createFileStore(fake.db, fake.BackendError, { storageModule: fakeStorage() });
  await assert.rejects(() => store.get('files/nope'), /status 404/);
});

test('storage 底座 put 超 7 MiB 直接拒', async () => {
  const fake = createFakeDb();
  const storage = fakeStorage();
  const store = await createFileStore(fake.db, fake.BackendError, { storageModule: storage });
  const tooBig = new Uint8Array(STORAGE_MAX_FILE_BYTES + 1);
  await assert.rejects(() => store.put(tooBig, 'application/pdf'), /exceeds storage backend limit/);
  assert.equal(storage.uploads.length, 1, '只有探针那一次上传，超限不得触发真实 upload');
});

test('fileStore() 是单例：两次调用同一个底座实例（探针只跑一次）', async () => {
  const fake = createFakeDb();
  // 单例缓存是模块级的，这里只断言"同一 promise"，不假设底座类型。
  const first = fileStore(fake.db, fake.BackendError);
  const second = fileStore(fake.db, fake.BackendError);
  assert.equal(first, second, '同一隔离体内探针只能跑一次');
  await first;
});
