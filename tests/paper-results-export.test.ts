import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ablationNoOpGroups,
  buildPaperResults,
  readPerSeedBySpec,
} from '../src/paper/results-export.js';

/**
 * The export is what figures, tables and the manuscript cite, so it is the last
 * place a fake ablation study can be caught.
 *
 * Observed on the real project: an idea and its five ablations exported the same
 * value for every metric. Nine identical rows read as "the mechanism holds under
 * every ablation" when the only sound conclusion is that the ablation code did
 * not change what was measured. The export therefore groups indistinguishable
 * runs by themselves rather than leaving that to a reader comparing floats.
 */

function spec(specId: string, ideaId: string | null = null): never {
  return {
    specId,
    idea: ideaId ? { ideaId } : null,
    comparisonIds: [],
    metrics: [{ name: 'acc' }],
    seeds: [42],
  } as never;
}

function result(status: string, metrics: { name: string; value: number }[]): never {
  return { status, metrics, artifactRefs: [] } as never;
}

describe('results export integrity', () => {
  it('groups runs whose every metric value is indistinguishable', () => {
    const built = buildPaperResults(
      [
        { spec: spec('idea-alpha'), result: result('succeeded', [{ name: 'acc', value: 1.5 }]) },
        {
          spec: spec('idea-alpha-abl-x'),
          result: result('succeeded', [{ name: 'acc', value: 1.5 }]),
        },
        { spec: spec('idea-beta'), result: result('succeeded', [{ name: 'acc', value: 2.5 }]) },
        // A failed run with the same numbers is not evidence and must not join
        // the group — it never reaches the table either.
        { spec: spec('idea-gamma'), result: result('failed', [{ name: 'acc', value: 1.5 }]) },
      ],
      1_760_000_000_000,
    );
    expect(built.identicalValueGroups).toEqual([
      { specIds: ['idea-alpha', 'idea-alpha-abl-x'], metrics: ['acc'] },
    ]);
    expect(built.rows).toHaveLength(4);
  });

  it('does not group runs that differ in any metric or in metric coverage', () => {
    const built = buildPaperResults(
      [
        {
          spec: spec('idea-a'),
          result: result('succeeded', [
            { name: 'acc', value: 1 },
            { name: 'loss', value: 0.5 },
          ]),
        },
        {
          spec: spec('idea-b'),
          result: result('succeeded', [{ name: 'acc', value: 1 }]),
        },
      ],
      1_760_000_000_000,
    );
    expect(built.identicalValueGroups).toEqual([]);
  });

  it('is stable regardless of the order the rows arrive in', () => {
    const entries = [
      { spec: spec('idea-alpha'), result: result('succeeded', [{ name: 'acc', value: 1.5 }]) },
      { spec: spec('idea-beta'), result: result('succeeded', [{ name: 'acc', value: 2.5 }]) },
      { spec: spec('idea-abl'), result: result('succeeded', [{ name: 'acc', value: 1.5 }]) },
    ];
    const forward = buildPaperResults(entries, 1_760_000_000_000);
    const backward = buildPaperResults([...entries].reverse(), 1_760_000_000_000);
    expect(forward.identicalValueGroups).toEqual(backward.identicalValueGroups);
    // The group lists spec ids in the sorted order the file itself uses, so a
    // diff of two exports does not reorder on its own.
    expect(forward.identicalValueGroups[0]?.specIds).toEqual(['idea-abl', 'idea-alpha']);
  });
});

describe('sourceKind and ablation exclusion', () => {
  function specWith(
    specId: string,
    ideaId: string | null,
    extra: Record<string, unknown> = {},
  ): never {
    return {
      specId,
      idea: ideaId ? { ideaId } : null,
      comparisonIds: [],
      metrics: [{ name: 'acc' }],
      seeds: [42],
      ...extra,
    } as never;
  }

  it('derives sourceKind mechanically: ablation marker/specId, baseline idea-null, own', () => {
    const built = buildPaperResults(
      [
        {
          spec: specWith('idea-alpha', 'alpha'),
          result: result('succeeded', [{ name: 'acc', value: 1 }]),
        },
        {
          spec: specWith('repro-fedavg', null), // spec.idea === null → baseline/protocol run
          result: result('succeeded', [{ name: 'acc', value: 2 }]),
        },
        {
          spec: specWith('idea-alpha-abl-w1', 'alpha', {
            environment: { notes: ['ablation:w1', 'ablation-label:without w1'] },
          }),
          result: result('succeeded', [{ name: 'acc', value: 1 }]),
        },
        {
          spec: specWith('idea-alpha-abl-legacy', 'alpha'), // legacy specId shape
          result: result('succeeded', [{ name: 'acc', value: 3 }]),
        },
      ],
      1_760_000_000_000,
    );
    const byId = new Map(built.rows.map((row) => [row.specId, row.sourceKind]));
    expect(byId.get('idea-alpha')).toBe('own');
    expect(byId.get('repro-fedavg')).toBe('baseline');
    expect(byId.get('idea-alpha-abl-w1')).toBe('ablation');
    expect(byId.get('idea-alpha-abl-legacy')).toBe('ablation');
  });

  it('excludes ablation rows only when asked, counts them, and keeps integrity groups', () => {
    const entries = [
      {
        spec: spec('idea-alpha', 'alpha'),
        result: result('succeeded', [{ name: 'acc', value: 1.5 }]),
      },
      {
        spec: specWith('idea-alpha-abl-w1', 'alpha', { environment: { notes: ['ablation:w1'] } }),
        result: result('succeeded', [{ name: 'acc', value: 1.5 }]),
      },
      { spec: spec('repro-fedavg'), result: result('succeeded', [{ name: 'acc', value: 2.5 }]) },
    ];
    const all = buildPaperResults(entries, 1_760_000_000_000);
    expect(all.rows).toHaveLength(3);
    expect(all.excludedAblations).toBe(0);

    const filtered = buildPaperResults(entries, 1_760_000_000_000, { excludeAblations: true });
    expect(filtered.rows.map((row) => row.specId)).toEqual(['idea-alpha', 'repro-fedavg']);
    expect(filtered.excludedAblations).toBe(1);
    // The "two runs share one value" signal must survive the filter — hiding
    // the control rows must not hide that the control did nothing.
    expect(filtered.identicalValueGroups).toEqual(all.identicalValueGroups);
    expect(filtered.inputHash).not.toBe(all.inputHash);
  });
});

describe('structured scale and zero-variance flags', () => {
  it('reads the top-level scale first and flags grouped multi-seed rows', () => {
    const spec = (specId: string, extra: Record<string, unknown> = {}) => ({
      specId,
      idea: { ideaId: 'i' },
      seeds: [42, 43],
      scale: 'quick',
      ...extra,
    });
    const ok = (value: number) => ({ status: 'succeeded', metrics: [{ name: 'm', value }] });
    const built = buildPaperResults(
      [
        // Top-level quick must beat the stale smoke note (plan-shaped specs
        // used to export as "unknown" because only notes were read).
        { spec: spec('a', { environment: { notes: ['scale:smoke'] } }), result: ok(1) },
        { spec: spec('b'), result: ok(1) }, // identical values + seeds ≥2 → grouped
        { spec: spec('c', { seeds: [42], scale: 'smoke' }), result: ok(9) },
      ],
      1_760_000_000_000,
    );
    const byId = new Map(built.rows.map((r) => [r.specId, r]));
    expect(byId.get('a')!.scale).toBe('quick');
    expect(byId.get('a')!.zeroVariance).toBe(true);
    expect(byId.get('b')!.zeroVariance).toBe(true);
    expect(byId.get('c')!.zeroVariance).toBe(false); // single seed, distinct value
    // The integrity group still sees all rows regardless of the flag.
    expect(built.identicalValueGroups[0]?.specIds).toEqual(['a', 'b']);
  });

  it('carries per-seed values read from the run log payload into the row', async () => {
    // Per-seed cells live in the run log, not the record: a table quoting
    // them must be checkable against the export itself, or every review
    // flags the same "unregistered per-seed" gap again.
    const dir = await mkdtemp(join(tmpdir(), 'results-perseed-'));
    await mkdir(join(dir, '.research', 'logs'), { recursive: true });
    await writeFile(
      join(dir, '.research', 'logs', 'run.log'),
      'Traceback noise first\r\n' +
        JSON.stringify({
          scale: 'quick',
          per_seed: {
            '42': {
              metrics: { acc: 15.6667, spread: 3.05 },
              baselines: { fedconv: { acc: 15.4667 } },
            },
            '43': { metrics: { acc: 13.5, spread: 2.9388 }, baselines: {} },
          },
        }) +
        '\n',
      'utf8',
    );
    const entry = {
      spec: spec('idea-a'),
      result: {
        status: 'succeeded',
        metrics: [{ name: 'acc', value: 14.5833 }],
        artifactRefs: [],
        logRefs: ['.research/logs/run.log'],
      } as never,
    };
    const perSeedBySpec = await readPerSeedBySpec(dir, [entry]);
    const built = buildPaperResults([entry], 1_760_000_000_000, { perSeedBySpec });
    const row = built.rows[0]!;
    expect(row.perSeed?.['42']?.metrics?.acc).toBe(15.6667);
    expect(row.perSeed?.['43']?.metrics?.acc).toBe(13.5);
    expect(row.perSeed?.['42']?.baselines?.fedconv?.acc).toBe(15.4667);
    // The export hash covers the enriched rows, so a figure citing the hash
    // is citing the per-seed values too.
    expect(built.inputHash).toBe(
      buildPaperResults([entry], 1_760_000_000_000, {
        perSeedBySpec: { 'idea-a': row.perSeed! },
      }).inputHash,
    );
    // No log payload → no perSeed field (absent, not empty).
    const bare = buildPaperResults([entry], 1_760_000_000_000, {});
    expect(bare.rows[0]!.perSeed).toBeUndefined();
  });
});

describe('ablationNoOpGroups', () => {
  it('finds groups where ablations are indistinguishable from the main run', () => {
    const groups = ablationNoOpGroups([
      { specIds: ['idea-x', 'idea-x-abl-a', 'idea-x-abl-b'], metrics: ['acc'] },
      { specIds: ['idea-x-abl-c', 'idea-x-abl-d'], metrics: ['acc'] },
      { specIds: ['idea-a', 'idea-b'], metrics: ['acc'] },
    ]);
    // Only the group touching BOTH sides is the I26 signature; ablations
    // colliding with each other can be a real mathematical coincidence.
    expect(groups).toHaveLength(1);
    expect(groups[0]?.specIds).toContain('idea-x');
  });

  it('stays silent without ablation rows or without groups', () => {
    expect(ablationNoOpGroups([])).toEqual([]);
    expect(ablationNoOpGroups([{ specIds: ['idea-a', 'idea-b'], metrics: [] }])).toEqual([]);
  });
});
