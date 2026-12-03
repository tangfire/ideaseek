import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IdeaseekError } from '../core/errors.js';
import { sha256Of } from '../core/hash.js';
import { writeFileAtomic } from '../core/atomic.js';

/**
 * evidence-strength-v1 — "is the recorded evidence strong enough for the
 * claims being considered?" is a judgment: the agent weighs the analysis
 * facts (tier, seeds, zero variance, deltas vs spread) and quotes the lines
 * it used (docs/agents.md 判断归 Agent). The platform hard-codes only the
 * boundary: setIdeaStatus SUPPORTED refuses to run without this artifact
 * (owner ruling④ — existence, not verdict: the researcher still weighs the
 * verdict, the platform guarantees someone did).
 *
 * Registered prompt-only in tests/schema-registry.test.ts.
 */
export const EVIDENCE_STRENGTH_SCHEMA = 'evidence-strength-v1';

export interface EvidenceStrengthReport {
  contract: string;
  verdict: 'sufficient' | 'insufficient';
  /** Quoted lines from the analysis JSON the judgment rests on. */
  evidence: string[];
  generatedAt: number;
  inputsHash: string;
}

export function evidenceStrengthPath(root: string, ideaId: string): string {
  return join(root, 'ideas', ideaId, 'experiments', 'evidence-strength.json');
}

export const EVIDENCE_STRENGTH_CONTRACT = [
  `# IdeaSeek output contract (${EVIDENCE_STRENGTH_SCHEMA})`,
  '',
  'You are judging whether the RECORDED evidence supports the strength of the',
  'claims under consideration. Reply with ONE JSON object and nothing else:',
  '',
  '{"verdict": "sufficient" | "insufficient",',
  ' "evidence": ["<verbatim line from the provided analysis JSON>", ...]}',
  '',
  'Rules:',
  '- Weigh these recorded facts (quote them): evidenceTier (tier,',
  '  observedSeeds, zeroVariance, varianceUnknown, waived), coverage.missing,',
  '  baselineComparison deltas, signal.significance when present (exact',
  '  permutation p and bootstrap CI — quote the numbers), mechanismEvidence,',
  '  and the run selection.',
  '- insufficient when: the tier is smoke; zeroVariance is true and not',
  '  waived; coverage.missing is non-empty; a coverage.missing entry starts',
  '  with "signal:" (the main metric sits at/near chance — quote the entry',
  '  and the label-cardinality arithmetic it names); or the recorded spread',
  '  (seeds,',
  '  scales, ablations) could plausibly produce the observed deltas by',
  '  variation alone — say which spread you used.',
  '- sufficient only when those facts support the analysis at the strength it',
  '  issues. A supported verdict with unwaived zero variance is insufficient.',
  '- evidence: quote lines from the provided analysis JSON verbatim, numbers',
  '  exact. A verdict with no quoted line is a guess and will be refused.',
  '- No prose, no markdown fence, no commentary outside the JSON object.',
].join('\n');

export function buildEvidenceStrengthRequest(analysis: string): {
  instruction: string;
  outputSchema: string;
  idempotencyKey: string;
} {
  const instruction = [
    '## Recorded analysis (JSON — the only facts you may use)',
    analysis,
    '',
    EVIDENCE_STRENGTH_CONTRACT,
  ].join('\n');
  return {
    instruction,
    outputSchema: EVIDENCE_STRENGTH_SCHEMA,
    idempotencyKey: `evidence-strength:${sha256Of(instruction)}`,
  };
}

export function parseEvidenceStrengthOutput(
  output: string,
): Omit<EvidenceStrengthReport, 'contract' | 'generatedAt' | 'inputsHash'> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    throw new IdeaseekError(
      'PARSE_FAILED',
      `evidence-strength output is not valid JSON: ${(error as Error).message}`,
    );
  }
  const record = parsed as Record<string, unknown>;
  if (record.verdict !== 'sufficient' && record.verdict !== 'insufficient') {
    throw new IdeaseekError(
      'PARSE_FAILED',
      'evidence-strength verdict must be sufficient | insufficient',
    );
  }
  if (
    !Array.isArray(record.evidence) ||
    record.evidence.length === 0 ||
    record.evidence.some((item) => typeof item !== 'string' || !item.trim())
  ) {
    throw new IdeaseekError(
      'PARSE_FAILED',
      'evidence-strength evidence must be a non-empty array of quoted strings — a verdict without quoted analysis lines is a guess',
    );
  }
  return { verdict: record.verdict, evidence: record.evidence as string[] };
}

export async function readEvidenceStrength(
  root: string,
  ideaId: string,
): Promise<EvidenceStrengthReport | null> {
  try {
    const report = JSON.parse(
      await readFile(evidenceStrengthPath(root, ideaId), 'utf8'),
    ) as EvidenceStrengthReport;
    return report.contract === EVIDENCE_STRENGTH_SCHEMA ? report : null;
  } catch {
    return null;
  }
}

export async function writeEvidenceStrength(
  root: string,
  ideaId: string,
  report: Omit<EvidenceStrengthReport, 'contract' | 'generatedAt' | 'inputsHash'>,
  inputsHash: string,
  now: number,
): Promise<string> {
  const path = evidenceStrengthPath(root, ideaId);
  const full: EvidenceStrengthReport = {
    contract: EVIDENCE_STRENGTH_SCHEMA,
    ...report,
    generatedAt: now,
    inputsHash,
  };
  await writeFileAtomic(path, `${JSON.stringify(full, null, 2)}\n`);
  return path;
}
