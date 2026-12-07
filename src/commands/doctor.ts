import type { Command } from 'commander';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DSH_SDK_VERSION } from '../dsh/dsh-adapter.js';
import { IdeaseekError } from '../core/errors.js';
import { findProjectRoot, projectPaths } from '../config/paths.js';
import {
  detectEnvironment,
  probeCommand,
  type CommandProbe,
  type EnvironmentReport,
} from '../runtime/detect.js';
import { ProjectRuntime } from '../workflow/runtime.js';
import { action, jsonLine } from './shared.js';

type Level = 'ok' | 'warn' | 'error' | 'info';

interface Check {
  level: Level;
  name: string;
  detail: string;
}

const MARK: Record<Level, string> = { ok: '✓', warn: '⚠', error: '✗', info: '·' };

/**
 * GPU row. nvidia-smi alone read a ROCm host (AMD Instinct, no NVIDIA driver)
 * as "no GPU visible", which is false — the box has compute, it just needs a
 * ROCm build of PyTorch rather than a CUDA one.
 */
export function gpuCheck(env: Pick<EnvironmentReport, 'gpu'>): Check {
  if (env.gpu.nvidiaSmi.available) {
    return {
      level: 'ok',
      name: 'gpu',
      detail:
        `${env.gpu.devices.length} device(s)` +
        `${env.gpu.cudaVersion ? `, CUDA ${env.gpu.cudaVersion}` : ''}` +
        `${env.gpu.devices.length ? `: ${env.gpu.devices.join('; ')}` : ''}`,
    };
  }
  if (env.gpu.rocmDevices.length > 0) {
    const version = env.gpu.rocmSmi.version ? ` (rocm-smi ${env.gpu.rocmSmi.version})` : '';
    return {
      level: 'ok',
      name: 'gpu',
      detail:
        `${env.gpu.rocmDevices.length} AMD GPU(s) via ROCm${version}: ` +
        `${env.gpu.rocmDevices.join('; ')} — usable through a ROCm build of ` +
        'PyTorch; CUDA builds see no device here',
    };
  }
  if (env.gpu.amdDeviceNode) {
    return {
      level: 'warn',
      name: 'gpu',
      detail:
        '/dev/kfd present (AMD compute device) but rocm-smi found no GPU — ' +
        'install ROCm tools (rocm-smi) to use it',
    };
  }
  return {
    level: 'info',
    name: 'gpu',
    detail:
      'no GPU detected (neither nvidia-smi nor rocm-smi) — not needed until a GPU experiment is approved',
  };
}

/** `paper compile` shells out to latexmk; pdflatex alone is not enough. */
export function latexCheck(pdflatex: CommandProbe, latexmk: CommandProbe): Check {
  const missing = [
    pdflatex.available ? null : 'pdflatex',
    latexmk.available ? null : 'latexmk',
  ].filter((name): name is string => name !== null);
  if (missing.length === 0) {
    return { level: 'ok', name: 'latex', detail: 'pdflatex + latexmk available (paper compile)' };
  }
  return {
    level: 'warn',
    name: 'latex',
    detail:
      `${missing.join(' and ')} not found — install TeX Live ` +
      '(Debian/Ubuntu: apt-get install texlive-latex-base latexmk) for `ideaseek paper compile`',
  };
}

/** Visual page analysis renders PDF pages through pdftoppm (poppler). */
export function pdfRenderCheck(pdftoppm: CommandProbe): Check {
  if (pdftoppm.available) {
    return {
      level: 'ok',
      name: 'pdf-render',
      detail: `pdftoppm${pdftoppm.version ? ` ${pdftoppm.version}` : ''} available (visual page rendering)`,
    };
  }
  return {
    level: 'warn',
    name: 'pdf-render',
    detail:
      'pdftoppm not found — visual page analysis fails closed (Debian/Ubuntu: ' +
      'apt-get install poppler-utils)',
  };
}

/** `paper diagram` emits SVG; graphicx needs a converter to place it. */
export function svgConverterCheck(inkscape: CommandProbe, rsvg: CommandProbe): Check {
  if (inkscape.available || rsvg.available) {
    return {
      level: 'ok',
      name: 'svg-converter',
      detail: 'SVG→PDF converter available (inkscape or rsvg-convert)',
    };
  }
  return {
    level: 'info',
    name: 'svg-converter',
    detail:
      'no SVG→PDF converter — `paper diagram` SVGs will be skipped by ' +
      '`paper compile --place-figures` (Debian/Ubuntu: apt-get install librsvg2-bin)',
  };
}

/** The three optional tool rows, probed together so `--fix` can refresh them. */
async function collectToolChecks(): Promise<Check[]> {
  const [pdflatex, latexmk, pdftoppm, inkscape, rsvg] = await Promise.all([
    probeCommand('pdflatex', ['--version']),
    probeCommand('latexmk', ['--version']),
    probeCommand('pdftoppm', ['-v']),
    probeCommand('inkscape', ['--version']),
    probeCommand('rsvg-convert', ['--version']),
  ]);
  return [
    latexCheck(pdflatex, latexmk),
    pdfRenderCheck(pdftoppm),
    svgConverterCheck(inkscape, rsvg),
  ];
}

export interface InstallPlan {
  packages: string[];
  reasons: string[];
}

/**
 * Maps the optional tool rows to the Debian/Ubuntu packages that provide the
 * missing binaries. Pure — `--fix` shows this plan before anything is written,
 * and the unit test asserts it without touching apt.
 */
export function aptInstallPlan(checks: Pick<Check, 'name' | 'level'>[]): InstallPlan | null {
  const wanted = new Map<string, string>();
  for (const check of checks) {
    if (check.level === 'ok') continue;
    if (check.name === 'latex') {
      wanted.set('texlive-latex-base', 'pdflatex for `ideaseek paper compile`');
      wanted.set('latexmk', 'latexmk for `ideaseek paper compile`');
    } else if (check.name === 'pdf-render') {
      wanted.set('poppler-utils', 'pdftoppm for visual page rendering');
    } else if (check.name === 'svg-converter') {
      wanted.set('librsvg2-bin', 'rsvg-convert for SVG→PDF figures');
    }
  }
  if (wanted.size === 0) return null;
  return { packages: [...wanted.keys()], reasons: [...wanted.values()] };
}

function fmtBytes(bytes: number | null): string {
  if (bytes === null) return 'unknown';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description(
      'check configuration, project state and host environment (read-only; --fix installs missing optional tools)',
    )
    .option('--json', 'machine-readable output')
    .option(
      '--fix',
      'install the missing optional system tools via apt-get (Debian/Ubuntu, root only)',
    )
    .action(
      action(async (opts: { json?: boolean; fix?: boolean }) => {
        const cwd = process.cwd();
        const root = await findProjectRoot(cwd);
        const checks: Check[] = [];
        let runtime: ProjectRuntime | null = null;
        let env: EnvironmentReport | null = null;

        if (!root) {
          checks.push({
            level: 'warn',
            name: 'project',
            detail: 'no .research/ found here; run: ideaseek init',
          });
        } else {
          checks.push({ level: 'ok', name: 'project', detail: root });
          // Migration preview BEFORE the runtime open (which auto-applies):
          // shows applied vs shipped schema versions so an upgrade can be
          // inspected — and backed up — before anything touches the DB.
          const { readSchemaInfo } = await import('../workflow/sqlite.js');
          const schema = readSchemaInfo(projectPaths(root).dbFile);
          checks.push({
            level: schema.current === schema.latest ? 'ok' : 'info',
            name: 'db schema',
            detail:
              schema.current === schema.latest
                ? `v${schema.current}/v${schema.latest} · all migrations applied`
                : `v${schema.current}/v${schema.latest} · ${schema.latest - schema.current} pending — applied on the next command (snapshot first: ideaseek backup)`,
          });
          try {
            runtime = await ProjectRuntime.open({ cwd });
            const { configLoad, recovery } = runtime;
            for (const error of configLoad.errors) {
              checks.push({ level: 'error', name: 'config', detail: error });
            }
            for (const warning of configLoad.warnings) {
              checks.push({ level: 'warn', name: 'config', detail: warning });
            }
            for (const note of configLoad.migrationNotes) {
              checks.push({ level: 'info', name: 'config', detail: note });
            }
            if (configLoad.errors.length === 0 && configLoad.warnings.length === 0) {
              checks.push({
                level: 'ok',
                name: 'config',
                detail: `${configLoad.path} (v${configLoad.resolved.configVersion})`,
              });
            }

            // User-level config: strict validation; credential references
            // resolve by NAME only (never values).
            try {
              const { loadUserConfig, resolveCredentialPresence } =
                await import('../config/user-config.js');
              const user = await loadUserConfig();
              for (const error of user.errors) {
                checks.push({ level: 'error', name: 'user-config', detail: error });
              }
              if (user.errors.length === 0) {
                const presence = resolveCredentialPresence(user.config.models.credentialRef);
                checks.push({
                  level: presence.presence === 'missing' ? 'warn' : 'ok',
                  name: 'user-config',
                  detail:
                    `${user.path} (${user.existed ? 'loaded' : 'defaults'}) · ` +
                    `credentialRef=${presence.ref ?? 'none'} [${presence.presence}]`,
                });
              }
            } catch (error) {
              checks.push({
                level: 'warn',
                name: 'user-config',
                detail: `unreadable: ${(error as Error).message}`,
              });
            }

            // Runtime alerts (disk/backup/quota/watchdog) in the one-shot
            // health report (PROGRESS 213).
            try {
              const { collectRuntimeAlerts } = await import('../runtime/alerts.js');
              const report = await collectRuntimeAlerts(root);
              if (report.healthy) {
                checks.push({ level: 'ok', name: 'alerts', detail: 'none' });
              } else {
                const critical = report.alerts.some((alert) => alert.severity === 'critical');
                checks.push({
                  level: critical ? 'error' : 'warn',
                  name: 'alerts',
                  detail: report.alerts
                    .map((alert) => `${alert.kind}: ${alert.detail}`)
                    .join(' | '),
                });
              }
            } catch (error) {
              checks.push({
                level: 'info',
                name: 'alerts',
                detail: `unavailable: ${(error as Error).message}`,
              });
            }

            for (const dir of [
              'papers',
              'datasets',
              'comparisons',
              'incoming',
              'knowledge',
              'ideas',
              'reports',
            ]) {
              try {
                const info = await stat(join(root, dir));
                checks.push(
                  info.isDirectory()
                    ? { level: 'ok', name: `dir:${dir}`, detail: 'present' }
                    : {
                        level: 'warn',
                        name: `dir:${dir}`,
                        detail: 'exists but is not a directory',
                      },
                );
              } catch {
                checks.push({
                  level: 'warn',
                  name: `dir:${dir}`,
                  detail: 'missing (run ideaseek init)',
                });
              }
            }
            const run = await runtime.db.getLatestRun(runtime.project.id);
            checks.push({
              level: 'info',
              name: 'workflow',
              detail: run ? `latest run ${run.runId} is ${run.status}` : 'no runs yet',
            });
            if (
              recovery.reclaimedLeases.length ||
              recovery.resumedCommits.length ||
              recovery.abandonedCommits.length ||
              recovery.stoppedWorkers.length
            ) {
              checks.push({
                level: 'warn',
                name: 'recovery',
                detail: `repaired on open: reclaimed=${recovery.reclaimedLeases.length} resumed=${recovery.resumedCommits.length} requeued=${recovery.abandonedCommits.length} stoppedWorkers=${recovery.stoppedWorkers.length}`,
              });
            } else {
              checks.push({ level: 'ok', name: 'recovery', detail: 'no repairs needed on open' });
            }
          } catch (error) {
            if (error instanceof IdeaseekError && error.code === 'NOT_INITIALIZED') {
              checks.push({ level: 'warn', name: 'project', detail: error.message });
            } else {
              throw error;
            }
          }
        }

        env = await detectEnvironment(root ?? cwd);
        checks.push({
          level: env.node.supported ? 'ok' : 'error',
          name: 'node',
          detail: `v${env.node.version} (required ${env.node.required})`,
        });
        checks.push({
          level: env.python.available ? 'ok' : 'warn',
          name: 'python',
          detail: env.python.available
            ? `v${env.python.version} (needed by Phase 2+ workers)`
            : 'not found (needed by Phase 2+ workers; install Python 3)',
        });
        const hasContainer =
          env.containerRuntimes.docker.available || env.containerRuntimes.podman.available;
        checks.push({
          level: hasContainer ? 'ok' : 'warn',
          name: 'container',
          detail: hasContainer
            ? [
                env.containerRuntimes.docker.available
                  ? `docker ${env.containerRuntimes.docker.version}`
                  : null,
                env.containerRuntimes.podman.available
                  ? `podman ${env.containerRuntimes.podman.version}`
                  : null,
              ]
                .filter(Boolean)
                .join(', ')
            : 'no docker/podman on PATH (needed for isolated experiments in Phase 4+)',
        });
        checks.push(gpuCheck(env));
        if (env.disk.freeBytes !== null) {
          const critical = env.disk.freeBytes < 200 * 1024 * 1024;
          checks.push({
            level: critical ? 'error' : 'ok',
            name: 'disk',
            detail: `${fmtBytes(env.disk.freeBytes)} free of ${fmtBytes(env.disk.totalBytes)} at project root`,
          });
        } else {
          checks.push({ level: 'warn', name: 'disk', detail: 'could not stat filesystem' });
        }
        // LaTeX / pdftoppm / SVG converter: optional tooling whose absence
        // surfaces later as a compile or visual blocker. Each row names the
        // binary and the package that provides it.
        checks.push(...(await collectToolChecks()));
        const apiKeySet = Boolean(process.env.DEEPSEEK_API_KEY);
        checks.push({
          level: apiKeySet ? 'ok' : 'info',
          name: 'credentials',
          detail: apiKeySet
            ? 'env DEEPSEEK_API_KEY is set (value never read or printed by IdeaSeek)'
            : 'env DEEPSEEK_API_KEY not set — required only for real model runs, not for demo/fake tasks',
        });
        try {
          // runtime-lock.json pins the DSH version of this IdeaSeek install
          // (dist/commands → repo root), not of the user's project.
          const here = dirname(fileURLToPath(import.meta.url));
          const lockPath = join(here, '..', '..', 'runtime-lock.json');
          const lock = JSON.parse(await readFile(lockPath, 'utf8')) as {
            dsh: { commit: string; gitDescribe: string };
          };
          checks.push({
            level: 'ok',
            name: 'dsh',
            detail: `pinned ${lock.dsh.commit.slice(0, 12)} (${lock.dsh.gitDescribe}) · sdk ${DSH_SDK_VERSION} · capability patch generated on first harness task`,
          });
        } catch {
          checks.push({
            level: 'warn',
            name: 'dsh',
            detail: 'runtime-lock.json missing or unreadable (DSH version not pinned)',
          });
        }

        // `--fix` is opt-in and only ever adds packages apt can provide: the
        // plan is shown first, nothing runs without root, and the tool rows
        // are re-probed afterwards so the report shows post-install truth.
        const fixNotes: string[] = [];
        if (opts.fix) {
          const plan = aptInstallPlan(checks);
          if (!plan) {
            fixNotes.push('nothing to install — optional tools already present');
          } else {
            const command = `apt-get install -y --no-install-recommends ${plan.packages.join(' ')}`;
            const apt = await probeCommand('apt-get', ['--version']);
            const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
            if (!apt.available) {
              fixNotes.push(`apt-get not available — install manually: ${command}`);
            } else if (!isRoot) {
              fixNotes.push(`not root — run: sudo ${command}`);
            } else {
              fixNotes.push(`running: ${command}`);
              const { runProcess } = await import('../core/proc.js');
              const result = await runProcess(
                'apt-get',
                ['install', '-y', '--no-install-recommends', ...plan.packages],
                { timeoutMs: 900_000, env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } },
              );
              if (result.code === 0 && !result.timedOut && !result.canceled) {
                fixNotes.push(`installed: ${plan.packages.join(', ')}`);
                for (const check of await collectToolChecks()) {
                  const at = checks.findIndex((existing) => existing.name === check.name);
                  if (at >= 0) checks[at] = check;
                  else checks.push(check);
                }
              } else {
                const tail = `${result.stderr}${result.stdout}`.trim().slice(-300);
                fixNotes.push(
                  `apt-get install failed (exit ${result.code ?? 'timeout'})${tail ? ` — ${tail}` : ''}`,
                );
              }
            }
          }
        }

        const errors = checks.filter((check) => check.level === 'error');
        const exitCode = errors.length === 0 ? 0 : 2;

        if (opts.json) {
          process.stdout.write(
            jsonLine({
              root,
              environment: env,
              checks,
              fix: fixNotes,
              ok: errors.length === 0,
              exitCode,
            }),
          );
          return exitCode;
        }

        process.stdout.write('ideaseek doctor\n');
        for (const check of checks) {
          process.stdout.write(`  ${MARK[check.level]} ${check.name.padEnd(14)} ${check.detail}\n`);
        }
        for (const note of fixNotes) process.stdout.write(`  fix: ${note}\n`);
        const summary = `ok=${checks.filter((c) => c.level === 'ok').length} warn=${checks.filter((c) => c.level === 'warn').length} error=${errors.length}`;
        process.stdout.write(`  ${summary}\n`);
        if (errors.length > 0) {
          process.stdout.write('next: fix the ✗ items above, then re-run ideaseek doctor\n');
        }
        return exitCode;
      }),
    );
}
