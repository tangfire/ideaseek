import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { IdeaseekError } from '../core/errors.js';
import { sha256Of } from '../core/hash.js';
import { writeFileAtomic } from '../core/atomic.js';

/**
 * manuscript-review-v1 — an OPTIONAL agent review of the assembled
 * manuscript (owner ruling: 可选, warn gate). The judgment "is this paper
 * coherent and does every claim sit where its evidence is" belongs to an
 * agent; the platform verifies only the mechanical boundary: a closed
 * verdict enum and issues that name a location (a verdict whose issues
 * point nowhere cannot be triaged). A `revise` verdict NEVER fails the
 * compile — it travels as a warning with the issues, because the build
 * itself is a fact and the review is a judgment.
 *
 * Registered as a JSON Schema (schema-registry completeness demands it).
 */
export const MANUSCRIPT_REVIEW_SCHEMA = 'manuscript-review-v1';

export interface ManuscriptReviewIssue {
  severity: 'blocking' | 'minor';
  detail: string;
  /** Section/figure/table identifier the issue points at (never invented). */
  location: string;
}

export interface ManuscriptReviewVote {
  slot: string;
  ok: boolean;
  verdict?: 'pass' | 'revise';
  issueCount?: number;
  error?: string;
}

export interface ManuscriptReviewResult {
  contract: string;
  verdict: 'pass' | 'revise';
  issues: ManuscriptReviewIssue[];
  summary: string;
  generatedAt: number;
  inputsHash: string;
  /** Which samples this verdict came from — one call flips, votes do not. */
  votes?: ManuscriptReviewVote[];
}

export function manuscriptReviewPath(root: string): string {
  return join(root, 'reports', 'paper', 'manuscript-review.json');
}

export const MANUSCRIPT_REVIEW_CONTRACT = [
  `# IdeaSeek output contract (${MANUSCRIPT_REVIEW_SCHEMA})`,
  '',
  'You are reviewing an assembled manuscript against its own plan. Reply with',
  'ONE JSON object and nothing else:',
  '',
  '{"verdict": "pass" | "revise",',
  ' "issues": [{"severity": "blocking" | "minor", "detail": "...", "location": "<section id, figure id or table id from the manuscript>"}],',
  ' "summary": "..."}',
  '',
  'Rules:',
  '- verdict is "revise" when any blocking issue exists; "pass" otherwise.',
  '- Every issue MUST carry a location that appears in the provided manuscript',
  '  (section heading, figure/table id) — an issue that points nowhere is a',
  '  guess and will be refused.',
  '- Check: claims sit next to the evidence that supports them; tables and',
  '  figures named in the text exist; the evidence-tier statement matches the',
  '  recorded scale when present; no unresolved placeholder text.',
  '- issues may be empty ONLY when verdict is "pass".',
  '- summary: 1-3 honest sentences.',
  '- No prose, no markdown fence, no commentary outside the JSON object.',
].join('\n');

/**
 * The review judges numbers the manuscript attributes to registered
 * artifacts — results export, experiment record (baselines), analysis
 * (deltas), run log (per-seed values), and the pinned preset source the
 * Setup cites. Without those artifacts in the request, every citation
 * outside the manuscript can only be answered "not part of the provided
 * evidence record", which flags correct sourcing as unverifiable. Absent
 * files stay absent, so the review still sees honest holes.
 */
async function buildEvidenceSections(root: string): Promise<string> {
  const parts: string[] = [];
  const cap = 80_000;
  // A run log carries its per-seed payload as one dense line. In a request
  // this size the reviewer has reported "per-seed values are not in the
  // evidence" when they were present — a pretty-printed copy makes them
  // findable instead of buried in a single long line.
  const prettyJsonLines = (text: string): string => {
    const out: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
      try {
        out.push(JSON.stringify(JSON.parse(trimmed), null, 2));
      } catch {
        // not a JSON line (tracebacks, prose) — keep the raw text only
      }
    }
    return out.join('\n\n');
  };
  const push = (rel: string, label: string, text: string): void => {
    let body = text.length > cap ? `${text.slice(0, cap)}\n...[truncated]` : text;
    const pretty = prettyJsonLines(text);
    if (pretty) body += `\n\npretty-printed JSON payloads:\n${pretty}`;
    parts.push(`### ${label}\npath: ${rel}\n${body}`);
  };
  const read = async (rel: string, label: string): Promise<void> => {
    try {
      push(rel, label, await readFile(join(root, rel), 'utf8'));
    } catch {
      // absent artifact: a citation pointing at it will read as unverifiable
    }
  };

  await read('reports/paper/results.json', 'Registered results export');
  let rows: Array<{ ideaId?: string; specId?: string; protocolId?: string }> = [];
  try {
    const parsed = JSON.parse(
      await readFile(join(root, 'reports', 'paper', 'results.json'), 'utf8'),
    ) as { rows?: Array<{ ideaId?: string; specId?: string; protocolId?: string }> };
    rows = parsed.rows ?? [];
  } catch {
    rows = [];
  }
  const seenIdeas = new Set<string>();
  for (const row of rows) {
    if (!row.ideaId || !row.specId) continue;
    const expRel = `ideas/${row.ideaId}/experiments`;
    let files: string[] = [];
    try {
      files = await readdir(join(root, expRel));
    } catch {
      continue;
    }
    for (const file of files) {
      // Ablation attempts carry the evidence for "the recorded ablations
      // produced no valid evidence" — identical metrics across variants are
      // only checkable if the attempt records travel with the request.
      if (
        !file.startsWith(`${row.specId}-v`) &&
        !file.startsWith(`${row.specId}-abl-`)
      ) {
        continue;
      }
      if (!file.endsWith('.json')) continue;
      const rel = `${expRel}/${file}`;
      try {
        const text = await readFile(join(root, rel), 'utf8');
        push(rel, 'Experiment record', text);
        const record = JSON.parse(text) as { result?: { logRefs?: string[] } };
        for (const logRel of record.result?.logRefs ?? []) {
          await read(logRel, 'Run log (per-seed values live here)');
        }
      } catch {
        // unreadable record: skip, the citation stays unverifiable
      }
    }
    await read(`${expRel}/analysis.json`, 'Registered analysis (baseline deltas)');
    if (!seenIdeas.has(row.ideaId)) {
      seenIdeas.add(row.ideaId);
      await read(`ideas/${row.ideaId}/config/train.json`, 'Seed and metric declarations');
      await read(`ideas/${row.ideaId}/src/configs.py`, 'Pinned preset source (Setup claims)');
      await read(`ideas/${row.ideaId}/src/nn.py`, 'Pinned model source (architecture claims)');
      await read(
        `ideas/${row.ideaId}/src/sim.py`,
        'Pinned metric source (TARGET_ACC, rounds-to-target semantics)',
      );
      await read(
        `ideas/${row.ideaId}/src/data.py`,
        'Pinned data source (label-skew partition scheme)',
      );
    }
  }
  // The protocol lock lives in the project database rather than a file, so a
  // table that quotes protocolHash reads as unsourced unless the lock itself
  // travels with the evidence.
  const protocolIds = [
    ...new Set(rows.map((row) => row.protocolId).filter((id): id is string => Boolean(id))),
  ];
  if (protocolIds.length > 0) {
    try {
      const { ProjectRuntime } = await import('../workflow/runtime.js');
      const runtime = await ProjectRuntime.open({ cwd: root, recover: false });
      try {
        for (const protocolId of protocolIds) {
          const lock = await runtime.db.getProtocolLock(protocolId);
          if (lock) {
            push(
              `db:protocol-lock:${protocolId}`,
              'Registered protocol lock (project database)',
              JSON.stringify(lock, null, 2),
            );
          }
        }
      } finally {
        await runtime.close();
      }
    } catch {
      // no initialized database: the protocolHash citation stays unverifiable
    }
  }
  // The comparison registry is the evidence behind "the official repositories
  // were smoke-tested": the matrix registers each method as official-code with
  // its repo, and every repair log records the smoke-test attempt itself.
  await read('knowledge/comparison-matrix.json', 'Registered comparison matrix');
  try {
    const entries = await readdir(join(root, 'comparisons'), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await read(`comparisons/${entry.name}/repair.json`, `Smoke-test record (${entry.name})`);
      }
    }
  } catch {
    // no comparisons directory: the smoke-test claim will read as unverifiable
  }
  return parts.join('\n\n');
}

export async function buildManuscriptReviewRequest(root: string): Promise<{
  instruction: string;
  outputSchema: string;
  idempotencyKey: string;
}> {
  let manuscriptJson = '(no stored manuscript — run: ideaseek paper write)';
  try {
    manuscriptJson = await readFile(join(root, 'reports', 'paper', 'manuscript.json'), 'utf8');
  } catch {
    // honest absence above
  }
  let mainText = '(no assembled main.tex yet)';
  try {
    mainText = await readFile(join(root, 'paper', 'main.tex'), 'utf8');
  } catch {
    // honest absence above
  }
  const evidence = await buildEvidenceSections(root);
  const instruction = [
    '## Stored manuscript (JSON: sections, claims, bibliography)',
    manuscriptJson,
    '',
    '## Assembled LaTeX (the text the PDF will show)',
    mainText,
    ...(evidence
      ? [
          '',
          '## Registered evidence',
          'The manuscript attributes numbers to registered artifacts; those artifacts are embedded',
          'below. A number that appears in the manuscript and in this evidence is registered; a',
          'number in the manuscript but not here is unregistered — say so. A number here but not',
          'in the manuscript is context, not a defect.',
          '',
          evidence,
        ]
      : []),
    '',
    MANUSCRIPT_REVIEW_CONTRACT,
  ].join('\n');
  return {
    instruction,
    outputSchema: MANUSCRIPT_REVIEW_SCHEMA,
    idempotencyKey: `manuscript-review:${sha256Of(instruction)}`,
  };
}

/**
 * One model sample of a review can flip on the same manuscript; a majority
 * does not. Ties resolve to revise — a split review never silently passes —
 * and a revise majority unions every slot's issues (deduplicated by
 * location+detail, stronger severity kept), so no finding a judge made is
 * lost. A pass majority carries no issues: the blocking verdicts were
 * overruled by the vote, which is what voting means.
 */
export function majorityVoteReview(
  samples: { verdict: 'pass' | 'revise'; issues: ManuscriptReviewIssue[]; summary: string }[],
): { verdict: 'pass' | 'revise'; issues: ManuscriptReviewIssue[]; summary: string } | null {
  if (samples.length === 0) return null;
  const reviseCount = samples.filter((sample) => sample.verdict === 'revise').length;
  const verdict: 'pass' | 'revise' = reviseCount * 2 >= samples.length ? 'revise' : 'pass';
  if (verdict === 'pass') {
    return {
      verdict: 'pass',
      issues: [],
      summary: samples.find((sample) => sample.verdict === 'pass')!.summary,
    };
  }
  const merged = new Map<string, ManuscriptReviewIssue>();
  for (const sample of samples) {
    for (const issue of sample.issues) {
      const key = `${issue.location} ${issue.detail}`;
      const existing = merged.get(key);
      if (!existing || (issue.severity === 'blocking' && existing.severity !== 'blocking')) {
        merged.set(key, issue);
      }
    }
  }
  return {
    verdict: 'revise',
    issues: [...merged.values()],
    summary: samples.find((sample) => sample.verdict === 'revise')?.summary ?? samples[0]!.summary,
  };
}

/** Structural validation — issues without a location are guesses, refused. */
export function parseManuscriptReviewOutput(
  output: string,
): Omit<ManuscriptReviewResult, 'contract' | 'generatedAt' | 'inputsHash'> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    throw new IdeaseekError(
      'PARSE_FAILED',
      `manuscript-review output is not valid JSON: ${(error as Error).message}`,
    );
  }
  const record = parsed as Record<string, unknown>;
  if (record.verdict !== 'pass' && record.verdict !== 'revise') {
    throw new IdeaseekError('PARSE_FAILED', 'manuscript-review verdict must be pass | revise');
  }
  if (!Array.isArray(record.issues)) {
    throw new IdeaseekError('PARSE_FAILED', 'manuscript-review issues must be an array');
  }
  const issues: ManuscriptReviewIssue[] = [];
  for (const raw of record.issues as unknown[]) {
    const issue = raw as Record<string, unknown>;
    if (
      !issue ||
      (issue.severity !== 'blocking' && issue.severity !== 'minor') ||
      typeof issue.detail !== 'string' ||
      !issue.detail.trim() ||
      typeof issue.location !== 'string' ||
      !issue.location.trim()
    ) {
      throw new IdeaseekError(
        'PARSE_FAILED',
        'each manuscript-review issue needs severity (blocking|minor), a non-empty detail and a non-empty location — an issue that points nowhere is a guess',
      );
    }
    issues.push({
      severity: issue.severity,
      detail: String(issue.detail),
      location: String(issue.location),
    });
  }
  if (record.verdict === 'revise' && issues.length === 0) {
    throw new IdeaseekError('PARSE_FAILED', 'verdict revise requires at least one issue');
  }
  if (record.verdict === 'pass' && issues.some((issue) => issue.severity === 'blocking')) {
    throw new IdeaseekError(
      'PARSE_FAILED',
      'verdict pass cannot carry blocking issues — decide again',
    );
  }
  if (typeof record.summary !== 'string' || !record.summary.trim()) {
    throw new IdeaseekError('PARSE_FAILED', 'manuscript-review summary must be non-empty');
  }
  return {
    verdict: record.verdict,
    issues,
    summary: String(record.summary),
  };
}

export async function readManuscriptReview(root: string): Promise<ManuscriptReviewResult | null> {
  try {
    const report = JSON.parse(
      await readFile(manuscriptReviewPath(root), 'utf8'),
    ) as ManuscriptReviewResult;
    return report.contract === MANUSCRIPT_REVIEW_SCHEMA ? report : null;
  } catch {
    return null;
  }
}

export async function writeManuscriptReview(
  root: string,
  report: Omit<ManuscriptReviewResult, 'contract' | 'generatedAt' | 'inputsHash'>,
  inputsHash: string,
  now: number,
): Promise<string> {
  const path = manuscriptReviewPath(root);
  const full: ManuscriptReviewResult = {
    contract: MANUSCRIPT_REVIEW_SCHEMA,
    ...report,
    generatedAt: now,
    inputsHash,
  };
  await writeFileAtomic(path, `${JSON.stringify(full, null, 2)}\n`);
  return path;
}
