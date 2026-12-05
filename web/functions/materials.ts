/**
 * 论文材料的云端登记（F1/F3/F4/F5）：在哪提供、提供了什么、怎么管理。
 * 设计：docs/web-console/HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §3。
 *
 * 平台无事务（CLOUD_NATIVE_REFACTOR_PLAN.md:113）：登记与回填是两个幂等步骤——
 * 材料行靠 (project_id, content_hash) 唯一键防重，回填靠对 queued 任务的条件更新
 * （带返回行核对，硬规则 2）防并发覆盖；任一步失败，重新 POST 同一材料即重放续上。
 *
 * content 是用户论文语料：只进 cloud_material 与任务 payload，不进事件 summary、
 * 不进审计 payload、只读视图不返回（数据分级红线）。
 */
import type { BackendErrorLike, Db } from './deps.ts';
import { rows } from './deps.ts';
import { byExternalId, canRead, deniesAsAbsent, readLevel, type ProjectRow, type Viewer } from './views.ts';
import { CloudEngine } from './engine/cloud-engine.ts';
import { auditWrite } from './commands.ts';

const KINDS = new Set(['paper_text', 'paper_abstract']);
const MAX_CONTENT_BYTES = 200 * 1024;
const MAX_TITLE_CHARS = 200;
const MAX_MATERIALS_PER_PROJECT = 50;
const PREVIEW_CHARS = 200;

interface MaterialRow {
  id: string;
  project_id: string;
  external_material_id: string;
  kind: string;
  title: string | null;
  content: string;
  content_bytes: number;
  content_hash: string;
  status: string;
  consumed_task_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

function materialCard(row: MaterialRow, includeContent: boolean): Record<string, unknown> {
  return {
    external_material_id: row.external_material_id,
    kind: row.kind,
    title: row.title,
    content_bytes: row.content_bytes,
    status: row.status,
    consumed_task_id: row.consumed_task_id,
    created_at: row.created_at,
    ...(includeContent ? { content_preview: row.content.slice(0, PREVIEW_CHARS) } : {}),
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function readByHash(
  db: Db,
  projectId: string,
  contentHash: string,
  BackendError: BackendErrorLike,
): Promise<MaterialRow | undefined> {
  return rows<MaterialRow>(
    await db
      .from<MaterialRow>('cloud_material')
      .select('*')
      .eq('project_id', projectId)
      .eq('content_hash', contentHash)
      .limit(1),
    BackendError,
  )[0];
}

/**
 * 登记材料并回填。两种触发：
 * - {kind, content}：新登记（同内容幂等复用，删后重贴同内容则复活旧行）；
 * - 重复提交同一内容：回填天然幂等——任务 payload 已是同一份内容就跳过，
 *   所以 S2（先登记、run 后来阻断）里再按一次"提供"即可补上当时还不存在的任务。
 */
export async function materialCreateView(
  db: Db,
  viewer: Viewer,
  externalId: string,
  body: Record<string, unknown>,
  BackendError: BackendErrorLike,
): Promise<Response> {
  if (!viewer.ownerId) throw new BackendError('login_required', 401);
  const project = await byExternalId(db, externalId, BackendError);
  if (!project) throw new BackendError('not_found', 404);
  if (project.owner_id !== viewer.ownerId) {
    throw new BackendError(deniesAsAbsent(viewer) ? 'not_found' : 'no_access', deniesAsAbsent(viewer) ? 404 : 403);
  }

  const kind = typeof body.kind === 'string' && KINDS.has(body.kind) ? body.kind : null;
  if (!kind) throw new BackendError('invalid_input:material.kind', 400);
  const content = typeof body.content === 'string' ? body.content.trim() : '';
  if (!content) throw new BackendError('invalid_input:material.content', 400);
  const contentBytes = new TextEncoder().encode(content).length;
  if (contentBytes > MAX_CONTENT_BYTES) throw new BackendError('invalid_input:material.content_too_large', 400);
  let title: string | null = null;
  if (body.title !== undefined && body.title !== null && body.title !== '') {
    if (typeof body.title !== 'string' || body.title.trim().length > MAX_TITLE_CHARS) {
      throw new BackendError('invalid_input:material.title', 400);
    }
    title = body.title.trim();
  }
  let runExternal: string | null = null;
  if (body.run !== undefined && body.run !== null && body.run !== '') {
    if (typeof body.run !== 'string' || body.run.trim().length > 64) {
      throw new BackendError('invalid_input:material.run', 400);
    }
    runExternal = body.run.trim();
  }

  // 可选的原文件回链（上传文件提取文本的场景）：值可以是 external_file_id
  // （API 各处的公开标识，前端上传响应里只有它）或内部 uuid 主键——uuid 形状
  // 才能安全查 uuid 列，否则 PG 会因类型转换抛 database_request_failed 而不是
  // 干净的 400（部署态实测教训）。只认本项目、状态 ready 的文件；引用后
  // files 删除走 referenced 409 保护（files.ts 删前重查本列）。
  let sourceFileId: string | null = null;
  if (body.source_file_id !== undefined && body.source_file_id !== null && body.source_file_id !== '') {
    if (typeof body.source_file_id !== 'string' || body.source_file_id.length > 64) {
      throw new BackendError('invalid_input:material.source_file_id', 400);
    }
    const value = body.source_file_id.trim();
    const byUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    const file = rows<{ id: string; status: string }>(
      await db.from<{ id: string; status: string }>('cloud_file')
        .select('id,status')
        .eq(byUuid ? 'id' : 'external_file_id', value)
        .eq('project_id', project.id)
        .limit(1),
      BackendError,
    )[0];
    if (!file || file.status !== 'ready') throw new BackendError('invalid_input:material.source_file_id', 400);
    sourceFileId = file.id;
  }

  const contentHash = await sha256Hex(`${kind}\n${content}`);
  const now = new Date().toISOString();

  // 幂等第一步：同内容已登记过 → 复用（删后再贴同内容 → 复活旧行，唯一键挡重复）。
  let material = await readByHash(db, project.id, contentHash, BackendError);
  let replayed = material !== undefined;
  if (!material) {
    // 限额只挡"新增"，不挡重放；先查后插——平台无事务，这道闸是礼貌性的，
    // 真正的防重是 (project_id, content_hash) 唯一键。
    const active = rows<{ status: string }>(
      await db.from<{ status: string }>('cloud_material').select('status').eq('project_id', project.id).limit(200),
      BackendError,
    );
    if (active.filter((row) => row.status !== 'superseded').length >= MAX_MATERIALS_PER_PROJECT) {
      throw new BackendError('invalid_input:material_limit', 400);
    }
    const inserted = rows<MaterialRow>(
      await db
        .from<MaterialRow>('cloud_material')
        .insertIfAbsent(
          {
            project_id: project.id,
            external_material_id: `mat-${crypto.randomUUID().slice(0, 8)}`,
            kind,
            title,
            content,
            content_bytes: contentBytes,
            content_hash: contentHash,
            status: 'pending',
            consumed_task_id: null,
            source_file_id: sourceFileId,
            created_by: viewer.ownerId,
            created_at: now,
            updated_at: now,
          },
          { onConflict: 'project_id,content_hash' },
        )
        .select('*'),
      BackendError,
    );
    // 并发同内容：唯一键让后来者落空，读回先到的那行当重放。
    material = inserted[0] ?? (await readByHash(db, project.id, contentHash, BackendError));
    if (!material) throw new BackendError('write_failed', 500);
    replayed = inserted[0] === undefined;
  }
  if (material.status === 'superseded') {
    const revived = rows<MaterialRow>(
      await db
        .from<MaterialRow>('cloud_material')
        .update({ status: 'pending', title: title ?? material.title, updated_at: now })
        .eq('id', material.id)
        .select('*'),
      BackendError,
    )[0];
    if (revived) material = revived;
  }

  // 幂等第二步：回填 queued 的 analyze_paper 任务。目标 = 指定 run，或全部处于
  // paper_input_required 阻断的 run。payload 已是同一份内容的任务跳过（重放不重复计数）。
  const payloadKey = kind === 'paper_text' ? 'paper_text' : 'abstract';
  let runIds: string[];
  if (runExternal) {
    const run = rows<{ id: string }>(
      await db
        .from<{ id: string }>('cloud_run')
        .select('id')
        .eq('project_id', project.id)
        .eq('external_run_id', runExternal)
        .limit(1),
      BackendError,
    )[0];
    if (!run) throw new BackendError('not_found', 404);
    runIds = [run.id];
  } else {
    runIds = rows<{ id: string }>(
      await db
        .from<{ id: string }>('cloud_run')
        .select('id')
        .eq('project_id', project.id)
        .eq('block_reason', 'paper_input_required')
        .limit(50),
      BackendError,
    ).map((run) => run.id);
  }

  let backfilled = 0;
  let firstTaskId: string | null = null;
  const perRun = new Map<string, number>();
  for (const runId of runIds) {
    const tasks = rows<{ id: string; payload: Record<string, unknown> | null }>(
      await db
        .from<{ id: string; payload: Record<string, unknown> | null }>('cloud_task')
        .select('id,payload')
        .eq('run_id', runId)
        .eq('kind', 'analyze_paper')
        .eq('status', 'queued')
        .limit(50),
      BackendError,
    );
    for (const task of tasks) {
      const payload = task.payload ?? {};
      if (payload[payloadKey] === content) continue;
      const merged = { ...payload, [payloadKey]: content };
      // 条件更新 + 返回行核对（硬规则 2）：任务此刻已被认领/执行就放弃这次回填，
      // 不碰非 queued 的行；返回空 = 没抢到，计数不加。
      const updated = rows<{ id: string }>(
        await db
          .from<{ id: string }>('cloud_task')
          .update({ payload: merged })
          .eq('id', task.id)
          .eq('status', 'queued')
          .select('id'),
        BackendError,
      );
      if (updated.length > 0) {
        backfilled += 1;
        firstTaskId ??= task.id;
        perRun.set(runId, (perRun.get(runId) ?? 0) + 1);
      }
    }
  }

  if (backfilled > 0) {
    const consumed = rows<MaterialRow>(
      await db
        .from<MaterialRow>('cloud_material')
        .update({ status: 'consumed', consumed_task_id: firstTaskId, updated_at: new Date().toISOString() })
        .eq('id', material.id)
        .select('*'),
      BackendError,
    )[0];
    if (consumed) material = consumed;
    // 消费事件进运行面（NFR 审计）：只记数量，不带 content。
    const engine = new CloudEngine(db, BackendError);
    for (const [runId, count] of perRun) {
      await engine.appendEvent({
        runId,
        type: 'material_supplied',
        summary: `材料已补充，已回填 ${count} 个分析任务`,
        phaseTag: 'PAPER_ANALYSIS',
      });
    }
  }

  // 项目级审计走 cloud_command 台账（同 project_settings 模式）；payload 不含 content。
  await auditWrite(
    db,
    viewer.ownerId,
    project.id,
    'material_create',
    { external_material_id: material.external_material_id, kind, content_bytes: contentBytes, backfilled },
    BackendError,
  );

  return Response.json({
    ok: true,
    material: materialCard(material, true),
    backfilled_tasks: backfilled,
    replayed,
  });
}

/**
 * 材料清单（F3）。要求 full 读级（与材料与成果视图同门槛）：材料标题可含敏感论文名，
 * 不进 L2 allowlist；Owner 额外拿 content_preview（前 200 字），只读角色只拿元数据。
 * superseded 行保留在清单里（F3 状态含"已失效"）。
 */
export async function materialListView(
  db: Db,
  viewer: Viewer,
  externalId: string,
  BackendError: BackendErrorLike,
): Promise<Response> {
  const project = await byExternalId(db, externalId, BackendError);
  if (!project) throw new BackendError('not_found', 404);
  if (!canRead(viewer, project)) {
    throw new BackendError(deniesAsAbsent(viewer) ? 'not_found' : 'no_access', deniesAsAbsent(viewer) ? 404 : 403);
  }
  if (readLevel(viewer, project) !== 'full') throw new BackendError('no_access', 403);
  const materials = rows<MaterialRow>(
    await db
      .from<MaterialRow>('cloud_material')
      .select('*')
      .eq('project_id', project.id)
      .order('created_at', { ascending: false })
      .limit(101),
    BackendError,
  );
  const isOwner = viewer.ownerId !== null && viewer.ownerId === project.owner_id;
  return Response.json({
    ok: true,
    materials: materials.slice(0, 100).map((row) => materialCard(row, isOwner)),
    truncated: materials.length > 100,
  });
}

/**
 * 删除（F4）：pending → superseded 软删；consumed → 409（已回填进任务，材料不再是
 * 可撤回的东西）。external_material_id 是 per-project 唯一，路由不带项目上下文，
 * 所以按 id 捞候选再认领"自己项目的那条"；认不出一律 404——材料 id 不该向
 * 非 Owner 确认存在性（deniesAsAbsent 同一条理由）。重复删除幂等返回 already。
 */
export async function materialDeleteView(
  db: Db,
  viewer: Viewer,
  externalMaterialId: string,
  BackendError: BackendErrorLike,
): Promise<Response> {
  if (!viewer.ownerId) throw new BackendError('login_required', 401);
  const candidates = rows<MaterialRow>(
    await db.from<MaterialRow>('cloud_material').select('*').eq('external_material_id', externalMaterialId).limit(10),
    BackendError,
  );
  let target: MaterialRow | undefined;
  for (const candidate of candidates) {
    const project = rows<ProjectRow>(
      await db.from<ProjectRow>('cloud_project').select('*').eq('id', candidate.project_id).limit(1),
      BackendError,
    )[0];
    if (project && project.owner_id === viewer.ownerId) {
      target = candidate;
      break;
    }
  }
  if (!target) throw new BackendError('not_found', 404);
  if (target.status === 'consumed') throw new BackendError('invalid_input:already_consumed', 409);
  if (target.status === 'superseded') {
    return Response.json({ ok: true, material: materialCard(target, true), already: true });
  }

  const now = new Date().toISOString();
  const updated = rows<MaterialRow>(
    await db
      .from<MaterialRow>('cloud_material')
      .update({ status: 'superseded', updated_at: now })
      .eq('id', target.id)
      .eq('status', 'pending')
      .select('*'),
    BackendError,
  )[0];
  if (!updated) {
    // 并发下被同时消费/删除：重读按现状回答，不把竞态报成失败。
    const fresh = rows<MaterialRow>(
      await db.from<MaterialRow>('cloud_material').select('*').eq('id', target.id).limit(1),
      BackendError,
    )[0];
    if (fresh?.status === 'consumed') throw new BackendError('invalid_input:already_consumed', 409);
    return Response.json({ ok: true, material: materialCard(fresh ?? target, true), already: true });
  }
  await auditWrite(
    db,
    viewer.ownerId,
    target.project_id,
    'material_delete',
    { external_material_id: target.external_material_id, kind: target.kind },
    BackendError,
  );
  return Response.json({ ok: true, material: materialCard(updated, true) });
}
