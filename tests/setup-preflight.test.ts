import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// setup.sh 的环境预检（preflight_env）：磁盘是硬地板（<500MB 拦下、<5GiB 警告
// 对齐容量准入的地板），GPU/内存只报告不拦截（CPU-only 是合法配置）。
// 与 setup-pnpm-bootstrap 同款：函数体从 setup.sh 原文提取后在真 bash 里跑，
// df/nvidia-smi 用 PATH 桩控制取值；awk/head 以包装脚本进桩目录（纯桩 PATH 下
// awk 缺失会让 df 解析失败、avail 归0、误触地板）；curl 故意不放进 PATH——
// 无 curl 时网络分支静默跳过，测试永不真联网。

function setupSrc(): string {
  return readFileSync(join(process.cwd(), 'setup.sh'), 'utf8');
}

function extractFn(name: string): string {
  const m = setupSrc().match(new RegExp(`^[\\t ]*${name}\\(\\) \\{[\\s\\S]*?^[\\t ]*\\}`, 'm'));
  if (!m) throw new Error(`${name}() not found in setup.sh`);
  return m[0];
}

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

function realToolPath(tool: string): string {
  const probe = process.platform === 'win32' ? ['where', tool] : ['which', tool];
  const out = execFileSync(probe[0]!, [probe[1]!], { encoding: 'utf8', env: process.env });
  const found = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!found) throw new Error(`${tool} not found on this machine`);
  return found;
}

/** 桩 PATH 目录：df 按 avail_kb 输出标准两行；awk/head 用包装脚本转发真工具。 */
function stubPath(dir: string, dfAvailKb: string, withNvidia: boolean): string {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const NL = String.fromCharCode(10);
  writeFileSync(
    join(bin, 'df'),
    '#!/bin/sh' +
      NL +
      `printf 'Filesystem 1024-blocks Used Available Capacity Mounted${NL}fake1000 1000000000 900 ${dfAvailKb} 1%% /${NL}'` +
      NL,
    'utf8',
  );
  for (const tool of ['awk', 'head']) {
    writeFileSync(join(bin, tool), `#!/bin/sh${NL}exec "${realToolPath(tool)}" "$@"${NL}`, 'utf8');
  }
  if (withNvidia) {
    writeFileSync(
      join(bin, 'nvidia-smi'),
      `#!/bin/sh${NL}echo "GPU 0: NVIDIA GeForce RTX4060 (UUID: GPU-test)"${NL}`,
      'utf8',
    );
  }
  return bin;
}

function runPreflight(binDir: string): { status: number | null; stdout: string } {
  const NL = String.fromCharCode(10);
  const script =
    'info() { echo "[ok] $1"; }' +
    NL +
    'warn() { echo "[!] $1"; }' +
    NL +
    'fail() { echo "[x] $1"; }' +
    NL +
    extractFn('preflight_env') +
    NL +
    'preflight_env' +
    NL;
  const res = spawnSync(BASH!, ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: binDir },
  });
  return { status: res.status, stdout: res.stdout ?? '' };
}

describe.skipIf(!BASH)('setup.sh preflight_env', () => {
  it('fails hard below the500MB disk floor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ideaseek-preflight-'));
    const bin = stubPath(dir, '1000', false); // ~1MB free
    const { status, stdout } = runPreflight(bin);
    expect(status).toBe(1);
    expect(stdout).toContain('disk:');
    expect(stdout).toContain('<500MB');
  });

  it('passes with healthy disk and reports CPU-only when no GPU', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ideaseek-preflight-'));
    const bin = stubPath(dir, '40000000000', false); // ~37TiB free
    const { status, stdout } = runPreflight(bin);
    expect(status).toBe(0);
    expect(stdout).toContain('disk:');
    expect(stdout).toContain('none detected');
  });

  it('reports the GPU line when nvidia-smi exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ideaseek-preflight-'));
    const bin = stubPath(dir, '40000000000', true);
    const { status, stdout } = runPreflight(bin);
    expect(status).toBe(0);
    expect(stdout).toContain('gpu:');
    expect(stdout).toContain('NVIDIA GeForce RTX4060');
  });

  it('warns (not fails) between500MB and5GiB', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ideaseek-preflight-'));
    const bin = stubPath(dir, '3000000', false); // ~2.9GiB
    const { status, stdout } = runPreflight(bin);
    expect(status).toBe(0);
    expect(stdout).toContain('[!]');
    expect(stdout).toContain('5GiB');
  });
});
