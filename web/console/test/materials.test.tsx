import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { MaterialForm } from '../src/materials';
import { StageTaskList } from '../src/stage-details';
import type { StageTask } from '../src/types';

/** MaterialForm 现在要读文件限额（useQuery），SSR 必须包 Provider。 */
function renderForm(element: ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

const baseTask: StageTask = {
  external_task_id: 'task-paper',
  kind: 'analyze_paper',
  status: 'queued',
  attempt: 0,
  max_attempts: 3,
  started_at: null,
  ended_at: null,
  simulated: false,
  input: [],
  output: [],
};

describe('论文材料表单', () => {
  it('正文/摘要二选一，限额与脱敏文案可见', () => {
    const html = renderForm(<MaterialForm projectId="prj-1" runExternalId="run-1" />);
    expect(html).toContain('论文正文');
    expect(html).toContain('论文摘要');
    expect(html).toContain('提交材料');
    expect(html).toContain('200KB');
    expect(html).toContain('前 200 字预览');
  });

  it('提供文件提取入口：accept 白名单、大小限额、提取说明与粘贴兜底文案', () => {
    const html = renderForm(<MaterialForm projectId="prj-1" runExternalId="run-1" />);
    expect(html).toContain('或上传文件提取文本');
    expect(html).toContain('单文件最大');
    expect(html).toContain('accept=".pdf,.txt,.md,.csv,.json');
    expect(html).toContain('选择后自动填入上方文本框');
    expect(html).toContain('扫描件 PDF 请直接粘贴文本');
    expect(html).toContain('或在下方上传文件自动提取');
  });
});

describe('阶段详情的材料缺口', () => {
  it('缺口行给出「去提供」，正文存在后不再催摘要', () => {
    const missing = renderToStaticMarkup(
      <StageTaskList
        tasks={[
          {
            ...baseTask,
            input_checklist: [
              { need: 'paper_text', have: false, action: 'provide' },
              { need: 'paper_abstract', have: false, action: 'provide' },
            ],
          },
        ]}
        projectId="prj-1"
        externalRunId="run-1"
      />,
    );
    expect(missing).toContain('材料缺口');
    expect(missing).toContain('论文正文：缺失');
    expect(missing).toContain('去提供');

    const satisfied = renderToStaticMarkup(
      <StageTaskList
        tasks={[
          {
            ...baseTask,
            input_checklist: [
              { need: 'paper_text', have: true, action: null },
              { need: 'paper_abstract', have: false, action: null },
            ],
          },
        ]}
        projectId="prj-1"
        externalRunId="run-1"
      />,
    );
    expect(satisfied).toContain('论文正文：已提供');
    expect(satisfied).not.toContain('去提供');
  });

  it('没有项目上下文时不挂动作（只读渲染不冒充可写）', () => {
    const html = renderToStaticMarkup(
      <StageTaskList
        tasks={[
          {
            ...baseTask,
            input_checklist: [{ need: 'paper_text', have: false, action: 'provide' }],
          },
        ]}
      />,
    );
    expect(html).toContain('论文正文：缺失');
    expect(html).not.toContain('去提供');
  });
});