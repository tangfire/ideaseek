#!/usr/bin/env node
/**
 * LiteLLM 本机网关冒烟：健康 → 模型列表 → 一次真实补全。
 *
 * 用法（先起 proxy，见 .local/litellm/config.yaml 头部说明）：
 *   node scripts/litellm-smoke.mjs [model]
 * 默认 model=deepseek-chat；退出码 0=通路可用。
 * master key 从 .local/litellm/master.key 读，绝不打印。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.LITELLM_BASE_URL ?? 'http://127.0.0.1:4000';
const MODEL = process.argv[2] ?? 'deepseek-chat';

function masterKey() {
  try {
    return readFileSync(join(process.cwd(), '.local', 'litellm', 'master.key'), 'utf8').trim();
  } catch {
    return process.env.LITELLM_MASTER_KEY ?? '';
  }
}

const key = masterKey();
if (!key) {
  console.error(
    'liteLLM smoke: missing master key (.local/litellm/master.key or LITELLM_MASTER_KEY)',
  );
  process.exit(1);
}

async function get(path) {
  const res = await fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${key}` } });
  return { status: res.status, body: await res.text() };
}

// 1. 健康
const health = await fetch(`${BASE}/health/liveliness`)
  .then((r) => r.status)
  .catch(() => 0);
if (health !== 200) {
  console.error(`liteLLM smoke: proxy not healthy (HTTP ${health || 'unreachable'}) at ${BASE}`);
  process.exit(1);
}
console.log(`ok: health (${BASE})`);

// 2. 模型列表
const models = await get('/v1/models');
if (models.status !== 200) {
  console.error(`liteLLM smoke: /v1/models -> ${models.status} ${models.body.slice(0, 200)}`);
  process.exit(1);
}
let ids = [];
try {
  ids = JSON.parse(models.body).data.map((m) => m.id);
} catch {
  console.error(`liteLLM smoke: /v1/models unparseable: ${models.body.slice(0, 200)}`);
  process.exit(1);
}
if (!ids.includes(MODEL)) {
  console.error(`liteLLM smoke: model "${MODEL}" not served (have: ${ids.join(', ')})`);
  process.exit(1);
}
console.log(`ok: models (${ids.join(', ')})`);

// 3. 真实补全——只认上游真的回了内容，网关自嗨不算通
const res = await fetch(`${BASE}/v1/chat/completions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    model: MODEL,
    messages: [{ role: 'user', content: 'Reply with exactly: LITELLM-OK' }],
    max_tokens: 16,
    temperature: 0,
  }),
});
const text = await res.text();
if (res.status !== 200) {
  console.error(`liteLLM smoke: completion -> ${res.status} ${text.slice(0, 300)}`);
  process.exit(1);
}
let reply = '';
try {
  reply = JSON.parse(text).choices?.[0]?.message?.content ?? '';
} catch {
  /* fallthrough */
}
if (!reply.trim()) {
  console.error(`liteLLM smoke: empty reply: ${text.slice(0, 300)}`);
  process.exit(1);
}
console.log(`ok: completion via ${MODEL} -> ${reply.trim().slice(0, 60)}`);
console.log('liteLLM smoke: PASS');
