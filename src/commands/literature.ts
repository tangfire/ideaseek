import type { Command } from 'commander';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IdeaseekError } from '../core/errors.js';
import { ProjectRuntime } from '../workflow/runtime.js';
import { runCli } from '../cli/runner.js';
import { detectInputDrift, readInputManifest } from '../knowledge/input-drift.js';
import {
  MODEL_OUTPUT_MARKERS,
  WATCH_CONTRACT,
  WATCH_OUTPUT_MARKERS,
  evaluateWatchGate,
  type WatchReason,
} from '../knowledge/surveillance.js';
import { collectParsedHashes, partitionPdfs } from './ingest.js';
import { committedSourcesOf, selectPendingExtracts } from './extract.js';
import { performScan } from './inputs.js';
import { action, assertConfigUsable, jsonLine } from './shared.js';

/**
 * `ideaseek literature watch` — continuous literature surveillance (design
 * review #13: synthesize/wiki were one-shot). One cron-friendly entry that
 * decides whether ANY refresh work exists, then drives the incremental
 * chain: scan → ingest → data describe → extract/synthesize (model-backed,
 * skipped without credentials) → wiki → assessment.
 *
 * Exit contract for automation: 0 = ran or nothing to do (JSON `changed`
 * and `reason` say which), 1 = a refresh step failed, 2 = the refreshed
 * assessment has blocking gaps. The gate (evaluateWatchGate) is pure and
 * unit-tested; every chain step keeps its own incremental reuse, so a
 * chain that opens because of one new paper costs one parse.
 */

interface WatchStep {
  step: string;
  status: 'ran' | 'skipped' | 'failed';
  detail: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function stepSnippet(result: { stdout: string; stderr: string }): string {
  return (result.stderr || result.stdout).trim().slice(0, 200);
}

interface DriftSummary {
  added: number;
  modified: number;
  removed: number;
  files: string[];
}

function summarizeDrift(drifted: { relPath: string; change: string }[]): DriftSummary {
  const counts = new Map<string, number>();
  for (const file of drifted) counts.set(file.change, (counts.get(file.change) ?? 0) + 1);
  return {
    added: counts.get('added') ?? 0,
    modified: counts.get('modified') ?? 0,
    removed: counts.get('removed') ?? 0,
    files: drifted.map((file) => file.relPath),
  };
}

function chainHeader(
  reason: WatchReason,
  drift: DriftSummary | null,
  pending: { ingest: number; extract: number },
  missing: string[],
): string {
  switch (reason) {
    case 'forced':
      return 'literature watch: --force → refresh chain';
    case 'first-run':
      return 'literature watch: first run → building the literature state';
    case 'outputs-missing': {
      const names = missing.map((marker) => marker.split('/').pop()).join(', ');
      return `literature watch: outputs not built yet (${names}) → refresh chain`;
    }
    case 'new-or-changed-inputs':
      return (
        `literature watch: ${drift?.added ?? 0} new, ${drift?.modified ?? 0} modified, ` +
        `${drift?.removed ?? 0} removed input(s) → refresh chain`
      );
    case 'unprocessed-inputs':
      return (
        `literature watch: ${pending.ingest} unparsed paper(s), ` +
        `${pending.extract} unextracted → refresh chain`
      );
    default:
      return 'literature watch: refresh chain';
  }
}

export function registerLiteratureCommand(program: Command): void {
  const literature = program
    .command('literature')
    .description('literature chain: continuous surveillance (watch) and academic-index fetch');

  literature
    .command('watch')
    .description(
      'detect new/changed literature and refresh scan → ingest → data → extract/synthesize → wiki → assessment incrementally (0 = current, 1 = step failed, 2 = blocking gaps)',
    )
    .option('--force', 'refresh even when inputs and outputs are current')
    .option(
      '--skip-model',
      'skip model-backed extract/synthesize steps (deterministic refresh only)',
    )
    .option('--harness <kind>', 'model harness for extract/synthesize: fake | dsh')
    .option('--question <text>', 'research question for the assessment step')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (opts: {
          force?: boolean;
          skipModel?: boolean;
          harness?: string;
          question?: string;
          json?: boolean;
        }) => {
          const { findProjectRoot } = await import('../config/paths.js');
          const root = await findProjectRoot(process.cwd());
          if (!root) {
            throw new IdeaseekError(
              'NOT_INITIALIZED',
              'no IdeaSeek project here; run: ideaseek init',
            );
          }

          const keyPresent = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
          const modelHarness =
            opts.harness ?? process.env.IDEASEEK_ASK_HARNESS ?? (keyPresent ? 'dsh' : null);
          const modelEnabled = !opts.skipModel && modelHarness !== null;

          // ---- gate inputs (cheap: fs + artifact metas, no model) ----
          const missingAll: string[] = [];
          for (const marker of WATCH_OUTPUT_MARKERS) {
            if (!(await exists(join(root, marker)))) missingAll.push(marker);
          }
          // Model-only outputs are "missing" only while a model can make them.
          const deferred = modelEnabled
            ? []
            : missingAll.filter((marker) => MODEL_OUTPUT_MARKERS.includes(marker));
          const missing = missingAll.filter((marker) => !deferred.includes(marker));

          const driftReport = await detectInputDrift(root);
          const drift = driftReport.hasBaseline ? summarizeDrift(driftReport.drifted) : null;

          let pendingIngest = 0;
          let pendingExtract = 0;
          {
            const rt = await ProjectRuntime.open({ cwd: root, recover: false });
            try {
              const manifest = await readInputManifest(root);
              if (manifest) {
                pendingIngest = partitionPdfs(manifest, await collectParsedHashes(rt)).pending
                  .length;
                const parsedSources = await committedSourcesOf(rt, 'parsed-paper');
                const extracted = await committedSourcesOf(rt, 'papercard');
                pendingExtract = selectPendingExtracts(parsedSources, extracted).length;
              }
            } finally {
              await rt.close();
            }
          }

          const decision = evaluateWatchGate({
            force: Boolean(opts.force),
            hasBaseline: driftReport.hasBaseline,
            missing,
            driftChanges: driftReport.hasBaseline ? driftReport.drifted.length : 0,
            pendingIngest,
            pendingExtract,
            modelEnabled,
          });
          const pending = { ingest: pendingIngest, extract: pendingExtract };
          const at = Date.now();

          if (!decision.changed) {
            // Surface the STORED assessment verdict so cron consumers get the
            // same fields on both paths without rebuilding anything.
            let storedVerdict: string | null = null;
            let storedBlocking: number | null = null;
            try {
              const stored = JSON.parse(
                await readFile(
                  join(root, 'knowledge', 'research-material-assessment.json'),
                  'utf8',
                ),
              ) as { verdict?: unknown; gaps?: { priority?: unknown }[] };
              if (typeof stored.verdict === 'string') storedVerdict = stored.verdict;
              if (Array.isArray(stored.gaps)) {
                storedBlocking = stored.gaps.filter((gap) => gap?.priority === 'blocking').length;
              }
            } catch {
              // no stored report — the chain that opens next will build one
            }
            if (opts.json) {
              process.stdout.write(
                jsonLine({
                  contract: WATCH_CONTRACT,
                  changed: false,
                  reason: decision.reason,
                  drift,
                  missing: missingAll,
                  deferred,
                  pending,
                  verdict: storedVerdict,
                  blockingGaps: storedBlocking,
                  at,
                }),
              );
              return 0;
            }
            process.stdout.write(
              'literature watch: no change — inputs match the baseline and outputs are current\n',
            );
            if (!modelEnabled && (deferred.length > 0 || pending.extract > 0)) {
              const parts = [
                pending.extract > 0 ? `${pending.extract} extraction(s)` : null,
                deferred.length > 0 ? `${deferred.length} model output(s)` : null,
              ].filter(Boolean);
              // --skip-model is an explicit choice; keyless is an absence.
              // Saying "waiting for a key" after --skip-model would lie.
              const cause = opts.skipModel
                ? 'skipped by --skip-model'
                : 'until a model key is configured (/models setup)';
              process.stdout.write(`  deferred ${cause}: ${parts.join(', ')}\n`);
            }
            return 0;
          }

          // ---- refresh chain ----
          if (!opts.json) {
            process.stdout.write(`${chainHeader(decision.reason, drift, pending, missing)}\n`);
          }
          const steps: WatchStep[] = [];
          const total = 7;
          const emit = (index: number, step: WatchStep): void => {
            steps.push(step);
            if (!opts.json) process.stdout.write(`  [${index}/${total}] ${step.detail}\n`);
          };

          // 1. scan (records the new input baseline; incremental hash reuse).
          const scan = await performScan(root);
          emit(1, {
            step: 'scan',
            status: 'ran',
            detail: `scan: ${scan.files} file(s) (reused ${scan.reusedHashes} hash(es))`,
          });

          // 2. ingest — parses only PDFs without a committed parsed-paper.
          const ingestRes = await runCli(['ingest', '--json'], { timeoutMs: 180_000 });
          emit(
            2,
            ingestRes.code === 0
              ? { step: 'ingest', status: 'ran', detail: 'ingest: incremental parse complete' }
              : {
                  step: 'ingest',
                  status: 'failed',
                  detail: `ingest: failed — ${stepSnippet(ingestRes)}`,
                },
          );

          // 3. dataset profile (feeds the assessment context; skips when no
          //    dataset inputs exist), plus counts the model steps need.
          let hasDatasetInput = false;
          let parsedCount = 0;
          {
            const rt = await ProjectRuntime.open({ cwd: root, recover: false });
            try {
              assertConfigUsable(rt.configLoad);
              parsedCount = (await rt.db.listArtifactsByKind('parsed-paper')).length;
              hasDatasetInput =
                rt.config.inputs.readonlyDatasets.length > 0 ||
                (await exists(join(root, 'knowledge', 'input-manifest.json')));
            } finally {
              await rt.close();
            }
          }
          if (hasDatasetInput) {
            const dataRes = await runCli(['data', 'describe', '--json'], { timeoutMs: 120_000 });
            emit(
              3,
              dataRes.code === 0
                ? {
                    step: 'data-describe',
                    status: 'ran',
                    detail: 'data describe: dataset profile updated',
                  }
                : {
                    step: 'data-describe',
                    status: 'failed',
                    detail: `data describe: failed — ${stepSnippet(dataRes)}`,
                  },
            );
          } else {
            emit(3, {
              step: 'data-describe',
              status: 'skipped',
              detail: 'data describe: skipped (no datasets found)',
            });
          }

          // 4+5. model-backed extract & synthesize (same availability rule as
          // `prepare`: explicit --harness > env > key present, else skip — a
          // keyless cron must never fail or fake its way through these).
          if (opts.skipModel || !modelHarness) {
            const reason = opts.skipModel
              ? '--skip-model set'
              : 'no DEEPSEEK_API_KEY configured (pass --harness or run /models setup)';
            emit(4, { step: 'extract', status: 'skipped', detail: `extract: skipped (${reason})` });
            emit(5, {
              step: 'synthesize',
              status: 'skipped',
              detail: `synthesize: skipped (${reason})`,
            });
          } else if (parsedCount === 0) {
            emit(4, {
              step: 'extract',
              status: 'skipped',
              detail: 'extract: skipped (no parsed papers yet)',
            });
            emit(5, {
              step: 'synthesize',
              status: 'skipped',
              detail: 'synthesize: skipped (no parsed papers yet)',
            });
          } else {
            const extRes = await runCli(['extract', '--harness', modelHarness, '--json'], {
              timeoutMs: 300_000,
            });
            emit(
              4,
              extRes.code === 0
                ? { step: 'extract', status: 'ran', detail: 'extract: PaperCards synced' }
                : {
                    step: 'extract',
                    status: 'failed',
                    detail: `extract: failed — ${stepSnippet(extRes)}`,
                  },
            );
            const synthRes = await runCli(['synthesize', '--harness', modelHarness, '--json'], {
              timeoutMs: 300_000,
            });
            emit(
              5,
              synthRes.code === 0
                ? {
                    step: 'synthesize',
                    status: 'ran',
                    detail: 'synthesize: topic synthesis & research map synced',
                  }
                : {
                    step: 'synthesize',
                    status: 'failed',
                    detail: `synthesize: failed — ${stepSnippet(synthRes)}`,
                  },
            );
          }

          // 6. wiki — deterministic full rebuild (no model; cheap), which is
          //    exactly what makes it no longer one-shot.
          let wikiStats: { nodes: number; edges: number; helper: string } | null = null;
          try {
            const { buildResearchWiki } = await import('../knowledge/wiki.js');
            const wiki = await buildResearchWiki(root);
            wikiStats = { nodes: wiki.nodes, edges: wiki.edges, helper: wiki.helper };
            emit(6, {
              step: 'wiki',
              status: 'ran',
              detail: `wiki: ${wiki.nodes} node(s), ${wiki.edges} edge(s) → knowledge/research-wiki`,
            });
          } catch (error) {
            emit(6, {
              step: 'wiki',
              status: 'failed',
              detail: `wiki: failed — ${(error as Error).message.slice(0, 200)}`,
            });
          }

          // 7. assessment — rebuilds only when its contextHash moved.
          let verdict: string | null = null;
          let reused = false;
          let blockingGaps = 0;
          try {
            const { loadOrBuildAssessment } = await import('../knowledge/assessment.js');
            const built = await loadOrBuildAssessment(root, { question: opts.question });
            verdict = built.assessment.verdict;
            reused = built.reused;
            blockingGaps = built.assessment.gaps.filter(
              (gap) => gap.priority === 'blocking',
            ).length;
            const sufficient = built.assessment.sufficientFor;
            emit(7, {
              step: 'assessment',
              status: 'ran',
              detail:
                `assessment: ${verdict.toUpperCase()} · ` +
                `protocol=${sufficient.protocolDesign ? 'OK' : 'BLOCKED'} · ` +
                `smoke=${sufficient.smokeQuick ? 'OK' : 'BLOCKED'} · ` +
                `blocking=${blockingGaps} (reused=${reused})`,
            });
          } catch (error) {
            emit(7, {
              step: 'assessment',
              status: 'failed',
              detail: `assessment: failed — ${(error as Error).message.slice(0, 200)}`,
            });
          }

          const failed = steps.some((step) => step.status === 'failed');
          if (opts.json) {
            process.stdout.write(
              jsonLine({
                contract: WATCH_CONTRACT,
                changed: true,
                reason: decision.reason,
                drift,
                missing: missingAll,
                deferred,
                pending,
                steps,
                verdict,
                blockingGaps,
                assessmentReused: reused,
                wiki: wikiStats,
                at,
              }),
            );
          } else if (failed) {
            process.stdout.write(
              'next: fix the failed step(s) above, then rerun ideaseek literature watch\n',
            );
          } else if (blockingGaps > 0) {
            process.stdout.write(
              'next: clear the BLOCKING gaps above (ideaseek assessment --detail), then rerun ideaseek literature watch\n',
            );
          } else {
            process.stdout.write('next: literature state is current — ideaseek next\n');
          }
          if (failed) return 1;
          return blockingGaps > 0 ? 2 : 0;
        },
      ),
    );

  literature
    .command('fetch')
    .description(
      'query the allowed academic index and stage open-access PDFs into the project (default incoming/) ready for scan + ingest',
    )
    .argument('<query...>', 'search query (one or more words)')
    .option('--limit <n>', 'maximum PDFs to download', '5')
    .option('--year-from <y>', 'skip hits published before this year')
    .option('--year-to <y>', 'skip hits published after this year')
    .option('--dir <rel>', 'destination directory relative to the project root', 'incoming')
    .option('--max-mb <n>', 'hard byte ceiling per download (MiB)', '50')
    .option(
      '--timeout-ms <ms>',
      'idle timeout: response headers and the max gap between body chunks (ms)',
      '120000',
    )
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (
          query: string[],
          opts: {
            limit: string;
            yearFrom?: string;
            yearTo?: string;
            dir: string;
            maxMb: string;
            timeoutMs: string;
            json?: boolean;
          },
        ) => {
          const { resolve } = await import('node:path');
          const { findProjectRoot } = await import('../config/paths.js');
          const root = await findProjectRoot(process.cwd());
          if (!root) {
            throw new IdeaseekError(
              'NOT_INITIALIZED',
              'no IdeaSeek project here; run: ideaseek init',
            );
          }

          // Config gates come first: neither the index nor the network may be
          // touched while either switch is off.
          {
            const rt = await ProjectRuntime.open({ cwd: root, recover: false });
            try {
              assertConfigUsable(rt.configLoad);
              if (!rt.config.research.externalSearch) {
                throw new IdeaseekError(
                  'NETWORK_BLOCKED',
                  'research.external_search is false — set external_search: true in research.yaml to let IdeaSeek query the academic index',
                );
              }
              if (!rt.config.runtime.allowNetwork) {
                throw new IdeaseekError(
                  'NETWORK_BLOCKED',
                  'runtime.allow_network is false — set allow_network: true in research.yaml to let IdeaSeek download papers',
                );
              }
            } finally {
              await rt.close();
            }
          }

          const limit = Number(opts.limit);
          if (!Number.isFinite(limit) || limit < 1 || limit > 25) {
            throw new IdeaseekError('INVALID_ARGUMENT', '--limit must be between 1 and 25');
          }
          const maxBytes = Number(opts.maxMb) * 1024 * 1024;
          if (!Number.isFinite(maxBytes) || maxBytes <= 0 || maxBytes > 1024 ** 3) {
            throw new IdeaseekError(
              'INVALID_ARGUMENT',
              '--max-mb must be a positive number of MiB (max 1024)',
            );
          }
          const timeoutMs = Number(opts.timeoutMs);
          if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) {
            throw new IdeaseekError(
              'INVALID_ARGUMENT',
              '--timeout-ms must be between 1000 and 3600000',
            );
          }
          const parseYear = (value: string | undefined, flag: string): number | undefined => {
            if (value === undefined) return undefined;
            const year = Number(value);
            if (!Number.isInteger(year) || year < 1900 || year > 2100) {
              throw new IdeaseekError('INVALID_ARGUMENT', `${flag} must be a year 1900-2100`);
            }
            return year;
          };
          const yearFrom = parseYear(opts.yearFrom, '--year-from');
          const yearTo = parseYear(opts.yearTo, '--year-to');
          if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
            throw new IdeaseekError('INVALID_ARGUMENT', '--year-from must not exceed --year-to');
          }

          const { createAcademicIndexClient } = await import('../knowledge/academic-index.js');
          const { assertInsideRoot, fetchLiteraturePdfs, selectPdfTargets, skipNote, summarize } =
            await import('../knowledge/literature-fetch.js');

          // Resolved before any network I/O so a traversal attempt can never
          // spend a request, let alone write a byte.
          const destDir = assertInsideRoot(root, resolve(root, opts.dir));

          const client = createAcademicIndexClient();
          const search = await client.search(query.join(' '), {
            limit: Math.min(25, Math.max(10, limit * 3)),
          });
          const { targets, skipped } = selectPdfTargets(search.hits, {
            limit,
            yearFrom,
            yearTo,
          });
          const outcomes =
            targets.length > 0
              ? await fetchLiteraturePdfs({
                  targets,
                  destDir,
                  maxBytes: Math.floor(maxBytes),
                  timeoutMs,
                })
              : [];
          const summary = summarize(outcomes);
          const at = Date.now();

          if (opts.json) {
            process.stdout.write(
              jsonLine({
                contract: 'literature-fetch-v1',
                query: query.join(' '),
                endpoints: search.endpoints,
                destDir: opts.dir,
                targets,
                outcomes,
                summary,
                skipped,
                at,
              }),
            );
          } else {
            const ok = search.endpoints.filter((endpoint) => endpoint.ok).length;
            process.stdout.write(
              `literature fetch: "${query.join(' ')}" → ` +
                `${summary.downloaded} downloaded, ${summary.skippedExisting} skipped (existing), ` +
                `${summary.failed} failed · index ${ok}/${search.endpoints.length} endpoint(s) ok\n`,
            );
            for (const endpoint of search.endpoints) {
              process.stdout.write(
                `  ${endpoint.endpoint}: ${endpoint.ok ? `${endpoint.hits} hit(s)` : `FAILED — ${endpoint.error ?? 'unknown error'}`}\n`,
              );
            }
            for (const outcome of outcomes) {
              const label =
                outcome.status === 'downloaded'
                  ? `[ok] ${outcome.path}`
                  : outcome.status === 'skipped-existing'
                    ? `[skip] ${outcome.path ?? outcome.target.filename} (already exists)`
                    : `[fail] ${outcome.target.title}: ${outcome.error ?? 'unknown error'}`;
              const provenance =
                outcome.status === 'downloaded'
                  ? ` ← ${outcome.target.pdfUrl} (${outcome.bytes} B, ${outcome.sha256})`
                  : '';
              process.stdout.write(`  ${label}${provenance}\n`);
            }
            process.stdout.write(skipNote(skipped));
            if (targets.length === 0 && search.endpoints.some((endpoint) => endpoint.ok)) {
              process.stdout.write(
                '  no downloadable open-access PDF matched — widen --year-from/--year-to or reword the query\n',
              );
            }
            process.stdout.write(
              'next: ideaseek scan && ideaseek ingest   (the staged papers are not parsed yet)\n',
            );
          }

          if (summary.failed > 0) return 1;
          if (search.endpoints.length > 0 && search.endpoints.every((endpoint) => !endpoint.ok)) {
            return 1;
          }
          return 0;
        },
      ),
    );
}
