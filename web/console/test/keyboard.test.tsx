import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Router } from 'wouter';
import {
  HelpOverlay,
  KeyboardBridge,
  PaletteOverlay,
  buildCommands,
  filterCommands,
  isTypingTarget,
  nextRowIndex,
} from '../src/keyboard';

const baseInput = (over: Partial<Parameters<typeof buildCommands>[0]> = {}) => ({
  location: '/console',
  projectId: null as string | null,
  projectTabs: null as readonly string[] | null,
  activeTab: null as string | null,
  auditSections: [
    { key: 'approvals', label: '审批' },
    { key: 'cost', label: '成本' },
  ],
  demoProjectId: 'demo-1',
  loggedIn: false,
  onConsoleHome: true,
  projects: [] as readonly { external_id: string; title: string }[],
  navigate: () => undefined,
  createProject: () => undefined,
  doLogout: () => undefined,
  ...over,
});

describe('输入守卫（打字与 IME 不触发快捷键）', () => {
  it('输入框/文本域/下拉/可编辑区都算打字目标', () => {
    expect(isTypingTarget({ target: { tagName: 'INPUT' } })).toBe(true);
    expect(isTypingTarget({ target: { tagName: 'textarea' } })).toBe(true);
    expect(isTypingTarget({ target: { tagName: 'SELECT' } })).toBe(true);
    expect(isTypingTarget({ target: { tagName: 'DIV', isContentEditable: true } })).toBe(true);
    expect(isTypingTarget({ target: { tagName: 'DIV' } })).toBe(false);
    expect(isTypingTarget({ target: null })).toBe(false);
  });
});

describe('命令清单（P2：面板内容 = 命令 + 项目直达）', () => {
  it('console 首页：全局目的地 + 新建项目 + 登录注册', () => {
    const ids = buildCommands(baseInput()).map((c) => c.id);
    expect(ids).toContain('go:console');
    expect(ids).toContain('go:demo');
    expect(ids).toContain('act:new-project');
    expect(ids).toContain('go:login');
    expect(ids).toContain('go:register');
    expect(ids).not.toContain('act:logout');
    expect(ids).not.toContain('go:current');
  });

  it('已登录给退出登录；项目页给当前项目与页签组', () => {
    const ids = buildCommands(
      baseInput({
        location: '/p/prj-1',
        projectId: 'prj-1',
        projectTabs: ['概览', '运行'],
        onConsoleHome: false,
        loggedIn: true,
      }),
    ).map((c) => c.id);
    expect(ids).toContain('act:logout');
    expect(ids).toContain('go:current');
    expect(ids).toContain('tab:概览');
    expect(ids).toContain('tab:运行');
    expect(ids).not.toContain('act:new-project');
    // 未见审计页签 → 不给审计小节。
    expect(ids.some((id) => id.startsWith('audit:'))).toBe(false);
  });

  it('L2 项目（无审计页签）不给审计小节；可见审计页签时给全部小节', () => {
    const l2 = buildCommands(
      baseInput({ projectId: 'p', projectTabs: ['概览', '运行'], location: '/p/p' }),
    ).map((c) => c.id);
    expect(l2.some((id) => id.startsWith('audit:'))).toBe(false);

    const owner = buildCommands(
      baseInput({ projectId: 'p', projectTabs: ['概览', '审计'], location: '/p/p' }),
    );
    expect(owner.filter((c) => c.group === 'context' && c.id.startsWith('audit:'))).toHaveLength(2);
    // 页签跳转显式带 ?（hash 路由不清旧 search 的铁律）。
    const auditCmd = owner.find((c) => c.id === 'audit:cost')!;
    let landed = '';
    auditCmd.run = () => undefined;
    const withSpy = buildCommands(
      baseInput({
        projectId: 'p',
        projectTabs: ['概览', '审计'],
        location: '/p/p',
        navigate: (to) => {
          landed = to;
        },
      }),
    );
    withSpy.find((c) => c.id === 'audit:cost')!.run();
    expect(landed).toBe('/p/p?tab=' + encodeURIComponent('审计') + '&section=cost');
  });

  it('项目直达：标题进清单，跳转清空 search', () => {
    let landed = '';
    const cmds = buildCommands(
      baseInput({
        projects: [
          { external_id: 'prj-a', title: '缺材料的项目' },
          { external_id: 'prj-b', title: '健康项目' },
        ],
        navigate: (to) => {
          landed = to;
        },
      }),
    );
    const projectCmd = cmds.find((c) => c.id === 'project:prj-a')!;
    expect(projectCmd.group).toBe('project');
    projectCmd.run();
    expect(landed).toBe('/p/prj-a?');
  });
});

describe('命令过滤', () => {
  const cmds = buildCommands(
    baseInput({
      projectId: 'p',
      projectTabs: ['概览', '审计'],
      location: '/p/p',
      projects: [{ external_id: 'x', title: '缺材料的项目' }],
    }),
  );

  it('空查询给全量，保持原顺序（分组随之保留）', () => {
    expect(filterCommands(cmds, '   ')).toEqual(cmds);
  });

  it('大小写不敏感子串匹配，无匹配给空数组', () => {
    const hit = filterCommands(cmds, '概');
    expect(hit.map((c) => c.id)).toContain('tab:概览');
    expect(filterCommands(cmds, '概览X')).toEqual([]);
    const lower = buildCommands(baseInput({ projects: [{ external_id: 'x', title: 'Alpha' }] }));
    expect(filterCommands(lower, 'alp').map((c) => c.id)).toContain('project:x');
  });
});

describe('浮层渲染', () => {
  const providers = (children: ReactNode) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // memoryLocation 的 useSyncExternalStore 缺 getServerSnapshot，renderToStaticMarkup
    // 会抛——用最小静态 router（路径/搜索写死，桥关闭态不需要真导航）。
    const testRouter = {
      hook: () => ['/console' as string, (() => {}) as (to: string) => void],
      searchHook: () => '',
    };
    return (
      <QueryClientProvider client={client}>
        <Router {...testRouter}>{children}</Router>
      </QueryClientProvider>
    );
  };

  it('桥关闭时两个浮层都不渲染 dialog', () => {
    const html = renderToStaticMarkup(
      providers(<KeyboardBridge auditSections={[]} demoProjectId="d" />),
    );
    expect(html).not.toContain('role="dialog"');
  });

  it('命令面板打开：dialog、搜索输入、空态', () => {
    const html = renderToStaticMarkup(
      <PaletteOverlay open onClose={() => undefined} commands={[]} />,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="搜索命令或项目"');
    expect(html).toContain('没有匹配的命令');
  });

  it('命令面板带命令时按分组渲染选项', () => {
    const cmds = buildCommands(
      baseInput({
        location: '/p/p',
        projectId: 'p',
        projectTabs: ['概览', '审计'],
        projects: [{ external_id: 'x', title: '缺材料的项目' }],
      }),
    );
    const html = renderToStaticMarkup(
      <PaletteOverlay open onClose={() => undefined} commands={cmds} />,
    );
    expect(html).toContain('页签与小节');
    expect(html).toContain('项目');
    expect(html).toContain('缺材料的项目');
    expect(html).toContain('role="option"');
  });

  it('帮助打开：dialog 与快捷键条目', () => {
    const html = renderToStaticMarkup(<HelpOverlay open onClose={() => undefined} />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('键盘快捷键');
    expect(html).toContain('打开命令面板');
    expect(renderToStaticMarkup(<HelpOverlay open={false} onClose={() => undefined} />)).toBe('');
  });
});

describe('j/k 行导航索引（P2 切片2）', () => {
  it('空表 -1；不在表内 j 从头、k 从尾；端点钳制', () => {
    expect(nextRowIndex(0, -1, 'j')).toBe(-1);
    expect(nextRowIndex(0, 0, 'k')).toBe(-1);
    expect(nextRowIndex(5, -1, 'j')).toBe(0);
    expect(nextRowIndex(5, -1, 'k')).toBe(4);
    expect(nextRowIndex(5, 0, 'k')).toBe(0);
    expect(nextRowIndex(5, 4, 'j')).toBe(4);
    expect(nextRowIndex(5, 2, 'j')).toBe(3);
    expect(nextRowIndex(5, 2, 'k')).toBe(1);
  });
});
