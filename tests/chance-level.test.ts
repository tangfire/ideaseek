import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IdeaCard } from '../src/idea/card.js';
import type { ExperimentSpec, RunResult } from '../src/experiment/spec.js';
import { makeProjectDir } from './helpers.js';
import {
  NEAR_CHANCE_FACTOR,
  distinctClassesFromDatasetCard,
  nearChanceReason,
  readDistinctClasses,
  readDistinctClassesForProject,
} from '../src/idea/chance.js';
import { analyzeIdea, type AnalysisInput } from '../src/idea/analysis.js';
import { EVIDENCE_STRENGTH_CONTRACT } from '../src/idea/evidence-strength.js';

/**
 * Signal guardrail: quick-scale runs whose every method sits at the chance
 * level compare noise, and a paper must not compile on them as evidence.
 * Chance comes from the registered dataset profile's label cardinality —
 * never guessed; absent profile or an uninterpretable scale means no opinion.
 */

const CARD = {
  profiles: [
    {
      datasetSnapshotId: 'data-abc',
      columns: [
        { name: 'x0', distinct: 7 },
        { name: 'label', distinct: 10 },
      ],
      labelCandidates: [{ column: 'label' }],
    },
  ],
};

describe('distinctClassesFromDatasetCard', () => {
  it('reads the label cardinality from the matching profile', () => {
    expect(distinctClassesFromDatasetCard(CARD, 'data-abc')).toBe(10);
  });

  it('falls back to the only profile when the snapshot id does not match', () => {
    // The experiment records carry inputs:<hash> ids while profiles carry
    // data-<hash>; a single registered dataset is still unambiguous.
    expect(distinctClassesFromDatasetCard(CARD, 'inputs:whatever')).toBe(10);
    expect(distinctClassesFromDatasetCard(CARD, null)).toBe(10);
  });

  it('falls back through common label column names when the profiler is unsure', () => {
    // uoft-cs/cifar100 ships a `class` column with no labelCandidates.
    const cifar100 = {
      profiles: [
        {
          datasetSnapshotId: 'data-c100',
          columns: [{ name: 'class', distinct: 100 }],
          labelCandidates: [],
        },
      ],
    };
    expect(distinctClassesFromDatasetCard(cifar100, 'data-c100')).toBe(100);
  });

  it('refuses to guess among several unmatched profiles', () => {
    const two = { profiles: [...CARD.profiles!, { ...CARD.profiles![0]!, datasetSnapshotId: 'data-zz' }] };
    expect(distinctClassesFromDatasetCard(two, 'inputs:whatever')).toBeNull();
    expect(distinctClassesFromDatasetCard(null, null)).toBeNull();
    expect(distinctClassesFromDatasetCard({ profiles: [] }, null)).toBeNull();
  });
});

describe('nearChanceReason', () => {
  it('flags a percent accuracy that sits within the chance band', () => {
    const reason = nearChanceReason(14.58, 10, 'percent');
    expect(reason).toContain('signal:');
    expect(reason).toContain('14.58');
    expect(reason).toContain('chance');
  });

  it('flags a fraction accuracy in its own scale', () => {
    const reason = nearChanceReason(0.1458, 10, 'fraction');
    expect(reason).toContain('signal:');
  });

  it('stays silent above the band and without an interpretable scale', () => {
    expect(nearChanceReason(70, 10, 'percent')).toBeNull();
    expect(nearChanceReason(14.58, null, 'percent')).toBeNull();
    expect(nearChanceReason(null, 10, 'percent')).toBeNull();
    // >100 with no declared unit cannot be read as either scale.
    expect(nearChanceReason(1458, 10, null)).toBeNull();
    // Counts have no chance level.
    expect(nearChanceReason(13, 10, 'count')).toBeNull();
  });

  it('derives the scale from the value when no unit is declared', () => {
    expect(nearChanceReason(0.1458, 10, null)).toContain('signal:');
    expect(nearChanceReason(14.58, 10, null)).toContain('signal:');
    expect(nearChanceReason(70, 10, null)).toBeNull();
  });

  it('documents the band it used', () => {
    expect(NEAR_CHANCE_FACTOR).toBeGreaterThan(1);
    expect(nearChanceReason(14.58, 10, 'percent')).toContain(String(NEAR_CHANCE_FACTOR));
  });
});

describe('readDistinctClasses', () => {
  it('reads knowledge/dataset-card.json and degrades to null when absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chance-card-'));
    try {
      expect(await readDistinctClasses(dir)).toBeNull();
      await mkdir(join(dir, 'knowledge'), { recursive: true });
      await writeFile(
        join(dir, 'knowledge', 'dataset-card.json'),
        JSON.stringify(CARD),
        'utf8',
      );
      expect(await readDistinctClasses(dir)).toBe(10);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('analyzeIdea signal guard', () => {
  const card = {
    ideaId: 'chance-probe',
    version: 1,
    hypothesis: { statement: 's', targetProblem: 't' },
    nearestComparisons: [{ methodId: 'fedavg', difference: 'd', evidence: 'e' }],
    minimalExperiment: {
      metrics: ['average test accuracy (%)'],
      baselines: ['fedavg'],
      ablations: [],
    },
    mechanismChain: { steps: [] },
    componentNecessity: [],
    falsification: { conditions: ['the gain disappears without the probe'] },
  } as unknown as IdeaCard;

  const spec = {
    specId: 'idea-chance-probe',
    version: 1,
    idea: { ideaId: 'chance-probe', version: 1 },
    environment: { python: 'v24', notes: ['scale:quick'] },
    metrics: [{ name: 'average test accuracy (%)', direction: 'higher' }],
    seeds: [42, 43, 44],
    dataSnapshotId: 'inputs:fdg',
  } as unknown as ExperimentSpec;

  const result = (value: number): RunResult =>
    ({
      specId: 'idea-chance-probe',
      status: 'succeeded',
      logRefs: [],
      artifactRefs: [],
      metrics: [{ name: 'average test accuracy (%)', value }],
      resourcesUsed: {},
      failure: null,
      startedAt: 1,
      finishedAt: 2,
    }) as unknown as RunResult;

  function input(value: number, distinctClasses: number | null): AnalysisInput {
    return {
      ideaId: 'chance-probe',
      ideaVersion: 1,
      codeHash: 'sha256:aa',
      card,
      main: { spec, result: result(value) },
      ablations: [],
      baselines: [{ methodId: 'fedavg', value: 10, scale: 'quick', source: 'in-run' }],
      declaredPrimary: 'average test accuracy (%)',
      ideaByScale: { quick: value },
      suspiciousControls: [],
      // Coverage satisfied so the verdict change comes from the signal rule.
      scalesRun: ['smoke', 'quick', 'standard'],
      datasetsRun: ['inputs:fdg'],
      seedsCount: 3,
      failures: [],
      resources: [],
      distinctClasses,
    } as unknown as AnalysisInput;
  }

  it('marks a near-chance main inconclusive with a signal entry', () => {
    const analysis = analyzeIdea(input(14.58, 10));
    expect(analysis.verdict).toBe('inconclusive');
    expect(analysis.coverage.missing.join('\n')).toContain('signal:');
    expect(analysis.coverage.missing.join('\n')).toContain('14.58');
  });

  it('leaves the verdict alone when the main sits above the band or chance is unknown', () => {
    const above = analyzeIdea(input(70, 10));
    expect(above.coverage.missing.join('\n')).not.toContain('signal:');
    const unknown = analyzeIdea(input(14.58, null));
    expect(unknown.coverage.missing.join('\n')).not.toContain('signal:');
  });
});

describe('evidence-strength contract', () => {
  it('weighs chance-level signal entries', () => {
    expect(EVIDENCE_STRENGTH_CONTRACT).toContain('chance');
    expect(EVIDENCE_STRENGTH_CONTRACT).toContain('signal:');
  });
});

describe('readDistinctClassesForProject', () => {
  it("resolves the idea's configured corpus, not an ambiguous profile guess", async () => {
    // Two registered datasets made the bare reader ambiguous (inputs:-style
    // run ids never match data- profile ids), and the compile-side chance
    // guard went silent exactly when multi-dataset arrived. The idea's own
    // config data_path names the file; the profile whose source path ends
    // with that basename is the run's dataset.
    const dir = await makeProjectDir('chance-for-project');
    await mkdir(join(dir, 'knowledge'), { recursive: true });
    await writeFile(
      join(dir, 'knowledge', 'dataset-card.json'),
      JSON.stringify({
        profiles: [
          {
            datasetSnapshotId: 'data-aaaa',
            source: { path: 'datasets/ds-cifar100-train-00000-of-00001.parquet' },
            columns: [{ name: 'class', distinct: 100 }],
            labelCandidates: [],
          },
          {
            datasetSnapshotId: 'data-bbbb',
            // Windows-style absolute path: the split must handle backslashes
            // or the guard silently goes null on real corpora.
            source: { path: 'D:\\data\\datasets\\train-00000-of-00001.parquet' },
            columns: [{ name: 'label', distinct: 10 }],
            labelCandidates: [{ column: 'label', confidence: 0.9 }],
          },
        ],
      }),
      'utf8',
    );
    await mkdir(join(dir, 'ideas', 'idea-x', 'config'), { recursive: true });
    await writeFile(
      join(dir, 'ideas', 'idea-x', 'config', 'train.json'),
      JSON.stringify({ data_path: 'datasets/train-00000-of-00001.parquet' }),
      'utf8',
    );
    expect(await readDistinctClassesForProject(dir, 'idea-x')).toBe(10);
    // No idea context and several profiles: no opinion, never a guess.
    expect(await readDistinctClassesForProject(dir)).toBeNull();
    // An idea whose config names no parquet stays silent too.
    await mkdir(join(dir, 'ideas', 'idea-y', 'config'), { recursive: true });
    await writeFile(
      join(dir, 'ideas', 'idea-y', 'config', 'train.json'),
      JSON.stringify({}),
      'utf8',
    );
    expect(await readDistinctClassesForProject(dir, 'idea-y')).toBeNull();
  });
});
