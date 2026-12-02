import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CLI_BIN, makeProjectDir, openRuntime } from './helpers.js';
import {
  buildManuscriptReviewRequest,
  parseManuscriptReviewOutput,
} from '../src/paper/manuscript-review.js';

/**
 * manuscript-review-v1 — the optional agent review (owner ruling: warn
 * gate). The parser enforces the mechanical boundary: closed verdict enum,
 * every issue names a location (an issue that points nowhere is a guess),
 * pass cannot carry blocking issues, revise requires at least one. The
 * compile wiring must keep the build standing whatever the verdict says.
 */

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function runCli(
  cwd: string,
  args: string[],
  timeoutMs = 300_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: { ...process.env, IDEASEEK_CLI: '1' },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`cli ${args.join(' ')} timed out; stderr=${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.end();
  });
}

describe('manuscript-review contract', () => {
  it('parse: valid pass/revise parse; guess-shaped output is refused', () => {
    expect(
      parseManuscriptReviewOutput(
        JSON.stringify({ verdict: 'pass', issues: [], summary: 'coherent' }),
      ),
    ).toEqual({ verdict: 'pass', issues: [], summary: 'coherent' });

    expect(
      parseManuscriptReviewOutput(
        JSON.stringify({
          verdict: 'revise',
          issues: [
            {
              severity: 'blocking',
              detail: 'table1 numbers contradict section4',
              location: 'Table 1',
            },
          ],
          summary: 'fix the table',
        }),
      ).issues,
    ).toHaveLength(1);

    expect(() => parseManuscriptReviewOutput('not json')).toThrow(/not valid JSON/);
    expect(() =>
      parseManuscriptReviewOutput(JSON.stringify({ verdict: 'maybe', issues: [], summary: 'x' })),
    ).toThrow(/pass \| revise/);
    // An issue without a location is a guess — refused.
    expect(() =>
      parseManuscriptReviewOutput(
        JSON.stringify({
          verdict: 'revise',
          issues: [{ severity: 'blocking', detail: 'something is off' }],
          summary: 'x',
        }),
      ),
    ).toThrow(/location/);
    // pass cannot carry blocking issues; revise requires at least one.
    expect(() =>
      parseManuscriptReviewOutput(
        JSON.stringify({
          verdict: 'pass',
          issues: [{ severity: 'blocking', detail: 'bad', location: 'Intro' }],
          summary: 'x',
        }),
      ),
    ).toThrow(/cannot carry blocking/);
    expect(() =>
      parseManuscriptReviewOutput(JSON.stringify({ verdict: 'revise', issues: [], summary: 'x' })),
    ).toThrow(/at least one issue/);
    expect(() =>
      parseManuscriptReviewOutput(JSON.stringify({ verdict: 'pass', issues: [], summary: '' })),
    ).toThrow(/summary/);
  });

  it('request carries the stored manuscript and assembled text', async () => {
    const dir = await makeProjectDir();
    dirs.push(dir);
    const request = await buildManuscriptReviewRequest(dir);
    expect(request.outputSchema).toBe('manuscript-review-v1');
    expect(request.idempotencyKey).toMatch(/^manuscript-review:sha256:/);
    // Honest absence before any write.
    expect(request.instruction).toContain('no stored manuscript');
    expect(request.instruction).toContain('no assembled main.tex');
  });

  it('request embeds the registered evidence the manuscript numbers rest on', async () => {
    // The review flags every number attributed to an artifact it cannot see
    // ("not part of the provided evidence record") — correct sourcing reads
    // as unverifiable. The request must carry the chain the export points at:
    // results export -> experiment record (baselines) -> analysis (deltas) ->
    // run log (per-seed values) -> pinned preset source (config claims).
    const dir = await makeProjectDir();
    dirs.push(dir);
    await mkdir(join(dir, 'reports', 'paper'), { recursive: true });
    await writeFile(
      join(dir, 'reports', 'paper', 'results.json'),
      JSON.stringify({
        rows: [{ ideaId: 'idea-x', specId: 'spec-x', protocolId: 'proto-test-1' }],
      }),
      'utf8',
    );
    await mkdir(join(dir, 'ideas', 'idea-x', 'experiments'), { recursive: true });
    await writeFile(
      join(dir, 'ideas', 'idea-x', 'experiments', 'spec-x-v1.json'),
      JSON.stringify({
        result: {
          baselines: [{ methodId: 'fedconv', value: 13.7667 }],
          logRefs: ['.research/logs/run.log'],
        },
      }),
      'utf8',
    );
    // ablation attempts are evidence for "the ablations produced no valid
    // evidence": identical task metrics across variants must be checkable
    await writeFile(
      join(dir, 'ideas', 'idea-x', 'experiments', 'spec-x-abl-no-atlas-v1.json'),
      JSON.stringify({
        result: { metrics: [{ name: 'average test accuracy', value: 10.5 }] },
      }),
      'utf8',
    );
    await writeFile(
      join(dir, 'ideas', 'idea-x', 'experiments', 'analysis.json'),
      JSON.stringify({ baselineComparison: [{ methodId: 'pfedes', delta: -1.2667 }] }),
      'utf8',
    );
    await mkdir(join(dir, 'ideas', 'idea-x', 'src'), { recursive: true });
    await mkdir(join(dir, 'ideas', 'idea-x', 'config'), { recursive: true });
    await writeFile(
      join(dir, 'ideas', 'idea-x', 'config', 'train.json'),
      JSON.stringify({ seeds: [42, 43], marker: 'seed-decl' }),
      'utf8',
    );
    await writeFile(
      join(dir, 'ideas', 'idea-x', 'src', 'configs.py'),
      'QUICK = {"num_clients": 6, "alpha": 0.1}\n',
      'utf8',
    );
    await writeFile(
      join(dir, 'ideas', 'idea-x', 'src', 'nn.py'),
      'ARCHITECTURES = ("vgg9", "resnet18", "mobilenetv2")\n',
      'utf8',
    );
    await writeFile(
      join(dir, 'ideas', 'idea-x', 'src', 'sim.py'),
      'TARGET_ACC = 25.0\n',
      'utf8',
    );
    await writeFile(
      join(dir, 'ideas', 'idea-x', 'src', 'data.py'),
      'def partition_dirichlet(alpha): ...\n',
      'utf8',
    );
    await mkdir(join(dir, '.research', 'logs'), { recursive: true });
    await writeFile(
      join(dir, '.research', 'logs', 'run.log'),
      'seed 42 done\r\n{"per_seed": {"42": {"accuracy": 15.6667}}}\n',
      'utf8',
    );
    // the comparison registry: official-code registration + smoke-test record
    await mkdir(join(dir, 'knowledge'), { recursive: true });
    await writeFile(
      join(dir, 'knowledge', 'comparison-matrix.json'),
      JSON.stringify({
        entries: [
          {
            methodId: 'fedconv',
            implementation: { identity: 'official-code', repoUrl: 'https://example.invalid/fedconv' },
          },
        ],
      }),
      'utf8',
    );
    await mkdir(join(dir, 'comparisons', 'fedconv'), { recursive: true });
    await writeFile(
      join(dir, 'comparisons', 'fedconv', 'repair.json'),
      JSON.stringify({ outcome: 'passed', attempts: [{ command: ['python', 'client.py', '--help'], exitCode: 0 }] }),
      'utf8',
    );

    // the protocol lock is registered in the project database, not as a file:
    // a table quoting protocolHash must be checkable against the lock itself
    const runtime = await openRuntime(dir, { recover: false });
    await runtime.db.lockProtocol({
      protocolId: 'proto-test-1',
      protocolHash: 'sha256:lockhash',
      lockedAt: 1,
      confirmedBy: 'tester',
      record: {},
    });
    await runtime.close();

    const request = await buildManuscriptReviewRequest(dir);
    expect(request.instruction).toContain('## Registered evidence');
    expect(request.instruction).toContain('13.7667'); // baselines from the record
    expect(request.instruction).toContain('Registered protocol lock');
    expect(request.instruction).toContain('sha256:lockhash');
    expect(request.instruction).toContain('spec-x-abl-no-atlas-v1.json'); // ablation attempts embedded
    expect(request.instruction).toContain('-1.2667'); // deltas from the analysis
    expect(request.instruction).toContain('num_clients'); // presets from the source
    expect(request.instruction).toContain('ARCHITECTURES');
    expect(request.instruction).toContain('TARGET_ACC'); // metric thresholds live in sim.py
    expect(request.instruction).toContain('partition_dirichlet'); // partition scheme in data.py
    expect(request.instruction).toContain('seed 42 done'); // per-seed from the log
    expect(request.instruction).toContain('.research/logs/run.log');
    expect(request.instruction).toContain('Registered comparison matrix');
    expect(request.instruction).toContain('Smoke-test record (fedconv)');
    expect(request.instruction).toContain('client.py'); // the smoke test itself
    expect(request.instruction).toContain('seed-decl'); // config/train.json declares the seeds
    // the log's dense JSON line is re-emitted pretty-printed so per-seed
    // values are findable instead of buried
    expect(request.instruction).toContain('pretty-printed JSON payloads');
    expect(request.instruction).toContain('"accuracy": 15.6667');
  });

  it('compile --review attaches the review to the report and never fails the build', async () => {
    const dir = await makeProjectDir();
    dirs.push(dir);
    expect((await runCli(dir, ['paper', 'write', '--harness', 'fake'])).code).toBe(0);
    // The compile preflight requires a recorded baseline-adequacy judgment.
    await mkdir(join(dir, 'knowledge'), { recursive: true });
    await writeFile(
      join(dir, 'knowledge', 'baseline-adequacy.json'),
      JSON.stringify({
        contract: 'baseline-adequacy-v1',
        verdict: 'adequate',
        evidence: ['fixture: an official-code baseline is registered'],
        citedMethods: ['fixture'],
        generatedAt: 1,
        inputsHash: 'sha256:fixture',
      }),
      'utf8',
    );
    const compiled = await runCli(dir, [
      'paper',
      'compile',
      '--review',
      '--harness',
      'fake',
      '--json',
    ]);
    expect(compiled.code, compiled.stdout + compiled.stderr).toBe(0);
    const payload = JSON.parse(compiled.stdout) as {
      status: string;
      manuscriptReview: { verdict: string; issues: unknown[] } | null;
    };
    expect(payload.status).toBe('compiled');
    // The fake reviewer passes with no issues — and the build stands either way.
    expect(payload.manuscriptReview?.verdict).toBe('pass');
    expect(payload.manuscriptReview?.issues).toEqual([]);
    const onDisk = JSON.parse(
      await readFile(join(dir, 'reports', 'paper', 'manuscript-review.json'), 'utf8'),
    ) as { contract: string; verdict: string };
    expect(onDisk.contract).toBe('manuscript-review-v1');
    expect(onDisk.verdict).toBe('pass');
  }, 300_000);
});
