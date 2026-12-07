
import { useEffect, useRef, useState, type ReactElement } from 'react';
import type { EventRow } from './types';

/**
 * 运行输出底部面板（P3/IDE 式工作台）：项目页常驻的日志 tail。
 * 依赖纪律：app.tsx → 本文件单向；事件类型映射与 ago 助手随面板迁入，
 * app 侧经 import 继续使用（调用点零改动）。
 */

/**
 * 事件类型中文化——类型名是后端契约（英文 snake_case），展示层翻成中文，
 * 未知类型原样显示（宁可露英文也不编造含义）。与 PHASE_LABEL 一样只做映射。
 */
export const EVENT_TYPE_LABEL: Record<string, string> = {
  run_created: '运行已创建',
  run_completed: '运行完成',
  run_failed: '运行失败',
  run_blocked: '运行受阻',
  run_paused: '运行暂停',
  run_resumed: '运行恢复',
  run_canceled: '运行取消',
  task_enqueued: '任务入队',
  task_started: '任务开始',
  task_leased: '任务已认领',
  task_succeeded: '任务完成',
  task_failed: '任务失败',
  task_blocked: '任务受阻',
  task_canceled: '任务取消',
  task_reclaimed: '任务回收',
  task_result: '任务结果',
  task_commit_interrupted: '提交中断',
  task_commit_resumed: '提交恢复',
  model_usage: '模型用量',
  harness_tool_call: '工具调用',
  agent_message: '助手消息',
  agent_turn: '编码回合',
  experiment_progress: '实验进度',
  experiment_plan: '实验计划',
  experiment_bridge: '实验桥接',
  decision: '决策',
  input_drift: '输入漂移',
  recovery: '恢复',
  review: '评审',
  feedback: '反馈',
  consolidation: '知识合并',
  research_sync: '研究同步',
  artifact_committed: '产出已提交',
  claim_audit: '结论审计',
  evidence_verdict: '证据判定',
  novelty_verdict: '新颖性判定',
  integrity_forensics: '完整性检查',
  idea_candidates: '候选想法',
  idea_discuss: '想法讨论',
  idea_improve: '想法改进',
  mechanism_analysis: '机制分析',
  ablation_plan: '消融计划',
  dataset_discovery: '数据集发现',
  dataset_linked: '数据集关联',
  paper_plan: '论文计划',
  paper_write: '论文撰写',
  paper_compile: '论文编译',
  paper_figure: '论文插图',
  figure_render: '图形渲染',
  diagram_render: '图表渲染',
  // 云端引擎写入的阶段/任务事件（web/functions）。
  project_created: '项目已创建',
  project_create: '项目创建',
  phase_entered: '进入阶段',
  phase_advanced: '推进阶段',
  run_start: '运行开始',
  run_cancel: '运行取消',
  task_completed: '任务完成',
  calibrated: '校准完成',
  paper_analyzed: '论文分析完成',
  data_prepared: '数据准备完成',
  protocol_proposed: '协议已提出',
  comparisons_discovered: '发现对比方法',
  comparison_reproduced: '复现对比方法',
  baseline_validated: '基线已验证',
  idea_generated: '生成想法',
  ideas_screened: '筛选想法完成',
  experiment_completed: '实验完成',
  quota_exhausted: '额度耗尽',
};

export function ago(iso: string | null): string {
  if (!iso) return '从未';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '未知';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

function eventTime(ts: string): string {
  return new Date(ts).toLocaleTimeString();
}

function clipSummary(summary: string, max = 80): string {
  return summary.length > max ? `${summary.slice(0, max)}…` : summary;
}

/**
 * 底部输出面板：折叠=一行最新事件（瞄一眼），展开=滚动 tail。
 * 贴底跟随：刚打开或距底 ≤48px 才自动滚；用户上滚后不抢位置，
 * 只出「跳到最新」胶囊。行不加 data-kbd-row——日志为读而生，
 * j/k 列表保持可预期。
 */
export function OutputPanel({
  events,
  lastSyncAt,
  open,
  onToggle,
  latestRunId,
  onOpenHistory,
}: {
  events: EventRow[];
  lastSyncAt: string | null;
  open: boolean;
  onToggle: (next: boolean) => void;
  latestRunId: string | undefined;
  onOpenHistory: () => void;
}): ReactElement | null {
  const bodyRef = useRef<HTMLDivElement>(null);
  const openedRef = useRef(false);
  const [pending, setPending] = useState(0);

  useEffect(() => {
    if (!open) {
      openedRef.current = false;
      setPending(0);
      return;
    }
    const body = bodyRef.current;
    if (!body) return;
    const distance = body.scrollHeight - body.scrollTop - body.clientHeight;
    if (!openedRef.current || distance <= 48) {
      body.scrollTop = body.scrollHeight;
      openedRef.current = true;
      setPending(0);
    } else {
      setPending((count) => count + 1);
    }
  }, [events, open]);

  if (latestRunId === undefined) return null;
  const last = events[events.length - 1];
  const jumpToBottom = () => {
    const body = bodyRef.current;
    if (body) body.scrollTop = body.scrollHeight;
    setPending(0);
  };
  return (
    <div className="output-panel">
      <div className="output-panel-head">
        <button
          type="button"
          className="output-panel-toggle"
          aria-expanded={open}
          onClick={() => onToggle(!open)}
        >
          <span aria-hidden>{open ? '▾' : '▸'}</span>
          <strong className="output-panel-title">运行输出</strong>
        </button>
        {last ? (
          <span className="output-panel-count">
            {events.length} 条 · 最新 #{last.seq}
          </span>
        ) : null}
        <span className="output-panel-note muted">数据来自 {ago(lastSyncAt)}的一批同步</span>
        <button type="button" className="output-panel-link" onClick={onOpenHistory}>
          在运行面查看完整历史
        </button>
      </div>
      {open ? (
        <div className="output-panel-body" ref={bodyRef}>
          {events.length === 0 ? (
            <p className="output-panel-empty muted">尚无事件记录。</p>
          ) : (
            events.map((event) => (
              <div className="output-line" key={event.seq}>
                <span className="output-line-time">{eventTime(event.ts)}</span>
                <span className="output-line-type">{EVENT_TYPE_LABEL[event.type] ?? event.type}</span>
                <span className="output-line-summary">{event.summary}</span>
                {event.gap_before > 0 ? (
                  <span className="status-chip output-gap" data-state="fail">
                    {event.gap_before} 条事件未同步
                  </span>
                ) : null}
                {event.truncated ? (
                  <span className="muted" title="摘要被截断至 400 字符">
                    …（已截断）
                  </span>
                ) : null}
              </div>
            ))
          )}
          {pending > 0 ? (
            <button type="button" className="output-jump" onClick={jumpToBottom}>
              有新事件 · 跳到最新
            </button>
          ) : null}
        </div>
      ) : (
        <div className="output-panel-bar">
          {last ? (
            <>
              <span className="output-line-time">{eventTime(last.ts)}</span>
              <span className="output-line-type">
                {EVENT_TYPE_LABEL[last.type] ?? last.type}
              </span>
              <span className="output-line-summary">{clipSummary(last.summary)}</span>
            </>
          ) : (
            <span className="muted">暂无事件</span>
          )}
        </div>
      )}
    </div>
  );
}
