import { describe, expect, it } from 'vitest';
import { detectAblationNoOp } from '../src/idea/ablation.js';

/**
 * I26: the platform appends `--ablate <id>`, but an entry that ignores argv
 * runs the full mechanism for every variant, so all ablations register
 * byte-identical metrics and the mechanism ladder reads drop=0 as evidence.
 * The mechanical signature is a batch whose succeeded entries never differ:
 * one fingerprint across every succeeded variant. Partial collisions are
 * legitimate (two removals can coincide mathematically), so only the
 * all-identical batch is refused.
 */

const entry = (
  ablationId: string,
  value: number,
  status = 'succeeded',
  ablateEcho?: string | null,
) => ({
  ablationId,
  resultStatus: status,
  ...(ablateEcho !== undefined ? { ablateEcho } : {}),
  metrics: [{ name: 'acc', value }],
});

describe('detectAblationNoOp', () => {
  it('flags a batch whose succeeded variants all share one fingerprint', () => {
    const ids = detectAblationNoOp([
      entry('w-o-probe', 10.5),
      entry('no-reweighting', 10.5),
      entry('random-basis', 10.5),
    ]);
    expect(ids).toEqual(['w-o-probe', 'no-reweighting', 'random-basis']);
  });

  it('stays silent when any succeeded variant differs (partial collisions are real)', () => {
    expect(
      detectAblationNoOp([
        entry('w-o-probe', 22.5314),
        entry('full-feature', 22.5314),
        entry('random-basis', 23.2005),
      ]),
    ).toBeNull();
  });

  it('ignores a lone succeeded entry and failed entries', () => {
    expect(detectAblationNoOp([entry('only', 1.0)])).toBeNull();
    expect(
      detectAblationNoOp([
        entry('a', 1.0, 'failed'),
        entry('b', 1.0, 'failed'),
      ]),
    ).toBeNull();
    // Failed entries do not excuse succeeded no-ops.
    expect(
      detectAblationNoOp([
        entry('a', 1.0),
        entry('b', 1.0),
        entry('c', 1.0, 'failed'),
      ]),
    ).toEqual(['a', 'b']);
  });

  it('cannot compare entries that produced no metrics', () => {
    expect(
      detectAblationNoOp([
        { ablationId: 'a', resultStatus: 'succeeded', metrics: [] },
        { ablationId: 'b', resultStatus: 'succeeded', metrics: [] },
      ]),
    ).toBeNull();
  });
  it('allows identical metrics when every entry echoes its own ablate id (proof the flag ran)', () => {
    // A genuine no-effect component is a finding, not a defect: the echo
    // distinguishes "flag honored, nothing measured" from "flag ignored".
    expect(
      detectAblationNoOp([
        entry('w-o-probe', 10.5, 'succeeded', 'w-o-probe'),
        entry('no-reweighting', 10.5, 'succeeded', 'no-reweighting'),
      ]),
    ).toBeNull();
    // A mismatched echo is not proof.
    expect(
      detectAblationNoOp([
        entry('w-o-probe', 10.5, 'succeeded', 'no-reweighting'),
        entry('no-reweighting', 10.5, 'succeeded', 'no-reweighting'),
      ]),
    ).toEqual(['w-o-probe', 'no-reweighting']);
  });
});
