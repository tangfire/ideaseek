import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CLI_BIN, makeProjectDir } from './helpers.js';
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
