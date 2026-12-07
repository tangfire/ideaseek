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
  const makeEvents = (count, extra = []) => {
    const rows = [];
    for (let i = 1; i <= count; i += 1) {
      rows.push({
        seq: i,
        ts: `2026-12-07T10:00:${String(i).padStart(2, '0')}Z`,
        phase_tag: i <= 5 ? 'INIT' : 'CALIBRATING',
        type: i === 3 ? 'task_started' : 'run_created',
        summary: i === count ? `最新事件 ${i}` : `事件 ${i}`,
        truncated: i === 4,
        level: 'info',
        gap_before: i === 5 ? 2 : 0,
      });
    }
    return rows.concat(extra);
  };
  let mode = 'active'; // active | completed | l2 | norun
  let projectFetches = 0;
  let socket;

  await page.route('**/functions/v1/app/**', async (route) => {
    const url = new URL(route.request().url());
    let body;
    if (url.pathname.endsWith('/auth/me')) {
      body = { ok: true, username: 'panel-review', owner_id: 'owner-panel' };
    } else if (url.pathname.endsWith('/views/index')) {
      body = {
        ok: true, generated_at: '2026-12-07T00:00:00Z',
        projects: [
          { external_id: 'prj-panel', title: '面板测试项目', visibility: 'private', last_sync_at: '2026-12-07T09:59:00Z', latest_run: { external_run_id: 'run-p', phase_tag: 'CALIBRATING', stage_known: true, started_at: null, finished_at: null, status: 'running' } },
        ],
      };
    } else if (url.pathname.endsWith('/views/approvals')) {
      body = { ok: true, approvals: [] };
    } else if (url.pathname.endsWith('/views/project')) {
      projectFetches += 1;
      const run =
        mode === 'norun'
          ? null
          : {
              external_run_id: 'run-p',
              phase_tag: mode === 'completed' ? 'COMPLETED' : 'CALIBRATING',
              status: mode === 'completed' ? 'succeeded' : mode === 'l2' ? undefined : 'running',
              stage_known: true, started_at: null, finished_at: null,
            };
      body = {
        ok: true, generated_at: '2026-12-07T10:00:00Z',
        visibility: 'private',
        projection_level: mode === 'l2' ? 'l2' : 'full',
        writable: mode !== 'l2',
        project: { external_id: 'prj-panel', title: '面板测试项目', question: '问题', strategy: 'standard', autonomy: 'guided', last_sync_at: '2026-12-07T09:59:00Z' },
        runs: run ? [run] : [],
        stages: stages.map((stage, index) => ({ stage, stage_known: true, state: index < 3 ? 'passed' : 'pending', gate_note: null, blocker_code: null })),
        // 第一次拉取 15 条（可滚动）；WS 推动的第2次拉取追加2条（tail 用）。
        events: mode === 'l2' ? [] : projectFetches === 1 ? makeEvents(15) : makeEvents(15, makeEvents(2).map((e) => ({ ...e, seq: 16 + e.seq }))),
        papers: [], ideas: [], experiments: [], claims: [], protocols: [], unsynced: null,
      };
    } else if (url.pathname.endsWith('/views/commands')) {
      body = { ok: true, generated_at: '2026-12-07T00:00:00Z', projection_level: 'full', writable: true, commands: [], provisioning: [] };
    } else if (url.pathname.endsWith('/views/files')) {
      body = { ok: true, capability: { max_file_bytes: 7 * 1024 * 1024, storage_backend: 'qoder_storage' }, files: [], truncated: false };
    } else if (url.pathname.endsWith('/views/materials')) {
      body = { ok: true, materials: [], truncated: false };
    } else if (url.pathname.endsWith('/views/resources')) {
      body = { ok: true, external_run_id: 'run-p', tasks: [], artifacts: [], tasks_truncated: false, artifacts_truncated: false };
    } else if (url.pathname.endsWith('/live')) {
      body = { frames: [] };
    } else if (url.pathname.endsWith('/views/llm-config')) {
      body = { ok: true, configured: true, provider: null, base_url: null, model: null, validated_at: null };
    } else if (url.pathname.endsWith('/app/step')) {
      throw new Error('面板测试不应推进真实工作流');
    } else {
      throw new Error(`未声明的测试请求：${url.pathname}`);
    }
    await route.fulfill({ json: body });
  });
  await page.routeWebSocket('**/functions/v1/app/live**', (ws) => {
    socket = ws;
  });

  const gotoProject = async () => {
    await page.goto('http://127.0.0.1:5174/#/p/prj-panel');
    await page.locator('.output-panel').waitFor({ timeout: 15000 });
  };
  const bodyMetrics = () =>
    page.locator('.output-panel-body').evaluate((el) => ({
      distance: el.scrollHeight - el.scrollTop - el.clientHeight,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
    }));

  // 1. 运行中 fixture → 默认展开，body 贴底，行渲染。
  await gotoProject();
  check((await page.locator('.output-panel-toggle').getAttribute('aria-expanded')) === 'true', '运行中应默认展开');
  const metrics = await bodyMetrics();
  check(metrics.distance <= 48, `初始应贴底，distance=${metrics.distance}`);
  check((await page.locator('.output-line').count()) >= 15, '应渲染全部 tail 行');
  const headText = await page.locator('.output-panel-head').innerText();
  check(headText.includes('的一批同步'), '头部应有同步时效说明');
  check(headText.includes('在运行面查看完整历史'), '历史入口在');
  check(
    (await page.locator('.output-panel [data-kbd-row]').count()) === 0,
    '日志行不 opt-in j/k（决策）',
  );

  // 2. 折叠 → 细条最新行；切页签再回，手动状态保持。
  await page.locator('.output-panel-toggle').click();
  await page.waitForTimeout(300);
  check((await page.locator('.output-panel-toggle').getAttribute('aria-expanded')) === 'false', '应折叠');
  const barText = await page.locator('.output-panel-bar').innerText();
  check(barText.includes('最新事件 15'), `细条应显示最新行：${barText}`);
  await page.getByRole('tab', { name: '材料与成果', exact: true }).click();
  await page.waitForTimeout(800);
  check((await page.locator('.output-panel-toggle').getAttribute('aria-expanded')) === 'false', '切页签保持折叠');
  await page.getByRole('tab', { name: '概览', exact: true }).click();
  await page.waitForTimeout(800);
  check((await page.locator('.output-panel-toggle').getAttribute('aria-expanded')) === 'false', '切回仍保持折叠');
  // 重新展开（后续 tail 测试需要）
  await page.locator('.output-panel-toggle').click();
  await page.waitForTimeout(300);

  // 3. tail：滚上去 → WS 推动 refetch（事件变多）→ 胶囊出现 → 点击回底。
  await page.locator('.output-panel-body').evaluate((el) => {
    el.scrollTop = 0;
  });
  const before = await bodyMetrics();
  check(before.scrollTop === 0, '应处于顶部');
  const refetchDone = page.waitForResponse((res) => res.url().includes('/views/project'));
  socket.send(JSON.stringify({ type: 'events', project_id: 'prj-panel', seq: 99, events: [] }));
  await refetchDone;
  await page.waitForTimeout(600);
  check((await page.locator('.output-jump').count()) === 1, '上滚时新事件应出胶囊');
  const mid = await bodyMetrics();
  check(mid.scrollTop === 0, '不应抢走滚动位置');
  await page.locator('.output-jump').click();
  await page.waitForTimeout(300);
  const after = await bodyMetrics();
  check(after.distance <= 48, '点胶囊应回底');
  check((await page.locator('.output-jump').count()) === 0, '回底后胶囊消失');

  // 4. 完成态 → 默认折叠。
  mode = 'completed';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.output-panel').waitFor({ timeout: 15000 });
  check((await page.locator('.output-panel-toggle').getAttribute('aria-expanded')) === 'false', '完成态应默认折叠');

  // 5. L2 / 无运行 → 无面板。
  mode = 'l2';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  check((await page.locator('.output-panel').count()) === 0, 'L2 不渲染面板');
  mode = 'norun';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  check((await page.locator('.output-panel').count()) === 0, '无运行不渲染面板');

  // 6. 三宽度无横向滚动（摘要 ellipsis 兜底）。
  mode = 'active';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.output-panel').waitFor({ timeout: 15000 });
  for (const width of [1440, 768, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    check(!overflow, `${width}px 出现横向滚动`);
  }

  return { open: 'ok', persist: 'ok', tail: 'ok', terminal: 'ok', hidden: 'ok', widths: [1440, 768, 320] };
}
