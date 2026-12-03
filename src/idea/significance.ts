/**
 * Per-seed significance against a baseline — a fact for the agent to quote,
 * never a verdict on its own.
 *
 * Seeds are few (2–5), so the test is an exact permutation over the combined
 * labels: every split is enumerated, no t-distribution assumptions, p is the
 * fraction of splits whose |mean difference| reaches the observed one. The
 * confidence interval is a seeded bootstrap (fixed LCG) so the same numbers
 * always produce the same interval — a CI that drifts between runs cannot be
 * quoted as evidence.
 */

export interface SignificanceResult {
  method: 'exact-permutation' | 'insufficient';
  methodId: string;
  direction: 'higher' | 'lower';
  nOwn: number;
  nBaseline: number;
  ownMean: number;
  baselineMean: number;
  /** ownMean − baselineMean (read against `direction`). */
  delta: number;
  /** Two-sided exact permutation p; null when either side has < 2 seeds. */
  pValue: number | null;
  /** Seeded bootstrap percentile interval for the delta; null when insufficient. */
  ci95: [number, number] | null;
}

const BOOTSTRAP_SAMPLES = 2000;

/** Deterministic LCG — same seed, same interval, every run. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** All C(n+m, n) ways to label n slots out of n+m items. */
function combinations(n: number, m: number): number[][] {
  const out: number[][] = [];
  const pick: number[] = [];
  const walk = (start: number, left: number): void => {
    if (left === 0) {
      out.push([...pick]);
      return;
    }
    for (let i = start; i <= n + m - left; i += 1) {
      pick.push(i);
      walk(i + 1, left - 1);
      pick.pop();
    }
  };
  walk(0, n);
  return out;
}

export function compareSignificance(
  methodId: string,
  own: number[],
  baseline: number[],
  direction: 'higher' | 'lower' = 'higher',
): SignificanceResult {
  const ownValues = own.filter((value) => Number.isFinite(value));
  const baseValues = baseline.filter((value) => Number.isFinite(value));
  const ownMean = ownValues.length > 0 ? mean(ownValues) : Number.NaN;
  const baselineMean = baseValues.length > 0 ? mean(baseValues) : Number.NaN;
  const delta = ownMean - baselineMean;
  if (ownValues.length < 2 || baseValues.length < 2) {
    return {
      method: 'insufficient',
      methodId,
      direction,
      nOwn: ownValues.length,
      nBaseline: baseValues.length,
      ownMean,
      baselineMean,
      delta,
      pValue: null,
      ci95: null,
    };
  }

  const combined = [...ownValues, ...baseValues];
  const n = ownValues.length;
  const observed = Math.abs(delta);
  let extreme = 0;
  let total = 0;
  for (const ownIdx of combinations(n, baseValues.length)) {
    const ownSet = new Set(ownIdx);
    let sum = 0;
    combined.forEach((value, index) => {
      if (ownSet.has(index)) sum += value;
    });
    const permOwn = sum / n;
    const permBase = (combined.reduce((a, b) => a + b, 0) - sum) / baseValues.length;
    total += 1;
    if (Math.abs(permOwn - permBase) >= observed - 1e-12) extreme += 1;
  }

  const random = lcg(0x5eed);
  const deltas: number[] = [];
  for (let b = 0; b < BOOTSTRAP_SAMPLES; b += 1) {
    let ownSum = 0;
    for (let i = 0; i < n; i += 1) ownSum += ownValues[Math.floor(random() * n)]!;
    let baseSum = 0;
    for (let i = 0; i < baseValues.length; i += 1) {
      baseSum += baseValues[Math.floor(random() * baseValues.length)]!;
    }
    deltas.push(ownSum / n - baseSum / baseValues.length);
  }
  deltas.sort((a, b) => a - b);
  const at = (q: number): number => deltas[Math.min(deltas.length - 1, Math.floor(q * deltas.length))]!;

  return {
    method: 'exact-permutation',
    methodId,
    direction,
    nOwn: ownValues.length,
    nBaseline: baseValues.length,
    ownMean,
    baselineMean,
    delta,
    pValue: extreme / total,
    ci95: [at(0.025), at(0.975)],
  };
}
