async (page) => {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const materialPosts = [];
  const stepPosts = [];
  let supplied = false;
  const materialsView = () => ({
    ok: true,
    truncated: false,
    materials: supplied ? [{
      external_material_id: 'mat-s1', kind: 'paper_text', title: 'S1 论文', content_bytes: 36,
      status: 'pending', consumed_task_id: null, created_at: '2026-11-29T01:00:00.000Z',
      content_preview: '可复现实验与证据链验证研究想法', truncated: false,
    }] : [],
  });
  const projectView = (id) => ({
    ok: true, generated_at: '2026-11-29T01:00:00Z', visibility: 'private',
    projection_level: 'full', writable: true,
    project: { external_id: id, title: 'S1 恢复旅程', question: '阻断后如何恢复？', strategy: 'standard', autonomy: 'guided', last_sync_at: null },
    runs: [{
      external_run_id: 'run-s1', phase_tag: 'PAPER_ANALYSIS',
      status: supplied ? 'running' : 'blocked', stage_known: true,
      started_at: '2026-11-29T00:00:00.000Z', finished_at: null,
      ...(supplied ? {} : {
        block_reason: '缺少论文正文或摘要',
        block_detail: {
          kind: 'USER_INPUT_REQUIRED',
          message: '分析论文任务缺少正文或摘要，运行已暂停。',
          next: '补充论文正文或摘要后继续运行',
          can_supply: true,
          material_kinds: ['paper_text', 'paper_abstract'],
        },
      }),
    }],
    stages: [], events: [], papers: [], ideas: [], experiments: [], claims: [], protocols: [], unsynced: null,
  });
  const filesView = () => ({
    ok: true,
    capability: { max_file_bytes: 7340032, storage_backend: 'qoder_storage' },
    files: [], truncated: false,
  });
  await page.route('**/functions/v1/app/**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    let body;
    if (url.pathname.endsWith('/auth/me')) body = { ok: true, username: 's1-owner', owner_id: 'owner-s1' };
    else if (url.pathname.endsWith('/views/project')) body = projectView(url.searchParams.get('external_id'));
    else if (url.pathname.endsWith('/live')) body = { frames: [] };
    else if (url.pathname.endsWith('/views/resources')) body = {
      ok: true, external_run_id: 'run-s1', tasks_truncated: false, artifacts_truncated: false, tasks: [], artifacts: [],
    };
    else if (url.pathname.endsWith('/views/materials')) body = materialsView();
    else if (url.pathname.endsWith('/views/files')) body = filesView();
    else if (url.pathname.endsWith('/materials') && method === 'POST') {
      const payload = route.request().postDataJSON();
      materialPosts.push(payload);
      supplied = true;
      body = { ok: true, external_material_id: 'mat-s1', backfilled_tasks: 1 };
    } else if (url.pathname.endsWith('/app/step')) {
      stepPosts.push(route.request().postDataJSON());
      // 给"已补充"提示留出可见窗口：真实网络有往返延迟，拦截 Fulfill 太快会让
      // 提示在 waitFor 轮询到之前就被自动推进的重渲染卸载（时序竞态）。
      await new Promise((resolve) => setTimeout(resolve, 300));
      body = { ok: true, action: 'claimed', message: '材料已回填，分析任务继续。' };
    } else if (url.pathname.endsWith('/views/llm-config')) {
      body = { ok: true, configured: true, provider: null, base_url: null, model: null, validated_at: null };
    }
      else if (url.pathname.endsWith('/views/index')) body = { ok: true, generated_at: '2026-11-25T00:00:00Z', projects: [] };
      else if (url.pathname.endsWith('/views/approvals')) body = { ok: true, approvals: [] };
      else if (url.pathname.endsWith('/views/commands')) body = { ok: true, generated_at: '2026-11-25T00:00:00Z', projection_level: 'full', writable: true, commands: [], provisioning: [] };
    else throw new Error(`S1 旅程不应触发其他请求：${method} ${url.pathname}`);
    await route.fulfill({ json: body });
  });
  await page.routeWebSocket('**/functions/v1/app/live**', () => {});
  await page.goto('http://127.0.0.1:5174/#/p/proj-s1');
  await page.getByText('等待输入', { exact: true }).waitFor();
  await page.getByText('分析论文任务缺少正文或摘要，运行已暂停。', { exact: true }).waitFor();
  check(await page.getByRole('button', { name: '补充论文', exact: true }).count() === 1, '阻断卡没有提供补充入口');

  await page.getByRole('button', { name: '补充论文', exact: true }).click();
  const submit = page.getByRole('button', { name: '提交材料', exact: true });
  await submit.click();
  await page.getByText('请粘贴论文正文或摘要，或上传文件提取。', { exact: true }).waitFor();
  check(materialPosts.length === 0, '空内容也发出了登记请求');

  await page.getByRole('textbox', { name: '论文正文内容' }).fill('可复现实验与证据链验证研究想法。');
  const stepResponse = page.waitForResponse((res) => res.url().endsWith('/app/step'));
  await submit.click();
  await page.getByText('已补充，回填 1 个分析任务。', { exact: true }).waitFor();
  check(materialPosts.length === 1, '登记请求应恰好一次');
  check(materialPosts[0].kind === 'paper_text', '材料类型没有随表单提交');
  check(materialPosts[0].run === 'run-s1', '登记没有带上当前运行');
  await stepResponse;
  check(stepPosts.length === 1, '登记后应自动推进一步');
  check(stepPosts[0].external_run_id === 'run-s1', '推进的不是当前运行');
  await page.getByText('等待输入', { exact: true }).waitFor({ state: 'detached' });
  check(await page.getByRole('button', { name: '补充论文', exact: true }).count() === 0, '恢复后阻断卡仍在');

  await page.getByRole('tab', { name: '材料与成果', exact: true }).click();
  await page.getByText('论文正文 · 待用于分析 · 36 字节', { exact: true }).waitFor();
  await page.getByText('预览：可复现实验与证据链验证研究想法…', { exact: true }).waitFor();
  await page.getByRole('button', { name: '删除材料', exact: true }).waitFor();
  console.log('PASS：阻断卡可见 → 空提交被拦 → 粘贴登记回填 → 自动推进解除阻断 → 清单可见材料');
  return { passed: 1, materialPosts: materialPosts.length, stepPosts: stepPosts.length };
}
