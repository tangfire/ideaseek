import { describe, expect, it } from 'vitest';
import type { IdeaCard } from '../src/idea/card.js';
import type { ExperimentSpec, RunResult } from '../src/experiment/spec.js';
import { compareSignificance, type SignificanceResult } from '../src/idea/significance.js';
import { analyzeIdea, type AnalysisInput } from '../src/idea/analysis.js';

/**
 * Per-seed significance: an exact permutation test (few seeds, no t
 * assumptions) with a seeded bootstrap CI, emitted as a FACT the
 * evidence-strength agent quotes — it never changes the verdict by itself.
 */

describe('compareSignificance', () => {
  it('refuses to pretend when either side has fewer than two seeds', () => {
    const result = compareSignificance('fedconv', [14.5], [13.7, 13.8]);
    expect(result.method).toBe('insufficient');
    expect(result.pValue).toBeNull();
    expect(result.ci95).toBeNull();
    expect(result.nOwn).toBe(1);
  });

  it('computes the exact permutation p for a two-by-two comparison', () => {
    // Six splits of four values; only the observed split and its mirror
    // (own takes both highs / both lows) reach |4.55| → p = 2/6.
    const result = compareSignificance('fedconv', [15.6, 13.5], [10, 10]);
    expect(result.method).toBe('exact-permutation');
    expect(result.delta).toBeCloseTo(4.55, 10);
    expect(result.pValue).toBeCloseTo(2 / 6, 10);
    expect(result.ci95).not.toBeNull();
    expect(result.ci95![0]).toBeLessThanOrEqual(result.ci95![1]);
  });

  it('returns p=1 for identical distributions and a tiny p for clean separation', () => {
    const identical = compareSignificance('fedconv', [10, 10, 10], [10, 10, 10]);
    expect(identical.pValue).toBe(1);
    const separated = compareSignificance('fedconv', [70, 71, 72], [10, 11, 12]);
    // Two of the twenty splits reach |60| (the observed one and its mirror).
    expect(separated.pValue).toBeCloseTo(2 / 20, 10);
    expect(separated.ci95![0]).toBeGreaterThan(0);
  });

  it('is deterministic — the same numbers always give the same interval', () => {
    const own = [15.6667, 13.5, 14.9, 15.1];
    const base = [13.7667, 13.2, 13.9, 13.5];
    const a = compareSignificance('fedconv', own, base);
    const b = compareSignificance('fedconv', own, base);
    expect(a).toEqual(b);
    expect(a.direction).toBe('higher');
    expect(compareSignificance('fedconv', own, base, 'lower').direction).toBe('lower');
  });
});

describe('analyzeIdea emits significance as a quotable fact', () => {
  const card = {
    ideaId: 'sig-probe',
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
    specId: 'idea-sig-probe',
    version: 1,
    idea: { ideaId: 'sig-probe', version: 1 },
    environment: { python: 'v24', notes: ['scale:quick'] },
    metrics: [{ name: 'average test accuracy (%)', direction: 'higher' }],
    seeds: [42, 43],
    dataSnapshotId: 'inputs:fdg',
  } as unknown as ExperimentSpec;

  const result: RunResult = {
    specId: 'idea-sig-probe',
    status: 'succeeded',
    logRefs: [],
    artifactRefs: [],
    metrics: [{ name: 'average test accuracy (%)', value: 14.5833 }],
    resourcesUsed: {},
    failure: null,
    startedAt: 1,
    finishedAt: 2,
  } as unknown as RunResult;

  function input(withPerSeed: boolean): AnalysisInput {
    return {
      ideaId: 'sig-probe',
      ideaVersion: 1,
      codeHash: 'sha256:aa',
      card,
      main: { spec, result },
      ablations: [],
      baselines: [{ methodId: 'fedavg', value: 13.7667, scale: 'quick', source: 'in-run' }],
      declaredPrimary: 'average test accuracy (%)',
      ideaByScale: { quick: 14.5833 },
      suspiciousControls: [],
      scalesRun: ['smoke', 'quick', 'standard'],
      datasetsRun: ['inputs:fdg'],
      seedsCount: 2,
      failures: [],
      resources: [],
      ...(withPerSeed
        ? {
            ownPerSeed: [15.6667, 13.5],
            baselinePerSeed: { fedavg: [13.7667, 13.7667] },
          }
        : {}),
    } as unknown as AnalysisInput;
  }

  it('attaches an exact-permutation result when per-seed values exist', () => {
    const analysis = analyzeIdea(input(true));
    expect(analysis.significance).toHaveLength(1);
    const first = analysis.significance![0] as SignificanceResult;
    expect(first.methodId).toBe('fedavg');
    expect(first.method).toBe('exact-permutation');
    expect(first.nOwn).toBe(2);
    expect(first.pValue).not.toBeNull();
    // The fact never changes the verdict by itself.
    expect(['supported', 'inconclusive', 'rejected']).toContain(analysis.verdict);
  });

  it('stays silent without per-seed values', () => {
    const analysis = analyzeIdea(input(false));
    expect(analysis.significance).toBeUndefined();
  });
});
