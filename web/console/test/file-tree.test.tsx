import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { FileTree } from '../src/file-tree';
import type { FilesView } from '../src/files';

function render(element: ReactElement, seed?: FilesView): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (seed) client.setQueryData(['files', 'prj-1'], seed);
  return renderToStaticMarkup(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

const FILES: FilesView = {
  ok: true,
  capability: { max_file_bytes: 7 * 1024 * 1024, storage_backend: 'qoder_storage' },
  files: [
    {
      external_file_id: 'f1',
      path: 'papers/survey.pdf',
      original_name: 'survey.pdf',
      size: 1536,
      mime_type: 'application/pdf',
      storage_backend: 'qoder_storage',
      status: 'stored',
      referenced_count: 1,
      created_at: '2026-12-06T00:00:00Z',
    },
    {
      external_file_id: 'f2',
      path: 'papers/extra.pdf',
      original_name: 'extra.pdf',
      size: 2048,
      mime_type: null,
      storage_backend: 'qoder_storage',
      status: 'stored',
      referenced_count: 0,
      created_at: '2026-12-06T00:00:01Z',
    },
    {
      external_file_id: 'f3',
      path: 'datasets/pacs.csv',
      original_name: 'pacs.csv',
      size: 512,
      mime_type: 'text/csv',
      storage_backend: 'qoder_storage',
      status: 'stored',
      referenced_count: 0,
      created_at: '2026-12-06T00:00:02Z',
    },
  ],
  truncated: false,
};

describe('文件树（notebook 左栏）', () => {
  it('读取中给状态位，不以空树冒充没有文件', () => {
    const html = render(<FileTree projectId="prj-1" />);
    expect(html).toContain('正在读取文件');
    expect(html).toContain('aria-busy="true"');
  });

  it('按顶层目录分组，行内显示文件名与大小', () => {
    const html = render(<FileTree projectId="prj-1" />, FILES);
    expect(html).toContain('papers');
    expect(html).toContain('datasets');
    expect(html).toContain('survey.pdf');
    expect(html).toContain('pacs.csv');
    expect(html).toContain('1.5 KB');
    expect(html).toContain('（3）');
    // 完整路径留在 title，行内只占名字——窄栏不被长路径撑破。
    expect(html).toContain('title="papers/survey.pdf"');
  });

  it('空清单如实说明，不渲染空分组', () => {
    const html = render(<FileTree projectId="prj-1" />, { ...FILES, files: [] });
    expect(html).toContain('尚无文件');
    expect(html).not.toContain('<details');
  });

  it('截断标志出现时说明只显示最新条目', () => {
    const html = render(<FileTree projectId="prj-1" />, { ...FILES, truncated: true });
    expect(html).toContain('仅显示最新 100 条');
  });
});

describe('树内上传入口（走查修复）', () => {
  it('writable 渲染上传开关，非 writable 不渲染', () => {
    const withWrite = render(<FileTree projectId="prj-1" writable />, FILES);
    expect(withWrite).toContain('上传文件');
    expect(withWrite).toContain('class="file-tree-upload"');

    const readOnly = render(<FileTree projectId="prj-1" />, FILES);
    expect(readOnly).not.toContain('file-tree-upload');
    // 只读仍显示空态/树，只是没有入口
    expect(readOnly).toContain('survey.pdf');
  });

  it('writable 且无文件：空态与上传入口并存', () => {
    const html = render(<FileTree projectId="prj-1" writable />, { ...FILES, files: [] });
    expect(html).toContain('尚无文件');
    expect(html).toContain('上传文件');
  });
});
