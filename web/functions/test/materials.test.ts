/**
 * 论文材料三路由（HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §3，测试计划 §6 的 1–5、7）。
 *
 * 钉住的契约：
 * - 登记与回填是**两个幂等步骤**（平台无事务，§9.1 硬伤 1）——同内容重放不重复计数；
 * - 回填走"条件更新 + 返回行核对"（硬规则 2），不碰已认领/执行的任务；
 * - content 是用户论文语料：只进 cloud_material 与任务 payload，不进事件 summary 与审计 payload；
 * - 删除是软删（pending → superseded）；consumed 拒绝删除（材料已进任务，不可撤回）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { application } from '../routes.ts';
import type { SiteContext } from '../routes.ts';
import { createFakeDb } from '../dev/fake-db.ts';
import { ensureSession, withSession } from '../dev/test-session.ts';
import { setApiKey } from '../engine/function-llm-adapter.ts';

const MIGRATION = new URL('../../migrations/0008_cloud_material.sql', import.meta.url);

async function build() {
  const fake = createFakeDb();
  const owner = fake.seed('cloud_owner', { email: 'owner-materials', display_name: null });
  const stranger = fake.seed('cloud_owner', { email: 'stranger-materials', display_name: null });
  const project = fake.seed('cloud_project', {
    owner_id: owner.id,
    external_id: 'prj-materials',
    title: '材料项目',
    question: '原来的问题',
    strategy: 'standard',
    autonomy: 'guided',
    visibility: 'private',
    archived_at: null,
    last_sync_at: null,
  });
  const listed = fake.seed('cloud_project', {
    owner_id: stranger.id,
    external_id: 'prj-listed-materials',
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
    const json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    return { status: response.status, raw, json, code: String(json.code ?? '') };
  } catch (error) {
    const thrown = error as { code?: string; status?: number };
    const code = thrown.code ?? 'internal';
    return { status: thrown.status ?? 500, raw: '', json: { code }, code };
  }
}

const web = (json: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(json),
});
const del = (): RequestInit => ({ method: 'DELETE' });

const materialOf = (res: CallResult) => res.json.material as Record<string, unknown>;

function seedBlockedRun(fake: ReturnType<typeof createFakeDb>, projectId: string) {
  const run = fake.seed('cloud_run', {
    project_id: projectId,
    external_run_id: `run-${crypto.randomUUID().slice(0, 8)}`,
    phase_tag: 'PAPER_ANALYSIS',
    status: 'blocked',
    block_reason: 'paper_input_required',
    summary: null,
  });
  const task = fake.seed('cloud_task', {
    run_id: run.id,
    kind: 'analyze_paper',
    phase_tag: 'PAPER_ANALYSIS',
    status: 'queued',
    payload: {},
  });
  return { run, task };
}

// --------------------------------------------------------------------------- 1

test('Owner 登记材料：落行、回填 queued 任务并标 consumed', async () => {
  const { fake, as, project } = await build();
  const { task } = seedBlockedRun(fake, project.id as string);

  const res = await call(as('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: '这是一篇论文的正文。' }));
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.json.backfilled_tasks, 1);

  const material = materialOf(res);
  assert.equal(material.kind, 'paper_text');
  assert.equal(material.status, 'consumed', '回填成功即消费');
  assert.match(String(material.external_material_id), /^mat-[0-9a-f]{8}$/);

  const stored = fake.rowsOf('cloud_task').find((row) => row.id === task.id)!;
  assert.equal((stored.payload as Record<string, unknown>).paper_text, '这是一篇论文的正文。', 'payload 是消费副本');

  const row = fake.rowsOf('cloud_material')[0]!;
  assert.equal(row.content, '这是一篇论文的正文。', '材料表是登记副本');
  assert.equal(row.content_bytes, new TextEncoder().encode('这是一篇论文的正文。').length);
  assert.equal(row.consumed_task_id, task.id);

  const event = fake.rowsOf('cloud_run_event').find((row) => row.type === 'material_supplied');
  assert.ok(event, '消费事件要进运行面');
  assert.equal(String(event.summary).includes('这是一篇论文的正文'), false, '事件 summary 不得带正文');

  const audit = fake.rowsOf('cloud_command').find((row) => row.type === 'material_create');
  assert.ok(audit, '审计台账要看得见这次登记');
  assert.equal(audit.status, 'succeeded');
  assert.equal(JSON.stringify(audit.payload).includes('这是一篇论文的正文'), false, '审计 payload 不得带正文');
});

// --------------------------------------------------------------------------- 2

test('幂等重放：同内容二次提交复用同一材料，不重复回填', async () => {
  const { fake, as, project } = await build();
  seedBlockedRun(fake, project.id as string);

  const first = await call(as('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: '同一份稿子' }));
  const second = await call(as('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: '同一份稿子' }));

  assert.equal(first.status, 200, first.raw);
  assert.equal(second.status, 200, second.raw);
  assert.equal(second.json.replayed, true);
  assert.equal(second.json.backfilled_tasks, 0, '任务 payload 已是同一内容，重放不再计数');
  assert.equal(materialOf(second).external_material_id, materialOf(first).external_material_id);
  assert.equal(fake.rowsOf('cloud_material').length, 1, '唯一键挡重复行');
});

// --------------------------------------------------------------------------- 3

test('限额：正文 >200KB 拒绝；第 51 条新增拒绝', async () => {
  const { fake, as, project } = await build();

  const huge = await call(as('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: 'a'.repeat(200 * 1024 + 1) }));
  assert.equal(huge.status, 400);
  assert.equal(huge.code, 'invalid_input:material.content_too_large');

  for (let index = 0; index < 50; index += 1) {
    fake.seed('cloud_material', {
      project_id: project.id,
      external_material_id: `mat-seed${String(index).padStart(4, '0')}`,
      kind: 'paper_text',
      title: null,
      content: `seed-${index}`,
      content_bytes: 1,
      content_hash: `hash-${index}`,
      status: 'pending',
      consumed_task_id: null,
      source_file_id: null,
      created_by: project.owner_id,
      created_at: '2026-11-29T00:00:00.000Z',
      updated_at: '2026-11-29T00:00:00.000Z',
    });
  }

  const over = await call(as('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: '第 51 条' }));
  assert.equal(over.status, 400);
  assert.equal(over.code, 'invalid_input:material_limit');
  assert.equal(fake.rowsOf('cloud_material').length, 50, '被限额挡住的新增不该落行');
});

// --------------------------------------------------------------------------- 4

test('权限与脱敏：非 Owner 写 403、匿名 401、L2 读 403、清单不返回正文', async () => {
  const { fake, as, project, stranger } = await build();

  const strangerWrite = await call(as('stranger-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: '越权' }));
  assert.equal(strangerWrite.status, 403);
  assert.equal(strangerWrite.code, 'no_access');

  const anonymous = await call(as(null), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: '无会话' }));
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.code, 'login_required');

  const anonymousList = await call(as(null), '/views/materials?external_id=prj-listed-materials');
  assert.equal(anonymousList.status, 403, 'listed 只给 L2，材料清单要求 full');
  assert.equal(anonymousList.code, 'no_access');

  const created = await call(as('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: '正文'.repeat(150), title: '我的稿子' }));
  assert.equal(created.status, 200, created.raw);

  const ownerList = await call(as('owner-materials'), '/views/materials?external_id=prj-materials');
  assert.equal(ownerList.status, 200, ownerList.raw);
  const ownerView = (ownerList.json.materials as Array<Record<string, unknown>>)[0]!;
  assert.equal(ownerView.title, '我的稿子');
  assert.equal(typeof ownerView.content_preview, 'string');
  assert.equal(String(ownerView.content_preview).length, 200, 'Owner 只拿前 200 字预览');
  assert.equal('content' in ownerView, false, '正文永不进只读视图');

  fake.seed('cloud_grant', { owner_id: stranger.id, project_id: project.id, role: 'reviewer', revoked_at: null });
  const grantedList = await call(as('stranger-materials'), '/views/materials?external_id=prj-materials');
  assert.equal(grantedList.status, 200, '被邀读者可读到 full 清单');
  const grantedView = (grantedList.json.materials as Array<Record<string, unknown>>)[0]!;
  assert.equal(grantedView.title, '我的稿子');
  assert.equal('content_preview' in grantedView, false, '非 Owner 不拿预览');
});

test('视图接线：block_detail.can_supply 只给 Owner；stage 任务带缺口清单', async () => {
  const { fake, as, project, stranger } = await build();
  const run = fake.seed('cloud_run', {
    project_id: project.id,
    external_run_id: 'run-checklist',
    phase_tag: 'PAPER_ANALYSIS',
    status: 'blocked',
    block_reason: 'paper_input_required',
  });
  fake.seed('cloud_task', {
    run_id: run.id,
    external_task_id: 'task-checklist',
    kind: 'analyze_paper',
    phase_tag: 'PAPER_ANALYSIS',
    status: 'queued',
    payload: {},
  });

  const ownerView = await call(as('owner-materials'), '/views/project?external_id=prj-materials');
  assert.equal(ownerView.status, 200, ownerView.raw);
  const ownerBlock = (ownerView.json.runs as Array<Record<string, unknown>>)[0]!.block_detail as Record<string, unknown>;
  assert.equal(ownerBlock.can_supply, true, 'Owner 拿得到"去补充"动作');
  assert.deepEqual(ownerBlock.material_kinds, ['paper_text', 'paper_abstract']);

  fake.seed('cloud_grant', { owner_id: stranger.id, project_id: project.id, role: 'reviewer', revoked_at: null });
  const reviewerView = await call(as('stranger-materials'), '/views/project?external_id=prj-materials');
  const reviewerBlock = (reviewerView.json.runs as Array<Record<string, unknown>>)[0]!.block_detail as Record<string, unknown>;
  assert.equal(reviewerBlock.can_supply, false, '只读读者的阻断卡不挂动作');

  const stagePath = '/views/stage?external_id=prj-materials&external_run_id=run-checklist&stage=PAPER_ANALYSIS';
  const before = await call(as('owner-materials'), stagePath);
  assert.equal(before.status, 200, before.raw);
  const missing = (before.json.tasks as Array<Record<string, unknown>>)[0]!.input_checklist as Array<Record<string, unknown>>;
  assert.deepEqual(missing.map((item) => [item.need, item.have, item.action]), [
    ['paper_text', false, 'provide'],
    ['paper_abstract', false, 'provide'],
  ]);

  await call(as('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: 'view text' }));
  const after = await call(as('owner-materials'), stagePath);
  const satisfied = (after.json.tasks as Array<Record<string, unknown>>)[0]!.input_checklist as Array<Record<string, unknown>>;
  assert.deepEqual(satisfied.map((item) => [item.need, item.have, item.action]), [
    ['paper_text', true, null],
    ['paper_abstract', false, null],
  ], '正文已满足，不再催摘要');
});

// --------------------------------------------------------------------------- 5

test('删除：pending 软删且幂等；consumed 409；未知名 404', async () => {
  const { fake, as } = await build();

  const created = await call(as('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_abstract', content: '摘要' }));
  assert.equal(created.status, 200, created.raw);
  const id = String(materialOf(created).external_material_id);

  const deleted = await call(as('owner-materials'), `/materials/${id}`, del());
  assert.equal(deleted.status, 200, deleted.raw);
  assert.equal(materialOf(deleted).status, 'superseded', '软删保留行');
  assert.equal(fake.rowsOf('cloud_material')[0]!.status, 'superseded');

  const again = await call(as('owner-materials'), `/materials/${id}`, del());
  assert.equal(again.status, 200);
  assert.equal(again.json.already, true, '重复删除幂等');

  const unknown = await call(as('owner-materials'), '/materials/mat-00000000', del());
  assert.equal(unknown.status, 404);

  const { fake: consumedFake, as: consumedAs, project } = await build();
  seedBlockedRun(consumedFake, project.id as string);
  const consumed = await call(consumedAs('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: '已进任务的正文' }));
  assert.equal(materialOf(consumed).status, 'consumed');
  const refused = await call(consumedAs('owner-materials'), `/materials/${String(materialOf(consumed).external_material_id)}`, del());
  assert.equal(refused.status, 409);
  assert.equal(refused.code, 'invalid_input:already_consumed');
});

// --------------------------------------------------------------------------- 6

test('恢复闭环：登记材料后 step 解除阻断并执行任务（钉住 step-driver 解阻契约）', async () => {
  const { fake, as, project } = await build();
  const run = fake.seed('cloud_run', {
    project_id: project.id,
    external_run_id: 'run-restore',
    phase_tag: 'PAPER_ANALYSIS',
    status: 'blocked',
    block_reason: 'paper_input_required',
    started_at: '2026-11-29T00:00:00.000Z',
  });
  fake.seed('cloud_task', {
    run_id: run.id,
    kind: 'analyze_paper',
    phase_tag: 'PAPER_ANALYSIS',
    status: 'queued',
    payload: { abstract: '  ' },
  });

  const supplied = await call(as('owner-materials'), '/projects/prj-materials/materials', web({ kind: 'paper_text', content: 'A supplied paper.' }));
  assert.equal(supplied.status, 200, supplied.raw);
  assert.equal(supplied.json.backfilled_tasks, 1);
  assert.equal((fake.rowsOf('cloud_task')[0]!.payload as Record<string, unknown>).paper_text, 'A supplied paper.');

  const originalFetch = globalThis.fetch;
  let calls = 0;
  setApiKey('materials-test');
  globalThis.fetch = async (_url, init) => {
    calls += 1;
    assert.ok(String(init?.body).includes('A supplied paper.'), '模型看得到回填的正文');
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({ title: 'Supplied paper', problem: 'Question', method_summary: 'Method', claims: [], unknowns: [], keywords: [] }),
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
      model: 'test-model',
    });
  };
  try {
    const stepped = await call(as('owner-materials'), '/app/step', web({ run_id: run.id }));
    assert.equal(stepped.status, 200, stepped.raw);
    assert.equal(stepped.json.action, 'claimed');
    assert.equal((stepped.json.run as Record<string, unknown>).block_reason, null, '阻断已解除');
    assert.equal((stepped.json.task as Record<string, unknown>).status, 'succeeded');
    assert.equal(calls, 1);
    const progress = fake.rowsOf('cloud_stage_progress').find((row) => row.stage === 'PAPER_ANALYSIS')!;
    assert.equal(progress.blocker_code, null);
  } finally {
    globalThis.fetch = originalFetch;
    setApiKey('');
  }
});

// --------------------------------------------------------------------------- 7

test('0008 迁移与写路径列名一致（真库语义核对，fake-db 不校验 schema）', () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  const columns = new Set(
    [...sql.matchAll(/^\s{2}(\w+)\s+(uuid|text|integer|bigint|timestamptz)/gm)].map((match) => match[1]),
  );
  for (const column of [
    'id',
    'project_id',
    'external_material_id',
    'kind',
    'title',
    'content',
    'content_bytes',
    'content_hash',
    'status',
    'consumed_task_id',
    'source_file_id',
    'created_by',
    'created_at',
    'updated_at',
  ]) {
    assert.ok(columns.has(column), `0008 缺少列 ${column}`);
  }
  assert.match(sql, /UNIQUE \(project_id, external_material_id\)/, '材料身份唯一键');
  assert.match(sql, /UNIQUE \(project_id, content_hash\)/, '同内容幂等的原子件');
  assert.match(sql, /CREATE INDEX idx_material_project_status ON app\.cloud_material \(project_id, status\)/);
});
// --------------------------------------------------------------------------- 源文件回链（文件提取上传）

test('source_file_id：external_file_id 与内部 uuid 两种形状都认；跨项目/未知名/非 ready 一律 400', async () => {
  const { fake, as, project } = await build();
  const base = {
    project_id: project.id, external_file_id: 'file-src', path: 'papers/a.pdf', original_name: 'a.pdf',
    size: 10, content_hash: 'sha-src', mime_type: 'application/pdf', storage_backend: 'db',
    storage_key: 'k-src', referenced_count: 0, created_by: project.owner_id,
    created_at: '2026-11-29T00:00:00.000Z',
  };
  // 非 uuid 主键 + external 形状（前端上传响应只回 external_file_id）
  fake.seed('cloud_file', { ...base, id: 'file-internal-1', external_file_id: 'file-ext-ready', status: 'ready' });
  // uuid 主键 + 按 id 回链的形状
  fake.seed('cloud_file', { ...base, id: '11111111-2222-3333-4444-555555555555', external_file_id: 'file-ext-uuid', content_hash: 'sha-uuid', storage_key: 'k-uuid', status: 'ready' });
  fake.seed('cloud_file', { ...base, id: 'file-internal-dead', external_file_id: 'file-ext-dead', content_hash: 'sha-dead', storage_key: 'k-dead', status: 'superseded' });
  fake.seed('cloud_file', { ...base, id: '22222222-3333-4444-5555-666666666666', external_file_id: 'file-ext-foreign', content_hash: 'sha-foreign', storage_key: 'k-foreign', project_id: 'prj-not-mine', status: 'ready' });

  const okExternal = await call(as('owner-materials'), '/projects/prj-materials/materials',
    web({ kind: 'paper_text', content: '提取自文件的正文', source_file_id: 'file-ext-ready' }));
  assert.equal(okExternal.status, 200, okExternal.raw);
  assert.equal(fake.rowsOf('cloud_material')[0]!.source_file_id, 'file-internal-1', 'external 形状必须解析成内部主键入库');

  const okUuid = await call(as('owner-materials'), '/projects/prj-materials/materials',
    web({ kind: 'paper_text', content: '按内部主键回链', source_file_id: '11111111-2222-3333-4444-555555555555' }));
  assert.equal(okUuid.status, 200, okUuid.raw);

  for (const [label, badId] of [['未知名', 'file-ext-nope'], ['跨项目', 'file-ext-foreign'], ['非 ready', 'file-ext-dead']] as const) {
    const res = await call(as('owner-materials'), '/projects/prj-materials/materials',
      web({ kind: 'paper_text', content: `正文-${label}`, source_file_id: badId }));
    assert.equal(res.status, 400, `${label} 应当被拒：${res.raw}`);
    assert.equal(res.code, 'invalid_input:material.source_file_id');
  }
  // uuid 形状但查无此行：干净400，绝不让 uuid 列类型转换变成 database_request_failed
  const ghost = await call(as('owner-materials'), '/projects/prj-materials/materials',
    web({ kind: 'paper_text', content: '幽灵主键', source_file_id: '99999999-9999-4999-8999-999999999999' }));
  assert.equal(ghost.status, 400, ghost.raw);
  assert.equal(ghost.code, 'invalid_input:material.source_file_id');
  assert.equal(fake.rowsOf('cloud_material').length, 2, '被拒的回链不得留下半行材料');
});
