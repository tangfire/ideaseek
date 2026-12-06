import { useEffect, useRef, type ReactElement, type ReactNode } from 'react';

/**
 * 通用右侧详情抽屉（P1）：详情从右侧滑入、盖在时间线上，不把正文往下推
 * （GitHub/Linear 的详情面模式）。只依赖 onClose 回调——不碰 Router、不碰
 * 查询，可在 renderToStaticMarkup 的 node 单测里渲染；Esc、焦点进出只在
 * 浏览器 effect 里跑，SSR 静态渲染不执行。
 */
export function DetailDrawer({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}): ReactElement | null {
  const closeRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  // onClose 常是内联箭头：存 ref 避免父级每次渲染都重跑 effect
  // （重跑会把焦点抢回关闭按钮，用户正在读的内容被闪断）。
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
    <div className="drawer-overlay" onClick={onClose}>
      <section
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="drawer-header">
          <h2>{title}</h2>
          <button
            ref={closeRef}
            type="button"
            className="drawer-close"
            aria-label="关闭详情"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        {children}
      </section>
    </div>
  );
}
