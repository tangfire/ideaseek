import { useEffect, useRef, useState, type ReactElement } from 'react';
import { useLocation } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { useUrlState, visibleTabs } from './url-state';
import { logout, useMe } from './auth';
import type { IndexView, ProjectView } from './types';

/**
 * P2 键盘桥：`/` 命令面板、`?` 帮助，（切片2）j/k 行导航。
 * 单向依赖纪律：本文件只 import react/wouter/url-state/auth/types——
 * app.tsx 反向 import 本文件，app 本地常量（审计小节、演示项目 id）经
 * props 下发，新建项目触发器经 `createProjectTrigger` ref 回填，杜绝循环。
 */

/** 输入守卫：打字目标上的全局快捷键一律让路；IME 组字期间同样让路。 */
export function isTypingTarget(event: { target: unknown }): boolean {
  const target = event.target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!target) return false;
  const tag = (target.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
}

export type CommandGroup = 'context' | 'global' | 'project';

export interface Command {
  id: string;
  label: string;
  hint?: string;
  group: CommandGroup;
  run: () => void;
}

export interface CommandInput {
  location: string;
  projectId: string | null;
  /** 当前项目可见页签；null = 不在项目页或视图缓存缺失（此时不给 context 组）。 */
  projectTabs: readonly string[] | null;
  activeTab: string | null;
  auditSections: readonly { key: string; label: string }[];
  demoProjectId: string;
  loggedIn: boolean;
  onConsoleHome: boolean;
  projects: readonly { external_id: string; title: string }[];
  navigate: (to: string) => void;
  createProject: () => void;
  doLogout: () => void;
}

/**
 * 命令清单（纯函数）：context 组 = 当前项目页签与审计小节，global 组 =
 * 全局目的地与动作，project 组 = 项目直达。跳转一律显式带 `?`——hash
 * 路由的 navigate 遇到不含 `?` 的目标会保留旧 search（url-state.ts 注释）。
 */
export function buildCommands(input: CommandInput): Command[] {
  const cmds: Command[] = [];
  if (input.projectId && input.projectTabs) {
    for (const tab of input.projectTabs) {
      cmds.push({
        id: `tab:${tab}`,
        label: tab,
        hint: input.activeTab === tab ? '当前页签' : '转到页签',
        group: 'context',
        run: () =>
          input.navigate(
            tab === '概览'
              ? `/p/${input.projectId}?`
              : `/p/${input.projectId}?tab=${encodeURIComponent(tab)}`,
          ),
      });
    }
    // 审计小节在项目上下文里随时可直达——从任何页签跳成本/审批正是面板的价值。
    if (input.projectTabs.includes('审计')) {
      for (const section of input.auditSections) {
        cmds.push({
          id: `audit:${section.key}`,
          label: section.label,
          hint: '审计小节',
          group: 'context',
          run: () =>
            input.navigate(
              `/p/${input.projectId}?tab=${encodeURIComponent('审计')}&section=${section.key}`,
            ),
        });
      }
    }
  }
  cmds.push({
    id: 'go:console',
    label: '项目列表',
    hint: '全局',
    group: 'global',
    run: () => input.navigate('/console?'),
  });
  cmds.push({
    id: 'go:demo',
    label: '演示项目',
    hint: '全局',
    group: 'global',
    run: () => input.navigate(`/p/${input.demoProjectId}?`),
  });
  if (input.projectId) {
    cmds.push({
      id: 'go:current',
      label: '当前项目',
      hint: '回到概览',
      group: 'global',
      run: () => input.navigate(`/p/${input.projectId}?`),
    });
  }
  if (input.onConsoleHome) {
    cmds.push({ id: 'act:new-project', label: '新建项目', hint: '动作', group: 'global', run: input.createProject });
  }
  if (input.loggedIn) {
    cmds.push({ id: 'act:logout', label: '退出登录', hint: '动作', group: 'global', run: input.doLogout });
  } else {
    cmds.push({ id: 'go:login', label: '登录', hint: '全局', group: 'global', run: () => input.navigate('/login?') });
    cmds.push({ id: 'go:register', label: '注册', hint: '全局', group: 'global', run: () => input.navigate('/register?') });
  }
  for (const project of input.projects) {
    cmds.push({
      id: `project:${project.external_id}`,
      label: project.title,
      hint: '打开项目',
      group: 'project',
      run: () => input.navigate(`/p/${project.external_id}?`),
    });
  }
  return cmds;
}

/** 面板过滤（纯函数）：大小写不敏感的 label 子串匹配，保持原顺序（分组随之保留）。 */
export function filterCommands(commands: readonly Command[], query: string): Command[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...commands];
  return commands.filter((command) => command.label.toLowerCase().includes(q));
}

/** ConsoleHome 的"新建项目"按钮回填点：面板动作经它触发既有点击逻辑。 */
export const createProjectTrigger: { current: HTMLElement | null } = { current: null };

/**
 * j/k 行导航的下一索引（纯函数）：焦点不在任何行上时 j 从头、k 从尾；
 * 端点钳制；空表 -1。行集合由 `[data-kbd-row]` 过滤可见元素得到。
 */
export function nextRowIndex(count: number, activeIndex: number, key: 'j' | 'k'): number {
  if (count <= 0) return -1;
  if (activeIndex < 0) return key === 'j' ? 0 : count - 1;
  return key === 'j'
    ? Math.min(activeIndex + 1, count - 1)
    : Math.max(activeIndex - 1, 0);
}

const GROUP_LABEL: Record<CommandGroup, string> = {
  context: '页签与小节',
  global: '操作',
  project: '项目',
};

export function PaletteOverlay({
  open,
  onClose,
  commands,
}: {
  open: boolean;
  onClose: () => void;
  commands: Command[];
}): ReactElement | null {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  // onClose 常是内联箭头：存 ref 避免父级渲染重跑 effect 抢焦点（同 DetailDrawer）。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelected(0);
    restoreRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      restoreRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;
  const filtered = filterCommands(commands, query);
  const activeIndex = filtered.length === 0 ? -1 : Math.min(selected, filtered.length - 1);
  const run = (command: Command) => {
    onClose();
    command.run();
  };
  return (
    <div className="kbd-overlay" onClick={onClose}>
      <section
        className="kbd-palette"
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onClick={(event) => event.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="kbd-palette-input"
          type="text"
          placeholder="搜索命令或项目…"
          aria-label="搜索命令或项目"
          aria-controls="kbd-palette-list"
          aria-activedescendant={activeIndex >= 0 ? `kbd-opt-${activeIndex}` : undefined}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(0);
          }}
          onKeyDown={(event) => {
            // 面板打开时字母必须打字：这里自管方向键与 Enter，j/k 不参与。
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setSelected((prev) => Math.min(prev + 1, filtered.length - 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setSelected((prev) => Math.max(prev - 1, 0));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              const command = filtered[activeIndex];
              if (command) run(command);
            }
          }}
        />
        <div id="kbd-palette-list">
          {filtered.length === 0 ? (
            <p className="muted" style={{ padding: '12px 10px' }}>
              没有匹配的命令
            </p>
          ) : (
            (['context', 'global', 'project'] as const).map((group) => {
              const items = filtered.filter((command) => command.group === group);
              if (items.length === 0) return null;
              return (
                <div key={group}>
                  <div className="kbd-group-label">{GROUP_LABEL[group]}</div>
                  <ul role="listbox" aria-label={GROUP_LABEL[group]}>
                    {items.map((command) => {
                      const index = filtered.indexOf(command);
                      return (
                        <li key={command.id}>
                          <button
                            type="button"
                            id={`kbd-opt-${index}`}
                            role="option"
                            aria-selected={index === activeIndex}
                            className="kbd-option"
                            onClick={() => run(command)}
                            onMouseEnter={() => setSelected(index)}
                          >
                            <span>{command.label}</span>
                            {command.hint ? <span className="hint">{command.hint}</span> : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}

export function HelpOverlay({ open, onClose }: { open: boolean; onClose: () => void }): ReactElement | null {
  const closeRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    restoreRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      restoreRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="kbd-overlay" onClick={onClose}>
      <section
        className="kbd-help"
        role="dialog"
        aria-modal="true"
        aria-label="键盘快捷键"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="drawer-header">
          <h2>键盘快捷键</h2>
          <button
            ref={closeRef}
            type="button"
            className="drawer-close"
            aria-label="关闭帮助"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <dl className="kbd-help-list">
          <dt><kbd>/</kbd></dt>
          <dd>打开命令面板（搜索页签、操作与项目）</dd>
          <dt><kbd>j</kbd> / <kbd>k</kbd></dt>
          <dd>列表下一行 / 上一行（Enter 打开有链接的行）</dd>
          <dt><kbd>?</kbd></dt>
          <dd>打开/关闭本帮助</dd>
          <dt><kbd>Esc</kbd></dt>
          <dd>关闭浮层</dd>
        </dl>
      </section>
    </div>
  );
}

/**
 * 全局桥：一个 document keydown 监听分发 `/` 与 `?`；浮层打开时字母键
 * 归浮层自理（输入框守卫天然挡住打字冲突）。挂在 App 的登录/注册与
 * console 分支——营销首页刻意不挂。
 */
export function KeyboardBridge({
  auditSections,
  demoProjectId,
}: {
  auditSections: readonly { key: string; label: string }[];
  demoProjectId: string;
}): ReactElement {
  const [location, navigate] = useLocation();
  const { params } = useUrlState();
  const queryClient = useQueryClient();
  const me = useMe();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || isTypingTarget(event)) return;
      // 浮层打开时一切归浮层（Esc 由浮层自管），这里不再抢键。
      if (paletteOpen || helpOpen) return;
      if (event.key === '/') {
        event.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (event.key === '?') {
        event.preventDefault();
        setHelpOpen((prev) => !prev);
        return;
      }
      if (event.key === 'j' || event.key === 'k') {
        // 焦点在按钮上时不抢：StepPump 等控件的按键语义归自己。
        const active = document.activeElement;
        if (
          active instanceof HTMLElement &&
          (active.tagName === 'BUTTON' || active.getAttribute('role') === 'button')
        ) {
          return;
        }
        const rows = [...document.querySelectorAll<HTMLElement>('[data-kbd-row]')].filter(
          (row) => row.offsetParent !== null,
        );
        const currentIndex = rows.indexOf(active as HTMLElement);
        const next = nextRowIndex(rows.length, currentIndex, event.key);
        if (next >= 0) {
          event.preventDefault();
          rows[next]?.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [paletteOpen, helpOpen]);

  const projectMatch = /^\/p\/([^/?]+)/.exec(location);
  const projectId = projectMatch?.[1] ?? null;
  // 打开面板的那次 state 更新必然引发重渲染 → 此刻读到的缓存是新鲜的。
  const projectView = projectId
    ? queryClient.getQueryData<ProjectView>(['project', projectId])
    : undefined;
  const projectTabs = projectView
    ? visibleTabs({
        l2: projectView.projection_level === 'l2',
        canWrite: projectView.writable === true,
      })
    : null;
  const indexData = queryClient.getQueryData<IndexView>(['index', false]);
  const commands = buildCommands({
    location,
    projectId,
    projectTabs,
    activeTab: params.get('tab'),
    auditSections,
    demoProjectId,
    loggedIn: me.data != null,
    onConsoleHome: location === '/console' || location === '/console/',
    projects: indexData?.projects ?? [],
    navigate,
    createProject: () => createProjectTrigger.current?.click(),
    doLogout: () => {
      void logout().then(() => {
        window.location.hash = '#/login';
        window.location.reload();
      });
    },
  });

  return (
    <>
      <PaletteOverlay open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={commands} />
      <HelpOverlay open={helpOpen} onClose={() => setHelpOpen(false)} />
    </>
  );
}
