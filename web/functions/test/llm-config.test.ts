/**
 * 控制台"模型服务"配置的读写契约（llm-config.ts + 迁移 0010）。
 *
 * 跑法：node --experimental-transform-types --test web/functions/test/llm-config.test.ts
 *
 * 覆盖：读路径脱敏、SSRF 守卫、Key 沿用、校验失败不落库、成功才 upsert。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDb } from '../dev/fake-db.ts';
import { llmConfigView, llmConfigSave, loadLlmConfig } from '../llm-config.ts';
import type { Viewer } from '../views.ts';

const ownerViewer: Viewer = {
  ownerId: 'owner-llm-1',
  anonymousOwnerId: null,
  grantedProjectIds: [],
  limitedProjectIds: [],
  shareProjectId: null,
};

const anonymous: Viewer = {
  ownerId: null,
  anonymousOwnerId: 'anon',
  grantedProjectIds: [],
  limitedProjectIds: [],
  shareProjectId: null,
};

function setup() {
  const fake = createFakeDb();
  fake.seed('cloud_owner', { id: 'owner-llm-1', email: 'llm-owner', display_name: null });
  return fake;
}

function mockFetchOnce(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = handler as unknown as typeof fetch;
  return () => { globalThis.fetch = original; };
}

const okOpenAi = () => new Response(JSON.stringify({
  choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
  model: 'm1',
}), { status: 200, headers: { 'Content-Type': 'application/json' } });

const okAnthropic = () => new Response(JSON.stringify({
  content: [{ type: 'text', text: 'ok' }],
  usage: { input_tokens: 1, output_tokens: 1 },
  model: 'claude-x',
  stop_reason: 'end_turn',
}), { status: 200, headers: { 'Content-Type': 'application/json' } });

test('读路径只回脱敏元数据：api_key 永不出现在 JSON 里', async () => {
  const fake = setup();
  fake.seed('cloud_llm_config', {
    id: 'cfg-1', owner_id: 'owner-llm-1', provider: 'openai',
    base_url: 'https://api.deepseek.com/v1', model: 'deepseek-flash',
    api_key: 'sk-super-secret-value', validated_at: '2026-11-29T00:00:00.000Z', updated_at: '2026-11-29T00:00:00.000Z',
  });

  const res = await llmConfigView(fake.db, ownerViewer, fake.BackendError);
  const raw = await res.text();
  assert.ok(!raw.includes('sk-super-secret-value'), '读路径泄漏了 Key');
  assert.ok(!raw.includes('api_key'), '连 api_key 字段名都不该出现');
  const body = JSON.parse(raw);
  assert.equal(body.ok, true);
  assert.equal(body.configured, true);
  assert.equal(body.provider, 'openai');
  assert.equal(body.model, 'deepseek-flash');
});

test('匿名读配置 = 403 no_access', async () => {
  const fake = setup();
  await assert.rejects(
    () => llmConfigView(fake.db, anonymous, fake.BackendError),
    (err: Error & { code?: string }) => err.code === 'no_access',
  );
});

test('SSRF 守卫：http、localhost、IP 字面量一律拒绝且不发请求', async () => {
  const fake = setup();
  let fetchCalls = 0;
  const restore = mockFetchOnce(() => { fetchCalls++; return okOpenAi(); });
  try {
    for (const bad of ['http://api.example.com/v1', 'https://localhost:8443', 'https://127.0.0.1/v1', 'https://169.254.169.254/', 'not-a-url']) {
      const res = await llmConfigSave(fake.db, ownerViewer, { provider: 'openai', base_url: bad, model: 'm', api_key: 'k' }, fake.BackendError);
      const body = await res.json();
      assert.equal(res.status, 200, '失败也要 200+ok:false，否则前端只剩固定文案');
      assert.equal(body.ok, false, `未拒绝：${bad}`);
      assert.ok(String(body.message).includes('https'), `文案要指路：${bad} → ${body.message}`);
    }
    assert.equal(fetchCalls, 0, '被拒的地址不得发出任何请求');
    assert.equal(fake.rowsOf('cloud_llm_config').length, 0, '被拒的配置不得落库');
  } finally {
    restore();
  }
});

test('校验跑通才保存；失败保留旧配置且响应带真实原因', async () => {
  const fake = setup();
  fake.seed('cloud_llm_config', {
    id: 'cfg-old', owner_id: 'owner-llm-1', provider: 'openai',
    base_url: 'https://old.example.com/v1', model: 'old-model',
    api_key: 'sk-old-key', validated_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  });

  // 401 → llm_config_auth，且不覆盖旧配置。
  let restore = mockFetchOnce(() => new Response('Unauthorized', { status: 401 }));
  try {
    const res = await llmConfigSave(fake.db, ownerViewer, {
      provider: 'openai', base_url: 'https://new.example.com/v1', model: 'new-model', api_key: 'sk-new-key',
    }, fake.BackendError);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, 'llm_config_auth');
    assert.ok(String(body.message).includes('401'), `原因要到 UI：${body.message}`);
    const rows = fake.rowsOf('cloud_llm_config');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.base_url, 'https://old.example.com/v1', '失败不得覆盖旧配置');
    assert.equal(rows[0]!.api_key, 'sk-old-key');
  } finally {
    restore();
  }

  // Key 留空 = 沿用已存的 Key 只换地址（ping 必须带旧 Key）。
  let seenAuth: string | null = null;
  restore = mockFetchOnce((_url, init) => {
    seenAuth = (init?.headers as Record<string, string>)['Authorization'] ?? null;
    return okOpenAi();
  });
  try {
    const res = await llmConfigSave(fake.db, ownerViewer, {
      provider: 'openai', base_url: 'https://new.example.com/v1', model: 'new-model', api_key: '',
    }, fake.BackendError);
    const body = await res.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.validated, true);
    assert.equal(seenAuth, 'Bearer sk-old-key', '留空 Key 时校验必须沿用已保存的 Key');
    const rows = fake.rowsOf('cloud_llm_config');
    assert.equal(rows.length, 1, '更新不得产生第二行（UNIQUE owner_id）');
    assert.equal(rows[0]!.base_url, 'https://new.example.com/v1');
    assert.equal(rows[0]!.model, 'new-model');
    assert.equal(rows[0]!.api_key, 'sk-old-key');
  } finally {
    restore();
  }
});

test('首次配置成功：upsert 出一行，视图回 configured=true', async () => {
  const fake = setup();
  const restore = mockFetchOnce(() => okAnthropic());
  try {
    const res = await llmConfigSave(fake.db, ownerViewer, {
      provider: 'anthropic', base_url: 'https://api.anthropic.com', model: 'claude-x', api_key: 'sk-ant-1',
    }, fake.BackendError);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.provider, 'anthropic');

    const loaded = await loadLlmConfig(fake.db, 'owner-llm-1', fake.BackendError);
    assert.ok(loaded, '保存后必须能读回');
    assert.equal(loaded!.provider, 'anthropic');
    assert.equal(loaded!.api_key, 'sk-ant-1');
    assert.ok(loaded!.validated_at);

    const view = await llmConfigView(fake.db, ownerViewer, fake.BackendError);
    const viewBody = await view.json();
    assert.equal(viewBody.configured, true);
    assert.equal(viewBody.provider, 'anthropic');
  } finally {
    restore();
  }
});

test('既没提交 Key 也没有存量配置 → ok:false 指路填写 Key', async () => {
  const fake = setup();
  const restore = mockFetchOnce(() => okOpenAi());
  try {
    const res = await llmConfigSave(fake.db, ownerViewer, {
      provider: 'openai', base_url: 'https://api.example.com/v1', model: 'm', api_key: '   ',
    }, fake.BackendError);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, 'invalid_input:llm-config.api_key');
    assert.equal(fake.rowsOf('cloud_llm_config').length, 0);
  } finally {
    restore();
  }
});
