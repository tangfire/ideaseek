import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { createAcademicIndexClient } from '../src/knowledge/academic-index.js';
import {
  filenameForTitle,
  fetchLiteraturePdfs,
  selectPdfTargets,
} from '../src/knowledge/literature-fetch.js';
import { acquireDataset } from '../src/knowledge/dataset-acquire.js';
import { CLI_BIN } from './helpers.js';

/**
 * `ideaseek literature fetch` — the missing leg of the reading chain: the
 * academic index could already SEARCH (dataset discovery, comparison
 * planner) but nothing could bring an open-access PDF into the project, so
 * "pull the 2023-2025 SOTA papers" only worked by leaving the platform
 * (curl). Contracts pinned here:
 *   1. both indexes expose a direct pdf url when they have one (landing
 *      pages are provenance, not downloads);
 *   2. selection is https-only, year-windowed, deduped, capped and yields a
 *      filesystem-safe ascii filename from an arbitrary title;
 *   3. the transport reuses the hardened dataset staging (byte ceiling,
 *      atomic rename, never overwrite) and refuses anything that is not
 *      actually a PDF;
 *   4. the CLI gate refuses on external_search / allow_network before any
 *      network I/O.
 * No test here touches the real network.
 */

async function dest(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function pdfResponse(chunks: string[]) {
  return async () => ({
    status: 200,
    headers: { get: () => null },
    body: (async function* () {
      for (const chunk of chunks) yield new TextEncoder().encode(chunk);
    })(),
  });
}

describe('academic index: direct pdf urls', () => {
  const openAlexBody = JSON.stringify({
    results: [
      {
        display_name: 'FedSSA: Semantic Similarity-based Aggregation',
        id: 'https://openalex.org/W1',
        publication_year: 2024,
        open_access: { oa_url: 'https://example.org/landing/FedSSA' },
        best_oa_location: { pdf_url: 'https://www.ijcai.org/proceedings/2024/0594.pdf' },
        primary_location: { pdf_url: null },
      },
      {
        display_name: 'No open copy anywhere',
        id: 'https://openalex.org/W2',
        publication_year: 2024,
        open_access: { oa_url: null },
        best_oa_location: null,
        primary_location: null,
      },
      {
        display_name: 'oa_url that is itself a pdf',
        id: 'https://openalex.org/W3',
        publication_year: 2025,
        open_access: { oa_url: 'https://example.org/papers/direct.pdf' },
        best_oa_location: null,
        primary_location: null,
      },
    ],
  });
  const s2Body = JSON.stringify({
    data: [
      {
        paperId: 's2-1',
        title: 'pFedLoRA',
        abstract: null,
        year: 2023,
        url: 'https://www.semanticscholar.org/paper/s2-1',
        externalIds: { ArXiv: '2310.13283' },
        openAccessPdf: { url: 'https://arxiv.org/pdf/2310.13283', status: 'GOLD' },
      },
      {
        paperId: 's2-2',
        title: 'closed paper',
        abstract: null,
        year: 2024,
        url: 'https://www.semanticscholar.org/paper/s2-2',
        externalIds: {},
        openAccessPdf: null,
      },
    ],
  });

  async function search() {
    const client = createAcademicIndexClient({
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        text: async () => (url.includes('openalex') ? openAlexBody : s2Body),
      }),
    });
    return client.search('model heterogeneous federated learning', { limit: 10 });
  }

  it('reads pdf_url from OpenAlex locations and never mistakes a landing page for one', async () => {
    const result = await search();
    const byId = new Map(result.hits.map((hit) => [hit.indexId, hit]));
    expect(byId.get('https://openalex.org/W1')?.pdfUrl).toBe(
      'https://www.ijcai.org/proceedings/2024/0594.pdf',
    );
    expect(byId.get('https://openalex.org/W2')?.pdfUrl).toBeNull();
    expect(byId.get('https://openalex.org/W3')?.pdfUrl).toBe(
      'https://example.org/papers/direct.pdf',
    );
    // landing page url stays as provenance, distinct from the download url
    expect(byId.get('https://openalex.org/W1')?.url).toBe('https://openalex.org/W1');
  });

  it('reads openAccessPdf from Semantic Scholar and keeps null when closed', async () => {
    const result = await search();
    const byId = new Map(result.hits.map((hit) => [hit.indexId, hit]));
    expect(byId.get('s2-1')?.pdfUrl).toBe('https://arxiv.org/pdf/2310.13283');
    expect(byId.get('s2-2')?.pdfUrl).toBeNull();
  });
});

describe('literature fetch: target selection', () => {
  const hit = (indexId: string, title: string, year: number | null, pdfUrl: string | null) => ({
    endpoint: 'openalex' as const,
    title,
    abstract: null,
    url: `https://openalex.org/${indexId}`,
    indexId,
    year,
    pdfUrl,
  });

  it('keeps only https pdf links, applies the year window, dedupes and caps at limit', () => {
    const { targets, skipped } = selectPdfTargets(
      [
        hit('W1', 'A', 2024, 'https://a.test/a.pdf'),
        hit('W2', 'B', 2024, 'http://insecure.test/b.pdf'), // refused: not https
        hit('W3', 'C', 2019, 'https://a.test/c.pdf'), // outside window
        hit('W4', 'D', null, 'https://a.test/d.pdf'), // no year while window set
        hit('W5', 'E', 2024, null), // no open pdf
        hit('W6', 'A-dup', 2024, 'https://a.test/a.pdf'), // duplicate url
        hit('W7', 'F', 2025, 'https://a.test/f.pdf'),
        hit('W8', 'G', 2023, 'https://a.test/g.pdf'),
      ],
      { limit: 3, yearFrom: 2023, yearTo: 2025 },
    );
    expect(targets.map((target) => target.pdfUrl)).toEqual([
      'https://a.test/a.pdf',
      'https://a.test/f.pdf',
      'https://a.test/g.pdf',
    ]);
    const reasons = skipped.map((entry) => entry.reason);
    expect(reasons).toContain('not-https');
    expect(reasons).toContain('outside-year-window');
    expect(reasons).toContain('year-unknown');
    expect(reasons).toContain('no-open-pdf');
    expect(reasons).toContain('duplicate');
  });

  it('does not filter by year when no window is requested', () => {
    const { targets } = selectPdfTargets(
      [
        hit('W1', 'old', 2015, 'https://a.test/old.pdf'),
        hit('W2', 'unknown', null, 'https://a.test/u.pdf'),
      ],
      { limit: 5 },
    );
    expect(targets).toHaveLength(2);
  });

  it('derives a safe ascii .pdf filename from an arbitrary title', () => {
    expect(
      filenameForTitle(
        'FedSSA: Semantic Similarity-based Aggregation for FL',
        'https://x.test/p/1',
      ),
    ).toBe('FedSSA-Semantic-Similarity-based-Aggregation-for-FL.pdf');
    // unicode/control/path characters must never reach the filesystem
    const fromUnsafe = filenameForTitle('../../etc/passwd :论文 *?', 'https://x.test/p/2');
    expect(fromUnsafe).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.pdf$/);
    expect(fromUnsafe).not.toContain('..');
    // empty-after-slug titles fall back to a stable url-derived name
    const fromEmpty = filenameForTitle('???', 'https://x.test/p/abcdef123');
    expect(fromEmpty).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.pdf$/);
  });
});

describe('literature fetch: download staging', () => {
  it('stages under the requested filename and reports provenance', async () => {
    const dir = await dest('ideaseek-litfetch-');
    try {
      const outcomes = await fetchLiteraturePdfs({
        targets: [
          {
            title: 'FedSSA',
            year: 2024,
            pdfUrl: 'https://www.ijcai.org/proceedings/2024/0594.pdf',
            filename: '2024-FedSSA.pdf',
            endpoint: 'openalex',
            indexId: 'https://openalex.org/W1',
            landingUrl: 'https://openalex.org/W1',
          },
        ],
        destDir: dir,
        maxBytes: 1024 * 1024,
        timeoutMs: 5000,
        fetchImpl: pdfResponse(['%PDF-1.4 fake body']),
      });
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]!.status).toBe('downloaded');
      expect(outcomes[0]!.path).toBe(join(dir, '2024-FedSSA.pdf'));
      expect(outcomes[0]!.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(await readFile(outcomes[0]!.path!, 'utf8')).toContain('%PDF');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a body that is not actually a PDF and removes the fake', async () => {
    const dir = await dest('ideaseek-litfetch-');
    try {
      const outcomes = await fetchLiteraturePdfs({
        targets: [
          {
            title: 'landing page',
            year: 2024,
            pdfUrl: 'https://x.test/landing',
            filename: '2024-landing.pdf',
            endpoint: 'openalex',
            indexId: 'W9',
            landingUrl: null,
          },
        ],
        destDir: dir,
        maxBytes: 1024 * 1024,
        timeoutMs: 5000,
        fetchImpl: pdfResponse(['<html>not a pdf</html>']),
      });
      expect(outcomes[0]!.status).toBe('failed');
      expect(outcomes[0]!.error).toMatch(/not a PDF/);
      await expect(stat(join(dir, '2024-landing.pdf'))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports an existing file as skipped instead of overwriting it', async () => {
    const dir = await dest('ideaseek-litfetch-');
    try {
      await writeFile(join(dir, '2024-existing.pdf'), '%PDF-1.4 mine', 'utf8');
      const outcomes = await fetchLiteraturePdfs({
        targets: [
          {
            title: 'existing',
            year: 2024,
            pdfUrl: 'https://x.test/existing.pdf',
            filename: '2024-existing.pdf',
            endpoint: 'semantic-scholar',
            indexId: 's2-x',
            landingUrl: null,
          },
        ],
        destDir: dir,
        maxBytes: 1024 * 1024,
        timeoutMs: 5000,
        fetchImpl: pdfResponse(['%PDF-1.4 overwritten?']),
      });
      expect(outcomes[0]!.status).toBe('skipped-existing');
      expect(await readFile(join(dir, '2024-existing.pdf'), 'utf8')).toBe('%PDF-1.4 mine');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('acquireDataset: explicit filename (literature staging)', () => {
  it('stages under the requested filename instead of the url segment', async () => {
    const dir = await dest('ideaseek-acquire-name-');
    try {
      const result = await acquireDataset({
        url: 'https://x.test/abs/2310.13283',
        filename: '2023-pFedLoRA.pdf',
        destDir: dir,
        maxBytes: 1024,
        timeoutMs: 1000,
        fetchImpl: pdfResponse(['%PDF-1.4 body']),
      });
      expect(result.path).toBe(join(dir, '2023-pFedLoRA.pdf'));
      expect(await readFile(result.path, 'utf8')).toContain('%PDF');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses an unsafe requested filename before touching the network', async () => {
    const dir = await dest('ideaseek-acquire-name-');
    try {
      await expect(
        acquireDataset({
          url: 'https://x.test/abs/2310.13283',
          filename: '../escape.pdf',
          destDir: dir,
          maxBytes: 1024,
          timeoutMs: 1000,
          fetchImpl: async () => {
            throw new Error('network must not be reached');
          },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function runCli(
  cwd: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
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

async function project(overrides: Record<string, string>): Promise<string> {
  const dir = await dest('ideaseek-litfetch-cli-');
  const init = await runCli(dir, ['init']);
  expect(init.code, init.stderr).toBe(0);
  const { readFile: read, writeFile: write } = await import('node:fs/promises');
  let yaml = await read(join(dir, 'research.yaml'), 'utf8');
  for (const [from, to] of Object.entries(overrides)) {
    expect(yaml).toContain(from);
    yaml = yaml.replace(from, to);
  }
  await write(join(dir, 'research.yaml'), yaml, 'utf8');
  return dir;
}

describe('ideaseek literature fetch (gates)', () => {
  it('refuses outside a project before doing anything', async () => {
    const dir = await dest('ideaseek-litfetch-outside-');
    try {
      const result = await runCli(dir, ['literature', 'fetch', 'federated learning']);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('NOT_INITIALIZED');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses when external_search is off and names the config key', async () => {
    const dir = await project({ 'external_search: false': 'external_search: false' });
    try {
      const result = await runCli(dir, ['literature', 'fetch', 'federated learning']);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('external_search');
      expect(result.stderr).toContain('NETWORK_BLOCKED');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses at allow_network after external_search, before any index query', async () => {
    const dir = await project({
      'external_search: false': 'external_search: true',
      'allow_network: false': 'allow_network: false',
    });
    try {
      const result = await runCli(dir, ['literature', 'fetch', 'federated learning']);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('allow_network');
      expect(result.stderr).toContain('NETWORK_BLOCKED');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects a destination that escapes the project root', async () => {
    const dir = await project({
      'external_search: false': 'external_search: true',
      'allow_network: false': 'allow_network: true',
    });
    try {
      const result = await runCli(dir, [
        'literature',
        'fetch',
        'federated learning',
        '--dir',
        '../outside',
      ]);
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/outside the project|INVALID_ARGUMENT/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
