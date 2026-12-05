import { describe, expect, it } from 'vitest';
import { resolveTabParam, setParam } from '../src/url-state';

/**
 * 视图状态进 URL 的纯逻辑（P0：刷新/分享/后退都停在同一屏）。
 * useUrlState 的读写依赖浏览器 history，这里只钉住两处决策：
 * tab 参数的回落规则、单参数写入的增删语义。
 */

describe('resolveTabParam', () => {
  const tabs = ['概览', '材料与成果', '运行'] as const;

  it('参数命中可用页签时原样返回', () => {
    expect(resolveTabParam('运行', tabs)).toBe('运行');
    expect(resolveTabParam('概览', tabs)).toBe('概览');
  });

  it('缺失参数回落概览', () => {
    expect(resolveTabParam(null, tabs)).toBe('概览');
  });

  it('权限收缩后不可用的页签回落概览（坏链接不渲染空白面板）', () => {
    // 游客看不到「审计」：直接打开 ?tab=审计 必须落到概览，而不是空白。
    expect(resolveTabParam('审计', tabs)).toBe('概览');
    expect(resolveTabParam('', tabs)).toBe('概览');
  });

  it('自定义回落值生效', () => {
    expect(resolveTabParam(null, tabs, '运行')).toBe('运行');
  });
});

describe('setParam', () => {
  it('写入新参数', () => {
    const next = setParam(new URLSearchParams(), 'tab', '运行');
    expect(next.get('tab')).toBe('运行');
  });

  it('覆盖已有参数', () => {
    const next = setParam(new URLSearchParams('tab=概览'), 'tab', '运行');
    expect(next.get('tab')).toBe('运行');
    expect(next.toString()).toBe('tab=%E8%BF%90%E8%A1%8C');
  });

  it('null/空串删除该键且不影响其他参数', () => {
    const next = setParam(new URLSearchParams('tab=运行&q=abc'), 'tab', null);
    expect(next.get('tab')).toBeNull();
    expect(next.get('q')).toBe('abc');
    expect(setParam(new URLSearchParams('q=abc'), 'q', '').get('q')).toBeNull();
  });
});
