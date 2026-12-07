async (page) => {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  let configured = false;
  let saved = false;
  let stepCalls = 0;
  const configGets = [];
  const projectView = (id) => ({
    ok: true, generated_at: '2026-11-29T08:00:00Z', visibility: 'private',
    projection_level: 'full', writable: true,
    project: { external_id: id, title: '模型配置旅程', question: null, strategy: 'standard', autonomy: 'guided', last_sync_at: null },
    runs: [{
      external_run_id: 'run-auth', phase_tag: 'IDEA_GENERATION',
      status: saved ? 'running' : 'blocked', stage_known: true,
      started_at: '2026-11-29T07:00:00.000Z', finished_at: null,
      ...(saved ? {} : {
        block_reason: 'auth_required',
        block_detail: {
          kind: 'AUTH_REQUIRED',
          message: '模型服务凭据未配置或验证失败，运行已暂停。',
          next: '配置模型服务凭据后继续运行。',
          can_configure: true,
        },
      }),
    }],
    stages: [], events: [], papers: [], ideas: [], experiments: [], claims: [], protocols: [], unsynced: null,
  });
  const configView = () => ({
    ok: true, configured,
    provider: configured ? 'openai' : null,
    base_url: configured ? 'https://api.deepseek.com/v1' : null,
    model: configured ? 'deepseek-flash' : null,
    validated_at: configured ? '2026-11-29T08:01:00.000Z' : null,
  });
  let attempts = 0;
  await page.route('**/functions/v1/app/**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    let body;
    if (url.pathname.endsWith('/auth/me')) body = { ok: true, username: 'auth-owner', owner_id: 'owner-auth' };
    else if (url.pathname.endsWith('/views/project')) body = projectView(url.searchParams.get('external_id'));
    else if (url.pathname.endsWith('/live')) body = { frames: [] };
    else if (url.pathname.endsWith('/views/resources')) body = {
      ok: true, external_run_id: 'run-auth', tasks_truncated: false, artifacts_truncated: false, tasks: [], artifacts: [],
    };
    else if (url.pathname.endsWith('/views/materials')) body = { ok: true, materials: [], truncated: false };
    else if (url.pathname.endsWith('/views/files')) body = {
      ok: true, capability: { max_file_bytes: 7340032, storage_backend: 'qoder_storage' }, files: [], truncated: false,
    };
    else if (url.pathname.endsWith('/views/llm-config')) {
      configGets.push(configured);
      body = configView();
    } else if (url.pathname.endsWith('/llm-config') && method === 'POST') {
      attempts++;
      const payload = route.request().postDataJSON();
      check(typeof payload.api_key === 'string' && payload.api_key.length > 0, '提交里没有 Key');
      check(payload.base_url.startsWith('https://'), '提交了非 https 地址');
      if (attempts === 1) {
        body = { ok: false, error: 'llm_config_auth', message: '凭据被接口拒绝（401/403）：请检查 API Key 是否正确、是否有该模型的权限。' };
      } else {
        configured = true;
        saved = true;
        body = { ok: true, validated: true, provider: payload.provider, base_url: payload.base_url, model: payload.model, validated_at: '2026-11-29T08:01:00.000Z', message: '验证成功，配置已保存。' };
      }
    } else if (url.pathname.endsWith('/app/step')) {
      stepCalls++;
      body = { ok: true, action: 'claimed', message: '凭据已就绪，继续执行。' };
    }
      else if (url.pathname.endsWith('/views/index')) body = { ok: true, generated_at: '2026-11-25T00:00:00Z', projects: [] };
      else if (url.pathname.endsWith('/views/approvals')) body = { ok: true, approvals: [] };
      else if (url.pathname.endsWith('/views/commands')) body = { ok: true, generated_at: '2026-11-25T00:00:00Z', projection_level: 'full', writable: true, commands: [], provisioning: [] };
    else throw new Error(`配置旅程不应触发其他请求：${method} ${url.pathname}`);
    await route.fulfill({ json: body });
  });
  await page.routeWebSocket('**/functions/v1/app/live**', () => {});
  await page.goto('http://127.0.0.1:5174/#/p/proj-authcfg');

  // 1) 阻断卡：现有提示 + 新增配置入口
  await page.getByText('需要认证', { exact: true }).waitFor();
  await page.getByText('模型服务凭据未配置或验证失败，运行已暂停。', { exact: true }).waitFor();
  await page.getByText('配置模型服务凭据后继续运行。', { exact: true }).waitFor();
  const openConfig = page.getByRole('button', { name: '配置模型', exact: true });
  await openConfig.waitFor();

  // 2) 打开表单并提交一个被拒的凭据 → 留在编辑态、显示真实原因、不落库、不步进
  await openConfig.click();
  const form = page.getByRole('form', { name: '模型服务配置' });
  await form.waitFor();
  await form.getByLabel('接口地址').fill('https://api.deepseek.com/v1');
  await form.getByLabel('模型名称').fill('deepseek-flash');
  await form.getByLabel('API Key').fill('sk-wrong-key');
  await form.getByRole('button', { name: '验证并保存' }).click();
  await page.getByText('凭据被接口拒绝（401/403）：请检查 API Key 是否正确、是否有该模型的权限。', { exact: true }).waitFor();
  check(await form.count() === 1, '校验失败后表单被卸载，用户回不到编辑');
  check(configured === false, '校验失败竟然落库了');
  check(stepCalls === 0, '校验失败却推进了运行');

  // 3) 修正后重新提交 → 验证成功停留可见 → 自动推进 → 阻断卡回流消失
  await form.getByLabel('API Key').fill('sk-correct-key');
  const stepResponse = page.waitForResponse((res) => res.url().endsWith('/app/step'));
  await form.getByRole('button', { name: '验证并保存' }).click();
  await page.getByText('验证成功', { exact: true }).waitFor();
  await stepResponse;
  check(stepCalls === 1, '验证成功后应自动推进一步');
  await page.getByText('需要认证', { exact: true }).waitFor({ state: 'detached' });
  check(await page.getByRole('button', { name: '配置模型', exact: true }).count() === 0, '恢复后阻断卡仍在');

  // 4) 设置页可视化：模型服务状态区显示已配置
  await page.getByRole('tab', { name: '设置', exact: true }).click();
  const section = page.getByText('模型服务', { exact: true }).first();
  await section.waitFor();
  await page.getByText('已配置：OpenAI 兼容 · deepseek-flash · https://api.deepseek.com/v1', { exact: false }).waitFor();
  check(configGets.length >= 2, '状态区没有读取配置');

  console.log('PASS：阻断提示+配置入口 → 校验失败留编辑且不落库 → 验证成功停留 → 自动推进解除阻断 → 设置区可视化');
  return { passed: 1, attempts, stepCalls };
}
