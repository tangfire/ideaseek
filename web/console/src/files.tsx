import { useRef, useState, type DragEvent, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, fetchBinary, mutateJson, requestJson, uploadFile } from './api';

const APP = '/functions/v1/app';

const PREFIXES = [
  { value: 'papers/', label: 'papers/（论文）' },
  { value: 'datasets/', label: 'datasets/（数据集）' },
  { value: 'reports/', label: 'reports/（报告）' },
];

/** capability 由 `/views/files` 下发，前端不写死限额（§3.5）。 */
export interface FilesView {
  ok: true;
  capability: { max_file_bytes: number; storage_backend: string };
  files: Array<{
    external_file_id: string;
    path: string;
    original_name: string;
    size: number;
    mime_type: string | null;
    storage_backend: string;
    status: string;
    referenced_count: number;
    created_at: string;
  }>;
  truncated: boolean;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function backendLabel(backend: string): string {
  return backend === 'qoder_storage' ? '平台存储' : '内置存储';
}

function codeText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_input') return '文件不符合要求：请检查大小、类型与路径前缀。';
    return error.message;
  }
  return '操作失败，请重试。';
}

/**
 * 文件上传（设计 §4.1 FileUpload）：路径前缀三选一（M0 UI 全开，服务端白名单一致），
 * 大小先按 capability 本地拦，服务端再拦一次；错误行内显示、不清空已选文件。
 */
export function FileUpload({ projectId, onUploaded }: { projectId: string; onUploaded?: () => void }) {
  const [prefix, setPrefix] = useState('papers/');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();

  const capability = useQuery({
    queryKey: ['files', projectId],
    queryFn: ({ signal }) =>
      requestJson<FilesView>(`/functions/v1/app/views/files?${new URLSearchParams({ external_id: projectId })}`, signal),
    retry: false,
    gcTime: 0,
  });
  const maxBytes = capability.data?.capability.max_file_bytes ?? 7 * 1024 * 1024;

  function pick(next: File | null) {
    setError(null);
    setNotice(null);
    if (next && next.size > maxBytes) {
      setError(`单文件最大 ${formatBytes(maxBytes)}，该文件 ${formatBytes(next.size)}。`);
      return;
    }
    setFile(next);
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    pick(event.dataTransfer.files.item(0));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!file) {
      setError('请先选择文件。');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('path', `${prefix}${file.name}`);
      await uploadFile(`${APP}/projects/${encodeURIComponent(projectId)}/files`, form);
      setNotice(`已上传 ${file.name}。`);
      setFile(null);
      if (inputRef.current) inputRef.current.value = '';
      await queryClient.invalidateQueries({ queryKey: ['files', projectId] });
      onUploaded?.();
    } catch (caught) {
      setError(codeText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel" onSubmit={submit} aria-label="上传文件">
      <div
        onDragOver={(event) => event.preventDefault()}
        onDrop={onDrop}
        style={{ border: '1px dashed var(--border, #888)', padding: '0.75rem', borderRadius: '6px' }}
      >
        <label>
          选择文件（单文件最大 {formatBytes(maxBytes)}）{' '}
          <input
            ref={inputRef}
            type="file"
            style={{ maxWidth: '100%' }}
            onChange={(event) => pick(event.target.files?.item(0) ?? null)}
          />
        </label>
        <p className="muted">也可以把文件拖进这个方框。</p>
        {file ? (
          <p>
            已选择：{file.name}（{formatBytes(file.size)}）
          </p>
        ) : null}
      </div>
      <label>
        存放位置{' '}
        <select value={prefix} onChange={(event) => setPrefix(event.target.value)}>
          {PREFIXES.map((entry) => (
            <option key={entry.value} value={entry.value}>
              {entry.label}
            </option>
          ))}
        </select>
      </label>
      <button className="btn-primary" type="submit" disabled={busy || !file}>
        {busy ? '上传中…' : '上传'}
      </button>
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
    </form>
  );
}

/** 网关不路由 %2F（部署实测 sites_gateway_route_not_found）：斜杠必须原样保留，只逐段编码。 */
function encodeFilePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** 文件行的下载：会话头在 fetch 里，临时 `<a download>` 只负责触发保存（§4.2）。 */
async function downloadFile(path: string, externalId: string): Promise<void> {
  const { bytes, filename } = await fetchBinary(
    `${APP}/files/${encodeFilePath(path)}?${new URLSearchParams({ external_id: externalId })}`,
  );
  const url = URL.createObjectURL(bytes);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/**
 * 文件清单（设计 §4.1 FileList）：底座徽标如实显示（内置存储 ≠ 平台存储），
 * 删除走确认（引用保护 409 由行内错误透出）。
 */
export function FileList({ projectId, writable = false }: { projectId: string; writable?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['files', projectId],
    queryFn: ({ signal }) =>
      requestJson<FilesView>(`/functions/v1/app/views/files?${new URLSearchParams({ external_id: projectId })}`, signal),
    retry: false,
    gcTime: 0,
    refetchInterval: (current) => (current.state.error ? false : 30000),
  });

  async function remove(path: string) {
    if (!window.confirm(`删除 ${path}？删除后无法下载。`)) return;
    setBusy(true);
    setError(null);
    try {
      await mutateJson(
        `${APP}/files/${encodeFilePath(path)}?${new URLSearchParams({ external_id: projectId })}`,
        { method: 'DELETE' },
      );
      await queryClient.invalidateQueries({ queryKey: ['files', projectId] });
    } catch (caught) {
      setError(caught instanceof ApiError && caught.code === 'conflict'
        ? '该文件正被材料或成果引用，先解除引用才能删除。'
        : codeText(caught));
    } finally {
      setBusy(false);
    }
  }

  if (query.isPending) return <p role="status">正在读取文件清单…</p>;
  if (query.error) return <p role="alert">{query.error.message} 请刷新重试。</p>;

  const data = query.data;
  const backend = data.capability.storage_backend;

  return (
    <div>
      <p className="muted">
        单文件最大 {formatBytes(data.capability.max_file_bytes)} · 当前底座：
        {backendLabel(backend)}
        {backend === 'db' ? '（平台存储未接通，文件存内置库）' : ''}
      </p>
      {error ? <p role="alert">{error}</p> : null}
      {data.files.length === 0 ? (
        <p className="muted">还没有上传文件。</p>
      ) : (
        <ul className="file-list">
          {data.files.map((file) => (
            <li key={file.external_file_id}>
              <span>
                {file.path}（{formatBytes(file.size)}）
              </span>
              <span className="muted">{new Date(file.created_at).toLocaleString()}</span>
              <span className="status-chip" data-state="muted">
                {backendLabel(file.storage_backend)}
              </span>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setError(null);
                  downloadFile(file.path, projectId).catch((caught) => setError(codeText(caught)));
                }}
              >
                下载
              </button>
              {writable ? (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => void remove(file.path)}
                >
                  删除
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {data.truncated ? <p className="banner">清单最多展示最新 100 条。</p> : null}
    </div>
  );
}
