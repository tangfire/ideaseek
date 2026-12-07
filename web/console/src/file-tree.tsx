import { useQuery } from '@tanstack/react-query';
import { requestJson } from './api';
import { FileUpload, type FilesView } from './files';

/**
 * notebook 式左侧文件树（P1 布局改造第一刀，终端面板后置）：
 * 按顶层目录分组展示已登记文件，与 FileUpload/FileList 共用
 * `['files', projectId]` 查询缓存——同页不重复打接口。
 *
 * 数据来自 `/views/files`；该端点未部署时如实显示错误（与文件清单
 * 同一语义），不编造空树冒充"没有文件"。
 *
 * 走查修复：树里原本写着"上传后出现在这里"却没有入口（死胡同）——
 * writable 时标题行给上传开关，表单就地展开；上传成功后 FileUpload
 * 自行 invalidate 同一查询 key，树自动刷新。
 */
export function FileTree({ projectId, writable = false }: { projectId: string; writable?: boolean }) {
  const query = useQuery({
    queryKey: ['files', projectId],
    queryFn: ({ signal }) =>
      requestJson<FilesView>(
        `/functions/v1/app/views/files?${new URLSearchParams({ external_id: projectId })}`,
        signal,
      ),
    retry: false,
    gcTime: 0,
    refetchInterval: (current) => (current.state.error ? false : 30_000),
  });

  const files = query.data?.files ?? [];
  const groups = new Map<string, typeof files>();
  for (const file of files) {
    const slash = file.path.lastIndexOf('/');
    const dir = slash >= 0 ? file.path.slice(0, slash) : '';
    const list = groups.get(dir);
    if (list) list.push(file);
    else groups.set(dir, [file]);
  }

  return (
    <nav className="file-tree" aria-label="项目文件" aria-busy={query.isFetching}>
      <div className="file-tree-title">
        文件
        {query.data ? <span className="muted">（{files.length}）</span> : null}
      </div>
      {writable ? (
        <details className="file-tree-upload">
          <summary>上传文件</summary>
          <FileUpload projectId={projectId} />
        </details>
      ) : null}
      {query.isPending ? (
        <p className="muted">正在读取文件…</p>
      ) : query.error ? (
        <p role="alert" className="muted">
          {(query.error as Error).message}
        </p>
      ) : files.length === 0 ? (
        <p className="muted">尚无文件。上传后出现在这里。</p>
      ) : (
        <>
          {[...groups.entries()].map(([dir, list]) => (
            <details key={dir || '(根)'} open>
              <summary>{dir || '根目录'}</summary>
              <ul>
                {list.map((file) => (
                  <li key={file.external_file_id} className="file-tree-row" title={file.path}>
                    <span className="file-tree-name">{file.path.slice(file.path.lastIndexOf('/') + 1)}</span>
                    <span className="muted">{formatSize(file.size)}</span>
                  </li>
                ))}
              </ul>
            </details>
          ))}
          {query.data?.truncated ? (
            <p className="muted">文件较多，仅显示最新 100 条。</p>
          ) : null}
        </>
      )}
    </nav>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
