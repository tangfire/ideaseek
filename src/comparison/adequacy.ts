import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IdeaseekError } from '../core/errors.js';
import { sha256Of } from '../core/hash.js';
import { writeFileAtomic } from '../core/atomic.js';

/**
 * baseline-adequacy-v1 — the judgment "do these comparisons include at
 * least one established/published baseline, or only the idea's own
 * variants?" is semantic: it belongs to an agent with the registry and
 * protocol in front of it (docs/agents.md 判断归 Agent). What the platform
 * hard-codes is the boundary: the artifact must exist, be current, and say
 * `adequate` before a paper compiles (owner ruling: experiment entry only
 * warns; compile blocks).
 *
 * Registered as prompt-only in tests/schema-registry.test.ts — the output
 * is validated structurally by parseAdequacyOutput, not by JSON Schema.
 */
export const BASELINE_ADEQUACY_SCHEMA = 'baseline-adequacy-v1';

export interface BaselineAdequacyReport {
  contract: string;
  verdict: 'adequate' | 'inadequate';
  /** Quoted registry/protocol/paper facts the judgment rests on. */
  evidence: string[];
  /** methodIds actually judged (must be registry ids, never invented). */
  citedMethods: string[];
  generatedAt: number;
  inputsHash: string;
}

export function adequacyPath(root: string): string {
  return join(root, 'knowledge', 'baseline-adequacy.json');
}

export const BASELINE_ADEQUACY_CONTRACT = [
  `# IdeaSeek output contract (${BASELINE_ADEQUACY_SCHEMA})`,
  '',
  'You are judging whether the registered comparison baselines are adequate',
  'evidence for a paper. Reply with ONE JSON object and nothing else:',
  '',
  `{"verdict": "adequate" | "inadequate",`,
  ' "evidence": ["<quoted fact from the provided registry/protocol/papers>", ...],',
  ' "citedMethods": ["<registry methodId>", ...]}',
  '',
  'Rules:',
  '- adequate requires at least ONE baseline that is an established method from',
  '  the literature (its paper is in the provided papers, or its provenance is',
  '  official-code), AND it must be a runnable comparison (status in the',
  '  registry, not an ablation control of the idea itself).',
  '- asserted provenance with no matching paper, or a set that contains only',
  "  the idea's own variants/ablations, is inadequate — say which methods you",
  '  counted and why they do not qualify.',
  '- evidence: quote the registry lines, protocol baselineEntries, or recorded',
  '  experiment rows you used, verbatim. A verdict with no quoted line is a',
  '  guess and will be refused. When a method has a recorded run, quote its',
  '  numbers — an adequacy verdict that ignores the only real accuracy in the',
  '  room is exactly the guess this contract refuses.',
  '- citedMethods: only methodIds that appear in the provided registry.',
  '- No prose, no markdown fence, no commentary outside the JSON object.',
].join('\n');

export function buildAdequacyRequest(context: {
  registry: string;
  protocolBaselines: string;
  papers: string;
  /** The results export's rows — real recorded numbers the judge must see. */
  recordedRuns: string;
  now: number;
}): { instruction: string; outputSchema: string; idempotencyKey: string } {
  const inputs = [
    '## Registered comparison methods (JSON)',
    context.registry,
    '',
    '## Protocol-declared baseline entries',
    context.protocolBaselines,
    '',
    '## Ingested papers (titles/ids the baselines may cite)',
    context.papers,
    '',
    '## Recorded experiment rows (results export, JSON)',
    context.recordedRuns,
    '',
    BASELINE_ADEQUACY_CONTRACT,
  ].join('\n');
  return {
    instruction: inputs,
    outputSchema: BASELINE_ADEQUACY_SCHEMA,
    idempotencyKey: `baseline-adequacy:${sha256Of(inputs)}`,
  };
}

/** Structural validation — a verdict without quoted evidence is refused. */
export function parseAdequacyOutput(
  output: string,
): Omit<BaselineAdequacyReport, 'contract' | 'generatedAt' | 'inputsHash'> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    throw new IdeaseekError(
      'PARSE_FAILED',
      `baseline-adequacy output is not valid JSON: ${(error as Error).message}`,
    );
  }
  const record = parsed as Record<string, unknown>;
  if (record.verdict !== 'adequate' && record.verdict !== 'inadequate') {
    throw new IdeaseekError(
      'PARSE_FAILED',
      'baseline-adequacy verdict must be adequate | inadequate',
    );
  }
  if (
    !Array.isArray(record.evidence) ||
    record.evidence.length === 0 ||
    record.evidence.some((item) => typeof item !== 'string' || !item.trim())
  ) {
    throw new IdeaseekError(
      'PARSE_FAILED',
      'baseline-adequacy evidence must be a non-empty array of quoted strings — a verdict without quoted registry/protocol lines is a guess',
    );
  }
  if (
    !Array.isArray(record.citedMethods) ||
    record.citedMethods.some((item) => typeof item !== 'string' || !item.trim())
  ) {
    throw new IdeaseekError('PARSE_FAILED', 'baseline-adequacy citedMethods must be strings');
  }
  return {
    verdict: record.verdict,
    evidence: record.evidence as string[],
    citedMethods: record.citedMethods as string[],
  };
}

export async function readAdequacy(root: string): Promise<BaselineAdequacyReport | null> {
  try {
    const report = JSON.parse(await readFile(adequacyPath(root), 'utf8')) as BaselineAdequacyReport;
    return report.contract === BASELINE_ADEQUACY_SCHEMA ? report : null;
  } catch {
    return null;
  }
}

export async function writeAdequacy(
  root: string,
  report: Omit<BaselineAdequacyReport, 'contract' | 'generatedAt' | 'inputsHash'>,
  inputsHash: string,
  now: number,
): Promise<string> {
  const path = adequacyPath(root);
  const full: BaselineAdequacyReport = {
    contract: BASELINE_ADEQUACY_SCHEMA,
    ...report,
    generatedAt: now,
    inputsHash,
  };
  await writeFileAtomic(path, `${JSON.stringify(full, null, 2)}\n`);
  return path;
}

/**
 * Compile-side boundary (owner ruling): a paper may not compile without a
 * recorded `adequate` judgment. Missing → the command that produces it;
 * inadequate → the agent's own reasons, verbatim.
 */
export async function adequacyBlockers(root: string): Promise<string[]> {
  const report = await readAdequacy(root);
  if (!report) {
    return [
      'baseline adequacy: no recorded judgment — run: ideaseek comparison assess (the agent judges whether an established baseline exists; compile refuses without it)',
    ];
  }
  if (report.verdict !== 'adequate') {
    return [
      `baseline adequacy: the agent judged the comparisons inadequate — ${report.evidence.slice(0, 3).join(' | ')} (register an established baseline and rerun: ideaseek comparison assess)`,
    ];
  }
  return [];
}
