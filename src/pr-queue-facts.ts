import { z } from 'zod';
import { REPO_NAME } from './gate-check.ts';

/**
 * The facts of the PR queue, the card on the room's Overview (src/pr-queue.ts reads and stores them).
 * One fixed `gh pr view` per open pull request, built here and run by the runner with no shell. Everything in this module is
 * pure, so the runner and the tests share one definition. The Architect's judgement is not here: it never changes a fact.
 */

/** The only fields the queue reads. Keep in step with PrQueueOutputSchema. */
export const PR_QUEUE_FIELDS = 'state,isDraft,reviewDecision,headRefOid,mergedAt,title,files,statusCheckRollup';

/** The argv of a queue read: `gh pr view <number> -R <owner/repo> --json <fields>`. Throws for a value outside its shape. */
export function prQueueArgs(pr: number, slug: string): string[] {
  if (!Number.isInteger(pr) || pr < 1 || pr > 999_999_999) throw new Error('The PR number is not a positive integer.');
  if (!REPO_NAME.test(slug)) throw new Error('The repository is not an owner/name slug.');
  return ['pr', 'view', String(pr), '-R', slug, '--json', PR_QUEUE_FIELDS];
}

// A check run has a status and a conclusion; a commit status has a state. Both may be present, so every field is optional.
const Check = z
  .object({
    name: z.string().max(200).optional(),
    context: z.string().max(200).optional(),
    status: z.string().max(40).optional(),
    conclusion: z.string().max(40).nullable().optional(),
    state: z.string().max(40).optional(),
  })
  .passthrough();

export const PrQueueOutputSchema = z.object({
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  reviewDecision: z.string().max(40).nullable(),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/),
  mergedAt: z.string().max(40).nullable(),
  title: z.string().max(300),
  files: z.array(z.object({ path: z.string().min(1).max(300) }).passthrough()).max(3000),
  statusCheckRollup: z.array(Check).max(500).nullable(),
});
export type PrQueueOutput = z.infer<typeof PrQueueOutputSchema>;

/** The JSON the runner printed, or null when it is not that shape. The text is GitHub's: it is parsed, never run. */
export function parsePrQueueOutput(stdout: string): PrQueueOutput | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = PrQueueOutputSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export type CiState = 'pass' | 'fail' | 'pending' | 'missing';

const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'ERROR']);
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/**
 * CI on the head commit. Any failed check makes it fail; otherwise any check still running makes it pending; with no check at
 * all it is missing, never pass. `failed` names the failing checks, for the card.
 */
export function ciOf(rollup: PrQueueOutput['statusCheckRollup']): { ci: CiState; failed: string[] } {
  if (!rollup || rollup.length === 0) return { ci: 'missing', failed: [] };
  const failed: string[] = [];
  let pending = false;
  for (const c of rollup) {
    const name = c.name ?? c.context ?? 'check';
    const conclusion = (c.conclusion ?? '').toUpperCase();
    const status = (c.status ?? '').toUpperCase();
    const state = (c.state ?? '').toUpperCase();
    if (FAILED.has(conclusion) || state === 'FAILURE' || state === 'ERROR') failed.push(name);
    else if (status && status !== 'COMPLETED') pending = true;
    else if (state === 'PENDING' || state === 'EXPECTED') pending = true;
    else if (!conclusion && !state) pending = true;
    else if (!PASSED.has(conclusion) && state !== 'SUCCESS') pending = true;
  }
  if (failed.length > 0) return { ci: 'fail', failed };
  return { ci: pending ? 'pending' : 'pass', failed: [] };
}

/**
 * Areas by path prefix. The defaults are the ones the Client named; a repository's own rule comes later as a setting.
 * A path that matches neither is not counted for either area.
 */
export const AREA_RULES: { backend: string[]; frontend: string[] } = {
  backend: ['apps/api/', 'packages/go-store/', 'migrations/'],
  frontend: ['apps/web/', 'apps/mobile/'],
};

export function areaOf(paths: string[], rules = AREA_RULES): 'backend' | 'frontend' | 'both' | 'other' {
  const back = paths.some((p) => rules.backend.some((prefix) => p.startsWith(prefix)));
  const front = paths.some((p) => rules.frontend.some((prefix) => p.startsWith(prefix)));
  if (back && front) return 'both';
  if (back) return 'backend';
  if (front) return 'frontend';
  return 'other';
}

/** Migration files a PR adds or changes: the paths under migrations/ (the server reads the list, it never runs it). */
export function migrationsOf(paths: string[]): string[] {
  return paths.filter((p) => p.startsWith('migrations/'));
}

/** The Jira key in a PR title, as the first ticket-looking word such as ABC-123, or null. */
export function jiraKeyOf(title: string): string | null {
  const m = /\b([A-Z][A-Z0-9]{1,9}-\d{1,7})\b/.exec(title);
  return m ? m[1]! : null;
}

/**
 * Other open PRs of the same initiative that change a path this PR changes. Pairs are listed once, by PR number.
 * The overlap names the shared paths; it does not say whether both add the file (gh gives no per-file status here).
 */
export function overlapOf(prs: { number: number; paths: string[] }[]): Map<number, { pr: number; paths: string[] }[]> {
  const out = new Map<number, { pr: number; paths: string[] }[]>();
  for (const a of prs) {
    for (const b of prs) {
      if (a.number === b.number) continue;
      const shared = a.paths.filter((p) => b.paths.includes(p));
      if (shared.length === 0) continue;
      out.set(a.number, [...(out.get(a.number) ?? []), { pr: b.number, paths: shared }]);
    }
  }
  return out;
}

/** One sync at a time per initiative, at most once a minute: a request sooner than that is refused. */
export const SYNC_MIN_GAP_MS = 60_000;
export function syncAllowed(lastRequestedAt: Date | null, now: Date): boolean {
  return lastRequestedAt === null || now.getTime() - lastRequestedAt.getTime() >= SYNC_MIN_GAP_MS;
}
