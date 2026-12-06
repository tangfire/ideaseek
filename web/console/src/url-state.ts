import { useMemo } from 'react';
import { useLocation, useSearch } from 'wouter';

/**
 * Hash 路由下的查询参数读写：刷新、分享链接、后退都能回到同一视图状态
 * （项目页 tab、事件过滤器、列表筛选）。wouter 的 `useSearchParams` 在
 * 参数清空时拼的是裸路径，而 hash location 的 navigate 遇到不含 `?` 的
 * 目标会**保留旧 search**——清不掉。所以这里始终显式带上 `?`：
 * 空参数串也会拼成 `path?`，navigate 拆出的 search 为 `''` 才真正清除。
 */
export function useUrlState(): {
  params: URLSearchParams;
  update: (mutate: (prev: URLSearchParams) => URLSearchParams, opts?: { replace?: boolean }) => void;
  /** wouter navigate：目标为 `/p/<id>?tab=…&section=…`，同时改写 hash 与真实 search。 */
  navigate: (to: string) => void;
} {
  const [location, navigate] = useLocation();
  const search = useSearch();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const update = (
    mutate: (prev: URLSearchParams) => URLSearchParams,
    opts: { replace?: boolean } = {},
  ): void => {
    const next = mutate(new URLSearchParams(params));
    navigate(`${location}?${next.toString()}`, { replace: opts.replace === true });
  };
  return { params, update, navigate };
}

/**
 * tab 参数 → 实际选中页签：参数缺失或不在可用页签里（权限收缩后
 * 审计/设置/协作会消失）一律回落概览，不让坏链接把面板渲染成空白。
 */
export function resolveTabParam(param: string | null, tabs: readonly string[], fallback = '概览'): string {
  return param !== null && tabs.includes(param) ? param : fallback;
}

/** 单参数写入：value 为 null/空串时删除该键（保持 URL 干净）。 */
export function setParam(
  params: URLSearchParams,
  key: string,
  value: string | null,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (value === null || value === '') next.delete(key);
  else next.set(key, value);
  return next;
}
