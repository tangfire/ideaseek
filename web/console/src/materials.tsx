import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { mutateJson, requestJson } from './api';

const APP = '/functions/v1/app';

const KIND_LABEL: Record<string, string> = {
  paper_text: '论文正文',
  paper_abstract: '论文摘要',
};

const STATUS_LABEL: Record<string, string> = {
  pending: '待用于分析',
  consumed: '已用于分析',
  superseded: '已删除',
};

export interface MaterialCard {
  external_material_id: string;
  kind: string;
  title: string | null;
  content_bytes: number;
  status: string;
  consumed_task_id: string | null;
  created_at: string;
  content_preview?: string;
}

interface MaterialsView {
  ok: true;
  materials: MaterialCard[];
  truncated: boolean;
}

/**
 * 论文材料登记（F1）：正文或摘要二选一，登记后自动回填当前阻断的分析任务。
 * 正文只进云端材料表与任务 payload，视图只回前 200 字预览（Owner）。
 */
export function MaterialForm({
  projectId,
  runExternalId,
  onSupplied,
}: {
  projectId: string;
  runExternalId?: string;
  onSupplied?: () => void | Promise<void>;
}) {
  const [kind, setKind] = useState('paper_text');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!content.trim()) {
      setError('请粘贴论文正文或摘要。');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await mutateJson<{ ok: boolean; backfilled_tasks: number }>(
        `${APP}/projects/${encodeURIComponent(projectId)}/materials`,
        {
          method: 'POST',
          body: JSON.stringify({
            kind,
            content,
            ...(title.trim() ? { title: title.trim() } : {}),
            ...(runExternalId ? { run: runExternalId } : {}),
          }),
        },
      );
      setContent('');
      setTitle('');
      setNotice(
        result.backfilled_tasks > 0
          ? `已补充，回填 ${result.backfilled_tasks} 个分析任务。`
          : '已登记为论文材料，后续分析会使用这份内容。',
      );
      await onSupplied?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel" onSubmit={(event) => void submit(event)} style={{ marginTop: 12 }}>
      <label>
        材料类型{' '}
        <select value={kind} onChange={(event) => setKind(event.target.value)}>
          {Object.entries(KIND_LABEL).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label style={{ display: 'block', marginTop: 8 }}>
        标题（可选）{' '}
        <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} />
      </label>
      <label style={{ display: 'block', marginTop: 8 }}>
        {KIND_LABEL[kind]}内容{' '}
        <textarea
          value={content}
          onChange={(event) => setContent(event.target.value)}
          rows={8}
         placeholder="粘贴论文正文或摘要，最多 200KB。"
          style={{ width: '100%' }}
        />
      </label>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 }}>
        <button className="btn-primary" type="submit" disabled={busy}>
          {busy ? '正在提交…' : '提交材料'}
        </button>
        {notice ? <span className="muted">{notice}</span> : null}
        {error ? (
          <span role="alert" className="status-chip" data-state="fail">
            {error}
          </span>
        ) : null}
      </div>
      <p className="muted" style={{ fontSize: 14, margin: '8px 0 0' }}>
        正文只保存在云端材料表与任务输入中；清单页只显示前 200 字预览。
      </p>
    </form>
  );
}

/** 材料清单（F3/F4）：谁提供了什么、状态如何、可撤回未使用的条目。 */
export function MaterialList({ projectId }: { projectId: string }) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['materials', projectId],
    queryFn: ({ signal }) =>
      requestJson<MaterialsView>(
        `${APP}/views/materials?${new URLSearchParams({ external_id: projectId })}`,
        signal,
      ),
    retry: false,
    gcTime: 0,
    refetchInterval: (query) => (query.state.error ? false : 15000),
  });

  async function remove(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await mutateJson(`${APP}/materials/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await query.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  if (query.error) return <p role="alert">{query.error.message}</p>;
  if (query.isPending) return <p role="status">正在读取材料清单…</p>;
  if (query.data.materials.length === 0) {
    return <p className="muted">还没有登记论文材料。阻断卡里的「补充论文」会写到这里。</p>;
  }
  return (
    <>
      {error ? (
        <p role="alert" className="status-chip" data-state="fail">
          {error}
        </p>
      ) : null}
      <ul className="resource-list">
        {query.data.materials.map((material) => (
          <li key={material.external_material_id} className="panel">
            <strong>{material.title || KIND_LABEL[material.kind] || material.kind}</strong>
            <p className="muted">
              {KIND_LABEL[material.kind] ?? material.kind} · {STATUS_LABEL[material.status] ?? material.status} ·{' '}
              {material.content_bytes} 字节
            </p>
            {material.content_preview ? (
              <p className="muted">预览：{material.content_preview}…</p>
            ) : null}
            {material.status !== 'consumed' ? (
              <button
                className="btn-secondary"
                disabled={busyId === material.external_material_id}
                onClick={() => void remove(material.external_material_id)}
              >
                {busyId === material.external_material_id
                  ? '正在删除…'
                  : material.status === 'superseded'
                    ? '已删除'
                    : '删除材料'}
              </button>
            ) : (
              <p className="muted">已进入分析任务，不能撤回。</p>
            )}
          </li>
        ))}
      </ul>
      {query.data.truncated ? <p className="muted">仅展示最新 100 条材料。</p> : null}
    </>
  );
}