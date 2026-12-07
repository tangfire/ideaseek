async (page) => {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const uploads = [];
  const downloads = [];
  const deletes = [];
  let files = [];
  const filesView = () => ({
    ok: true,
    capability: { max_file_bytes: 7340032, storage_backend: 'qoder_storage' },
    files, truncated: false,
  });
  const projectView = (id) => ({
    ok: true, generated_at: '2026-11-29T01:00:00Z', visibility: 'private',
    projection_level: 'full', writable: true,
    project: { external_id: id, title: 'S4 文件旅程', question: null, strategy: 'standard', autonomy: 'guided', last_sync_at: null },
    runs: [{ external_run_id: 'run-s4', phase_tag: 'COMPLETED', status: 'succeeded', stage_known: true,
      started_at: '2026-11-29T00:00:00.000Z', finished_at: '2026-11-29T00:30:00.000Z' }],
    stages: [], events: [], papers: [], ideas: [], experiments: [], claims: [], protocols: [], unsynced: null,
  });
  await page.route('**/functions/v1/app/**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.pathname.endsWith('/auth/me')) {
      await route.fulfill({ json: { ok: true, username: 's4-owner', owner_id: 'owner-s4' } });
      return;
    }
    if (url.pathname.endsWith('/views/project')) {
      await route.fulfill({ json: projectView(url.searchParams.get('external_id')) });
      return;
    }
    if (url.pathname.endsWith('/live')) { await route.fulfill({ json: { frames: [] } }); return; }
    if (url.pathname.endsWith('/views/resources')) {
      await route.fulfill({ json: { ok: true, external_run_id: 'run-s4', tasks_truncated: false, artifacts_truncated: false, tasks: [], artifacts: [] } });
      return;
    }
    if (url.pathname.endsWith('/views/materials')) { await route.fulfill({ json: { ok: true, materials: [], truncated: false } }); return; }
    if (url.pathname.endsWith('/views/files')) { await route.fulfill({ json: filesView() }); return; }
    if (url.pathname.endsWith('/files') && method === 'POST') {
      const contentType = route.request().headers()['content-type'] ?? '';
      const raw = route.request().postDataBuffer() ?? Buffer.alloc(0);
      const text = raw.toString('utf8');
      uploads.push({ contentType, text });
      files = [{
        external_file_id: 'file-s4', path: 'papers/sample.pdf', original_name: 'sample.pdf',
        size: 12, mime_type: 'application/pdf', storage_backend: 'qoder_storage',
        status: 'ready', referenced_count: 0, created_at: '2026-11-29T01:05:00.000Z',
      }];
      await route.fulfill({ json: { ok: true, external_file_id: 'file-s4' } });
      return;
    }
    if (url.pathname.includes('/app/files/') && method === 'GET') {
      downloads.push(url.pathname);
      await route.fulfill({
        headers: { 'content-disposition': 'attachment; filename="sample.pdf"', 'content-type': 'application/pdf' },
        body: '%PDF-1.4\ns4\n',
      });
      return;
    }
    if (url.pathname.includes('/app/files/') && method === 'DELETE') {
      deletes.push(decodeURIComponent(url.pathname));
      files = [];
      await route.fulfill({ json: { ok: true, deleted: 1 } });
      return;
    }
    if (url.pathname.endsWith('/views/llm-config')) {
      await route.fulfill({ json: { ok: true, configured: true, provider: null, base_url: null, model: null, validated_at: null } });
      return;
    }
    if (url.pathname.endsWith('/views/index')) {
      await route.fulfill({ json: { ok: true, generated_at: '2026-11-25T00:00:00Z', projects: [] } });
      return;
    }
    if (url.pathname.endsWith('/views/approvals')) {
      await route.fulfill({ json: { ok: true, approvals: [] } });
      return;
    }
    if (url.pathname.endsWith('/views/commands')) {
      await route.fulfill({ json: { ok: true, generated_at: '2026-11-25T00:00:00Z', projection_level: 'full', writable: true, commands: [], provisioning: [] } });
      return;
    }
    throw new Error(`S4 旅程不应触发其他请求：${method} ${url.pathname}`);
  });
  await page.routeWebSocket('**/functions/v1/app/live**', () => {});
  await page.goto('http://127.0.0.1:5174/#/p/proj-s4');
  await page.getByRole('tab', { name: '材料与成果', exact: true }).click();
  const panel = page.getByRole('region', { name: '材料与成果', exact: true });
  await panel.getByText('单文件最大 7.0 MB · 当前底座：平台存储', { exact: true }).waitFor();
  await panel.getByText('还没有上传文件。', { exact: true }).waitFor();

  await panel.locator('form[aria-label="上传文件"]').locator('input[type=file]').setInputFiles({
    name: 'sample.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\ns4\n'),
  });
  await panel.getByText('已选择：sample.pdf（12 B）', { exact: true }).waitFor();
  await panel.getByRole('button', { name: '上传', exact: true }).click();
  await panel.getByText('已上传 sample.pdf。', { exact: true }).waitFor();
  check(uploads.length === 1, '上传请求应恰好一次');
  check(uploads[0].contentType.includes('multipart/form-data'), `上传未走 multipart：${uploads[0].contentType}`);
  check(uploads[0].text.includes('filename="sample.pdf"'), 'multipart 里没有文件名');
  check(uploads[0].text.includes('papers/sample.pdf'), 'multipart 里没有目标路径');
  await panel.getByText('papers/sample.pdf（12 B）', { exact: true }).waitFor();
  await panel.getByText('平台存储', { exact: true }).first().waitFor();

  const downloadResponse = page.waitForResponse((res) => res.url().includes('/app/files/papers/sample.pdf'));
  await panel.getByRole('button', { name: '下载', exact: true }).click();
  await downloadResponse;
  check(downloads.length === 1, '下载请求应恰好一次');
  // 网关不路由 %2F（部署实测 404）：路径斜杠必须原样进 URL，只逐段编码。
  check(!downloads[0].includes('%2F'), `路径被整段编码，网关会 404：${downloads[0]}`);
  check(await panel.getByRole('alert').count() === 0, '下载后出现错误提示');

  // 与凭据测试同一做法：替换 confirm 返回值，不依赖会话层的对话框拦截（后者时序不稳定）。
  await page.evaluate(() => {
    window.__confirmPlan = [];
    window.__confirmMessages = [];
    window.confirm = (message) => {
      window.__confirmMessages.push(String(message));
      return window.__confirmPlan.length > 0 ? window.__confirmPlan.shift() : true;
    };
  });
  const deleteResponse = page.waitForResponse((res) => res.request().method() === 'DELETE' && res.url().includes('/app/files/'), { timeout: 3000 }).catch(() => null);
  await page.evaluate(() => { window.__confirmPlan.push(false); });
  await panel.getByRole('button', { name: '删除', exact: true }).click();
  check((await deleteResponse) === null, '取消确认后仍发出了删除请求');
  check(await panel.getByText('papers/sample.pdf（12 B）', { exact: true }).count() === 1, '取消删除把清单行弄丢了');
  const confirmDone = page.waitForResponse((res) => res.request().method() === 'DELETE' && res.url().includes('/app/files/'));
  await panel.getByRole('button', { name: '删除', exact: true }).click();
  await confirmDone;
  const confirmMessages = await page.evaluate(() => window.__confirmMessages);
  check(confirmMessages.length === 2 && confirmMessages[0].includes('papers/sample.pdf') && confirmMessages[1].includes('papers/sample.pdf'), '删除确认没有带上路径');
  check(deletes.length === 1, '删除请求应恰好一次');
  await panel.getByText('还没有上传文件。', { exact: true }).waitFor();
  check(await panel.getByRole('button', { name: '下载', exact: true }).count() === 0, '删除后仍显示下载入口');
  console.log('PASS：capability 如实 → multipart 上传 → 清单出现底座徽标 → 下载取回字节 → 确认删除后清单清空');
  return { passed: 1, uploads: uploads.length, downloads: downloads.length, deletes: deletes.length };
}
