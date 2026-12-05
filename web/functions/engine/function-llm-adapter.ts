/**
 * Function 侧 LLM 适配器：HTTP 直调，支持 OpenAI 兼容与 Anthropic 两种协议。
 *
 * 与 DshAdapter 的区别：不起子进程，不依赖 node_modules，单次 fetch ≤45s。
 * 凭据优先级：显式注入（测试/校验） > Owner 控制台配置（cloud_llm_config）
 * > DEEPSEEK_API_KEY 环境变量；三者皆无则抛 LlmAuthError——**仓库里不再保存
 * 任何写死的 Key**（泄露风险，配置入口在控制台"模型服务"）。
 *
 * 提示词组装沿用 dsh-adapter.ts 的 composeInput 契约：
 *   instruction + ## Inputs + ## Output contract → 要求纯 JSON 返回
 */

export type LlmProviderKind = 'openai' | 'anthropic';

export interface LlmProviderConfig {
  kind: LlmProviderKind;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface LlmCallInput {
  instruction: string;
  inputs: Array<{ name: string; content: string }>;
  outputSchema: string;
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;
  apiKey?: string;
  /** Owner 的控制台配置（step-driver 读 cloud_llm_config 后注入）。 */
  provider?: LlmProviderConfig;
}

export interface LlmCallResult {
  output: string;
  parsed: Record<string, unknown> | null;
  usage: { inputTokens: number; outputTokens: number };
  model: string;
  finishReason: string | null;
}

// OpenAI 兼容协议的默认渠道（DeepSeek 官方 /v1 与 OpenAI 同形），模型名即渠道列出的 id。
const DEFAULT_OPENAI_BASE = 'https://api.deepseek.com/v1';
const DEFAULT_MODEL = 'deepseek-flash';
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_TIMEOUT_MS = 45_000;
const ANTHROPIC_VERSION = '2023-06-01';

function composePrompt(input: LlmCallInput): string {
  const parts: string[] = [input.instruction];

  if (input.inputs.length > 0) {
    parts.push('\n## Inputs');
    for (const fragment of input.inputs) {
      parts.push(`\n### ${fragment.name}\n${fragment.content}`);
    }
  }

  parts.push(`\n## Output contract`);
  parts.push(`Schema: ${input.outputSchema}`);
  parts.push('Return ONLY a valid JSON object matching this schema. No markdown fences, no commentary.');

  return parts.join('\n');
}

function extractJson(text: string): Record<string, unknown> | null {
  const fenceMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : text.trim();

  const braceStart = candidate.indexOf('{');
  const braceEnd = candidate.lastIndexOf('}');
  if (braceStart < 0 || braceEnd <= braceStart) return null;

  try {
    return JSON.parse(candidate.slice(braceStart, braceEnd + 1));
  } catch {
    return null;
  }
}

/** 凭据优先级的唯一实现：per-call 配置 > 显式注入 > 环境变量；全空返回 null。 */
function resolveProvider(input: LlmCallInput): LlmProviderConfig | null {
  if (input.provider && input.provider.apiKey.length > 0) {
    return { ...input.provider, model: input.model ?? input.provider.model };
  }

  const injected = (globalThis as Record<string, unknown>).__DEEPSEEK_API_KEY;
  if (typeof injected === 'string') {
    // setApiKey('') 表示"明确没有 Key"，必须抛错而不是落回环境或写死值。
    if (injected.length === 0) return null;
    return { kind: 'openai', baseUrl: DEFAULT_OPENAI_BASE, model: input.model ?? DEFAULT_MODEL, apiKey: injected };
  }

  try {
    const env = (globalThis as Record<string, unknown>).Deno as { env?: { get(k: string): string | undefined } } | undefined;
    const key = env?.env?.get('DEEPSEEK_API_KEY');
    if (key && key.length > 0) {
      return { kind: 'openai', baseUrl: DEFAULT_OPENAI_BASE, model: input.model ?? DEFAULT_MODEL, apiKey: key };
    }
  } catch { /* ignore */ }

  return null;
}

/** step-driver 阻断恢复用：与 resolveProvider 同一优先级，任一来源可用即视为可执行。 */
export function hasLlmCredentials(provider?: LlmProviderConfig | null): boolean {
  if (provider && provider.apiKey.length > 0) return true;
  const injected = (globalThis as Record<string, unknown>).__DEEPSEEK_API_KEY;
  if (typeof injected === 'string') return injected.length > 0;
  try {
    const env = (globalThis as Record<string, unknown>).Deno as { env?: { get(k: string): string | undefined } } | undefined;
    const key = env?.env?.get('DEEPSEEK_API_KEY');
    if (key && key.length > 0) return true;
  } catch { /* ignore */ }
  return false;
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** baseUrl 允许贴到 /chat/completions 为止的任意深度，缺后缀才补。 */
export function openaiChatUrl(baseUrl: string): string {
  const base = trimBase(baseUrl);
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

export function anthropicMessagesUrl(baseUrl: string): string {
  const base = trimBase(baseUrl);
  return base.endsWith('/v1/messages') ? base : `${base}/v1/messages`;
}

/** 错误正文可能回显请求内容，绝不把 Key 原样带回 UI/事件/日志。 */
function redact(text: string, apiKey: string): string {
  if (apiKey.length < 4) return text;
  return text.split(apiKey).join('***');
}

interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function buildRequest(provider: LlmProviderConfig, systemPrompt: string, userPrompt: string, maxTokens: number): ProviderRequest {
  if (provider.kind === 'anthropic') {
    return {
      url: anthropicMessagesUrl(provider.baseUrl),
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': provider.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: {
        model: provider.model,
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      },
    };
  }
  return {
    url: openaiChatUrl(provider.baseUrl),
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${provider.apiKey}`,
    },
    body: {
      model: provider.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      max_tokens: maxTokens,
      temperature: 0.3,
    },
  };
}

interface ParsedResponse {
  content: string;
  inputTokens: number;
  outputTokens: number;
  model: string;
  finishReason: string | null;
}

function parseResponse(provider: LlmProviderConfig, data: Record<string, unknown>): ParsedResponse {
  if (provider.kind === 'anthropic') {
    const content = Array.isArray(data.content)
      ? (data.content as Array<{ type?: string; text?: string }>)
          .filter((block) => block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('')
      : '';
    const usage = (data.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
    return {
      content,
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      model: typeof data.model === 'string' ? data.model : provider.model,
      finishReason: typeof data.stop_reason === 'string' ? data.stop_reason : null,
    };
  }
  const choices = Array.isArray(data.choices)
    ? (data.choices as Array<{ message?: { content?: string }; finish_reason?: string }>)
    : [];
  const usage = (data.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
  return {
    content: choices[0]?.message?.content ?? '',
    inputTokens: usage.prompt_tokens ?? 0,
    outputTokens: usage.completion_tokens ?? 0,
    model: typeof data.model === 'string' ? data.model : provider.model,
    finishReason: choices[0]?.finish_reason ?? null,
  };
}

async function requestOnce(
  provider: LlmProviderConfig,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number,
  timeoutMs: number,
): Promise<ParsedResponse> {
  const request = buildRequest(provider, systemPrompt, userPrompt, maxTokens);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const status = response.status;
      if (status === 401 || status === 403) {
        throw new LlmAuthError(`API auth failed: ${status}`);
      }
      if (status === 429) {
        throw new LlmQuotaError('Rate limit exceeded');
      }
      const body = await response.text().catch(() => '');
      throw new Error(redact(`LLM API error ${status}: ${body.slice(0, 200)}`, provider.apiKey));
    }

    const data = await response.json() as Record<string, unknown>;
    return parseResponse(provider, data);
  } finally {
    clearTimeout(timer);
  }
}

export async function callLlm(input: LlmCallInput): Promise<LlmCallResult> {
  const provider = resolveProvider(input);
  if (!provider) throw new LlmAuthError('模型服务凭据未配置');

  const maxTokens = input.maxTokens ?? DEFAULT_MAX_TOKENS;
  const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 55_000);
  const prompt = composePrompt(input);
  const systemPrompt = 'You are a research workflow assistant. Always respond with valid JSON only.';

  const parsed = await requestOnce(provider, systemPrompt, prompt, maxTokens, timeoutMs);
  return {
    output: parsed.content,
    parsed: extractJson(parsed.content),
    usage: { inputTokens: parsed.inputTokens, outputTokens: parsed.outputTokens },
    model: parsed.model,
    finishReason: parsed.finishReason,
  };
}

/**
 * 控制台"验证并保存"用的一次性最小请求：跑通即认为凭据可用。
 * 失败抛 LlmAuthError/LlmQuotaError/Error（正文已脱敏），由路由转成 UI 文案。
 */
export async function pingLlm(provider: LlmProviderConfig, timeoutMs = 20_000): Promise<{ model: string; elapsedMs: number }> {
  const started = Date.now();
  const parsed = await requestOnce(
    provider,
    'You are a connectivity probe. Reply with the single word ok.',
    'Reply with the single word ok.',
    16,
    Math.min(timeoutMs, 30_000),
  );
  if (!parsed.content.trim()) throw new Error('模型返回了空响应');
  return { model: parsed.model, elapsedMs: Date.now() - started };
}

export function setApiKey(key: string): void {
  (globalThis as Record<string, unknown>).__DEEPSEEK_API_KEY = key;
}

export class LlmAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmAuthError';
  }
}

export class LlmQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmQuotaError';
  }
}

export { extractJson, composePrompt };
