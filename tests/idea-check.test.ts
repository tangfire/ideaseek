import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { beforeEach, describe, expect, it } from 'vitest';
import type { IdeaCard } from '../src/idea/card.js';
import { hashIdeaSource } from '../src/idea/workspace.js';
import type { IdeaCheckReport } from '../src/idea/check.js';
import { runIdeaChecks, scaffoldFiles, unitContractViolations } from '../src/idea/check.js';
import { deriveAblations } from '../src/idea/analysis.js';
import { CLI_BIN } from './helpers.js';

function makeCard(ideaId: string): IdeaCard {
  return {
    ideaId,
    version: 1,
    parentVersion: null,
    status: 'CANDIDATE',
    hypothesis: {
      statement: 'reweighting by calibration error improves rare-class recall',
      targetProblem: 'FedAvg dilutes minority classes',
    },
    paperEvidence: [{ paperRef: 'fedavg-paper', statement: 'uniform averaging', evidence: 'p.5' }],
    contradictions: ['paper B reports no gain where paper A does'],
    novelty: {
      claim: 'calibration-error reweighting',
      uncertainty: 'may collapse with balanced clients',
      whyNotRestatement: 'measurable calibration signal instead of sample counts',
    },
    mechanismChain: {
      designPrincipleLink: 'inverts FedAvg weighting assumption',
      steps: [
        { kind: 'observation', text: 'skewed clients show high calibration error' },
        { kind: 'hypothesis', text: 'down-weighting them reduces dilution' },
        { kind: 'intervention', text: 'server weights by exp(-calibration error)' },
        { kind: 'expected-change', text: 'rare-class recall rises' },
        { kind: 'baseline-difference', text: 'vs sample-count weighting' },
        { kind: 'falsifier', text: 'no recall gain on 3 seeds' },
      ],
    },
    nearestComparisons: [{ methodId: 'fedavg', difference: 'weighting rule', evidence: 'p.3' }],
    componentNecessity: [
      { component: 'probe', role: 'necessary-mechanism', removeEffect: 'gain disappears' },
    ],
    competingExplanations: ['lower effective lr'],
    boundaryConditions: ['no benefit without skew'],
    risks: ['extra pass per round'],
    minimalExperiment: {
      code: 'src/train.py',
      data: 'data/synthetic.csv',
      baselines: ['fedavg'],
      metrics: ['rare-class recall'],
      ablations: ['no reweighting'],
    },
    falsification: { conditions: ['recall delta < 0 on 3 seeds'] },
    budget: { maxRounds: 3, maxGpuMinutes: 120 },
    stopConditions: ['budget exhausted'],
    createdAt: 1,
  } as IdeaCard;
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * CLI 派生用例的墙上时间预算。同一份文件串行跑净耗时 61 s，放进全量并行里量到 372 s
 * ——满载时单条 `idea check` 的墙上时间会放大到串行的好几倍，60 s 只在空载成立，
 * 于是门禁出现"只在满载时红"的抖动：那种红灯会被学会忽略，比红更糟。
 * 只放宽预算，不改断言强度。
 */
const CLI_BUDGET_MS = 150_000;

function runCli(cwd: string, args: string[], timeoutMs = CLI_BUDGET_MS): Promise<CliResult> {
  return new Promise((resolvePromise, reject) => {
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
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });
  });
}

describe('ideaseek idea scaffold + check (CLI)', () => {
  let project: string;
  let cardPath: string;

  beforeEach(async () => {
    project = await mkdtemp(join(tmpdir(), 'ideaseek-check-'));
    const init = await runCli(project, ['init']);
    expect(init.code).toBe(0);
    cardPath = join(project, 'card.json');
    await writeFile(cardPath, JSON.stringify(makeCard('calib-reweight'), null, 2), 'utf8');
    const created = await runCli(project, [
      'idea',
      'create',
      'calib-reweight',
      '--from-card',
      cardPath,
    ]);
    expect(created.code).toBe(0);
  }, CLI_BUDGET_MS * 1.2);

  /**
   * Replace the starter smoke with code that computes a value. Tests about
   * later phases need a passed ladder, and the template's own synthetic
   * numbers are now correctly refused by `idea check`.
   */
  async function implementRealSmoke(ideaId = 'calib-reweight'): Promise<void> {
    await writeFile(
      join(project, 'ideas', ideaId, 'src', 'smoke.py'),
      [
        'import json',
        'from collections import Counter',
        '',
        'labels = [1, 1, 1, 0, 0, 1, 0, 1, 1, 0]',
        'predicted = [1, 1, 0, 1, 0, 1, 0, 1, 1, 0]',
        'rare = [p for p in predicted if Counter(labels)[p] <= 5]',
        'hits = sum(1 for l, p in zip(labels, predicted) if l == p and Counter(labels)[l] <= 5)',
        'recall = hits / len(rare) if rare else 0.0',
        '',
        'print(json.dumps({"metrics": {"rare-class recall": recall}}))',
        '',
      ].join('\n'),
      'utf8',
    );
  }

  async function scaffold(): Promise<{ created: string[]; skipped: string[] }> {
    const result = await runCli(project, ['idea', 'scaffold', 'calib-reweight', '--json']);
    expect(result.code, result.stderr).toBe(0);
    const payload = JSON.parse(result.stdout) as { created: string[]; skipped: string[] };
    return payload;
  }

  async function setImplementing(): Promise<void> {
    const result = await runCli(project, ['idea', 'set-status', 'calib-reweight', 'IMPLEMENTING']);
    expect(result.code).toBe(0);
  }

  it('creates a workspace that is already checkable, and scaffolds idempotently', async () => {
    // `idea create` used to leave src/ empty, so the first `idea check` on a
    // brand-new idea reported FAILED static — a verdict about code that was
    // never written. The workspace now arrives with the starter skeleton.
    const otherCard = join(project, 'other.json');
    await writeFile(otherCard, JSON.stringify(makeCard('never-written-idea'), null, 2), 'utf8');
    const fresh = await runCli(project, [
      'idea',
      'create',
      'never-written-idea',
      '--from-card',
      otherCard,
      '--json',
    ]);
    expect(fresh.code, fresh.stderr).toBe(0);
    const createdNow = JSON.parse(fresh.stdout) as { scaffolded: string[] };
    expect(createdNow.scaffolded).toEqual(
      expect.arrayContaining([
        'src/train.py',
        'src/check_data.py',
        'src/check_metrics.py',
        'src/smoke.py',
        'src/tests/test_smoke.py',
        'config/train.json',
        'data/synthetic.csv',
      ]),
    );

    // An explicit scaffold afterwards must never overwrite agent/user code.
    await writeFile(join(project, 'ideas', 'calib-reweight', 'src', 'train.py'), '# mine\n');
    const second = await scaffold();
    expect(second.created).toEqual([]);
    expect(second.skipped).toContain('src/train.py');
    const train = await readFile(
      join(project, 'ideas', 'calib-reweight', 'src', 'train.py'),
      'utf8',
    );
    expect(train).toBe('# mine\n');
  }, CLI_BUDGET_MS * 1.2);

  it('reports an empty src/ as not implemented rather than as a failing check', async () => {
    const dir = join(project, 'ideas', 'calib-reweight');
    const { rm } = await import('node:fs/promises');
    await rm(join(dir, 'src'), { recursive: true, force: true });
    const result = await runCli(project, ['idea', 'check', 'calib-reweight']);
    // Exit 2: the input is missing. Nothing was run, so there is no verdict
    // about the idea, and 1 would invite someone to debug absent files.
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('NOT-IMPLEMENTED');
    expect(result.stdout).toContain('idea scaffold calib-reweight');
    expect(result.stdout).not.toContain('FAIL static');
  }, CLI_BUDGET_MS * 1.2);

  it('resolves scaffolded dataset_ref through IDEASEEK_DATASET_ROOTS (skips without python)', async () => {
    await scaffold();
    const dataRoot = await mkdtemp(join(tmpdir(), 'ideaseek-dsroot-'));
    await mkdir(join(dataRoot, 'pacs', 'photo'), { recursive: true });
    await writeFile(join(dataRoot, 'pacs', 'photo', '1.jpg'), 'x', 'utf8');

    const cfgPath = join(project, 'ideas', 'calib-reweight', 'config', 'train.json');
    const cfg = JSON.parse(await readFile(cfgPath, 'utf8')) as Record<string, unknown>;
    cfg.dataset_ref = 'pacs';
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    const ideaDir = join(project, 'ideas', 'calib-reweight');
    const runCheck = (roots: string) =>
      new Promise<{ code: number | null; err: string }>((resolvePromise) => {
        const child = spawn('python', ['src/check_data.py'], {
          cwd: ideaDir,
          env: { ...process.env, IDEASEEK_DATASET_ROOTS: roots },
        });
        let err = '';
        child.stderr.on('data', (chunk) => (err += String(chunk)));
        child.on('error', () => resolvePromise({ code: null, err }));
        child.on('close', (code) => resolvePromise({ code, err }));
      });

    const resolved = await runCheck(dataRoot);
    if (resolved.code === null) return; // no python on PATH: environment guard, not a failure
    expect(resolved.code, resolved.err).toBe(0);

    // A host with no configured read-only roots must fail loudly, not silently
    // fall back to a path baked into the scaffold.
    const unconfigured = await runCheck('');
    expect(unconfigured.code).toBe(2);
    expect(unconfigured.err).toContain('inputs.readonly_datasets');
  }, CLI_BUDGET_MS * 1.2);

  it('refuses to grade the scaffold template as a passing check', async () => {
    await setImplementing();
    await scaffold();
    // The starter smoke prints 0.5 for every metric with "synthetic": true.
    // This test used to assert PASSED and SMOKE_TESTED on top of that, which
    // is exactly how a template number would reach the results record.
    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code, check.stdout + check.stderr).toBe(2);
    const payload = JSON.parse(check.stdout) as {
      outcome: string;
      status: string;
      phases: { phase: string; ok: boolean; failureKind?: string }[];
    };
    expect(payload.outcome).toBe('scaffold-placeholder');
    expect(payload.status).toBe('IMPLEMENTING');
    const smoke = payload.phases.find((phase) => phase.phase === 'smoke');
    expect(smoke?.failureKind).toBe('scaffold-placeholder');
  }, CLI_BUDGET_MS * 1.2);

  it('passes the full ladder and advances IMPLEMENTING → SMOKE_TESTED', async () => {
    await setImplementing();
    await scaffold();
    // Replace the template smoke with code that computes something for real.
    await writeFile(
      join(project, 'ideas', 'calib-reweight', 'src', 'smoke.py'),
      [
        'import json',
        'from collections import Counter',
        '',
        'labels = [1, 1, 1, 0, 0, 1, 0, 1, 1, 0]',
        'predicted = [1, 1, 0, 1, 0, 1, 0, 1, 1, 0]',
        'rare = [l for l, p in zip(labels, predicted) if Counter(labels)[l] <= 5]',
        'hits = sum(1 for l, p in zip(labels, predicted) if l == p and Counter(labels)[l] <= 5)',
        'recall = hits / len(rare) if rare else 0.0',
        '',
        `print(json.dumps({"metrics": {"rare-class recall": recall}}))`,
        '',
      ].join('\n'),
      'utf8',
    );

    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code, check.stdout + check.stderr).toBe(0);
    const payload = JSON.parse(check.stdout) as {
      outcome: string;
      status: string;
      version: number;
      codeHash: string | null;
      phases: { phase: string; ok: boolean; skipped: boolean }[];
    };
    expect(payload.outcome).toBe('passed');
    expect(payload.status).toBe('SMOKE_TESTED');
    expect(payload.version).toBe(1);
    expect(payload.codeHash).toMatch(/^sha256:/);

    const byPhase = Object.fromEntries(payload.phases.map((p) => [p.phase, p]));
    expect(byPhase.static).toMatchObject({ ok: true, skipped: false });
    expect(byPhase['unit-tests']).toMatchObject({ ok: true, skipped: false });
    expect(byPhase.data).toMatchObject({ ok: true, skipped: false });
    expect(byPhase.metrics).toMatchObject({ ok: true, skipped: false });
    expect(byPhase.smoke).toMatchObject({ ok: true, skipped: false });

    // Report persisted and bound to idea + version + code hash.
    const report = JSON.parse(
      await readFile(
        join(project, 'ideas', 'calib-reweight', 'experiments', 'check-report.json'),
        'utf8',
      ),
    ) as IdeaCheckReport;
    expect(report.ideaId).toBe('calib-reweight');
    expect(report.version).toBe(1);
    expect(report.codeHash).toBe(payload.codeHash);
    expect(report.codeHash).toBe(await hashIdeaSource(project, 'calib-reweight'));

    // The smoke that passes is the implemented one, not the template: its log
    // must carry the computed metric and no synthetic marker.
    const smokeLog = await readFile(
      join(project, '.research', 'logs', 'idea-calib-reweight-smoke.log'),
      'utf8',
    );
    expect(smokeLog).toContain('rare-class recall');
    expect(smokeLog).not.toContain('"synthetic": true');
  }, CLI_BUDGET_MS * 1.2);

  it('fails the static phase on broken code and keeps IMPLEMENTING', async () => {
    await setImplementing();
    await scaffold();
    await writeFile(
      join(project, 'ideas', 'calib-reweight', 'src', 'broken.py'),
      'def oops(:\n',
      'utf8',
    );

    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code).toBe(1);
    const payload = JSON.parse(check.stdout) as {
      outcome: string;
      status: string;
      phases: { phase: string; ok: boolean; failureKind: string | null }[];
    };
    expect(payload.outcome).toBe('failed');
    expect(payload.status).toBe('IMPLEMENTING'); // implementation errors are fixed, not hypothesized away
    const staticPhase = payload.phases.find((p) => p.phase === 'static')!;
    expect(staticPhase.ok).toBe(false);
    expect(staticPhase.failureKind).toBe('syntax-error');

    const plain = await runCli(project, ['idea', 'check', 'calib-reweight']);
    expect(plain.code).toBe(1);
    expect(plain.stdout).toContain('FAIL static');
    expect(plain.stdout).toContain('rerun');
  }, CLI_BUDGET_MS * 1.2);

  it('static compiles even when the source tree cannot hold bytecode cache', async () => {
    // Observed on a real host: the venv interpreter was refused creating
    // files in src/__pycache__ (EACCES) while the host interpreter was
    // allowed, so static failed with "Permission denied: …pyc.<random>" —
    // an environment verdict dressed up as a verdict about the code. The
    // check redirects bytecode cache out of the source tree
    // (PYTHONPYCACHEPREFIX), because py_compile must CREATE its cache file
    // while imports merely skip a cache they cannot write. A file where the
    // __pycache__ DIRECTORY must be reproduces the unwritable tree
    // portably: py_compile cannot create anything underneath it, and the
    // other phases (which only import) stay honest.
    await setImplementing();
    await scaffold();
    await implementRealSmoke();
    const srcDir = join(project, 'ideas', 'calib-reweight', 'src');
    await rm(join(srcDir, '__pycache__'), { recursive: true, force: true });
    await writeFile(join(srcDir, '__pycache__'), 'not a directory', 'utf8');

    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code, check.stdout + check.stderr).toBe(0);
    const payload = JSON.parse(check.stdout) as {
      outcome: string;
      phases: { phase: string; ok: boolean; failureKind: string | null }[];
    };
    expect(payload.outcome).toBe('passed');
    const staticPhase = payload.phases.find((p) => p.phase === 'static')!;
    expect(staticPhase.ok, JSON.stringify(staticPhase)).toBe(true);
    expect(staticPhase.failureKind).toBeNull();
  }, 120_000);

  it('classifies a dependency failure in the unit-test phase', async () => {
    await setImplementing();
    await scaffold();
    await writeFile(
      join(project, 'ideas', 'calib-reweight', 'src', 'tests', 'test_broken.py'),
      'import definitely_missing_package_xyz\n\nclass T:\n    pass\n',
      'utf8',
    );

    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code).toBe(1);
    const payload = JSON.parse(check.stdout) as {
      outcome: string;
      phases: { phase: string; ok: boolean; failureKind: string | null }[];
    };
    expect(payload.outcome).toBe('failed');
    const unit = payload.phases.find((p) => p.phase === 'unit-tests')!;
    expect(unit.ok).toBe(false);
    expect(unit.failureKind).toBe('missing-dependency');
  }, CLI_BUDGET_MS * 1.2);

  it('fails the data interface check when the bound file disappears', async () => {
    await setImplementing();
    await scaffold();
    await rm(join(project, 'ideas', 'calib-reweight', 'data', 'synthetic.csv'));

    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code).toBe(1);
    const payload = JSON.parse(check.stdout) as {
      phases: { phase: string; ok: boolean; summary?: string }[];
    };
    const data = payload.phases.find((p) => p.phase === 'data')!;
    expect(data.ok).toBe(false);
    expect(data.summary).toContain('missing data file');
  }, CLI_BUDGET_MS * 1.2);

  it('fails the metrics check when metrics become non-runnable', async () => {
    await setImplementing();
    await scaffold();
    await writeFile(
      join(project, 'ideas', 'calib-reweight', 'src', 'check_metrics.py'),
      [
        'def compute_metrics():',
        '    return {"rare-class recall": 0.5}',
        '',
        'def main():',
        '    return 1',
        '',
        'if __name__ == "__main__":',
        '    raise SystemExit(main())',
        '',
      ].join('\n'),
      'utf8',
    );

    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code).toBe(1);
    const payload = JSON.parse(check.stdout) as {
      phases: { phase: string; ok: boolean }[];
    };
    expect(payload.phases.find((p) => p.phase === 'metrics')!.ok).toBe(false);
  }, CLI_BUDGET_MS * 1.2);

  it('reports smoke-missing without advancing the status', async () => {
    await setImplementing();
    await scaffold();
    await rm(join(project, 'ideas', 'calib-reweight', 'src', 'smoke.py'));

    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code).toBe(0);
    const payload = JSON.parse(check.stdout) as {
      outcome: string;
      status: string;
      phases: { phase: string; skipped: boolean }[];
    };
    expect(payload.outcome).toBe('smoke-missing');
    expect(payload.status).toBe('IMPLEMENTING');
    expect(payload.phases.find((p) => p.phase === 'smoke')!.skipped).toBe(true);

    const plain = await runCli(project, ['idea', 'check', 'calib-reweight']);
    expect(plain.stdout).toContain('src/smoke.py');
  }, CLI_BUDGET_MS * 1.2);

  it('binds check reports to the current idea version', async () => {
    await setImplementing();
    await scaffold();
    await implementRealSmoke();
    const revised = await runCli(project, [
      'idea',
      'revise',
      'calib-reweight',
      '--kind',
      'engineering',
      '--summary',
      'metric tweak',
      '--json',
    ]);
    expect(revised.code).toBe(0);

    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code).toBe(0);
    const payload = JSON.parse(check.stdout) as { version: number; outcome: string };
    expect(payload.version).toBe(2);
    expect(payload.outcome).toBe('passed');

    // Re-check after the version bump still reflects v2 (idempotent overwrite).
    const again = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(again.code).toBe(0);
    const report = JSON.parse(
      await readFile(
        join(project, 'ideas', 'calib-reweight', 'experiments', 'check-report.json'),
        'utf8',
      ),
    ) as IdeaCheckReport;
    expect(report.version).toBe(2);
  }, CLI_BUDGET_MS * 1.2);

  it('rejects checks on unknown ideas and invalid config JSON fails static', async () => {
    const ghost = await runCli(project, ['idea', 'check', 'ghost-idea']);
    expect(ghost.code).not.toBe(0);
    expect(ghost.stderr).toContain('not found');

    await scaffold();
    await writeFile(
      join(project, 'ideas', 'calib-reweight', 'config', 'bad.json'),
      '{oops',
      'utf8',
    );
    const check = await runCli(project, ['idea', 'check', 'calib-reweight', '--json']);
    expect(check.code).toBe(1);
    const payload = JSON.parse(check.stdout) as {
      phases: { phase: string; ok: boolean; summary?: string }[];
    };
    const staticPhase = payload.phases.find((p) => p.phase === 'static')!;
    expect(staticPhase.ok).toBe(false);
    expect(staticPhase.summary).toContain('bad.json');
  }, CLI_BUDGET_MS * 1.2);

  it('fails the smoke phase when the value contradicts the locked protocol unit', async () => {
    // Two FDG ideas passed every phase and were refused only at analysis, with
    // an experiment already spent: the unit lives in the protocol and never
    // reached the gate that runs while the author can still change one line.
    await implementRealSmoke();
    const report = await runIdeaChecks(project, 'calib-reweight', {
      metricContract: ['rare-class recall (per-rare-class mean, %)'],
    });
    const smoke = report.phases.find((phase) => phase.phase === 'smoke')!;
    expect(smoke.ok).toBe(false);
    expect(smoke.failureKind).toBe('unit');
    expect(smoke.summary).toContain('declared percent');
    expect(report.outcome).toBe('failed');
  }, CLI_BUDGET_MS * 1.2);

  it('passes the same code once the value is in the declared unit', async () => {
    await writeFile(
      join(project, 'ideas', 'calib-reweight', 'src', 'smoke.py'),
      [
        'import json',
        '',
        '# 12 correct of 40 rare-class samples, reported as the protocol declares: percent',
        'print(json.dumps({"metrics": {"rare-class recall": 30.0}}))',
        '',
      ].join('\n'),
      'utf8',
    );
    const report = await runIdeaChecks(project, 'calib-reweight', {
      metricContract: ['rare-class recall (per-rare-class mean, %)'],
    });
    expect(report.phases.find((phase) => phase.phase === 'smoke')!.ok).toBe(true);
  }, CLI_BUDGET_MS * 1.2);

  it('checks nothing it was not told, and matches across the prose gap', () => {
    // A project with no locked protocol has no unit to violate: an empty
    // contract must not refuse a value that happens to lie in 0-1.
    expect(unitContractViolations({ 'rare-class recall': 0.3 }, [])).toEqual([]);
    // #15's vocabulary gap on the checking side: the card declares prose, the
    // protocol declares identifier-plus-definition, and requiring the strings
    // to be equal would skip the gate for exactly the metrics it exists for.
    expect(
      unitContractViolations({ 'unseen-domain top-1 accuracy': 0.1686 }, [
        'target_unseen_domain_top1_accuracy (held-out domain value, all samples, %)',
      ]),
    ).toEqual([]);
    expect(
      unitContractViolations({ target_unseen_domain_top1_accuracy: 0.1686 }, [
        'target_unseen_domain_top1_accuracy (held-out domain value, all samples, %)',
      ]),
    ).toHaveLength(1);
  });

  /**
   * The ladder's advice has to be legal, not merely optimistic.
   *
   * Observed on the real project: re-checking an idea that had already reached
   * ANALYZING printed `next: ideaseek idea set-status … RUNNING`, and running
   * that printed line back at the product failed with INVALID_STATE. The advice
   * was derived from the ladder result instead of the lifecycle graph, so every
   * idea past SMOKE_TESTED got a next step that could not be executed. The
   * positive control (an idea that IS at SMOKE_TESTED still gets RUNNING) is
   * what separates a fixed rule from a rule that now never fires.
   */
  it('advises only transitions the state machine accepts', async () => {
    await implementRealSmoke();
    for (const to of ['IMPLEMENTING', 'SMOKE_TESTED']) {
      const moved = await runCli(project, ['idea', 'set-status', 'calib-reweight', to]);
      expect(moved.code, moved.stderr + moved.stdout).toBe(0);
    }
    const atSmokeTested = await runCli(project, ['idea', 'check', 'calib-reweight']);
    expect(atSmokeTested.code, atSmokeTested.stderr).toBe(0);
    expect(atSmokeTested.stdout).toContain('idea set-status calib-reweight RUNNING');

    for (const to of ['RUNNING', 'ANALYZING']) {
      const moved = await runCli(project, ['idea', 'set-status', 'calib-reweight', to]);
      expect(moved.code, moved.stderr + moved.stdout).toBe(0);
    }
    const late = await runCli(project, ['idea', 'check', 'calib-reweight']);
    expect(late.code, late.stderr).toBe(0);
    expect(late.stdout).not.toContain('set-status calib-reweight RUNNING');
    expect(late.stdout).toContain('ANALYZING');
    // Whatever it recommends must be an edge the graph allows from ANALYZING.
    const suggested = late.stdout.match(/set-status calib-reweight ([A-Z_]+)/);
    expect(suggested, late.stdout).toBeNull();
  }, CLI_BUDGET_MS * 1.2);
});

describe('scaffold ablation flag (I26)', () => {
  function runPython(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn('python', args, { cwd });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`python ${args.join(' ')} timed out`));
      }, 30_000);
      child.stdout.on('data', (chunk) => (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => (stderr += String(chunk)));
      child.on('error', reject);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
  }

  it('scaffolded entries accept --ablate with a declared id and reject unknown ids', async () => {
    // I26: the platform appends --ablate <id> to every ablation command, but
    // scaffolded entries ignored argv entirely, so every variant silently ran
    // the full mechanism and registered byte-identical metrics.
    const card = makeCard('calib-reweight');
    const validIds = deriveAblations(card).map((entry) => entry.ablationId);
    expect(validIds.length).toBeGreaterThan(0);

    const dir = await mkdtemp(join(tmpdir(), 'scaffold-ablate-'));
    try {
      for (const file of scaffoldFiles(card)) {
        const target = join(dir, file.path);
        await mkdir(join(target, '..'), { recursive: true });
        await writeFile(target, file.content, 'utf8');
      }

      const smokeOk = await runPython(['src/smoke.py', '--ablate', validIds[0]!], dir);
      expect(smokeOk.code, smokeOk.stderr).toBe(0);
      const smokePayload = JSON.parse(smokeOk.stdout.trim().split('\n').pop()!) as {
        ablate?: string;
      };
      expect(smokePayload.ablate).toBe(validIds[0]);

      const smokeBad = await runPython(['src/smoke.py', '--ablate', 'not-a-declared-id'], dir);
      expect(smokeBad.code).not.toBe(0);

      const trainOk = await runPython(['src/train.py', '--ablate', validIds[0]!], dir);
      expect(trainOk.code, trainOk.stderr).toBe(0);
      const trainPayload = JSON.parse(trainOk.stdout.trim().split('\n').pop()!) as {
        ablate?: string;
      };
      expect(trainPayload.ablate).toBe(validIds[0]);

      const trainBad = await runPython(['src/train.py', '--ablate', 'not-a-declared-id'], dir);
      expect(trainBad.code).not.toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
