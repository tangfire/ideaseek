import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * How far above chance a value may sit and still count as "at chance".
 * 1.5× keeps the rule mechanical and generous: it catches the quick-scale
 * signature where every method hovers at 10-class random (10–15%) without
 * touching a model that learned something real (70%).
 */
export const NEAR_CHANCE_FACTOR = 1.5;

interface DatasetCardProfile {
  datasetSnapshotId?: string;
  source?: { path?: string };
  columns?: { name: string; distinct?: number }[];
  labelCandidates?: { column?: string }[];
}

/**
 * The label cardinality behind a chance level — read from the registered
 * dataset profile, never guessed. With several profiles and no matching
 * snapshot id there is no honest answer, so null means "no opinion".
 */
export function distinctClassesFromDatasetCard(
  card: { profiles?: DatasetCardProfile[] } | null | undefined,
  dataSnapshotId?: string | null,
): number | null {
  const profiles = card?.profiles ?? [];
  if (profiles.length === 0) return null;
  let profile = dataSnapshotId
    ? profiles.find((entry) => entry.datasetSnapshotId === dataSnapshotId)
    : undefined;
  // Experiment records carry inputs:<hash> ids while profiles carry
  // data-<hash>; a single registered dataset is still unambiguous.
  if (!profile && profiles.length === 1) profile = profiles[0];
  if (!profile) return null;
  // Label column naming varies by dataset (label / class / fine_label) and
  // the profiler only emits labelCandidates when it is confident — fall
  // back through the common names rather than declaring no opinion.
  const candidates = [
    profile.labelCandidates?.[0]?.column,
    'label',
    'class',
    'fine_label',
  ].filter((name): name is string => typeof name === 'string' && name.length > 0);
  const column = (profile.columns ?? []).find((entry) => candidates.includes(entry.name));
  const distinct = column?.distinct;
  return typeof distinct === 'number' && Number.isFinite(distinct) && distinct >= 2
    ? distinct
    : null;
}

/**
 * Basename of a path with either separator — string splits only, so no
 * regex escape can silently degrade to "split on slash only" and miss
 * Windows paths (observed: the guard went silent on D:\... corpora).
 */
function lastPathSegment(value: string): string {
  const afterBackslash = value.split('\\').pop() ?? value;
  return afterBackslash.split('/').pop() ?? value;
}

/**
 * The chance level for THIS project's runs: resolve the idea's configured
 * corpus (config/train.json data_path) to the registered profile whose
 * source path ends with the same basename.
 *
 * Run snapshot ids are inputs:<hash> while profiles are data-<file hash> —
 * they never match textually — and with several registered datasets the
 * single-profile fallback goes ambiguous (observed the moment CIFAR-100
 * was linked: the compile-side chance guard went silent). The configured
 * file is the only unambiguous tie to a profile; no idea context, no
 * matching profile, or several profiles sharing a basename → no opinion.
 */
export async function readDistinctClassesForProject(
  projectRoot: string,
  ideaId?: string,
): Promise<number | null> {
  let card: { profiles?: DatasetCardProfile[] } | null = null;
  try {
    card = JSON.parse(
      await readFile(join(projectRoot, 'knowledge', 'dataset-card.json'), 'utf8'),
    ) as { profiles?: DatasetCardProfile[] };
  } catch {
    return null;
  }
  if (!card?.profiles || card.profiles.length === 0) return null;

  let basename: string | null = null;
  if (ideaId) {
    try {
      const raw = await readFile(
        join(projectRoot, 'ideas', ideaId, 'config', 'train.json'),
        'utf8',
      );
      const cfg = JSON.parse(raw) as { data_path?: unknown };
      const configured = typeof cfg.data_path === 'string' ? cfg.data_path.trim() : '';
      if (configured.toLowerCase().endsWith('.parquet')) {
        basename = lastPathSegment(configured);
      }
    } catch {
      // No config: fall through to the fallbacks below.
    }
  }
  if (basename) {
    const matches = card.profiles.filter(
      (profile) => lastPathSegment(profile.source?.path ?? '') === basename,
    );
    if (matches.length === 1) {
      const distinct = matches[0]!.columns?.find(
        (column) => ['label', 'class', 'fine_label'].includes(column.name),
      )?.distinct;
      if (typeof distinct === 'number' && distinct >= 2) return distinct;
    }
    if (matches.length > 1) return null;
  }
  // Fallbacks: explicit single-profile opinion only.
  if (card.profiles.length === 1) {
    const only = card.profiles[0]!;
    const candidates = [
      only.labelCandidates?.[0]?.column,
      'label',
      'class',
      'fine_label',
    ].filter((name): name is string => typeof name === 'string' && name.length > 0);
    const column = (only.columns ?? []).find((entry) => candidates.includes(entry.name));
    if (typeof column?.distinct === 'number' && column.distinct >= 2) return column.distinct;
  }
  return null;
}

export async function readDistinctClasses(
  projectRoot: string,
  dataSnapshotId?: string | null,
): Promise<number | null> {
  try {
    const raw = await readFile(join(projectRoot, 'knowledge', 'dataset-card.json'), 'utf8');
    return distinctClassesFromDatasetCard(JSON.parse(raw) as { profiles?: DatasetCardProfile[] }, dataSnapshotId);
  } catch {
    return null;
  }
}

/**
 * The mechanical at-chance check: one value, the dataset's class count, and
 * the unit the metric declares (or the value's own scale when it declares
 * none). Returns the missing[] entry to record, or null when the pair cannot
 * say anything — a count has no chance level and a value above 100 with no
 * declared unit cannot be read as either scale.
 */
export function nearChanceReason(
  mainValue: number | null | undefined,
  distinctClasses: number | null | undefined,
  declaredUnit?: string | null,
): string | null {
  if (typeof mainValue !== 'number' || !Number.isFinite(mainValue)) return null;
  if (
    typeof distinctClasses !== 'number' ||
    !Number.isFinite(distinctClasses) ||
    distinctClasses < 2
  ) {
    return null;
  }
  const unit = (declaredUnit ?? '').toLowerCase();
  let chance: number;
  if (unit === 'percent' || unit.includes('%') || unit.includes('percent')) {
    chance = 100 / distinctClasses;
  } else if (unit === 'fraction') {
    chance = 1 / distinctClasses;
  } else if (unit === 'count' || unit === 'ratio') {
    return null;
  } else if (mainValue <= 1) {
    chance = 1 / distinctClasses;
  } else if (mainValue <= 100) {
    chance = 100 / distinctClasses;
  } else {
    return null;
  }
  if (mainValue > chance * NEAR_CHANCE_FACTOR) return null;
  return (
    `signal: main value ${mainValue} sits at/near chance ${Number(chance.toPrecision(3))} ` +
    `(1/${distinctClasses} classes within ${NEAR_CHANCE_FACTOR}×) — the pipeline may not be ` +
    'learning; fix training before claiming effects'
  );
}
