import type { ProjectRuntime } from '../workflow/runtime.js';
import type { ProgressLine } from '../experiment/checkpoint.js';
import type { Command } from 'commander';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IdeaseekError } from '../core/errors.js';
import { assessIdeaCard, type IdeaCard } from '../idea/card.js';
import type { CandidatesIndex } from '../idea/generate.js';
import type { NoveltyCandidate } from '../idea/novelty.js';
import { runIdeaChecks, saveCheckReport, scaffoldIdea } from '../idea/check.js';
import { runIdeaExperiment, runReadyExperiments, type IdeaScale } from '../idea/experiment.js';
import { formatReproduce, reproduceIdeaResult } from '../idea/reproduce.js';
import { runAblations } from '../idea/ablation.js';
import { runAnalysis } from '../idea/analyze.js';
import { buildIdeaHandoff } from '../idea/handoff.js';
import type { ForensicsBundle, IntegrityForensics } from '../idea/forensics.js';
import {
  assertEffectiveAutonomy,
  checkAutonomy,
  checkEffectiveAutonomy,
  getAutonomyMode,
  parseAutonomyMode,
  recordDecision,
} from '../workflow/autonomy.js';
import {
  IDEA_TRANSITIONS,
  assertEngineeringRevision,
  checkpointCode,
  createWorkspace,
  ideaDir,
  listWorkspaces,
  loadIdeaCard,
  loadVersionRecords,
  loadWorkspaceMeta,
  reviseEngineering,
  setIdeaStatus,
  verifyWorkspace,
  type IdeaRunStatus,
} from '../idea/workspace.js';
import { redactSecrets } from '../core/redact.js';
import { findProjectRoot } from '../config/paths.js';
import type { ComparativeVerdict } from '../idea/analysis-agent.js';
import { action, buildHarness, jsonLine, resolveHarnessKind } from './shared.js';

async function openRoot(): Promise<string> {
  const root = await findProjectRoot(process.cwd());
  if (!root) {
    throw new IdeaseekError('NOT_INITIALIZED', 'no IdeaSeek project here; run: ideaseek init');
  }
  return root;
}

async function readCardFile(path: string): Promise<IdeaCard> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    throw new IdeaseekError('FILE_NOT_FOUND', `cannot read ${path}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(raw) as IdeaCard;
  } catch (error) {
    throw new IdeaseekError(
      'PARSE_FAILED',
      `${path} is not valid JSON: ${(error as Error).message}`,
    );
  }
}

/**
 * `ideaseek idea validate <file>` — IdeaCard contract + mechanism gate.
 * Structural errors exit 2; a DRAFT_COMPOSITION card passes validation but is
 * reported as blocked from the experiment queue (add --require-candidate to
 * make that a failing exit, for pre-experiment checks).
 */
/**
 * Shared HANDOFF_READY delivery used by BOTH `idea handoff` and
 * `experiment handoff` (docs/CLI_SPEC documents the latter; it was never
 * wired until now). One implementation — the commands are aliases.
 */
export async function runIdeaHandoffDelivery(
  root: string,
  ideaId: string,
  opts: { confirm?: boolean; json?: boolean },
): Promise<number> {
  const { ProjectRuntime } = await import('../workflow/runtime.js');
  const runtime = await ProjectRuntime.open({ cwd: root });
  try {
    const mode = parseAutonomyMode(runtime.config.policy.autonomyMode);
    // Analysis/review-only never delivers packages.
    const preCheck = await checkEffectiveAutonomy(root, mode, 'finalize-handoff', {
      confirmed: opts.confirm,
    });
    if (mode === 'review-only' || preCheck.reason?.startsWith('analysis mode')) {
      await assertEffectiveAutonomy(root, mode, 'finalize-handoff', { confirmed: opts.confirm });
    }
    const result = await buildIdeaHandoff(root, ideaId, runtime.db);
    if (result.gate.handoffReady) {
      const check = checkAutonomy(mode, 'finalize-handoff', { confirmed: opts.confirm });
      if (!check.allowed) {
        process.stdout.write(
          `handoff ${ideaId}: package written (${result.files.length} files) but ` +
            'the HANDOFF_READY delivery is NOT accepted yet\n',
        );
        process.stdout.write(`  reason: ${check.reason ?? ''}\n`);
        process.stdout.write(
          `next: ideaseek idea handoff ${ideaId} --confirm   (records a Decision/Event)\n`,
        );
        return 2;
      }
      if (check.needsDecision) {
        const decision = await recordDecision(runtime.db, runtime.project.id, {
          action: 'finalize-handoff',
          target: `${ideaId} ${result.gate.level}`,
          mode,
        });
        if (decision) {
          process.stdout.write(`  decision recorded (event #${decision.seq})\n`);
        }
      }
    }
    if (opts.json) {
      process.stdout.write(
        jsonLine({
          ideaId,
          level: result.gate.level,
          handoffReady: result.gate.handoffReady,
          blockers: result.gate.blockers,
          analysisVerdict: result.analysisVerdict,
          dir: result.dir,
          files: result.files,
        }),
      );
      return 0;
    }
    process.stdout.write(
      `handoff ${ideaId}: ${result.gate.level}` +
        `${result.gate.handoffReady ? ' (HANDOFF_READY)' : ''}\n`,
    );
    process.stdout.write(`  dir: ${result.dir}\n`);
    for (const file of result.files) process.stdout.write(`  + ${file}\n`);
    for (const blocker of result.gate.blockers) {
      process.stdout.write(`  blocker: ${blocker}\n`);
    }
    if (result.gate.handoffReady) {
      process.stdout.write(
        'next: confirm delivery (guided gate) — the package is ready for your full-scale run\n',
      );
    } else {
      process.stdout.write('next: clear the blockers above, then rerun ideaseek idea handoff\n');
    }
    return 0;
  } finally {
    await runtime.close();
  }
}

/** Progress lines → experiment_progress RunEvents on the latest run (PROGRESS 86). */
async function makeIdeaProgressRecorder(
  runtime: ProjectRuntime,
  ideaId: string,
): Promise<(line: ProgressLine) => void> {
  const { makeExperimentProgressRecorder } = await import('../experiment/progress-events.js');
  return makeExperimentProgressRecorder({
    specId: `idea-${ideaId}`,
    sink: {
      appendEvent: (event) => runtime.db.appendEvent(event),
      getLatestRunId: async () =>
        (await runtime.db.getLatestRun(runtime.project.id))?.runId ?? null,
    },
  });
}

export function registerIdeaCommand(program: Command): void {
  const idea = program
    .command('idea')
    .description('idea cards, workspaces, versions and the mechanism gate');

  idea
    .command('import')
    .description(
      'register an idea seed directory read-only (snapshot/hash; the source is never touched)',
    )
    .requiredOption(
      '--source <path>',
      'project-relative seed directory (idea-seeds/<name> or incoming/ideas/<name>)',
    )
    .option('--json', 'machine-readable output')
    .action(
      action(async (opts: { source: string; json?: boolean }) => {
        const root = await findProjectRoot(process.cwd());
        if (!root) {
          throw new IdeaseekError(
            'NOT_INITIALIZED',
            'no IdeaSeek project here; run: ideaseek init',
          );
        }
        const { registerIdeaSeed, normalizeSeedSource, assertSeedIntakeConfirmed } =
          await import('../idea/seeds.js');
        const sourceRel = normalizeSeedSource(root, opts.source);

        // Intake confirmation gate — shared with `idea improve`.
        await assertSeedIntakeConfirmed(root, sourceRel);

        const { registration, changed } = await registerIdeaSeed(root, opts.source);
        const { snapshot } = registration;
        if (opts.json) {
          process.stdout.write(jsonLine({ changed, ...registration }));
          return 0;
        }
        const size =
          snapshot.totalBytes >= 1024 * 1024
            ? `${(snapshot.totalBytes / 1024 ** 2).toFixed(1)} MiB`
            : `${snapshot.totalBytes} B`;
        const lines = [
          changed
            ? `registered idea seed: ${registration.source} (${snapshot.fileCount} file(s) · ${size} · rootHash ${snapshot.rootHash.slice(0, 19)}…)`
            : `idea seed unchanged: ${registration.source} (same snapshot ${snapshot.rootHash.slice(0, 19)}…; nothing rewritten)`,
          changed
            ? registration.history.length > 0
              ? '  source untouched — snapshot refreshed; previous rootHash kept in history'
              : '  source untouched — read-only snapshot in knowledge/idea-seeds.json'
            : '  nothing rewritten — the user source is never touched',
          'next: ideaseek intake   (the seed shows up as a candidate idea group)',
        ];
        process.stdout.write(`${lines.join('\n')}\n`);
        return 0;
      }),
    );

  idea
    .command('improve')
    .description(
      'diagnose an imported idea seed against persisted evidence and propose improvement routes (docs/IDEA_IMPROVEMENT.md)',
    )
    .requiredOption(
      '--source <path>',
      'project-relative seed directory (idea-seeds/<name> or incoming/ideas/<name>)',
    )
    .requiredOption('--question <text>', 'what to improve and why (the diagnosis binds it)')
    .option(
      '--harness <kind>',
      'model harness: fake | dsh (default: dsh when a key is configured, else fake)',
    )
    .option('--force', 'ignore a stored diagnosis and regenerate')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (opts: {
          source: string;
          question: string;
          harness?: string;
          force?: boolean;
          json?: boolean;
        }) => {
          const root = await openRoot();
          const { normalizeSeedSource, assertSeedIntakeConfirmed, readIdeaSeedRegistry } =
            await import('../idea/seeds.js');
          const sourceRel = normalizeSeedSource(root, opts.source);
          const question = opts.question.trim();
          if (!question) {
            throw new IdeaseekError('INVALID_ARGUMENT', '--question must be non-empty');
          }

          // Gate chain: scanned → confirmed (exact bytes) → registered.
          await assertSeedIntakeConfirmed(root, sourceRel);
          const registry = await readIdeaSeedRegistry(root);
          const registration = registry.seeds.find((seed) => seed.source === sourceRel);
          if (!registration) {
            throw new IdeaseekError(
              'INVALID_ARGUMENT',
              `seed not registered — run: ideaseek idea import --source ${opts.source}`,
            );
          }

          const { collectPaperPlanSnapshot } = await import('../paper/plan.js');
          const snapshot = await collectPaperPlanSnapshot(root);
          const evidenceLines = [
            ...(snapshot.protocol
              ? [`protocol:${snapshot.protocol.protocolId} (${snapshot.protocol.protocolHash})`]
              : []),
            ...snapshot.experiments.map(
              (entry) => `spec:${entry.specId} v${entry.version} [${entry.status}]`,
            ),
            ...snapshot.ideas.map((idea) => `idea:${idea.ideaId} ${idea.verdict ?? 'unanalyzed'}`),
          ];
          const context = {
            question,
            sourceRel,
            sourceRootHash: registration.snapshot.rootHash,
            files: registration.snapshot.files.map((file) => file.relPath),
            evidenceLines,
          };

          const { buildImproveRequest, parseDiagnosisOutput, IDEA_DIAGNOSIS_SCHEMA } =
            await import('../idea/improve.js');
          const request = buildImproveRequest({ question, context });
          const seedName = sourceRel.split('/').filter(Boolean).pop() ?? 'seed';
          const diagnosisPath = join(root, 'knowledge', 'improve', `${seedName}.json`);

          interface StoredDiagnosis {
            contract: string;
            inputHash: string;
            harnessRuntime: string;
            generatedAt: number;
            diagnosis: Record<string, unknown>;
          }

          if (!opts.force) {
            let stored: StoredDiagnosis | null = null;
            try {
              stored = JSON.parse(await readFile(diagnosisPath, 'utf8')) as StoredDiagnosis;
            } catch {
              stored = null;
            }
            if (stored && stored.inputHash === request.inputHash) {
              if (opts.json) {
                process.stdout.write(
                  jsonLine({
                    contract: stored.contract,
                    inputHash: stored.inputHash,
                    reused: true,
                    diagnosis: stored.diagnosis,
                    path: diagnosisPath,
                  }),
                );
              } else {
                process.stdout.write(
                  `reused diagnosis for ${sourceRel} (same inputHash ${stored.inputHash.slice(0, 12)}…)\n`,
                );
                process.stdout.write(`  file: ${diagnosisPath}\n`);
                process.stdout.write('next: review the routes; regenerate with --force\n');
              }
              return 0;
            }
          }

          const { buildHarness } = await import('./shared.js');
          const keyPresent = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
          const kind =
            opts.harness ?? process.env.IDEASEEK_ASK_HARNESS ?? (keyPresent ? 'dsh' : 'fake');
          const harness = buildHarness(kind);
          await harness.initialize();
          let output: string;
          let runtimeKind = kind;
          try {
            const result = await harness.runTask({
              runId: `improve:${sourceRel}`,
              taskId: `idea-improve-${seedName}`,
              profile: 'idea-generator',
              instruction: request.instruction,
              inputs: [{ kind: 'text', name: 'improve_context', content: request.instruction }],
              outputSchema: IDEA_DIAGNOSIS_SCHEMA,
              budget: { timeoutMs: 180_000, maxOutputTokens: 16_384 },
              idempotencyKey: request.idempotencyKey,
            });
            output = result.output;
            runtimeKind = result.runtime.kind;
          } catch (error) {
            if (error instanceof Error && error.name === 'HarnessBlockError') {
              const block = (error as { block?: string }).block ?? 'BLOCKED';
              if (opts.json) {
                process.stdout.write(
                  jsonLine({ blocked: block, written: false, contract: IDEA_DIAGNOSIS_SCHEMA }),
                );
              } else {
                process.stderr.write(
                  `idea improve blocked [${block}]: ${(error as Error).message}\n` +
                    'nothing was written — restore quota/auth/network and rerun the same command\n',
                );
              }
              return 2;
            }
            throw error;
          } finally {
            await harness.shutdown().catch(() => undefined);
          }

          // Envelope + contract gate: source binding must match the
          // registered snapshot; a changed seed fails here (re-import).
          const diagnosis = parseDiagnosisOutput(output, context);
          const stored: StoredDiagnosis = {
            contract: IDEA_DIAGNOSIS_SCHEMA,
            inputHash: request.inputHash,
            harnessRuntime: runtimeKind,
            generatedAt: Date.now(),
            diagnosis: diagnosis as unknown as Record<string, unknown>,
          };
          const { ensureDir, writeFileAtomic } = await import('../core/atomic.js');
          await ensureDir(join(root, 'knowledge', 'improve'));
          await writeFileAtomic(diagnosisPath, `${JSON.stringify(stored, null, 2)}\n`);

          let eventSeq: number | null = null;
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({ cwd: root, recover: false });
          try {
            const run = await runtime.db.getLatestRun(runtime.project.id);
            if (run) {
              const event = await runtime.db.appendEvent({
                runId: run.runId,
                phase: 'IDEATION',
                objectId: sourceRel,
                role: 'system',
                eventType: 'idea_improve',
                summary: `diagnosis for ${sourceRel}: ${diagnosis.failureCategories.length} failure category(ies), ${diagnosis.routes.length} route(s) (baseline ${diagnosis.baselineStatus})`,
                status: 'generated',
              });
              eventSeq = event.seq;
            }
          } finally {
            await runtime.close();
          }

          const routes = diagnosis.routes as { kind: string; summary: string }[];
          if (opts.json) {
            process.stdout.write(
              jsonLine({
                contract: stored.contract,
                inputHash: stored.inputHash,
                harnessRuntime: stored.harnessRuntime,
                reused: false,
                eventSeq,
                diagnosis,
                path: diagnosisPath,
              }),
            );
            return 0;
          }
          process.stdout.write(
            `diagnosis written: knowledge/improve/${seedName}.json (baseline ${diagnosis.baselineStatus}, ${diagnosis.failureCategories.length} categor(ies), ${routes.length} route(s))\n`,
          );
          process.stdout.write(`  question bound: "${question.slice(0, 80)}"\n`);
          for (const [index, route] of routes.entries()) {
            process.stdout.write(
              `  route ${index + 1} [${route.kind}] ${route.summary.slice(0, 120)}\n`,
            );
          }
          process.stdout.write(
            'next: review the routes — engineering routes refine this idea; a hypothesis change must become a new-idea branch (ideaseek idea branch)\n',
          );
          return 0;
        },
      ),
    );

  idea
    .command('discuss')
    .description(
      'structured pro/con discussion of an idea citing persisted evidence (Research Discussant role)',
    )
    .argument('<ideaId>', 'idea id')
    .option(
      '--harness <kind>',
      'model harness: fake | dsh (default: dsh when a key is configured, else fake)',
    )
    .option('--force', 'ignore a stored discussion and regenerate')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (ideaId: string, opts: { harness?: string; force?: boolean; json?: boolean }) => {
          const root = await openRoot();
          const {
            collectDiscussContext,
            buildDiscussRequest,
            parseDiscussionOutput,
            IDEA_DISCUSS_SCHEMA,
          } = await import('../idea/discuss.js');
          const context = await collectDiscussContext(root, ideaId);
          const request = buildDiscussRequest(context);
          const discussionPath = join(root, 'ideas', ideaId, 'discussion.json');

          interface StoredDiscussion {
            contract: string;
            inputHash: string;
            harnessRuntime: string;
            generatedAt: number;
            discussion: Record<string, unknown>;
          }

          if (!opts.force) {
            let stored: StoredDiscussion | null = null;
            try {
              stored = JSON.parse(await readFile(discussionPath, 'utf8')) as StoredDiscussion;
            } catch {
              stored = null;
            }
            if (stored && stored.inputHash === request.inputHash) {
              if (opts.json) {
                process.stdout.write(
                  jsonLine({
                    contract: stored.contract,
                    inputHash: stored.inputHash,
                    reused: true,
                    discussion: stored.discussion,
                    path: discussionPath,
                  }),
                );
              } else {
                process.stdout.write(
                  `reused discussion for ${ideaId} (same inputHash ${stored.inputHash.slice(0, 12)}…)\n`,
                );
                process.stdout.write(`  file: ${discussionPath}\n`);
                process.stdout.write('next: review both sides; regenerate with --force\n');
              }
              return 0;
            }
          }

          const { buildHarness } = await import('./shared.js');
          const keyPresent = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
          const kind =
            opts.harness ?? process.env.IDEASEEK_ASK_HARNESS ?? (keyPresent ? 'dsh' : 'fake');
          const harness = buildHarness(kind);
          await harness.initialize();
          let output: string;
          let runtimeKind = kind;
          try {
            const result = await harness.runTask({
              runId: `discuss:${ideaId}`,
              taskId: `idea-discuss-${ideaId}`,
              profile: 'reviewer',
              instruction: request.instruction,
              inputs: [{ kind: 'text', name: 'discuss_context', content: request.instruction }],
              outputSchema: IDEA_DISCUSS_SCHEMA,
              budget: { timeoutMs: 180_000, maxOutputTokens: 12_288 },
              idempotencyKey: request.idempotencyKey,
            });
            output = result.output;
            runtimeKind = result.runtime.kind;
          } catch (error) {
            if (error instanceof Error && error.name === 'HarnessBlockError') {
              const block = (error as { block?: string }).block ?? 'BLOCKED';
              if (opts.json) {
                process.stdout.write(
                  jsonLine({ blocked: block, written: false, contract: IDEA_DISCUSS_SCHEMA }),
                );
              } else {
                process.stderr.write(
                  `idea discuss blocked [${block}]: ${(error as Error).message}\n` +
                    'nothing was written — restore quota/auth/network and rerun the same command\n',
                );
              }
              return 2;
            }
            throw error;
          } finally {
            await harness.shutdown().catch(() => undefined);
          }

          // Envelope + evidence-source binding: revised ideas force a fresh
          // discussion; invented sources fail closed.
          const discussion = parseDiscussionOutput(output, context);
          const stored: StoredDiscussion = {
            contract: IDEA_DISCUSS_SCHEMA,
            inputHash: request.inputHash,
            harnessRuntime: runtimeKind,
            generatedAt: Date.now(),
            discussion: discussion as unknown as Record<string, unknown>,
          };
          const { ensureDir, writeFileAtomic } = await import('../core/atomic.js');
          await ensureDir(join(root, 'ideas', ideaId, 'discussions'));
          // Keep the canonical single-file pointer plus immutable versioned
          // copies (append-only history like analysis-vN).
          const versionDir = join(root, 'ideas', ideaId, 'discussions');
          const existing = await readdir(versionDir).catch(() => [] as string[]);
          const version =
            existing.filter((name) => /^discussion-v\d+\.json$/.test(name)).length + 1;
          await writeFileAtomic(
            join(versionDir, `discussion-v${version}.json`),
            `${JSON.stringify(stored, null, 2)}\n`,
          );
          await writeFileAtomic(discussionPath, `${JSON.stringify(stored, null, 2)}\n`);

          let eventSeq: number | null = null;
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({ cwd: root, recover: false });
          try {
            const run = await runtime.db.getLatestRun(runtime.project.id);
            if (run) {
              const event = await runtime.db.appendEvent({
                runId: run.runId,
                phase: 'IDEATION',
                objectId: ideaId,
                role: 'system',
                eventType: 'idea_discuss',
                summary: `discussion for ${ideaId}: position=${discussion.position}, ${discussion.arguments.length} argument(s) (${discussion.arguments.filter((a) => a.side === 'pro').length} pro / ${discussion.arguments.filter((a) => a.side === 'con').length} con)`,
                status: 'generated',
              });
              eventSeq = event.seq;
            }
          } finally {
            await runtime.close();
          }

          const proCount = discussion.arguments.filter((a) => a.side === 'pro').length;
          const conCount = discussion.arguments.filter((a) => a.side === 'con').length;
          if (opts.json) {
            process.stdout.write(
              jsonLine({
                contract: stored.contract,
                inputHash: stored.inputHash,
                harnessRuntime: stored.harnessRuntime,
                reused: false,
                eventSeq,
                discussion,
                path: discussionPath,
              }),
            );
            return 0;
          }
          process.stdout.write(
            `discussion written: ideas/${ideaId}/discussion.json (position ${discussion.position}, ${proCount} pro / ${conCount} con)\n`,
          );
          process.stdout.write(
            `  inputHash ${stored.inputHash.slice(0, 19)}… · harness ${runtimeKind}\n`,
          );
          process.stdout.write(
            `  open questions: ${discussion.openQuestions.slice(0, 2).join(' | ')}\n`,
          );
          process.stdout.write(
            'next: act on the recommendation — revise (engineering), branch (scientific), or drop with reason\n',
          );
          return 0;
        },
      ),
    );

  idea
    .command('validate')
    .description('validate an IdeaCard JSON and run the DRAFT_COMPOSITION mechanism gate')
    .argument('<file>', 'path to the idea card JSON')
    .option('--require-candidate', 'fail when the card is held at DRAFT_COMPOSITION')
    .option('--json', 'machine-readable output')
    .action(
      action(async (file: string, opts: { requireCandidate?: boolean; json?: boolean }) => {
        let raw: string;
        try {
          raw = await readFile(file, 'utf8');
        } catch (error) {
          throw new IdeaseekError(
            'FILE_NOT_FOUND',
            `cannot read ${file}: ${(error as Error).message}`,
          );
        }
        let value: unknown;
        try {
          value = JSON.parse(raw);
        } catch (error) {
          throw new IdeaseekError(
            'PARSE_FAILED',
            `${file} is not valid JSON: ${(error as Error).message}`,
          );
        }

        const { validation, gate, ok } = assessIdeaCard(value);
        const ideaId =
          value &&
          typeof value === 'object' &&
          typeof (value as { ideaId?: unknown }).ideaId === 'string'
            ? (value as { ideaId: string }).ideaId
            : null;
        const version =
          value &&
          typeof value === 'object' &&
          typeof (value as { version?: unknown }).version === 'number'
            ? (value as { version: number }).version
            : null;

        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              version,
              valid: ok,
              errors: validation.errors,
              gate: gate.status,
              blockers: gate.blockers,
              eligibleForQueue: ok && gate.ok,
            }),
          );
        } else {
          if (validation.errors.length > 0) {
            process.stdout.write(`invalid idea card (${validation.errors.length} error(s)):\n`);
            for (const error of validation.errors) process.stdout.write(`  ✗ ${error}\n`);
          } else {
            process.stdout.write(`valid idea card: ${ideaId ?? '?'} v${version ?? '?'}\n`);
          }
          process.stdout.write(`mechanism gate: ${gate.status}\n`);
          for (const blocker of gate.blockers) process.stdout.write(`  • ${blocker}\n`);
          if (ok && gate.ok) {
            process.stdout.write(
              'eligible for the experiment queue (subject to user confirmation)\n',
            );
          } else if (ok) {
            process.stdout.write(
              'held at DRAFT_COMPOSITION: complete the mechanism chain before experiments\n',
            );
          }
        }

        if (!ok) return 2;
        if (opts.requireCandidate && !gate.ok) return 2;
        return 0;
      }),
    );

  idea
    .command('generate')
    .description(
      'generate candidate IdeaCards for an ideation round (ARIS idea-creator skill backend)',
    )
    .requiredOption('--round <id>', 'ideation round id, e.g. r1')
    .option(
      '--harness <kind>',
      'model harness: fake | dsh (default: dsh when a key is configured, else fake)',
    )
    .option('--force', 'ignore a previous candidates.json and regenerate')
    .option('--json', 'machine-readable output')
    .action(
      action(async (opts: { round: string; harness?: string; force?: boolean; json?: boolean }) => {
        const root = await openRoot();
        const { loadRound } = await import('../idea/rounds.js');
        const round = await loadRound(root, opts.round);
        const { loadArisSkill } = await import('../aris/skill.js');
        const skill = await loadArisSkill('idea-creator');
        const {
          IDEA_CANDIDATES_SCHEMA,
          buildGenerationRequest,
          candidatesIndexPath,
          parseCandidatesOutput,
          readCandidatesIndex,
          writeCandidates,
        } = await import('../idea/generate.js');
        const request = buildGenerationRequest(round, skill);
        const cardList = (cards: { ideaId: string }[]): string =>
          cards
            .map(
              (card) => `knowledge/ideation-rounds/${round.roundId}/candidates/${card.ideaId}.json`,
            )
            .join(', ');

        // Idempotent reuse: same round + same skill hash = same inputHash.
        if (!opts.force) {
          const existing = await readCandidatesIndex(root, round.roundId);
          if (existing && existing.inputHash === request.inputHash) {
            if (opts.json) {
              process.stdout.write(
                jsonLine({
                  roundId: round.roundId,
                  reused: true,
                  inputHash: existing.inputHash,
                  skill: existing.skill,
                  count: existing.candidates.length,
                  reason: existing.reason ?? null,
                  paths: existing.candidates.map(
                    (card) =>
                      `knowledge/ideation-rounds/${round.roundId}/candidates/${card.ideaId}.json`,
                  ),
                }),
              );
            } else {
              process.stdout.write(
                `reused ${existing.candidates.length} candidate(s) for ${round.roundId} ` +
                  `(same inputHash ${existing.inputHash.slice(0, 12)}…, skill ${existing.skill.name}@${existing.skill.sha256.slice(0, 12)})\n`,
              );
              if (existing.reason) process.stdout.write(`  reason: ${existing.reason}\n`);
              if (existing.candidates.length > 0) {
                process.stdout.write(`  files: ${cardList(existing.candidates)}\n`);
              }
              process.stdout.write(
                'next: ideaseek rounds show ' + `${round.roundId} · regenerate with --force\n`,
              );
            }
            return 0;
          }
        }

        const { buildHarness } = await import('./shared.js');
        const keyPresent = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
        const kind =
          opts.harness ?? process.env.IDEASEEK_ASK_HARNESS ?? (keyPresent ? 'dsh' : 'fake');
        const harness = buildHarness(kind);
        await harness.initialize();
        let output: string;
        let runtimeKind = kind;
        try {
          const result = await harness.runTask({
            runId: `round:${round.roundId}`,
            taskId: `idea-generate-${round.roundId}`,
            profile: 'idea-generator',
            instruction: request.instruction,
            inputs: [{ kind: 'text', name: 'round_context', content: request.roundContext }],
            outputSchema: IDEA_CANDIDATES_SCHEMA,
            budget: { timeoutMs: 120_000, maxOutputTokens: 8_192 },
            idempotencyKey: request.idempotencyKey,
          });
          output = result.output;
          runtimeKind = result.runtime.kind;
        } catch (error) {
          if (error instanceof Error && error.name === 'HarnessBlockError') {
            const block = (error as { block?: string }).block ?? 'BLOCKED';
            if (opts.json) {
              process.stdout.write(
                jsonLine({ roundId: round.roundId, blocked: block, written: false }),
              );
            } else {
              process.stderr.write(
                `idea generate blocked [${block}]: ${(error as Error).message}\n` +
                  'nothing was written — restore quota/auth/network and rerun the same command\n',
              );
            }
            return 2;
          }
          throw error;
        } finally {
          await harness.shutdown().catch(() => undefined);
        }

        const parsed = parseCandidatesOutput(output, round);
        const index: CandidatesIndex = {
          contract: IDEA_CANDIDATES_SCHEMA,
          roundId: round.roundId,
          inputHash: request.inputHash,
          skill: { name: skill.name, sha256: skill.sha256 },
          generatedAt: Date.now(),
          harnessRuntime: runtimeKind,
          ...(parsed.reason ? { reason: parsed.reason } : {}),
          candidates: parsed.cards,
          rejected: parsed.rejected,
        };
        const written = await writeCandidates(root, round.roundId, index);

        // Audit trail: candidates land as a RunEvent when a run exists.
        let eventSeq: number | null = null;
        const { ProjectRuntime } = await import('../workflow/runtime.js');
        const runtime = await ProjectRuntime.open({ cwd: root, recover: false });
        try {
          const run = await runtime.db.getLatestRun(runtime.project.id);
          if (run) {
            const event = await runtime.db.appendEvent({
              runId: run.runId,
              phase: 'IDEATION',
              objectId: round.roundId,
              role: 'system',
              eventType: 'idea_candidates',
              summary:
                parsed.cards.length > 0
                  ? `generated ${parsed.cards.length} candidate(s) for ${round.roundId} (ARIS idea-creator)`
                  : `no new candidates for ${round.roundId}: ${parsed.reason ?? 'empty'}`,
              status: parsed.cards.length > 0 ? 'generated' : 'empty',
            });
            eventSeq = event.seq;
          }
        } finally {
          await runtime.close();
        }

        if (opts.json) {
          process.stdout.write(
            jsonLine({
              roundId: round.roundId,
              reused: false,
              inputHash: request.inputHash,
              skill: { name: skill.name, sha256: skill.sha256 },
              harness: runtimeKind,
              count: parsed.cards.length,
              reason: parsed.reason,
              rejected: parsed.rejected,
              paths: written,
              eventSeq,
            }),
          );
          return 0;
        }

        process.stdout.write(
          `generated ${parsed.cards.length} candidate(s) for round ${round.roundId} ` +
            `(ARIS ${skill.name} @ ${skill.sha256.slice(0, 12)}, harness ${runtimeKind})\n`,
        );
        for (const card of parsed.cards) {
          process.stdout.write(
            `  + knowledge/ideation-rounds/${round.roundId}/candidates/${card.ideaId}.json  [${card.status}]\n`,
          );
        }
        if (parsed.reason) process.stdout.write(`  reason: ${parsed.reason}\n`);
        for (const entry of parsed.rejected) {
          process.stdout.write(
            `  ✗ ${entry.ideaId ?? '(missing id)'}: ${entry.errors[0] ?? 'invalid'}\n`,
          );
        }
        if (eventSeq !== null) process.stdout.write(`  event #${eventSeq} recorded\n`);
        if (parsed.cards.length > 0) {
          const first = parsed.cards[0]!;
          process.stdout.write(
            `next: ideaseek idea validate knowledge/ideation-rounds/${round.roundId}/candidates/${first.ideaId}.json --require-candidate\n` +
              `      ideaseek idea create ${first.ideaId} --from-card knowledge/ideation-rounds/${round.roundId}/candidates/${first.ideaId}.json\n`,
          );
        } else {
          process.stdout.write(
            `next: add evidence/feedback and rerun ideate — index kept at ${candidatesIndexPath(root, round.roundId).replace(`${root}/`, '')}\n`,
          );
        }
        return 0;
      }),
    );

  idea
    .command('ablation-plan')
    .description(
      'propose the ablation set from the mechanism chain (ARIS ablation-planner backend)',
    )
    .argument('<ideaId>', 'kebab-case idea id')
    .option(
      '--harness <kind>',
      'model harness: fake | dsh (default: dsh when a key is configured, else fake)',
    )
    .option('--force', 'ignore a previous ablation-plan.json and regenerate')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (ideaId: string, opts: { harness?: string; force?: boolean; json?: boolean }) => {
          const root = await openRoot();
          const meta = await loadWorkspaceMeta(root, ideaId);
          const card = await loadIdeaCard(root, ideaId);
          const { loadArisSkill } = await import('../aris/skill.js');
          const skill = await loadArisSkill('ablation-planner');
          const {
            ablationPlanPath,
            buildAblationPlanRequest,
            parseAblationPlanOutput,
            readAblationPlan,
            writeAblationPlan,
          } = await import('../idea/ablation-plan.js');
          const { loadStoredPlan } = await import('../experiment/plan.js');
          const { ProjectRuntime: PlanRuntime } = await import('../workflow/runtime.js');
          const planRuntime = await PlanRuntime.open({ cwd: root, recover: false });
          let experimentPlan: Awaited<ReturnType<typeof loadStoredPlan>> = null;
          try {
            experimentPlan = await loadStoredPlan(planRuntime, ideaId);
          } finally {
            await planRuntime.close();
          }
          const request = buildAblationPlanRequest(skill, {
            ideaId,
            cardVersion: meta.currentVersion,
            cardJson: JSON.stringify(card, null, 2),
            planJson: experimentPlan ? JSON.stringify(experimentPlan, null, 2) : null,
          });

          if (!opts.force) {
            const existing = await readAblationPlan(root, ideaId);
            if (existing && existing.inputHash === request.inputHash) {
              if (opts.json) {
                process.stdout.write(
                  jsonLine({
                    ideaId,
                    reused: true,
                    inputHash: existing.inputHash,
                    skill: existing.skill,
                    entries: existing.entries.length,
                    path: `ideas/${ideaId}/experiments/ablation-plan.json`,
                  }),
                );
              } else {
                process.stdout.write(
                  `reused ablation plan for ${ideaId} (${existing.entries.length} entr(ies), ` +
                    `inputHash ${existing.inputHash.slice(0, 12)}…)\n`,
                );
                process.stdout.write(
                  'next: ideaseek idea ablate <ideaId> · regenerate with --force\n',
                );
              }
              return 0;
            }
          }

          const { buildHarness } = await import('./shared.js');
          const keyPresent = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
          const kind =
            opts.harness ?? process.env.IDEASEEK_ASK_HARNESS ?? (keyPresent ? 'dsh' : 'fake');
          const harness = buildHarness(kind);
          await harness.initialize();
          let output: string;
          let runtimeKind = kind;
          try {
            const result = await harness.runTask({
              runId: `idea:${ideaId}`,
              taskId: `ablation-plan-${ideaId}`,
              profile: 'idea-generator',
              instruction: request.instruction,
              inputs: [
                {
                  kind: 'text',
                  name: 'idea_context',
                  content: JSON.stringify({ ideaId, cardVersion: meta.currentVersion }),
                },
                { kind: 'text', name: 'idea_card', content: JSON.stringify(card) },
              ],
              outputSchema: 'ablation-plan-v1',
              budget: { timeoutMs: 120_000, maxOutputTokens: 8_192 },
              idempotencyKey: request.idempotencyKey,
            });
            output = result.output;
            runtimeKind = result.runtime.kind;
          } catch (error) {
            if (error instanceof Error && error.name === 'HarnessBlockError') {
              const block = (error as { block?: string }).block ?? 'BLOCKED';
              if (opts.json) {
                process.stdout.write(jsonLine({ ideaId, blocked: block, written: false }));
              } else {
                process.stderr.write(
                  `idea ablation-plan blocked [${block}]: ${(error as Error).message}\n` +
                    'nothing was written — restore quota/auth/network and rerun the same command\n',
                );
              }
              return 2;
            }
            throw error;
          } finally {
            await harness.shutdown().catch(() => undefined);
          }

          const plan = parseAblationPlanOutput(
            output,
            { ideaId, cardVersion: meta.currentVersion, card },
            {
              inputHash: request.inputHash,
              skill: { name: skill.name, sha256: skill.sha256 },
              harnessRuntime: runtimeKind,
            },
          );
          await writeAblationPlan(root, plan);

          let eventSeq: number | null = null;
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({ cwd: root, recover: false });
          try {
            const run = await runtime.db.getLatestRun(runtime.project.id);
            if (run) {
              const event = await runtime.db.appendEvent({
                runId: run.runId,
                phase: 'ANALYZING',
                objectId: ideaId,
                role: 'system',
                eventType: 'ablation_plan',
                summary: `ablation plan generated for ${ideaId} (ARIS ablation-planner)`,
                status: 'generated',
              });
              eventSeq = event.seq;
            }
          } finally {
            await runtime.close();
          }

          const deferred = plan.entries.filter((entry) => entry.target === null);
          if (opts.json) {
            process.stdout.write(
              jsonLine({
                ideaId,
                reused: false,
                inputHash: plan.inputHash,
                skill: plan.skill,
                harness: runtimeKind,
                entries: plan.entries.length,
                runnable: plan.entries.length - deferred.length,
                deferred: deferred.length,
                estimatedGpuMinutes: plan.estimatedGpuMinutes,
                path: `ideas/${ideaId}/experiments/ablation-plan.json`,
                eventSeq,
              }),
            );
            return 0;
          }

          process.stdout.write(
            `ablation plan for ${ideaId} v${meta.currentVersion} ` +
              `(ARIS ${skill.name} @ ${skill.sha256.slice(0, 12)}, harness ${runtimeKind})\n`,
          );
          for (const entry of plan.entries) {
            process.stdout.write(
              `  [p${entry.priority}] ${entry.name} (${entry.kind}${entry.target ? `: ${entry.target}` : ''})\n` +
                `        tests: ${entry.whatItTests}\n` +
                `        expect: ${entry.expectedOutcome}\n`,
            );
          }
          process.stdout.write(`  coverage: ${plan.coverageAssessment}\n`);
          if (plan.unnecessary.length > 0) {
            process.stdout.write(`  unnecessary: ${plan.unnecessary.join('; ')}\n`);
          }
          if (deferred.length > 0) {
            process.stdout.write(
              `  deferred (scaffold cannot run, reported not dropped): ${deferred
                .map((entry) => entry.name)
                .join(', ')}\n`,
            );
          }
          process.stdout.write(
            `  file: ${ablationPlanPath(root, ideaId).replace(`${root}/`, '')}\n`,
          );
          if (eventSeq !== null) process.stdout.write(`  event #${eventSeq} recorded\n`);
          process.stdout.write(
            'next: ideaseek idea ablate <ideaId> — the queue follows plan priorities and each ' +
              'spec records its expected outcome\n',
          );
          return 0;
        },
      ),
    );

  idea
    .command('novelty')
    .description(
      'novelty + prior-art verdict bound to the local paper index (ARIS novelty-check backend)',
    )
    .argument('<ideaId>', 'kebab-case idea id')
    .option(
      '--harness <kind>',
      'model harness: fake | dsh (default: dsh when a key is configured, else fake)',
    )
    .option('--force', 'ignore a previous novelty.json and regenerate')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (ideaId: string, opts: { harness?: string; force?: boolean; json?: boolean }) => {
          const root = await openRoot();
          const meta = await loadWorkspaceMeta(root, ideaId);
          const card = await loadIdeaCard(root, ideaId);
          const { loadArisSkill } = await import('../aris/skill.js');
          const noveltySkill = await loadArisSkill('novelty-check');
          const priorArtSkill = await loadArisSkill('prior-art-search');
          const {
            buildNoveltyRequest,
            noveltyPath,
            parseNoveltyOutput,
            readNoveltyReport,
            writeNoveltyReport,
          } = await import('../idea/novelty.js');
          const { listRounds } = await import('../idea/rounds.js');
          const { ProjectRuntime } = await import('../workflow/runtime.js');

          // Local candidates: FTS over the project's PaperCard index — the ONLY
          // closestPaperRef values the report may cite (anti-hallucination).
          const runtime = await ProjectRuntime.open({ cwd: root, recover: false });
          let candidates: NoveltyCandidate[] = [];
          let constraints: string[] = [];
          let question: string | null = null;
          try {
            question = runtime.config.research.question;
            const rounds = await listRounds(root);
            if (rounds.length > 0) constraints = rounds[rounds.length - 1]!.noveltyConstraints;
            const queries = [
              card.hypothesis.statement,
              card.novelty.claim,
              card.hypothesis.targetProblem,
            ];
            const byKey = new Map<string, NoveltyCandidate>();
            for (const query of queries) {
              let hits = await runtime.db.searchPapers(query, { limit: 8 });
              if (hits.length === 0) {
                // Whole-sentence AND over a long hypothesis matches nothing;
                // widen to OR so the model still gets the real closest papers
                // instead of an "index is empty" instruction it cannot follow.
                hits = await runtime.db.searchPapers(query, { limit: 8, match: 'any' });
              }
              for (const hit of hits) {
                const existing = byKey.get(hit.paperKey);
                if (!existing || hit.snippet.length > existing.snippet.length) {
                  byKey.set(hit.paperKey, {
                    paperKey: hit.paperKey,
                    source: hit.source,
                    snippet: hit.snippet,
                  });
                }
              }
            }
            candidates = [...byKey.values()].slice(0, 12);
          } finally {
            await runtime.close();
          }

          const request = buildNoveltyRequest(
            { novelty: noveltySkill, priorArt: priorArtSkill },
            {
              ideaId,
              cardVersion: meta.currentVersion,
              cardJson: JSON.stringify(card, null, 2),
              constraints,
              candidates,
              question,
            },
          );

          if (!opts.force) {
            const existing = await readNoveltyReport(root, ideaId);
            if (existing && existing.inputHash === request.inputHash) {
              if (opts.json) {
                process.stdout.write(
                  jsonLine({
                    ideaId,
                    reused: true,
                    inputHash: existing.inputHash,
                    verdict: existing.verdict,
                    score: existing.score,
                    priorArtDegraded: existing.priorArtDegraded,
                    path: `ideas/${ideaId}/novelty.json`,
                  }),
                );
              } else {
                process.stdout.write(
                  `reused novelty report for ${ideaId}: ${existing.verdict} (score ${existing.score})\n`,
                );
                process.stdout.write('next: regenerate with --force after new evidence\n');
              }
              return 0;
            }
          }

          const { buildHarness } = await import('./shared.js');
          const keyPresent = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
          const kind =
            opts.harness ?? process.env.IDEASEEK_ASK_HARNESS ?? (keyPresent ? 'dsh' : 'fake');
          const harness = buildHarness(kind);
          await harness.initialize();
          let output: string;
          let runtimeKind = kind;
          try {
            const result = await harness.runTask({
              runId: `idea:${ideaId}`,
              taskId: `novelty-${ideaId}`,
              profile: 'idea-generator',
              instruction: request.instruction,
              inputs: [
                {
                  kind: 'text',
                  name: 'novelty_context',
                  content: JSON.stringify({
                    ideaId,
                    cardVersion: meta.currentVersion,
                    candidateRefs: candidates.map((candidate) => candidate.paperKey),
                    constraints,
                  }),
                },
                { kind: 'text', name: 'idea_card', content: JSON.stringify(card) },
              ],
              outputSchema: 'novelty-check-v1',
              budget: { timeoutMs: 120_000, maxOutputTokens: 8_192 },
              idempotencyKey: request.idempotencyKey,
            });
            output = result.output;
            runtimeKind = result.runtime.kind;
          } catch (error) {
            if (error instanceof Error && error.name === 'HarnessBlockError') {
              const block = (error as { block?: string }).block ?? 'BLOCKED';
              if (opts.json) {
                process.stdout.write(jsonLine({ ideaId, blocked: block, written: false }));
              } else {
                process.stderr.write(
                  `idea novelty blocked [${block}]: ${(error as Error).message}\n` +
                    'nothing was written — restore quota/auth/network and rerun the same command\n',
                );
              }
              return 2;
            }
            throw error;
          } finally {
            await harness.shutdown().catch(() => undefined);
          }

          const report = parseNoveltyOutput(
            output,
            {
              ideaId,
              cardVersion: meta.currentVersion,
              candidateRefs: candidates.map((c) => c.paperKey),
            },
            {
              inputHash: request.inputHash,
              cardHash: request.cardHash,
              skills: {
                novelty: { name: noveltySkill.name, sha256: noveltySkill.sha256 },
                priorArt: { name: priorArtSkill.name, sha256: priorArtSkill.sha256 },
              },
              harnessRuntime: runtimeKind,
            },
          );
          await writeNoveltyReport(root, report);

          let eventSeq: number | null = null;
          const audit = await ProjectRuntime.open({ cwd: root, recover: false });
          try {
            const run = await audit.db.getLatestRun(audit.project.id);
            if (run) {
              const event = await audit.db.appendEvent({
                runId: run.runId,
                phase: 'ANALYZING',
                objectId: ideaId,
                role: 'system',
                eventType: 'novelty_verdict',
                summary: `novelty ${report.verdict} (score ${report.score}) for ${ideaId} — ARIS novelty-check`,
                status: report.verdict.toLowerCase(),
              });
              eventSeq = event.seq;
            }
          } finally {
            await audit.close();
          }

          if (opts.json) {
            process.stdout.write(
              jsonLine({
                ideaId,
                reused: false,
                inputHash: report.inputHash,
                verdict: report.verdict,
                score: report.score,
                claims: report.claims.length,
                closestPapers: report.claims.filter((claim) => claim.closestPaperRef !== null)
                  .length,
                patents: report.patents.length,
                priorArtDegraded: report.priorArtDegraded,
                candidates: candidates.length,
                path: `ideas/${ideaId}/novelty.json`,
                eventSeq,
              }),
            );
            return 0;
          }

          process.stdout.write(
            `novelty ${ideaId} v${meta.currentVersion}: ${report.verdict} (score ${report.score}/10)\n`,
          );
          for (const claim of report.claims) {
            process.stdout.write(
              `  • ${claim.claim}\n    closest: ${claim.closestPaperRef ?? 'none in local index'} — ${claim.delta}\n`,
            );
          }
          process.stdout.write(`  positioning: ${report.positioning}\n`);
          process.stdout.write(
            `  prior-art: ${report.patents.length} patent hit(s)` +
              `${report.priorArtDegraded ? ' (degraded: no web tools — honest local-only pass)' : ''}\n`,
          );
          process.stdout.write(`  file: ${noveltyPath(root, ideaId).replace(`${root}/`, '')}\n`);
          if (eventSeq !== null) process.stdout.write(`  event #${eventSeq} recorded\n`);
          if (report.verdict === 'ABANDON') {
            process.stdout.write(
              `next: experiments are blocked — ideaseek idea set-status ${ideaId} REJECTED --reason "..." ` +
                `or address the overlap then ideaseek idea novelty ${ideaId} --force\n`,
            );
          } else {
            process.stdout.write(`next: ideaseek idea experiment ${ideaId}\n`);
          }
          return 0;
        },
      ),
    );

  idea
    .command('review')
    .description(
      "fresh-context independent review of an idea's artifacts (ARIS auto-review-loop backend)",
    )
    .argument('<ideaId>', 'kebab-case idea id')
    .option(
      '--harness <kind>',
      'model harness: fake | dsh (default: dsh when a key is configured, else fake)',
    )
    .option('--force', 're-review identical inputs as a NEW append-only version')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (ideaId: string, opts: { harness?: string; force?: boolean; json?: boolean }) => {
          const root = await openRoot();
          await loadWorkspaceMeta(root, ideaId); // fail fast on an unknown idea
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({
            cwd: root,
            // resolveHarnessKind (not buildHarness's raw `?? 'fake'`): the
            // help text promises "dsh when a key is configured, else fake" —
            // the raw default silently downgraded implicit runs to fake,
            // exactly the downgrade extract/full already fixed.
            harness: buildHarness(resolveHarnessKind(opts.harness)),
          });
          await runtime.harness?.initialize();
          try {
            if (!runtime.harness) {
              throw new IdeaseekError('INVALID_ARGUMENT', 'review requires a model harness');
            }
            const { runReview } = await import('../review/review.js');
            const { isIdeaReviewPassing } = await import('../idea/gates.js');
            const result = await runReview({
              runtime,
              ideaId,
              kind: 'idea-review',
              harness: runtime.harness,
              force: opts.force,
            });
            const artifact = result.artifact;
            if (artifact.kind !== 'idea-review') {
              throw new IdeaseekError(
                'INTERNAL',
                'review backend returned the wrong artifact kind',
              );
            }
            const passing = isIdeaReviewPassing(artifact);
            if (opts.json) {
              process.stdout.write(
                jsonLine({
                  ideaId,
                  version: result.version,
                  reused: result.reused,
                  score: artifact.score,
                  verdict: artifact.verdict,
                  passing,
                  summary: artifact.summary,
                  weaknesses: artifact.weaknesses,
                  reviewer: artifact.reviewer.identity,
                  path: result.path,
                  eventSeq: result.eventSeq,
                }),
              );
              return 0;
            }
            process.stdout.write(
              `review ${ideaId} v${result.version}: ${artifact.verdict} (score ${artifact.score}/10)` +
                `${result.reused ? ' — reused identical inputs' : ''}\n`,
            );
            process.stdout.write(
              `  reviewer: ${artifact.reviewer.identity.model ?? 'unknown'} via ` +
                `${artifact.reviewer.identity.runtime} (fresh context)\n`,
            );
            process.stdout.write(`  ${artifact.summary}\n`);
            for (const weakness of artifact.weaknesses) {
              process.stdout.write(
                `  [${weakness.severity}] ${weakness.detail} → ${weakness.minimumFix}\n`,
              );
            }
            process.stdout.write(`  file: ${result.path}\n`);
            if (result.eventSeq !== null) {
              process.stdout.write(`  event #${result.eventSeq} recorded\n`);
            }
            process.stdout.write(
              passing
                ? 'next: ideaseek idea experiment <ideaId>\n'
                : `next: address the weaknesses, then ideaseek idea review ${ideaId} --force ` +
                    '(a fresh independent version) · experiments are blocked meanwhile\n',
            );
            return 0;
          } catch (error) {
            if (error instanceof Error && error.name === 'HarnessBlockError') {
              const block = (error as { block?: string }).block ?? 'BLOCKED';
              if (opts.json) {
                process.stdout.write(jsonLine({ ideaId, blocked: block, written: false }));
              } else {
                process.stderr.write(
                  `idea review blocked [${block}]: ${(error as Error).message}\n` +
                    'nothing was written — restore quota/auth/network and rerun the same command\n',
                );
              }
              return 2;
            }
            throw error;
          } finally {
            await runtime.close();
          }
        },
      ),
    );

  idea
    .command('audit')
    .description('cross-model experiment audit over idea artifacts (ARIS experiment-audit backend)')
    .argument('<ideaId>', 'kebab-case idea id')
    .option(
      '--harness <kind>',
      'model harness: fake | dsh (default: dsh when a key is configured, else fake)',
    )
    .option('--force', 're-audit identical inputs as a NEW append-only version')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (ideaId: string, opts: { harness?: string; force?: boolean; json?: boolean }) => {
          const root = await openRoot();
          await loadWorkspaceMeta(root, ideaId); // fail fast on an unknown idea
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({
            cwd: root,
            // resolveHarnessKind (not buildHarness's raw `?? 'fake'`): the
            // help text promises "dsh when a key is configured, else fake" —
            // the raw default silently downgraded implicit runs to fake,
            // exactly the downgrade extract/full already fixed.
            harness: buildHarness(resolveHarnessKind(opts.harness)),
          });
          await runtime.harness?.initialize();
          try {
            if (!runtime.harness) {
              throw new IdeaseekError('INVALID_ARGUMENT', 'audit requires a model harness');
            }
            const { runReview } = await import('../review/review.js');
            const result = await runReview({
              runtime,
              ideaId,
              kind: 'experiment-audit',
              harness: runtime.harness,
              force: opts.force,
            });
            const artifact = result.artifact;
            if (artifact.kind !== 'experiment-audit') {
              throw new IdeaseekError('INTERNAL', 'audit backend returned the wrong artifact kind');
            }
            const failing = artifact.overall === 'FAIL';
            if (opts.json) {
              process.stdout.write(
                jsonLine({
                  ideaId,
                  version: result.version,
                  reused: result.reused,
                  overall: artifact.overall,
                  evalType: artifact.evalType,
                  checks: artifact.checks,
                  summary: artifact.summary,
                  reviewer: artifact.reviewer.identity,
                  path: result.path,
                  eventSeq: result.eventSeq,
                }),
              );
              return failing ? 2 : 0;
            }
            process.stdout.write(
              `experiment audit ${ideaId} v${result.version}: ${artifact.overall}` +
                `${result.reused ? ' — reused identical inputs' : ''} · eval ${artifact.evalType}\n`,
            );
            for (const check of artifact.checks) {
              process.stdout.write(
                `  ${check.status.padEnd(4)} ${check.id.padEnd(22)} ${check.details}\n` +
                  `       evidence: ${check.evidence}\n`,
              );
            }
            process.stdout.write(`  ${artifact.summary}\n`);
            process.stdout.write(`  file: ${result.path}\n`);
            if (result.eventSeq !== null) {
              process.stdout.write(`  event #${result.eventSeq} recorded\n`);
            }
            process.stdout.write(
              failing
                ? 'next: handoff delivery is blocked while this audit FAILs — fix the findings, then rerun with --force\n'
                : artifact.overall === 'WARN'
                  ? 'next: warnings ship inside the handoff package (visible, non-blocking)\n'
                  : 'next: ideaseek idea handoff <ideaId>\n',
            );
            return failing ? 2 : 0;
          } catch (error) {
            if (error instanceof Error && error.name === 'HarnessBlockError') {
              const block = (error as { block?: string }).block ?? 'BLOCKED';
              if (opts.json) {
                process.stdout.write(jsonLine({ ideaId, blocked: block, written: false }));
              } else {
                process.stderr.write(
                  `idea audit blocked [${block}]: ${(error as Error).message}\n` +
                    'nothing was written — restore quota/auth/network and rerun the same command\n',
                );
              }
              return 2;
            }
            throw error;
          } finally {
            await runtime.close();
          }
        },
      ),
    );

  idea
    .command('claim-audit')
    .description(
      'verify card evidence against indexed papers and registered comparisons (deterministic)',
    )
    .argument('<ideaId>', 'kebab-case idea id')
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { json?: boolean }) => {
        const root = await openRoot();
        const { runClaimAudit, writeClaimAudit, claimAuditPath } =
          await import('../idea/claim-audit.js');
        const audit = await runClaimAudit(root, ideaId);
        await writeClaimAudit(root, audit);

        let eventSeq: number | null = null;
        const { ProjectRuntime } = await import('../workflow/runtime.js');
        const runtime = await ProjectRuntime.open({ cwd: root, recover: false });
        try {
          const run = await runtime.db.getLatestRun(runtime.project.id);
          if (run) {
            const event = await runtime.db.appendEvent({
              runId: run.runId,
              phase: 'ANALYZING',
              objectId: ideaId,
              role: 'system',
              eventType: 'claim_audit',
              summary:
                `claim audit ${audit.verdict} for ${ideaId} ` +
                `(${audit.stats.found} found, ${audit.stats.missing} missing, ${audit.stats.unverified} unverified)`,
              status: audit.verdict,
            });
            eventSeq = event.seq;
          }
        } finally {
          await runtime.close();
        }

        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              cardVersion: audit.cardVersion,
              verdict: audit.verdict,
              stats: audit.stats,
              checks: audit.checks,
              path: `ideas/${ideaId}/evidence-audit.json`,
              eventSeq,
            }),
          );
          return audit.verdict === 'fail' ? 2 : 0;
        }

        process.stdout.write(
          `claim audit ${ideaId} v${audit.cardVersion}: ${audit.verdict.toUpperCase()} ` +
            `(${audit.stats.found} found · ${audit.stats.missing} missing · ${audit.stats.unverified} unverified)\n`,
        );
        for (const check of audit.checks) {
          const mark =
            check.verdict === 'found' ? 'ok  ' : check.verdict === 'missing' ? 'FAIL' : '??  ';
          process.stdout.write(
            `  ${mark} [${check.kind}] ${check.ref}${check.page !== null ? ` (p.${check.page})` : ''}\n` +
              `        ${check.detail}\n`,
          );
        }
        process.stdout.write(`  file: ${claimAuditPath(root, ideaId).replace(`${root}/`, '')}\n`);
        if (eventSeq !== null) process.stdout.write(`  event #${eventSeq} recorded\n`);
        if (audit.verdict === 'fail') {
          process.stdout.write(
            'next: fix the card evidence or register the comparison — handoff delivery is blocked while this FAILs\n',
          );
        } else if (audit.verdict === 'warn') {
          process.stdout.write('next: ingest the missing sources to reach a full pass\n');
        } else {
          process.stdout.write('next: ideaseek idea handoff <ideaId>\n');
        }
        return audit.verdict === 'fail' ? 2 : 0;
      }),
    );

  idea
    .command('result-to-claim')
    .description(
      'derive what the full-run results actually support (deterministic; feeds claim audit and review)',
    )
    .argument('<ideaId>', 'kebab-case idea id')
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { json?: boolean }) => {
        const root = await openRoot();
        const { runResultToClaim, writeResultToClaim, resultToClaimPath } =
          await import('../idea/result-to-claim.js');
        const claim = await runResultToClaim(root, ideaId);
        await writeResultToClaim(root, claim);

        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              contract: claim.contract,
              planInputHash: claim.planInputHash,
              claims: claim.claims,
              gaps: claim.gaps,
              path: `ideas/${ideaId}/experiments/result-to-claim.json`,
            }),
          );
          return claim.gaps.length > 0 ? 2 : 0;
        }
        process.stdout.write(
          `result-to-claim ${ideaId}: ${claim.claims.length} claim(s), ${claim.gaps.length} gap(s)\n`,
        );
        if (claim.planInputHash) {
          process.stdout.write(`  full-run plan: ${claim.planInputHash.slice(0, 19)}…\n`);
        }
        for (const derived of claim.claims) {
          process.stdout.write(`  [${derived.support}] ${derived.claimId}: ${derived.statement}\n`);
          if (derived.delta !== null && derived.baselineValue !== null) {
            process.stdout.write(
              `         delta=${derived.delta} (${derived.direction}), evidence: ` +
                `${derived.evidence.map((e) => `${e.specId}#${e.specHash?.slice(7, 15) ?? '?'}`).join(', ')}\n`,
            );
          }
          if (derived.protocolCriteria.length > 0) {
            process.stdout.write(`         criteria: ${derived.protocolCriteria[0]}\n`);
          }
        }
        for (const gap of claim.gaps) process.stdout.write(`  gap: ${gap}\n`);
        process.stdout.write(
          `  file: ${resultToClaimPath(root, ideaId).replace(`${root}/`, '')}\n`,
        );
        process.stdout.write(
          claim.gaps.length > 0
            ? 'next: clear the gaps above (full run / protocol), then rerun\n'
            : 'next: ideaseek idea claim-audit ' +
                `${ideaId}   (then ideaseek idea review ${ideaId})\n`,
        );
        return claim.gaps.length > 0 ? 2 : 0;
      }),
    );

  idea
    .command('forensics')
    .description(
      'integrity forensics sweep over persisted evidence → typed policy gate (ARIS integrity-forensics backend)',
    )
    .argument('<ideaId>', 'kebab-case idea id')
    .option(
      '--harness <kind>',
      'model harness: fake | dsh (default: dsh when a key is configured, else fake)',
    )
    .option('--force', 'ignore a previous forensics.json and re-sweep')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (ideaId: string, opts: { harness?: string; force?: boolean; json?: boolean }) => {
          const root = await openRoot();
          const meta = await loadWorkspaceMeta(root, ideaId);
          const { loadArisSkill } = await import('../aris/skill.js');
          const skill = await loadArisSkill('integrity-forensics');
          const {
            buildForensicsRequest,
            collectForensicsBundle,
            forensicsEvidenceDigest,
            forensicsPath,
            forensicsWithoutModel,
            parseForensicsOutput,
            readForensics,
            sweepDeterministic,
            writeForensics,
          } = await import('../idea/forensics.js');
          const { ProjectRuntime } = await import('../workflow/runtime.js');

          const gather = await ProjectRuntime.open({ cwd: root, recover: false });
          let bundle: ForensicsBundle;
          try {
            bundle = await collectForensicsBundle(root, ideaId, gather);
          } finally {
            await gather.close();
          }
          const evidenceDigest = forensicsEvidenceDigest(bundle);
          const sweep = sweepDeterministic(bundle);
          const request = buildForensicsRequest(skill, {
            ideaId,
            cardVersion: meta.currentVersion,
            bundle,
            evidenceDigest,
            sweep,
          });

          const existing = await readForensics(root, ideaId);
          if (!opts.force && existing && existing.inputHash === request.inputHash) {
            if (opts.json) {
              process.stdout.write(
                jsonLine({
                  ideaId,
                  reused: true,
                  policy: existing.policy,
                  inputHash: existing.inputHash,
                  findings: existing.findings.map((f) => ({
                    id: f.id,
                    family: f.family,
                    severity: f.severity,
                  })),
                  coverage: existing.coverage,
                  path: `ideas/${ideaId}/experiments/forensics.json`,
                }),
              );
            } else {
              process.stdout.write(
                `reused integrity forensics for ${ideaId}: ${existing.policy} ` +
                  `(${existing.findings.length} finding(s))\n`,
              );
              process.stdout.write('next: regenerate with --force after new results\n');
            }
            return existing.policy === 'BLOCK' ? 2 : 0;
          }

          const parseMeta = {
            inputHash: request.inputHash,
            skill: { name: skill.name, sha256: skill.sha256 },
            evidenceDigest,
            stateDigest: bundle.stateDigest,
            sweep,
            // Append-only waiver ledger survives every re-sweep.
            waivers: existing?.waivers ?? [],
            cardVersion: meta.currentVersion,
            harnessRuntime: 'none',
            model: null,
          };

          const noEvidence = sweep.findings.some((f) => f.id === 'coverage:no-evidence');
          let forensics: IntegrityForensics;
          let eventSeq: number | null = null;
          if (noEvidence) {
            // Nothing to review — skip the model pass honestly instead of
            // spending a call on an empty bundle (coverage records the skip).
            forensics = forensicsWithoutModel(ideaId, parseMeta);
          } else {
            const { buildHarness } = await import('./shared.js');
            const keyPresent = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
            const kind =
              opts.harness ?? process.env.IDEASEEK_ASK_HARNESS ?? (keyPresent ? 'dsh' : 'fake');
            const harness = buildHarness(kind);
            await harness.initialize();
            let output: string;
            let runtimeKind = kind;
            let model: string | null = null;
            try {
              const result = await harness.runTask({
                runId: `idea:${ideaId}`,
                taskId: `idea-forensics-${ideaId}`,
                profile: 'idea-generator',
                instruction: request.instruction,
                inputs: [
                  {
                    kind: 'text',
                    name: 'evidence_bundle',
                    content: JSON.stringify({
                      ideaId,
                      cardVersion: meta.currentVersion,
                      evidenceDigest: request.evidenceDigest,
                    }),
                  },
                ],
                outputSchema: 'integrity-forensics-v1',
                budget: { timeoutMs: 120_000, maxOutputTokens: 8_192 },
                idempotencyKey: request.idempotencyKey,
              });
              output = result.output;
              runtimeKind = result.runtime.kind;
              model = result.model;
            } catch (error) {
              if (error instanceof Error && error.name === 'HarnessBlockError') {
                const block = (error as { block?: string }).block ?? 'BLOCKED';
                if (opts.json) {
                  process.stdout.write(jsonLine({ ideaId, blocked: block, written: false }));
                } else {
                  process.stderr.write(
                    `idea forensics blocked [${block}]: ${(error as Error).message}\n` +
                      'nothing was written — restore quota/auth/network and rerun the same command\n',
                  );
                }
                return 2;
              }
              throw error;
            } finally {
              await harness.shutdown().catch(() => undefined);
            }

            forensics = parseForensicsOutput(
              output,
              { ideaId, cardVersion: meta.currentVersion },
              { ...parseMeta, harnessRuntime: runtimeKind, model },
            );
          }
          await writeForensics(root, forensics);

          const runForensics = await ProjectRuntime.open({ cwd: root, recover: false });
          try {
            const run = await runForensics.db.getLatestRun(runForensics.project.id);
            if (run) {
              const event = await runForensics.db.appendEvent({
                runId: run.runId,
                phase: 'ANALYZING',
                objectId: ideaId,
                role: forensics.coverage.modelPass === 'ran' ? 'reviewer' : 'system',
                eventType: 'integrity_forensics',
                summary:
                  `integrity forensics ${forensics.policy} for ${ideaId} ` +
                  `(${forensics.findings.length} finding(s), model ${forensics.model ?? 'skipped'})`,
                status: forensics.policy.toLowerCase(),
              });
              eventSeq = event.seq;
            }
          } finally {
            await runForensics.close();
          }

          if (opts.json) {
            process.stdout.write(
              jsonLine({
                ideaId,
                reused: false,
                policy: forensics.policy,
                inputHash: forensics.inputHash,
                findings: forensics.findings.map((f) => ({
                  id: f.id,
                  family: f.family,
                  severity: f.severity,
                  source: f.source,
                })),
                coverage: forensics.coverage,
                model: forensics.model,
                path: `ideas/${ideaId}/experiments/forensics.json`,
                eventSeq,
              }),
            );
            return forensics.policy === 'BLOCK' ? 2 : 0;
          }

          process.stdout.write(
            `integrity forensics ${ideaId} v${meta.currentVersion}: ${forensics.policy} ` +
              `· model ${forensics.model ?? 'skipped'} ` +
              `(ARIS ${skill.name} @ ${skill.sha256.slice(0, 12)})\n`,
          );
          for (const finding of forensics.findings) {
            process.stdout.write(
              `  ${finding.severity.padEnd(8)} ${finding.id.padEnd(42)} ${finding.detail}\n` +
                `           evidence: ${finding.evidence}\n`,
            );
          }
          process.stdout.write(`  ${forensics.summary}\n`);
          process.stdout.write(
            `  coverage: ${forensics.coverage.checksRun.length} check(s) run, ` +
              `${forensics.coverage.checksDeferred.length} deferred, ` +
              `model pass: ${forensics.coverage.modelPass}\n`,
          );
          process.stdout.write(`  file: ${forensicsPath(root, ideaId).replace(`${root}/`, '')}\n`);
          if (eventSeq !== null) process.stdout.write(`  event #${eventSeq} recorded\n`);
          if (forensics.policy === 'BLOCK') {
            process.stdout.write(
              'next: handoff delivery is blocked — fix the findings or explicitly waive them ' +
                `(ideaseek idea forensics-waive ${ideaId} <finding-id> --reason "..."), ` +
                'then re-sweep\n',
            );
          } else if (forensics.policy === 'WARN') {
            process.stdout.write(
              'next: warnings ship visible in the handoff package (handoff.json integrityForensics)\n',
            );
          } else {
            process.stdout.write('next: ideaseek idea handoff <ideaId>\n');
          }
          return forensics.policy === 'BLOCK' ? 2 : 0;
        },
      ),
    );

  idea
    .command('forensics-waive')
    .description(
      'waive one integrity-forensics finding (append-only ledger; Decision/Event recorded)',
    )
    .argument('<ideaId>', 'kebab-case idea id')
    .argument('<findingId>', 'finding id from the current sweep')
    .requiredOption('--reason <text>', 'why this finding stands as-is (recorded permanently)')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (ideaId: string, findingId: string, opts: { reason: string; json?: boolean }) => {
          const root = await openRoot();
          const meta = await loadWorkspaceMeta(root, ideaId);
          const { readForensics, waiveFinding, writeForensics } =
            await import('../idea/forensics.js');
          const forensics = await readForensics(root, ideaId);
          if (!forensics) {
            throw new IdeaseekError(
              'DEPENDENCY_NOT_MET',
              `idea ${ideaId} has no integrity-forensics sweep — run: ideaseek idea forensics ${ideaId}`,
            );
          }
          if (forensics.cardVersion !== meta.currentVersion) {
            throw new IdeaseekError(
              'DEPENDENCY_NOT_MET',
              `sweep is stale (card v${forensics.cardVersion} vs workspace v${meta.currentVersion}) ` +
                `— re-sweep before waiving: ideaseek idea forensics ${ideaId}`,
            );
          }
          if (!forensics.findings.some((f) => f.id === findingId)) {
            throw new IdeaseekError(
              'INVALID_ARGUMENT',
              `no finding "${findingId}" in the current sweep (findings: ` +
                `${forensics.findings.map((f) => f.id).join(', ') || 'none'})`,
            );
          }
          if (forensics.waivers.some((w) => w.findingId === findingId)) {
            if (opts.json) {
              process.stdout.write(
                jsonLine({ ideaId, findingId, alreadyWaived: true, policy: forensics.policy }),
              );
            } else {
              process.stdout.write(
                `finding ${findingId} is already waived — a waiver is append-only and stands\n`,
              );
            }
            return 0;
          }

          // Decision BEFORE the mutation (novelty/review-waive discipline):
          // any gate bypass is visible in the event trail first.
          let decisionSeq: number | null = null;
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({ cwd: root, recover: false });
          try {
            const run = await runtime.db.getLatestRun(runtime.project.id);
            if (run) {
              const event = await runtime.db.appendEvent({
                runId: run.runId,
                phase: 'DECISION',
                objectId: ideaId,
                role: 'user',
                eventType: 'decision',
                summary: `forensics-waived: ${ideaId} ${findingId} — ${opts.reason}`,
                status: 'confirmed',
              });
              decisionSeq = event.seq;
            }
          } finally {
            await runtime.close();
          }

          const updated = waiveFinding(forensics, findingId, opts.reason, decisionSeq);
          await writeForensics(root, updated);

          if (opts.json) {
            process.stdout.write(
              jsonLine({
                ideaId,
                findingId,
                alreadyWaived: false,
                policy: updated.policy,
                waivers: updated.waivers.length,
                decisionSeq,
              }),
            );
            return 0;
          }
          process.stdout.write(
            `waived ${findingId} for ${ideaId}: policy ${forensics.policy} → ${updated.policy}\n`,
          );
          process.stdout.write(
            '  a waiver is not a resolution — the original finding stays on the record\n',
          );
          if (decisionSeq !== null)
            process.stdout.write(`  decision recorded (event #${decisionSeq})\n`);
          else process.stdout.write('  decision not recorded (no run exists yet)\n');
          process.stdout.write('next: ideaseek idea handoff <ideaId>\n');
          return 0;
        },
      ),
    );

  idea
    .command('create')
    .description(
      'create ideas/<id>/ workspace (card, versions, src/config/data/experiments, README)',
    )
    .argument('<ideaId>', 'kebab-case idea id')
    .requiredOption('--from-card <file>', 'validated IdeaCard JSON (must be version 1)')
    .option(
      '--data <path>',
      'bind an input file hash (repeatable)',
      (v, p: string[]) => [...p, v],
      [] as string[],
    )
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { fromCard: string; data: string[]; json?: boolean }) => {
        const root = await openRoot();
        const card = await readCardFile(opts.fromCard);
        const { meta, resumed } = await createWorkspace(root, {
          ideaId,
          card,
          dataPaths: opts.data,
        });
        // Scaffold immediately: `idea check` over an empty src/ reported a
        // FAILED static phase for a workspace that had never had a chance to
        // be checked, which reads as a broken idea rather than as a missing
        // first step. Scaffold never overwrites, so this is safe on resume.
        const scaffold = await scaffoldIdea(root, ideaId);
        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              status: meta.status,
              version: meta.currentVersion,
              resumed,
              workspace: ideaDir(root, ideaId),
              scaffolded: scaffold.created,
            }),
          );
        } else if (scaffold.created.length > 0) {
          process.stdout.write(
            `  scaffold: ${scaffold.created.length} starter file(s) under src/ ` +
              `(train/check_data/check_metrics/smoke/tests; nothing overwritten)\n`,
          );
        } else {
          process.stdout.write(
            `${resumed ? 'completed partial workspace' : 'created idea workspace'} ${ideaId} ` +
              `(status=${meta.status}, v${meta.currentVersion})\n`,
          );
          process.stdout.write(`  path: ${ideaDir(root, ideaId)}\n`);
          process.stdout.write(`next: ideaseek idea show ${ideaId}\n`);
        }
        return 0;
      }),
    );

  idea
    .command('list')
    .description('list idea workspaces with lifecycle status and version')
    .option('--json', 'machine-readable output')
    .action(
      action(async (opts: { json?: boolean }) => {
        const root = await openRoot();
        const ideas = await listWorkspaces(root);
        if (opts.json) {
          process.stdout.write(jsonLine({ ideas }));
          return 0;
        }
        if (ideas.length === 0) {
          process.stdout.write(
            'no idea workspaces (ideaseek idea create <id> --from-card <file>)\n',
          );
          return 0;
        }
        process.stdout.write(`${ideas.length} idea(s):\n`);
        for (const entry of ideas) {
          process.stdout.write(
            `  ${entry.ideaId}  ${entry.status.padEnd(15)} v${entry.currentVersion}` +
              `${entry.parentIdeaId ? `  ← ${entry.parentIdeaId}` : ''}` +
              `${entry.childIdeaIds.length > 0 ? `  → ${entry.childIdeaIds.join(',')}` : ''}\n`,
          );
        }
        return 0;
      }),
    );

  idea
    .command('show')
    .alias('status')
    .description('show one idea workspace: status, version chain, gate and links')
    .argument('<ideaId>', 'idea id')
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { json?: boolean }) => {
        const root = await openRoot();
        const meta = await loadWorkspaceMeta(root, ideaId);
        const card = await loadIdeaCard(root, ideaId);
        const versions = await loadVersionRecords(root, ideaId);
        const assessment = assessIdeaCard(card);
        const next = IDEA_TRANSITIONS[meta.status];
        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              status: meta.status,
              statusReason: meta.statusReason,
              currentVersion: meta.currentVersion,
              parentIdeaId: meta.parentIdeaId,
              childIdeaIds: meta.childIdeaIds,
              cardGate: assessment.gate.status,
              cardValid: assessment.ok,
              versions: versions.map((v) => ({
                version: v.version,
                parentVersion: v.parentVersion,
                changeKind: v.changeKind,
                codeHash: v.codeHash,
                summary: v.summary,
                checkpoint: v.checkpoint ?? null,
              })),
              nextTransitions: next,
              history: meta.history,
            }),
          );
          return 0;
        }
        process.stdout.write(
          `${ideaId}  ${meta.status}  v${meta.currentVersion}  gate=${assessment.gate.status}\n`,
        );
        if (meta.statusReason) process.stdout.write(`  reason: ${meta.statusReason}\n`);
        process.stdout.write(
          `  parent: ${meta.parentIdeaId ?? 'none'}  children: ${meta.childIdeaIds.join(', ') || 'none'}\n`,
        );
        process.stdout.write('  versions:\n');
        for (const v of versions) {
          process.stdout.write(
            `    v${v.version}  ${v.changeKind}  ${v.codeHash ?? '(no checkpoint)'}  ${v.summary}\n`,
          );
        }
        process.stdout.write(`  next: ${next.length > 0 ? next.join(' | ') : '(terminal)'}\n`);
        return 0;
      }),
    );

  idea
    .command('revise')
    .description('engineering revision: bump this idea to a new version (same hypothesis)')
    .argument('<ideaId>', 'idea id')
    .requiredOption('--kind <kind>', 'engineering | scientific (scientific must use idea branch)')
    .requiredOption('--summary <text>', 'what changed and why')
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { kind: string; summary: string; json?: boolean }) => {
        const root = await openRoot();
        await assertEffectiveAutonomy(root, await getAutonomyMode(root), 'write-code');
        assertEngineeringRevision(opts.kind);
        const { version, meta } = await reviseEngineering(root, ideaId, opts.summary);
        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              version: version.version,
              parentVersion: version.parentVersion,
              codeHash: version.codeHash,
              currentVersion: meta.currentVersion,
            }),
          );
        } else {
          process.stdout.write(
            `${ideaId}: v${version.parentVersion} → v${version.version} (engineering)\n`,
          );
          process.stdout.write(`  summary: ${version.summary}\n`);
          process.stdout.write(`  codeHash: ${version.codeHash ?? '(no checkpoint yet)'}\n`);
        }
        return 0;
      }),
    );

  idea
    .command('branch')
    .description('scientific hypothesis change: new idea id linked to its parent idea')
    .argument('<parentIdeaId>', 'existing idea id')
    .argument('<newIdeaId>', 'new kebab-case idea id')
    .requiredOption('--from-card <file>', 'IdeaCard for the new idea (version 1)')
    .option(
      '--confirm',
      'guided-mode confirmation for the hypothesis change (Decision/Event recorded)',
    )
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (
          parentIdeaId: string,
          newIdeaId: string,
          opts: { fromCard: string; confirm?: boolean; json?: boolean },
        ) => {
          const root = await openRoot();
          if (parentIdeaId === newIdeaId) {
            throw new IdeaseekError(
              'INVALID_ARGUMENT',
              'branch target must differ from the parent',
            );
          }
          // Protected change: a new scientific hypothesis needs the mode's
          // approval BEFORE any workspace is created (no partial side effects).
          const mode = await getAutonomyMode(root);
          await assertEffectiveAutonomy(root, mode, 'change-hypothesis', {
            confirmed: opts.confirm,
          });

          const card = await readCardFile(opts.fromCard);
          const { meta } = await createWorkspace(root, {
            ideaId: newIdeaId,
            card,
            parentIdeaId,
            changeKind: 'scientific-branch',
          });

          // Branches always leave a Decision/Event (every mode — never silent).
          let decision: { seq: number } | null = null;
          {
            const { ProjectRuntime } = await import('../workflow/runtime.js');
            const runtime = await ProjectRuntime.open({ cwd: root });
            try {
              decision = await recordDecision(runtime.db, runtime.project.id, {
                action: 'change-hypothesis',
                target: `${parentIdeaId} → ${newIdeaId}`,
                mode,
                reason: 'scientific branch (new idea id)',
              });
            } finally {
              await runtime.close();
            }
          }

          if (opts.json) {
            process.stdout.write(
              jsonLine({
                ideaId: newIdeaId,
                parentIdeaId,
                status: meta.status,
                version: meta.currentVersion,
                decisionSeq: decision?.seq ?? null,
              }),
            );
          } else {
            process.stdout.write(
              `branched ${newIdeaId} from ${parentIdeaId} (scientific change, v1)\n`,
            );
            if (decision) process.stdout.write(`  decision recorded (event #${decision.seq})\n`);
            else process.stdout.write('  decision not recorded (no run exists yet)\n');
            process.stdout.write(`next: ideaseek idea show ${newIdeaId}\n`);
          }
          return 0;
        },
      ),
    );

  idea
    .command('set-status')
    .description('transition the idea lifecycle (PROPOSED → … → SUPPORTED/REJECTED)')
    .argument('<ideaId>', 'idea id')
    .argument('<status>', 'target lifecycle status')
    .option('--reason <text>', 'required for REJECTED')
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, status: string, opts: { reason?: string; json?: boolean }) => {
        const root = await openRoot();
        if (!(status in IDEA_TRANSITIONS)) {
          throw new IdeaseekError(
            'INVALID_ARGUMENT',
            `unknown status "${status}" (valid: ${Object.keys(IDEA_TRANSITIONS).join(', ')})`,
          );
        }
        const meta = await setIdeaStatus(root, ideaId, status as IdeaRunStatus, opts.reason);
        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              status: meta.status,
              statusReason: meta.statusReason,
              nextTransitions: IDEA_TRANSITIONS[meta.status],
            }),
          );
        } else {
          process.stdout.write(
            `${ideaId}: → ${meta.status}${meta.statusReason ? ` (${meta.statusReason})` : ''}\n`,
          );
          const next = IDEA_TRANSITIONS[meta.status];
          process.stdout.write(`  next: ${next.length > 0 ? next.join(' | ') : '(terminal)'}\n`);
        }
        return 0;
      }),
    );

  idea
    .command('checkpoint')
    .description('bind the current src/ content hash to the current idea version')
    .argument('<ideaId>', 'idea id')
    .requiredOption('--message <text>', 'what changed in this checkpoint')
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { message: string; json?: boolean }) => {
        const root = await openRoot();
        await assertEffectiveAutonomy(root, await getAutonomyMode(root), 'write-code');
        const result = await checkpointCode(root, ideaId, opts.message);
        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              version: result.version,
              codeHash: result.codeHash,
              changed: result.changed,
              message: result.message,
            }),
          );
        } else {
          process.stdout.write(
            `checkpoint ${ideaId} v${result.version}: ` +
              (result.changed
                ? `${result.codeHash ?? '(empty src/)'} recorded\n`
                : 'unchanged (idempotent)\n'),
          );
        }
        return 0;
      }),
    );

  idea
    .command('scaffold')
    .description(
      'write the Code Implementer starter skeleton (train/check_data/check_metrics/smoke/tests; never overwrites)',
    )
    .argument('<ideaId>', 'idea id')
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { json?: boolean }) => {
        const root = await openRoot();
        await assertEffectiveAutonomy(root, await getAutonomyMode(root), 'write-code');
        const result = await scaffoldIdea(root, ideaId);
        if (opts.json) {
          process.stdout.write(jsonLine({ ideaId, ...result }));
        } else {
          process.stdout.write(
            `scaffold ${ideaId}: ${result.created.length} file(s) created, ${result.skipped.length} kept\n`,
          );
          for (const file of result.created) process.stdout.write(`  + ${file}\n`);
          if (result.skipped.length > 0) {
            process.stdout.write(`  kept (existing): ${result.skipped.join(', ')}\n`);
          }
          process.stdout.write(`next: ideaseek idea check ${ideaId}\n`);
        }
        return 0;
      }),
    );

  idea
    .command('implement')
    .description(
      'generate the idea implementation from its IdeaCard, compile-check it, and write it into the workspace',
    )
    .argument('<ideaId>', 'idea id')
    .option('--data <path>', 'data path handed to the generated checks')
    .option('--force', 'replace existing files under src/', false)
    .option(
      '--rounds <n>',
      'bounded attempts; the ARIS repair budget is 2 patches then 2 clean rebuilds',
      (value) => Number(value),
      4,
    )
    .option(
      '--harness <kind>',
      'agent harness: fake | dsh (default: dsh when a key is configured, else fake with a warning)',
    )
    .option(
      '--no-tools',
      'reasoning-only fallback: return whole files instead of running a coding session, for when ' +
        'tool approvals cannot be answered at all',
    )
    .option(
      '--allow-tools <list>',
      'pre-grant capabilities for the coding session without an interactive approval ' +
        '(comma-separated; "shell" covers the runtime shell). Defaults to policy.agent_allow_tools, ' +
        'which is empty: a non-interactive implementation with no grant refuses to start rather ' +
        'than spending rounds on code it can never run',
      (value) =>
        value
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean),
    )
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (
          ideaId: string,
          opts: {
            data?: string;
            force?: boolean;
            harness?: string;
            rounds?: number;
            tools?: boolean;
            allowTools?: string[];
            json?: boolean;
          },
        ) => {
          const root = await openRoot();
          const shared = await import('./shared.js');
          const runtime = await (
            await import('../workflow/runtime.js')
          ).ProjectRuntime.open({
            cwd: root,
            harness: shared.buildHarness(shared.resolveHarnessKind(opts.harness)),
          });
          try {
            shared.assertConfigUsable(runtime.configLoad);
            await assertEffectiveAutonomy(root, await getAutonomyMode(root), 'write-code');
            const harness = runtime.harness;
            if (!harness || harness.kind === 'fake') {
              throw new IdeaseekError(
                'USER_INPUT_REQUIRED',
                `idea implement needs the real harness (currently ${harness?.kind ?? 'none'}); ` +
                  'configure a key with: ideaseek models setup',
              );
            }
            const { loadIdeaCard } = await import('../idea/workspace.js');
            const card = await loadIdeaCard(root, ideaId);
            if (!card) {
              throw new IdeaseekError(
                'FILE_NOT_FOUND',
                `no IdeaCard for ${ideaId} — run: ideaseek idea create ${ideaId} --from-card <file>`,
              );
            }
            let dataPath = opts.data ?? null;
            if (dataPath) {
              const { isAbsolute, resolve: resolvePath } = await import('node:path');
              const { stat } = await import('node:fs/promises');
              const absolute = isAbsolute(dataPath) ? dataPath : resolvePath(root, dataPath);
              if (!(await stat(absolute).catch(() => null))) {
                throw new IdeaseekError(
                  'FILE_NOT_FOUND',
                  `--data path does not exist: ${dataPath} (looked at ${absolute})`,
                );
              }
              dataPath = absolute;
            }
            // Whatever the platform already measured about the corpus goes into
            // the request: the generator otherwise invents column names, and the
            // first real run failed with "no numeric feature column among
            // ['image','domain','label']" on data the platform had profiled.
            const { describeProfiledCorpus } = await import('../knowledge/corpus-describe.js');
            const measuredData = await describeProfiledCorpus(root);
            // Default path is a tool-enabled DSH coding session scoped to the
            // idea workspace: the agent runs what it wrote, reads its own
            // traceback and fixes it, which is what a reasoning-only "return
            // the whole file as JSON" turn cannot do. The file-envelope loop
            // remains as the explicit fallback for when tools are declined.
            const { implementIdeaWithAgent } = await import('../idea/implement-agent.js');
            const agentMode = opts.tools !== false;
            const { implementIdeaWithRefine } = await import('../idea/implement.js');
            const runId =
              (await runtime.db.getLatestRun(runtime.project.id))?.runId ??
              `idea-implement-${ideaId}`;
            // Record the hop the ladder expects. `idea check` advances
            // IMPLEMENTING → SMOKE_TESTED and nothing else writes that first
            // transition, so an idea that went straight from the card to
            // implementation kept status PROPOSED while its code passed: the
            // first FDG agent run printed SMOKE_TESTED into a record that said
            // nothing had happened, and `idea admit` could not see it.
            const statusBefore = (await loadWorkspaceMeta(root, ideaId)).status;
            if (
              statusBefore === 'PROPOSED' ||
              statusBefore === 'NEEDS_REVISION' ||
              statusBefore === 'INVALID_RUN'
            ) {
              await setIdeaStatus(
                root,
                ideaId,
                'IMPLEMENTING',
                'implementation started by ideaseek idea implement',
              );
            }
            const markImplemented = async (
              report: Awaited<ReturnType<typeof runIdeaChecks>>,
            ): Promise<IdeaRunStatus> => {
              // The report is the artifact the next queue step reads
              // (experiments/check-report.json), and only `idea check` wrote it:
              // an idea implemented successfully by `idea implement` was then
              // refused by `idea experiment` with "has no passing check report",
              // i.e. the platform had run the gate and thrown the verdict away.
              await saveCheckReport(root, report);
              const current = (await loadWorkspaceMeta(root, ideaId)).status;
              return current === 'IMPLEMENTING'
                ? (
                    await setIdeaStatus(
                      root,
                      ideaId,
                      'SMOKE_TESTED',
                      'check ladder passed on implemented code',
                    )
                  ).status
                : current;
            };
            // The unit the locked protocol declares for each metric, handed to
            // whoever writes the code: an idea whose entry printed 0.1686 for a
            // metric declared in percent passed every check and was refused
            // only at analysis, after the experiment had been paid for.
            const { protocolMetricNames: metricNamesOf, readLockedProtocol } =
              await import('../experiment/protocol-source.js');
            const { askForApprovalOnce } = await import('../dsh/approval-channel.js');
            const implementContract = metricNamesOf((await readLockedProtocol(runtime)) ?? null);
            if (agentMode) {
              const agent = await implementIdeaWithAgent({
                projectRoot: root,
                ideaId,
                card,
                measuredData,
                dataPath,
                metricContract: implementContract,
                pipIndexUrl: runtime.config.runtime.pipIndexUrl,
                // The operator's grant for this turn: a flag wins, otherwise the
                // config default, which is empty by design.
                allowTools: opts.allowTools ?? runtime.config.policy.agentAllowTools,
                // Same convention as `ideaseek agent`, with one correction this
                // command needed: the absence of a terminal is not an
                // instruction to refuse. Deriving `deny` from it silently killed
                // the automation route (a real run with `--allow-tools shell`
                // still refused, because the TTY-derived deny outranked the
                // operator's grant). A grant IS a human decision, just one made
                // ahead of time instead of at a prompt, so it wins over the
                // inferred default — and only an explicit `--deny-tools` beats it.
                // The reasoning-only fallback the flag promises, kept honest:
                // `--no-tools` used to be accepted and then ignored, so the
                // command still opened a coding session and reported the agent's
                // own inability to execute. With the flag, the turn is refused
                // up front and the alternative named (see below).
                policy:
                  opts.tools === false
                    ? 'deny'
                    : process.stdin.isTTY === true ||
                        (opts.allowTools ?? runtime.config.policy.agentAllowTools).length > 0
                      ? 'interactive'
                      : 'deny',
                // The human channel itself: a TTY is only a surface if
                // something can ask over it. Without this wiring the command
                // claimed interactivity it did not have, and every tool call in
                // a real FDG implementation run was refused in silence.
                promptFn: (approval) =>
                  askForApprovalOnce({
                    toolName: approval.toolName,
                    reason: approval.reason ?? '',
                  }),
                onStep: (line) =>
                  process.stderr.write(`  · ${line}
`),
                onLog: (message) =>
                  process.stderr.write(`  · ${message}
`),
              });
              const status = agent.passed
                ? await markImplemented(agent.report!)
                : (await loadWorkspaceMeta(root, ideaId)).status;
              if (opts.json) {
                process.stdout.write(
                  jsonLine({
                    ideaId,
                    mode: 'agent',
                    passed: agent.passed,
                    status,
                    terminal: agent.terminal,
                    sessionId: agent.sessionId,
                    rounds: agent.rounds,
                    outcome: agent.report?.outcome ?? 'failed',
                  }),
                );
                return agent.passed ? 0 : 1;
              }
              process.stdout.write(
                `idea implement ${ideaId} (agent session ${agent.sessionId ?? 'none'}): ` +
                  `${agent.rounds.length} round(s) · ${agent.report?.outcome ?? 'failed'} · status ${status}
`,
              );
              for (const round of agent.rounds) {
                process.stdout.write(
                  `  round ${round.round}: ${round.outcome}` +
                    `${round.failing.length > 0 ? ` — ${round.failing.map((f) => f.phase).join(', ')} failing` : ''}
`,
                );
                if (round.authored.length > 0) {
                  process.stdout.write(
                    `    authored by this session: ${round.authored.join(', ')}
`,
                  );
                }
                if (round.agentReport) {
                  process.stdout.write(`    agent: ${round.agentReport.slice(0, 220)}
`);
                }
              }
              for (const phase of agent.report?.phases ?? []) {
                const mark = phase.skipped ? 'skip' : phase.ok ? 'ok  ' : 'FAIL';
                process.stdout.write(
                  `  ${mark} ${phase.phase.padEnd(11)} ${phase.durationMs}ms` +
                    `${phase.failureKind ? `  ${phase.failureKind}` : ''}` +
                    `${phase.summary && !phase.ok ? `  ${phase.summary.slice(0, 140)}` : ''}
`,
                );
              }
              if (agent.passed) {
                process.stdout.write(
                  `SMOKE_TESTED: the idea's implementation passes the ladder (bounded smoke, not a result)
`,
                );
                if (agent.unrecordedAtStart.length > 0) {
                  // The verdict stays; what is added is what it stands on. Code
                  // with no generation record was present before this session
                  // ran, so part of the pass may be inherited rather than
                  // produced — and a green ladder that hides that is how a
                  // project ends up believing it re-implemented something.
                  process.stdout.write(
                    `  caveat: ${agent.unrecordedAtStart.length} file(s) in src/ had no generation record and were kept as existing work: ${agent.unrecordedAtStart.slice(0, 6).join(', ')}${agent.unrecordedAtStart.length > 6 ? ', …' : ''}\n`,
                  );
                }
                process.stdout.write(
                  `next: ideaseek idea experiment ${ideaId} --scale smoke
`,
                );
                return 0;
              }
              process.stdout.write(
                agent.terminal
                  ? 'stopped: the agent turn left src/ unchanged or wrote nothing runnable, so ' +
                      'another round costs tokens and changes nothing\n' +
                      `  last session: ${agent.sessionId ?? 'none'}\n` +
                      `next: run it interactively where approvals can be answered: ideaseek idea implement ${ideaId}\n`
                  : `not yet passing: ${agent.report?.outcome ?? 'failed'}\n` +
                      `next: resume the session interactively, or: ideaseek idea check ${ideaId}\n`,
              );
              return 1;
            }
            const result = await implementIdeaWithRefine({
              harness,
              card,
              ideaId,
              projectRoot: root,
              dataPath,
              measuredData,
              metricContract: implementContract,
              pipIndexUrl: runtime.config.runtime.pipIndexUrl,
              runId,
              onRound: (round, detail) => {
                if (!opts.json) {
                  process.stderr.write(`round ${round}: ${detail}\n`);
                }
              },
            });
            const report = result.report;
            const passed = report.outcome === 'passed';
            const status = passed
              ? await markImplemented(report)
              : (await loadWorkspaceMeta(root, ideaId)).status;
            if (opts.json) {
              process.stdout.write(
                jsonLine({
                  ideaId,
                  status,
                  written: result.written,
                  kept: result.kept,
                  removed: result.removed,
                  notes: result.notes,
                  rounds: result.rounds,
                  patches: result.patches,
                  reimplements: result.reimplements,
                  stalled: result.stalled,
                  environmentBlocked: result.environmentBlocked,
                  attempts: result.attempts,
                  outcome: report.outcome,
                  failingPhases: report.phases
                    .filter((phase) => !phase.skipped && !phase.ok)
                    .map((phase) => ({
                      phase: phase.phase,
                      kind: phase.failureKind ?? 'failed',
                      summary: phase.summary ?? '',
                    })),
                }),
              );
              // 2 when the loop ran out of ideas without the checker agreeing:
              // the input (a workable implementation) is what is missing.
              return passed ? 0 : result.stalled ? 2 : 1;
            }
            process.stdout.write(
              `idea implement ${ideaId}: ${result.written.length} file(s) written, ` +
                `${result.kept.length} kept` +
                (result.removed.length > 0
                  ? `, ${result.removed.length} dropped with the replaced set`
                  : '') +
                ` · ${result.rounds} attempt(s): ${result.patches} patch, ${result.reimplements} clean rebuild\n`,
            );
            for (const file of result.written) process.stdout.write(`  + ${file}\n`);
            for (const file of result.removed) process.stdout.write(`  - ${file}\n`);
            if (result.notes) process.stdout.write(`  notes: ${result.notes}\n`);
            for (const phase of report.phases) {
              const mark = phase.skipped ? 'skip' : phase.ok ? 'ok  ' : 'FAIL';
              process.stdout.write(
                `  ${mark} ${phase.phase.padEnd(11)} ${phase.durationMs}ms` +
                  `${phase.failureKind ? `  ${phase.failureKind}` : ''}` +
                  `${phase.summary && !phase.ok ? `  ${phase.summary.slice(0, 140)}` : ''}\n`,
              );
            }
            if (passed) {
              process.stdout.write(
                `SMOKE_TESTED: the idea's implementation passes the ladder (bounded smoke, not a result)\n` +
                  `next: ideaseek idea experiment ${ideaId} --scale smoke\n`,
              );
              return 0;
            }
            if (result.environmentBlocked || result.planIsWrong) {
              // The agent said which layer is wrong and that more code will not
              // fix it. Quoting its reasoning and evidence is the point: a bare
              // "stopped" would hide the diagnosis the researcher needs.
              process.stdout.write(
                `stopped by diagnosis: ${
                  result.attempts[result.attempts.length - 1]?.detail ??
                  `${result.diagnosis?.layer ?? 'unknown'} layer`
                }\n` +
                  (result.planIsWrong
                    ? `next: revise the card or the protocol, then: ideaseek idea implement ${ideaId}\n`
                    : 'next: restore the blocked access, then: ideaseek idea implement ' +
                      ideaId +
                      '\n'),
              );
              return 2;
            }
            if (result.stalled) {
              process.stdout.write(
                'stopped: two clean rebuilds met the same verdict. Per the repair budget that ' +
                  'means the plan or the environment is wrong, not the code — this is what needs ' +
                  'a human, not another generation.\n' +
                  `  attempts: ${result.attempts
                    .map((attempt) => `r${attempt.round}/${attempt.mode}`)
                    .join(', ')}\n` +
                  `next: revisit the card's minimalExperiment or the host, then: ideaseek idea implement ${ideaId}\n`,
              );
              return 2;
            }
            process.stdout.write(
              `not yet passing: ${report.outcome}\n` + `next: ideaseek idea check ${ideaId}\n`,
            );
            return 1;
          } finally {
            await runtime.close();
          }
        },
      ),
    );

  idea
    .command('align-metrics')
    .description(
      "map the card's metric names onto the locked protocol's identifiers (agent judgement, " +
        'quoted evidence; --apply rewrites config/train.json)',
    )
    .argument('<ideaId>', 'idea id')
    .option('--apply', 'rewrite config/train.json metrics with the aligned identifiers')
    .option('--harness <kind>', 'harness backend (dsh by default)')
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (ideaId: string, opts: { apply?: boolean; harness?: string; json?: boolean }) => {
          const root = await openRoot();
          const shared = await import('./shared.js');
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({
            cwd: root,
            harness: shared.buildHarness(shared.resolveHarnessKind(opts.harness)),
          });
          try {
            const harness = runtime.harness;
            if (!harness || harness.kind === 'fake') {
              throw new IdeaseekError(
                'USER_INPUT_REQUIRED',
                `metric alignment needs the real harness (currently ${harness?.kind ?? 'none'}); ` +
                  'configure a key with: ideaseek models setup',
              );
            }
            const { loadIdeaCard } = await import('../idea/workspace.js');
            const card = await loadIdeaCard(root, ideaId);
            if (!card) {
              throw new IdeaseekError('FILE_NOT_FOUND', `no IdeaCard for ${ideaId}`);
            }
            const { readLockedProtocol, protocolMetricNames } =
              await import('../experiment/protocol-source.js');
            const protocol = await readLockedProtocol(runtime);
            const metricNames = protocolMetricNames(protocol ?? null);
            if (!protocol || metricNames.length === 0) {
              process.stdout.write(
                `align-metrics ${ideaId}: no locked protocol to align against\n` +
                  'next: ideaseek protocol propose, then: ideaseek protocol confirm\n',
              );
              return 2;
            }
            const align = await import('../idea/metric-align.js');
            const alignment = await align.alignIdeaMetrics({
              harness,
              card,
              protocol,
              ideaId,
              runId: `align-${ideaId}`,
            });
            if (!alignment) {
              process.stdout.write(
                `align-metrics ${ideaId}: the harness returned nothing usable\n` +
                  '  the platform will not invent a mapping to get past the metric guard; ' +
                  'fix the names by hand or re-lock the protocol\n' +
                  `next: ideaseek idea experiment ${ideaId} --scale smoke\n`,
              );
              return 1;
            }
            const path = await align.writeMetricAlignment(root, alignment);
            const declared = card.minimalExperiment.metrics;
            let applied: { before: string[]; after: string[]; path: string } | null = null;
            if (opts.apply) {
              const required = align.requiredPrimaryMetric(protocol);
              const acted = new Set(
                alignment.mappings
                  .filter((mapping) => mapping.confidence >= align.MIN_APPLIED_ALIGNMENT_CONFIDENCE)
                  .map((mapping) => mapping.protocolMetric),
              );
              if (required && !acted.has(required)) {
                // Renaming what remains would advertise a complete mapping while
                // the primary is still unproduced, so the apply is refused and
                // the gap is what gets reported. The gate is the protocol's own
                // first primary metric — the same one the experiment guard
                // requires — because a stricter gate blocks the command that is
                // the only route out of a config it just refused to rewrite.
                process.stdout.write(
                  `align-metrics ${ideaId}: not applied — the protocol's primary metric ` +
                    `${required} has no card metric behind it at confidence ` +
                    `${align.MIN_APPLIED_ALIGNMENT_CONFIDENCE} or above, so the experiment would ` +
                    'still fail to report the one number it has to be comparable on\n' +
                    `  mapping kept for review: ${path}\n` +
                    `next: revise the card (ideaseek idea revise ${ideaId}) or re-lock the protocol ` +
                    'deliberately, then: ideaseek idea align-metrics ' +
                    ideaId +
                    ' --apply\n',
                );
                return 2;
              }
              applied = await align.applyMetricAlignment({
                projectRoot: root,
                ideaId,
                declaredMetrics: declared,
                alignment,
              });
            }

            if (opts.json) {
              process.stdout.write(jsonLine({ ideaId, alignment, applied, reportPath: path }));
              return 0;
            }
            process.stdout.write(
              `align-metrics ${ideaId} against protocol ${protocol.protocolId ?? '(unknown)'}:\n`,
            );
            for (const mapping of alignment.mappings) {
              process.stdout.write(
                `  ${mapping.protocolMetric ? '→' : '·'} ${mapping.cardMetric.slice(0, 70)}\n` +
                  `     ${mapping.protocolMetric ?? 'no protocol metric'}\n` +
                  `     ${mapping.reasoning.slice(0, 220)}\n`,
              );
              for (const line of mapping.evidence.slice(0, 2)) {
                process.stdout.write(`     evidence: ${line.slice(0, 160)}\n`);
              }
            }
            if (alignment.unmeasuredProtocolMetrics.length > 0) {
              process.stdout.write(
                `  unmeasured protocol metric(s): ${alignment.unmeasuredProtocolMetrics.join(', ')}\n`,
              );
            }
            for (const weak of align.lowConfidenceMappings(alignment)) {
              // The agent's own doubt is the most useful line in this output, so
              // it is printed rather than silently dropped by the gate.
              process.stdout.write(
                `  not applied (confidence ${weak.confidence.toFixed(2)} < ` +
                  `${align.MIN_APPLIED_ALIGNMENT_CONFIDENCE}): ${weak.cardMetric.slice(0, 70)} ↛ ` +
                  `${weak.protocolMetric}\n     ${weak.reasoning.slice(0, 200)}\n`,
              );
            }
            process.stdout.write(`  summary: ${alignment.summary.slice(0, 400)}\n`);
            process.stdout.write(`  record: ${path}\n`);
            if (applied) {
              process.stdout.write(
                `  config metrics: [${applied.before.join(', ').slice(0, 160)}]\n` +
                  `             → [${applied.after.join(', ').slice(0, 160)}]\n` +
                  `next: ideaseek idea implement ${ideaId} (the code must emit these keys), ` +
                  'then: ideaseek idea check ' +
                  ideaId +
                  '\n',
              );
            } else {
              process.stdout.write(
                `next: review the mapping, then: ideaseek idea align-metrics ${ideaId} --apply\n`,
              );
            }
            return 0;
          } finally {
            await runtime.close();
          }
        },
      ),
    );

  idea
    .command('check')
    .description(
      'Code Implementer gate: static + unit tests + data/metrics interface + smoke micro-run',
    )
    .argument('<ideaId>', 'idea id')
    .option('--timeout <ms>', 'per-phase command timeout', (value) => Number(value), 60_000)
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { timeout: number; json?: boolean }) => {
        const root = await openRoot();
        if (!Number.isFinite(opts.timeout) || opts.timeout < 100) {
          throw new IdeaseekError('INVALID_ARGUMENT', '--timeout must be >= 100 ms');
        }
        const { ProjectRuntime } = await import('../workflow/runtime.js');
        const runtime = await ProjectRuntime.open({ cwd: root, recover: false });
        const { protocolMetricNames: namesOfCheck, readLockedProtocol: protocolForCheck } =
          await import('../experiment/protocol-source.js');
        const report = await runIdeaChecks(root, ideaId, {
          timeoutMs: opts.timeout,
          metricContract: namesOfCheck((await protocolForCheck(runtime)) ?? null),
          pipIndexUrl: runtime.config.runtime.pipIndexUrl,
        });
        const reportPath = await saveCheckReport(root, report);

        // Queue discipline: a full pass from IMPLEMENTING advances to
        // SMOKE_TESTED (plan §E.3). Failures keep the status — implementation
        // errors are fixed and re-checked, not treated as hypothesis failures.
        let status = (await loadWorkspaceMeta(root, ideaId)).status;
        if (report.outcome === 'passed' && status === 'IMPLEMENTING') {
          status = (await setIdeaStatus(root, ideaId, 'SMOKE_TESTED')).status;
        }

        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              outcome: report.outcome,
              status,
              version: report.version,
              codeHash: report.codeHash,
              reportPath,
              phases: report.phases.map((phase) => ({
                phase: phase.phase,
                ok: phase.ok,
                skipped: phase.skipped,
                failureKind: phase.failureKind ?? null,
                summary: phase.summary ?? null,
              })),
            }),
          );
        } else {
          process.stdout.write(
            `check ${ideaId} v${report.version}: ${report.outcome.toUpperCase()} (status=${status})\n`,
          );
          for (const phase of report.phases) {
            const mark = phase.skipped ? 'skip' : phase.ok ? 'ok  ' : 'FAIL';
            process.stdout.write(
              `  ${mark} ${phase.phase.padEnd(11)} ${phase.durationMs}ms` +
                `${phase.failureKind ? `  ${phase.failureKind}` : ''}` +
                `${phase.summary && !phase.ok ? `  ${phase.summary}` : ''}\n`,
            );
          }
          process.stdout.write(`  report: ${reportPath}\n`);
          // The session mode persists and gates the CLI too, so advice that
          // names a mutating command has to say when the current mode would
          // refuse it — otherwise following the product's own next step hits a
          // dead end with no indication why.
          const { readSessionMode } = await import('../session/mode.js');
          const analysisMode = (await readSessionMode(root)) === 'analysis';
          if (report.outcome === 'failed') {
            process.stdout.write(
              `next: fix the failing phase, then rerun: ideaseek idea check ${ideaId}\n`,
            );
          } else if (report.outcome === 'smoke-missing') {
            process.stdout.write(
              analysisMode
                ? `next: ideaseek mode research, then write src/smoke.py or run ideaseek idea scaffold ${ideaId}\n`
                : `next: write src/smoke.py (or ideaseek idea scaffold ${ideaId}) to reach SMOKE_TESTED\n`,
            );
          } else if (report.outcome === 'not-implemented') {
            process.stdout.write(
              analysisMode
                ? `next: ideaseek mode research, then: ideaseek idea scaffold ${ideaId}   ` +
                    `(analysis mode is read-only and refuses scaffold)\n`
                : `next: ideaseek idea scaffold ${ideaId}   (nothing under src/ yet, so nothing was checked)\n`,
            );
          } else if (report.outcome === 'scaffold-placeholder') {
            process.stdout.write(
              `next: implement the idea in ideas/${ideaId}/src/ (a coding turn: ideaseek agent ` +
                `"<task>", or edit the files), then: ideaseek idea check ${ideaId}\n` +
                '  why: the scaffold prints synthetic metric values — those are not results, and ' +
                'taking them to RUNNING would put template numbers into the record\n',
            );
          } else {
            // Advice has to come from the lifecycle graph, not from the ladder
            // result. Measured on FDG: a re-check of an idea already at
            // ANALYZING printed `set-status … RUNNING`, which the state machine
            // refuses with INVALID_STATE — the product's own next step was a
            // dead end. A passed re-check of a later-stage idea means "your fix
            // held", and the right move is the verdict step it was working on.
            const { IDEA_TRANSITIONS } = await import('../idea/workspace.js');
            if ((IDEA_TRANSITIONS[status] ?? []).includes('RUNNING')) {
              process.stdout.write(
                `next: ideaseek idea set-status ${ideaId} RUNNING   (experiments stay quick/standard)\n`,
              );
            } else {
              process.stdout.write(
                `  note: 实现再次通过校验；当前状态 ${status} 不回退到 SMOKE_TESTED，因此无需改状态\n`,
              );
              process.stdout.write(
                `next: ideaseek idea analyze ${ideaId}   (` +
                  `${status} 可记录的状态转移：${(IDEA_TRANSITIONS[status] ?? []).join(', ') || '无'})\n`,
              );
            }
          }
        }
        // 2 = the input is missing, not that a task failed: an empty src, or a
        // scaffold that only prints template numbers, says nothing about the
        // idea's quality and invites someone to debug code that is not there.
        if (report.outcome === 'not-implemented' || report.outcome === 'scaffold-placeholder') {
          return 2;
        }
        return report.outcome === 'failed' ? 1 : 0;
      }),
    );

  idea
    .command('experiment')
    .description(
      'run a bounded smoke/quick experiment and record unified ExperimentSpec/RunResult (requires passing check)',
    )
    .argument('<ideaId>', 'idea id')
    .option('--scale <scale>', 'smoke | quick (never full training)', 'smoke')
    .option('--timeout <ms>', 'run timeout', (value) => Number(value), 120_000)
    .option('--resume', 'resume from the last compatible checkpoint (task-level recovery refuses)')
    .option(
      '--waive-novelty <reason>',
      'proceed despite a current ABANDON novelty verdict (records a Decision/Event)',
    )
    .option(
      '--waive-review <reason>',
      'proceed despite a current failing independent review (records a Decision/Event)',
    )
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (
          ideaId: string,
          opts: {
            scale: string;
            timeout: number;
            resume?: boolean;
            waiveNovelty?: string;
            waiveReview?: string;
            json?: boolean;
          },
        ) => {
          const root = await openRoot();
          if (opts.scale !== 'smoke' && opts.scale !== 'quick') {
            throw new IdeaseekError('INVALID_ARGUMENT', '--scale must be smoke | quick');
          }
          if (!Number.isFinite(opts.timeout) || opts.timeout < 100) {
            throw new IdeaseekError('INVALID_ARGUMENT', '--timeout must be >= 100 ms');
          }
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({ cwd: root });
          try {
            await assertEffectiveAutonomy(
              root,
              runtime.config.policy.autonomyMode,
              'start-experiment',
            );

            // Audited novelty/review waivers: record the Decision BEFORE
            // running so any gate bypass is visible in the event trail.
            let waiverSeq: number | null = null;
            if (opts.waiveNovelty || opts.waiveReview) {
              const { readNoveltyReport } = await import('../idea/novelty.js');
              const { readLatestIdeaReview, isIdeaReviewPassing } =
                await import('../idea/gates.js');
              const { loadWorkspaceMeta } = await import('../idea/workspace.js');
              const metaW = await loadWorkspaceMeta(root, ideaId);
              const run = await runtime.db.getLatestRun(runtime.project.id);
              const report = opts.waiveNovelty ? await readNoveltyReport(root, ideaId) : null;
              if (
                run &&
                report &&
                report.cardVersion === metaW.currentVersion &&
                report.verdict === 'ABANDON'
              ) {
                const event = await runtime.db.appendEvent({
                  runId: run.runId,
                  phase: 'DECISION',
                  objectId: ideaId,
                  role: 'user',
                  eventType: 'decision',
                  summary: `novelty-waived: ${ideaId} ABANDON (score ${report.score}) — ${opts.waiveNovelty}`,
                  status: 'confirmed',
                });
                waiverSeq = event.seq;
              }
              const review = opts.waiveReview ? await readLatestIdeaReview(root, ideaId) : null;
              if (
                run &&
                review &&
                review.target.cardVersion === metaW.currentVersion &&
                !isIdeaReviewPassing(review)
              ) {
                const event = await runtime.db.appendEvent({
                  runId: run.runId,
                  phase: 'DECISION',
                  objectId: ideaId,
                  role: 'user',
                  eventType: 'decision',
                  summary:
                    `review-waived: ${ideaId} v${review.version} ${review.verdict} ` +
                    `(score ${review.score}) — ${opts.waiveReview}`,
                  status: 'confirmed',
                });
                waiverSeq = event.seq;
              }
            }

            const outcome = await runIdeaExperiment(
              root,
              ideaId,
              {
                scale: opts.scale as IdeaScale,
                timeoutMs: opts.timeout,
                resume: opts.resume,
                waiveNovelty: opts.waiveNovelty,
                waiveReview: opts.waiveReview,
                onProgress: await makeIdeaProgressRecorder(runtime, ideaId),
              },
              runtime,
              runtime.db,
            );
            if (opts.json) {
              process.stdout.write(
                jsonLine({
                  ideaId,
                  specId: outcome.specId,
                  version: outcome.version,
                  attempt: outcome.attempt,
                  scale: opts.scale,
                  alreadyRecorded: outcome.alreadyRecorded,
                  resultStatus: outcome.resultStatus,
                  metrics: outcome.metrics,
                  failure: outcome.failure,
                  statusAfter: outcome.statusAfter,
                  noveltyDegraded: outcome.noveltyDegraded ?? false,
                  waiverSeq,
                }),
              );
            } else if (outcome.alreadyRecorded) {
              process.stdout.write(
                `experiment ${outcome.specId} v${outcome.version}: already recorded (idempotent)\n`,
              );
            } else if (outcome.resultStatus === 'succeeded') {
              process.stdout.write(
                `experiment ${outcome.specId} v${outcome.version}: SUCCEEDED → ${outcome.statusAfter}\n`,
              );
              for (const metric of outcome.metrics) {
                process.stdout.write(`  ${metric.name} = ${metric.value}\n`);
              }
            } else {
              process.stdout.write(
                `experiment ${outcome.specId} v${outcome.version}: FAILED ` +
                  `(${outcome.failure?.category}: ${outcome.failure?.summary ?? ''}) → ${outcome.statusAfter}\n`,
              );
              process.stdout.write(
                `next: fix and re-check, then walk back: ideaseek idea set-status ${ideaId} NEEDS_REVISION\n`,
              );
            }
            if (waiverSeq !== null && !opts.json) {
              const parts = [
                opts.waiveNovelty ? `novelty ABANDON waived: ${opts.waiveNovelty}` : null,
                opts.waiveReview ? `failing review waived: ${opts.waiveReview}` : null,
              ].filter(Boolean);
              process.stdout.write(`${parts.join(' · ')} (decision event #${waiverSeq})\n`);
            }
            if (!outcome.alreadyRecorded) {
              const expMode = parseAutonomyMode(runtime.config.policy.autonomyMode);
              const expCheck = checkAutonomy(expMode, 'start-experiment');
              if (expCheck.needsDecision) {
                const decision = await recordDecision(runtime.db, runtime.project.id, {
                  action: 'start-experiment',
                  target: `${ideaId} ${opts.scale}`,
                  mode: expMode,
                });
                if (decision && !opts.json) {
                  process.stdout.write(`  decision recorded (event #${decision.seq})\n`);
                }
              }
            }
            if (outcome.noveltyDegraded) {
              process.stderr.write(
                `warning: novelty prior-art degraded (local index only, no web tools) — ` +
                  `refresh when web access exists: ideaseek idea novelty ${ideaId} --force\n`,
              );
            }
            return outcome.exitCode;
          } finally {
            await runtime.close();
          }
        },
      ),
    );

  idea
    .command('run-ready')
    .description(
      'admit all SMOKE_TESTED ideas through the capacity planner and run their experiments in parallel',
    )
    .option('--scale <scale>', 'smoke | quick (never full training)', 'smoke')
    .option('--timeout <ms>', 'per-idea run timeout', (value) => Number(value), 120_000)
    .option('--json', 'machine-readable output')
    .action(
      action(async (opts: { scale: string; timeout: number; json?: boolean }) => {
        const root = await openRoot();
        if (opts.scale !== 'smoke' && opts.scale !== 'quick') {
          throw new IdeaseekError('INVALID_ARGUMENT', '--scale must be smoke | quick');
        }
        if (!Number.isFinite(opts.timeout) || opts.timeout < 100) {
          throw new IdeaseekError('INVALID_ARGUMENT', '--timeout must be >= 100 ms');
        }
        const { ProjectRuntime } = await import('../workflow/runtime.js');
        const runtime = await ProjectRuntime.open({ cwd: root });
        try {
          await assertEffectiveAutonomy(
            root,
            runtime.config.policy.autonomyMode,
            'start-experiment',
          );
          const result = await runReadyExperiments(
            root,
            {
              scale: opts.scale as IdeaScale,
              timeoutMs: opts.timeout,
              maxParallelIdeas: runtime.config.resources.maxParallelIdeas,
            },
            runtime,
            runtime.db,
          );
          if (opts.json) {
            process.stdout.write(
              jsonLine({
                scale: opts.scale,
                admitted: result.admitted,
                queued: result.queued,
                constraints: result.constraints,
                allOk: result.allOk,
                outcomes: result.outcomes.map((entry) => ({
                  ideaId: entry.ideaId,
                  ok: entry.ok,
                  error: entry.error ?? null,
                  resultStatus: entry.outcome?.resultStatus ?? null,
                  alreadyRecorded: entry.outcome?.alreadyRecorded ?? false,
                  metrics: entry.outcome?.metrics ?? [],
                  statusAfter: entry.outcome?.statusAfter ?? null,
                })),
              }),
            );
          } else {
            if (result.admitted.length === 0 && result.queued.length === 0) {
              process.stdout.write('run-ready: no SMOKE_TESTED ideas waiting\n');
              // "nothing waiting" is only useful if it says what is waiting
              // instead. The ideas in this project had already been run one at a
              // time and moved on to ANALYZING, so the parallel path printed a
              // dead end with no next command and looked like a broken feature.
              const { listWorkspaces } = await import('../idea/workspace.js');
              const where = new Map<string, string[]>();
              for (const meta of await listWorkspaces(root)) {
                const bucket = where.get(meta.status) ?? [];
                bucket.push(meta.ideaId);
                where.set(meta.status, bucket);
              }
              const nextFor: Record<string, string> = {
                IMPLEMENTING: 'ideaseek idea check',
                SMOKE_TESTED: 'ideaseek idea run-ready',
                RUNNING: 'ideaseek status',
                ANALYZING: 'ideaseek idea analyze',
                NEEDS_REVISION: 'ideaseek idea implement',
                INVALID_RUN: 'ideaseek idea implement',
                SUPPORTED: 'ideaseek idea handoff',
                REJECTED: 'ideaseek ideate',
                PROPOSED: 'ideaseek idea implement',
              };
              for (const [status, ids] of [...where].sort()) {
                process.stdout.write(
                  `  ${status}: ${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ` (+${ids.length - 3})` : ''}\n` +
                    `     next: ${nextFor[status] ?? 'ideaseek idea show'}\n`,
                );
              }
              if (where.size === 0) {
                process.stdout.write('  none: ideaseek ideate --round new\n');
              }
            } else {
              process.stdout.write(
                `run-ready: ${result.admitted.length} admitted · ${result.queued.length} queued` +
                  `${result.constraints.length > 0 ? ` (${result.constraints.join(' · ')})` : ''}\n`,
              );
            }
            for (const entry of result.outcomes) {
              if (entry.error) {
                process.stdout.write(`  FAIL ${entry.ideaId}  ${entry.error}\n`);
              } else {
                const outcome = entry.outcome!;
                process.stdout.write(
                  `  ${entry.ok ? 'ok  ' : 'FAIL'} ${outcome.specId} v${outcome.version}  ` +
                    `${outcome.alreadyRecorded ? 'already recorded' : outcome.resultStatus}` +
                    `${outcome.failure ? ` (${outcome.failure.category}: ${outcome.failure.summary})` : ''}` +
                    `${outcome.noveltyDegraded ? '  [novelty degraded]' : ''}\n`,
                );
                for (const metric of outcome.metrics) {
                  process.stdout.write(`        ${metric.name} = ${metric.value}\n`);
                }
              }
            }
            for (const entry of result.queued) {
              process.stdout.write(`  WAIT ${entry.ideaId}  ${entry.reason}\n`);
            }
            if (result.admitted.length > 0 && result.allOk) {
              process.stdout.write('next: ideaseek idea list   (results await analysis)\n');
            }
          }
          if (result.admitted.length > 0) {
            const rrMode = parseAutonomyMode(runtime.config.policy.autonomyMode);
            const rrCheck = checkAutonomy(rrMode, 'start-experiment');
            if (rrCheck.needsDecision) {
              const decision = await recordDecision(runtime.db, runtime.project.id, {
                action: 'start-experiment',
                target: `run-ready(${result.admitted.join(',')}) ${opts.scale}`,
                mode: rrMode,
              });
              if (decision && !opts.json) {
                process.stdout.write(`  decision recorded (event #${decision.seq})\n`);
              }
            }
          }
          return result.allOk ? 0 : 1;
        } finally {
          await runtime.close();
        }
      }),
    );

  idea
    .command('ablate')
    .description(
      'run the mechanism-chain ablation matrix (each ablation bound to idea version + spec + code hash)',
    )
    .argument('<ideaId>', 'idea id')
    .option('--scale <scale>', 'smoke | quick', 'smoke')
    .option('--timeout <ms>', 'per-ablation timeout', (value) => Number(value), 120_000)
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { scale: string; timeout: number; json?: boolean }) => {
        const root = await openRoot();
        if (opts.scale !== 'smoke' && opts.scale !== 'quick') {
          throw new IdeaseekError('INVALID_ARGUMENT', '--scale must be smoke | quick');
        }
        const { ProjectRuntime } = await import('../workflow/runtime.js');
        const runtime = await ProjectRuntime.open({ cwd: root });
        try {
          await assertEffectiveAutonomy(
            root,
            runtime.config.policy.autonomyMode,
            'start-experiment',
          );
          const result = await runAblations(
            root,
            ideaId,
            { scale: opts.scale as IdeaScale, timeoutMs: opts.timeout },
            runtime,
            runtime.db,
          );
          if (opts.json) {
            process.stdout.write(jsonLine(result));
          } else {
            process.stdout.write(
              `ablate ${ideaId} v${result.ideaVersion}: ${result.entries.length} entr(ies) · ` +
                `${result.allOk ? 'all ok' : 'some failed'}\n`,
            );
            for (const entry of result.entries) {
              process.stdout.write(
                `  ${entry.exitCode === 0 ? 'ok  ' : 'FAIL'} ${entry.specId} v${entry.version}  ` +
                  `${entry.alreadyRecorded ? 'already recorded' : entry.resultStatus}` +
                  `${entry.failure ? ` (${entry.failure.category})` : ''}  ${entry.label}\n`,
              );
              for (const metric of entry.metrics) {
                process.stdout.write(`        ${metric.name} = ${metric.value}\n`);
              }
            }
            if (result.plan) {
              process.stdout.write(
                `ablation plan (ARIS, ${result.plan.matched} matched): ${result.plan.coverageAssessment}\n`,
              );
              if (result.plan.deferred.length > 0) {
                process.stdout.write(
                  `  deferred (scaffold cannot run): ${result.plan.deferred
                    .map((entry) => entry.name)
                    .join(', ')}\n`,
                );
              }
              if (result.plan.unmatchedTargets.length > 0) {
                process.stdout.write(
                  `  coverage gap (plan target without derived ablation): ${result.plan.unmatchedTargets.join(', ')}\n`,
                );
              }
            }
            if (result.allOk) {
              process.stdout.write(`next: ideaseek idea analyze ${ideaId}\n`);
            }
          }
          if (result.entries.some((entry) => !entry.alreadyRecorded)) {
            const abMode = parseAutonomyMode(runtime.config.policy.autonomyMode);
            const abCheck = checkAutonomy(abMode, 'start-experiment');
            if (abCheck.needsDecision) {
              const decision = await recordDecision(runtime.db, runtime.project.id, {
                action: 'start-experiment',
                target: `ablate ${ideaId}`,
                mode: abMode,
              });
              if (decision && !opts.json) {
                process.stdout.write(`  decision recorded (event #${decision.seq})\n`);
              }
            }
          }
          return result.allOk ? 0 : 1;
        } finally {
          await runtime.close();
        }
      }),
    );

  idea
    .command('analyze')
    .description(
      'Result Analyst: verdict from baselines + main run + ablations + coverage (crash ≠ hypothesis failure)',
    )
    .argument('<ideaId>', 'idea id')
    .option('--harness <kind>', 'harness backend for the comparability review (dsh by default)')
    .option(
      '--force-directions',
      're-ask the direction audit even when this exact protocol was already audited',
      false,
    )
    .option(
      '--waive-zero-variance',
      'acknowledge identical metric values under declared seeds (records a Decision; use only when the pipeline is genuinely deterministic)',
      false,
    )
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (
          ideaId: string,
          opts: {
            harness?: string;
            json?: boolean;
            forceDirections?: boolean;
            waiveZeroVariance?: boolean;
          },
        ) => {
          const root = await openRoot();
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({
            cwd: root,
            harness: (await import('./shared.js')).buildHarness(
              (await import('./shared.js')).resolveHarnessKind(opts.harness),
            ),
          });
          try {
            // The protocol's declared metric names go in with the input, so the
            // deterministic unit guard has something to check against rather than
            // relying on the agent review alone. Read before the ladder runs.
            const { protocolMetricNames, readLockedProtocol } =
              await import('../experiment/protocol-source.js');
            const declaredProtocol = await readLockedProtocol(runtime);
            const declaredMetricNames = protocolMetricNames(declaredProtocol ?? null);
            const declaredMetrics = declaredProtocol
              ? [...declaredProtocol.primaryMetrics, ...declaredProtocol.secondaryMetrics]
              : [];
            const { analysis, paths } = await runAnalysis(
              root,
              ideaId,
              runtime.db,
              declaredMetricNames,
              declaredMetrics,
              { zeroVarianceWaived: opts.waiveZeroVariance === true },
            );
            if (opts.waiveZeroVariance === true && analysis.evidenceTier?.zeroVariance) {
              // The waiver is an audited decision, not a silent flag flip.
              const { parseAutonomyMode, recordDecision } = await import('../workflow/autonomy.js');
              const autonomy = parseAutonomyMode(runtime.config.policy.autonomyMode);
              await recordDecision(runtime.db, runtime.project.id, {
                action: 'waive-zero-variance',
                target: ideaId,
                mode: autonomy,
                reason:
                  'zero variance acknowledged via --waive-zero-variance: identical metric values under declared seeds accepted as deterministic-pipeline behaviour',
              });
            }

            // Evidence-strength judgment (owner ruling④): set-status
            // SUPPORTED requires this artifact, so the Result Analyst records
            // it whenever a harness exists — fake included, so deterministic
            // fixtures get a deterministic judgment too.
            if (runtime.harness) {
              const strength = await import('../idea/evidence-strength.js');
              const strengthRequest = strength.buildEvidenceStrengthRequest(
                JSON.stringify(analysis, null, 2),
              );
              try {
                const strengthResult = await runtime.harness.runTask({
                  runId: 'idea-evidence-strength',
                  taskId: `evidence-strength-${ideaId}`,
                  profile: 'demo',
                  instruction: strengthRequest.instruction,
                  inputs: [
                    { kind: 'text', name: 'analysis', content: strengthRequest.instruction },
                  ],
                  outputSchema: strengthRequest.outputSchema,
                  budget: { timeoutMs: 120_000, maxOutputTokens: 2_500 },
                  idempotencyKey: strengthRequest.idempotencyKey,
                });
                const parsedStrength = strength.parseEvidenceStrengthOutput(strengthResult.output);
                await strength.writeEvidenceStrength(
                  root,
                  ideaId,
                  parsedStrength,
                  strengthRequest.idempotencyKey,
                  Date.now(),
                );
              } catch (error) {
                // Degrade honestly: no artifact → set-status refuses with the
                // rerun command; never fabricate a judgment.
                process.stderr.write(
                  `  · evidence-strength judgment unavailable: ${(error as Error).message.slice(0, 160)}\n`,
                );
              }
            }

            // The comparability of the numbers is a judgement, so it is asked of
            // an agent working from the vendored ARIS analyze-results skill; the
            // deterministic ladder above owns the facts (values, coverage, which
            // runs crashed). Without this the platform wrote
            // "does not beat best baseline (fedavg=18.75)" against a 0-1 metric
            // and recorded a hypothesis as having lost an arithmetic contest.
            // Set when the direction audit contradicts the protocol's own metric
            // definitions: no comparative conclusion may be issued this round.
            let directionBlocked = false;
            let review: ComparativeVerdict | null = null;
            let reviewNote = '';
            let directionNote = '';
            // Set when a model-backed check could not run at all (harness down, quota, network).
            let agentUnavailable: string | null = null;
            const harness = runtime.harness;
            const comparableFacts = analysis.baselineComparison.filter(
              (entry) => entry.baselineValue !== null && entry.ideaValue !== null,
            );
            if (harness && harness.kind !== 'fake' && comparableFacts.length > 0) {
              const { readLockedProtocol, protocolMetricNames } =
                await import('../experiment/protocol-source.js');
              const protocol = await readLockedProtocol(runtime);
              const primaryName = protocolMetricNames(protocol ?? null)[0] ?? '';
              if (primaryName) {
                // Direction first: a metric whose declared direction contradicts
                // its own definition makes every comparison meaningless, whatever
                // the units turn out to be. On this protocol every metric —
                // including a principal-angle mismatch where 79 degrees is
                // near-orthogonal — was declared "higher", so the ladder was
                // reading a worsening as an improvement before any agent spoke.
                const directions = await import('../experiment/direction-audit.js');
                // Best effort by construction. The deterministic ladder above has
                // already produced the verdict, and a harness that cannot start
                // must not take the facts down with it: on FDG a DSH handshake
                // timeout made `idea analyze` print a stack trace and no numbers
                // at all, which is the worst behaviour for the one command a
                // researcher runs when the model is unavailable.
                // Reuse the audit for this exact protocol unless --force asks for
                // a new one. The same locked protocol produced contradictory
                // verdicts on successive FDG runs — one flagged
                // `number_of_prototypes`, the next called all eight consistent —
                // and a conclusion that decides whether a comparison may be
                // published cannot be allowed to depend on which sample of the
                // model answered. Judgement is still the agent's; what the
                // platform fixes is that it is asked once per protocol.
                let directionAudit: Awaited<ReturnType<typeof directions.auditMetricDirections>> =
                  null;
                let directionCacheNote = '';
                const cached = opts.forceDirections
                  ? null
                  : await directions.readDirectionAudit(root, protocol!).catch(() => null);
                if (cached) {
                  directionAudit = cached.audit;
                  directionCacheNote =
                    ` (reused from the audit of ${new Date(cached.auditedAt).toISOString().slice(0, 10)}; ` +
                    '--force-directions re-asks)';
                } else {
                  directionAudit = await directions
                    .auditMetricDirections({
                      harness,
                      protocol: protocol!,
                      runId: `directions-${ideaId}`,
                    })
                    .catch((error: unknown) => {
                      agentUnavailable = redactSecrets((error as Error).message).slice(0, 160);
                      return null;
                    });
                  if (directionAudit) {
                    await directions
                      .writeDirectionAudit(root, protocol!, directionAudit)
                      .catch(() => undefined);
                  }
                }
                if (!directionAudit && agentUnavailable) {
                  directionNote =
                    'direction audit not performed: the harness could not answer (' +
                    agentUnavailable +
                    '), so declared metric directions are unverified this run';
                }
                if (directionAudit) {
                  // A verification that passes or fails quietly is worse than no
                  // verification: the first FDG run of this audit flagged the two
                  // error-like secondaries and correctly left the primary alone,
                  // printed nothing, and so looked like it had not run at all.
                  directionNote =
                    directionAudit.inconsistent.length > 0
                      ? `direction audit (agent)${directionCacheNote}: ${directionAudit.inconsistent.length} metric(s) ` +
                        `contradict their own definitions — ${directionAudit.inconsistent.slice(0, 4).join(', ')}` +
                        `${directionAudit.inconsistent.length > 4 ? ' …' : ''}`
                      : `direction audit (agent): all ${directionAudit.findings.length} declared direction(s) consistent with their definitions`;
                } else {
                  directionNote =
                    'direction audit unavailable (no usable answer): declared directions are unverified, ' +
                    'so any error-like metric may be read backwards by the comparisons below';
                }
                if (directionAudit && directionAudit.inconsistent.length > 0) {
                  analysis.nextSteps.unshift(
                    `fix the metric directions before drawing mechanism conclusions: ` +
                      `ideaseek protocol propose then ideaseek confirm (${directionAudit.summary.slice(0, 200)})`,
                  );
                }
                if (directionAudit && directions.directionIsFlagged(directionAudit, primaryName)) {
                  const finding = directionAudit.findings.find(
                    (entry) =>
                      entry.metric === primaryName ||
                      directions.directionIsFlagged(directionAudit, entry.metric),
                  );
                  analysis.verdict = 'inconclusive';
                  analysis.failureClass = 'metric';
                  analysis.reasons.unshift(
                    `direction audit (agent): "${(finding?.metric ?? primaryName).slice(0, 90)}" is declared ` +
                      `${finding?.declared ?? 'unknown'} but the definition says otherwise` +
                      `${finding?.expected && finding.expected !== 'unknown' ? ` (should be ${finding.expected})` : ''}: ` +
                      `${finding?.reasoning ?? ''}` +
                      `${finding?.evidence?.[0] ? ` — evidence: ${finding.evidence[0]}` : ''}`,
                  );
                  analysis.nextSteps.unshift(
                    directionAudit.inconsistent.length > 1
                      ? `re-lock the protocol with corrected directions; flagged metrics: ${directionAudit.inconsistent.join(', ')}`
                      : 're-lock the protocol with the corrected direction: ideaseek protocol propose then ideaseek confirm',
                  );
                  // Not a return: the headline verdict and the coverage facts are
                  // exactly what the reader must see, and hiding the report to
                  // show the audit would lose the evidence that motivated it. The
                  // comparability call is skipped instead — with a wrong direction
                  // there is nothing for it to compare.
                  directionBlocked = true;
                }
                const agent = await import('../idea/analysis-agent.js');
                review = directionBlocked
                  ? null
                  : await agent
                      .compareWithAgent({
                        harness,
                        ideaId,
                        runId: `analyze-${ideaId}`,
                        protocolText: [
                          `protocol ${protocol?.protocolId ?? '(unknown)'}`,
                          `primary metric: ${primaryName}`,
                          `secondary metrics: ${
                            protocolMetricNames(protocol ?? null)
                              .slice(1)
                              .join(', ') || '(none)'
                          }`,
                          `split rules: ${(protocol?.splitRules ?? []).join('; ') || '(none recorded)'}`,
                        ].join('\n'),
                        coverageText: agent.buildCoverageText(analysis),
                        facts: comparableFacts.flatMap((entry) => [
                          {
                            source: 'idea-main',
                            metric: primaryName,
                            value: entry.ideaValue as number,
                            scale: entry.scale ?? null,
                            provenance: `idea main run, delta=${entry.delta ?? 'n/a'}`,
                          },
                          {
                            source: entry.methodId,
                            metric: primaryName,
                            value: entry.baselineValue as number,
                            scale: entry.scale ?? null,
                            provenance: 'recorded baseline result',
                          },
                        ]),
                      })
                      .catch((error: unknown) => {
                        agentUnavailable = redactSecrets((error as Error).message).slice(0, 160);
                        return null;
                      });
              }
            }
            // Silence here would be the worst outcome: a REJECTED verdict printed
            // as if it had been independently checked. Every path that does not
            // produce a review says so, with the command that would change it.
            if (comparableFacts.length > 0) {
              if (agentUnavailable) {
                reviewNote =
                  `agent checks unavailable (${agentUnavailable}) — the verdict above is the ` +
                  'platform arithmetic only and has not been reviewed for comparability';
              } else if (directionBlocked) {
                reviewNote =
                  'comparability not reviewed: the direction audit contradicts the protocol metric ' +
                  'definitions, so no comparative conclusion is issued this run';
              } else if (!harness || harness.kind === 'fake') {
                reviewNote =
                  'comparability NOT reviewed: no real harness configured, so the verdict above is the ' +
                  'platform arithmetic alone (run: ideaseek models setup, or --harness dsh)';
              } else if (!review) {
                reviewNote =
                  'comparability review discarded: the agent answer was unparseable, quoted no evidence, ' +
                  `or cited a value that is not in the records — the verdict above was not independently checked`;
              }
            }
            if (review) {
              if (!review.comparable && review.verdict === 'rejected') {
                review.verdict = 'inconclusive';
              }
              // Snapshot before anything is overwritten: after the assignment
              // below, `analysis.verdict` no longer holds the ladder's conclusion,
              // and a field named `deterministic` that carries the adopted one is
              // worse than no field — it misfiles the provenance of a verdict.
              const deterministic = {
                verdict: analysis.verdict,
                failureClass: analysis.failureClass,
              };
              if (analysis.verdict !== 'invalid-run' && review.verdict !== 'invalid-run') {
                // The agent owns the comparative conclusion; the code keeps the
                // one boundary no model may cross — a crashed or metric-less run
                // is decided above and never argued with. Ignoring a returned
                // verdict was itself the bug: on this idea the ladder said
                // REJECTED, the skill-backed review said INCONCLUSIVE (a percent
                // against a fraction is not a contest), and printing the ladder's
                // word anyway would have recorded a lost hypothesis that was
                // never actually tested.
                analysis.deterministicVerdict = deterministic.verdict;
                analysis.deterministicFailureClass = deterministic.failureClass;
                analysis.reviewAdopted = {
                  confidence: review.confidence,
                  comparable: review.comparable,
                };
                analysis.verdict = review.verdict;
                analysis.failureClass = review.comparable
                  ? review.verdict === 'supported'
                    ? 'none'
                    : review.verdict === 'rejected'
                      ? 'effect-insufficient'
                      : 'unknown'
                  : 'metric';
                analysis.reasons.unshift(
                  `comparability review (ARIS analyze-results, confidence ` +
                    `${review.confidence.toFixed(2)}): ${review.comparable ? 'comparable' : 'NOT comparable'} ` +
                    `— ${review.unitAssessment}`,
                );
                if (review.recommendedNext) analysis.nextSteps.unshift(review.recommendedNext);
              }
              const { writeFile } = await import('node:fs/promises');
              await writeFile(
                paths[paths.length - 1]!.replace('analysis.json', 'analysis-agent-review.json'),
                `${JSON.stringify(
                  {
                    ideaId,
                    review,
                    deterministic: deterministic.verdict,
                    deterministicFailureClass: deterministic.failureClass,
                    adopted: analysis.verdict,
                  },
                  null,
                  2,
                )}\n`,
                'utf8',
              ).catch(() => undefined);
              if (analysis.verdict !== deterministic.verdict) {
                // Persist what the command actually concluded. The file is what
                // `idea handoff`, `full plan` and the paper chain read, so leaving
                // the superseded ladder verdict on disk meant the platform kept
                // acting on a conclusion it had just publicly revised — on FDG that
                // stale word was the stated reason handoff was unavailable.
                const { persistAnalysis } = await import('../idea/analyze.js');
                await persistAnalysis(root, analysis).catch(() => undefined);
              }
            }
            if (opts.json) {
              process.stdout.write(jsonLine({ analysis, paths, review, reviewNote }));
              return 0;
            }
            // The one verdict the platform records by itself, and only when the
            // idea is parked in a state that can legally leave it. A research
            // verdict (SUPPORTED/REJECTED) still belongs to the researcher; an
            // invalid run is an engineering fact the deterministic ladder proved,
            // and leaving it unrecorded is what made the documented repair route
            // (INVALID_RUN → IMPLEMENTING) unreachable.
            // State tracking before verdicts: analysing recorded results means
            // experiments happened, and an idea parked at SMOKE_TESTED or RUNNING
            // while its analysis completes leaves the record describing a phase
            // the pipeline already left. Both edges are legal in the lifecycle
            // graph, and neither is a scientific judgement: RUNNING and ANALYZING
            // name what the platform is doing, SUPPORTED/REJECTED name what the
            // evidence means and still belong to the researcher.
            const { advanceAnalysisPhase } = await import('../idea/analysis.js');
            const phaseNote = await advanceAnalysisPhase(root, ideaId);

            const { verdictAdvancesStatus } = await import('../idea/analysis.js');
            const advanceTo = verdictAdvancesStatus(analysis.verdict);
            let statusNote = '';
            if (advanceTo) {
              const before = await loadWorkspaceMeta(root, ideaId);
              if (before.status === 'ANALYZING' || before.status === 'RUNNING') {
                try {
                  const after = await setIdeaStatus(
                    root,
                    ideaId,
                    advanceTo,
                    `recorded by ideaseek idea analyze: ${analysis.reasons[0] ?? 'run cannot support a conclusion'}`.slice(
                      0,
                      300,
                    ),
                  );
                  statusNote =
                    `status: ${before.status} → ${after.status} (engineering verdict, ` +
                    `not a judgement about the hypothesis)`;
                } catch (error) {
                  // An illegal transition here is information, not a reason to
                  // lose the analysis that just completed.
                  statusNote = `status not advanced: ${(error as Error).message}`;
                }
              } else {
                statusNote =
                  `status left at ${before.status}: an invalid-run verdict only ` +
                  're-opens work from ANALYZING/RUNNING, and nothing else may be overruled silently';
              }
            }
            process.stdout.write(
              `analysis ${ideaId} v${analysis.ideaVersion}: ${analysis.verdict.toUpperCase()}` +
                `${analysis.failureClass !== 'none' ? ` (failure class: ${analysis.failureClass})` : ''}\n`,
            );
            process.stdout.write(
              `  coverage: scales=[${analysis.coverage.scales.join(', ')}] ` +
                `datasets=${analysis.coverage.datasets.length} seeds=${analysis.coverage.seeds}` +
                `${analysis.coverage.missing.length > 0 ? ` · missing: ${analysis.coverage.missing.join('; ')}` : ''}\n`,
            );
            if (analysis.primaryDelta !== null) {
              process.stdout.write(`  primary delta vs best baseline: ${analysis.primaryDelta}\n`);
            }
            if (analysis.selection) {
              // Which run this verdict rests on, and what the pairing rule
              // rejected. Printed ahead of the reasons because every reason is
              // computed against that choice: a reader who cannot see the
              // choice cannot check any of them (#25).
              process.stdout.write(
                `  basis: ${analysis.selection.chosen} ` +
                  `(scale ${analysis.selection.chosenScale ?? 'unknown'}) — ${analysis.selection.rule}\n`,
              );
              for (const skipped of analysis.selection.skipped.slice(0, 3)) {
                process.stdout.write(`    not used: ${skipped}\n`);
              }
              if (analysis.selection.skipped.length > 3) {
                process.stdout.write(
                  `    and ${analysis.selection.skipped.length - 3} more rejected by the same rule\n`,
                );
              }
            }
            for (const reason of analysis.reasons) process.stdout.write(`  reason: ${reason}\n`);
            if (directionNote)
              process.stdout.write(`  ${directionNote}
`);
            if (reviewNote) process.stdout.write(`  ${reviewNote}\n`);
            if (review) {
              process.stdout.write(
                `  comparability (agent, ARIS analyze-results): ` +
                  `${review.comparable ? 'comparable' : 'NOT comparable'} · verdict ${review.verdict} · ` +
                  `confidence ${review.confidence.toFixed(2)}\n` +
                  `    ${review.unitAssessment.slice(0, 300)}\n`,
              );
              for (const citation of review.citedValues) {
                process.stdout.write(
                  `    cited ${citation.source} ${citation.metric} = ${citation.value}` +
                    `${citation.unit ? ` ${citation.unit}` : ''}\n`,
                );
              }
            }
            for (const failure of analysis.failures) {
              process.stdout.write(
                `  failure kept: ${failure.specId} ${failure.category ?? '?'} → ${failure.class}\n`,
              );
            }
            for (const step of analysis.nextSteps) process.stdout.write(`  next: ${step}\n`);
            if (phaseNote) process.stdout.write(`  ${phaseNote}\n`);
            if (statusNote) process.stdout.write(`  ${statusNote}\n`);
            process.stdout.write(`  written: ${paths.join(', ')}\n`);
            return 0;
          } finally {
            await runtime.close();
          }
        },
      ),
    );

  idea
    .command('handoff')
    .description(
      'build the full-scale reproduction package (config/split/lock/commands/provenance) behind the HANDOFF_READY gate',
    )
    .argument('<ideaId>', 'idea id')
    .option('--confirm', 'accept a HANDOFF_READY delivery (guided mode; Decision/Event recorded)')
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { confirm?: boolean; json?: boolean }) =>
        runIdeaHandoffDelivery(await openRoot(), ideaId, opts),
      ),
    );

  idea
    .command('verify')
    .description('verify structure, version chain, parent links and input hashes')
    .argument('<ideaId>', 'idea id')
    .option('--json', 'machine-readable output')
    .action(
      action(async (ideaId: string, opts: { json?: boolean }) => {
        const root = await openRoot();
        const result = await verifyWorkspace(root, ideaId);
        if (opts.json) {
          process.stdout.write(
            jsonLine({
              ideaId,
              ok: result.ok,
              status: result.status,
              currentVersion: result.currentVersion,
              cardGate: result.cardGate,
              inputsChanged: result.inputsChanged,
              issues: result.issues,
            }),
          );
        } else {
          process.stdout.write(
            `verify ${ideaId}: ${result.ok ? 'OK' : `${result.issues.length} issue(s)`} ` +
              `(${result.status}, v${result.currentVersion}, gate=${result.cardGate})\n`,
          );
          for (const issue of result.issues) {
            process.stdout.write(`  ✗ [${issue.kind}] ${issue.detail}\n`);
          }
        }
        return result.ok ? 0 : 2;
      }),
    );

  idea
    .command('reproduce')
    .description(
      're-execute the recorded experiment against unchanged inputs and verify its metrics reproduce (records nothing)',
    )
    .argument('<ideaId>', 'idea id')
    .option(
      '--tolerance <n>',
      'absolute per-metric tolerance (default 0 = exact)',
      (value) => Number(value),
      0,
    )
    .option('--timeout <ms>', 'run timeout', (value) => Number(value), 120_000)
    .option('--json', 'machine-readable output')
    .action(
      action(
        async (ideaId: string, opts: { tolerance: number; timeout: number; json?: boolean }) => {
          const root = await openRoot();
          if (!Number.isFinite(opts.tolerance) || opts.tolerance < 0) {
            throw new IdeaseekError('INVALID_ARGUMENT', '--tolerance must be a finite number >= 0');
          }
          if (!Number.isFinite(opts.timeout) || opts.timeout < 100) {
            throw new IdeaseekError('INVALID_ARGUMENT', '--timeout must be >= 100 ms');
          }
          const { ProjectRuntime } = await import('../workflow/runtime.js');
          const runtime = await ProjectRuntime.open({ cwd: root });
          try {
            // Executes code exactly like `idea experiment`, so it takes the
            // same effective-autonomy gate. No novelty/review gates: nothing
            // is recorded, and the drift gate already proves the inputs are
            // the recorded ones.
            await assertEffectiveAutonomy(
              root,
              runtime.config.policy.autonomyMode,
              'start-experiment',
            );
            const outcome = await reproduceIdeaResult(
              root,
              ideaId,
              { tolerance: opts.tolerance, timeoutMs: opts.timeout },
              runtime,
              runtime.db,
            );
            if (opts.json) {
              process.stdout.write(jsonLine(outcome));
            } else {
              process.stdout.write(formatReproduce(outcome));
            }
            return outcome.verdict === 'stable' ? 0 : 2;
          } finally {
            await runtime.close();
          }
        },
      ),
    );
}
