import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { FileList, FileUpload } from '../src/files';

function render(element: ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

describe('文件上传表单', () => {
  it('前缀三选一、限额来自 capability 文案、错误与进度位就位', () => {
    const html = render(<FileUpload projectId="prj-1" />);
    expect(html).toContain('type="file"');
    expect(html).toContain('papers/（论文）');
    expect(html).toContain('datasets/（数据集）');
    expect(html).toContain('reports/（报告）');
    expect(html).toContain('单文件最大');
    expect(html).toContain('也可以把文件拖进这个方框');
    // 未选文件时提交按钮禁用：不发空上传。
    expect(html).toContain('disabled');
  });
});

describe('文件清单', () => {
  it('读取中给状态位而不是空清单冒充"没有文件"', () => {
    const html = render(<FileList projectId="prj-1" />);
    expect(html).toContain('正在读取文件清单');
  });

  it('限额文案来自 capability，不出现写死的 10 MB（设计 §3.5 红线）', () => {
    const html = render(<FileUpload projectId="prj-1" />);
    expect(html).toContain('单文件最大');
    expect(html).not.toContain('10 MB');
    expect(html).not.toContain('10MB');
  });
});
