import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { IdeaseekError } from '../core/errors.js';
import { sha256Of } from '../core/hash.js';
import { redactSecrets } from '../core/redact.js';
import { ensureDir, writeFileAtomic } from '../core/atomic.js';
import { runGit } from './importer.js';
import { mergeRunEnv } from '../experiment/run-env.js';
import type {
  RepairAttempt,
  RepairChangeClass,
  RepairFailureKind,
  RepairRecord,
  RepairRoundOutcome,
} from './types.js';
import { killTreeSafe } from '../core/proc.js';

/**
 * Baseline Repair engine (docs/plan.md §C.5–C.7): runs a method entry inside
 * its isolated worktree, classifies failures deterministically, applies only
 * safe environment fixes within a round budget, and records every round for
 * crash recovery. Algorithm-semantic changes are never auto-applied or
 * auto-accepted — code diffs are flagged for user confirmation.
 */

export interface RepairFailure {
  kind: RepairFailureKind;
  /** First matching log line (redacted, truncated). */
  summary: string;
  /**
   * Missing module name when the failure names one. Whether it is an external
   * package or the repository's own module can only be decided against the
   * worktree, so classification stays pure and carries the name out.
   */
  module?: string;
}

/** Strips common credential shapes from logs before they are persisted. */
export { redactSecrets };

/**
 * Splits an entry command string into argv, honouring single/double quotes so
 * `python -c "import time; time.sleep(1)"` survives intact.
 */
export function parseEntryCommand(input: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    const token = match[1] ?? match[2] ?? match[3];
    if (token) out.push(token);
  }
  return out;
}

function firstMatchingLine(log: string, patterns: RegExp[]): string | null {
  for (const line of log.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (patterns.some((p) => p.test(trimmed))) {
      return redactSecrets(trimmed).slice(0, 200);
    }
  }
  return null;
}

/**
 * Deterministic failure taxonomy. Order matters: timeout first, then the most
 * specific Python/runtime signals, then generic fallbacks.
 */
export function classifyRepairFailure(
  log: string,
  exitCode: number,
  timedOut: boolean,
): RepairFailure {
  if (timedOut) {
    return { kind: 'timeout', summary: 'command timed out' };
  }
  const checks: { kind: RepairFailureKind; patterns: RegExp[] }[] = [
    {
      kind: 'missing-dependency',
      patterns: [
        /modulenotfounderror/i,
        /no module named/i,
        /cannot find module/i,
        /err_module_not_found/i,
        /\bimporterror\b/i,
        /command not found/i,
        /is not recognized as an internal or external command/i,
        /modulenotfoundexception/i,
      ],
    },
    {
      kind: 'path-error',
      patterns: [
        /filenotfounderror/i,
        /\berrno 2\b/i,
        /no such file or directory/i,
        /path not found/i,
        /系统找不到/i,
      ],
    },
    {
      kind: 'syntax-error',
      patterns: [/syntaxerror/i, /indentationerror/i, /invalid syntax/i, /parse error/i],
    },
    {
      kind: 'permission-error',
      patterns: [/permission denied/i, /\beacces\b/i, /access is denied/i],
    },
    {
      kind: 'device-error',
      patterns: [
        /out of memory/i,
        /cuda/i,
        /device-side assert/i,
        /no gpu/i,
        /torch\.cuda/i,
        /nvidia-smi/i,
        /mlu.*not found/i,
      ],
    },
  ];
  for (const check of checks) {
    const summary = firstMatchingLine(log, check.patterns);
    if (summary) {
      if (check.kind !== 'missing-dependency') return { kind: check.kind, summary };
      // `No module named 'models'` and `No module named 'torch'` look
      // identical here but need opposite fixes, so carry the name out.
      const named = /no module named ['"]?([\w.]+)/i.exec(summary);
      return {
        kind: check.kind,
        summary,
        ...(named?.[1] ? { module: named[1] } : {}),
      };
    }
  }
  const anyLine = log
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return {
    kind: 'unknown',
    summary: anyLine
      ? `exit ${exitCode}: ${redactSecrets(anyLine).slice(0, 200)}`
      : `exit ${exitCode} with no output`,
  };
}

const REPAIR_FAILURE_KINDS: readonly RepairFailureKind[] = [
  'missing-dependency',
  'path-error',
  'syntax-error',
  'permission-error',
  'device-error',
  'timeout',
  'unknown',
];

/** Runtime guard for agent- or test-injected failure classifications. */
export function isRepairFailureKind(value: unknown): value is RepairFailureKind {
  return typeof value === 'string' && (REPAIR_FAILURE_KINDS as readonly string[]).includes(value);
}

/** Parses `git status --porcelain` into repo-relative changed paths. */
export function parsePorcelainPaths(porcelain: string): string[] {
  const paths: string[] = [];
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const body = line.slice(3);
    const path = body.includes(' -> ') ? body.split(' -> ').pop()! : body;
    paths.push(path.trim().replace(/^"|"$/g, ''));
  }
  return paths;
}

/** Generated/virtual artifacts that never count as a semantic diff. */
export function isGeneratedPath(path: string): boolean {
  return (
    /(^|\/)(\.venv|node_modules|__pycache__|\.pytest_cache|\.mypy_cache|build|dist)(\/|$)/.test(
      path,
    ) ||
    /\.pyc$/.test(path) ||
    /\.egg-info(\/|$)/.test(path) ||
    path === 'repair.json'
  );
}

/**
 * Dependency/environment files whose edits are safe compatibility fixes.
 *
 * Split into two categories because the line matters for security:
 * - LOCKFILES and pure dependency lists: only declare versions, cannot execute
 *   code. Safe to auto-accept.
 * - PACKAGING files: `package.json` can carry `scripts`, `Dockerfile` carries
 *   `RUN`, `setup.py`/`pyproject.toml` carry build code. An agent editing
 *   these can inject arbitrary execution. These require code-review.
 */
const SAFE_ENVIRONMENT =
  /(^|\/)(requirements[^/]*\.txt|constraints[^/]*\.txt|[^/]*\.lock|package-lock\.json|yarn\.lock|poetry\.lock|Pipfile\.lock)$/i;
const PACKAGING_CODE =
  /(^|\/)(package\.json|Dockerfile[^/]*|setup\.(py|cfg)|pyproject\.toml|environment[^/]*\.ya?ml|conda\.ya?ml)$/i;

export function isEnvironmentFile(path: string): boolean {
  return SAFE_ENVIRONMENT.test(path) || PACKAGING_CODE.test(path);
}

/** True when the file can carry executable code (requires code-review). */
export function isPackagingCodeFile(path: string): boolean {
  return PACKAGING_CODE.test(path);
}

/**
 * Classifies the worktree diff relative to baseline trust:
 * - `none`: no meaningful changes,
 * - `environment`: only lockfiles/dependency lists changed (safe),
 * - `code-review`: any source/config/packaging-code change → user confirmation
 *   required (plan §C.7: semantic changes must not pass as the original
 *   baseline).
 */
export function classifyChange(paths: string[]): RepairChangeClass {
  const meaningful = paths.filter((p) => !isGeneratedPath(p));
  if (meaningful.length === 0) return 'none';
  // If ANY file can carry executable code, the whole diff needs review —
  // a lockfile-only change is safe, but a single Dockerfile edit is not.
  if (meaningful.some((p) => isPackagingCodeFile(p))) return 'code-review';
  if (meaningful.every((p) => isEnvironmentFile(p))) return 'environment';
  return 'code-review';
}

export interface WorktreeDiff {
  paths: string[];
  patchHash: string | null;
  changeClass: RepairChangeClass;
}

/** Collects the worktree diff vs upstream HEAD (upstream itself stays clean). */
export async function collectWorktreeDiff(worktreeDir: string): Promise<WorktreeDiff> {
  const status = await runGit(['status', '--porcelain'], { cwd: worktreeDir, timeoutMs: 30_000 });
  if (status.code !== 0) {
    throw new IdeaseekError(
      'INVALID_STATE',
      `cannot read worktree status: ${status.out.slice(0, 200)}`,
    );
  }
  const diff = await runGit(['diff', 'HEAD'], { cwd: worktreeDir, timeoutMs: 30_000 });
  const paths = parsePorcelainPaths(status.out).filter((p) => !isGeneratedPath(p));
  const patchHash = paths.length > 0 ? sha256Of(`${status.out}\n---\n${diff.out}`) : null;
  return { paths, patchHash, changeClass: classifyChange(paths) };
}

export interface RunCommandResult {
  exitCode: number;
  timedOut: boolean;
  out: string;
  durationMs: number;
}

/** Runs argv in cwd with a hard timeout; no shell, secrets never passed. */
export function runRepairCommand(
  command: string[],
  cwd: string,
  timeoutMs: number,
  extraEnv?: Record<string, string>,
  /** Live stdout chunks (progress heartbeats, PROGRESS 86). Never throws. */
  onOutput?: (text: string) => void,
): Promise<RunCommandResult> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command[0]!, command.slice(1), {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
      });
    } catch (error) {
      reject(new IdeaseekError('ENV_UNSUPPORTED', String(error)));
      return;
    }
    let out = '';
    child.stdout?.on('data', (chunk) => {
      const text = String(chunk);
      out += text;
      if (onOutput) {
        try {
          onOutput(text);
        } catch {
          // observer failures never break the command
        }
      }
    });
    child.stderr?.on('data', (chunk) => (out += String(chunk)));
    const started = Date.now();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTreeSafe(child.pid);
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        timedOut: false,
        out: `${out}\n[spawn failed: ${error.message}]`,
        durationMs: Date.now() - started,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? -1,
        timedOut,
        out,
        durationMs: Date.now() - started,
      });
    });
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function findRequirementsFile(worktreeDir: string): Promise<string | null> {
  for (const name of ['requirements.txt', 'requirements-locked.txt']) {
    if (await pathExists(join(worktreeDir, name))) return name;
  }
  return null;
}

export interface FixPlan {
  kind: 'none' | 'venv-install' | 'venv-install-inferred' | 'pythonpath-root';
  detail: string;
  /** Validated requirement specs for 'venv-install-inferred'. */
  packages?: string[];
  /** Extra environment for later rounds (pythonpath-root). Never a code edit. */
  env?: Record<string, string>;
}

/**
 * The sys.path entry that makes `module` importable from this tree, or null
 * when the module is not the tree's own code.
 *
 * The search walks the worktree breadth-first to a bounded depth (skipping
 * vendored and generated trees) because conference repos commonly nest their
 * package under a wrapper directory — FedSSA ships `FedSSA/experiments/…`,
 * inside the worktree but not at its root. The old root-only probe reported
 * such a package as external, so planFix fell through to the venv guard and
 * the repair died with "venv already present; failure persists" on a module
 * one directory down. The entry returned is the directory that must go on
 * sys.path: the parent of the package as found, which for a root-level
 * package is the worktree root itself — the behavior before the walk.
 */
async function pythonPathEntryFor(worktreeDir: string, module: string): Promise<string | null> {
  const parts = module.split('.');
  const skip = new Set([
    '.git',
    '.venv',
    'venv',
    'node_modules',
    '__pycache__',
    'site-packages',
    'build',
    'dist',
  ]);
  const resolvesAt = async (base: string): Promise<boolean> => {
    const full = join(base, ...parts);
    return (await pathExists(full)) || (await pathExists(`${full}.py`));
  };
  if (await resolvesAt(worktreeDir)) return worktreeDir;
  // Bounded: 3 levels of nesting covers wrapper/src layouts; 400 probes keep
  // a pathological tree from turning one repair round into a full crawl.
  const MAX_DEPTH = 3;
  const MAX_PROBES = 400;
  let frontier = [worktreeDir];
  let probes = 0;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const next: string[] = [];
    for (const dir of frontier) {
      const entries = await import('node:fs/promises').then(({ readdir }) =>
        readdir(dir, { withFileTypes: true }).catch(() => []),
      );
      const subdirs = entries
        .filter(
          (entry) => entry.isDirectory() && !skip.has(entry.name) && !entry.name.startsWith('.'),
        )
        .map((entry) => join(dir, entry.name))
        .sort();
      for (const subdir of subdirs) {
        if (probes >= MAX_PROBES) break;
        probes += 1;
        if (await resolvesAt(subdir)) return subdir;
        next.push(subdir);
      }
    }
    frontier = next;
    if (frontier.length === 0) break;
  }
  return null;
}

/**
 * Chooses a fix for a classified failure. A requirements file is the preferred
 * route; when the repository ships none (most conference code), an agent
 * inference over the repository's own evidence is tried before giving up, so a
 * missing file no longer ends the repair. Inferred specs are validated by
 * dep-inference before they can ever reach pip.
 */
export async function planFix(
  failure: RepairFailure,
  worktreeDir: string,
  opts: {
    infer?: (
      failure: RepairFailure,
      runOutput: string,
    ) => Promise<{ packages: string[]; notes: string }>;
    allowNetworkInstall?: boolean;
    runOutput?: string;
  } = {},
): Promise<FixPlan> {
  if (failure.kind !== 'missing-dependency') {
    return { kind: 'none', detail: `no automated fix for ${failure.kind}` };
  }
  // First, because it is a different kind of problem: a name that resolves
  // inside the repository needs its directory on the search path, and an
  // existing venv says nothing about that. Checking the venv first made this
  // fix unreachable for any method that had already had dependencies
  // installed. The entry is the package's parent directory as found — the
  // worktree root for a root-level package, the wrapper directory
  // (`FedSSA/`) when the repo nests its code — because that is what has to
  // go on sys.path; the root alone cannot import a nested package.
  const pathEntry = failure.module ? await pythonPathEntryFor(worktreeDir, failure.module) : null;
  if (failure.module && pathEntry) {
    const pathKey =
      Object.keys(process.env).find((key) => key.toUpperCase() === 'PYTHONPATH') ?? 'PYTHONPATH';
    const roots = [pathEntry, worktreeDir].filter(
      (value, index, all) => all.indexOf(value) === index,
    );
    return {
      kind: 'pythonpath-root',
      env: {
        [pathKey]: [...roots, process.env[pathKey] ?? '']
          .filter(Boolean)
          .join(process.platform === 'win32' ? ';' : ':'),
      },
      detail:
        `module ${failure.module} exists inside the worktree — ` +
        `add its directory to PYTHONPATH: ${pathEntry} (no dependency install)`,
    };
  }
  if (await pathExists(join(worktreeDir, '.venv'))) {
    const venvDir = join(worktreeDir, '.venv');
    const healthy = await venvInterpreterRuns(venvDir);
    const declared = await findRequirementsFile(worktreeDir);
    if (!healthy || declared) {
      // A broken venv keeps the original refusal: pip output must not paper
      // over an interpreter that cannot run. A healthy venv with a
      // requirements file also stops — the repo's own dependency list is
      // what this venv is built from, and a failure that persists after it
      // has nothing left to install; re-running the same satisfied install
      // every round would burn the budget without changing the outcome.
      return { kind: 'none', detail: 'venv already present; failure persists' };
    }
    // Healthy venv with no requirements file: the only reachable fix is
    // inference — the venv may simply never have had this package (FedTGP
    // ships no requirements and calmsize is absent from every install
    // list). Refusing here made that fix unreachable for every round after
    // the first, so fall through to the inference path below.
  }
  const requirements = await findRequirementsFile(worktreeDir);
  if (requirements) {
    return {
      kind: 'venv-install',
      detail: `python -m venv .venv && .venv pip install -r ${requirements}`,
    };
  }
  if (!opts.infer) {
    // Saying only "no requirements file" hides the real cause when the caller
    // has no harness wired: the repair silently loses its inference path.
    return {
      kind: 'none',
      detail:
        'no requirements file to install from, and no dependency inference available (no harness configured)',
    };
  }
  if (opts.allowNetworkInstall === false) {
    return {
      kind: 'none',
      detail:
        'no requirements file, and dependency inference needs network access — set runtime.allow_network: true to let the repair agent install into the method venv',
    };
  }
  const inferred = await opts.infer(failure, opts.runOutput ?? '');
  return {
    kind: 'venv-install-inferred',
    packages: inferred.packages,
    detail: `python -m venv .venv && .venv pip install ${inferred.packages.join(' ')} (agent-inferred: ${inferred.notes.slice(0, 160)})`,
  };
}

function venvPython(venvDir: string): string {
  return process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python');
}

/**
 * True when the venv's interpreter actually runs. A directory named `.venv`
 * is not a venv (mkdir-only layouts, half-created installs), and the
 * existing-venv guard must keep refusing those — only a venv that can run
 * python may fall through to the install paths, which reuse it.
 */
async function venvInterpreterRuns(venvDir: string): Promise<boolean> {
  const python = venvPython(venvDir);
  if (!(await pathExists(python))) return false;
  const probe = await runRepairCommand([python, '-c', 'import sys'], venvDir, 15_000);
  return probe.exitCode === 0;
}

function venvPathDir(venvDir: string): string {
  return process.platform === 'win32' ? join(venvDir, 'Scripts') : join(venvDir, 'bin');
}

/**
 * pip mirror from the operator's configuration (runtime.pip_index_url) or, for
 * emergencies and CI, from IDEASEEK_PIP_INDEX_URL.
 *
 * It arrives as pip's own variable rather than as a requirement spec: an agent
 * that could write --index-url could redirect every install to any host, which
 * is why the spec grammar rejects it. A mirror is infrastructure intent, so it
 * comes from the operator — in the config file now, not only in the ambient
 * environment, because an environment variable cannot be reviewed, versioned or
 * audited alongside the project it points at. An unsafe value is dropped
 * instead of trusted: a slow install beats an install pointed at plaintext http
 * or a URL carrying credentials. The environment keeps precedence so an
 * operator can override a committed config without editing it.
 */
export function pipMirrorEnv(
  value = process.env.IDEASEEK_PIP_INDEX_URL,
  configValue?: string,
): Record<string, string> | undefined {
  return pipMirrorFor(value?.trim() ? value : configValue);
}

/** Shared validation for both sources; see `pipMirrorEnv`. */
export function pipMirrorFor(value?: string): Record<string, string> | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined;
  return { PIP_INDEX_URL: url.toString() };
}

/**
 * Creates the method venv and installs into it. Shared by repair and
 * reproduce: two copies of this drifted apart, and reproduce ended up running
 * checks with the system python while repair had installed dependencies into a
 * venv it never used. One implementation, one policy.
 */
export async function ensureMethodVenv(
  worktreeDir: string,
  opts: {
    requirementsFile?: string;
    packages?: string[];
    installTimeoutMs?: number;
    python?: string;
    /** runtime.pip_index_url of the calling project (see `pipMirrorEnv`). */
    pipIndexUrl?: string;
  } = {},
): Promise<{ ok: boolean; detail: string; venvDir: string }> {
  const venvDir = join(worktreeDir, '.venv');
  const python = opts.python ?? 'python';
  const create = await runRepairCommand([python, '-m', 'venv', '.venv'], worktreeDir, 180_000);
  if (create.exitCode !== 0) {
    // Some hosts only expose python3.
    const retry = await runRepairCommand(['python3', '-m', 'venv', '.venv'], worktreeDir, 180_000);
    if (retry.exitCode !== 0) {
      // An empty output is itself a fact worth stating. FDG's idea runs logged
      // `venv create failed: ` with nothing after the colon — the reader could
      // not tell "python produced no diagnostic" from "we never ran anything",
      // and neither remedy follows. Exit codes and the interpreters actually
      // attempted are what makes the failure actionable on a host where the
      // failure is invisible (group policy, missing store alias, sandbox denial).
      const evidence = (retry.out || create.out).trim();
      return {
        ok: false,
        detail: redactSecrets(
          `venv create failed: "${python} -m venv .venv" exited ${create.exitCode} and ` +
            `"python3 -m venv .venv" exited ${retry.exitCode}; ` +
            (evidence
              ? `last output: ${evidence.slice(-400)}`
              : 'neither produced any output, which usually means the interpreter is a Windows ' +
                'store alias or venv is blocked by policy rather than the project being broken'),
        ),
        venvDir,
      };
    }
  }
  const installArgs = [venvPython(venvDir), '-m', 'pip', 'install', '--disable-pip-version-check'];
  // Mirror selection travels as pip's own environment variable, never as a
  // requirement spec: --index-url inside a requirements file or an inferred
  // package list would mean an agent could redirect installs to any host, and
  // the spec grammar deliberately rejects it. A mirror is infrastructure
  // intent, so it comes from the operator's environment.
  const installEnv = pipMirrorEnv(undefined, opts.pipIndexUrl);
  if (opts.requirementsFile) {
    installArgs.push('-r', opts.requirementsFile);
  } else if (opts.packages && opts.packages.length > 0) {
    // argv array, never a shell string: an inferred spec cannot become a command.
    installArgs.push(...opts.packages);
  } else {
    return { ok: true, detail: 'venv created (nothing to install)', venvDir };
  }
  const install = await runRepairCommand(
    installArgs,
    worktreeDir,
    opts.installTimeoutMs ?? 600_000,
    installEnv,
  );
  if (install.exitCode !== 0) {
    return {
      ok: false,
      detail: redactSecrets(`pip install failed: ${install.out.slice(-400)}`),
      venvDir,
    };
  }
  return { ok: true, detail: `installed into ${venvDir}`, venvDir };
}

/** Applies a planned fix inside the worktree only (never upstream/system). */
export async function applyFix(
  plan: FixPlan,
  worktreeDir: string,
  opts: { installTimeoutMs?: number; python?: string; pipIndexUrl?: string } = {},
): Promise<{ ok: boolean; detail: string }> {
  if (plan.kind !== 'venv-install' && plan.kind !== 'venv-install-inferred') {
    return { ok: true, detail: plan.detail };
  }
  if (plan.kind === 'venv-install-inferred' && (!plan.packages || plan.packages.length === 0)) {
    return { ok: false, detail: 'inferred plan carries no packages' };
  }
  const requirements =
    plan.kind === 'venv-install' ? await findRequirementsFile(worktreeDir) : undefined;
  if (plan.kind === 'venv-install' && !requirements) {
    return { ok: false, detail: 'requirements file vanished before install' };
  }
  const applied = await ensureMethodVenv(worktreeDir, {
    requirementsFile: requirements ?? undefined,
    packages: plan.packages,
    installTimeoutMs: opts.installTimeoutMs,
    python: opts.python,
    pipIndexUrl: opts.pipIndexUrl,
  });
  return { ok: applied.ok, detail: applied.ok ? plan.detail : applied.detail };
}

/**
 * Prepends an existing worktree venv to PATH so entries resolve its python.
 * Only call after confirming `<worktree>/.venv` exists.
 */
export function venvEnv(worktreeDir: string): Record<string, string> {
  const dir = venvPathDir(join(worktreeDir, '.venv'));
  // The key must match the spelling actually present in the environment.
  // Spreading `{ ...process.env, Path }` over an existing `PATH` produces two
  // entries, the child keeps the original, and the venv the repair just
  // installed is silently never used (reproduced on Windows + Git Bash).
  const pathKey =
    Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ??
    (process.platform === 'win32' ? 'Path' : 'PATH');
  const sep = process.platform === 'win32' ? ';' : ':';
  return { [pathKey]: `${dir}${sep}${process.env[pathKey] ?? ''}` };
}

export interface ExecuteRepairInput {
  projectRoot: string;
  methodId: string;
  worktreeDir: string;
  entry: string[];
  maxRounds: number;
  timeoutMs: number;
  /** Crash-safe persistence; called after every round. */
  store: {
    load(): Promise<RepairRecord | null>;
    save(record: RepairRecord): Promise<void>;
  };
  /**
   * Proposes pip specs when the repository ships no requirements file. Receives
   * the classified failure and the command output, so the caller does not have
   * to re-read logs. Omitted callers keep the previous behaviour (block
   * instead of guessing).
   */
  inferDependencies?: (
    failure: RepairFailure,
    runOutput: string,
  ) => Promise<{ packages: string[]; notes: string }>;
  /**
   * Optional agent classifier for failed rounds (P2 判断面 agent 化). The
   * caller receives the log, exit code and timeout flag and may return a
   * classification; null, a throw, or anything that fails validation here
   * leaves the keyword classifier's answer in place. Timeout never reaches
   * the hook — a fired timer is a fact, not a judgment.
   */
  classifyFailure?: (
    log: string,
    exitCode: number,
    timedOut: boolean,
  ) => Promise<RepairFailure | null>;
  /** False blocks installs that need network egress. */
  allowNetworkInstall?: boolean;
  /** runtime.pip_index_url: installs use pip's own variable, never a spec flag. */
  pipIndexUrl?: string;
}

export interface ExecuteRepairResult {
  record: RepairRecord;
  /** Terminal reason the loop stopped. */
  outcome: RepairRoundOutcome;
  lastFailure: RepairFailure | null;
  roundsRun: number;
}

function isTerminal(outcome: RepairRoundOutcome): boolean {
  return outcome !== 'in-progress';
}

/**
 * Classifies one failed round: the keyword table is the mechanical prior and
 * the fallback, an injected agent hook may correct it, and the hook's output
 * is re-validated here — this file trusts no classifier blindly. Timeout
 * short-circuits before the hook: the executor's timer decided it, and a
 * classifier claiming timeout without a fired timer asserts something the
 * executor already knows to be false.
 */
async function classifyRoundFailure(
  input: ExecuteRepairInput,
  run: RunCommandResult,
): Promise<RepairFailure> {
  const mechanical = classifyRepairFailure(run.out, run.exitCode, run.timedOut);
  if (run.timedOut || !input.classifyFailure) return mechanical;
  try {
    const judged = await input.classifyFailure(run.out, run.exitCode, run.timedOut);
    if (!judged || !isRepairFailureKind(judged.kind)) return mechanical;
    if (judged.kind === 'timeout') return mechanical;
    if (typeof judged.summary !== 'string') return mechanical;
    const summary = redactSecrets(judged.summary).slice(0, 300).trim();
    if (!summary) return mechanical;
    const module =
      typeof judged.module === 'string' &&
      /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(judged.module)
        ? judged.module
        : undefined;
    return { kind: judged.kind, summary, ...(module ? { module } : {}) };
  } catch {
    // Any agent failure leaves the mechanical classification in place.
    return mechanical;
  }
}

/**
 * Runs the repair loop: each round runs the entry, classifies a failure,
 * plans/applies a safe fix, and persists the attempt before continuing.
 * A terminal record from a previous session is reset (new session); an
 * in-progress record resumes at the next round (crash recovery).
 */
export async function executeRepair(input: ExecuteRepairInput): Promise<ExecuteRepairResult> {
  if (input.entry.length === 0) {
    throw new IdeaseekError('INVALID_ARGUMENT', 'repair entry command is empty');
  }
  if (input.maxRounds < 1 || input.maxRounds > 10) {
    throw new IdeaseekError('INVALID_ARGUMENT', '--rounds must be between 1 and 10');
  }
  const now = Date.now();
  let record = await input.store.load();
  if (!record || isTerminal(record.outcome)) {
    record = {
      methodId: input.methodId,
      budget: { maxRounds: input.maxRounds, timeoutMs: input.timeoutMs },
      startedAt: now,
      updatedAt: now,
      attempts: [],
      outcome: 'in-progress',
    };
  } else {
    // Resume: budget flags come from this invocation.
    record.budget = { maxRounds: input.maxRounds, timeoutMs: input.timeoutMs };
  }

  let lastFailure: RepairFailure | null = null;
  let roundsRun = 0;
  /** Environment changes applied by earlier rounds (PYTHONPATH etc.). */
  const accumulatedEnv: Record<string, string> = { ...(record.env ?? {}) };

  while (true) {
    const round = record.attempts.length + 1;
    if (round > record.budget.maxRounds) {
      record.outcome = 'blocked-budget';
      break;
    }
    // Recompute each round: a fix may have just created the venv.
    const venvReady = await pathExists(join(input.worktreeDir, '.venv'));
    const run = await runRepairCommand(
      input.entry,
      input.worktreeDir,
      record.budget.timeoutMs,
      await mergeRunEnv(input.projectRoot, {
        ...(venvReady ? venvEnv(input.worktreeDir) : {}),
        // Fixes that only change the environment (PYTHONPATH) accumulate here;
        // without this the next round would repeat the identical failure.
        ...accumulatedEnv,
      }),
    );
    roundsRun += 1;
    const logName = `repair-${input.methodId}-r${round}.log`;
    const logPath = `.research/logs/${logName}`;
    await writeRepairLog(input.projectRoot, logName, input.entry, run.exitCode, run.out);

    if (run.exitCode === 0 && !run.timedOut) {
      record.attempts.push({
        round,
        at: Date.now(),
        durationMs: run.durationMs,
        command: input.entry,
        exitCode: 0,
        timedOut: false,
        fixApplied: 'none',
        logPath,
      });
      record.outcome = 'passed';
      record.updatedAt = Date.now();
      await input.store.save(record);
      break;
    }

    const failure = await classifyRoundFailure(input, run);
    lastFailure = failure;
    const plan = await planFix(failure, input.worktreeDir, {
      infer: input.inferDependencies,
      allowNetworkInstall: input.allowNetworkInstall,
      runOutput: run.out,
    });
    const attempt: RepairAttempt = {
      round,
      at: Date.now(),
      durationMs: run.durationMs,
      command: input.entry,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      failureKind: failure.kind,
      failureSummary: failure.summary,
      fixApplied: plan.kind,
      logPath,
    };
    record.attempts.push(attempt);
    record.updatedAt = Date.now();
    await input.store.save(record);

    if (plan.kind === 'none') {
      record.outcome = 'blocked-no-fix';
      break;
    }
    const applied = await applyFix(plan, input.worktreeDir, {
      pipIndexUrl: input.pipIndexUrl,
    });
    attempt.fixOk = applied.ok;
    attempt.fixDetail = applied.detail;
    record.updatedAt = Date.now();
    await input.store.save(record);
    if (!applied.ok) {
      record.outcome = 'blocked-fix-failed';
      break;
    }
    if (plan.env) {
      Object.assign(accumulatedEnv, plan.env);
      record.env = { ...accumulatedEnv };
    }
    // Loop continues: next round re-runs the entry with the fix in place.
  }

  record.updatedAt = Date.now();
  await input.store.save(record);
  return { record, outcome: record.outcome, lastFailure, roundsRun };
}

/** File-backed store for comparisons/<id>/repair.json (atomic, per round). */
export function repairStore(
  projectRoot: string,
  methodId: string,
): { load(): Promise<RepairRecord | null>; save(record: RepairRecord): Promise<void> } {
  const path = join(projectRoot, 'comparisons', methodId, 'repair.json');
  return {
    async load() {
      try {
        const { readFile } = await import('node:fs/promises');
        const raw = await readFile(path, 'utf8');
        return JSON.parse(raw) as RepairRecord;
      } catch {
        return null;
      }
    },
    async save(record) {
      await ensureDir(join(projectRoot, 'comparisons', methodId));
      await writeFileAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
    },
  };
}

/** Writes the full redacted round log to .research/logs/. */
export async function writeRepairLog(
  projectRoot: string,
  fileName: string,
  command: string[],
  exitCode: number,
  out: string,
): Promise<string> {
  const dir = join(projectRoot, '.research', 'logs');
  await ensureDir(dir);
  const path = join(dir, fileName);
  await writeFileAtomic(
    path,
    `$ ${command.join(' ')}\n(exit ${exitCode})\n\n${redactSecrets(out)}`,
  );
  return path;
}

/** Guard: refuses to run repair against a missing worktree. */
export async function assertWorktree(worktreeDir: string): Promise<void> {
  try {
    const info = await stat(worktreeDir);
    if (!info.isDirectory()) throw new Error('not a directory');
  } catch {
    throw new IdeaseekError(
      'DEPENDENCY_NOT_MET',
      `worktree not found at ${worktreeDir}; import the method first`,
    );
  }
}
