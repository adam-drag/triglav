import { z } from 'zod';
import { REPO_NAME } from './gate-check.ts';

/**
 * The facts of the PR queue, the card on the room's Overview (src/pr-queue.ts reads and stores them).
 * One fixed `gh pr view` per open pull request, built here and run by the runner with no shell. Everything in this module is
 * pure, so the runner and the tests share one definition. The Architect's judgement is not here: it never changes a fact.
 */

/** The only fields the queue reads. Keep in step with PrQueueOutputSchema. */
export const PR_QUEUE_FIELDS = 'state,isDraft,reviews,headRefOid,mergedAt,title,files,statusCheckRollup';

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

const ReviewSchema = z
  .object({
    author: z.object({ login: z.string().max(100) }).nullable().optional(),
    state: z.string().max(30),
    commit: z.object({ oid: z.string().max(64) }).nullable().optional(),
    submittedAt: z.string().max(40).nullable().optional(),
  })
  .passthrough();

export const PrQueueOutputSchema = z.object({
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  reviews: z.array(ReviewSchema).max(1000),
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

// ---------------------------------------------------------------- judgement and wakes (PR 2)

/** The Architect's judgement of one PR, as update_pr_queue takes it. */
export const JudgementItemSchema = z.object({
  pr: z.number().int().min(1).max(999_999_999).describe('The PR number, one of the open PRs of your initiative.'),
  position: z.number().int().min(1).max(999).describe('Its merge position among the PRs you give in this call; 1 merges first.'),
  risk: z.enum(['low', 'medium', 'high']),
  risk_note: z.string().min(1).max(300).describe('One or two short sentences on the risk.'),
  client_calls: z.array(z.string().min(1).max(200)).max(4).describe('Open product calls for the Client, each one short line. Empty when there are none.'),
  merge_condition: z.string().min(1).max(300).describe('The condition to merge, in words, for example "after #1201 is merged". Use "none" when there is none.'),
  checked_at_sha: z.string().regex(/^[0-9a-f]{40}$/).describe('The head sha of this PR as get_pr_queue shows it now.'),
});
export type JudgementItem = z.infer<typeof JudgementItemSchema>;

/**
 * The checks of an update_pr_queue call, before anything is written: each PR is one of the initiative's open PRs that has been
 * read, named once, and judged at its current head sha. Positions are unique within the call. Returns the reasons refused, or
 * none when the call is good. `queue` is the PRs the server holds for the initiative (open and read).
 */
export function judgementErrors(items: JudgementItem[], queue: { number: number; head: string | null }[]): string[] {
  const errors: string[] = [];
  const byNumber = new Map(queue.map((q) => [q.number, q.head]));
  const seenPr = new Set<number>();
  const seenPos = new Set<number>();
  for (const it of items) {
    if (!byNumber.has(it.pr)) errors.push(`PR #${it.pr} is not an open PR of this initiative that has been read.`);
    else if (byNumber.get(it.pr) !== it.checked_at_sha) errors.push(`PR #${it.pr} is at head ${byNumber.get(it.pr)?.slice(0, 7) ?? 'unknown'}, not ${it.checked_at_sha.slice(0, 7)}. Read the queue again and judge the current head.`);
    if (seenPr.has(it.pr)) errors.push(`PR #${it.pr} is given twice in this call.`);
    if (seenPos.has(it.position)) errors.push(`Position ${it.position} is given twice in this call.`);
    seenPr.add(it.pr);
    seenPos.add(it.position);
  }
  return errors;
}

/** A judgement is stale when the PR's head moved after it was written. Stale is shown, never hidden. */
export function isStale(checkedAtSha: string | null, head: string | null): boolean {
  return checkedAtSha !== null && head !== null && checkedAtSha !== head;
}

/** A fact of one PR as it was at the last read, and as it is now. Null means no read yet. */
export type QueueFacts = { state: string | null; head: string | null; ci: CiState | null; files: string[] } | null;

/**
 * The changes a read makes that can change the Architect's opinion: a PR is new, its head moved, it merged, its CI went from
 * pass to fail or back, or it now changes a file that another open PR changes (a new overlap). A pending-to-pending change, or
 * a PR that stays as it was, is no change. `others` are the other open PRs of the initiative with their files.
 */
export function queueChanges(
  prev: QueueFacts,
  next: { number: number; state: string; head: string | null; ci: CiState | null; files: string[] },
  others: { number: number; files: string[] }[],
): { kind: 'new' | 'new_head' | 'merged' | 'ci' | 'overlap'; detail: string }[] {
  const out: { kind: 'new' | 'new_head' | 'merged' | 'ci' | 'overlap'; detail: string }[] = [];
  if (!prev) {
    if (next.state === 'OPEN') out.push({ kind: 'new', detail: 'a new open PR' });
    return out;
  }
  if (prev.head && next.head && prev.head !== next.head) out.push({ kind: 'new_head', detail: `head ${prev.head.slice(0, 7)} to ${next.head.slice(0, 7)}` });
  if (prev.state === 'OPEN' && next.state === 'MERGED') out.push({ kind: 'merged', detail: 'merged' });
  const settled = (c: CiState | null) => c === 'pass' || c === 'fail';
  if (settled(prev.ci) && settled(next.ci) && prev.ci !== next.ci) out.push({ kind: 'ci', detail: `CI ${prev.ci} to ${next.ci}` });
  if (next.state === 'OPEN') {
    for (const o of others) {
      const now = next.files.some((f) => o.files.includes(f));
      const before = (prev.files ?? []).some((f) => o.files.includes(f));
      if (now && !before) out.push({ kind: 'overlap', detail: `changes a file of #${o.number}` });
    }
  }
  return out;
}

/** Events older than this window send one wake for their initiative. */
export const WAKE_WINDOW_MS = 2 * 60_000;

/** The initiatives whose oldest pending event is past the window. Each appears once, however many events it holds. */
export function dueInitiatives(oldest: { initiative_id: string; at: Date }[], now: Date): string[] {
  return oldest.filter((o) => now.getTime() - o.at.getTime() >= WAKE_WINDOW_MS).map((o) => o.initiative_id);
}

// ---------------------------------------------------------------- approval (only people count)

export type ReviewState = 'approved' | 'changes_requested' | 'none';

/**
 * Bots that post under a plain login, with no `[bot]` suffix (Cursor's reviewer is `cursor`). GitHub marks a bot only in its
 * GraphQL type, which the read does not ask for, so a bot that is not here and has no suffix is still counted as a person.
 */
const PLAIN_BOT_LOGINS = new Set(['cursor', 'bugbot', 'cursor-bugbot', 'copilot', 'github-copilot', 'copilot-pull-request-reviewer', 'dependabot', 'renovate', 'github-actions']);

/** A bot's login: GitHub's `[bot]` apps, and the reviewers in PLAIN_BOT_LOGINS. Its reviews never approve or block. */
export function isBotLogin(login: string): boolean {
  return /\[bot\]$/i.test(login) || PLAIN_BOT_LOGINS.has(login.toLowerCase()) || /^copilot-/i.test(login);
}

/**
 * The approval of a PR, from its reviews. Only people count, never bots. Each person's latest approval or changes request
 * counts (a comment does not change it; a dismissed review clears it). An approval counts only at the current head: a push
 * after it needs a new approval. Any person whose latest review asks for changes makes the PR changes_requested.
 */
export function reviewOf(reviews: z.infer<typeof ReviewSchema>[], head: string): { state: ReviewState; approvers: string[]; changers: string[] } {
  const ordered = [...reviews].sort((a, b) => String(a.submittedAt ?? '').localeCompare(String(b.submittedAt ?? '')));
  const latest = new Map<string, { state: string; oid: string | null }>();
  for (const r of ordered) {
    const login = r.author?.login;
    if (!login || isBotLogin(login)) continue;
    if (r.state === 'DISMISSED') latest.delete(login);
    else if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED') latest.set(login, { state: r.state, oid: r.commit?.oid ?? null });
  }
  const changers = [...latest].filter(([, v]) => v.state === 'CHANGES_REQUESTED').map(([login]) => login);
  const approvers = [...latest].filter(([, v]) => v.state === 'APPROVED' && v.oid === head).map(([login]) => login);
  const state: ReviewState = changers.length > 0 ? 'changes_requested' : approvers.length > 0 ? 'approved' : 'none';
  return { state, approvers, changers };
}

// ---------------------------------------------------------------- open review comments (people only)

/**
 * Review threads and whether each is resolved. Only GraphQL has the resolved state, so this is the one read of its kind: one
 * fixed query, read-only, for one PR. The first comment of a thread names who opened it.
 */
export const THREADS_QUERY =
  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { totalCount nodes { isResolved comments(first: 1) { nodes { author { login } } } } } } } }';

/** The argv of the thread read: `gh api graphql` with the fixed query and the owner, name and number as variables. */
export function threadsArgs(pr: number, slug: string): string[] {
  if (!Number.isInteger(pr) || pr < 1 || pr > 999_999_999) throw new Error('The PR number is not a positive integer.');
  if (!REPO_NAME.test(slug)) throw new Error('The repository is not an owner/name slug.');
  const [owner, name] = slug.split('/');
  return ['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${pr}`];
}

const ThreadsSchema = z.object({
  data: z.object({
    repository: z
      .object({
        pullRequest: z
          .object({
            reviewThreads: z.object({
              totalCount: z.number().int().min(0),
              nodes: z
                .array(
                  z.object({
                    isResolved: z.boolean(),
                    comments: z.object({ nodes: z.array(z.object({ author: z.object({ login: z.string().max(100) }).nullable() }).passthrough()).max(1) }),
                  }),
                )
                .max(100),
            }),
          })
          .nullable(),
      })
      .nullable(),
  }),
});

export type OpenComments = { by: { login: string; count: number }[]; truncated: boolean };

/**
 * The unresolved review threads a person opened, counted per person (most first). A bot's thread, a thread without an author and
 * a resolved thread are left out. `truncated` says the PR has more threads than the read kept. Null when the output is not that shape.
 */
export function openHumanThreads(stdout: string): OpenComments | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = ThreadsSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.data.repository?.pullRequest) return null;
  const threads = parsed.data.data.repository.pullRequest.reviewThreads;
  const counts = new Map<string, number>();
  for (const t of threads.nodes) {
    if (t.isResolved) continue;
    const login = t.comments.nodes[0]?.author?.login;
    if (!login || isBotLogin(login)) continue;
    counts.set(login, (counts.get(login) ?? 0) + 1);
  }
  return {
    by: [...counts].map(([login, count]) => ({ login, count })).sort((a, b) => b.count - a.count || a.login.localeCompare(b.login)),
    truncated: threads.totalCount > threads.nodes.length,
  };
}
