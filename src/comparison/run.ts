import { join } from 'node:path';
import { IdeaseekError } from '../core/errors.js';

/**
 * One official-code comparison run: the method's entry (or adapter) executes
 * in its worktree under the environment its smoke proved — method venv on
 * PATH plus whatever repair persisted — and lands in the unified registry as
 * a baseline row (spec.idea = null), which is what baseline-adequacy and the
 * paper's comparison table then cite.
 *
 * Extracted as a function so the CLI runs it inline today and a queue
 * TaskHandler can wrap the same core later; nothing here knows about
 * commander or the task loop.
 */
export interface ComparisonRunOutcome {
  methodId: string;
  specId: string;
  status: 'succeeded' | 'failed' | 'skipped';
  metrics: { name: string; value: number }[];
  failure: { category: string; summary: string } | null;
  logRef: string | null;
}

export async function runComparisonOnce(
  projectRoot: string,
  methodId: string,
  ideaId: string,
  opts: { timeoutMs?: number } = {},
): Promise<ComparisonRunOutcome> {
  const { ProjectRuntime } = await import('../workflow/runtime.js');
  const runtime = await ProjectRuntime.open({ cwd: projectRoot, recover: false });
  try {
    const doc = await runtime.db.getComparison(methodId);
    if (!doc) {
      throw new IdeaseekError('TASK_NOT_FOUND', `comparison ${methodId} not found`);
    }
    const { resolveFullEntry, buildFullComparisonSpec } = await import('../full/run.js');
    const record = doc.record as { entry?: unknown; adapter?: unknown };
    if (!resolveFullEntry(record.adapter) && !resolveFullEntry(record.entry)) {
      throw new IdeaseekError(
        'USER_INPUT_REQUIRED',
        `comparison ${methodId} has no entry or adapter — ideaseek baseline repair --method ${methodId} --entry "..."`,
      );
    }
    // The row must carry the idea's own scale (quick campaign → quick
    // baseline) or the analysis can never pair them; full fairness keeps
    // its default by not passing a scale at all.
    const ideaDoc = await runtime.db.getExperiment(`idea-${ideaId}`);
    const ideaNotes = ((ideaDoc?.spec as { environment?: { notes?: unknown } } | null)?.environment
      ?.notes ?? []) as unknown[];
    const ideaScale = ideaNotes
      .map((note) => String(note))
      .find((note) => note.startsWith('scale:'))
      ?.slice('scale:'.length);

    // Spec identity, protocol metrics, data/seeds from the idea, worktree
    // digest in the notes — the same builder the full fairness run uses, so
    // one recorded run is never re-executed under two identities.
    const spec = await buildFullComparisonSpec(projectRoot, ideaId, methodId, {
      ...(ideaScale ? { scale: ideaScale } : {}),
    });

    const { ensureMethodVenv, venvEnv, repairStore, findRequirementsFile } = await import(
      './repair.js'
    );
    const { mergeRunEnv } = await import('../experiment/run-env.js');
    const worktreeDir = join(projectRoot, 'comparisons', methodId, 'worktree');
    try {
      // Install the worktree's own requirements when it declares them —
      // ensureMethodVenv installs nothing without an explicit source, which
      // left fresh venvs empty and the run failing on the host interpreter.
      const requirementsFile = await findRequirementsFile(worktreeDir);
      const venv = await ensureMethodVenv(worktreeDir, {
        pipIndexUrl: runtime.config.runtime.pipIndexUrl,
        ...(requirementsFile ? { requirementsFile } : {}),
      });
      if (!venv.ok) throw new Error(venv.detail);
    } catch (error) {
      throw new IdeaseekError(
        'DEPENDENCY_NOT_MET',
        `dependency setup failed for ${methodId}: ${(error as Error).message.slice(0, 200)} — ` +
          `run the bounded repair loop: ideaseek baseline repair --method ${methodId}, ` +
          `then rerun: ideaseek comparison run ${methodId} --idea ${ideaId}`,
      );
    }
    const repairRecord = await repairStore(projectRoot, methodId).load();
    const env: Record<string, string> = {
      ...(await mergeRunEnv(projectRoot)),
      ...venvEnv(worktreeDir),
      ...(repairRecord?.env ?? {}),
    };

    const { prepareSpecRecording, recordPlannedSpec, executeSpecRun, attachSpecResult } =
      await import('../idea/experiment.js');
    const existing = await runtime.db.getExperiment(spec.specId);
    const prepared = await prepareSpecRecording(spec, existing);
    const recordedStatus = (existing?.result as { status?: unknown } | undefined)?.status;
    if (prepared.alreadyRecorded && recordedStatus === 'succeeded') {
      const storedMetrics = (
        (existing?.result as { metrics?: { name?: unknown; value?: unknown }[] } | undefined)
          ?.metrics ?? []
      ).filter((metric): metric is { name: string; value: number } => typeof metric.value === 'number');
      return {
        methodId,
        specId: spec.specId,
        status: 'skipped',
        metrics: storedMetrics,
        failure: null,
        logRef: null,
      };
    }
    await recordPlannedSpec(runtime.db, prepared, existing);

    const exec = await executeSpecRun(
      projectRoot,
      `comparison-${methodId}`,
      prepared.spec,
      opts.timeoutMs ?? 60 * 60 * 1000,
      { cwd: worktreeDir, env },
    );
    const result = await attachSpecResult(
      runtime.db,
      prepared.spec,
      exec,
      `comparison run ${methodId} for idea ${ideaId} (official-code identity from the method registry)`,
    );
    return {
      methodId,
      specId: spec.specId,
      status: result.status === 'succeeded' ? 'succeeded' : 'failed',
      metrics: (result.metrics ?? []) as { name: string; value: number }[],
      failure: (result.failure ?? null) as { category: string; summary: string } | null,
      logRef: exec.logRef,
    };
  } finally {
    await runtime.close();
  }
}
