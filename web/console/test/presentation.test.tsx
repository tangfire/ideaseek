import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  BlockReasonCard,
  Chips,
  ExperimentResults,
  OutputChain,
  PaperCardList,
  Pipeline,
  RunControlBar,
  deriveNextAction,
  groupStateOf,
  resolveStageParam,
} from '../src/app';
import { StepPump } from '../src/panels';
import { StageTaskList } from '../src/stage-details';
import type { ProjectView, RunSummary, StageProgress, StageTask } from '../src/types';

describe('运行状态与阶段分离', () => {
  const run: RunSummary = { external_run_id: 'run', phase_tag: 'COMPLETED', stage_known: true, started_at: null, finished_at: null, status: 'succeeded' };
  it('完成只显示一个状态，其他阶段保持中性且不伪装为成功', () => {
    const complete = renderToStaticMarkup(<Chips run={run} />);
    expect(complete.match(/status-chip/g)).toHaveLength(1);
    const active = renderToStaticMarkup(<Chips run={{ ...run, phase_tag: 'PROTOCOL_REVIEW', status: 'running' }} />);
    expect(active).toContain('data-state="active"');
    expect(active).toContain('data-state="idle" title="PROTOCOL_REVIEW"');
    expect(active).toContain('阶段：协议评审');
  });
  it('额度只显示一个状态，公开摘要不补出不可见状态', () => {
    const quota = renderToStaticMarkup(<Chips run={{ ...run, phase_tag: 'PAPER_ANALYSIS', status: 'QUOTA_EXHAUSTED' }} />);
    expect(quota.match(/data-state="quota"/g)).toHaveLength(1);
    const publicRun = renderToStaticMarkup(<Chips run={{ ...run, status: undefined }} />);
    expect(publicRun).not.toContain('data-state="ok"');
    expect(publicRun).toContain('阶段：完成');
  });
});

describe('实验结果真实性', () => {
  it('模拟结果不显示指标、实验规模或支持结论', () => {
    const html = renderToStaticMarkup(<ExperimentResults experiments={[{
      external_spec_id: 'experiment-demo', idea_id: 'idea-demo', scale: 'standard',
      status: 'simulated', metrics: { accuracy: 0.9876 }, verdict: 'supported',
    }]} />);
    expect(html).toContain('模拟演示');
    expect(html).not.toContain('0.9876');
    expect(html).not.toContain('有证据支持');
    expect(html).not.toContain('>标准<');
  });

  it('真实实验保留指标，未记录的规模不会补成标准', () => {
    const html = renderToStaticMarkup(<ExperimentResults experiments={[{
      external_spec_id: 'experiment-real', idea_id: 'idea-real', scale: null,
      status: 'completed', metrics: { accuracy: 0.8123 },
    }]} />);
    expect(html).toContain('0.8123');
    expect(html).not.toContain('>标准<');
  });
});

describe('实验执行详情', () => {
  it('任务记录与归属事件展开可见，模拟边界照旧声明', () => {
    const html = renderToStaticMarkup(<ExperimentResults experiments={[{
      external_spec_id: 'experiment-exp-1', idea_id: 'idea-1', scale: null,
      status: 'simulated',
      execution: {
        external_task_id: 'task-exp-1', status: 'succeeded', attempt: 1, max_attempts: 3,
        started_at: '2026-11-29T00:00:00.000Z', ended_at: '2026-11-29T00:00:12.000Z', error_summary: null,
      },
      events: [{ ts: '2026-11-29T00:00:01.000Z', type: 'experiment_started', summary: '开始执行 exp-1', level: 'info' }],
    }]} />);
    expect(html).toContain('执行详情');
    expect(html).toContain('task-exp-1');
    expect(html).toContain('第 1 次');
    expect(html).toContain('上限 3');
    expect(html).toContain('12.0 秒');
    expect(html).toContain('开始执行 exp-1');
    expect(html).toContain('模拟执行');
    expect(html).toContain('未运行真实代码');
  });

  it('没有执行记录时不渲染空的执行详情块', () => {
    const html = renderToStaticMarkup(<ExperimentResults experiments={[{
      external_spec_id: 'experiment-bare', idea_id: null, scale: null, status: 'completed',
    }]} />);
    expect(html).not.toContain('执行详情');
  });
});

it('无来源的旧论文明确待核验，不显示已解析', () => {
  const html = renderToStaticMarkup(<PaperCardList papers={[{
    external_paper_id: 'old', title: '旧论文', parse_status: 'input_unverified',
  }]} />);
  expect(html).toContain('材料来源待核验');
  expect(html).not.toContain('已解析');
});

it('有输入来源的成功论文仍显示已解析，失败论文保持失败', () => {
  const html = renderToStaticMarkup(<PaperCardList papers={[
    { external_paper_id: 'valid', title: '有材料的论文', parse_status: 'succeeded' },
    { external_paper_id: 'failed', title: '失败论文', parse_status: 'failed' },
  ]} />);
  expect(html).toContain('已解析');
  expect(html).toContain('>失败<');
  expect(html).not.toContain('材料来源待核验');
});

describe('运行控制说明', () => {
  it('新运行显示开始，并说明页面和暂停的影响', () => {
    const html = renderToStaticMarkup(<StepPump projectId="project" externalRunId="run" notStarted />);
    expect(html).toContain('开始运行');
    expect(html).toContain('尚未开始');
    expect(html).toContain('离开项目、刷新或关闭页面后停止推进');
    expect(html).toContain('已发出的步骤仍可能在云端完成，并保留结果');
  });

  it('已有运行等待手动继续', () => {
    const html = renderToStaticMarkup(<StepPump projectId="project" externalRunId="run" notStarted={false} />);
    expect(html).toContain('继续运行');
    expect(html).toContain('等待继续');
    expect(html).not.toContain('开始运行');
  });

  it('已完成运行不再提供开始或继续按钮', () => {
    const html = renderToStaticMarkup(<StepPump projectId="project" externalRunId="run" notStarted={false} completed />);
    expect(html).toContain('研究流程已完成');
    expect(html).not.toContain('<button');
  });
});

describe('阶段任务详情', () => {
  const task: StageTask = {
    external_task_id: 'stage-task', kind: 'analyze_paper', status: 'succeeded', attempt: 1,
    max_attempts: 3, started_at: null, ended_at: null, simulated: false,
    input: [{ label: '论文摘要', value: '<script>材料</script>', truncated: true }],
    output: [{ label: '结论记录', value: [{ 内容: '已保存结论', 置信度: 'high' }], truncated: false }],
  };

  it('展示已保存输入与嵌套产出，转义内容并说明截断', () => {
    const html = renderToStaticMarkup(<StageTaskList tasks={[task]} />);
    expect(html).toContain('论文摘要');
    expect(html).toContain('&lt;script&gt;材料&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('已保存结论');
    expect(html).toContain('仅展示部分记录');
    expect(html).toContain('尚未保存完整快照');
  });

  it('模拟或输入未核验时，前端也禁止把载荷呈现为真实产出', () => {
    for (const patch of [{ simulated: true, status: 'simulated' }, { status: 'input_unverified' }]) {
      const html = renderToStaticMarkup(<StageTaskList tasks={[{ ...task, ...patch, output: [{ label: '指标', value: 0.9997, truncated: false }] }]} />);
      expect(html).not.toContain('0.9997');
      expect(html).not.toContain('已完成 · 已尝试');
    }
  });

  it('空阶段与缺少任务输入、产出分别说明，不显示成功结果', () => {
    expect(renderToStaticMarkup(<StageTaskList tasks={[]} />)).toContain('此阶段尚无任务记录');
    const html = renderToStaticMarkup(<StageTaskList tasks={[{ ...task, status: 'queued', input: [], output: [] }]} />);
    expect(html).toContain('未记录可展示的任务输入');
    expect(html).toContain('未记录可展示的任务产出');
    expect(html).not.toContain('已完成');
  });
});

describe('产出来源关联', () => {
  const view: ProjectView = {
    ok: true, generated_at: '2026-11-25T00:00:00Z', visibility: 'private', projection_level: 'full',
    project: { external_id: 'test', title: '项目', question: null, last_sync_at: null },
    runs: [], stages: [], events: [], unsynced: null,
    papers: [{ external_paper_id: 'paper/中文#', title: '来源论文', parse_status: 'succeeded' }],
    ideas: [{ external_idea_id: 'idea-one', title: '关联想法', status: 'proposed', hypothesis_disclosure: 'withheld', version: 1,
      paper_sources: [{ reference_id: 'source-one', paper_id: 'paper/中文#', title: '来源论文', status: 'linked' }] }],
    experiments: [{ external_spec_id: 'experiment-one', idea_id: 'idea-one', scale: null, status: 'simulated', metrics: { accuracy: 0.9997 } }],
  };

  it('论文、想法与实验包含双向查看入口，不再用全局箭头暗示全部关联', () => {
    const html = renderToStaticMarkup(<OutputChain view={view} />);
    expect(html).toContain('引用此论文的想法');
    expect(html).toContain('来源论文');
    expect(html).toContain('关联实验');
    expect(html).toContain('实验对象');
    expect(html).toContain('experiment-one（模拟演示）');
    expect(html).toContain('output-paper-paper%2F%E4%B8%AD%E6%96%87%23');
    expect(html).not.toContain('chain-arrow');
    expect(html).not.toContain('0.9997');
  });

  it('缺失、歧义、未核验及未记录的来源有明确说明，不制造来源入口', () => {
    const html = renderToStaticMarkup(<OutputChain view={{ ...view,
      ideas: [
        { ...view.ideas![0]!, external_idea_id: 'unknown', paper_sources: null },
        { ...view.ideas![0]!, external_idea_id: 'empty', paper_sources: [] },
        { ...view.ideas![0]!, external_idea_id: 'bad', paper_sources: [
          { reference_id: 'missing', paper_id: null, title: null, status: 'missing' },
          { reference_id: 'ambiguous', paper_id: null, title: null, status: 'ambiguous' },
          { reference_id: 'unverified', paper_id: 'paper/中文#', title: '来源论文', status: 'unverified' },
        ] },
      ],
      experiments: [{ ...view.experiments![0]!, idea_id: null }, { ...view.experiments![0]!, external_spec_id: 'orphan', idea_id: 'foreign' }],
    }} />);
    expect(html).toContain('未记录可核验的来源论文编号');
    expect(html).toContain('记录中未关联来源论文');
    expect(html).toContain('当前运行未找到来源论文');
    expect(html).toContain('编号对应多个记录');
    expect(html).toContain('材料或分析状态待核验');
    expect(html).toContain('未记录关联想法编号');
    expect(html).toContain('当前运行未找到关联想法');
  });
});


describe('常驻控制条（P0：状态与主操作同处一页签下）', () => {
  const stages = [
    { stage: 'INIT', state: 'passed', stage_known: true, gate_note: null, blocker_code: null },
    { stage: 'INPUT_READY', state: 'passed', stage_known: true, gate_note: null, blocker_code: null },
    { stage: 'CALIBRATING', state: 'pending', stage_known: true, gate_note: null, blocker_code: null },
  ];
  const view = { stages } as unknown as ProjectView;
  const run = (over: Partial<RunSummary> = {}): RunSummary => ({
    external_run_id: 'run-bar', phase_tag: 'CALIBRATING', stage_known: true,
    started_at: null, finished_at: null, status: 'running', ...over,
  });

  it('可写运行：主推进控件、阶段进度、连接状态同条渲染', () => {
    const html = renderToStaticMarkup(
      <RunControlBar view={view} latest={run()} canWrite transport="websocket" projectId="p1" onProgress={() => undefined} />,
    );
    expect(html).toContain('继续运行');            // running 态的主推进按钮
    expect(html).toContain('阶段 2/3 已通过');
    expect(html).toContain('自动接收更新');        // 连接状态从 meta 移入控制条
    expect(html).toContain('run-bar');            // sticky 条结构
    expect(html).toContain('推进方式说明');        // 说明收进折叠区
  });

  it('只读访问给逐字说明且不给推进按钮', () => {
    const html = renderToStaticMarkup(
      <RunControlBar view={view} latest={run()} canWrite={false} transport="polling" projectId="p1" onProgress={() => undefined} />,
    );
    expect(html).toContain('当前为只读访问，运行操作由项目所有者执行。');
    expect(html).not.toContain('开始运行');
    expect(html).not.toContain('继续运行');
    expect(html).toContain('每 15 秒检查更新');
  });

  it('尚无运行时给说明而不是空条', () => {
    const html = renderToStaticMarkup(
      <RunControlBar view={view} latest={undefined} canWrite transport="connecting" projectId="p1" onProgress={() => undefined} />,
    );
    expect(html).toContain('云端还没有这个项目的运行');
    expect(html).not.toContain('开始运行');
  });

  it('阻断一句话进控制条（带完整 title）', () => {
    const html = renderToStaticMarkup(
      <RunControlBar
        view={view}
        latest={run({ status: 'BLOCKED', block_reason: '论文材料缺失，需要补充正文或摘要后才能继续分析' })}
        canWrite
        transport="websocket"
        projectId="p1"
        onProgress={() => undefined}
      />,
    );
    expect(html).toContain('论文材料缺失');
    expect(html).toContain('title="论文材料缺失，需要补充正文或摘要后才能继续分析"');
  });
});

describe('完成态链路折叠（P0：历史不是状态）', () => {
  const stages = [
    { stage: 'INIT', state: 'passed', stage_known: true, gate_note: null, blocker_code: null },
    { stage: 'INPUT_READY', state: 'passed', stage_known: true, gate_note: null, blocker_code: null },
    { stage: 'CALIBRATING', state: 'pending', stage_known: true, gate_note: null, blocker_code: null },
  ];

  it('完成态折叠为一行摘要，明细仍在 DOM（默认收起）', () => {
    const html = renderToStaticMarkup(
      <Pipeline stages={stages} projectId="p1" inspectable={false} completed durationText="1 min 30 s" />,
    );
    expect(html).toContain('研究流程已完成');
    expect(html).toContain('2/3 阶段已通过');
    expect(html).toContain('耗时 1 min 30 s');
    expect(html).toContain('查看阶段明细');
    // 15 节点与图例仍在 DOM，只是藏在 details 里（不删数据，只换默认姿态）
    expect(html).toContain('阶段标记：');
    expect((html.match(/flow-node/g) ?? []).length).toBe(15);
  });

  it('进行中保持完整列表，不给折叠入口', () => {
    const html = renderToStaticMarkup(
      <Pipeline stages={stages} projectId="p1" inspectable={false} />,
    );
    expect(html).not.toContain('查看阶段明细');
    expect((html.match(/flow-node/g) ?? []).length).toBe(15);
    expect(html).toContain('阶段标记：');
  });
});

describe('阻断卡 next 直达（P0：建议要能点）', () => {
  const base = (over: Partial<RunSummary>): RunSummary => ({
    external_run_id: 'run-block', phase_tag: 'PROTOCOL_REVIEW', stage_known: true,
    started_at: null, finished_at: null, status: 'BLOCKED', ...over,
  });

  it('协议评审给「去审批」直达按钮，next 文案保持原样', () => {
    const html = renderToStaticMarkup(
      <BlockReasonCard run={base({ status: 'PROTOCOL_REVIEW', block_reason: '等待协议确认' })} projectId="p1" />,
    );
    expect(html).toContain('在审批信箱中确认协议');   // 建议文案不变（浏览器验收按整句等待）
    expect(html).toContain('去审批');
    // 按钮点击目标由 onNavigatePath 承担；映射本身（kind→页签/小节）是纯函数，直接断言。
    expect(deriveNextAction('PROTOCOL_REVIEW')).toEqual({ label: '去审批', tab: '审计', section: 'approvals' });
  });

  it('已有内联表单时不给第二个按钮（补材料/配模型）', () => {
    const supply = renderToStaticMarkup(
      <BlockReasonCard
        run={base({ status: 'USER_INPUT_REQUIRED', block_reason: '缺论文正文', block_detail: { kind: 'USER_INPUT_REQUIRED', message: '缺论文正文', can_supply: true } })}
        projectId="p1"
      />,
    );
    expect(supply).toContain('补充论文');            // 内联按钮在
    expect(supply).not.toContain('去补充材料');       // 不重复给入口

    const auth = renderToStaticMarkup(
      <BlockReasonCard
        run={base({ status: 'AUTH_REQUIRED', block_reason: '缺凭据', block_detail: { kind: 'AUTH_REQUIRED', message: '缺凭据', can_configure: true } })}
        projectId="p1"
      />,
    );
    expect(auth).toContain('配置模型服务凭据后继续运行');
    expect(auth).not.toContain('配置模型 →');       // 内联配置即动作
  });

  it('额度耗尽给「查看成本」直达', () => {
    const html = renderToStaticMarkup(
      <BlockReasonCard
        run={base({ status: 'QUOTA_EXHAUSTED', block_reason: '额度用尽', block_detail: { kind: 'QUOTA_EXHAUSTED', message: '额度用尽' } })}
        projectId="p1"
      />,
    );
    expect(html).toContain('查看成本');
    expect(deriveNextAction('QUOTA_EXHAUSTED')).toEqual({ label: '查看成本', tab: '审计', section: 'cost' });
  });
});

describe('四阶段分组（P1：完成的历史折叠成一行）', () => {
  const row = (stage: string, state: string, over: Partial<StageProgress> = {}): StageProgress => ({
    stage, state, stage_known: true, gate_note: null, blocker_code: null, ...over,
  });
  const render = (stages: StageProgress[]): string =>
    renderToStaticMarkup(<Pipeline stages={stages} projectId="p1" inspectable={false} />);

  it('四个组头按规范顺序渲染，聚合状态取最高优先级', () => {
    const html = render([
      row('INIT', 'passed'), row('INPUT_READY', 'passed'), row('CALIBRATING', 'passed'),
      row('DATA_READY', 'failed'),
    ]);
    expect((html.match(/class="flow-group-head"/g) ?? [])).toHaveLength(4);
    let prev = -1;
    for (const seg of ['准备', '证据', '设计', '验证']) {
      const at = html.indexOf(`flow-group-title">${seg}<`);
      expect(at).toBeGreaterThan(prev);
      prev = at;
    }
    // 证据组含 failed → fail 胜出；准备组全过 → ok。
    expect(html).toContain('<li class="flow-group-head" data-state="fail">');
    expect(html).toContain('<li class="flow-group-head" data-state="ok">');
    expect(html).toContain('通过 3/3');
  });

  it('全通过组默认折叠：节点 hidden、组头 aria-expanded=false；未通过组展开', () => {
    // 只给准备组三行 passed；其余组无行 → idle → 展开。
    const html = render([row('INIT', 'passed'), row('INPUT_READY', 'passed'), row('CALIBRATING', 'passed')]);
    expect((html.match(/aria-expanded="false"/g) ?? [])).toHaveLength(1);
    expect((html.match(/aria-expanded="true"/g) ?? [])).toHaveLength(3);
    expect((html.match(/data-state="ok" hidden/g) ?? [])).toHaveLength(3);
    // 节点仍留在 DOM（只是 hidden），序号不丢。
    expect((html.match(/class="flow-node"/g) ?? [])).toHaveLength(15);
  });

  it('含 active 的组默认展开', () => {
    const html = render([
      row('INIT', 'passed'), row('INPUT_READY', 'passed'), row('CALIBRATING', 'active'),
    ]);
    expect(html).toContain('<li class="flow-group-head" data-state="active">');
    expect(html).not.toContain('aria-expanded="false"');
    expect(html).not.toContain('hidden=""');
  });

  it('stage_known=false 的未上报行（state=pending→idle）不把组判成全通过', () => {
    const html = render([
      row('INIT', 'pending', { stage_known: false }),
      row('INPUT_READY', 'passed'),
      row('CALIBRATING', 'passed'),
    ]);
    expect(html).not.toContain('aria-expanded="false"');
    expect(html).not.toContain('hidden=""');
  });

  it('groupStateOf：fail>blocked>quota>active，全 ok 才 ok，空与混合为 idle', () => {
    expect(groupStateOf(['ok', 'ok'])).toBe('ok');
    expect(groupStateOf(['ok', 'idle'])).toBe('idle');
    expect(groupStateOf(['fail', 'blocked', 'quota', 'active'])).toBe('fail');
    expect(groupStateOf(['blocked', 'quota', 'active'])).toBe('blocked');
    expect(groupStateOf(['quota', 'active'])).toBe('quota');
    expect(groupStateOf(['active', 'ok'])).toBe('active');
    expect(groupStateOf([])).toBe('idle');
  });
});

describe('阶段详情抽屉（P1）', () => {
  it('未选中阶段时不渲染任何 dialog', () => {
    const html = renderToStaticMarkup(
      <Pipeline stages={[]} projectId="p1" inspectable externalRunId="run-1" />,
    );
    expect(html).not.toContain('role="dialog"');
  });

  it('受控 selected 打开抽屉：dialog、aria-modal、标题与 StageDetails 内容', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['stage', 'p1', 'run-1', 'PAPER_ANALYSIS'], {
      ok: true, external_run_id: 'run-1', stage: 'PAPER_ANALYSIS', tasks: [], truncated: false,
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Pipeline
          stages={[]}
          projectId="p1"
          inspectable
          externalRunId="run-1"
          selected="PAPER_ANALYSIS"
          onSelect={() => undefined}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="论文分析"');
    expect(html).toContain('关闭详情');
    expect(html).toContain('阶段详情');   // StageDetails 内容进了抽屉
    expect(html).toContain('尚未上报此阶段状态。');
  });

  it('resolveStageParam 校验深链：未知阶段与空值回落 null', () => {
    expect(resolveStageParam('COMPLETED')).toBe('COMPLETED');
    expect(resolveStageParam('PAPER_ANALYSIS')).toBe('PAPER_ANALYSIS');
    expect(resolveStageParam('FOO')).toBeNull();
    expect(resolveStageParam('')).toBeNull();
    expect(resolveStageParam(null)).toBeNull();
  });
});

describe('首跑凭据预告（走查修复）', () => {
  const view = {
    stages: [{ stage: 'INIT', state: 'passed', stage_known: true, gate_note: null, blocker_code: null }],
  } as unknown as ProjectView;
  const base = {
    view,
    canWrite: true,
    transport: 'websocket' as const,
    projectId: 'p1',
    onProgress: () => undefined,
  };
  const latest = { external_run_id: 'r1', phase_tag: 'INIT', stage_known: true, started_at: null, finished_at: null, status: 'created' };

  it('确认未配置才提示，且带跳设置动作', () => {
    const html = renderToStaticMarkup(
      <RunControlBar {...base} latest={latest} llmConfigured={false} onOpenSettings={() => undefined} />,
    );
    expect(html).toContain('模型凭据未配置');
    expect(html).toContain('去配置');
    expect(html).toContain('button'); // 可点 chip
  });

  it('已配置 / 加载中（undefined）/ 完成态都不提示', () => {
    const configured = renderToStaticMarkup(<RunControlBar {...base} latest={latest} llmConfigured />);
    expect(configured).not.toContain('模型凭据未配置');
    const unknown = renderToStaticMarkup(<RunControlBar {...base} latest={latest} />);
    expect(unknown).not.toContain('模型凭据未配置');
    const done = renderToStaticMarkup(
      <RunControlBar {...base} latest={{ ...latest, phase_tag: 'COMPLETED', status: 'succeeded' }} llmConfigured={false} />,
    );
    expect(done).not.toContain('模型凭据未配置');
  });
});
