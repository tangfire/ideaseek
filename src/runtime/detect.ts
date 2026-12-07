import { constants } from 'node:fs';
import { access, statfs } from 'node:fs/promises';
import { runProcess } from '../core/proc.js';

/**
 * Best-effort external command probe. Never throws: a missing binary, a
 * non-zero exit or a hang all collapse into `available: false` with a reason,
 * so `doctor` can always render a full report.
 */
export interface CommandProbe {
  available: boolean;
  version: string | null;
  detail: string | null;
  /** Full stdout+stderr — `detail` is only the first line, and device lists
   *  (nvidia-smi -L, rocm-smi --showid) span every line. */
  output: string;
}

export interface ProbeOptions {
  timeoutMs?: number;
}

export async function probeCommand(
  command: string,
  args: string[],
  opts: ProbeOptions = {},
): Promise<CommandProbe> {
  const timeoutMs = opts.timeoutMs ?? 4000;
  // Shared subprocess adapter: timeout kills the whole tree; spawn errors
  // (ENOENT) keep the historical "not found on PATH" detail.
  let result: Awaited<ReturnType<typeof runProcess>>;
  try {
    result = await runProcess(command, args, { timeoutMs });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = code === 'ENOENT' ? `${command} not found on PATH` : (error as Error).message;
    return { available: false, version: null, detail: message, output: message };
  }
  if (result.timedOut) {
    const message = `timed out after ${timeoutMs}ms`;
    return { available: false, version: null, detail: message, output: message };
  }
  const output = `${result.stdout}${result.stderr}`.trim();
  const firstLine = output.split(/\r?\n/)[0] ?? '';
  const versionMatch = firstLine.match(/\d+\.\d+(\.\d+)?/);
  if (result.code === 0) {
    return {
      available: true,
      version: versionMatch ? versionMatch[0] : firstLine || null,
      detail: firstLine || null,
      output,
    };
  }
  return {
    available: false,
    version: null,
    detail: output || `exit code ${result.code ?? 'unknown'}`,
    output,
  };
}

export interface DiskUsage {
  freeBytes: number | null;
  totalBytes: number | null;
}

export async function probeDisk(path: string): Promise<DiskUsage> {
  try {
    const info = await statfs(path);
    const blockSize = Number(info.bsize);
    return {
      freeBytes: Number(info.bavail) * blockSize,
      totalBytes: Number(info.blocks) * blockSize,
    };
  } catch {
    return { freeBytes: null, totalBytes: null };
  }
}

/**
 * `nvidia-smi -L` lists one GPU per line ("GPU 0: NVIDIA ..."). Reading only
 * the first line reported a multi-GPU host as a single device.
 */
export function parseNvidiaDevices(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^GPU\s*\d+:/i.test(line));
}

/**
 * `rocm-smi --showid` repeats several lines per device (name, ID, rev…);
 * collapse them to one descriptor per GPU index. AMD GPUs are invisible to
 * nvidia-smi, so without this a ROCm host reads as "no GPU visible".
 */
export function parseRocmDevices(output: string): string[] {
  const devices = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const index = line.match(/^GPU\[(\d+)\]/)?.[1];
    if (index === undefined) continue;
    const deviceId = line.match(/Device ID:\s*(\S+)/)?.[1];
    // The first line per device is often a name/libdrm error with no ID —
    // keep its slot but let a later Device ID line fill it in.
    if (deviceId) devices.set(index, deviceId);
    else if (!devices.has(index)) devices.set(index, '');
  }
  return [...devices].map(([index, deviceId]) =>
    deviceId ? `GPU${index} (${deviceId})` : `GPU${index}`,
  );
}

/**
 * rocm-smi prints an ASCII banner first, so probeCommand's first-line version
 * heuristic latches onto the ruler; the real version is labelled.
 */
export function parseRocmVersion(output: string): string | null {
  return output.match(/ROCM-SMI version:\s*(\S+)/)?.[1] ?? null;
}

export interface EnvironmentReport {
  platform: { os: string; arch: string; release: string };
  node: { version: string; supported: boolean; required: string };
  python: CommandProbe & { candidates: string[] };
  containerRuntimes: { docker: CommandProbe; podman: CommandProbe };
  gpu: {
    nvidiaSmi: CommandProbe;
    devices: string[];
    cudaVersion: string | null;
    /** ROCm management CLI — present on AMD GPU hosts, absent on NVIDIA ones. */
    rocmSmi: CommandProbe;
    rocmDevices: string[];
    /** Kernel compute node for AMD GPUs (/dev/kfd), true even when the ROCm
     *  userspace tools are missing. */
    amdDeviceNode: boolean;
  };
  disk: DiskUsage;
  detectedAt: number;
}

export const NODE_REQUIRED = { major: 24, minor: 9 };

/** GPUs enumerable by either vendor's tooling — nvidia-smi misses AMD cards
 *  and rocm-smi misses NVIDIA ones, so consumers must ask for both. */
export function visibleGpuCount(env: Pick<EnvironmentReport, 'gpu'>): number {
  return env.gpu.devices.length + env.gpu.rocmDevices.length;
}

function nodeSupported(version: string): boolean {
  const [major = '0', minor = '0'] = version.split('.');
  const m = Number(major);
  const n = Number(minor);
  if (m > NODE_REQUIRED.major) return true;
  return m === NODE_REQUIRED.major && n >= NODE_REQUIRED.minor;
}

/**
 * Probes the host for the toolchain Phase 0 reports on: Node (hard
 * requirement), Python (needed by future workers), container runtimes and
 * GPUs (NVIDIA via nvidia-smi, AMD via rocm-smi — a ROCm host has no
 * nvidia-smi and used to read as "no GPU visible"), plus project disk space.
 * All probes are read-only and network-free.
 */
export async function detectEnvironment(projectRoot: string): Promise<EnvironmentReport> {
  const nodeVersion = process.versions.node;
  const [python3, python, py] = await Promise.all([
    probeCommand('python3', ['--version']),
    probeCommand('python', ['--version']),
    probeCommand('py', ['--version']),
  ]);
  const pythonProbe = python3.available
    ? python3
    : python.available
      ? python
      : py.available
        ? py
        : { available: false, version: null, detail: 'no python3/python/py on PATH', output: '' };

  const [docker, podman, nvidiaSmi, nvidiaSummary, rocmSmi, rocmVersion, amdDeviceNode, disk] =
    await Promise.all([
      probeCommand('docker', ['--version']),
      probeCommand('podman', ['--version']),
      probeCommand('nvidia-smi', ['-L']),
      probeCommand('nvidia-smi', []),
      // --showid lists devices but never prints the version, and --version
      // short-circuits the table: two probes, or the row shows a ruler.
      probeCommand('rocm-smi', ['--showid']),
      probeCommand('rocm-smi', ['--version']),
      access('/dev/kfd', constants.F_OK)
        .then(() => true)
        .catch(() => false),
      probeDisk(projectRoot),
    ]);

  const devices = nvidiaSmi.available ? parseNvidiaDevices(nvidiaSmi.output) : [];
  const cudaMatch = `${nvidiaSummary.detail ?? ''}`.match(/CUDA Version:\s*([\d.]+)/);
  const cudaVersion = cudaMatch?.[1] ?? null;
  const rocmDevices = rocmSmi.available ? parseRocmDevices(rocmSmi.output) : [];
  const rocmSmiInfo: CommandProbe = {
    ...rocmSmi,
    version: parseRocmVersion(rocmVersion.output) ?? rocmVersion.version ?? rocmSmi.version,
  };

  return {
    platform: {
      os: process.platform,
      arch: process.arch,
      release: process.release.name,
    },
    node: {
      version: nodeVersion,
      supported: nodeSupported(nodeVersion),
      required: `>=${NODE_REQUIRED.major}.${NODE_REQUIRED.minor}`,
    },
    python: { ...pythonProbe, candidates: ['python3', 'python', 'py'] },
    containerRuntimes: { docker, podman },
    gpu: { nvidiaSmi, devices, cudaVersion, rocmSmi: rocmSmiInfo, rocmDevices, amdDeviceNode },
    disk,
    detectedAt: Date.now(),
  };
}
