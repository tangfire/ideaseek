import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { IdeaseekError } from '../core/errors.js';
import { redactSecrets } from '../core/redact.js';
import { assertAgainstSchema } from '../core/schema/index.js';
import type { HarnessAdapter } from '../dsh/adapter.js';

/**
 * Dependency inference for third-party research code that ships no
 * requirements file — which is most conference code. Without this the repair
 * loop blocks on a missing import it could plainly resolve by reading the
 * repository, so the tool's limitation becomes the product's ceiling.
 *
 * The agent proposes package specs; the platform validates each one against a
 * strict requirement grammar and runs them as a single argv pip call. A model
 * output can never become a shell command.
 */
export const DEP_INSTRUCTION = `You are the Baseline Repair Agent's dependency resolver. A third-party
research repository failed to run because Python packages are missing, and it
ships no requirements file. From the evidence (traceback, entry source, import
lines, README, and any packaging files), list the pip requirement specs needed
to run the entry. Output ONLY one JSON object:
{"packages": [string], "notes": string}
Rules: each spec is a bare distribution name with optional extras and version
constraint, e.g. "torch", "numpy>=1.21,<2", "pillow". No flags, no URLs, no
local paths, no "-e", no "-r", no shell syntax, no comments. Include only what
the evidence shows is imported or documented, plus the obvious runtime needs of
the framework named. Prefer fewer, correct specs over guessing a full stack.
Never invent version pins you cannot justify from the evidence.`;

export const DEP_OUTPUT_SCHEMA = 'dependency-plan-v1';
export const MAX_PACKAGES = 25;

export interface DependencyPlan {
  packages: string[];
  notes: string;
}

/** Name, optional extras, optional first version clause; the tail is checked separately. */
const HEAD_PATTERN =
  /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\[[A-Za-z0-9._,-]{1,64}\])?)(?:(===?|!==?|<=?|>=?|~=)[A-Za-z0-9._*+!-]{1,32})?(.*)$/s;
/** Any remaining text must be a sequence of `,`-separated version clauses. */
const TAIL_PATTERN = /^(?:,(?:===?|!==?|<=?|>=?|~=)[A-Za-z0-9._*+!-]{1,32})*$/s;

/**
 * Clause-by-clause validation rather than one permissive pattern: a real
 * compound spec like `numpy>=1.21,<2` is common in inferred plans, and
 * rejecting it would hurt more than the metacharacters this blocks — those
 * cannot survive the clause character classes regardless.
 */
export function validateRequirementSpec(spec: string): boolean {
  const value = spec.trim();
  if (!value || value.startsWith('-') || value.length > 160) return false;
  if (value.includes('://') || value.includes('@')) return false;
  const head = HEAD_PATTERN.exec(value);
  if (!head) return false;
  return TAIL_PATTERN.test(head[3] ?? '');
}

export function parseDependencyPlan(output: string): DependencyPlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    throw new IdeaseekError(
      'PARSE_FAILED',
      `dependency plan is not JSON: ${(error as Error).message}`,
    );
  }
  const record = (parsed ?? {}) as { packages?: unknown; notes?: unknown };
  if (!Array.isArray(record.packages)) {
    throw new IdeaseekError('PARSE_FAILED', 'dependency plan must carry a packages array');
  }
  const rejected: string[] = [];
  const packages: string[] = [];
  for (const raw of record.packages.slice(0, MAX_PACKAGES * 2)) {
    if (typeof raw !== 'string') {
      rejected.push(String(raw).slice(0, 40));
      continue;
    }
    if (!validateRequirementSpec(raw)) {
      // Refusing the whole plan over one bad entry would throw away good
      // guesses; dropping it with a visible reason keeps the repair honest.
      rejected.push(raw.slice(0, 40));
      continue;
    }
    const spec = raw.trim();
    if (!packages.includes(spec)) packages.push(spec);
  }
  if (packages.length === 0) {
    throw new IdeaseekError(
      'PARSE_FAILED',
      `no usable requirement specs (rejected: ${rejected.slice(0, 5).join(', ') || 'none'})`,
    );
  }
  const plan: DependencyPlan = {
    packages: packages.slice(0, MAX_PACKAGES),
    notes:
      (typeof record.notes === 'string' ? record.notes : '').slice(0, 400) +
      (rejected.length > 0
        ? ` | rejected ${rejected.length} unsafe spec(s): ${rejected.slice(0, 3).join(', ')}`
        : ''),
  };
  // Enforcement sits on the plan the platform SHIPS — the spec array pip is
  // handed as argv and the note the researcher reads — and deliberately NOT on
  // the model's raw answer: one non-string entry, or the `notes` the prompt asks
  // for left out entirely, is repaired just above with a visible reason (a
  // refused spec is stamped into the note, a missing note becomes ''), and
  // aborting a repair that works would trade a partial plan for no plan at all.
  // What stays non-negotiable is the grammar in validateRequirementSpec (no
  // --index-url, no URL, no -e/-r, no shell), applied spec by spec: that is a
  // security boundary, not a shape preference. The assert still earns its place
  // — it fails loudly the moment this parser stops guaranteeing its own
  // contract, which is the only way a consumer of the recorded plan could be
  // handed something dependency-plan-v1 does not describe.
  assertAgainstSchema(DEP_OUTPUT_SCHEMA, plan);
  return plan;
}

const IMPORT_DIRS = new Set(['src', 'utils', 'models', 'networks', 'methods', 'lib', 'code']);
const PACKAGING_FILES = [
  'requirements.txt',
  'requirements-dev.txt',
  'setup.py',
  'setup.cfg',
  'pyproject.toml',
  'environment.yml',
  'Pipfile',
  'poetry.lock',
  'install.sh',
];

/**
 * Bounded evidence bundle. Context is capped deliberately: a 100-page README
 * would crowd out the traceback that actually identifies the missing module.
 */
export async function buildDependencyContext(
  worktreeDir: string,
  entry: string[],
  failureLog: string,
): Promise<string> {
  const parts: string[] = [];
  parts.push(`## failing entry\n${entry.join(' ')}`);
  parts.push(`## traceback (tail)\n${redactSecrets(failureLog).slice(-1500)}`);

  let names: string[] = [];
  try {
    names = (await readdir(worktreeDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    // Unreadable worktree: the caller already refuses repair without one.
  }
  const packaging = names.filter((name) => PACKAGING_FILES.includes(name));
  parts.push(
    `## top-level files\n${names.slice(0, 40).join('\n') || '(none)'}\n## packaging files present\n${packaging.join(', ') || '(none)'}`,
  );

  for (const name of ['README.md', 'readme.md', 'README.rst', 'INSTALL.md']) {
    if (!names.includes(name)) continue;
    try {
      parts.push(
        `## ${name} (first 2000 chars)\n${(await readFile(join(worktreeDir, name), 'utf8')).slice(0, 2000)}`,
      );
    } catch {
      // Unreadable README is evidence of absence, not a failure.
    }
    break;
  }

  const entryFile = entry[entry.length - 1];
  const target = entryFile?.endsWith('.py') ? entryFile : null;
  if (target) {
    try {
      parts.push(
        `## entry source (first 1500 chars)\n${(await readFile(join(worktreeDir, target), 'utf8')).slice(0, 1500)}`,
      );
    } catch {
      // Entry may live in a subdirectory; imports below still help.
    }
  }

  // Import lines are the strongest signal when no packaging file exists.
  const imports = new Set<string>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 2 || imports.size >= 60) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      if (item.name === '.venv' || item.name.startsWith('.')) continue;
      const full = join(dir, item.name);
      if (item.isDirectory()) {
        if (depth === 0 || IMPORT_DIRS.has(item.name)) await walk(full, depth + 1);
        continue;
      }
      if (!item.name.endsWith('.py') || imports.size >= 60) continue;
      try {
        const text = await readFile(full, 'utf8');
        for (const match of text.matchAll(/^\s*(?:import|from)\s+([A-Za-z_][\w.]*)/gm)) {
          const root = (match[1] ?? '').split('.')[0];
          if (root && root !== '__future__') imports.add(root);
        }
      } catch {
        // Skip unreadable module.
      }
    }
  };
  await walk(worktreeDir, 0);
  parts.push(`## imported module roots\n${[...imports].sort().join(', ') || '(none found)'}`);

  const bounded = parts.join('\n\n');
  return bounded.length > 12_000 ? `${bounded.slice(0, 12_000)}\n(context truncated)` : bounded;
}

/**
 * Python standard-library roots. Used to tell "needs no third-party package"
 * from "the declaration was left empty by mistake" — without this, every
 * stdlib import would look like a dependency to install.
 */
const STDLIB_ROOTS = new Set([
  // Authoritative set: CPython's sys.stdlib_module_names (host python 3.12).
  // The previous hand-curated subset (79 names) missed zlib — and struct,
  // contextlib, queue, tarfile among others — so `import zlib` derived a pip
  // requirement named "zlib", pip resolved the unrelated ancient PyPI
  // project, and every idea check burned its venv budget on an install that
  // can never succeed. A name here is ALWAYS safe to exclude: stdlib wins
  // import resolution, so no real distribution can ever be named one of
  // these. Regenerate with:
  //   python -c "import sys; print(', '.join(repr(n) for n in sorted(sys.stdlib_module_names)))"
  '__future__',
  '_abc',
  '_aix_support',
  '_ast',
  '_asyncio',
  '_bisect',
  '_blake2',
  '_bz2',
  '_codecs',
  '_codecs_cn',
  '_codecs_hk',
  '_codecs_iso2022',
  '_codecs_jp',
  '_codecs_kr',
  '_codecs_tw',
  '_collections',
  '_collections_abc',
  '_compat_pickle',
  '_compression',
  '_contextvars',
  '_crypt',
  '_csv',
  '_ctypes',
  '_curses',
  '_curses_panel',
  '_datetime',
  '_dbm',
  '_decimal',
  '_elementtree',
  '_frozen_importlib',
  '_frozen_importlib_external',
  '_functools',
  '_gdbm',
  '_hashlib',
  '_heapq',
  '_imp',
  '_io',
  '_json',
  '_locale',
  '_lsprof',
  '_lzma',
  '_markupbase',
  '_md5',
  '_msi',
  '_multibytecodec',
  '_multiprocessing',
  '_opcode',
  '_operator',
  '_osx_support',
  '_overlapped',
  '_pickle',
  '_posixshmem',
  '_posixsubprocess',
  '_py_abc',
  '_pydatetime',
  '_pydecimal',
  '_pyio',
  '_pylong',
  '_queue',
  '_random',
  '_scproxy',
  '_sha1',
  '_sha2',
  '_sha3',
  '_signal',
  '_sitebuiltins',
  '_socket',
  '_sqlite3',
  '_sre',
  '_ssl',
  '_stat',
  '_statistics',
  '_string',
  '_strptime',
  '_struct',
  '_symtable',
  '_thread',
  '_threading_local',
  '_tkinter',
  '_tokenize',
  '_tracemalloc',
  '_typing',
  '_uuid',
  '_warnings',
  '_weakref',
  '_weakrefset',
  '_winapi',
  '_zoneinfo',
  'abc',
  'aifc',
  'antigravity',
  'argparse',
  'array',
  'ast',
  'asyncio',
  'atexit',
  'audioop',
  'base64',
  'bdb',
  'binascii',
  'bisect',
  'builtins',
  'bz2',
  'cProfile',
  'calendar',
  'cgi',
  'cgitb',
  'chunk',
  'cmath',
  'cmd',
  'code',
  'codecs',
  'codeop',
  'collections',
  'colorsys',
  'compileall',
  'concurrent',
  'configparser',
  'contextlib',
  'contextvars',
  'copy',
  'copyreg',
  'crypt',
  'csv',
  'ctypes',
  'curses',
  'dataclasses',
  'datetime',
  'dbm',
  'decimal',
  'difflib',
  'dis',
  'doctest',
  'email',
  'encodings',
  'ensurepip',
  'enum',
  'errno',
  'faulthandler',
  'fcntl',
  'filecmp',
  'fileinput',
  'fnmatch',
  'fractions',
  'ftplib',
  'functools',
  'gc',
  'genericpath',
  'getopt',
  'getpass',
  'gettext',
  'glob',
  'graphlib',
  'grp',
  'gzip',
  'hashlib',
  'heapq',
  'hmac',
  'html',
  'http',
  'idlelib',
  'imaplib',
  'imghdr',
  'importlib',
  'inspect',
  'io',
  'ipaddress',
  'itertools',
  'json',
  'keyword',
  'lib2to3',
  'linecache',
  'locale',
  'logging',
  'lzma',
  'mailbox',
  'mailcap',
  'marshal',
  'math',
  'mimetypes',
  'mmap',
  'modulefinder',
  'msilib',
  'msvcrt',
  'multiprocessing',
  'netrc',
  'nis',
  'nntplib',
  'nt',
  'ntpath',
  'nturl2path',
  'numbers',
  'opcode',
  'operator',
  'optparse',
  'os',
  'ossaudiodev',
  'pathlib',
  'pdb',
  'pickle',
  'pickletools',
  'pipes',
  'pkgutil',
  'platform',
  'plistlib',
  'poplib',
  'posix',
  'posixpath',
  'pprint',
  'profile',
  'pstats',
  'pty',
  'pwd',
  'py_compile',
  'pyclbr',
  'pydoc',
  'pydoc_data',
  'pyexpat',
  'queue',
  'quopri',
  'random',
  're',
  'readline',
  'reprlib',
  'resource',
  'rlcompleter',
  'runpy',
  'sched',
  'secrets',
  'select',
  'selectors',
  'shelve',
  'shlex',
  'shutil',
  'signal',
  'site',
  'smtplib',
  'sndhdr',
  'socket',
  'socketserver',
  'spwd',
  'sqlite3',
  'sre_compile',
  'sre_constants',
  'sre_parse',
  'ssl',
  'stat',
  'statistics',
  'string',
  'stringprep',
  'struct',
  'subprocess',
  'sunau',
  'symtable',
  'sys',
  'sysconfig',
  'syslog',
  'tabnanny',
  'tarfile',
  'telnetlib',
  'tempfile',
  'termios',
  'textwrap',
  'this',
  'threading',
  'time',
  'timeit',
  'tkinter',
  'token',
  'tokenize',
  'tomllib',
  'trace',
  'traceback',
  'tracemalloc',
  'tty',
  'turtle',
  'turtledemo',
  'types',
  'typing',
  'unicodedata',
  'unittest',
  'urllib',
  'uu',
  'uuid',
  'venv',
  'warnings',
  'wave',
  'weakref',
  'webbrowser',
  'winreg',
  'winsound',
  'wsgiref',
  'xdrlib',
  'xml',
  'xmlrpc',
  'zipapp',
  'zipfile',
  'zipimport',
  'zlib',
  'zoneinfo',
]);

/** Import root → pip distribution, where the two differ (the common ones). */
const DISTRIBUTION_NAMES: Record<string, string> = {
  PIL: 'pillow',
  cv2: 'opencv-python',
  sklearn: 'scikit-learn',
  yaml: 'pyyaml',
  dateutil: 'python-dateutil',
  fitz: 'pymupdf',
};

/**
 * Third-party import roots of one Python source. Cross-checks what a blueprint
 * declares: an empty list beside code that imports torch would run checks in an
 * environment that cannot satisfy them, and the reverse wastes an install.
 */
export function deriveImportRoots(source: string): string[] {
  const roots = new Set<string>();
  for (const match of source.matchAll(/^\s*(?:import|from)\s+([A-Za-z_][\w.]*)/gm)) {
    const root = (match[1] ?? '').split('.')[0];
    if (!root || STDLIB_ROOTS.has(root)) continue;
    roots.add(root);
  }
  return [...roots].sort();
}

/**
 * Import roots mapped to pip specs, deduplicated and grammar-validated.
 * When a worktree is given, roots that resolve inside it are dropped: they are
 * the repository's own modules, and pip has nothing to install for them (the
 * same distinction that keeps repair from pip-installing an internal package).
 */
/**
 * Which import roots are this tree's own modules rather than pip packages.
 *
 * Only the workspace root was checked, so `from src.geometry import ...` in a
 * generated implementation became a requirement called `geometry` and the
 * platform tried to pip install its own code. Checking under src/ as well
 * keeps local modules local, which is also what made every idea check pay for
 * a venv it did not need.
 */
export async function isLocalModule(worktreeDir: string, root: string): Promise<boolean> {
  const { stat } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const name = root.includes('.') ? root.split('.')[root.split('.').length - 1]! : root;
  const candidates = [
    join(worktreeDir, root),
    join(worktreeDir, name),
    join(worktreeDir, 'src', root),
    join(worktreeDir, 'src', name),
  ];
  for (const candidate of candidates) {
    for (const probePath of [candidate, `${candidate}.py`, join(candidate, '__init__.py')]) {
      if (
        await stat(probePath).then(
          () => true,
          () => false,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

export async function deriveRequirementsForWorktree(
  source: string,
  worktreeDir: string,
): Promise<string[]> {
  const specs = new Set<string>();
  for (const root of deriveImportRoots(source)) {
    if (await isLocalModule(worktreeDir, root)) continue;
    const spec = DISTRIBUTION_NAMES[root] ?? root.toLowerCase();
    if (validateRequirementSpec(spec)) specs.add(spec);
  }
  return [...specs].sort();
}

/** Import roots mapped to pip specs, without worktree awareness. */
export function deriveRequirements(source: string): string[] {
  const specs = new Set<string>();
  for (const root of deriveImportRoots(source)) {
    const spec = DISTRIBUTION_NAMES[root] ?? root.toLowerCase();
    if (validateRequirementSpec(spec)) specs.add(spec);
  }
  return [...specs].sort();
}

/** Asks the harness for a dependency plan and validates what comes back. */
export async function inferDependencies(opts: {
  harness: HarnessAdapter;
  worktreeDir: string;
  entry: string[];
  failureLog: string;
  runId: string;
  taskId: string;
  now: number;
}): Promise<DependencyPlan> {
  const context = await buildDependencyContext(opts.worktreeDir, opts.entry, opts.failureLog);
  const result = await opts.harness.runTask({
    runId: opts.runId,
    taskId: `${opts.taskId}-deps`,
    // 'demo' is the tool-less reasoning profile: this call reads evidence and
    // returns JSON, and must not gain shell or file tools just to decide what
    // to install. A dedicated 'baseline-repair' capability profile belongs with
    // the DSH-side registry, not smuggled in here.
    profile: 'demo',
    instruction: DEP_INSTRUCTION,
    inputs: [{ kind: 'text', name: 'repository-evidence', content: context }],
    outputSchema: DEP_OUTPUT_SCHEMA,
    budget: { timeoutMs: 120_000, maxOutputTokens: 1024 },
    idempotencyKey: `deps:${opts.taskId}:${opts.now}`,
  });
  return parseDependencyPlan(result.output);
}
