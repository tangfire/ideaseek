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
  let stepRequests = 0;
  await page.route('**/functions/v1/app/**', async (route) => {
    const url = new URL(route.request().url());
    let body;
    if (url.pathname.endsWith('/auth/me')) {
      body = { ok: true, username: 'browser-review', owner_id: 'owner-review' };
    } else if (url.pathname.endsWith('/views/project')) {
      body = {
        ok: true, generated_at: '2026-11-25T00:00:00Z', visibility: 'private',
        projection_level: 'full', writable: true,
        project: { external_id: 'pipeline-review', title: '链路布局测试', question: '研究问题', strategy: 'standard', autonomy: 'guided', last_sync_at: null },
        runs: [{ external_run_id: 'run-review', phase_tag: 'PAPER_ANALYSIS', status: 'blocked', stage_known: true, started_at: null, finished_at: null }],
        stages: stages.map((stage, index) => ({
          stage, stage_known: true, state: index < 3 ? 'passed' : index === 3 ? 'blocked' : 'pending',
          gate_note: index === 3 ? '请补充论文材料' : null, blocker_code: null,
        })),
        events: [], papers: [], ideas: [], experiments: [], claims: [], protocols: [], unsynced: null,
      };
    } else if (url.pathname.endsWith('/views/index')) {
      // 侧栏待处理队列在所有页拉 index；本用例只测链路布局，返回空列表让队列节不出现。
      body = { ok: true, generated_at: '2026-11-25T00:00:00Z', projects: [] };
    } else if (url.pathname.endsWith('/views/approvals')) {
      body = { ok: true, approvals: [] };
    } else if (url.pathname.endsWith('/views/files')) {
      body = { ok: true, capability: { max_file_bytes: 7 * 1024 * 1024, storage_backend: 'qoder_storage' }, files: [], truncated: false };
    } else if (url.pathname.endsWith('/live')) {
      body = { frames: [] };
    } else if (url.pathname.endsWith('/views/llm-config')) {
      body = { ok: true, configured: true, provider: null, base_url: null, model: null, validated_at: null };
    } else if (url.pathname.endsWith('/app/step')) {
      stepRequests += 1;
      throw new Error('布局测试不应推进真实工作流');
        } else if (url.pathname.endsWith('/views/commands')) {
      body = { ok: true, generated_at: '2026-11-25T00:00:00Z', projection_level: 'full', writable: true, commands: [], provisioning: [] };
    } else {
      throw new Error(`未声明的测试请求：${url.pathname}`);
    }
    await route.fulfill({ json: body });
  });
  await page.routeWebSocket('**/functions/v1/app/live**', () => {});
  await page.goto('http://127.0.0.1:5174/#/p/pipeline-review');
  const flow = page.getByRole('list', { name: '研究阶段', exact: true });
  await flow.waitFor();

  // P1 分组初始态：准备组三阶段全过 → 默认折叠；其余组未通过 → 展开。
  check((await flow.locator('.flow-group-head').count()) === 4, '应渲染 4 个分组头');
  check((await flow.locator('.flow-node[hidden]').count()) === 3, '全通过的准备组应默认折叠 3 个节点');
  check((await flow.locator('.flow-group-toggle[aria-expanded="false"]').count()) === 1, '只有准备组应折叠');
  const prepToggle = flow.locator('.flow-group-toggle', { hasText: '准备' });
  await prepToggle.click();
  check((await flow.locator('.flow-node[hidden]').count()) === 0, '点组头应展开折叠组');
  await prepToggle.click();
  check((await flow.locator('.flow-node[hidden]').count()) === 3, '再点组头应折回');
  // 展开全部组做几何测量。
  for (let guard = 0; guard < 4; guard += 1) {
    const collapsed = flow.locator('.flow-group-toggle[aria-expanded="false"]');
    if ((await collapsed.count()) === 0) break;
    await collapsed.first().click();
  }
  check((await flow.locator('.flow-node[hidden]').count()) === 0, '几何测量前应展开全部组');

  const measurements = [];
  for (const width of [1440, 1024, 900, 869, 868, 800, 769, 768, 640, 600, 390, 360, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    const result = await flow.evaluate((element) => {
      const rect = (node) => {
        const box = node.getBoundingClientRect();
        return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
      };
      return {
        bounds: rect(element), containerWidth: element.parentElement.clientWidth,
        scrollWidth: element.scrollWidth, clientWidth: element.clientWidth,
        vertical: getComputedStyle(element).flexDirection === 'column',
        nodes: [...element.querySelectorAll('.flow-node')].map((node) => ({
          label: node.querySelector('.flow-label').textContent,
          dot: rect(node.querySelector('.flow-dot')),
          link: node.querySelector('.flow-link') ? rect(node.querySelector('.flow-link')) : null,
          done: node.querySelector('.flow-link')?.dataset.done,
        })),
        heads: [...element.querySelectorAll('.flow-group-head')].map((head) => ({
          title: head.querySelector('.flow-group-title').textContent,
          link: rect(head.querySelector('.flow-link-head')),
        })),
      };
    });
    const near = (a, b) => Math.abs(a - b) <= 1;
    check(result.nodes.length === 15, `${width}px 阶段丢失`);
    check(result.heads.length === 4, `${width}px 分组头丢失`);
    check(result.heads.map((h) => h.title).join(',') === '准备,证据,设计,验证', `${width}px 分组顺序错误`);
    // 纵向时间线是全局契约：15 阶段在 1440px 也排不下一排，横向版必然
    // 需要滚动（旧契约还要求宽屏可滚——那正是被否决的交互）。任何宽度
    // 都不得出现横向滚动。
    check(result.vertical === true, `${width}px 未使用纵向时间线`);
    check(result.scrollWidth <= result.clientWidth, `${width}px 出现横向滚动`);
    check(result.bounds.left >= 0 && result.bounds.right <= width + 1, `${width}px 链路超出页面`);
    check(result.nodes[0].label === '1. 初始化' && result.nodes[14].label === '15. 完成', '阶段序号或顺序错误');
    // 组边界：节点 2→3、4→5、9→10 之间隔着组头，连线由组头竖线桥接。
    const boundaryHead = { 2: 1, 4: 2, 9: 3 };
    for (let index = 0; index < 14; index += 1) {
      const { dot, link, done } = result.nodes[index];
      const next = result.nodes[index + 1].dot;
      check(link !== null, `${width}px 第 ${index + 1} 条连接缺失`);
      check(done === (index < 3 ? '1' : '0'), '连线错误地表示后续阶段已通过');
      check(near(dot.left, next.left) && next.top > dot.bottom, `${width}px 纵向顺序错误`);
      if (boundaryHead[index] !== undefined) {
        const head = result.heads[boundaryHead[index]].link;
        check(head.height > 0, `${width}px 组头连线缺失`);
        check(near(link.bottom, head.top) && near(head.bottom, next.top), `${width}px 跨组连线断开`);
        check(near((head.left + head.right) / 2, (dot.left + dot.right) / 2), '组头连线偏离节点中心');
      } else {
        check(near(link.top, dot.bottom) && near(link.bottom, next.top), `${width}px 纵向连线断开`);
        check(near((link.left + link.right) / 2, (dot.left + dot.right) / 2), '纵向连线偏离节点中心');
      }
    }
    check(result.nodes[14].link === null, '最后阶段后出现多余连线');
    measurements.push({ width, vertical: true, connections: 14 });
  }
  const gateDetails = page.locator('.flow-layout details');
  if (!await gateDetails.evaluate((element) => element.open)) {
    await page.getByText('查看门槛说明', { exact: true }).click();
  }
  await page.getByText('请补充论文材料', { exact: true }).waitFor();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  check(await flow.locator('.flow-node[data-state="blocked"]').count() === 1, '切换主题丢失阻断状态');
  check(stepRequests === 0, '布局检查发出了推进请求');
  return { passed: measurements.length, measurements, gateNote: 'passed', stepRequests, groups: 4 };
}
