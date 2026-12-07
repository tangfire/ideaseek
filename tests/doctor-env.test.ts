import { describe, expect, it } from 'vitest';
import {
  aptInstallPlan,
  gpuCheck,
  latexCheck,
  pdfRenderCheck,
  svgConverterCheck,
} from '../src/commands/doctor.js';
import {
  parseNvidiaDevices,
  parseRocmDevices,
  parseRocmVersion,
  visibleGpuCount,
  type CommandProbe,
  type EnvironmentReport,
} from '../src/runtime/detect.js';

function probe(available: boolean, overrides: Partial<CommandProbe> = {}): CommandProbe {
  return {
    available,
    version: null,
    detail: null,
    output: '',
    ...overrides,
  };
}

function env(gpu: Partial<EnvironmentReport['gpu']> = {}): Pick<EnvironmentReport, 'gpu'> {
  return {
    gpu: {
      nvidiaSmi: probe(false),
      devices: [],
      cudaVersion: null,
      rocmSmi: probe(false),
      rocmDevices: [],
      amdDeviceNode: false,
      ...gpu,
    },
  };
}

describe('GPU host detection', () => {
  it('parses every device from nvidia-smi -L, not just the first line', () => {
    const output = [
      'GPU 0: NVIDIA A100-SXM4-40GB (UUID: GPU-aaaa)',
      'GPU 1: NVIDIA A100-SXM4-40GB (UUID: GPU-bbbb)',
      'GPU 2: NVIDIA GeForce RTX 4090 (UUID: GPU-cccc)',
    ].join('\n');
    expect(parseNvidiaDevices(output)).toHaveLength(3);
  });

  it('collapses rocm-smi --showid to one descriptor per GPU with its device id', () => {
    // Real output from an AMD Instinct MI300X (gfx942): several lines per
    // device, and the marketing name is unavailable (libdrm error), so the
    // stable identifier is the Device ID.
    const output = [
      '',
      '============================ ROCm System Management Interface ============================',
      '=========================================== ID ===========================================',
      'GPU[0]\t\t: get_name, Error when calling libdrm',
      'GPU[0]\t\t: Device Name: \t\tN/A',
      'GPU[0]\t\t: Device ID: \t\t0x74b6',
      'GPU[0]\t\t: Device Rev: \t\t0x00',
      'GPU[1]\t\t: Device ID: \t\t0x74a0',
      '==========================================================================================',
    ].join('\n');
    expect(parseRocmDevices(output)).toEqual(['GPU0 (0x74b6)', 'GPU1 (0x74a0)']);
  });

  it('reads the labelled rocm-smi version instead of the ASCII banner', () => {
    // `rocm-smi --version` output: the banner never appears here, but the
    // first-line heuristic on --showid latched onto the ruler.
    const output = ['ROCM-SMI version: 4.0.0+c2d9476115', 'ROCM-SMI-LIB version: 7.8.0'].join('\n');
    expect(parseRocmVersion(output)).toBe('4.0.0+c2d9476115');
    expect(parseRocmVersion('============================ ROCm System')).toBeNull();
  });

  it('counts both vendors — nvidia-smi alone reports a ROCm host as zero', () => {
    expect(visibleGpuCount(env({ devices: ['GPU 0: NVIDIA'] }))).toBe(1);
    expect(visibleGpuCount(env({ rocmDevices: ['GPU0 (0x74b6)'] }))).toBe(1);
    expect(visibleGpuCount(env())).toBe(0);
  });

  it('gpuCheck reports NVIDIA devices when nvidia-smi is present', () => {
    const check = gpuCheck(
      env({
        nvidiaSmi: probe(true),
        devices: ['GPU 0: NVIDIA A100', 'GPU 1: NVIDIA A100'],
        cudaVersion: '12.4',
      }),
    );
    expect(check).toMatchObject({ level: 'ok', name: 'gpu' });
    expect(check.detail).toContain('2 device(s)');
    expect(check.detail).toContain('CUDA 12.4');
  });

  it('gpuCheck reports an AMD/ROCm host as usable instead of "no GPU visible"', () => {
    const check = gpuCheck(
      env({
        rocmSmi: probe(true, { version: '4.0.0' }),
        rocmDevices: ['GPU0 (0x74b6)'],
      }),
    );
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('1 AMD GPU(s) via ROCm');
    expect(check.detail).toContain('GPU0 (0x74b6)');
    expect(check.detail).toContain('ROCm build of PyTorch');
    expect(check.detail).not.toContain('no GPU visible');
  });

  it('gpuCheck warns when the AMD device node exists without ROCm tools', () => {
    const check = gpuCheck(env({ amdDeviceNode: true }));
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('/dev/kfd');
  });

  it('gpuCheck stays informational when no GPU is present at all', () => {
    const check = gpuCheck(env());
    expect(check.level).toBe('info');
    expect(check.detail).toContain('no GPU detected');
  });
});

describe('toolchain checks', () => {
  it('latex passes only when both pdflatex and latexmk exist', () => {
    expect(latexCheck(probe(true), probe(true))).toMatchObject({
      level: 'ok',
      name: 'latex',
    });
    const missing = latexCheck(probe(true), probe(false));
    expect(missing.level).toBe('warn');
    expect(missing.detail).toContain('latexmk not found');
  });

  it('pdf-render names the missing binary and the package that provides it', () => {
    expect(pdfRenderCheck(probe(true, { version: '22.02.0' }))).toMatchObject({
      level: 'ok',
      name: 'pdf-render',
    });
    const missing = pdfRenderCheck(probe(false));
    expect(missing.level).toBe('warn');
    expect(missing.detail).toContain('pdftoppm');
    expect(missing.detail).toContain('poppler-utils');
  });

  it('svg-converter passes with either converter and names the package without one', () => {
    expect(svgConverterCheck(probe(true), probe(false))).toMatchObject({
      level: 'ok',
      name: 'svg-converter',
    });
    const missing = svgConverterCheck(probe(false), probe(false));
    expect(missing.level).toBe('info');
    expect(missing.detail).toContain('librsvg2-bin');
  });
});

describe('doctor --fix install plan', () => {
  const missing = [
    { name: 'latex', level: 'warn' as const },
    { name: 'pdf-render', level: 'warn' as const },
    { name: 'svg-converter', level: 'info' as const },
  ];

  it('returns null when every optional tool is already present', () => {
    expect(
      aptInstallPlan([
        { name: 'latex', level: 'ok' },
        { name: 'pdf-render', level: 'ok' },
        { name: 'svg-converter', level: 'ok' },
      ]),
    ).toBeNull();
  });

  it('maps each failing row to the package that provides its binary', () => {
    const plan = aptInstallPlan(missing);
    expect(plan).not.toBeNull();
    expect(plan!.packages).toEqual(
      expect.arrayContaining(['texlive-latex-base', 'latexmk', 'poppler-utils', 'librsvg2-bin']),
    );
    expect(plan!.packages).not.toContain('texlive-latex-full');
    expect(plan!.reasons).toHaveLength(plan!.packages.length);
  });

  it('ignores rows that are not installable tooling', () => {
    expect(aptInstallPlan([{ name: 'credentials', level: 'info' }])).toBeNull();
    expect(aptInstallPlan([{ name: 'gpu', level: 'warn' }])).toBeNull();
  });
});
