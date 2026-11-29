import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// setup.sh 的持久化前缀决策：ModelScope DSW 重启只清 /usr/local 与 $HOME，
// 只有 /mnt/workspace 幸存——node/pnpm 必须装在工作区卷，重跑 setup.sh 才是
// "快速软链"而不是"每个会话重新下载"。本测试钉住两个可跨平台验证的分支
// （显式覆盖优先、默认为空走 legacy），DSW 分支与 store 重定向由静态断言钉住
// （CI 上建不出 /mnt/workspace，那条路径只能靠内容断言守）。
function setupSrc(): string {
  return readFileSync(join(process.cwd(), 'setup.sh'), 'utf8');
}

function extractResolve(): string {
  const m = setupSrc().match(/^resolve_persistent_node_prefix\(\) \{[\s\S]*?^\}/m);
  if (!m) throw new Error('resolve_persistent_node_prefix() not found in setup.sh');
  return m[0];
}

// Windows 上没有 /bin/bash（git-bash 走 PATH 解析）；两侧都解析不到时整组诚实跳过。
function resolveBash(): string | null {
  try {
    const probe = process.platform === 'win32' ? ['where', 'bash'] : ['which', 'bash'];
    const out = execFileSync(probe[0]!, [probe[1]!], { encoding: 'utf8', env: process.env });
    return (
      out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? null
    );
  } catch {
    return null;
  }
}
const BASH = resolveBash();

function runResolve(overrides: Record<string, string | undefined>): string {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  // 决策只认 IDEASEEK_NODE_PREFIX 与 /mnt/workspace——先清干净再覆盖，
  // 免得跑测试的机器恰好导出了它。
  delete env.IDEASEEK_NODE_PREFIX;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return execFileSync(BASH!, ['-c', `${extractResolve()}\nresolve_persistent_node_prefix\n`], {
    encoding: 'utf8',
    env,
  }).trim();
}

describe.skipIf(!BASH)('setup.sh persistent node prefix', () => {
  it('honors an explicit IDEASEEK_NODE_PREFIX over everything', () => {
    expect(runResolve({ IDEASEEK_NODE_PREFIX: '/custom/tools/node' })).toBe('/custom/tools/node');
  });

  // 分支断言跟着机器实际状态走：DSW 验收机上 /mnt/workspace 存在，legacy
  // 断言的前提（机器没有工作区卷）不成立，只能在真的没有该目录的机器上跑。
  it.skipIf(existsSync('/mnt/workspace'))(
    'returns empty on machines without /mnt/workspace (legacy layout)',
    () => {
      expect(runResolve({})).toBe('');
    },
  );

  it.skipIf(!existsSync('/mnt/workspace'))(
    'returns the workspace prefix on machines with /mnt/workspace (DSW layout)',
    () => {
      expect(runResolve({})).toBe('/mnt/workspace/.ideaseek-tools/node');
    },
  );

  it('wires the DSW path, the relink fast-path and the persistent pnpm store', () => {
    // Static pins for the branches CI cannot execute: the workspace prefix,
    // the "skip the download" relink branch, and the store living next to
    // the persisted node prefix.
    const src = setupSrc();
    expect(src).toContain('/mnt/workspace/.ideaseek-tools/node');
    expect(src).toContain('persisted, relinked');
    expect(src).toContain('--store-dir "$PNPM_STORE"');
    // The generic tools bin: setup.sh puts the workspace bin/ on PATH but
    // must stay ignorant of any specific third-party tool name (qoderclicn
    // migration lives in docs, not here).
    expect(src).toContain('$PERSISTENT_TOOLS_DIR/bin');
    expect(src).not.toContain('qoderclicn');
  });
});
