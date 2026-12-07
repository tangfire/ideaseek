import type { Command } from 'commander';
import { IdeaseekError } from '../core/errors.js';
import { action, jsonLine } from './shared.js';

/**
 * `ideaseek watchdog` — one-shot stalled/dead/stale detection over
 * supervisor, project lock, worker heartbeats and experiment progress
 * (Phase 4.5B, ARIS watchdog contract: detection ONLY, never a quality
 * verdict). Exit 0 when healthy, 2 when findings exist (scriptable).
 */
export function registerWatchdogCommand(program: Command): void {
  program
    .command('watchdog')
    .description('detect stalled/dead/stale workers, supervisor, lock and experiment progress')
    .option('--json', 'machine-readable output')
    .option(
      '--heal',
      'restart a dead supervisor and reclaim a stale lock (runner bookkeeping only — never launches new work)',
    )
    .action(
      action(async (opts: { json?: boolean; heal?: boolean }) => {
        const { findProjectRoot } = await import('../config/paths.js');
        const root = await findProjectRoot(process.cwd());
        if (!root) {
          throw new IdeaseekError(
            'NOT_INITIALIZED',
            'no IdeaSeek project here; run: ideaseek init',
          );
        }
        const { detectWatchdog, healWatchdog } = await import('../runtime/watchdog.js');
        let report = await detectWatchdog(root);
        let healed: string[] = [];
        if (opts.heal && !report.healthy) {
          const { resolveHarnessKind } = await import('./shared.js');
          const result = await healWatchdog(root, report, {
            harnessKind: resolveHarnessKind(undefined),
            scriptPath: process.argv[1] ?? null,
          });
          healed = result.actions;
          report = result.after;
        }

        if (opts.json) {
          process.stdout.write(jsonLine({ ...report, healed }));
          return report.healthy ? 0 : 2;
        }
        for (const actionLine of healed) {
          process.stdout.write(`  [healed] ${actionLine}\n`);
        }
        if (report.healthy) {
          process.stdout.write(
            `watchdog: healthy (checked ${report.checked.workers} worker(s), ` +
              `${report.checked.experiments} experiment progress file(s)` +
              `${report.checked.supervisor ? ', supervisor' : ''}` +
              `${report.checked.lock ? ', lock' : ''})\n`,
          );
          return 0;
        }
        process.stdout.write(`${report.findings.length} finding(s):\n`);
        for (const finding of report.findings) {
          process.stdout.write(
            `  [${finding.state}] ${finding.scope} ${finding.target}\n    ${finding.detail}\n`,
          );
        }
        process.stdout.write('next: resolve the finding above (detection only — no verdicts)\n');
        return 2;
      }),
    );
}
