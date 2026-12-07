import { useEffect, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { mutateJson, requestJson } from './api';

const APP = '/functions/v1/app';

const PROVIDER_LABEL: Record<string, string> = {
  openai: 'OpenAI 兼容',
  anthropic: 'Anthropic',
};

const PLACEHOLDER: Record<string, { baseUrl: string; model: string }> = {
  openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
  anthropic: { baseUrl: 'https://api.anthropic.com', model: '渠道提供的模型名，如 claude-…' },
};

export interface LlmConfigStatus {
  ok: true;
  configured: boolean;
  provider: string | null;
  base_url: string | null;
  model: string | null;
  validated_at: string | null;
}

/** 与设置页共享 `['llm-config']` 缓存——项目页的首跑预告也读它。 */
export function useLlmConfigStatus() {
  return useQuery({
    queryKey: ['llm-config'],
    queryFn: ({ signal }) => requestJson<LlmConfigStatus>(`${APP}/views/llm-config`, signal),
    retry: false,
    gcTime: 0,
  });
}

/**
 * 模型服务配置表单：OpenAI 兼容 / Anthropic 二选一，"验证并保存"由云端发一次
 * 真实请求，跑通才落库。失败留在表单里显示真实原因；成功显示"验证成功"并
 * 交回入口（阻断卡自动推进、设置区刷新状态）。Key 只提交不回显——读接口
 * 从不返回它，重新打开时密码框始终为空（留空=沿用已保存的 Key）。
 */
export function LlmConfigForm({ onSaved, onCancel }: { onSaved?: () => void | Promise<void>; onCancel?: () => void }) {
  const status = useLlmConfigStatus();
  const client = useQueryClient();
  const [provider, setProvider] = useState('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // 已配置时预填非敏感字段；api_key 永远没有可回填的值（服务端不返回）。
  useEffect(() => {
    if (status.data?.configured) {
      setProvider(status.data.provider ?? 'openai');
      setBaseUrl(status.data.base_url ?? '');
      setModel(status.data.model ?? '');
    }
  }, [status.data]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!baseUrl.trim() || !model.trim()) {
      setError('请填写接口地址与模型名称。');
      return;
    }
    if (!apiKey.trim() && !status.data?.configured) {
      setError('请填写 API Key。');
      return;
    }
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const result = await mutateJson<{ ok: boolean; error?: string; message?: string }>(`${APP}/llm-config`, {
        method: 'POST',
        body: JSON.stringify({
          provider,
          base_url: baseUrl.trim(),
          model: model.trim(),
          api_key: apiKey.trim(),
        }),
      });
      if (!result.ok) {
        setError(result.message ?? '配置未通过校验，请修改后重试。');
        return;
      }
      // 成功提示先停留一拍再交回入口：阻断卡的自动推进会立刻重渲染，
      // 不停留的话"验证成功"根本来不及被看见。
      setBusy(false);
      setSaved(true);
      setApiKey('');
      // 配置状态全局生效：阻断卡里保存后，run-bar 预告 chip 与设置区
      // 都必须拿到新状态——任何入口保存都失效同一份 ['llm-config'] 缓存。
      void client.invalidateQueries({ queryKey: ['llm-config'] });
      await new Promise((resolve) => setTimeout(resolve, 800));
      await onSaved?.();
      return;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const placeholder = PLACEHOLDER[provider] ?? PLACEHOLDER.openai!;

  return (
    <form className="panel" onSubmit={(event) => void submit(event)} style={{ marginTop: 12 }} aria-label="模型服务配置">
      <label style={{ display: 'block' }}>
        服务商{' '}
        <select value={provider} onChange={(event) => setProvider(event.target.value)} aria-label="服务商">
          <option value="openai">OpenAI 兼容（DeepSeek、自建网关等）</option>
          <option value="anthropic">Anthropic</option>
        </select>
      </label>
      <label style={{ display: 'block', marginTop: 8 }}>
        接口地址{' '}
        <input
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder={placeholder.baseUrl}
          autoComplete="off"
          style={{ width: '100%' }}
        />
      </label>
      <label style={{ display: 'block', marginTop: 8 }}>
        模型名称{' '}
        <input
          value={model}
          onChange={(event) => setModel(event.target.value)}
          placeholder={placeholder.model}
          autoComplete="off"
          style={{ width: '100%' }}
        />
      </label>
      <label style={{ display: 'block', marginTop: 8 }}>
        API Key{' '}
        <input
          type="password"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder={status.data?.configured ? '已配置；留空表示沿用当前 Key' : 'sk-…（只保存到你的账号配置，不进代码库）'}
          autoComplete="off"
          style={{ width: '100%' }}
        />
      </label>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
        <button className="btn-primary" type="submit" disabled={busy}>
          {busy ? '正在校验…' : '验证并保存'}
        </button>
        {onCancel ? (
          <button className="btn-secondary" type="button" onClick={onCancel} disabled={busy}>
            返回
          </button>
        ) : null}
        {saved ? (
          <span role="status" className="status-chip" data-state="ok">
            验证成功
          </span>
        ) : null}
        {error ? (
          <span role="alert" className="status-chip" data-state="fail">
            {error}
          </span>
        ) : null}
      </div>
      <p className="muted" style={{ fontSize: 14, margin: '8px 0 0' }}>
        云端会先发一次最小请求确认可用，通过才保存；配置只属于当前账号，密钥不会出现在代码库、事件或读接口里。
      </p>
    </form>
  );
}

/** 设置页的"模型服务"状态区：看得见当前配置，点开即编辑。 */
export function LlmConfigSection() {
  const status = useLlmConfigStatus();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);

  return (
    <div className="panel" style={{ marginBottom: 12 }}>
      <h3 style={{ margin: '0 0 8px' }}>模型服务</h3>
      {status.isPending ? (
        <p className="muted" style={{ margin: '0 0 8px' }}>正在读取配置…</p>
      ) : status.error ? (
        <p role="alert" style={{ margin: '0 0 8px' }}>配置状态读取失败，可稍后重试。</p>
      ) : status.data?.configured ? (
        <p className="muted" style={{ margin: '0 0 8px' }}>
          已配置：{PROVIDER_LABEL[status.data.provider ?? ''] ?? status.data.provider} · {status.data.model} ·{' '}
          {status.data.base_url}
          {status.data.validated_at ? ` · 校验于 ${new Date(status.data.validated_at).toLocaleString()}` : ''}
        </p>
      ) : (
        <p className="muted" style={{ margin: '0 0 8px' }}>
          尚未配置。运行进入推理阶段前需要一个可用的模型服务凭据，否则会暂停并提示你来这里配置。
        </p>
      )}
      <button className="btn-secondary" onClick={() => setOpen(!open)} disabled={status.isPending || !!status.error}>
        {open ? '收起配置' : status.data?.configured ? '修改配置' : '配置模型'}
      </button>
      {open ? (
        <LlmConfigForm
          onSaved={() => {
            setOpen(false);
            void client.invalidateQueries({ queryKey: ['llm-config'] });
          }}
          onCancel={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}
