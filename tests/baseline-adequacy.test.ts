import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { CLI_BIN, makeProjectDir } from './helpers.js';
import {
  adequacyBlockers,
  buildAdequacyRequest,
  parseAdequacyOutput,
  readAdequacy,
} from '../src/comparison/adequacy.js';

/**
 * baseline-adequacy-v1 — the judgment "is there an established baseline or
 * only the idea's own variants?" belongs to an agent; the platform hard-codes
 * the boundary: parse refuses verdicts without quoted evidence, compile
 * refuses to proceed without a recorded `adequate`, the gate only warns
 * (owner ruling: experiment entry warns, compile blocks).
 */

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function runCli(
  cwd: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: { ...process.env, IDEASEEK_CLI: '1', IDEASEEK_ASK_HARNESS: 'fake' },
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

describe('baseline-adequacy contract', () => {
  it('parse refuses verdicts without quoted evidence or with bad shapes', () => {
    expect(
      parseAdequacyOutput(
        JSON.stringify({
          verdict: 'adequate',
          evidence: ['registry line quoted'],
          citedMethods: ['fedavg'],
        }),
      ),
    ).toEqual({
      verdict: 'adequate',
      evidence: ['registry line quoted'],
      citedMethods: ['fedavg'],
    });

    expect(() => parseAdequacyOutput('not json')).toThrow(/not valid JSON/);
    expect(() =>
      parseAdequacyOutput(JSON.stringify({ verdict: 'maybe', evidence: ['x'], citedMethods: [] })),
    ).toThrow(/adequate \| inadequate/);
    // A verdict with no quoted line is a guess — refused.
    expect(() =>
      parseAdequacyOutput(JSON.stringify({ verdict: 'adequate', evidence: [], citedMethods: [] })),
    ).toThrow(/guess/);
    expect(() =>
      parseAdequacyOutput(
        JSON.stringify({ verdict: 'inadequate', evidence: [42], citedMethods: [] }),
      ),
    ).toThrow(/quoted strings/);
    expect(() =>
      parseAdequacyOutput(
        JSON.stringify({ verdict: 'adequate', evidence: ['ok'], citedMethods: [7] }),
      ),
    ).toThrow(/citedMethods must be strings/);
  });

  it('compile blockers: missing names the command, inadequate carries the reasons, adequate is silent', async () => {
    const dir = await makeProjectDir();
    dirs.push(dir);

    const missing = await adequacyBlockers(dir);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain('ideaseek comparison assess');

    const { writeAdequacy } = await import('../src/comparison/adequacy.js');
    await writeAdequacy(
      dir,
      {
        verdict: 'inadequate',
        evidence: ['only ablation controls are registered'],
        citedMethods: ['idea-x-abl-w1'],
      },
      'sha256:fixture',
      1,
    );
    const inadequate = await adequacyBlockers(dir);
    expect(inadequate).toHaveLength(1);
    expect(inadequate[0]).toContain('ablation controls');

    await writeAdequacy(
      dir,
      {
        verdict: 'adequate',
        evidence: ['official-code baseline registered'],
        citedMethods: ['fedavg'],
      },
      'sha256:fixture',
      2,
    );
    expect(await adequacyBlockers(dir)).toEqual([]);
    expect((await readAdequacy(dir))?.verdict).toBe('adequate');
  });

  it('assess: the gate warns without a judgment; assess writes one via the fake judge', async () => {
    const dir = await makeProjectDir();
    dirs.push(dir);
    expect((await runCli(dir, ['init'])).code).toBe(0);

    // No judgment yet → gate warns (non-blocking; the gate's own exit code
    // is Phase2's zero/pending business, not this warning's).
    const gate = await runCli(dir, ['comparison', 'gate']);
    expect(gate.stdout).toContain('baseline-adequacy judgment yet');

    // Register an official-code method → the deterministic fake judge says
    // adequate (its rule mirrors the prompt: official-code present).
    expect(
      (
        await runCli(dir, [
          'comparison',
          'register',
          'fedavg',
          '--source',
          'official-code',
          '--json',
        ])
      ).code,
    ).toBe(0);
    const assessed = await runCli(dir, ['comparison', 'assess', '--json']);
    expect(assessed.code, assessed.stdout + assessed.stderr).toBe(0);
    const payload = JSON.parse(assessed.stdout) as {
      ok: boolean;
      verdict: string;
      path: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.verdict).toBe('adequate');
    const onDisk = JSON.parse(await readFile(payload.path, 'utf8')) as {
      contract: string;
      verdict: string;
      evidence: string[];
    };
    expect(onDisk.contract).toBe('baseline-adequacy-v1');
    expect(onDisk.verdict).toBe('adequate');
    expect(onDisk.evidence.length).toBeGreaterThan(0);

    // With the judgment recorded the gate no longer warns.
    const gateAfter = await runCli(dir, ['comparison', 'gate']);
    expect(gateAfter.stdout).not.toContain('baseline-adequacy judgment yet');
  }, 120_000);
});

describe('adequacy request carries recorded runs', () => {
  it('embeds the experiment rows so the judge can quote real numbers', () => {
    // Observed: the judge said "adequate" while the only official run
    // (58.91% pFedES) was nowhere in the request — the evidence chain
    // stopped at registry identities.
    const request = buildAdequacyRequest({
      registry: '[{"methodId":"pfedes","status":"smoke-tested"}]',
      protocolBaselines: '[]',
      papers: 'pFedES paper',
      recordedRuns:
        '[{"specId":"full-pfedes","scale":"quick","status":"succeeded",' +
        '"metrics":[{"name":"average test accuracy over client models (%)","value":58.91}]}]',
      now: 1,
    });
    expect(request.instruction).toContain('## Recorded experiment rows');
    expect(request.instruction).toContain('58.91');
    expect(request.instruction).toContain('full-pfedes');
    // The contract must tell the judge these rows are quotable evidence.
    expect(request.instruction).toContain('experiment rows you used');
  });
});
