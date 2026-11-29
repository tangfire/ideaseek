/**
 * FunctionLlmAdapter 单元测试：提示词组装、JSON 提取、错误映射。
 *
 * 跑法：npx vitest run web/functions/test/llm-adapter.test.ts --config vitest.fn.config.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { composePrompt, extractJson, callLlm, setApiKey, LlmAuthError, LlmQuotaError } from '../engine/function-llm-adapter.ts';

test('composePrompt 组装 instruction + inputs + output contract', () => {
  const prompt = composePrompt({
    instruction: 'Analyze this paper',
    inputs: [
      { name: 'Abstract', content: 'This paper proposes...' },
      { name: 'Methods', content: 'We use...' },
    ],
    outputSchema: 'papercard-v1',
  });

  assert.ok(prompt.includes('Analyze this paper'));
  assert.ok(prompt.includes('## Inputs'));
  assert.ok(prompt.includes('### Abstract'));
  assert.ok(prompt.includes('This paper proposes...'));
  assert.ok(prompt.includes('### Methods'));
  assert.ok(prompt.includes('## Output contract'));
  assert.ok(prompt.includes('papercard-v1'));
  assert.ok(prompt.includes('Return ONLY a valid JSON'));
});

test('extractJson 从纯 JSON 提取', () => {
  const result = extractJson('{"title": "Test", "claims": []}');
  assert.deepEqual(result, { title: 'Test', claims: [] });
});

test('extractJson 从 markdown 代码块提取', () => {
  const result = extractJson('Here is the result:\n```json\n{"title": "Test"}\n```\nDone.');
  assert.deepEqual(result, { title: 'Test' });
});

test('extractJson 从混合文本提取', () => {
  const result = extractJson('Some preamble text\n{"key": "value"}\nSome postamble');
  assert.deepEqual(result, { key: 'value' });
});

test('extractJson 无效 JSON 返回 null', () => {
  assert.equal(extractJson('no json here'), null);
  assert.equal(extractJson(''), null);
  assert.equal(extractJson('{broken'), null);
});

test('callLlm 缺 API key 抛错', async () => {
  setApiKey('');
  await assert.rejects(
    () => callLlm({ instruction: 'test', inputs: [], outputSchema: 'test' }),
    (err: Error) => {
      assert.ok(err.message.includes('模型服务凭据未配置'), `缺 Key 错误必须可识别：${err.message}`);
      assert.equal(err.name, 'LlmAuthError', '缺 Key 走认证错误类，step-driver 才能映射成 auth_required 阻断');
      return true;
    },
  );
});

test('callLlm 401 响应映射为 LlmAuthError', async () => {
  setApiKey('bad-key');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch;

  try {
    await assert.rejects(
      () => callLlm({ instruction: 'test', inputs: [], outputSchema: 'test' }),
      (err: Error) => {
        assert.ok(err instanceof LlmAuthError);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('callLlm 429 响应映射为 LlmQuotaError', async () => {
  setApiKey('test-key');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('Rate limited', { status: 429 })) as typeof fetch;

  try {
    await assert.rejects(
      () => callLlm({ instruction: 'test', inputs: [], outputSchema: 'test' }),
      (err: Error) => {
        assert.ok(err instanceof LlmQuotaError);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('callLlm 正常响应解析 usage 和 model', async () => {
  setApiKey('test-key');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    choices: [{ message: { content: '{"result": 42}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 50, completion_tokens: 10 },
    model: 'deepseek-chat',
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

  try {
    const result = await callLlm({ instruction: 'test', inputs: [], outputSchema: 'test' });
    assert.deepEqual(result.parsed, { result: 42 });
    assert.equal(result.model, 'deepseek-chat');
    assert.equal(result.usage.inputTokens, 50);
    assert.equal(result.usage.outputTokens, 10);
    assert.equal(result.finishReason, 'stop');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 控制台配置的双 provider（0010 cloud_llm_config）
// ---------------------------------------------------------------------------

test('anthropic 协议：/v1/messages + x-api-key + anthropic-version，响应按 content 块解析', async () => {
  setApiKey('');
  const originalFetch = globalThis.fetch;
  let seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null = null;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    seen = { url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) };
    return new Response(JSON.stringify({
      content: [{ type: 'text', text: '{"ok": true}' }],
      usage: { input_tokens: 7, output_tokens: 3 },
      model: 'claude-test',
      stop_reason: 'end_turn',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const result = await callLlm({
      instruction: 'test',
      inputs: [],
      outputSchema: 'test',
      provider: { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-test', apiKey: 'sk-ant-test' },
    });
    assert.ok(seen, '必须发出请求');
    assert.equal(seen!.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(seen!.headers['x-api-key'], 'sk-ant-test');
    assert.equal(seen!.headers['anthropic-version'], '2023-06-01');
    assert.equal(seen!.headers['Authorization'], undefined, 'anthropic 不带 Bearer');
    assert.equal(seen!.body.model, 'claude-test');
    assert.equal(seen!.body.system, 'You are a research workflow assistant. Always respond with valid JSON only.');
    assert.deepEqual(seen!.body.messages, [{ role: 'user', content: expectPromptContaining(seen!.body) }]);
    assert.deepEqual(result.parsed, { ok: true });
    assert.equal(result.usage.inputTokens, 7);
    assert.equal(result.finishReason, 'end_turn');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function expectPromptContaining(body: Record<string, unknown>): unknown {
  const messages = body.messages as Array<{ role: string; content: string }>;
  assert.ok(messages[0]!.content.includes('Output contract'), 'user 提示必须带输出契约');
  return messages[0]!.content;
}

test('openai 兼容：baseUrl 已带 /chat/completions 不重复拼接；per-call 配置优先于注入', async () => {
  setApiKey(''); // 注入为空也不得挡住控制台配置
  const originalFetch = globalThis.fetch;
  let seen: { url: string; headers: Record<string, string> } | null = null;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    seen = { url: String(url), headers: init?.headers as Record<string, string> };
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"ok":1}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      model: 'my-model',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    await callLlm({
      instruction: 'test',
      inputs: [],
      outputSchema: 'test',
      provider: { kind: 'openai', baseUrl: 'https://gateway.example.com/v1/chat/completions', model: 'my-model', apiKey: 'gw-key' },
    });
    assert.equal(seen!.url, 'https://gateway.example.com/v1/chat/completions');
    assert.equal(seen!.headers['Authorization'], 'Bearer gw-key');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('错误正文回显 Key 时必须脱敏', async () => {
  setApiKey('');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('server exploded while echoing sk-secret-123', { status: 500 })) as typeof fetch;

  try {
    await assert.rejects(
      () => callLlm({
        instruction: 'test',
        inputs: [],
        outputSchema: 'test',
        provider: { kind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'sk-secret-123' },
      }),
      (err: Error) => {
        assert.ok(!err.message.includes('sk-secret-123'), `错误正文不得泄漏 Key：${err.message}`);
        assert.ok(err.message.includes('***'), `脱敏标记缺失：${err.message}`);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pingLlm 最小请求跑通返回 model 与耗时；空响应判失败', async () => {
  setApiKey('');
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 5, output_tokens: 1 },
      model: 'claude-ping',
      stop_reason: 'end_turn',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const { pingLlm } = await import('../engine/function-llm-adapter.ts');
    const result = await pingLlm({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-ping', apiKey: 'sk-ant-x' });
    assert.equal(result.model, 'claude-ping');
    assert.ok(result.elapsedMs >= 0);
    assert.equal(calls, 1, '校验只发一次请求');

    globalThis.fetch = (async () => new Response(JSON.stringify({
      content: [], usage: { input_tokens: 0, output_tokens: 0 }, model: 'm',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
    await assert.rejects(
      () => pingLlm({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'm', apiKey: 'sk-ant-x' }),
      (err: Error) => err.message.includes('空响应'),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
