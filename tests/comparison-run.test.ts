import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ExperimentSpec } from '../src/experiment/spec.js';
import { runComparisonOnce } from '../src/comparison/run.js';
import { makeProjectDir, openRuntime } from './helpers.js';

/**
 * comparison run — official-code execution end to end: the method's entry
 * (or adapter) runs in its worktree under the venv environment, lands as a
 * baseline row (spec.idea = null), is idempotent, and fails honestly when
 * the entry does not speak the platform's metrics protocol.
 */

const PRIMARY = 'accuracy';

async function fixture(entry: string[], adapter?: string[]): Promise<string> {
  const dir = await makeProjectDir();
  const rt = await openRuntime(dir, { recover: false });
  try {
    await rt.db.lockProtocol({
      protocolId: 'proto-comparison-run',
      protocolHash: 'sha256:fixture',
      lockedAt: 1,
      confirmedBy: 'tester',
      record: { primaryMetrics: [{ name: PRIMARY, direction: 'higher' }] },
    } as never);

    // The idea's own run supplies data snapshot and seeds to the spec.
    const ideaSpec = {
      specId: 'idea-fake',
      version: 1,
      idea: { ideaId: 'fake', version: 1 },
      comparisonIds: [],
      codeCommit: null,
      environment: { python: 'v24', notes: ['scale:quick'] },
      metrics: [{ name: PRIMARY, direction: 'higher' }],
      seeds: [42, 43],
      dataSnapshotId: 'inputs:fixture',
      sliceIds: [],
      command: ['python', 'src/train.py'],
      resources: {},
      budget: { maxRuns: 1, maxMinutes: 5 },
      protocolId: 'proto-comparison-run',
      createdAt: 1,
    } as unknown as ExperimentSpec;
    const { prepareSpecRecording, recordPlannedSpec } = await import('../src/idea/experiment.js');
    const prepared = await prepareSpecRecording(ideaSpec, null);
    await recordPlannedSpec(rt.db, prepared, null);

    const worktree = join(dir, 'comparisons', 'fakeoff', 'worktree');
    await mkdir(worktree, { recursive: true });
    await writeFile(
      join(worktree, 'run.py'),
      'import json\nprint(json.dumps({"metrics": {"accuracy": 0.7}}))\n',
      'utf8',
    );
    await writeFile(
      join(worktree, 'adapter.py'),
      'import json\nprint(json.dumps({"metrics": {"accuracy": 0.9}}))\n',
      'utf8',
    );
    await rt.db.upsertComparison({
      methodId: 'fakeoff',
      status: 'smoke-tested',
      required: true,
      record: {
        methodId: 'fakeoff',
        status: 'smoke-tested',
        required: true,
        sourceKind: 'official-code',
        entry: entry ?? ['python', 'run.py'],
        ...(adapter ? { adapter } : {}),
        createdAt: 1,
      },
      updatedAt: Date.now(),
    });
    return dir;
  } finally {
    await rt.close();
  }
}

describe('comparison run', () => {
  it('executes the worktree entry and registers a baseline row', async () => {
    const dir = await fixture(['python', 'run.py']);
    const outcome = await runComparisonOnce(dir, 'fakeoff', 'fake', { timeoutMs: 120_000 });
    expect(outcome.failure, outcome.failure?.summary ?? '').toBeNull();
    expect(outcome.status).toBe('succeeded');
    expect(outcome.metrics).toEqual([{ name: PRIMARY, value: 0.7 }]);

    const rt = await openRuntime(dir, { recover: false });
    try {
      const doc = await rt.db.getExperiment(outcome.specId);
      expect(doc?.spec.idea).toBeNull(); // baseline identity, not the idea's
      expect((doc?.spec as { comparisonIds?: string[] }).comparisonIds).toEqual(['fakeoff']);
      expect(doc?.result?.status).toBe('succeeded');
      // The row must carry the IDEA's scale, not a hardcoded 'full': a
      // quick-scale campaign's baseline row labelled full would never
      // pair with its own-method runs in the analysis.
      const notes = (
        ((doc?.spec as { environment?: { notes?: unknown } }).environment?.notes ?? []) as string[]
      );
      expect(notes).toContain('scale:quick');
    } finally {
      await rt.close();
    }

    // Idempotent: an unchanged succeeded run is skipped, not re-executed.
    const again = await runComparisonOnce(dir, 'fakeoff', 'fake', { timeoutMs: 120_000 });
    expect(again.status).toBe('skipped');
    expect(again.metrics).toEqual([{ name: PRIMARY, value: 0.7 }]);
  }, 180_000);

  it('prefers the adapter command over the entry', async () => {
    const dir = await fixture(['python', 'run.py'], ['python', 'adapter.py']);
    const outcome = await runComparisonOnce(dir, 'fakeoff', 'fake', { timeoutMs: 120_000 });
    expect(outcome.status).toBe('succeeded');
    // 0.9 can only come from adapter.py — the entry would have produced 0.7.
    expect(outcome.metrics).toEqual([{ name: PRIMARY, value: 0.9 }]);
  }, 180_000);

  it('fails honestly when the entry prints no metrics JSON', async () => {
    const dir = await fixture(['python', '-c', 'print("official output")']);
    const outcome = await runComparisonOnce(dir, 'fakeoff', 'fake', { timeoutMs: 120_000 });
    expect(outcome.status).toBe('failed');
    expect(outcome.failure?.category).toBe('invalid-result');
    expect(outcome.failure?.summary).toContain('metrics');
  }, 180_000);
  it('refuses with a repair pointer when requirements cannot install', async () => {
    // The venv contract: a worktree that declares requirements it cannot
    // install must fail with the bounded-repair next step, not run on the
    // host interpreter and die somewhere unrelated.
    const dir = await fixture(['python', 'run.py']);
    await writeFile(
      join(dir, 'comparisons', 'fakeoff', 'worktree', 'requirements.txt'),
      'this-package-does-not-exist-ideaseek-xyz\n',
      'utf8',
    );
    await expect(runComparisonOnce(dir, 'fakeoff', 'fake', { timeoutMs: 120_000 })).rejects.toThrow(
      /dependency setup failed/,
    );
  }, 300_000);
});
