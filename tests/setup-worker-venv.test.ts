import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// setup.sh 必须自举 worker/python 的解析依赖（pypdf/pdfplumber）：
// 缺了它，全新安装后第一次 `ideaseek ingest` 就以 PARSER_MISSING 全量
// 失败——node 栈装好了，核心链路却一步都走不动。
function extractWorkerDepsOk(): string {
  const src = readFileSync(join(process.cwd(), 'setup.sh'), 'utf8');
  const m = src.match(/^worker_deps_ok\(\) \{[\s\S]*?^\}/m);
  if (!m) throw new Error('worker_deps_ok() not found in setup.sh');
  return m[0];
}

function extractVenvBroken(): string {
  const src = readFileSync(join(process.cwd(), 'setup.sh'), 'utf8');
  const m = src.match(/^worker_venv_broken\(\) \{[\s\S]*?^\}/m);
  if (!m) throw new Error('worker_venv_broken() not found in setup.sh');
  return m[0];
}

function makeVenv(name: string, pythonExitCode: number | null): string {
  const venv = join(mkdtempSync(join(tmpdir(), 'ideaseek-venv-')), name);
  if (pythonExitCode === null) return venv; // venv 不存在
  mkdirSync(join(venv, 'bin'), { recursive: true });
  const py = join(venv, 'bin', 'python');
  // env bash：Windows git-bash 内 /bin/bash 未必可解析，env 在两侧都能找到。
  writeFileSync(py, `#!/usr/bin/env bash\nexit ${pythonExitCode}\n`);
  chmodSync(py, 0o755);
  return venv;
}

// Windows 没有 /bin/bash（git-bash 走 PATH）；此前 ENOENT 被 catch 成
// exit 1，恰好让"应失败"的用例假绿、"应就绪"的用例误报——按平台解析
// bash，两侧都拿不到时整组诚实跳过。
function bashBin(): string {
  return process.platform === 'win32' ? 'bash' : '/bin/bash';
}
function hasBash(): boolean {
  try {
    execFileSync(bashBin(), ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function runDepsOk(venv: string): number {
  try {
    execFileSync(bashBin(), ['-c', `${extractWorkerDepsOk()}\nworker_deps_ok '${venv}'`], {
      stdio: 'ignore',
    });
    return 0;
  } catch {
    return 1;
  }
}

function runVenvBroken(venv: string): number {
  try {
    execFileSync(bashBin(), ['-c', `${extractVenvBroken()}\nworker_venv_broken '${venv}'`], {
      stdio: 'ignore',
    });
    return 0; // broken → function returned 0
  } catch {
    return 1; // not broken
  }
}

describe.skipIf(!hasBash())('setup.sh worker_deps_ok', () => {
  it('is ready when the venv python imports pypdf and pdfplumber', () => {
    expect(runDepsOk(makeVenv('ok', 0))).toBe(0);
  });

  it('is not ready when imports fail (pypdf missing)', () => {
    expect(runDepsOk(makeVenv('broken', 1))).toBe(1);
  });

  it('is not ready when the venv does not exist yet', () => {
    expect(runDepsOk(makeVenv('absent', null))).toBe(1);
  });

  it('setup.sh installs requirements.txt and fails loudly with the manual command', () => {
    const src = readFileSync(join(process.cwd(), 'setup.sh'), 'utf8');
    expect(src).toContain('worker/python/requirements.txt');
    expect(src).toContain('python3 -m venv .venv');
    // 自举失败必须终止，而不是带着坏环境继续到 pnpm build（"装完了但用不了"）
    const branch = src.match(/fail "python worker dependency install failed"[\s\S]{0,400}?exit 1/);
    expect(branch).toBeTruthy();
  });

  it('detects a stale venv from a previous pod and recreates it instead of dying', () => {
    // DSW 换 pod 后旧 .venv 的 python 符号链接指向已蒸发的旧解释器：
    // `python3 -m venv` 不修复半坏 venv，ensurepip 起不来，venv 模块以
    // `Error: [Errno 2] ... .venv/bin/python3` 整体退出（服务器实测）。
    const absent = join(tmpdir(), 'ideaseek-venv-absent-' + Date.now());
    expect(runVenvBroken(absent)).toBe(1); // 不存在 → 不算坏
    expect(runVenvBroken(makeVenv('healthy', 0))).toBe(1); // python 能跑 → 不算坏
    const noPython = mkdtempSync(join(tmpdir(), 'ideaseek-venv-nopy-'));
    expect(runVenvBroken(noPython)).toBe(0); // 目录在、python 没了 → 坏
    expect(runVenvBroken(makeVenv('dead', 1))).toBe(0); // python 起不来 → 坏
    // setup.sh 必须在重建前删掉坏 venv（否则 EEXIST 死链原样留下）。
    const src = readFileSync(join(process.cwd(), 'setup.sh'), 'utf8');
    expect(src).toContain('stale worker venv');
    expect(src).toMatch(/rm -rf "\$WORKER_VENV"/);
  });
});
