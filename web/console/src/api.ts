/**
 * 同域业务请求。三处约定不能省：
 *
 * 1. `credentials: 'same-origin'`：浏览者身份来自网关注入的 user context，
 *    浏览器侧永远不带 token/PAT（`web/functions/index.ts` 也不接受自带身份头）。
 * 2. SPA 兜底会让**缺失的脚本路径返回 HTML 200**（SPIKE §3），所以先看
 *    content-type 再看状态码，否则登录页 HTML 会被当成一次成功响应。
 * 3. 服务端错误只映射成固定 code，绝不把原始 body 渲染出去——投影里已脱敏，
 *    错误串却可能带 SQL 片段或列名。
 */
export type ApiCode =
  | 'login_required'
  | 'no_access'
  | 'not_found'
  | 'invalid_input'
  | 'conflict'
  | 'rate_limited'
  | 'service_unavailable'
  | 'invalid_response'
  | 'network';

export class ApiError extends Error {
  readonly code: ApiCode;
  readonly status: number;

  constructor(code: ApiCode, message: string, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

const MESSAGES: Record<ApiCode, string> = {
  login_required: '请先登录后再访问。',
  no_access: '当前账号没有这个项目的读取权限。',
  not_found: '未找到这条记录，可能尚未同步、已归档或已删除。',
  invalid_input: '填写的内容不符合要求，请检查后重试。',
  conflict: '该操作与当前状态冲突，请刷新后重试。',
  rate_limited: '请求过于频繁，请稍后重试。',
  service_unavailable: '云端服务暂时不可用，请稍后重试。',
  invalid_response: '云端返回了无法解析的响应。',
  network: '无法连接云端，请检查网络后重试。',
};

function codeFor(status: number, body?: string): ApiCode {
  if (status === 401) return 'login_required';
  if (status === 403) return 'no_access';
  if (status === 404) return 'not_found';
  // 400 是输入问题，不是网络问题：映射成 network 会把"没填对"说成"连不上云端"。
  if (status === 400) return 'invalid_input';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'service_unavailable';
  return body === 'invalid_json' ? 'invalid_response' : 'network';
}

/**
 * 未记名分享链接（Phase 9.5）。明文 token 只存在于访客手里的那条 URL 里，云端只留哈希，
 * 所以链接要真能读，SPA 必须把它附到**读**请求上——控制台是哈希路由，视图路径是前端
 * 自己拼的，网关不会替我们带。
 *
 * 只加在 `requestJson`（读）上，`mutateJson` 一律不带：share token 的授权上限就是 L2
 * 读，写面认它等于把"链接能打开"说成"链接能改"。
 */
let shareToken: string | null = readShareFromLocation();

function readShareFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash ?? '';
  const fromHash = hash.includes('?')
    ? new URLSearchParams(hash.slice(hash.indexOf('?') + 1)).get('share')
    : null;
  return fromHash ?? new URLSearchParams(window.location.search ?? '').get('share');
}

export function currentShareToken(): string | null {
  return shareToken;
}

function withShare(path: string): string {
  if (!shareToken || path.includes('share=')) return path;
  return `${path}${path.includes('?') ? '&' : '?'}share=${encodeURIComponent(shareToken)}`;
}

/**
 * 会话 token 的前端存放。
 *
 * 网关剥 `cookie` 头（线上 `/probe/ingress` 实测），所以会话只能走自定义头
 * `x-ideaseek-session`；token 由 /auth/login|register 的 JSON 返回，存在
 * localStorage 里跨刷新存活。Cookie 照发，某天网关不剥了就自动多一条通路。
 */
const SESSION_KEY = 'ideaseek_session';

export function setSessionToken(token: string | null): void {
  try {
    if (token) window.localStorage.setItem(SESSION_KEY, token);
    else window.localStorage.removeItem(SESSION_KEY);
  } catch {
    /* 隐私模式下 localStorage 不可用：退化成内存态，刷新后需重新登录 */
  }
}

export function getSessionToken(): string | null {
  try {
    return window.localStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

function sessionHeaders(): Record<string, string> {
  const token = getSessionToken();
  return token ? { 'x-ideaseek-session': token } : {};
}

export async function requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(withShare(path), {
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...sessionHeaders() },
      signal,
    });
  } catch {
    if (signal?.aborted) throw new ApiError('network', '请求已取消。');
    throw new ApiError('network', MESSAGES.network);
  }

  const type = response.headers.get('content-type') ?? '';
  if (!response.ok || !type.includes('application/json')) {
    // 不读 body：错误正文可能回显查询参数或内部标识，而我们只展示固定文案。
    const code = codeFor(response.status);
    throw new ApiError(code, MESSAGES[code], response.status);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError('invalid_response', MESSAGES.invalid_response, response.status);
  }
  if (!payload || typeof payload !== 'object' || (payload as { ok?: unknown }).ok !== true) {
    throw new ApiError('invalid_response', MESSAGES.invalid_response, response.status);
  }
  return payload as T;
}

/**
 * M6: 写操作（POST/DELETE/PATCH）。与 requestJson 同一套错误映射，
 * 但接受自定义 method 和 body。
 */
export async function mutateJson<T>(
  path: string,
  init: { method: string; body?: string; headers?: Record<string, string> },
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: init.method,
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...sessionHeaders(),
        ...init.headers,
      },
      body: init.body,
    });
  } catch {
    throw new ApiError('network', MESSAGES.network);
  }

  const type = response.headers.get('content-type') ?? '';
  if (!response.ok || !type.includes('application/json')) {
    const code = codeFor(response.status);
    throw new ApiError(code, MESSAGES[code], response.status);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError('invalid_response', MESSAGES.invalid_response, response.status);
  }
  return payload as T;
}

/**
 * 文件下载（HIGH_LEVEL_DESIGN §4.2）：会话在 `x-ideaseek-session` 请求头里，
 * 网关又剥 cookie，原生 `<a href>`/`window.open` 带不了这个头——只能 fetch→blob。
 * 文件 ≤ 7 MiB，内存中转可接受；成功方返回字节与文件名，失败沿用固定文案。
 */
export async function fetchBinary(path: string): Promise<{ bytes: Blob; filename: string }> {
  let response: Response;
  try {
    response = await fetch(withShare(path), {
      credentials: 'same-origin',
      headers: { ...sessionHeaders() },
    });
  } catch {
    throw new ApiError('network', MESSAGES.network);
  }
  if (!response.ok) {
    const code = codeFor(response.status);
    throw new ApiError(code, MESSAGES[code], response.status);
  }
  const disposition = response.headers.get('content-disposition') ?? '';
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const plain = /filename="([^"]+)"/i.exec(disposition)?.[1];
  let filename = 'download';
  if (utf8) {
    try {
      filename = decodeURIComponent(utf8);
    } catch {
      filename = plain ?? 'download';
    }
  } else if (plain) {
    filename = plain;
  }
  return { bytes: await response.blob(), filename };
}

/**
 * 文件上传：FormData 路。**不能**复用 mutateJson——它按 JSON 设置
 * content-type，会抹掉浏览器自动生成的 multipart boundary。
 */
export async function uploadFile<T>(path: string, form: FormData): Promise<T> {
  let response: Response;
  try {
    // content-type 故意不设：让浏览器带 boundary。
    response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...sessionHeaders() },
      body: form,
    });
  } catch {
    throw new ApiError('network', MESSAGES.network);
  }
  const type = response.headers.get('content-type') ?? '';
  if (!response.ok || !type.includes('application/json')) {
    const code = codeFor(response.status);
    throw new ApiError(code, MESSAGES[code], response.status);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError('invalid_response', MESSAGES.invalid_response, response.status);
  }
  if (!payload || typeof payload !== 'object' || (payload as { ok?: unknown }).ok !== true) {
    throw new ApiError('invalid_response', MESSAGES.invalid_response, response.status);
  }
  return payload as T;
}
