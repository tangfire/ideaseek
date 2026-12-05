import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthGateView, GuestBannerView, resolveMeState } from '../src/auth';

/**
 * 账号状态故障不得白屏（线上实测：网关 403 BOT_DETECTED 把整个控制台
 * 换成一行红字，而 views/index 明明可读）。契约：AuthGate 在 failed 与
 * ready 下同样放行子树；故障的解释、重试与注册/登录入口由 GuestBanner
 * 的 failed 分支给出；未登录是正常态（guest），登录了横幅不出现。
 */

describe('AuthGateView 放行契约', () => {
  const tree = <div id="console">控制台内容</div>;

  it('ready 放行子树', () => {
    expect(renderToStaticMarkup(<AuthGateView status="ready">{tree}</AuthGateView>)).toContain(
      '控制台内容',
    );
  });

  it('failed 同样放行子树——故障不是白屏的理由', () => {
    expect(renderToStaticMarkup(<AuthGateView status="failed">{tree}</AuthGateView>)).toContain(
      '控制台内容',
    );
  });

  it('pending 只显示校验提示，避免闪一帧无权限内容', () => {
    const html = renderToStaticMarkup(<AuthGateView status="pending">{tree}</AuthGateView>);
    expect(html).toContain('正在校验登录');
    expect(html).not.toContain('控制台内容');
  });
});

describe('resolveMeState 三态归一', () => {
  const base = { isPending: false, isError: false, error: null, data: null, refetch: () => undefined };

  it('未登录是 guest（正常态），不是 failed', () => {
    expect(resolveMeState(base)).toEqual({ kind: 'guest' });
  });

  it('登录成功带用户名', () => {
    expect(
      resolveMeState({ ...base, data: { ok: true, username: 'alice', owner_id: 'o' } }),
    ).toEqual({ kind: 'authed', username: 'alice' });
  });

  it('故障带消息与重试回调', () => {
    const state = resolveMeState({ ...base, isError: true, error: new Error('操作失败，请稍后重试。') });
    expect(state.kind).toBe('failed');
    if (state.kind !== 'failed') throw new Error('unreachable');
    expect(state.message).toBe('操作失败，请稍后重试。');
    expect(typeof state.onRetry).toBe('function');
  });

  it('pending 优先于一切', () => {
    expect(resolveMeState({ ...base, isPending: true, isError: true })).toEqual({ kind: 'pending' });
  });
});

describe('GuestBanner 三态渲染', () => {
  it('登录了不出现', () => {
    expect(renderToStaticMarkup(<GuestBannerView state={{ kind: 'authed', username: 'a' }} />)).toBe('');
  });

  it('游客态给出权限说明与注册/登录入口', () => {
    const html = renderToStaticMarkup(<GuestBannerView state={{ kind: 'guest' }} />);
    expect(html).toContain('游客模式');
    expect(html).toContain('注册');
    expect(html).toContain('登录');
  });

  it('故障态说明失败原因、按游客身份浏览，并提供重试', () => {
    const html = renderToStaticMarkup(
      <GuestBannerView state={{ kind: 'failed', message: '操作失败，请稍后重试。', onRetry: () => undefined }} />,
    );
    expect(html).toContain('账号状态读取失败');
    expect(html).toContain('操作失败，请稍后重试。');
    expect(html).toContain('游客身份');
    expect(html).toContain('重试');
    expect(html).toContain('role="alert"');
  });
});
