import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildQueue } from '../src/app';
import { PendingQueue } from '../src/pending-queue';
import type { ApprovalRequest, ProjectIndexEntry, RunSummary } from '../src/types';

const project = (id: string, title: string, run: RunSummary | null): ProjectIndexEntry => ({
  external_id: id,
  title,
  visibility: 'private',
  last_sync_at: null,
  latest_run: run,
});

const run = (over: Partial<RunSummary> = {}): RunSummary => ({
  external_run_id: 'run-1',
  phase_tag: 'CALIBRATING',
  stage_known: true,
  started_at: null,
  finished_at: null,
  status: 'blocked',
  ...over,
});

const approval = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: 'ap-1',
  project_external_id: 'prj-a',
  run_external_id: 'run-1',
  external_approval_id: 'ext-ap-1',
  kind: 'protocol',
  summary: '确认实验协议',
  options: null,
  payload_hash: null,
  status: 'pending',
  created_at: '2026-12-06T00:00:00Z',
  resolved_at: null,
  ...over,
});

describe('待处理队列（P1：跨项目"要我做什么"）', () => {
  it('空输入与全健康项目都不出队（节隐藏）', () => {
    expect(buildQueue([], [])).toEqual([]);
    expect(
      buildQueue(
        [
          project('p-ok', '健康的', run({ status: 'succeeded' })),
          project('p-none', '没运行的', null),
        ],
        [],
      ),
    ).toEqual([]);
    const html = renderToStaticMarkup(<PendingQueue items={[]} />);
    expect(html).toBe('');
  });

  it('阻断运行入队，按 block_reason 映射直达页签', () => {
    const items = buildQueue(
      [
        project('p-mat', '缺材料的', run({ block_reason: 'paper_input_required' })),
        project('p-review', '等审批的', run({ status: 'PROTOCOL_REVIEW' })),
        project('p-bare', '光阻断的', run({ status: 'BLOCKED' })),
      ],
      [],
    );
    expect(items).toHaveLength(3);
    expect(items[0]!.path).toBe('/p/p-mat?tab=' + encodeURIComponent('材料与成果'));
    expect(items[0]!.detail).toBe('待补充论文材料');
    expect(items[1]!.path).toBe(
      '/p/p-review?tab=' + encodeURIComponent('审计') + '&section=approvals',
    );
    expect(items[2]!.path).toBe('/p/p-bare?tab=' + encodeURIComponent('概览'));
    expect(items[2]!.detail).toBe('等待处理');
  });

  it('L2 项目（无 status/block_reason）与终态、运行中不入队', () => {
    const items = buildQueue(
      [
        project('p-l2', 'L2 公开页', run({ status: undefined })),
        project('p-done', '已结束', run({ status: 'succeeded' })),
        project('p-run', '运行中', run({ status: 'RUNNING' })),
        project('p-queue', '排队中', run({ status: 'QUEUED' })),
      ],
      [],
    );
    expect(items).toEqual([]);
  });

  it('pending 审批入队；resolved 与缺项目标识的审批不入队', () => {
    const items = buildQueue(
      [],
      [
        approval(),
        approval({ id: 'ap-2', status: 'resolved' }),
        approval({ id: 'ap-3', project_external_id: undefined }),
      ],
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe('approval');
    expect(items[0]!.path).toBe(
      '/p/prj-a?tab=' + encodeURIComponent('审计') + '&section=approvals',
    );
    expect(items[0]!.title).toBe('确认实验协议');
    expect(items[0]!.detail).toBe('协议 · 待确认');
  });

  it('渲染为可点条目，href 只带路径（hash 里不放 query）', () => {
    const items = buildQueue(
      [project('p-mat', '缺材料的', run({ block_reason: 'paper_input_required' }))],
      [approval()],
    );
    const html = renderToStaticMarkup(<PendingQueue items={items} />);
    expect((html.match(/queue-item"/g) ?? [])).toHaveLength(2);
    expect(html).toContain('href="#/p/p-mat"');
    expect(html).toContain('href="#/p/prj-a"');
    expect(html).not.toContain('href="#/p/p-mat?');
    expect(html).toContain('缺材料的');
    expect(html).toContain('确认实验协议');
  });
});
