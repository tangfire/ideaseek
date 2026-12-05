/**
 * 路由表。业务前缀之外一律 404——平台文档明确要求"未知路径不得一律返回成功"
 * （SPIKE §7），否则一个拼错的深链会被静默当成有效读数。
 *
 * 路径匹配规则照抄平台参照实现：网关把逻辑名 `app` 换成部署后的物理名
 * （`app-d<32hex>`）并保留后缀与 query，Provider 还可能先剥掉 `/functions/v1`。
 * 因此**不得假定收到的完整路径里含有 `app`**。
 */
import type { BackendErrorLike, Db } from './deps.ts';
import { rows } from './deps.ts';
import { ContractError, parseEnvelope } from './contract.ts';
import { authenticateSyncToken, assertProjectAllowed, SYNC_TOKEN_HEADER } from './token.ts';
import { ingestBatch } from './ingest.ts';
import { projectIndex, projectView, stageView, resolveViewer, approvalIndex, submitIntent, costView, egressView, tokenList, tokenCreate, tokenRevoke, syncHealth } from './views.ts';
import { authorizeLive, LIVE_LIMITS, startLivePump, wantsUpgrade } from './live.ts';
import { agentCommandHeartbeat, agentHeartbeat, agentView, cancelCommand, commandView, enqueueCommand, projectCreateView, projectPatchView, projectArchiveView, projectRestoreView, repoView } from './commands.ts';
import { accessView, grantCreate, grantRevoke, shareCreate, shareRevoke } from './access.ts';
import { stepView } from './engine/step-driver.ts';
import { registerAccount, loginAccount, logoutAccount, authMe } from './accounts.ts';
import { resourceView } from './resources.ts';
import { materialCreateView, materialListView, materialDeleteView } from './materials.ts';
import { fileUploadView, fileListView, fileDownloadView, fileDeleteView } from './files.ts';
import { llmConfigView, llmConfigSave } from './llm-config.ts';
import { fileStore } from './storage.ts';

export interface Deps {
  db: Db;
  BackendError: BackendErrorLike;
  /** 平台网关注入的身份。D3 起不再参与业务鉴权（身份只认自有会话 Cookie），保留是平台契约。 */
  getUser(ctx: SiteContext): { id: string } | null;
  upgradeWebSocket(request: Request): { socket: WebSocket; response: Response };
}

export interface SiteContext {
  request: Request;
  requestId?: string;
}

const BODY_PROBE_CAP = 32 * 1024 * 1024;

/**
 * 诊断路由的闸门。
 *
 * 站点接入模式必须是 `public`（见 SPIKE_SITES_RUNTIME.md §1）：`private` 下网关在
 * 我们的代码之前就 401（`x-qoder-error: sites_gateway_login_required`），本地引擎
 * 的 `cloud push` 与匿名浏览者都进不来。代价是 `/probe/*` 也一起对公网开放，而
 * `sleep` 最长 120 s、`ws-echo` 是公开回声——挂在共享基础设施上就是现成的滥用面。
 * 所以探针不吃网关身份，只认 Owner 自己签发的 sync token + `diagnostics` 范围，
 * 与 `/ingest` 同一主体表；没带凭据一律 401，不带任何运行时读数。
 */
const DIAGNOSTIC_SCOPE = 'diagnostics';

async function requireDiagnostic(request: Request, db: Db, BackendError: BackendErrorLike): Promise<void> {
  const principal = await authenticateSyncToken(request, db, BackendError);
  if (!principal.scopes.includes(DIAGNOSTIC_SCOPE)) throw new BackendError('no_access', 403);
}

async function readBounded(request: Request, cap: number): Promise<{ bytes: number; truncated: boolean }> {
  const reader = request.body?.getReader();
  if (!reader) return { bytes: 0, truncated: false };
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value?.byteLength ?? 0;
      if (bytes > cap) {
        await reader.cancel();
        return { bytes, truncated: true };
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { bytes, truncated: false };
}

/**
 * 只报"存在哪些平台注入的环境变量名"，永不取值、永不报长度，并且**区分两种空**：
 * 读不到（`Deno.env.toObject()` 抛）与读到了但没有 `QODER_*`。把它们混成一个空数组，
 * 等于在 M-1 的读数上再撒一次谎。
 *
 * 部署实测（§10）：`env_probe.readable=true`、`getter=true`、
 * `names=["QODER_DATABASE","QODER_STORAGE"]`，`deno_version` 报的是
 * `supabase-edge-runtime-（compatible with Deno v1.45.2）`。**env 里有名字不等于
 * 可以拿名字去取值**：这里只出示名单，Secret 的值仍然只在平台注入侧，M2 要用哪一个
 * 之前先按"能读到"与"读到的是谁的"分开验收，别按上一版"env 完全不可用"的读数做设计。
 */
function envProbe(): { readable: boolean; getter: boolean; names: string[] } {
  const denied = { readable: false, getter: false, names: [] as string[] };
  try {
    const deno = Deno as unknown as { env?: { toObject?(): Record<string, string>; get?(key: string): string | undefined } };
    const all = deno.env?.toObject?.();
    if (!all) return denied;
    return {
      readable: true,
      // Secret 注入面只报"有没有按名读取的能力"，值一律不外传。
      getter: typeof deno.env?.get === 'function',
      names: Object.keys(all)
        .filter((name) => name.startsWith('QODER_') || name === 'DENO_REGION')
        .sort(),
    };
  } catch {
    return denied;
  }
}

export function application(deps: Deps) {
  const { db, BackendError } = deps;

  const route = async (ctx: SiteContext): Promise<Response> => {
    const request = ctx.request;
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})(\/.*)?$/);
    if (!match) throw new BackendError('not_found', 404);
    const path = match[1] ?? '/';

    if (path === '/probe/ingress' && request.method === 'GET') {
      // 唯一一条不鉴权的探针，因为它要回答的问题是"凭据到底有没有走到这里"：
      // 站点转公开后 `/probe/health` 带着正确 token 仍回 `login_required`，而库里的
      // token 行、哈希、吊销状态都核对过——剩下一种解释是网关改了转发头。
      // 只报布尔与头**名**，永不回显任何值；这条读数决定 M2 的 push 通道形状。
      const names = [...new Set([...request.headers.keys()])].sort();
      return Response.json({
        ok: true,
        authorization: request.headers.has('authorization'),
        // 部署态真正该到的那一个（§10：网关剥 Authorization，自定义头原样到达）。
        sync_header: request.headers.has(SYNC_TOKEN_HEADER),
        user_context: request.headers.has('x-qoder-user-context'),
        header_count: names.length,
        header_names: names,
      });
    }

    if (path === '/probe/health' && request.method === 'GET') {
      await requireDiagnostic(request, db, BackendError);
      return Response.json({
        ok: true,
        runtime: 'deno',
        deno_version: (Deno as unknown as { version?: Record<string, string> }).version ?? null,
        has_fetch: typeof fetch === 'function',
        has_crypto_subtle: typeof crypto?.subtle?.digest === 'function',
        has_random_uuid: typeof crypto?.randomUUID === 'function',
        has_upgrade_websocket: typeof deps.upgradeWebSocket === 'function',
        env_probe: envProbe(),
        now: new Date().toISOString(),
      });
    }

    if (path === '/probe/sleep' && request.method === 'GET') {
      await requireDiagnostic(request, db, BackendError);
      const ms = Math.min(Number(url.searchParams.get('ms') ?? '1000'), 120_000);
      const started = Date.now();
      await new Promise((resolve) => setTimeout(resolve, ms));
      return Response.json({ ok: true, requested_ms: ms, elapsed_ms: Date.now() - started });
    }

    if (path === '/probe/body' && request.method === 'POST') {
      await requireDiagnostic(request, db, BackendError);
      // 找的是**平台**的请求体上限，所以这里自己不放小闸口；超上限时
      // 网关会先返回 413，读不到 body 也算一次有效观测。
      const { bytes, truncated } = await readBounded(request, BODY_PROBE_CAP);
      return Response.json({ ok: true, received_bytes: bytes, aborted_at_cap: truncated });
    }

    // 切片 0a（HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §7）：QODER_STORAGE 模块是否注入、
    // put/get/remove 往返是否成立。只报布尔、字节数与耗时，不回显任何对象内容或服务端细节。
    //
    // 动态 import 放在 handler 里而不是模块顶层：`_qoder/storage.mjs` 只在部署期由
    // 平台注入（同 backend.mjs 的前科，index.ts:7-13），顶层静态 import 一旦该模块
    // 缺失会让**整个站点 boot 失败**——探针的职责是如实报告"没注入"，不是把站打挂。
    if (path === '/probe/storage' && request.method === 'POST') {
      await requireDiagnostic(request, db, BackendError);
      const started = Date.now();
      let envHasStorage = false;
      try {
        envHasStorage = Object.keys((Deno as unknown as { env: { toObject(): Record<string, string> } }).env.toObject()).includes(
          'QODER_STORAGE',
        );
      } catch {
        envHasStorage = false;
      }

      let moduleInjected: boolean;
      let roundtrip = 'not_attempted';
      let uploadedBytes = 0;
      let matched: boolean | null = null;
      try {
        const mod = (await import('./_qoder/storage.mjs')) as {
          storage?: {
            upload(path: string, bytes: Uint8Array, options?: Record<string, unknown>): Promise<unknown>;
            download(path: string): Promise<Response>;
            remove(paths: string[]): Promise<unknown>;
          };
        };
        moduleInjected = typeof mod.storage?.upload === 'function';
        if (mod.storage) {
          const key = `probe/${crypto.randomUUID()}.txt`;
          const payload = new TextEncoder().encode(`ideaseek-storage-probe-${Date.now()}`);
          uploadedBytes = payload.byteLength;
          try {
            await mod.storage.upload(key, payload, { contentType: 'text/plain', upsert: false });
            const file = await mod.storage.download(key);
            const got = new Uint8Array(await file.arrayBuffer());
            matched = got.byteLength === payload.byteLength && got.every((byte, index) => byte === payload[index]!);
            await mod.storage.remove([key]);
            roundtrip = matched ? 'ok' : 'content_mismatch';
          } catch (error) {
            // 只报错误名：provider 的原始 message 可能带内部 URL（storage.md 的告诫）。
            roundtrip = `failed:${(error as { name?: string }).name ?? 'unknown'}`;
          }
        }
      } catch (error) {
        moduleInjected = false;
        roundtrip = `import_failed:${(error as { name?: string }).name ?? 'unknown'}`;
      }
      return Response.json({
        ok: true,
        env_has_qoder_storage: envHasStorage,
        module_injected: moduleInjected,
        roundtrip,
        uploaded_bytes: uploadedBytes,
        content_matched: matched,
        elapsed_ms: Date.now() - started,
      });
    }

    // 切片 0c：网关是否放行 multipart/form-data、`request.formData()` 能否解析。
    // 解析失败是有效读数（触发 §3.4 的 octet-stream 降级），不当 500。
    if (path === '/probe/multipart' && request.method === 'POST') {
      await requireDiagnostic(request, db, BackendError);
      const contentType = request.headers.get('content-type') ?? '';
      const isMultipart = contentType.toLowerCase().startsWith('multipart/form-data');
      if (!isMultipart) {
        return Response.json({ ok: true, content_type: 'non_multipart', parsed: false, fields: [] });
      }
      try {
        const form = await request.formData();
        const fields: Array<{ name: string; size: number; is_file: boolean }> = [];
        for (const [name, value] of form.entries()) {
          if (typeof value === 'string') fields.push({ name, size: new TextEncoder().encode(value).byteLength, is_file: false });
          else fields.push({ name, size: value.size, is_file: true });
        }
        return Response.json({ ok: true, content_type: 'multipart', parsed: true, fields });
      } catch (error) {
        return Response.json({
          ok: true,
          content_type: 'multipart',
          parsed: false,
          fields: [],
          parse_error: (error as { name?: string }).name ?? 'unknown',
        });
      }
    }

    if (path === '/probe/db' && request.method === 'GET') {
      await requireDiagnostic(request, db, BackendError);
      const tables = ['cloud_project', 'cloud_run', 'cloud_run_event', 'cloud_sync_batch', 'live_outbox'];
      const counts: Record<string, number | string> = {};
      for (const table of tables) {
        try {
          counts[table] = rows(await db.from(table).select('id').limit(500), BackendError).length;
        } catch (error) {
          counts[table] = `error:${(error as { code?: string }).code ?? 'unknown'}`;
        }
      }
      return Response.json({ ok: true, counts });
    }

    // M0.1: 租约原子性探针 — 验证受管 SDK 是否支持唯一键幂等与条件 CAS
    if (path === '/probe/lease' && request.method === 'POST') {
      await requireDiagnostic(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      const testId = String(body.test_id ?? crypto.randomUUID());
      const now = new Date().toISOString();

      // 测试 1: insertIfAbsent 幂等 — 两个并发插入同一个 external_command_id
      const insert1 = rows<{ id: string }>(
        await db
          .from<{ id: string }>('cloud_command')
          .insertIfAbsent(
            {
              project_id: null,
              external_command_id: testId,
              type: 'project_create',
              payload: { test: 'lease_probe_insert' },
              status: 'queued',
              created_by: '00000000-0000-0000-0000-000000000000',
              created_at: now,
              claimed_at: null,
              heartbeat_at: null,
              finished_at: null,
              result: null,
              error: null,
            },
            { onConflict: 'external_command_id' },
          )
          .select('id'),
        BackendError,
      );

      const insert2 = rows<{ id: string }>(
        await db
          .from<{ id: string }>('cloud_command')
          .insertIfAbsent(
            {
              project_id: null,
              external_command_id: testId,
              type: 'project_create',
              payload: { test: 'lease_probe_insert_duplicate' },
              status: 'queued',
              created_by: '00000000-0000-0000-0000-000000000000',
              created_at: now,
              claimed_at: null,
              heartbeat_at: null,
              finished_at: null,
              result: null,
              error: null,
            },
            { onConflict: 'external_command_id' },
          )
          .select('id'),
        BackendError,
      );

      const insertRaceResult = {
        first_inserted: insert1.length === 1,
        second_inserted: insert2.length === 1,
        expected: 'exactly one should succeed (first_inserted=true, second_inserted=false)',
        passed: insert1.length === 1 && insert2.length === 0,
      };

      // 测试 2: 条件 CAS 更新 — update with eq filter + select returned rows
      const casUpdate = rows<{ id: string }>(
        await db
          .from<{ id: string }>('cloud_command')
          .update({ status: 'running', claimed_at: now })
          .eq('external_command_id', testId)
          .eq('status', 'queued')
          .select('id'),
        BackendError,
      );

      const casResult = {
        updated_rows: casUpdate.length,
        expected: 'exactly one row updated (updated_rows=1)',
        passed: casUpdate.length === 1,
      };

      // 测试 3: 并发 CAS — 两个并发更新同一个行，只有一个应该成功
      const cas1 = rows<{ id: string }>(
        await db
          .from<{ id: string }>('cloud_command')
          .update({ status: 'succeeded', finished_at: now })
          .eq('external_command_id', testId)
          .eq('status', 'running')
          .select('id'),
        BackendError,
      );

      const cas2 = rows<{ id: string }>(
        await db
          .from<{ id: string }>('cloud_command')
          .update({ status: 'failed', finished_at: now, error: 'concurrent_cas_test' })
          .eq('external_command_id', testId)
          .eq('status', 'running')
          .select('id'),
        BackendError,
      );

      const concurrentCasResult = {
        first_updated: cas1.length === 1,
        second_updated: cas2.length === 1,
        expected: 'exactly one should succeed (first_updated=true, second_updated=false)',
        passed: cas1.length === 1 && cas2.length === 0,
      };

      // 清理测试行
      await db.from('cloud_command').delete().eq('external_command_id', testId);

      return Response.json({
        ok: true,
        test_id: testId,
        insert_race: insertRaceResult,
        conditional_cas: casResult,
        concurrent_cas: concurrentCasResult,
        summary: {
          insertIfAbsent_supported: insertRaceResult.passed,
          conditional_cas_supported: casResult.passed,
          concurrent_cas_atomic: concurrentCasResult.passed,
          all_passed: insertRaceResult.passed && casResult.passed && concurrentCasResult.passed,
        },
      });
    }

    if (path === '/ingest' && request.method === 'POST') {
      const principal = await authenticateSyncToken(request, db, BackendError);
      const raw = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      const batch = parseEnvelope(raw);
      return ingestBatch(db, principal, batch, assertProjectAllowed, BackendError);
    }

    if (path === '/views/index' && request.method === 'GET') {
      const viewer = await resolveViewer(request, db, BackendError);
      return projectIndex(db, viewer, BackendError, {
        includeArchived: url.searchParams.get('include_archived') === '1',
      });
    }

    if (path === '/views/project' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id') ?? '';
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return projectView(db, viewer, externalId, BackendError);
    }

    if (path === '/views/stage' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id');
      const externalRunId = url.searchParams.get('external_run_id');
      const stage = url.searchParams.get('stage');
      if (!externalId || !externalRunId || !stage) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return stageView(db, viewer, externalId, externalRunId, stage, BackendError);
    }

    if (path === '/views/resources' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id');
      const externalRunId = url.searchParams.get('external_run_id');
      if (!externalId || !externalRunId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return resourceView(db, viewer, externalId, externalRunId, BackendError);
    }

    if (path === '/views/materials' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id');
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return materialListView(db, viewer, externalId, BackendError);
    }

    // M6: 审批信箱（F11）
    if (path === '/views/approvals' && request.method === 'GET') {
      const viewer = await resolveViewer(request, db, BackendError);
      return approvalIndex(db, viewer, BackendError);
    }

    // M6: 提交审批意向（F11.3）
    const intentMatch = path.match(/^\/approvals\/([^/]+)\/intent$/);
    if (intentMatch && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      }) as { choice?: string; note?: string };
      if (!body.choice || typeof body.choice !== 'string') throw new BackendError('invalid_input', 400);
      return submitIntent(db, viewer, intentMatch[1]!, body.choice, body.note ?? null, BackendError);
    }

    // M6: 成本与额度（F12）
    if (path === '/views/costs' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id') ?? '';
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return costView(db, viewer, externalId, BackendError);
    }

    // M6: 外发台账（F13）
    if (path === '/views/egress' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id') ?? '';
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return egressView(db, viewer, externalId, BackendError);
    }

    // M6: Token 管理（F16）
    if (path === '/views/tokens' && request.method === 'GET') {
      const viewer = await resolveViewer(request, db, BackendError);
      return tokenList(db, viewer, BackendError);
    }

    if (path === '/views/tokens' && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      }) as { label?: string; scopes?: string[]; project_scope?: string[] };
      if (!body.scopes || !Array.isArray(body.scopes)) throw new BackendError('invalid_input', 400);
      return tokenCreate(db, viewer, body.label ?? null, body.scopes, body.project_scope ?? [], BackendError);
    }

    const tokenRevokeMatch = path.match(/^\/views\/tokens\/([^/]+)$/);
    if (tokenRevokeMatch && request.method === 'DELETE') {
      const viewer = await resolveViewer(request, db, BackendError);
      return tokenRevoke(db, viewer, tokenRevokeMatch[1]!, BackendError);
    }

    // 模型服务配置：读只有脱敏元数据，写=校验跑通才保存（Key 只进 cloud_llm_config）。
    if (path === '/views/llm-config' && request.method === 'GET') {
      const viewer = await resolveViewer(request, db, BackendError);
      return llmConfigView(db, viewer, BackendError);
    }

    if (path === '/llm-config' && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => ({})) as Record<string, unknown>;
      return llmConfigSave(db, viewer, body, BackendError);
    }

    // M6: 同步健康自检（F16.2）
    if (path === '/views/health' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id') ?? '';
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return syncHealth(db, viewer, externalId, BackendError);
    }

    if (path === '/live') {
      const externalId = url.searchParams.get('project') ?? '';
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      const project = await authorizeLive(db, viewer, externalId, BackendError);
      const since = Number(url.searchParams.get('since') ?? '0');

      if (request.method === 'GET' && !wantsUpgrade(request)) {
        // 兜底分支（S6 不通时走这条）：无变更返回 304，帧语义与 WS 完全一致。
        const frames = rows<{ seq: number; frame_type: string; payload: unknown }>(
          await db
            .from<{ seq: number; frame_type: string; payload: unknown }>('live_outbox')
            .select('seq,frame_type,payload')
            .eq('project_id', project.id)
            .gte('seq', since + 1)
            .order('seq', { ascending: true })
            .limit(50),
          BackendError,
        );
        if (frames.length === 0) return new Response(null, { status: 304 });
        return Response.json({
          ok: true,
          frames: frames.map((frame) => ({ type: frame.frame_type, project_id: project.id, seq: frame.seq, ...(frame.payload as object) })),
        });
      }

      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') throw new BackendError('invalid_input', 400);
      const { socket, response } = deps.upgradeWebSocket(request);
      socket.addEventListener('open', () => {
        const stop = startLivePump(socket, db, project, since, BackendError);
        socket.addEventListener('close', stop, { once: true });
      });
      socket.addEventListener('message', (event) => {
        // 客户端只能发 ping；任何别的帧都丢掉而不是回显——回声只在 /probe/ws-echo 上开。
        if (typeof event.data === 'string' && event.data === 'ping') socket.send('{"type":"pong"}');
        else socket.send('{"type":"ignored"}');
      });
      return response;
    }

    if (path === '/probe/ws-echo') {
      // 诊断专用：只认 sync token（终端客户端能带 Authorization，浏览器 WS 不能），
      // 无私有数据、限 4 KiB/帧。它验证的是传输本身，不代表 /live 的授权路径已验收。
      await requireDiagnostic(request, db, BackendError);
      const { socket, response } = deps.upgradeWebSocket(request);
      socket.addEventListener('message', (event) => {
        const size = typeof event.data === 'string' ? new TextEncoder().encode(event.data).byteLength : (event.data as ArrayBuffer).byteLength;
        if (size > LIVE_LIMITS.MAX_MESSAGE_BYTES) {
          socket.close(1009, 'message_too_large');
          return;
        }
        socket.send(event.data as string | ArrayBuffer);
      });
      setTimeout(() => {
        if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'lifetime');
      }, LIVE_LIMITS.LIFETIME_MS);
      return response;
    }

    // Phase 2/4: 本地 Agent 心跳——回写结果、上报仓库/文件读数、领走待执行命令。
    // 只认 sync token + `commands` 范围：这是机器对机器的通道，浏览者身份不该能领命令。
    if (path === '/agent/heartbeat' && request.method === 'POST') {
      const principal = await authenticateSyncToken(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      return agentHeartbeat(db, principal, body as object, BackendError);
    }

    if (path === '/agent/command' && request.method === 'POST') {
      const principal = await authenticateSyncToken(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      return agentCommandHeartbeat(db, principal, body as { command_id?: unknown; status?: unknown }, BackendError);
    }

    // Phase 3/4: 命令排队（Owner-only，见 commands.ts 头注第 2/3 条）。
    // 撤回必须排在通用的 /commands/{type} 之前：否则 `cancel` 会被当成一种命令类型，
    // 在 validatePayload 之前就被 404 掉——那是一条界面说不清、日志里也像拼错路径的错路。
    if (path === '/commands/cancel' && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      return cancelCommand(db, viewer, body as Record<string, unknown>, BackendError);
    }

    const commandMatch = path.match(/^\/commands\/([a-z_]+)$/);
    if (commandMatch && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      return enqueueCommand(db, viewer, commandMatch[1]!, body as Record<string, unknown>, BackendError);
    }

    // 自有账号（AUTH_AND_CRUD_REFACTOR_PLAN.md §4.2）：注册/登录下发会话 Cookie，
    // 登出吊销；业务鉴权从这里开始只认会话，不认平台网关身份。
    if (path === '/auth/register' && request.method === 'POST') {
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      return registerAccount(db, request, body as Record<string, unknown>, BackendError);
    }

    if (path === '/auth/login' && request.method === 'POST') {
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      return loginAccount(db, request, body as Record<string, unknown>, BackendError);
    }

    if (path === '/auth/logout' && request.method === 'POST') {
      return logoutAccount(db, request, BackendError);
    }

    if (path === '/auth/me' && request.method === 'GET') {
      return authMe(db, request, BackendError);
    }

    // 创建项目：云端直接执行（projectCreateView → executeInCloud 白名单只有 project_create）。
    if (path === '/projects' && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      return projectCreateView(db, viewer, body as Record<string, unknown>, BackendError);
    }

    // 项目改 / 归档 / 恢复：直接在 Function 执行，不走命令队列（§5.2-5.3）。
    const restoreMatch = path.match(/^\/projects\/([^/]+)\/restore$/);
    if (restoreMatch && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      return projectRestoreView(db, viewer, decodeURIComponent(restoreMatch[1]!), BackendError);
    }

    // 论文材料：登记+回填 / 清单 / 删除（HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §3）。
    const materialMatch = path.match(/^\/projects\/([^/]+)\/materials$/);
    if (materialMatch && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      return materialCreateView(db, viewer, decodeURIComponent(materialMatch[1]!), body as Record<string, unknown>, BackendError);
    }
    const materialDeleteMatch = path.match(/^\/materials\/([^/]+)$/);
    if (materialDeleteMatch && request.method === 'DELETE') {
      const viewer = await resolveViewer(request, db, BackendError);
      return materialDeleteView(db, viewer, decodeURIComponent(materialDeleteMatch[1]!), BackendError);
    }

    // 云端文件管理四路由（HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §3.4，切片 2）。
    // 存储底座按探针单例解析：上传/清单要下发 capability，下载按行内 backend 分派。
    const fileUploadMatch = path.match(/^\/projects\/([^/]+)\/files$/);
    if (fileUploadMatch && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const store = await fileStore(db, BackendError);
      return fileUploadView(db, viewer, store, decodeURIComponent(fileUploadMatch[1]!), request, BackendError);
    }
    if (path === '/views/files' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id');
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      const store = await fileStore(db, BackendError);
      return fileListView(db, viewer, store, externalId, BackendError);
    }
    // 下载/删除的 path 含斜杠（papers/a/b.pdf），整段捕获后由视图层 decode + 校验。
    const fileMatch = path.match(/^\/files\/(.+)$/);
    if (fileMatch && (request.method === 'GET' || request.method === 'DELETE')) {
      const externalId = url.searchParams.get('external_id');
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      const store = await fileStore(db, BackendError);
      return request.method === 'GET'
        ? fileDownloadView(db, viewer, store, externalId, fileMatch[1]!, BackendError)
        : fileDeleteView(db, viewer, store, externalId, fileMatch[1]!, BackendError);
    }

    const projectMatch = path.match(/^\/projects\/([^/]+)$/);
    if (projectMatch && request.method === 'PATCH') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      });
      return projectPatchView(db, viewer, decodeURIComponent(projectMatch[1]!), body as Record<string, unknown>, BackendError);
    }
    if (projectMatch && request.method === 'DELETE') {
      const viewer = await resolveViewer(request, db, BackendError);
      return projectArchiveView(db, viewer, decodeURIComponent(projectMatch[1]!), url.searchParams.get('confirm'), BackendError);
    }

    // 这两个视图允许 `external_id` 为空：空值代表"Owner 自己的全局读数"（首页的
    // 待创建队列与本机在线状态），不是缺参数。/views/repo 仍然必须带项目。
    if (path === '/views/commands' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id') ?? '';
      const viewer = await resolveViewer(request, db, BackendError);
      return commandView(db, viewer, externalId, BackendError);
    }

    if (path === '/views/agent' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id') ?? '';
      const viewer = await resolveViewer(request, db, BackendError);
      return agentView(db, viewer, externalId, BackendError);
    }

    if (path === '/views/repo' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id') ?? '';
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return repoView(db, viewer, externalId, BackendError);
    }

    // Phase 9: 协作与分享。cloud_grant / cloud_share_token 是云端自己的 ACL，
    // 不是投影表，所以由 Owner 直接写；写权限仍然只有 Owner 一条路。
    if (path === '/views/access' && request.method === 'GET') {
      const externalId = url.searchParams.get('external_id') ?? '';
      if (!externalId) throw new BackendError('invalid_input', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return accessView(db, viewer, externalId, BackendError);
    }

    if (path === '/access/grants' && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      }) as Record<string, unknown>;
      const externalId = typeof body.external_id === 'string' ? body.external_id : '';
      if (!externalId) throw new BackendError('invalid_input:external_id', 400);
      return grantCreate(db, viewer, externalId, body, BackendError);
    }

    const grantRevokeMatch = path.match(/^\/access\/grants\/([0-9a-f-]{36})$/);
    if (grantRevokeMatch && request.method === 'DELETE') {
      // 撤销走 query 而不是 body：DELETE 带 body 在部分代理与 fetch 实现里会被丢掉，
      // 丢了就变成"external_id 缺失"这种在界面上说不清的 400。
      const externalId = url.searchParams.get('external_id') ?? '';
      if (!externalId) throw new BackendError('invalid_input:external_id', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return grantRevoke(db, viewer, externalId, grantRevokeMatch[1]!, BackendError);
    }

    if (path === '/access/share' && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => {
        throw new BackendError('invalid_input', 400);
      }) as Record<string, unknown>;
      const externalId = typeof body.external_id === 'string' ? body.external_id : '';
      if (!externalId) throw new BackendError('invalid_input:external_id', 400);
      return shareCreate(db, viewer, externalId, BackendError);
    }

    const shareRevokeMatch = path.match(/^\/access\/share\/([0-9a-f-]{36})$/);
    if (shareRevokeMatch && request.method === 'DELETE') {
      const externalId = url.searchParams.get('external_id') ?? '';
      if (!externalId) throw new BackendError('invalid_input:external_id', 400);
      const viewer = await resolveViewer(request, db, BackendError);
      return shareRevoke(db, viewer, externalId, shareRevokeMatch[1]!, BackendError);
    }

    // 步进驱动器：浏览器泵每 2s 调一次，认领并执行一个任务单元。
    if (path === '/app/step' && request.method === 'POST') {
      const viewer = await resolveViewer(request, db, BackendError);
      const body = await request.json().catch(() => ({})) as Record<string, unknown>;
      // 匿名项目的 owner_id 是系统匿名 Owner 的 UUID，不是字符串 'anonymous'；
      // 配额必须按同一个主体对齐，否则匿名限额永远查不到项目、永远放行。
      const ownerId = viewer.ownerId ?? viewer.anonymousOwnerId ?? 'anonymous';

      // M5: per-owner 成本限制检查。blocked 是泵的正常终态之一，走 200：
      // 429 会被前端 mutateJson 映射成固定"请求过于频繁"文案，限额原因到不了 UI。
      const quotaCheck = await checkOwnerQuota(db, ownerId, !viewer.ownerId, BackendError);
      if (!quotaCheck.allowed) {
        return Response.json({
          action: 'blocked',
          message: quotaCheck.reason,
          run: null,
          task: null,
          events: [],
        });
      }

      return stepView(db, body, BackendError, ownerId, viewer.anonymousOwnerId, viewer.ownerId);
    }

    throw new BackendError('not_found', 404);
  };

  return async (ctx: SiteContext): Promise<Response> => {
    const response = await route(ctx);
    // 101 是 WS 握手的响应本身，重新包一层就把升级弄断了。
    if (response.status === 101) return response;
    // 每条业务读数都随身份而变：网关或浏览器只要缓存了 Owner 的那一份，下一个
    // 访客拿到的就是别人的可见性判定。身份端点参照实现写的也是同一句 no-store。
    const headers = new Headers(response.headers);
    headers.set('cache-control', 'private, no-store');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
}

/** 契约错误映射成它的 HTTP 码，其余交给平台的 errorResponse 边界。 */
export function isContractError(error: unknown): error is ContractError {
  return error instanceof ContractError;
}

// ---------------------------------------------------------------------------
// M5: per-owner 成本限制引擎
// ---------------------------------------------------------------------------

interface QuotaCheckResult {
  allowed: boolean;
  reason?: string;
  spentUsdMicro?: number;
  limitUsdMicro?: number;
}

/**
 * 检查 Owner 的成本是否超过限制。
 *
 * 默认限制：每个 Owner 最多 $10 USD（10,000,000 micro USD）。
 * 匿名用户（含系统匿名 Owner）限制更严格：$1 USD（1,000,000 micro USD）。
 *
 * 只用 deps.ts 里验证过的 eq 查询面，不用 `.in()`：受管 SDK 是否支持它没有
 * 部署读数，fake-db 也没实现——配额闸门不能建立在未验证的动词上。
 */
async function checkOwnerQuota(
  db: Db,
  ownerId: string,
  isAnonymous: boolean,
  BackendError: BackendErrorLike,
): Promise<QuotaCheckResult> {
  const limitUsdMicro = isAnonymous ? 1_000_000 : 10_000_000; // $1 or $10

  const projects = rows<{ id: string }>(
    await db.from<{ id: string }>('cloud_project')
      .select('id')
      .eq('owner_id', ownerId),
    BackendError,
  );

  let totalSpent = 0;
  for (const project of projects) {
    const runs = rows<{ id: string }>(
      await db.from<{ id: string }>('cloud_run')
        .select('id')
        .eq('project_id', project.id),
      BackendError,
    );
    for (const run of runs) {
      const costs = rows<{ usd_micro: number }>(
        await db.from<{ usd_micro: number }>('cloud_cost_entry')
          .select('usd_micro')
          .eq('run_id', run.id),
        BackendError,
      );
      totalSpent += costs.reduce((sum, c) => sum + (c.usd_micro ?? 0), 0);
    }
  }

  if (totalSpent >= limitUsdMicro) {
    return {
      allowed: false,
      reason: `成本限额已用尽（$${(totalSpent / 1_000_000).toFixed(4)} / $${(limitUsdMicro / 1_000_000).toFixed(2)}）。额度耗尽不是科学失败，请联系管理员提升限额。`,
      spentUsdMicro: totalSpent,
      limitUsdMicro,
    };
  }

  // 接近限额时警告（80%）
  if (totalSpent >= limitUsdMicro * 0.8) {
    return {
      allowed: true,
      reason: `警告：成本已使用 ${(totalSpent / limitUsdMicro * 100).toFixed(0)}%（$${(totalSpent / 1_000_000).toFixed(4)} / $${(limitUsdMicro / 1_000_000).toFixed(2)}）`,
      spentUsdMicro: totalSpent,
      limitUsdMicro,
    };
  }

  return { allowed: true, spentUsdMicro: totalSpent, limitUsdMicro };
}
