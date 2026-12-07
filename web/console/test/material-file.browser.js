async (page) => {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  let supplied = false;
  let files = [];
  const materialPosts = [];
  const fileUploads = [];
  let stepCalls = 0;
  // web/console/test/fixtures/extract-fixture.pdf（676B，含可提取文本行）
  const FIXTURE_PDF_B64 = 'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCAxMDQgPj4Kc3RyZWFtCkJUIC9GMSAyNCBUZiA3MiA3MjAgVGQgKElkZWFTZWVrIGV4dHJhY3Rpb24gZml4dHVyZTogdGhpcyBQREYgbXVzdCBiZWNvbWUgZWRpdGFibGUgbWF0ZXJpYWwgdGV4dC4pIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgL0VuY29kaW5nIC9XaW5BbnNpRW5jb2RpbmcgPj4KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDAxMTUgMDAwMDAgbiAKMDAwMDAwMDI0MSAwMDAwMCBuIAowMDAwMDAwMzk2IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNiAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKNDkzCiUlRU9GCg==';
  const fixtureBytes = Uint8Array.from(atob(FIXTURE_PDF_B64), (c) => c.charCodeAt(0));

  const projectView = (id) => ({
    ok: true, generated_at: '2026-11-29T09:00:00Z', visibility: 'private',
    projection_level: 'full', writable: true,
    project: { external_id: id, title: '文件提取旅程', question: null, strategy: 'standard', autonomy: 'guided', last_sync_at: null },
    runs: [{
      external_run_id: 'run-file', phase_tag: 'PAPER_ANALYSIS',
      status: supplied ? 'running' : 'blocked', stage_known: true,
      started_at: '2026-11-29T08:00:00.000Z', finished_at: null,
      ...(supplied ? {} : {
        block_reason: 'paper_input_required',
        block_detail: {
          kind: 'USER_INPUT_REQUIRED',
          message: '请先提供论文正文或摘要，再进行论文分析。',
          next: '补充论文材料后继续运行。',
          can_supply: true,
          material_kinds: ['paper_text', 'paper_abstract'],
        },
      }),
    }],
    stages: [], events: [], papers: [], ideas: [], experiments: [], claims: [], protocols: [], unsynced: null,
  });
  await page.route('**/functions/v1/app/**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    let body;
    if (url.pathname.endsWith('/auth/me')) body = { ok: true, username: 'file-owner', owner_id: 'owner-file' };
    else if (url.pathname.endsWith('/views/project')) body = projectView(url.searchParams.get('external_id'));
    else if (url.pathname.endsWith('/live')) body = { frames: [] };
    else if (url.pathname.endsWith('/views/resources')) body = {
      ok: true, external_run_id: 'run-file', tasks_truncated: false, artifacts_truncated: false, tasks: [], artifacts: [],
    };
    else if (url.pathname.endsWith('/views/materials')) body = {
      ok: true, truncated: false,
      materials: supplied ? [{
        external_material_id: 'mat-file', kind: 'paper_text', title: 'extract-fixture',
        content_bytes: 40, status: 'pending', consumed_task_id: null,
        created_at: '2026-11-29T09:01:00.000Z', content_preview: 'IdeaSeek extraction fixture',
      }] : [],
    };
    else if (url.pathname.endsWith('/views/files')) body = {
      ok: true, capability: { max_file_bytes: 7340032, storage_backend: 'qoder_storage' }, files, truncated: false,
    };
    else if (url.pathname.endsWith('/files') && method === 'POST') {
      const contentType = route.request().headers()['content-type'] ?? '';
      const text = (route.request().postDataBuffer() ?? Buffer.alloc(0)).toString('utf8');
      check(contentType.includes('multipart/form-data'), '原文件上传没走 multipart');
      check(text.includes('filename="extract-fixture.pdf"'), 'multipart 里没有原始文件名');
      check(text.includes('papers/extract-fixture.pdf'), 'multipart 里没有目标路径');
      fileUploads.push({ contentType, text });
      files = [{
        external_file_id: 'file-up-1', path: 'papers/extract-fixture.pdf', original_name: 'extract-fixture.pdf',
        size: 676, mime_type: 'application/pdf', storage_backend: 'qoder_storage',
        status: 'ready', referenced_count: 1, created_at: '2026-11-29T09:01:00.000Z',
      }];
      body = { ok: true, file: { external_file_id: 'file-up-1' }, replaced: 0 };
    } else if (url.pathname.endsWith('/materials') && method === 'POST') {
      const payload = route.request().postDataJSON();
      materialPosts.push(payload);
      supplied = true;
      body = { ok: true, external_material_id: 'mat-file', backfilled_tasks: 1 };
    } else if (url.pathname.endsWith('/app/step')) {
      stepCalls++;
      // 与 S1 同款：给"已补充"提示留可见窗口，避免被自动推进的重渲染抢先卸载。
      await new Promise((resolve) => setTimeout(resolve, 300));
      body = { ok: true, action: 'claimed', message: '材料已回填。' };
    } else if (url.pathname.endsWith('/views/llm-config')) {
      body = { ok: true, configured: true, provider: null, base_url: null, model: null, validated_at: null };
    }
      else if (url.pathname.endsWith('/views/index')) body = { ok: true, generated_at: '2026-11-25T00:00:00Z', projects: [] };
      else if (url.pathname.endsWith('/views/approvals')) body = { ok: true, approvals: [] };
      else if (url.pathname.endsWith('/views/commands')) body = { ok: true, generated_at: '2026-11-25T00:00:00Z', projection_level: 'full', writable: true, commands: [], provisioning: [] };
    else throw new Error(`文件旅程不应触发其他请求：${method} ${url.pathname}`);
    await route.fulfill({ json: body });
  });
  await page.routeWebSocket('**/functions/v1/app/live**', () => {});
  await page.goto('http://127.0.0.1:5174/#/p/proj-fileext');

  // 1) 打开阻断卡上的材料表单
  await page.getByRole('button', { name: '补充论文', exact: true }).click();
  const textarea = page.getByRole('textbox', { name: '论文正文内容' });
  await textarea.waitFor();
  // Fix A 后树里也有上传 input——必须锚定刚打开的分析表单（label 文案）。
  const fileInput = page.locator('label').filter({ hasText: '或上传文件提取文本' }).locator('input[type=file]');

  // 2) 超限文件：选择时就被前端拦下——不发上传请求、不提取、文本框保持为空
  await fileInput.setInputFiles({ name: 'huge.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(8 * 1024 * 1024) });
  await page.getByText('单文件最大 7.0 MB，该文件 8.0 MB。', { exact: true }).waitFor();
  check(fileUploads.length === 0, '超限文件竟然发出了上传请求');
  check((await textarea.inputValue()) === '', '超限文件不该进入提取');
  check(await page.getByText('已从', { exact: false }).count() === 0, '超限文件不该出现提取成功提示');

  // 3) 坏 PDF：诚实报错、文本框保持为空、粘贴兜底仍在
  await fileInput.setInputFiles({ name: 'broken.pdf', mimeType: 'application/pdf', buffer: Buffer.from('this is not a pdf') });
  await page.getByText('无法解析这个 PDF（可能已损坏），可改用文本粘贴。', { exact: true }).waitFor();
  check((await textarea.inputValue()) === '', '坏 PDF 不该往文本框塞内容');

  // 3) 真 PDF：pdfjs 动态加载 → 提取文本进可编辑文本框 + 标题预填
  await fileInput.setInputFiles({ name: 'extract-fixture.pdf', mimeType: 'application/pdf', buffer: Buffer.from(fixtureBytes) });
  await page.getByText('已从 extract-fixture.pdf 提取', { exact: false }).waitFor();
  const extracted = await textarea.inputValue();
  check(extracted.includes('IdeaSeek extraction fixture'), `提取文本不对：${extracted.slice(0, 120)}`);
  const titleInput = page.getByRole('textbox', { name: '标题（可选）' });
  check((await titleInput.inputValue()) === 'extract-fixture', '标题没有按文件名预填');

  // 4) 提交：先 multipart 存原文件，再带 source_file_id 登记材料 → 回填 → 自动推进 → 卡消失
  const stepResponse = page.waitForResponse((res) => res.url().endsWith('/app/step'));
  await page.getByRole('button', { name: '提交材料', exact: true }).click();
  await page.getByText('已补充，回填 1 个分析任务。', { exact: true }).waitFor();
  check(fileUploads.length === 1, '原文件应当恰好上传一次');
  check(materialPosts.length === 1, '材料应当恰好登记一次');
  check(materialPosts[0].source_file_id === 'file-up-1', `材料没带回链：${JSON.stringify(materialPosts[0])}`);
  check(String(materialPosts[0].content).includes('IdeaSeek extraction fixture'), '登记的正文不是提取出的文本');
  check(materialPosts[0].kind === 'paper_text', '类型应为论文正文');
  await stepResponse;
  check(stepCalls === 1, '登记后应自动推进一步');
  await page.getByText('请先提供论文正文或摘要，再进行论文分析。', { exact: true }).waitFor({ state: 'detached' });

  // 5) 材料清单可见新材料
  await page.getByRole('tab', { name: '材料与成果', exact: true }).click();
  await page.getByText('论文正文 · 待用于分析 · 40 字节', { exact: true }).waitFor();

  console.log('PASS：坏 PDF 诚实报错 → 真 PDF 提取进可编辑文本框 → multipart 存原文件 → 材料带回链登记 → 回填推进 → 清单可见');
  return { passed: 1, materialPosts: materialPosts.length, fileUploads: fileUploads.length, stepCalls };
}
