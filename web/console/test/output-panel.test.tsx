import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { OutputPanel } from '../src/output-panel';
import { defaultPanelOpen } from '../src/app';
import type { EventRow } from '../src/types';

const event = (over: Partial<EventRow> = {}): EventRow => ({
  seq: 1,
  ts: '2026-12-07T10:00:00Z',
  phase_tag: 'INIT',
  type: 'run_created',
  summary: '运行创建',
  truncated: false,
  level: 'info',
  gap_before: 0,
  ...over,
});

const render = (over: Partial<Parameters<typeof OutputPanel>[0]> = {}): string =>
  renderToStaticMarkup(
    <OutputPanel
      events={[event()]}
      lastSyncAt="2026-12-07T09:59:00Z"
      open
      onToggle={() => undefined}
      latestRunId="run-1"
      onOpenHistory={() => undefined}
      {...over}
    />,
  );

describe('输出面板默认开合（P3）', () => {
  it('终态运行默认折叠', () => {
    expect(defaultPanelOpen([event()], 'succeeded')).toBe(false);
    expect(defaultPanelOpen([event()], 'FAILED')).toBe(false);
    expect(defaultPanelOpen([event()], 'CANCELED')).toBe(false);
  });

  it('运行中且有事件默认展开', () => {
    expect(defaultPanelOpen([event()], 'running')).toBe(true);
    expect(defaultPanelOpen([event()], 'BLOCKED')).toBe(true);
    expect(defaultPanelOpen([event()], 'PROTOCOL_REVIEW')).toBe(true);
  });

  it('运行中无事件默认折叠', () => {
    expect(defaultPanelOpen([], 'running')).toBe(false);
  });

  it('状态缺失或事件为空默认折叠', () => {
    expect(defaultPanelOpen([event()], undefined)).toBe(false);
    expect(defaultPanelOpen([], undefined)).toBe(false);
    expect(defaultPanelOpen([], 'succeeded')).toBe(false);
  });
});

describe('输出面板渲染', () => {
  it('展开时渲染头部计数与同步时效说明', () => {
    const html = render({ events: [event({ seq: 7 }), event({ seq: 8 })] });
    expect(html).toContain('运行输出');
    expect(html).toContain('2 条 · 最新 #8');
    expect(html).toContain('的一批同步');
    expect(html).toContain('在运行面查看完整历史');
    expect(html).toContain('aria-expanded="true"');
  });

  it('行渲染时间类型标签与摘要', () => {
    const html = render({ events: [event({ type: 'task_started', summary: '论文分析开始' })] });
    expect(html).toContain('output-line-time');
    expect(html).toContain('任务开始');
    expect(html).toContain('论文分析开始');
  });

  it('缺口与截断标记可见', () => {
    const html = render({
      events: [event({ gap_before: 3, truncated: true, summary: '被截断的摘要' })],
    });
    expect(html).toContain('3 条事件未同步');
    expect(html).toContain('…（已截断）');
  });

  it('折叠时渲染最新事件行且 aria-expanded 为 false', () => {
    const html = render({
      open: false,
      events: [event({ seq: 1, summary: '第一条' }), event({ seq: 2, summary: '最新一条' })],
    });
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('最新一条');
    expect(html).not.toContain('第一条');
    expect(html).not.toContain('output-panel-body');
  });

  it('无事件折叠栏显示暂无事件', () => {
    const html = render({ open: false, events: [] });
    expect(html).toContain('暂无事件');
  });

  it('未传运行ID返回空串', () => {
    expect(render({ latestRunId: undefined })).toBe('');
  });
});
