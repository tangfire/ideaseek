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
  await page.route('**/functions/v1/app/**', async (route) => {
    const url = new URL(route.request().url());
    let body;
    if (url.pathname.endsWith('/auth/me')) {
      body = { ok: true, username: 'keyboard-review', owner_id: 'owner-kbd' };
    } else if (url.pathname.endsWith('/views/index')) {
      body = {
        ok: true, generated_at: '2026-12-07T00:00:00Z',
        projects: [
          { external_id: 'prj-blocked', title: '缺材料的项目', visibility: 'private', last_sync_at: null, latest_run: { external_run_id: 'run-q', phase_tag: 'PROTOCOL_REVIEW', stage_known: true, started_at: null, finished_at: null, status: 'blocked', block_reason: 'paper_input_required' } },
          { external_id: 'prj-healthy', title: '健康项目', visibility: 'private', last_sync_at: null, latest_run: { external_run_id: 'run-h', phase_tag: 'COMPLETED', stage_known: true, started_at: null, finished_at: null, status: 'succeeded' } },
        ],
      };
    } else if (url.pathname.endsWith('/views/approvals')) {
      body = { ok: true, approvals: [] };
    } else if (url.pathname.endsWith('/views/project')) {
      body = {
        ok: true, generated_at: '2026-12-07T00:00:00Z', visibility: 'private',
        projection_level: 'full', writable: true,
        project: { external_id: 'prj-blocked', title: '缺材料的项目', question: '问题', strategy: 'standard', autonomy: 'guided', last_sync_at: null },
        runs: [{ external_run_id: 'run-q', phase_tag: 'PROTOCOL_REVIEW', status: 'blocked', stage_known: true, started_at: null, finished_at: null, block_reason: 'paper_input_required' }],
        stages: stages.map((stage, index) => ({ stage, stage_known: true, state: index < 3 ? 'passed' : 'pending', gate_note: null, blocker_code: null })),
        events: [], papers: [], ideas: [], experiments: [], claims: [], protocols: [], unsynced: null,
      };
    } else if (url.pathname.endsWith('/views/commands')) {
      body = { ok: true, generated_at: '2026-12-07T00:00:00Z', projection_level: 'full', writable: true, commands: [], provisioning: [] };
    } else if (url.pathname.endsWith('/views/files')) {
      body = { ok: true, capability: { max_file_bytes: 7 * 1024 * 1024, storage_backend: 'qoder_storage' }, files: [], truncated: false };
    } else if (url.pathname.endsWith('/views/materials')) {
      body = { ok: true, materials: [], truncated: false };
    } else if (url.pathname.endsWith('/views/resources')) {
      body = { ok: true, external_run_id: 'run-q', tasks: [], artifacts: [], tasks_truncated: false, artifacts_truncated: false };
    } else if (url.pathname.endsWith('/live')) {
      body = { frames: [] };
    } else if (url.pathname.endsWith('/app/step')) {
      throw new Error('键盘测试不应推进真实工作流');
    } else {
      throw new Error(`未声明的测试请求：${url.pathname}`);
    }
    await route.fulfill({ json: body });
  });
  await page.routeWebSocket('**/functions/v1/app/live**', () => {});

  // 1. `/` 开面板、Esc 关（起始 URL 带真实 search，跳转后应被清掉）。
  await page.goto('http://127.0.0.1:5174/?q=abc#/console');
  await page.waitForTimeout(3000);
  await page.keyboard.press('/');
  await page.locator('.kbd-palette[role="dialog"]').waitFor({ timeout: 5000 });
  check(true, '');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  check((await page.locator('.kbd-palette').count()) === 0, 'Esc 应关闭面板');

  // 2. `/` + 输入标题子串 → ArrowDown → Enter → 落到项目页且 search 被清。
  await page.keyboard.press('/');
  await page.locator('.kbd-palette-input').waitFor();
  await page.keyboard.type('缺材料');
  await page.waitForTimeout(300);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
  const landed = page.url();
  check(landed.includes('#/p/prj-blocked'), `面板跳转 hash 错误：${landed}`);
  check(!landed.includes('q=abc'), `跳转应清掉旧 search：${landed}`);

  // 3. 聚焦搜索输入框敲 `/` 不开面板（输入守卫）。
  await page.goto('http://127.0.0.1:5174/#/console');
  await page.waitForTimeout(2500);
  const searchBox = page.locator('input[aria-label="搜索项目"]');
  await searchBox.click();
  await page.keyboard.type('/');
  await page.waitForTimeout(400);
  check((await page.locator('.kbd-palette').count()) === 0, '输入框里的 / 不应开面板');
  await page.keyboard.press('Escape');

  // 4. `?` 开帮助、Esc 关。
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('?');
  await page.locator('.kbd-help[role="dialog"]').waitFor({ timeout: 5000 });
  const helpText = await page.locator('.kbd-help').innerText();
  check(helpText.includes('命令面板'), '帮助应列出命令面板条目');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  check((await page.locator('.kbd-help').count()) === 0, 'Esc 应关闭帮助');

  // 5. 登录页：`/` 可开面板、无项目组、不崩。
  await page.goto('http://127.0.0.1:5174/#/login');
  await page.waitForTimeout(2500);
  // 焦点可能在用户名输入（守卫正确地挡打字）——先点非输入区再按 `/`。
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('/');
  await page.locator('.kbd-palette[role="dialog"]').waitFor({ timeout: 5000 });
  const loginPalette = await page.locator('.kbd-palette').innerText();
  check(!loginPalette.includes('打开项目'), '登录页无 index 缓存 → 无项目组');
  check(loginPalette.includes('项目列表'), '登录页仍有全局命令');
  await page.keyboard.press('Escape');

  return { palette: 'open-close', jump: 'prj-blocked', guard: 'ok', help: 'ok', login: 'ok' };
}
