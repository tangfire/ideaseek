import { open, rm, stat } from 'node:fs/promises';
import { join, resolve, relative, sep } from 'node:path';
import { IdeaseekError } from '../core/errors.js';
import type { ContentHash } from '../core/hash.js';
import { acquireDataset, type AcquireFetch } from './dataset-acquire.js';
import type { IndexHit, IndexSearchResult } from './academic-index.js';

/**
 * `ideaseek literature fetch` — the missing leg of the reading chain.
 *
 * The academic index could already SEARCH (dataset discovery, comparison
 * planner) but nothing could bring an open-access PDF into the project:
 * "download the recent SOTA papers" only worked by leaving the platform.
 * This module closes that gap with the platform's existing guards:
 *
 * - selection is deterministic and auditable: https-only, optional year
 *   window, dedup by download url, hard cap, and every refusal is reported
 *   with a reason (so a fetch that returns 0 files says WHY);
 * - staging reuses `acquireDataset` (byte ceiling, idle timeout, atomic
 *   `.part` → rename, never overwrite) instead of a second transport;
 * - the staged bytes must actually start with `%PDF` — an index that
 *   vouches for a url can still be wrong, and a landing page must never
 *   become a "paper" in `incoming/`;
 * - filenames are derived from the paper title under the same charset rule
 *   `safeFilename` enforces on urls, so `scan` classifies the result as a
 *   paper by extension.
 *
 * Secrets: none. Both indexes are keyless (optional polite-pool ids live in
 * the host environment and are never printed by this module).
 */

export interface FetchTarget {
  title: string;
  year: number | null;
  /** https direct-PDF url from the index. */
  pdfUrl: string;
  /** Safe `[A-Za-z0-9._-]` filename ending in `.pdf`. */
  filename: string;
  endpoint: IndexHit['endpoint'];
  indexId: string | null;
  landingUrl: string | null;
}

export type SkipReason =
  'no-open-pdf' | 'not-https' | 'outside-year-window' | 'year-unknown' | 'duplicate' | 'over-limit';

export interface SkippedHit {
  title: string;
  indexId: string | null;
  reason: SkipReason;
}

export interface SelectOptions {
  /** Hard cap on returned targets (>= 1). */
  limit: number;
  /** Inclusive publication-year window; unset = no filtering. */
  yearFrom?: number | undefined;
  yearTo?: number | undefined;
}

export interface SelectResult {
  targets: FetchTarget[];
  skipped: SkippedHit[];
}

/**
 * Slugifies an arbitrary (possibly unicode, possibly hostile) paper title
 * into a filename `safeFilename` would accept from a url: ascii
 * `[A-Za-z0-9._-]`, starting with an alphanumeric, ≤ 200 chars including
 * the `.pdf` suffix. Empty slugs fall back to the url's path segment, then
 * to a stable `paper-<hash>` name — never to an empty or dot-prefixed name.
 */
export function filenameForTitle(title: string, pdfUrl: string): string {
  const slug = title
    .normalize('NFKD')
    // Strip combining marks left by NFKD (é → e + ́).
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const candidates = [slug];
  try {
    const segment = new URL(pdfUrl).pathname.split('/').filter(Boolean).pop() ?? '';
    const fromUrl = segment
      .replace(/\.pdf$/i, '')
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (fromUrl) candidates.push(fromUrl);
  } catch {
    // unparseable url — the hash fallback below still yields a name
  }
  for (const candidate of candidates) {
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,194}$/.test(candidate)) {
      return `${candidate}.pdf`;
    }
  }
  let hash = 0;
  for (const char of pdfUrl) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `paper-${hash.toString(16).padStart(8, '0')}.pdf`;
}

/**
 * Pure selection over index hits: https-only, optional inclusive year
 * window, dedup by download url, cap at `limit`, first match wins. Every
 * excluded hit is returned with its reason so the CLI can print an honest
 * "why nothing was downloaded".
 */
export function selectPdfTargets(hits: IndexHit[], opts: SelectOptions): SelectResult {
  const limit = Math.max(1, opts.limit);
  const targets: FetchTarget[] = [];
  const skipped: SkippedHit[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (targets.length >= limit) {
      skipped.push({ title: hit.title, indexId: hit.indexId, reason: 'over-limit' });
      continue;
    }
    if (!hit.pdfUrl) {
      skipped.push({ title: hit.title, indexId: hit.indexId, reason: 'no-open-pdf' });
      continue;
    }
    if (!hit.pdfUrl.startsWith('https://')) {
      skipped.push({ title: hit.title, indexId: hit.indexId, reason: 'not-https' });
      continue;
    }
    if (opts.yearFrom !== undefined || opts.yearTo !== undefined) {
      if (hit.year === null) {
        skipped.push({ title: hit.title, indexId: hit.indexId, reason: 'year-unknown' });
        continue;
      }
      if (
        (opts.yearFrom !== undefined && hit.year < opts.yearFrom) ||
        (opts.yearTo !== undefined && hit.year > opts.yearTo)
      ) {
        skipped.push({ title: hit.title, indexId: hit.indexId, reason: 'outside-year-window' });
        continue;
      }
    }
    if (seen.has(hit.pdfUrl)) {
      skipped.push({ title: hit.title, indexId: hit.indexId, reason: 'duplicate' });
      continue;
    }
    seen.add(hit.pdfUrl);
    targets.push({
      title: hit.title,
      year: hit.year,
      pdfUrl: hit.pdfUrl,
      filename: filenameForTitle(hit.title, hit.pdfUrl),
      endpoint: hit.endpoint,
      indexId: hit.indexId,
      landingUrl: hit.url,
    });
  }
  return { targets, skipped };
}

export type FetchStatus = 'downloaded' | 'skipped-existing' | 'failed';

export interface FetchOutcome {
  target: FetchTarget;
  status: FetchStatus;
  /** Absolute staged path (downloaded only). */
  path?: string;
  sha256?: ContentHash;
  bytes?: number;
  /** Failure detail — url-sanitized, never a stack trace. */
  error?: string;
}

export interface FetchPdfsInput {
  targets: FetchTarget[];
  /** Absolute directory to stage into (created if missing). */
  destDir: string;
  maxBytes: number;
  timeoutMs: number;
  fetchImpl?: AcquireFetch;
}

/** Refuses any destination that resolves outside the project root. */
export function assertInsideRoot(root: string, destDir: string): string {
  const resolved = resolve(destDir);
  const rel = relative(resolve(root), resolved);
  if (rel.startsWith(`..${sep}`) || rel === '..' || rel.startsWith('/')) {
    throw new IdeaseekError(
      'INVALID_ARGUMENT',
      `destination "${destDir}" resolves outside the project root — pass a relative dir like incoming`,
    );
  }
  return resolved;
}

/**
 * Stages every target sequentially. One failure never aborts the batch: the
 * caller gets per-target outcomes and decides the exit code. Existing files
 * are SKIPPED, never overwritten (same contract as `datasets acquire`).
 */
export async function fetchLiteraturePdfs(input: FetchPdfsInput): Promise<FetchOutcome[]> {
  const outcomes: FetchOutcome[] = [];
  for (const target of input.targets) {
    const finalPath = join(input.destDir, target.filename);
    try {
      const existing = await stat(finalPath).catch(() => null);
      if (existing) {
        outcomes.push({ target, status: 'skipped-existing', path: finalPath });
        continue;
      }
      const acquired = await acquireDataset({
        url: target.pdfUrl,
        filename: target.filename,
        destDir: input.destDir,
        maxBytes: input.maxBytes,
        timeoutMs: input.timeoutMs,
        fetchImpl: input.fetchImpl,
      });
      // The index vouching for a url is not proof the bytes are a PDF: a
      // redirect to an html error page must not become a "paper".
      const handle = await open(acquired.path, 'r');
      try {
        const head = Buffer.alloc(5);
        await handle.read(head, 0, 5, 0);
        if (head.toString('latin1', 0, 4) !== '%PDF') {
          await rm(acquired.path, { force: true });
          outcomes.push({
            target,
            status: 'failed',
            error: `staged bytes are not a PDF (no %PDF header) from ${target.pdfUrl} — removed the fake`,
          });
          continue;
        }
      } finally {
        await handle.close();
      }
      outcomes.push({
        target,
        status: 'downloaded',
        path: acquired.path,
        sha256: acquired.sha256,
        bytes: acquired.bytes,
      });
    } catch (error) {
      const err = error as { code?: string; message?: string };
      if (err.code === 'ALREADY_COMMITTED') {
        outcomes.push({ target, status: 'skipped-existing', path: finalPath });
        continue;
      }
      outcomes.push({
        target,
        status: 'failed',
        error: `${err.code ?? 'INTERNAL'}: ${(err.message ?? String(error)).slice(0, 300)}`,
      });
    }
  }
  return outcomes;
}

export interface FetchSummary {
  downloaded: number;
  skippedExisting: number;
  failed: number;
}

export function summarize(outcomes: FetchOutcome[]): FetchSummary {
  let downloaded = 0;
  let skippedExisting = 0;
  let failed = 0;
  for (const outcome of outcomes) {
    if (outcome.status === 'downloaded') downloaded += 1;
    else if (outcome.status === 'skipped-existing') skippedExisting += 1;
    else failed += 1;
  }
  return { downloaded, skippedExisting, failed };
}

/** Human-readable skip lines; grouped so the "why 0 files" case is explicit. */
export function skipNote(skipped: SkippedHit[]): string {
  if (skipped.length === 0) return '';
  const counts = new Map<SkipReason, number>();
  for (const entry of skipped) counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1);
  const parts = [...counts.entries()].map(([reason, count]) => `${count} ${reason}`);
  return `  skipped ${skipped.length} hit(s): ${parts.join(', ')}\n`;
}

/** Re-exported so the CLI can print the same endpoint evidence the planner does. */
export type { IndexSearchResult };
