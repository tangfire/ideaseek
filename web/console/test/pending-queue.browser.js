async (page) => {
  const check = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const stages = [
    'INIT', 'INPUT_READY', 'CALIBRATING', 'PAPER_ANALYSIS', 'DATA_READY',
    'PROTOCOL_PROPOSED', 'PROTOCOL_REVIEW', 'COMPARISON_DISCOVERY',
    'COMPARISON_REPRODUCTION', 'BASELINE_VALIDATED', 'IDEA_GENERATION',
    'IDEA_SCREENING', 'EXPERIMENTING', 'IDEA_REVIEW', 'COMPLETED',
  ];
  let mode = 'full'; // full | healthy | l2
  await page.route('**/functions/v1/app/**', async (route) => {
    const url = new URL(route.request().url());
    let body;
    if (url.pathname.endsWith('/auth/me')) {
      body = { ok: true, username: 'queue-review', owner_id: 'owner-queue' };
    } else if (url.pathname.endsWith('/views/index')) {
      const blockedRun =
        mode === 'full'
          ? {
              external_run_id: 'run-q', phase_tag: 'PROTOCOL_REVIEW', stage_known: true,
              started_at: null, finished_at: null, status: 'blocked',
              block_reason: 'paper_input_required',
            }
          : mode === 'l2'
            ? {
                external_run_id: 'run-q', phase_tag: 'PROTOCOL_REVIEW', stage_known: true,
                started_at: null, finished_at: null,
              }
            : {
                external_run_id: 'run-q', phase_tag: 'COMPLETED', stage_known: true,
                started_at: null, finished_at: null, status: 'succeeded',
              };
      body = {
        ok: true, generated_at: '2026-12-06T00:00:00Z',
        projects: [
          { external_id: 'prj-blocked', title: '缺材料的项目', visibility: 'private', last_sync_at: null, latest_run: blockedRun },
          { external_id: 'prj-healthy', title: '健康项目', visibility: 'private', last_sync_at: null, latest_run: { external_run_id: 'run-h', phase_tag: 'COMPLETED', stage_known: true, started_at: null, finished_at: null, status: 'succeeded' } },
        ],
      };
    } else if (url.pathname.endsWith('/views/approvals')) {
      body =
        mode === 'full'
          ? {
              ok: true,
              approvals: [
                {
                  id: 'ap-1', project_external_id: 'prj-blocked', run_external_id: 'run-q',
                  external_approval_id: 'ap-ext', kind: 'protocol', summary: '确认实验协议',
                  options: null, payload_hash: null, status: 'pending',
                  created_at: '2026-12-06T00:00:00Z', resolved_at: null, intents: [],
                },
              ],
            }
          : { ok: true, approvals: [] };
    } else if (url.pathname.endsWith('/views/project')) {
      body = {
        ok: true, generated_at: '2026-12-06T00:00:00Z', visibility: 'private',
        projection_level: 'full', writable: true,
        project: { external_id: 'prj-blocked', title: '缺材料的项目', question: '问题', strategy: 'standard', autonomy: 'guided', last_sync_at: null },
        runs: [{ external_run_id: 'run-q', phase_tag: 'PROTOCOL_REVIEW', status: 'blocked', stage_known: true, started_at: null, finished_at: null, block_reason: 'paper_input_required' }],
        stages: stages.map((stage, index) => ({ stage, stage_known: true, state: index < 3 ? 'passed' : 'pending', gate_note: null, blocker_code: null })),
        events: [], papers: [], ideas: [], experiments: [], claims: [], protocols: [], unsynced: null,
      };
    } else if (url.pathname.endsWith('/views/materials')) {
      body = { ok: true, materials: [], truncated: false };
    } else if (url.pathname.endsWith('/views/resources')) {
      body = {
        ok: true, external_run_id: 'run-q', tasks: [], artifacts: [],
        tasks_truncated: false, artifacts_truncated: false,
      };
    } else if (url.pathname.endsWith('/views/commands')) {
      body = {
        ok: true, generated_at: '2026-12-06T00:00:00Z', projection_level: 'full',
        writable: true, commands: [], provisioning: [],
      };
    } else if (url.pathname.endsWith('/views/files')) {
      body = { ok: true, capability: { max_file_bytes: 7 * 1024 * 1024, storage_backend: 'qoder_storage' }, files: [], truncated: false };
    } else if (url.pathname.endsWith('/live')) {
      body = { frames: [] };
    } else if (url.pathname.endsWith('/views/llm-config')) {
      body = { ok: true, configured: true, provider: null, base_url: null, model: null, validated_at: null };
    } else if (url.pathname.endsWith('/app/step')) {
      throw new Error('队列测试不应推进真实工作流');
    } else {
      throw new Error(`未声明的测试请求：${url.pathname}`);
    }
    await route.fulfill({ json: body });
  });
  await page.routeWebSocket('**/functions/v1/app/live**', () => {});

  await page.goto('http://127.0.0.1:5174/#/console');
  await page.locator('.sidebar-queue').waitFor({ timeout: 15000 });
  check((await page.locator('.sidebar-badge').textContent()) === '2', '角标应为2（1阻断+1审批）');
  check((await page.locator('.queue-item').count()) === 2, '应有2个队列条目');
  const firstHref = await page.locator('.queue-item').first().getAttribute('href');
  check(firstHref === '#/p/prj-blocked', `href 只带路径，实际 ${firstHref}`);
  const texts = await page.locator('.queue-item').allTextContents();
  check(texts.join('|').includes('缺材料的项目'), '阻断项目在队列里');
  check(texts.join('|').includes('确认实验协议'), 'pending 审批在队列里');

  // 三个宽度下侧栏队列不出横向滚动。
  for (const width of [1440, 768, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    check(!overflow, `${width}px 出现横向滚动`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // 点阻断条目 → 深链到目标项目页签（block_reason=paper_input_required → 材料与成果）。
  await page.locator('.queue-item', { hasText: '缺材料的项目' }).click();
  await page.waitForTimeout(1500);
  const landed = decodeURIComponent(page.url());
  check(landed.includes('tab=' + '材料与成果'), `深链页签错误：${landed}`);

  // 全健康 → 整节隐藏。
  mode = 'healthy';
  await page.goto('http://127.0.0.1:5174/#/console');
  await page.waitForTimeout(2500);
  check((await page.locator('.sidebar-queue').count()) === 0, '全健康时队列节应隐藏');

  // L2（无 status/block_reason）→ run 项缺席、审批空 → 不崩、节隐藏。
  mode = 'l2';
  await page.goto('http://127.0.0.1:5174/#/console');
  await page.waitForTimeout(2500);
  check((await page.locator('.sidebar-queue').count()) === 0, 'L2 不硬猜状态，队列节隐藏');
  check((await page.locator('.sidebar-nav').count()) > 0, 'L2 页面仍正常渲染');

  return { badge: '2', items: 2, widths: [1440, 768, 320], landed: '材料与成果' };
}
