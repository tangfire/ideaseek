import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { LlmConfigForm, LlmConfigSection } from '../src/llm-config';

function render(element: ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

describe('模型服务配置表单', () => {
  it('双服务商可选，地址/模型占位随服务商切换，Key 走密码框', () => {
    const html = render(<LlmConfigForm />);
    expect(html).toContain('OpenAI 兼容');
    expect(html).toContain('Anthropic');
    expect(html).toContain('https://api.deepseek.com/v1');
    expect(html).toContain('deepseek-flash');
    expect(html).toContain('type="password"');
    expect(html).toContain('验证并保存');
    expect(html).toContain('不进代码库');
    // 密码框不回填任何值：读接口从不返回 Key，这里也不得预置。
    expect(html).not.toContain('value="sk-');
  });

  it('带返回入口时提供「返回」，且初始不显示验证成功', () => {
    const html = render(<LlmConfigForm onCancel={() => undefined} />);
    expect(html).toContain('返回');
    expect(html).not.toContain('验证成功');
  });
});

describe('设置页模型服务状态区', () => {
  it('未读取完成先给状态位，配置入口存在', () => {
    const html = render(<LlmConfigSection />);
    expect(html).toContain('模型服务');
    expect(html).toContain('正在读取配置');
    expect(html).toContain('配置模型');
  });
});
