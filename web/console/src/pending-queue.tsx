import type { ReactElement } from 'react';

export interface QueueItem {
  key: string;
  title: string;
  detail: string;
  /** wouter navigate 目标：`/p/<id>?tab=…&section=…`（带真实 query）。 */
  path: string;
  kind: 'run' | 'approval';
}

/**
 * 侧栏待处理队列（P1）：跨项目的"要我做什么"，Linear 收件箱式常驻区块。
 * 纯展示——条目由 app.tsx 的 buildQueue 拼好（复用 runFilter/deriveNextAction）；
 * 跳转走 onNavigate（wouter navigate 同时改写 hash 与真实 search，锚点直跳
 * 会把 query 留在 hash 里读不到，见 url-state.ts 注释），href 只带路径兜底
 * 中键新标签（回落概览，不报错）。空列表返回 null：没待办不占侧栏。
 */
export function PendingQueue({
  items,
  onNavigate,
}: {
  items: QueueItem[];
  onNavigate?: (to: string) => void;
}): ReactElement | null {
  if (items.length === 0) return null;
  return (
    <ul className="queue-list">
      {items.map((item) => (
        <li key={item.key}>
          <a
            className="queue-item"
            data-kbd-row=""
            href={`#${item.path.split('?')[0]}`}
            onClick={(event) => {
              event.preventDefault();
              onNavigate?.(item.path);
            }}
          >
            <span className="queue-item-title">{item.title}</span>
            <span className="queue-item-detail">{item.detail}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}
