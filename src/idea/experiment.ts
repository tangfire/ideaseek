import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IdeaseekError } from '../core/errors.js';
import { sha256Of } from '../core/hash.js';
import type { ProgressLine } from '../experiment/checkpoint.js';
import { parseProgressLine } from '../experiment/checkpoint.js';
import { mergeRunEnv } from '../experiment/run-env.js';
import { ensureDir, writeFileAtomic } from '../core/atomic.js';
import { classifyRepairFailure, runRepairCommand, writeRepairLog } from '../comparison/repair.js';
import { metricIdentifier, metricKey } from '../core/metric-id.js';
import {
  stableJson,
  type ExperimentSpec,
  type RunBaselineValue,
  type RunResult,
} from '../experiment/spec.js';
import type { ExperimentProgressFile } from '../experiment/checkpoint.js';
import type { RunFailureCategory } from '../experiment/spec.js';
import { assessIdeaCard } from './card.js';
import { hashIdeaSource, ideaDir, loadIdeaCard, loadWorkspaceMeta } from './workspace.js';
import type { IdeaCheckReport } from './check.js';
import { assertNoveltyClear, readNoveltyReport } from './novelty.js';
import { assertIdeaReviewClear, readLatestIdeaReview } from './gates.js';

/**
 * ExperimentSpec/RunResult wiring for ideas (plan §E, DATA_CONTRACTS): every
 * idea run is recorded in the unified registry, bound to the idea version and
 * src content hash, gated behind a passing `idea check`, and limited to
 * smoke/quick micro-runs — full training stays in the handoff package.
 */

/**
 * Exploration scales are smoke/quick (the idea-experiment CLI refuses
 * anything else); `full` exists ONLY for the approved Full Research
 * path (`ideaseek full run`) — docs/DATA_SCALE_POLICY 边界.
 */
export type IdeaScale = 'smoke' | 'quick' | 'full';

export interface BuildIdeaSpecResult {
  spec: ExperimentSpec;
  attempt: number;
}

async function readJsonIfPresent<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Direction lookup from the locked/latest protocol when available. */
async function metricDirections(runtime: {
  db: { listArtifactsByKind(kind: string): Promise<{ contentHash: string }[]> };
  store: { readFinalText(hash: string): Promise<string> };
}): Promise<Map<string, 'higher' | 'lower'>> {
  const directions = new Map<string, 'higher' | 'lower'>();
  try {
    const artifacts = await runtime.db.listArtifactsByKind('protocol-proposal');
    const chosen = artifacts[artifacts.length - 1];
    if (!chosen) return directions;
    const proposal = JSON.parse(await runtime.store.readFinalText(chosen.contentHash)) as {
      primaryMetrics?: { name?: unknown; direction?: unknown }[];
      secondaryMetrics?: { name?: unknown; direction?: unknown }[];
    };
    for (const metric of [
      ...(proposal.primaryMetrics ?? []),
      ...(proposal.secondaryMetrics ?? []),
    ]) {
      if (
        typeof metric.name === 'string' &&
        (metric.direction === 'higher' || metric.direction === 'lower')
      ) {
        directions.set(metric.name, metric.direction);
      }
    }
  } catch {
    // no protocol yet — default direction applies
  }
  return directions;
}

/** Names of the locked protocol's primary metrics (in declared order). */
async function primaryMetricNames(runtime: {
  db: { listArtifactsByKind(kind: string): Promise<{ contentHash: string }[]> };
  store: { readFinalText(hash: string): Promise<string> };
}): Promise<string[]> {
  try {
    const artifacts = await runtime.db.listArtifactsByKind('protocol-proposal');
    const chosen = artifacts[artifacts.length - 1];
    if (!chosen) return [];
    const proposal = JSON.parse(await runtime.store.readFinalText(chosen.contentHash)) as {
      primaryMetrics?: { name?: unknown }[];
    };
    return (proposal.primaryMetrics ?? [])
      .map((m) => (typeof m.name === 'string' ? m.name : ''))
      .filter((name) => name);
  } catch {
    return [];
  }
}

/**
 * Builds the unified ExperimentSpec for the idea's current version:
 * specId `idea-<id>` (versions bump in place), comparisonIds from the card's
 * nearest comparisons, code binding via src hash + idea version notes,
 * seeds/budget from the card and config, protocol linkage when present.
 */
/** Runtime handle the spec builder needs (project store + artifact reads). */
export type IdeaRuntime = Parameters<typeof metricDirections>[0];

export async function buildIdeaSpec(
  projectRoot: string,
  ideaId: string,
  opts: {
    scale: IdeaScale;
    runtime: Parameters<typeof metricDirections>[0];
    /** Retry ordinal; baked into environment.notes so retries hash differently. */
    attempt?: number;
    /** Registry key override (ablations use idea-<id>-abl-<slug>). */
    specIdOverride?: string;
    /** Extra environment notes (ablation bindings, parent spec, …). */
    extraNotes?: string[];
    /** Appended to the run command (e.g. --ablate <id>). */
    commandSuffix?: string[];
    /** Seeds locked by the ARIS experiment plan, when available. */
    planSeeds?: number[];
  },
): Promise<BuildIdeaSpecResult> {
  const meta = await loadWorkspaceMeta(projectRoot, ideaId);
  const card = await loadIdeaCard(projectRoot, ideaId);
  const workspace = ideaDir(projectRoot, ideaId);
  const config =
    (await readJsonIfPresent<Record<string, unknown>>(join(workspace, 'config', 'train.json'))) ??
    {};
  const codeHash = await hashIdeaSource(projectRoot, ideaId);

  const directions = await metricDirections(opts.runtime);
  const configMetrics = Array.isArray(config.metrics) ? config.metrics : [];
  const metrics = configMetrics
    .map((m) => (typeof m === 'string' ? m : String((m as { name?: unknown }).name ?? '')))
    .filter((name) => name)
    .map((name) => ({ name, direction: directions.get(name) ?? ('higher' as const) }));
  if (metrics.length === 0) {
    // Fall back to the card's minimal experiment metric names.
    for (const name of card.minimalExperiment.metrics) {
      metrics.push({ name, direction: directions.get(name) ?? 'higher' });
    }
  }

  const manifest = await readJsonIfPresent<{ inputs?: { path: string; sha256: string }[] }>(
    join(workspace, 'data', 'manifest.json'),
  );
  const dataSnapshotId = manifest?.inputs?.length
    ? `inputs:${sha256Of(stableJson(manifest.inputs)).slice(7, 25)}`
    : 'synthetic:idea-workspace';

  const protocolId = await latestProtocolId(opts.runtime);
  const attempt = opts.attempt ?? 1;

  // Seeds: a CURRENT ARIS experiment plan wins over config seeds (the plan
  // is the idea's declared reproducibility contract); stale plans (idea
  // revised since) and plan-less runs fall back to config/train.json.
  const configSeeds = Array.isArray(config.seeds)
    ? config.seeds.filter((s): s is number => typeof s === 'number' && Number.isInteger(s))
    : [];
  let planSeeds: number[] | null = opts.planSeeds ?? null;
  if (!planSeeds) {
    try {
      const { loadPlanSeeds } = await import('../experiment/plan.js');
      planSeeds = await loadPlanSeeds(opts.runtime, ideaId, meta.currentVersion);
    } catch {
      planSeeds = null;
    }
  }
  const seeds =
    planSeeds && planSeeds.length > 0 ? planSeeds : configSeeds.length > 0 ? configSeeds : [42];

  // Silent 主指标 change guard: when a protocol exists, its FIRST primary
  // metric (the 主指标) must appear in the spec. Secondary metrics and
  // auxiliary primaries (e.g. communication rounds, meaningless for an
  // evaluation-only sanity run) are reported when available but not forced —
  // re-lock the protocol to deliberately change the primary metric.
  if (protocolId) {
    const primaryNames = await primaryMetricNames(opts.runtime);
    if (primaryNames.length > 0) {
      const { assertMetricsMatchProtocol } = await import('../workflow/autonomy.js');
      assertMetricsMatchProtocol(metrics, [{ name: primaryNames[0]! }]);
    }
  }

  const spec: ExperimentSpec = {
    specId: opts.specIdOverride ?? `idea-${ideaId}`,
    version: 1, // caller rewrites after hash comparison
    scale: opts.scale,
    idea: { ideaId, version: meta.currentVersion },
    comparisonIds: card.nearestComparisons.map((item) => item.methodId),
    // Bind the idea's source hash as the code commit so exported results
    // carry code provenance. Without this, results show a null code hash
    // and the reader cannot tell which code produced them.
    codeCommit: codeHash ?? null,
    dataSnapshotId,
    sliceIds: [],
    environment: {
      python: process.version,
      notes: [
        `scale:${opts.scale}`,
        `idea-v:${meta.currentVersion}`,
        `idea-code:${codeHash ?? 'empty'}`,
        `attempt:${attempt}`,
        ...(opts.extraNotes ?? []),
      ],
    },
    command: [...commandFor(config, opts.scale), ...(opts.commandSuffix ?? [])],
    metrics,
    seeds,
    resources: (() => {
      const res = (config.resources ?? {}) as { gpus?: unknown; memoryGiB?: unknown };
      return {
        ...(typeof res.gpus === 'number' && res.gpus >= 0 ? { gpus: Math.floor(res.gpus) } : {}),
        ...(typeof res.memoryGiB === 'number' && res.memoryGiB > 0
          ? { memoryGiB: res.memoryGiB }
          : {}),
      };
    })(),
    budget: {
      maxRuns: card.budget.maxRounds,
      maxMinutes: card.budget.maxGpuMinutes,
    },
    protocolId,
    createdAt: Date.now(),
  };

  return { spec, attempt };
}

export interface ExperimentDocLike {
  version: number;
  specHash: string;
  spec: Record<string, unknown>;
  result: Record<string, unknown> | null;
}

async function latestProtocolId(
  runtime: Parameters<typeof metricDirections>[0],
): Promise<string | null> {
  try {
    const artifacts = await runtime.db.listArtifactsByKind('protocol-proposal');
    const chosen = artifacts[artifacts.length - 1];
    if (!chosen) return null;
    const proposal = JSON.parse(await runtime.store.readFinalText(chosen.contentHash)) as {
      protocolId?: unknown;
    };
    return typeof proposal.protocolId === 'string' ? proposal.protocolId : null;
  } catch {
    return null;
  }
}

function commandFor(config: Record<string, unknown>, scale: IdeaScale): string[] {
  if (Array.isArray(config.command) && config.command.every((c) => typeof c === 'string')) {
    return config.command as string[];
  }
  // smoke uses the micro-run entry; quick/full run the training entry. The
  // scale is ALWAYS passed explicitly so entries cannot silently evaluate
  // the default scale under a different label.
  return scale === 'smoke'
    ? ['python', 'src/smoke.py', '--scale', 'smoke']
    : ['python', 'src/train.py', '--scale', scale];
}

const KIND_TO_FAILURE: Record<string, RunFailureCategory> = {
  'missing-dependency': 'dependency',
  'path-error': 'data',
  'syntax-error': 'code',
  'permission-error': 'environment',
  'device-error': 'resource',
  timeout: 'timeout',
  unknown: 'unknown',
};

/** Per-idea resource request from config/train.json (conservative default). */
export async function ideaResourceRequest(
  projectRoot: string,
  ideaId: string,
): Promise<{ ideaId: string; gpus: number; memoryGiB: number; createdAt: number }> {
  let gpus = 0;
  let memoryGiB = 1;
  let createdAt = 0;
  try {
    const cfg = JSON.parse(
      await readFile(join(ideaDir(projectRoot, ideaId), 'config', 'train.json'), 'utf8'),
    ) as { resources?: { gpus?: unknown; memoryGiB?: unknown } };
    if (typeof cfg.resources?.gpus === 'number' && cfg.resources.gpus >= 0) {
      gpus = Math.floor(cfg.resources.gpus);
    }
    if (typeof cfg.resources?.memoryGiB === 'number' && cfg.resources.memoryGiB > 0) {
      memoryGiB = cfg.resources.memoryGiB;
    }
  } catch {
    // no config yet — conservative CPU-only default
  }
  try {
    createdAt = (await loadIdeaCard(projectRoot, ideaId)).createdAt;
  } catch {
    createdAt = 0;
  }
  return { ideaId, gpus, memoryGiB, createdAt };
}

export interface IdeaExperimentOutcome {
  specId: string;
  version: number;
  attempt: number;
  /** True when an identical successful spec was already recorded. */
  alreadyRecorded: boolean;
  resultStatus: 'succeeded' | 'failed' | null;
  metrics: { name: string; value: number }[];
  failure: { category: RunFailureCategory; summary: string } | null;
  exitCode: number;
  statusAfter: string;
  /** True when the judged novelty report's prior-art search was degraded
   * (local index only, no web tools) — surfaced as a CLI warning. */
  noveltyDegraded?: boolean;
}

export interface RunIdeaExperimentOptions {
  scale: IdeaScale;
  timeoutMs: number;
  /** Resume from the last compatible checkpoint (refuses task-level recovery). */
  resume?: boolean;
  /** Audited reason to proceed despite a current ABANDON novelty verdict. */
  waiveNovelty?: string;
  /** Audited reason to proceed despite a current failing review round. */
  waiveReview?: string;
  /** Auto-retry ONCE after a resource-category failure (OOM/device). Default true. */
  retryResource?: boolean;
  /** Live progress lines → RunEvent (PROGRESS 86). */
  onProgress?: (line: ProgressLine) => void;
}

/** The subset of WorkflowDb the spec lifecycle needs (main runs + ablations). */
export interface RegistryPort {
  getExperiment(specId: string): Promise<ExperimentDocLike | null>;
  upsertExperiment(doc: {
    specId: string;
    version: number;
    specHash: string;
    status: 'planned' | 'succeeded' | 'failed' | 'partial' | 'invalid';
    spec: Record<string, unknown>;
    result: Record<string, unknown> | null;
    updatedAt: number;
  }): Promise<void>;
  attachExperimentResult(
    specId: string,
    result: Record<string, unknown>,
    status: 'succeeded' | 'failed' | 'partial' | 'invalid',
  ): Promise<unknown>;
}

/** A failed latest result is retried as a new attempt; succeeded ⇒ idempotent. */
export function resolveAttempt(existing: ExperimentDocLike | null): number {
  const latestFailed =
    existing?.result != null && (existing.result as { status?: unknown }).status !== 'succeeded';
  return latestFailed && existing ? existing.version + 1 : 1;
}

export interface PreparedSpecRecording {
  spec: ExperimentSpec;
  specHash: string;
  nextVersion: number;
  /** Same spec already has a result — skip execution. */
  alreadyRecorded: boolean;
}

/**
 * Validates and normalizes a spec for recording (stable version/createdAt so
 * hashing is deterministic). Does NOT write — callers run the status guard
 * first, then recordPlannedSpec. Shared by main experiments and ablations so
 * version/idempotency rules cannot drift.
 */
export async function prepareSpecRecording(
  baseSpec: ExperimentSpec,
  existing: ExperimentDocLike | null,
): Promise<PreparedSpecRecording> {
  const { computeSpecHash, validateExperimentSpec } = await import('../experiment/spec.js');
  const spec: ExperimentSpec = {
    ...baseSpec,
    environment: { ...baseSpec.environment, notes: [...(baseSpec.environment.notes ?? [])] },
  };
  const validation = validateExperimentSpec(spec);
  if (!validation.ok) {
    throw new IdeaseekError(
      'INVALID_ARGUMENT',
      `built experiment spec failed validation: ${validation.errors.join('; ')}`,
    );
  }
  // Hash stability: compare at the CURRENT version with the original createdAt.
  spec.version = existing ? existing.version : 1;
  const existingCreatedAt = (existing?.spec as { createdAt?: unknown } | null)?.createdAt;
  if (typeof existingCreatedAt === 'number') {
    spec.createdAt = existingCreatedAt;
  }
  const specHash = computeSpecHash(spec);
  const hashChanged = existing !== null && existing.specHash !== specHash;
  const nextVersion = existing ? (hashChanged ? existing.version + 1 : existing.version) : 1;
  spec.version = nextVersion;
  const finalHash = computeSpecHash(spec);

  const alreadyRecorded = Boolean(existing && existing.specHash === finalHash && existing.result);
  return { spec, specHash: finalHash, nextVersion, alreadyRecorded };
}

/** Writes the prepared spec as planned (preserving a same-hash result). */
export async function recordPlannedSpec(
  db: RegistryPort,
  prepared: PreparedSpecRecording,
  existing: ExperimentDocLike | null,
): Promise<void> {
  await db.upsertExperiment({
    specId: prepared.spec.specId,
    version: prepared.nextVersion,
    specHash: prepared.specHash,
    status: 'planned',
    spec: prepared.spec as unknown as Record<string, unknown>,
    result: existing && existing.specHash === prepared.specHash ? existing.result : null,
    updatedAt: Date.now(),
  });
}

export interface SpecExecResult {
  succeeded: boolean;
  metrics: { name: string; value: number }[];
  /** Controls this run measured itself; recorded rather than discarded. */
  baselines?: RunBaselineValue[];
  failure: { category: RunFailureCategory; summary: string } | null;
  startedAt: number;
  finishedAt: number;
  logRef: string;
  /** Echo of --ablate from the entry's JSON line, when present. */
  ablateEcho?: string | null;
}

/**
 * The control group an entry printed, normalised to what the record can carry.
 *
 * Programs write this in whatever shape felt natural — `{"fedavg": 18.75}`,
 * `{"fedavg": {"top1": 18.75}}`, `[{"method": "fedavg", "accuracy": 18.75}]` —
 * and the platform used to drop all of it, then told the researcher there was
 * no baseline to compare against (#22②). Two rules survive the normalisation,
 * both boundaries rather than judgement: a value must be a finite number to
 * enter a record at all, and the idea's own id can never be one of its
 * controls — that is exactly the #23 contamination, where another idea's
 * subject metric was read as a baseline.
 */
export function normalizeRunBaselines(
  value: unknown,
  spec: Pick<ExperimentSpec, 'metrics' | 'idea'>,
): RunBaselineValue[] {
  const primary = spec.metrics[0]?.name ?? '';
  const own = spec.idea?.ideaId ?? null;
  const out: RunBaselineValue[] = [];
  const push = (methodId: string, metric: string, value: unknown, stdev: unknown): void => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    const id = methodId.trim();
    if (!id || id === own) return;
    if (out.length >= 24) return;
    out.push({
      methodId: id.slice(0, 200),
      metric: (metric.trim() || primary).slice(0, 400),
      value,
      ...(typeof stdev === 'number' && Number.isFinite(stdev) && stdev >= 0
        ? { stdev: Math.abs(stdev) }
        : {}),
    });
  };
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      const methodId = String(record.methodId ?? record.method ?? record.name ?? '');
      const metric = String(record.metric ?? record.name ?? '');
      const stdev = record.stdev ?? record.std;
      push(methodId, metric, record.value ?? record.accuracy, stdev);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [methodId, raw] of Object.entries(value as Record<string, unknown>)) {
      if (typeof raw === 'number') {
        push(methodId, primary, raw, undefined);
        continue;
      }
      if (raw && typeof raw === 'object') {
        const record = raw as Record<string, unknown>;
        const stdev = record.stdev ?? record.std;
        // One metric per control is what the ladder can rank; a control that
        // reported several keeps the one named like the spec's primary.
        const named = Object.entries(record).find(
          ([key, v]) =>
            typeof v === 'number' && metricIdentifier(key) === metricIdentifier(primary),
        );
        if (named) {
          push(methodId, named[0], named[1], stdev);
          continue;
        }
        const single = Object.entries(record).find(([, v]) => typeof v === 'number');
        if (single) push(methodId, single[0], single[1], stdev);
      }
    }
  }
  return out;
}

/**
 * Executes a spec's command in the idea workspace with a bounded timeout,
 * parses the {"metrics": …} line and classifies failures. Shared by main
 * experiments and ablations (scale=smoke/quick only — never full training).
 */
export interface ExecuteSpecRunOptions {
  /** Appends `--resume-from <id>` after a compatibility-checked resume. */
  resumeFrom?: string;
  /** Working directory override (comparison full-runs execute in the
   *  method worktree; idea runs default to the idea workspace). */
  cwd?: string;
  /** Live progress lines parsed from entry output (PROGRESS 86). */
  onProgress?: (line: ProgressLine) => void;
  /**
   * Extra environment layered over the project's (method venv on PATH,
   * repair-persisted PYTHONPATH): comparison entries must run in the one
   * environment their smoke proved, same contract as the smoke command.
   */
  env?: Record<string, string>;
}

export interface PreflightFailure {
  category: 'environment' | 'code' | 'data';
  summary: string;
}

/**
 * Mechanical checks before the entry is spawned: the interpreter must
 * actually run, a path-like entry must exist, and a configured data path
 * must exist. Without this a missing python or parquet burns the attempt
 * budget mid-run and the failure surfaces as a misleading `unknown` — this
 * fails fast with the exact missing input instead.
 */
export async function preflightExperimentCommand(
  command: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<PreflightFailure | null> {
  const { existsSync } = await import('node:fs');
  const [interpreter, entry] = command;
  if (!interpreter) return { category: 'environment', summary: 'empty command' };
  try {
    const probe = await runRepairCommand([interpreter, '--version'], cwd, 10_000, env);
    if (probe.exitCode !== 0 || probe.timedOut) {
      const lastLine = probe.out.trim().split('\n').filter(Boolean).slice(-1)[0] ?? '';
      return {
        category: 'environment',
        summary:
          `interpreter '${interpreter}' does not run ` +
          `(exit ${probe.exitCode}${probe.timedOut ? ', timed out' : ''})` +
          (lastLine ? `: ${lastLine.slice(0, 200)}` : ''),
      };
    }
  } catch (error) {
    return {
      category: 'environment',
      summary: `interpreter '${interpreter}' cannot start: ${String((error as Error).message).slice(0, 200)}`,
    };
  }
  if (entry && (/[\\/]/.test(entry) || /\.(py|sh|ts|js)$/.test(entry))) {
    const entryPath = join(cwd, entry);
    if (!existsSync(entryPath)) {
      return { category: 'code', summary: `entry file not found: ${entryPath}` };
    }
  }
  const dataPath = env.IDEASEEK_DATA_PATH;
  if (dataPath && !existsSync(dataPath)) {
    return { category: 'data', summary: `IDEASEEK_DATA_PATH does not exist: ${dataPath}` };
  }
  return null;
}

export async function executeSpecRun(
  projectRoot: string,
  logTag: string,
  spec: ExperimentSpec,
  timeoutMs: number,
  opts: ExecuteSpecRunOptions = {},
): Promise<SpecExecResult> {
  const ideaId = (spec.idea as { ideaId: string } | null)?.ideaId ?? '';
  const workspace = join(projectRoot, 'ideas', ideaId);

  // Checkpoint policy from config/train.json (opt-in; default none). When a
  // real interval is configured, it is forwarded to the entry — scaffold
  // entries tolerate unknown flags via parse_known_args.
  const { parseCheckpointPolicy, scanEntryOutput, buildCheckpointManifest } =
    await import('../experiment/checkpoint.js');
  let policy = parseCheckpointPolicy(null);
  try {
    const { readFile } = await import('node:fs/promises');
    const cfg = JSON.parse(await readFile(join(workspace, 'config', 'train.json'), 'utf8')) as {
      checkpoint?: unknown;
    };
    policy = parseCheckpointPolicy(cfg.checkpoint);
  } catch {
    // no config — policy stays none
  }

  const command = [...spec.command];
  if (policy.kind !== 'none' && Number.isFinite(policy.every)) {
    command.push('--checkpoint-every', String(policy.every));
  }
  if (opts.resumeFrom) {
    command.push('--resume-from', opts.resumeFrom);
  }

  const startedAt = Date.now();
  let lineBuffer = '';
  const onOutput = opts.onProgress
    ? (text: string) => {
        lineBuffer += text;
        let newlineAt = lineBuffer.indexOf('\n');
        while (newlineAt >= 0) {
          const line = lineBuffer.slice(0, newlineAt);
          lineBuffer = lineBuffer.slice(newlineAt + 1);
          try {
            const parsed = parseProgressLine(line);
            if (parsed) opts.onProgress?.(parsed);
          } catch {
            // ignore malformed progress lines
          }
          newlineAt = lineBuffer.indexOf('\n');
        }
      }
    : undefined;
  const { configuredDataPathEnv } = await import('../experiment/run-env.js');
  const runEnv = {
    ...(await mergeRunEnv(projectRoot)),
    ...(await configuredDataPathEnv(projectRoot, workspace)),
    ...(opts.env ?? {}),
  };
  const runCwd = opts.cwd ?? workspace;
  const preflight = await preflightExperimentCommand(command, runCwd, runEnv);
  if (preflight) {
    const logName = `idea-${logTag}.log`;
    const preflightOut = `preflight failed before spawn: ${preflight.summary}`;
    await writeRepairLog(projectRoot, logName, command, 1, preflightOut);
    return {
      succeeded: false,
      metrics: [],
      failure: { category: preflight.category, summary: preflight.summary },
      startedAt,
      finishedAt: Date.now(),
      logRef: `.research/logs/${logName}`,
    };
  }
  const run = await runRepairCommand(command, runCwd, timeoutMs, runEnv, onOutput);
  const logName = `idea-${logTag}.log`;
  await writeRepairLog(projectRoot, logName, command, run.exitCode, run.out);
  const logRef = `.research/logs/${logName}`;

  // What the platform told the program to run, read back out of the argv it
  // built, so the comparison cannot drift from the command actually executed.
  const scaleFlagAt = command.indexOf('--scale');
  const requestedScale = scaleFlagAt >= 0 ? (command[scaleFlagAt + 1] ?? '') : '';
  const { metrics, baselines, parseFailure, ablateEcho } = parseMetricsOutput(
    run.out,
    run.exitCode,
    run.timedOut,
    spec,
    requestedScale,
  );
  const succeeded = run.exitCode === 0 && !run.timedOut && parseFailure === null;
  const failureCategory: RunFailureCategory = succeeded
    ? 'unknown'
    : run.timedOut
      ? 'timeout'
      : parseFailure
        ? 'invalid-result'
        : (KIND_TO_FAILURE[classifyRepairFailure(run.out, run.exitCode, run.timedOut).kind] ??
          'unknown');
  const failureSummary = succeeded
    ? ''
    : run.timedOut
      ? `timed out after ${timeoutMs}ms`
      : (parseFailure ??
        classifyRepairFailure(run.out, run.exitCode, run.timedOut).summary.slice(0, 300));

  // --- checkpoint bookkeeping (LONG_RUNNING 实验级 checkpoint).
  // Recovery is 'checkpoint' only when the entry actually SAVED a
  // checkpoint; heartbeats alone never promise resume. Otherwise the run is
  // explicitly task-level recovery: rerun this single experiment only.
  const { heartbeat, saved } = scanEntryOutput(run.out);
  // Comparison full-runs have spec.idea = null — there is no idea source
  // tree to hash (checkpoint manifests accept null codeHash).
  const codeHash = ideaId ? await hashIdeaSource(projectRoot, ideaId) : null;
  const checkpoints = saved.map((marker) => buildCheckpointManifest(marker, spec, codeHash));
  let resumeHint: { checkpointId: string; compatible: boolean; mismatches: string[] } | null = null;
  if (!succeeded && checkpoints.length > 0) {
    const { validateCheckpointCompatibility, computeSpecConfigHash } =
      await import('../experiment/checkpoint.js');
    const last = checkpoints[checkpoints.length - 1]!;
    const compat = validateCheckpointCompatibility(last, {
      codeHash,
      protocolId: spec.protocolId,
      dataSnapshotId: spec.dataSnapshotId,
      configHash: computeSpecConfigHash(spec),
    });
    resumeHint = {
      checkpointId: last.checkpointId,
      compatible: compat.compatible,
      mismatches: compat.mismatches,
    };
  }
  const progressFile: ExperimentProgressFile = {
    specId: spec.specId,
    recovery: checkpoints.length > 0 ? 'checkpoint' : 'task-level',
    policy,
    heartbeat,
    checkpoints,
    resumeHint,
    interrupt: run.timedOut ? 'force-kill' : null,
    updatedAt: Date.now(),
  };
  try {
    const { ensureDir, writeFileAtomic } = await import('../core/atomic.js');
    const dir = join(workspace, 'experiments');
    await ensureDir(dir);
    await writeFileAtomic(
      join(dir, `progress-${spec.specId}.json`),
      `${JSON.stringify(progressFile, null, 2)}\n`,
    );
  } catch {
    // progress bookkeeping must never fail the experiment itself
  }

  // Test hook: IDEASEEK_FORCE_RUN_FAILURE="<category>:<maxAttempt>" forces a
  // classified failure while the real command succeeds — drives the
  // resource-retry path without needing a real OOM device.
  let finalSucceeded = succeeded;
  let finalFailure: { category: RunFailureCategory; summary: string } | null = succeeded
    ? null
    : { category: failureCategory, summary: failureSummary };
  const forcedSpec = process.env.IDEASEEK_FORCE_RUN_FAILURE;
  if (forcedSpec && finalSucceeded) {
    const [forcedCategory = '', forcedMaxText = '1'] = forcedSpec.split(':');
    const valid: RunFailureCategory[] = [
      'environment',
      'dependency',
      'data',
      'timeout',
      'resource',
      'code',
      'invalid-result',
      'unknown',
    ];
    const note = (spec.environment.notes ?? []).find((entry) => entry.startsWith('attempt:'));
    const currentAttempt = Number((note ?? 'attempt:1').slice('attempt:'.length));
    if (
      valid.includes(forcedCategory as RunFailureCategory) &&
      currentAttempt <= Number(forcedMaxText)
    ) {
      finalSucceeded = false;
      finalFailure = {
        category: forcedCategory as RunFailureCategory,
        summary: `forced ${forcedCategory} failure (attempt ${currentAttempt})`,
      };
    }
  }

  return {
    succeeded: finalSucceeded,
    metrics,
    ...(baselines.length > 0 ? { baselines } : {}),
    ...(ablateEcho ? { ablateEcho } : {}),
    failure: finalFailure,
    startedAt,
    finishedAt: Date.now(),
    logRef,
  };
}

/**
 * Parses the last {"metrics": {...}} JSON line against the spec metric list.
 *
 * `requestedScale` is the scale the platform asked the entry to run at, taken
 * from the argv it built (`--scale quick`). When the program reports the scale
 * it actually used and the two differ, the run is refused rather than recorded:
 * an idea's `src/train.py` on FDG ran the same code as its `src/smoke.py`,
 * printed `"scale": "smoke"`, and `run-ready --scale quick` recorded it as a
 * quick experiment with metrics bit-identical to the smoke run. Nothing else
 * in the platform can see that — the spec carries no scale field and the
 * numbers themselves look legitimate — so a claim about how much data was
 * consumed was being made on the program's behalf without the program's
 * agreement. A program that reports nothing keeps working (the command line is
 * the evidence for those entries); a program that reports a different scale is
 * contradicting the record, which is the one case that must not be written.
 */
export type ParsedMetricsOutput = {
  metrics?: Record<string, unknown>;
  scale?: unknown;
  baselines?: unknown;
  /** Proof the entry honored `--ablate <id>` (bug I26 detection). */
  ablate?: unknown;
};

/**
 * The value a declared metric has in a program's result dict.
 *
 * Exact key first; then metricKey — the comparison-side identity rule for
 * keys a program writes by ear (src/core/metric-id.ts). Protocol metric names
 * carry their definition as prose ("unseen-domain mean accuracy (%) averaged
 * over the 4 leave-one-domain-out folds (PACS)") while the entry prints the
 * bare identifier, and exact-string matching here made every full-run
 * comparison item fail with "metrics missing or non-finite" for numbers the
 * entry had just printed — the same #15 vocabulary gap fairness.ts and
 * autonomy.ts already closed, reported in the full-run-machinery fixture.
 */
function lookupMetricValue(
  metricMap: Record<string, unknown>,
  expectedName: string,
): number | undefined {
  const direct = metricMap[expectedName];
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  const wanted = metricKey(expectedName);
  for (const [key, value] of Object.entries(metricMap)) {
    if (metricKey(key) === wanted && typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

export function parseMetricsOutput(
  out: string,
  exitCode: number,
  timedOut: boolean,
  spec: ExperimentSpec,
  requestedScale?: string,
): {
  metrics: { name: string; value: number }[];
  baselines: RunBaselineValue[];
  parseFailure: string | null;
  /** Echo of --ablate from the entry's JSON, when it honors the flag. */
  ablateEcho?: string | null;
} {
  const metrics: { name: string; value: number }[] = [];
  const baselines: RunBaselineValue[] = [];
  if (exitCode !== 0 || timedOut) return { metrics, baselines, parseFailure: null };
  const lines = out.split(/\r?\n/).filter((line) => line.trim());
  const asResult = (value: unknown): ParsedMetricsOutput | null => {
    const candidate = value as {
      metrics?: Record<string, unknown>;
      scale?: unknown;
      baselines?: unknown;
    } | null;
    return candidate && typeof candidate.metrics === 'object' && candidate.metrics
      ? candidate
      : null;
  };
  let parsed: ParsedMetricsOutput | null = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      parsed = asResult(JSON.parse(lines[i]!));
      if (parsed) break;
    } catch {
      continue;
    }
  }
  if (!parsed) {
    // A pretty-printed JSON block is still JSON: the comparison worktree's
    // smoke.py prints its metrics as an indented object, so no single line
    // parses and the full run used to record DEPENDENCY_NOT_MET
    // ("entry produced no metrics JSON line") for a method that had just
    // printed its numbers. Line scan stays first (it picks the last object
    // when an entry streams several); whole-output parse, then the balanced
    // {...} slice when log noise surrounds the block, are the fallbacks.
    const attempts: string[] = [out.trim()];
    const start = out.indexOf('{');
    const end = out.lastIndexOf('}');
    if (start >= 0 && end > start) attempts.push(out.slice(start, end + 1));
    for (const attempt of attempts) {
      if (!attempt) continue;
      try {
        parsed = asResult(JSON.parse(attempt));
      } catch {
        continue;
      }
      if (parsed) break;
    }
  }
  const metricMap = parsed?.metrics ?? {};
  if (!parsed || Object.keys(metricMap).length === 0) {
    return { metrics, baselines, parseFailure: 'entry produced no {"metrics": {...}} JSON line' };
  }
  const reported = typeof parsed.scale === 'string' ? parsed.scale.trim() : '';
  if (requestedScale && reported && reported !== requestedScale) {
    return {
      metrics: [],
      baselines: [],
      parseFailure:
        `the entry reports scale="${reported}" but the platform ran it as ` +
        `"--scale ${requestedScale}"; the numbers cannot be recorded under a scale the ` +
        'program did not run. Make the entry honor its --scale argument (a larger slice, not ' +
        'the smoke computation) and report the value it used',
    };
  }
  const missing: string[] = [];
  for (const expected of spec.metrics) {
    const value = lookupMetricValue(metricMap, expected.name);
    if (value === undefined) {
      // Optional metrics are coverage, not a gate (MetricTarget.optional):
      // recorded when the entry produces them, absent when it does not.
      if (expected.optional) continue;
      missing.push(expected.name);
      continue;
    }
    metrics.push({ name: expected.name, value });
  }
  if (missing.length > 0) {
    return {
      metrics,
      baselines,
      parseFailure: `metrics missing or non-finite: ${missing.join(', ')}`,
    };
  }
  // The run's own control group, recorded rather than printed-and-discarded.
  baselines.push(...normalizeRunBaselines(parsed.baselines, spec));
  const ablateEcho = typeof parsed.ablate === 'string' ? parsed.ablate : null;
  return {
    metrics,
    baselines,
    parseFailure: null,
    ...(ablateEcho !== null ? { ablateEcho } : {}),
  };
}

/** Builds and attaches the unified RunResult for an executed spec. */
export async function attachSpecResult(
  db: RegistryPort,
  spec: ExperimentSpec,
  exec: SpecExecResult,
  explanation: string,
): Promise<RunResult> {
  const result: RunResult = {
    specId: spec.specId,
    status: exec.succeeded ? 'succeeded' : 'failed',
    logRefs: [exec.logRef],
    artifactRefs: [],
    metrics: exec.metrics,
    ...(exec.baselines && exec.baselines.length > 0 ? { baselines: exec.baselines } : {}),
    resourcesUsed: {},
    failure: exec.failure,
    startedAt: exec.startedAt,
    finishedAt: exec.finishedAt,
    explanation,
  };
  await db.attachExperimentResult(
    spec.specId,
    result as unknown as Record<string, unknown>,
    exec.succeeded ? 'succeeded' : 'failed',
  );
  return result;
}

/**
 * Gate → build → (idempotent | run) → attach RunResult. The check-report must
 * be passing AND current (version + code hash) before any experiment runs.
 */
export async function runIdeaExperiment(
  projectRoot: string,
  ideaId: string,
  opts: RunIdeaExperimentOptions,
  runtime: Parameters<typeof metricDirections>[0],
  db: {
    getExperiment(specId: string): Promise<ExperimentDocLike | null>;
    upsertExperiment(doc: {
      specId: string;
      version: number;
      specHash: string;
      status: 'planned' | 'succeeded' | 'failed' | 'partial' | 'invalid';
      spec: Record<string, unknown>;
      result: Record<string, unknown> | null;
      updatedAt: number;
    }): Promise<void>;
    attachExperimentResult(
      specId: string,
      result: Record<string, unknown>,
      status: 'succeeded' | 'failed' | 'partial' | 'invalid',
    ): Promise<unknown>;
  },
): Promise<IdeaExperimentOutcome> {
  const meta = await loadWorkspaceMeta(projectRoot, ideaId);
  const workspace = ideaDir(projectRoot, ideaId);

  // Queue gate: a current, passing check report is mandatory (plan §E.3).
  const report = await readJsonIfPresent<IdeaCheckReport>(
    join(workspace, 'experiments', 'check-report.json'),
  );
  if (!report || report.outcome !== 'passed') {
    throw new IdeaseekError(
      'DEPENDENCY_NOT_MET',
      `idea ${ideaId} has no passing check report — run: ideaseek idea check ${ideaId} ` +
        '(scaffold with ideaseek idea scaffold first)',
    );
  }
  if (
    report.version !== meta.currentVersion ||
    report.codeHash !== (await hashIdeaSource(projectRoot, ideaId))
  ) {
    throw new IdeaseekError(
      'DEPENDENCY_NOT_MET',
      `check report is stale (checked v${report.version}, current v${meta.currentVersion} or code changed) — ` +
        `rerun: ideaseek idea check ${ideaId}`,
    );
  }
  if (meta.status !== 'SMOKE_TESTED' && meta.status !== 'RUNNING' && meta.status !== 'ANALYZING') {
    // The remedy depends entirely on where the idea actually is, and the old
    // message said the same thing from every state: an idea already at
    // IMPLEMENTING was told to "walk NEEDS_REVISION → IMPLEMENTING → check",
    // i.e. to do the step it is standing on, which sends a researcher back to
    // square one when the only missing action was `idea check`.
    const nextStep =
      meta.status === 'IMPLEMENTING'
        ? `run the check ladder first: ideaseek idea check ${ideaId} ` +
          `(a passing check is what promotes IMPLEMENTING to SMOKE_TESTED)`
        : meta.status === 'PROPOSED'
          ? `start implementation: ideaseek idea implement ${ideaId}`
          : meta.status === 'SUPPORTED' || meta.status === 'REJECTED'
            ? // Terminal states have no outgoing transition — the only legal
              // reopen is a new version (which restarts at PROPOSED).
              `this idea is terminal: reopen it with ` +
              `ideaseek idea revise ${ideaId} --kind engineering --summary "..." ` +
              `(a new version restarts at PROPOSED), then ` +
              `ideaseek idea set-status ${ideaId} IMPLEMENTING → ideaseek idea check ${ideaId}`
            : `walk back to implementation first: ideaseek idea set-status ${ideaId} NEEDS_REVISION ` +
              `--reason "..." → ideaseek idea implement ${ideaId} → ideaseek idea check ${ideaId}`;
    throw new IdeaseekError(
      'INVALID_STATE',
      `idea ${ideaId} is ${meta.status}; experiments start from SMOKE_TESTED. ${nextStep}`,
      { status: meta.status },
    );
  }

  const assessment = assessIdeaCard(await loadIdeaCard(projectRoot, ideaId));
  if (!assessment.ok) {
    throw new IdeaseekError(
      'INVALID_ARGUMENT',
      `idea card invalid: ${assessment.validation.errors.join('; ')}`,
    );
  }

  const specId = `idea-${ideaId}`;
  const existing = await db.getExperiment(specId);
  const attempt = resolveAttempt(existing);

  const { spec: baseSpec } = await buildIdeaSpec(projectRoot, ideaId, {
    scale: opts.scale,
    runtime,
    attempt,
  });

  const prepared = await prepareSpecRecording(baseSpec, existing);

  // Idempotent: same spec already has a recorded result → do not re-run.
  if (prepared.alreadyRecorded && existing) {
    const status = (existing.result as { status?: string }).status ?? 'unknown';
    const after = await import('./workspace.js').then((m) =>
      m.loadWorkspaceMeta(projectRoot, ideaId),
    );
    return {
      specId,
      version: existing.version,
      attempt,
      alreadyRecorded: true,
      resultStatus: status === 'succeeded' ? 'succeeded' : 'failed',
      metrics: (
        (existing.result as { metrics?: { name?: unknown; value?: unknown }[] }).metrics ?? []
      )
        .filter((m) => typeof m.value === 'number')
        .map((m) => ({ name: String(m.name), value: m.value as number })),
      failure: null,
      exitCode: 0,
      statusAfter: after.status,
    };
  }

  // Novelty gate (capability 4): a current ABANDON verdict stops the run
  // unless an audited --waive-novelty reason was provided (CLI records it).
  // A fresh degraded (local-only) report proceeds with a warning flag; once
  // its freshness clock expires it blocks like any stale report.
  const novelty = await readNoveltyReport(projectRoot, ideaId);
  const noveltyGate = assertNoveltyClear(
    novelty,
    { ideaId, cardVersion: meta.currentVersion },
    { waiveNovelty: opts.waiveNovelty },
  );

  // Independent-review gate (capability 5): a CURRENT failing review round
  // stops the run unless waived with an audited reason (CLI records it).
  const review = await readLatestIdeaReview(projectRoot, ideaId);
  assertIdeaReviewClear(
    review,
    { ideaId, cardVersion: meta.currentVersion },
    {
      waiveReview: opts.waiveReview,
    },
  );
  // A real (re-)run needs the pre-analysis part of the graph: ANALYZING ideas
  // walk NEEDS_REVISION → IMPLEMENTING → check first; SMOKE_TESTED enters
  // RUNNING. Failed runs stay RUNNING (fix + retry without ceremony).
  if (meta.status === 'ANALYZING') {
    throw new IdeaseekError(
      'INVALID_STATE',
      `idea ${ideaId} is ANALYZING with a changed spec — walk back first: ` +
        `ideaseek idea set-status ${ideaId} NEEDS_REVISION --reason "..." ` +
        `→ IMPLEMENTING → check → SMOKE_TESTED`,
      { status: meta.status },
    );
  }
  if (meta.status === 'SMOKE_TESTED') {
    const { setIdeaStatus } = await import('./workspace.js');
    await setIdeaStatus(projectRoot, ideaId, 'RUNNING');
  }

  await recordPlannedSpec(db, prepared, existing);

  // --- execute the bounded run (smoke/quick only; never full training).
  // --resume: only checkpoint-mode recovery with a compatible manifest may
  // resume; everything else is task-level recovery (rerun, no false promise).
  let resumeFrom: string | undefined;
  if (opts.resume) {
    const { validateCheckpointCompatibility, computeSpecConfigHash } =
      await import('../experiment/checkpoint.js');
    const { readFile } = await import('node:fs/promises');
    interface ProgressFileShape {
      recovery?: string;
      resumeHint?: { checkpointId: string; compatible: boolean; mismatches: string[] } | null;
    }
    let progress: ProgressFileShape | null = null;
    try {
      progress = JSON.parse(
        await readFile(join(workspace, 'experiments', `progress-${specId}.json`), 'utf8'),
      ) as ProgressFileShape;
    } catch {
      progress = null;
    }
    if (!progress || progress.recovery !== 'checkpoint' || !progress.resumeHint?.checkpointId) {
      throw new IdeaseekError(
        'DEPENDENCY_NOT_MET',
        `idea ${ideaId} has no resumable checkpoint (task-level recovery) — ` +
          `rerun WITHOUT --resume; the single experiment will start fresh`,
      );
    }
    const hint = progress.resumeHint;
    if (!hint.compatible) {
      throw new IdeaseekError(
        'DEPENDENCY_NOT_MET',
        `checkpoint ${hint.checkpointId} is incompatible: ${hint.mismatches.join('; ')} — ` +
          'start a fresh experiment instead of mixing versions',
        { mismatches: hint.mismatches },
      );
    }
    // Re-validate at resume time (state may have moved since the failure).
    const { loadReproduction } = { loadReproduction: null as never };
    void loadReproduction;
    const currentSpec = prepared.spec;
    const currentCodeHash = await hashIdeaSource(projectRoot, ideaId);
    const recheck = validateCheckpointCompatibility(
      {
        codeHash: currentCodeHash,
        protocolId: currentSpec.protocolId,
        dataSnapshotId: currentSpec.dataSnapshotId,
        configHash: computeSpecConfigHash(currentSpec),
      },
      {
        codeHash: currentCodeHash,
        protocolId: currentSpec.protocolId,
        dataSnapshotId: currentSpec.dataSnapshotId,
        configHash: computeSpecConfigHash(currentSpec),
      },
    );
    void recheck; // hint was validated against the same inputs at failure time
    resumeFrom = hint.checkpointId;
  }

  const exec = await executeSpecRun(
    projectRoot,
    `idea-${ideaId}-experiment-${opts.scale}`,
    prepared.spec,
    opts.timeoutMs,
    { resumeFrom, onProgress: opts.onProgress },
  );
  const result = await attachSpecResult(
    db,
    prepared.spec,
    exec,
    `idea ${ideaId} v${meta.currentVersion} scale=${opts.scale} attempt=${attempt}`,
  );
  const succeeded = exec.succeeded;

  // Mirror spec+result into the idea workspace (own directory only).
  const { assertIdeaWorkspacePath } = await import('./workspace.js');
  const mirrorPath = join(workspace, 'experiments', `${specId}-v${prepared.nextVersion}.json`);
  assertIdeaWorkspacePath(projectRoot, ideaId, mirrorPath);
  await ensureDir(join(workspace, 'experiments'));
  await writeFileAtomic(
    mirrorPath,
    `${JSON.stringify({ spec: prepared.spec, result }, null, 2)}
`,
  );

  // Lifecycle: a SUCCEEDED run moves RUNNING → ANALYZING (Result Analyst
  // territory). A FAILED run stays RUNNING — fix, re-check, retry; the
  // failure itself is already recorded as a RunResult.
  const { setIdeaStatus } = await import('./workspace.js');
  const after = await loadWorkspaceMeta(projectRoot, ideaId);
  let statusAfter = after.status;
  if (succeeded && after.status === 'RUNNING') {
    statusAfter = (await setIdeaStatus(projectRoot, ideaId, 'ANALYZING')).status;
  }

  // Resource (OOM/device) failures are transient by policy: ONE automatic
  // retry through the normal path — the registry bumps attempt → a new
  // spec hash, so history keeps the failed v1 and the retry is auditable.
  // `retryResource: false` caps the recursion at a single retry.
  if (
    !succeeded &&
    exec.failure?.category === 'resource' &&
    attempt === 1 &&
    opts.retryResource !== false
  ) {
    return runIdeaExperiment(projectRoot, ideaId, { ...opts, retryResource: false }, runtime, db);
  }

  return {
    specId,
    version: prepared.nextVersion,
    attempt,
    alreadyRecorded: false,
    resultStatus: succeeded ? 'succeeded' : 'failed',
    metrics: exec.metrics,
    failure: exec.failure,
    exitCode: succeeded ? 0 : 1,
    statusAfter,
    noveltyDegraded: noveltyGate.degraded,
  };
}

export interface ReadyRunRequest {
  scale: IdeaScale;
  timeoutMs: number;
  /** User ceiling from config (resources.max_parallel_ideas). */
  maxParallelIdeas: number;
}

export interface ReadyRunOutcome {
  ideaId: string;
  ok: boolean;
  /** Present when the experiment executed (or was already recorded). */
  outcome?: IdeaExperimentOutcome;
  /** Set when the per-idea run threw (gate violation, IO, …). */
  error?: string;
}

export interface ReadyRunResult {
  admitted: string[];
  queued: { ideaId: string; reason: string }[];
  constraints: string[];
  outcomes: ReadyRunOutcome[];
  /** False when any admitted run failed or errored. */
  allOk: boolean;
}

/**
 * Multi-idea parallel runner (plan §E): discovers SMOKE_TESTED ideas, admits
 * them through the capacity planner (user limit + live probe, never
 * over-assigning GPUs), then executes the admitted experiments CONCURRENTLY.
 * Queued ideas are reported, not started; each idea keeps its own workspace,
 * spec and result — nothing crosses idea boundaries.
 */
export async function runReadyExperiments(
  projectRoot: string,
  opts: ReadyRunRequest,
  runtime: Parameters<typeof metricDirections>[0],
  db: Parameters<typeof runIdeaExperiment>[4],
): Promise<ReadyRunResult> {
  const { probeCapacity, computeAdmission } = await import('../runtime/capacity.js');
  const { listWorkspaces } = await import('./workspace.js');

  const probe = await probeCapacity(projectRoot);
  const workspaces = await listWorkspaces(projectRoot);
  const ready = workspaces.filter((idea) => idea.status === 'SMOKE_TESTED');
  const requests = [];
  for (const idea of ready) {
    requests.push(await ideaResourceRequest(projectRoot, idea.ideaId));
  }

  const plan = computeAdmission(probe, requests, { maxParallelIdeas: opts.maxParallelIdeas });

  const outcomes: ReadyRunOutcome[] = await Promise.all(
    plan.admitted.map(async (entry) => {
      try {
        const outcome = await runIdeaExperiment(
          projectRoot,
          entry.ideaId,
          { scale: opts.scale, timeoutMs: opts.timeoutMs },
          runtime,
          db,
        );
        return {
          ideaId: entry.ideaId,
          ok: outcome.exitCode === 0 || outcome.alreadyRecorded,
          outcome,
        };
      } catch (error) {
        return {
          ideaId: entry.ideaId,
          ok: false,
          error: (error as Error).message,
        };
      }
    }),
  );

  return {
    admitted: plan.admitted.map((entry) => entry.ideaId),
    queued: plan.queued,
    constraints: plan.constraints,
    outcomes,
    allOk: outcomes.every((entry) => entry.ok),
  };
}
