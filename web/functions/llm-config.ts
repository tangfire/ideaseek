/**
 * 控制台"模型服务"配置（cloud_llm_config，迁移 0010）。
 *
 * 安全边界：
 * - api_key 只写这一张表：读路径（llmConfigView）永不返回它，错误正文经
 *   adapter 的 redact 脱敏，事件/日志/审计不落 Key（本模块不写 audit——
 *   audit 行按项目归属，账号级配置没有 project_id）。
 * - baseUrl 过 https + 公网主机名守卫（IP 字面量/localhost/内网后缀拒绝），
 *   尽力把"配置接口"挡在 SSRF 之外；校验请求只发一次最小 ping。
 * - 校验失败**不落库**：已有配置保持原样，用户回到表单继续编辑。
 * - 失败与成功都回 200 + ok 字段：HTTP 400 会被前端映射成固定文案，
 *   真实原因到不了 UI（与 /app/step blocked 回 200 同一教训）。
 */
import type { BackendErrorLike, Db } from './deps.ts';
import { rows } from './deps.ts';
import type { Viewer } from './views.ts';
import { pingLlm, LlmAuthError, LlmQuotaError, type LlmProviderConfig, type LlmProviderKind } from './engine/function-llm-adapter.ts';

export interface LlmConfigRow {
  id: string;
  owner_id: string;
  provider: string;
  base_url: string;
  model: string;
  api_key: string;
  validated_at: string;
  updated_at: string;
}

export interface LlmConfigView {
  ok: true;
  configured: boolean;
  provider: string | null;
  base_url: string | null;
  model: string | null;
  validated_at: string | null;
}

const PROVIDERS: readonly LlmProviderKind[] = ['openai', 'anthropic'];

function fail(BackendError: BackendErrorLike, code: string): never {
  throw new BackendError(code, 400);
}

/** https + 公网主机名守卫：拒绝 scheme 降级、IP 字面量与内网名（SSRF 尽力防线）。 */
function normalizeBaseUrl(raw: unknown, BackendError: BackendErrorLike): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 300) {
    fail(BackendError, 'invalid_input:llm-config.base_url');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    fail(BackendError, 'invalid_input:llm-config.base_url');
  }
  if (url.protocol !== 'https:') fail(BackendError, 'invalid_input:llm-config.base_url');
  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    host.endsWith('.internal') || host.endsWith('.corp') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')
  ) {
    fail(BackendError, 'invalid_input:llm-config.base_url');
  }
  return url.toString().replace(/\/+$/, '');
}

function normalizeModel(raw: unknown, BackendError: BackendErrorLike): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 120) {
    fail(BackendError, 'invalid_input:llm-config.model');
  }
  return raw.trim();
}

function normalizeProvider(raw: unknown, BackendError: BackendErrorLike): LlmProviderKind {
  if (typeof raw !== 'string' || !PROVIDERS.includes(raw as LlmProviderKind)) {
    fail(BackendError, 'invalid_input:llm-config.provider');
  }
  return raw as LlmProviderKind;
}

export async function loadLlmConfig(db: Db, ownerId: string, BackendError: BackendErrorLike): Promise<LlmConfigRow | null> {
  const found = rows<LlmConfigRow>(
    await db.from<LlmConfigRow>('cloud_llm_config').select('*').eq('owner_id', ownerId).limit(1),
    BackendError,
  );
  return found[0] ?? null;
}

function present(row: LlmConfigRow | null): LlmConfigView {
  return {
    ok: true,
    configured: row !== null,
    provider: row?.provider ?? null,
    base_url: row?.base_url ?? null,
    model: row?.model ?? null,
    validated_at: row?.validated_at ?? null,
  };
}

/** 读路径：只有脱敏元数据，api_key 永不出这里。 */
export async function llmConfigView(db: Db, viewer: Viewer, BackendError: BackendErrorLike): Promise<Response> {
  if (!viewer.ownerId) throw new BackendError('no_access', 403);
  return Response.json(present(await loadLlmConfig(db, viewer.ownerId, BackendError)));
}

interface SaveOutcome {
  ok: boolean;
  error?: string;
  message?: string;
  validated?: boolean;
  provider?: string;
  base_url?: string;
  model?: string;
  validated_at?: string;
}

function failure(error: string, message: string): Response {
  // 200 + ok:false：固定文案的 400 映射会把真实原因挡在 UI 之外。
  return Response.json({ ok: false, error, message } satisfies SaveOutcome);
}

/**
 * 校验并保存：ping 跑通才落库；Key留空表示沿用已保存的（换地址/模型时不必重贴）。
 */
export async function llmConfigSave(
  db: Db,
  viewer: Viewer,
  body: Record<string, unknown>,
  BackendError: BackendErrorLike,
): Promise<Response> {
  if (!viewer.ownerId) throw new BackendError('no_access', 403);
  const ownerId = viewer.ownerId;
  const existing = await loadLlmConfig(db, ownerId, BackendError);

  let kind: LlmProviderKind;
  let baseUrl: string;
  let model: string;
  try {
    kind = normalizeProvider(body.provider, BackendError);
    baseUrl = normalizeBaseUrl(body.base_url, BackendError);
    model = normalizeModel(body.model, BackendError);
  } catch (err) {
    // 守卫错误用 200 + message 回到表单（同 failure 的理由）；BackendError 语义保留 code。
    const code = typeof (err as { code?: unknown }).code === 'string' ? String((err as { code?: string }).code) : 'invalid_input';
    const field = code.includes('llm-config.') ? code.split('llm-config.')[1] : 'input';
    const text = field === 'base_url'
      ? '接口地址必须是 https 的公网域名（不支持 localhost、内网地址或 IP 直连）。'
      : field === 'model'
        ? '请填写模型名称。'
        : '请在 OpenAI 兼容与 Anthropic 之间选择一种服务商。';
    return failure(code, text);
  }

  const submittedKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
  const apiKey = submittedKey || existing?.api_key || '';
  if (!apiKey) return failure('invalid_input:llm-config.api_key', '请填写 API Key。');

  const config: LlmProviderConfig = { kind, baseUrl, model, apiKey };
  try {
    await pingLlm(config);
  } catch (err) {
    if (err instanceof LlmAuthError) {
      return failure('llm_config_auth', '凭据被接口拒绝（401/403）：请检查 API Key 是否正确、是否有该模型的权限。');
    }
    if (err instanceof LlmQuotaError) {
      return failure('llm_config_rate_limited', '接口返回限流（429）：Key 可用但额度受限，请稍后再试。');
    }
    const raw = err instanceof Error ? err.message : String(err);
    const message = raw.includes('空响应')
      ? '接口连通但返回了空响应，请检查模型名称。'
      : `无法连通接口：${raw.slice(0, 160)}`;
    return failure('llm_config_unreachable', message);
  }

  const now = new Date().toISOString();
  if (existing) {
    await db.from('cloud_llm_config').update({
      provider: kind, base_url: baseUrl, model, api_key: apiKey, validated_at: now, updated_at: now,
    }).eq('id', existing.id);
  } else {
    await db.from('cloud_llm_config').insert({
      owner_id: ownerId, provider: kind, base_url: baseUrl, model, api_key: apiKey,
      validated_at: now, updated_at: now,
    });
  }

  return Response.json({
    ok: true, validated: true, provider: kind, base_url: baseUrl, model, validated_at: now,
    message: '验证成功，配置已保存。',
  } satisfies SaveOutcome);
}
