import { describe, expect, it } from 'vitest';
import {
  assertNoveltyClear,
  DEGRADED_NOVELTY_TTL_MS,
  type NoveltyReport,
} from '../src/idea/novelty.js';
import { IdeaseekError } from '../src/core/errors.js';

/**
 * Novelty experiment-gate semantics for degraded (local-only) prior-art
 * passes: fresh = warn (flag on the result, never silent), expired = the
 * freshness clock runs out and the report blocks like any stale one.
 * Precedence (missing/stale > ABANDON > clock) is pinned here — the e2e
 * path only proves one branch at a time.
 */

const EXPECTED = { ideaId: 'alpha', cardVersion: 1 };

function report(overrides: Partial<NoveltyReport> = {}): NoveltyReport {
  return {
    contract: 'novelty-check-v1',
    ideaId: 'alpha',
    cardVersion: 1,
    inputHash: 'sha256:test',
    skills: {
      novelty: { name: 'novelty-check', sha256: 'a'.repeat(64) },
      priorArt: { name: 'prior-art-search', sha256: 'b'.repeat(64) },
    },
    generatedAt: Date.now(),
    harnessRuntime: 'fake',
    verdict: 'PROCEED',
    score: 8,
    positioning: 'p',
    claims: [],
    patents: [],
    priorArtDegraded: false,
    notes: [],
    candidateRefs: [],
    ...overrides,
  };
}

const expiredOverrides = {
  priorArtDegraded: true,
  generatedAt: Date.now() - DEGRADED_NOVELTY_TTL_MS - 1_000,
};

describe('assertNoveltyClear degraded freshness clock', () => {
  it('lets a fresh degraded report through with degraded=true (warn, not block)', () => {
    expect(assertNoveltyClear(report({ priorArtDegraded: true }), EXPECTED)).toEqual({
      applied: true,
      waived: false,
      degraded: true,
    });
  });

  it('passes a non-degraded report with degraded=false', () => {
    expect(assertNoveltyClear(report(), EXPECTED).degraded).toBe(false);
  });

  it('blocks an expired degraded report and names both exits', () => {
    let caught: unknown;
    try {
      assertNoveltyClear(report(expiredOverrides), EXPECTED);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IdeaseekError);
    const error = caught as IdeaseekError;
    expect(error.code).toBe('USER_INPUT_REQUIRED');
    expect(error.message).toContain('older than 7d');
    expect(error.message).toContain('--force');
    expect(error.message).toContain('--waive-novelty');
  });

  it('waives an expired degraded report with an audited reason', () => {
    expect(
      assertNoveltyClear(report(expiredOverrides), EXPECTED, {
        waiveNovelty: 'web access still down',
      }),
    ).toEqual({ applied: true, waived: true, degraded: true });
  });

  it('keeps ABANDON precedence over the clock', () => {
    const abandoned = report({ ...expiredOverrides, verdict: 'ABANDON', score: 2 });
    expect(() => assertNoveltyClear(abandoned, EXPECTED)).toThrow(/ABANDON/);
  });

  it('keeps card staleness precedence over the clock', () => {
    const staleCard = report({ ...expiredOverrides, cardVersion: 99 });
    expect(() => assertNoveltyClear(staleCard, EXPECTED)).toThrow(/no current novelty report/);
  });

  it('missing report stays blocked (degraded flag irrelevant)', () => {
    let caught: unknown;
    try {
      assertNoveltyClear(null, EXPECTED);
    } catch (error) {
      caught = error;
    }
    expect((caught as IdeaseekError).code).toBe('USER_INPUT_REQUIRED');
    expect(assertNoveltyClear(null, EXPECTED, { waiveNovelty: 'audited' })).toEqual({
      applied: false,
      waived: true,
      degraded: false,
    });
  });
});
