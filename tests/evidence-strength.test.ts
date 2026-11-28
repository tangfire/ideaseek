import { describe, expect, it } from 'vitest';
import {
  buildEvidenceStrengthRequest,
  parseEvidenceStrengthOutput,
} from '../src/idea/evidence-strength.js';

/**
 * evidence-strength-v1 — the agent's judgment "does the recorded evidence
 * support the claim strength?" must quote the analysis lines it used; a
 * verdict without quoted lines is a guess and the parser refuses it.
 * setIdeaStatus SUPPORTED requires the artifact to exist (ruling④).
 */
describe('evidence-strength contract', () => {
  it('parses a well-formed verdict and refuses guess-shaped output', () => {
    expect(
      parseEvidenceStrengthOutput(
        JSON.stringify({
          verdict: 'sufficient',
          evidence: ['coverage.missing is empty and deltas beat the baseline'],
        }),
      ),
    ).toEqual({
      verdict: 'sufficient',
      evidence: ['coverage.missing is empty and deltas beat the baseline'],
    });
    expect(
      parseEvidenceStrengthOutput(
        JSON.stringify({
          verdict: 'insufficient',
          evidence: ['zeroVariance: true, waived: false'],
        }),
      ).verdict,
    ).toBe('insufficient');

    expect(() => parseEvidenceStrengthOutput('not json')).toThrow(/not valid JSON/);
    expect(() =>
      parseEvidenceStrengthOutput(JSON.stringify({ verdict: 'maybe', evidence: ['x'] })),
    ).toThrow(/sufficient \| insufficient/);
    expect(() =>
      parseEvidenceStrengthOutput(JSON.stringify({ verdict: 'sufficient', evidence: [] })),
    ).toThrow(/guess/);
    expect(() =>
      parseEvidenceStrengthOutput(JSON.stringify({ verdict: 'sufficient', evidence: [7] })),
    ).toThrow(/quoted strings/);
  });

  it('builds an instruction that carries the analysis facts and pins an idempotency key', () => {
    const analysis = JSON.stringify({
      verdict: 'supported',
      evidenceTier: { zeroVariance: false },
    });
    const request = buildEvidenceStrengthRequest(analysis);
    expect(request.outputSchema).toBe('evidence-strength-v1');
    expect(request.instruction).toContain('zeroVariance');
    expect(request.instruction).toContain('evidenceTier');
    expect(request.idempotencyKey).toMatch(/^evidence-strength:sha256:/);
    // Same analysis → same key (a rerun must not double-judge).
    expect(buildEvidenceStrengthRequest(analysis).idempotencyKey).toBe(request.idempotencyKey);
  });
});
