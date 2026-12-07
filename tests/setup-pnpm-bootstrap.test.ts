import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// setup.sh 的 pnpm 引导在 DSW 上反复失败的两类根因，各钉一个可执行断言：
//   C1 半坏残留（ENOTEMPTY）——npm --force 永远删不干净，必须在安装前手动
//      rm 掉 global pnpm 目录，否则 --version 段错误永久循环；
//   C2 单镜像网络抖动（EIDLETIMEOUT）——引导必须按多镜像回退，而不是只认
//      npmmirror 一个源。
// 与 setup-dsw-prefix.test.ts 同款：函数体从 setup.sh 原文提取后在真 bash 里
// 跑（带 stub 的 npm），结构类断言用内容匹配（CI 覆盖不到 DSW 网络）。

function setupSrc(): string {
  return readFileSync(join(process.cwd(), 'setup.sh'), 'utf8');
}

function extractFn(name: string): string {
  // 函数可能嵌在 if/else 分支里（带缩进），闭合括号同样带缩进——两侧都容忍
  const m = setupSrc().match(new RegExp(`^[\\t ]*${name}\\(\\) \\{[\\s\\S]*?^[\\t ]*\\}`, 'm'));
  if (!m) throw new Error(`${name}() not found in setup.sh`);
  return m[0];
}

function resolveBash(): string | null {
  try {
    const probe = process.platform === 'win32' ? ['where', 'bash'] : ['which', 'bash'];
    const out = execFileSync(probe[0]!, [probe[1]!], { encoding: 'utf8', env: process.env });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? null;
  } catch {
    return null;
  }
}
const BASH = resolveBash();

describe.skipIf(!BASH)('setup.sh pnpm bootstrap', () => {
  it('clean_broken_pnpm removes a corrupted global pnpm dir (ENOTEMPTY class)', () => {
    const root = mkdtempSync(join(tmpdir(), 'ideaseek-pnpm-clean-'));
    const pnpmDir = join(root, 'node_modules', 'pnpm');
    mkdirSync(join(pnpmDir, 'nested'), { recursive: true });
    writeFileSync(join(pnpmDir, 'nested', 'stuck'), 'x', 'utf8');
    // stub npm: `npm root -g` 输出假的 global root
    const stubBin = join(root, 'bin');
    mkdirSync(stubBin, { recursive: true });
    writeFileSync(
      join(stubBin, 'npm'),
      `#!/bin/sh\nif [ "$1" = "root" ] && [ "$2" = "-g" ]; then echo '${root}/node_modules'; exit 0; fi\nexit 0\n`,
      'utf8',
    );
    const env = { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ''}` };
    execFileSync(BASH!, ['-c', `${extractFn('clean_broken_pnpm')}\nclean_broken_pnpm`], {
      encoding: 'utf8',
      env,
    });
    expect(existsSync(pnpmDir)).toBe(false);
  });

  it('clean_broken_pnpm is a no-op when npm root is unavailable', () => {
    const root = mkdtempSync(join(tmpdir(), 'ideaseek-pnpm-clean2-'));
    const stubBin = join(root, 'bin');
    mkdirSync(stubBin, { recursive: true });
    // npm 完全不可用（DSW 上 npm 还没装好的分支）——不得炸、不得乱删
    writeFileSync(join(stubBin, 'npm'), '#!/bin/sh\nexit 1\n', 'utf8');
    const env = { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ''}` };
    const out = execFileSync(BASH!, ['-c', `${extractFn('clean_broken_pnpm')}\nclean_broken_pnpm; echo ok`], {
      encoding: 'utf8',
      env,
    });
    expect(out.trim()).toBe('ok');
  });

  it('pnpm install tiers fall back across multiple registries', () => {
    const src = setupSrc();
    // C2：至少四个 registry 层（默认镜像 + 腾讯 + 华为 + 官方），且镜像层在官方源之前
    for (const marker of [
      '$IDEASEEK_NPM_REGISTRY',
      'https://mirrors.cloud.tencent.com/npm',
      'https://mirrors.huaweicloud.com/repository/npm',
      'https://registry.npmjs.org',
    ]) {
      expect(src, `missing tier: ${marker}`).toContain(marker);
    }
    const tencent = src.indexOf('mirrors.cloud.tencent.com/npm');
    const npmjs = src.indexOf('registry.npmjs.org');
    expect(tencent).toBeGreaterThan(-1);
    expect(tencent).toBeLessThan(npmjs);
    // 独立安装器兜底仍在
    expect(src).toContain('get.pnpm.io/install.sh');
  });

  it('pnpm install tiers carry allow-scripts and fetch bounds', () => {
    const src = setupSrc();
    // 新 npm 默认拦 pnpm 的 postinstall——每层 registry 都必须带 allow-scripts
    expect(src).toContain('--allow-scripts=pnpm');
    expect(src).toContain('--fetch-timeout');
    // 安装前必须先清半坏残留（C1）：钉调用顺序——bare 的 clean 调用行
    // 出现在首个 npm_install_pnpm 实际调用（带参数的那次）之前
    const cleanAt = src.search(/^\s*clean_broken_pnpm\s*$/m);
    const installAt = src.indexOf('npm_install_pnpm "--allow-scripts');
    expect(cleanAt).toBeGreaterThan(-1);
    expect(installAt).toBeGreaterThan(-1);
    expect(cleanAt).toBeLessThan(installAt);
  });

  it('passes bash syntax check', () => {
    execFileSync(BASH!, ['-n', join(process.cwd(), 'setup.sh')], { encoding: 'utf8' });
  });
});
