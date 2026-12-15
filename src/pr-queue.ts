import { cardOfJobOrParent, jobIdsOfInitiative } from './card-links.ts';
import type { Ctx } from './context.ts';
import { tx } from './context.ts';
import { exec, query, queryOne, type Conn } from './db.ts';
import { initiativeByKey } from './initiatives.ts';
import { conflict, newId } from './lib.ts';
import { parsePrUrl } from './gate-check.ts';
import {
  areaOf,
  ciOf,
  jiraKeyOf,
  migrationsOf,
  overlapOf,
  parsePrQueueOutput,
  prQueueArgs,
  syncAllowed,
  SYNC_MIN_GAP_MS,
  type CiState,
} from './pr-queue-facts.ts';

/**
 * The PR queue card of a room's Overview (src/pr-queue-facts.ts holds the pure rules). A sync asks the runner for one fixed
 * `gh pr view` per open pull request of the initiative's jobs; the runner posts the JSON back and it is stored as facts. The
 * server never runs gh. A sync replaces the earlier rows of each PR, so a late answer for a replaced row updates nothing.
 */

export type PrQueueRow = {
  number: number;
  title: string;
  jira: string | null;
  url: string;
  job_id: string;
  card_key: string | null;
  state: 'reading' | 'OPEN' | 'refused';
  draft: boolean | null;
  review_decision: string | null;
  head_sha: string | null;
  ci: CiState | null;
  ci_failed: string[];
  area: 'backend' | 'frontend' | 'both' | 'other' | null;
  migrations: string[];
  overlap: { pr: number; paths: string[] }[];
  blockers: { kind: string; responsible: string }[];
  read_at: string | null;
  error: string | null;
};

/** A DATETIME from the database: the driver gives a Date, but a string is read too. */
function toDate(v: unknown): Date {
  return v instanceof Date ? v : new Date(String(v));
}

/** Each PR of the initiative's jobs (its deliveries) gets one fresh row and one launch. Refused within a minute of the last sync. */
export async function requestPrQueueSync(ctx: Ctx, key: string) {
  const i = await initiativeByKey(ctx.pool, key);
  const last = await queryOne(ctx.pool, 'SELECT MAX(requested_at) AS at FROM initiative_pr_facts WHERE initiative_id = ?', [i.id]);
  const lastAt = last?.at ? toDate(last.at) : null;
  const now = ctx.clock.now();
  if (!syncAllowed(lastAt, now)) {
    const wait = Math.ceil((SYNC_MIN_GAP_MS - (now.getTime() - (lastAt as Date).getTime())) / 1000);
    throw conflict(`The PR queue was synced a moment ago. Sync again in ${wait} seconds.`);
  }
  const jobIds = await jobIdsOfInitiative(ctx.pool, i.id);
  const prs = jobIds.length === 0 ? [] : await query(ctx.pool, 'SELECT DISTINCT pr_url, job_id FROM deliveries WHERE job_id IN (?)', [jobIds]);
  const seen = new Set<string>();
  const queued: { pr_url: string; job_id: string }[] = [];
  for (const p of prs) {
    const url = String(p.pr_url);
    if (seen.has(url) || !parsePrUrl(url)) continue;
    seen.add(url);
    queued.push({ pr_url: url, job_id: String(p.job_id) });
  }
  await tx(ctx, async (conn) => {
    for (const q of queued) {
      await exec(conn, 'DELETE FROM initiative_pr_facts WHERE initiative_id = ? AND pr_url = ?', [i.id, q.pr_url]);
      const rowId = newId('pqf');
      await exec(conn, `INSERT INTO initiative_pr_facts (id, initiative_id, job_id, pr_url, requested_at) VALUES (?, ?, ?, ?, ?)`, [rowId, i.id, q.job_id, q.pr_url, now]);
      await exec(conn, `INSERT INTO launches (id, agent_id, kind, run_id, cwd, runtime, requested_at) VALUES (?, NULL, 'pr_queue', ?, '', 'gh', ?)`, [newId('lch'), rowId, now]);
    }
  });
  return { requested: queued.length };
}

/** The runner takes a pr_queue launch: the PR number and repository are read from the stored row now. */
export async function prQueueLaunch(conn: Conn, ctx: Ctx, l: { id: string; run_id: string; cwd: string }) {
  const now = ctx.clock.now();
  const finish = async (result: string) => {
    await exec(conn, 'UPDATE launches SET picked_at = ?, finished_at = ?, result = ? WHERE id = ?', [now, now, result, l.id]);
    return null;
  };
  const r = await queryOne(conn, 'SELECT pr_url, read_at FROM initiative_pr_facts WHERE id = ?', [l.run_id]);
  if (!r || r.read_at) return finish('cancelled: the row was replaced or already read');
  const pr = parsePrUrl(String(r.pr_url));
  if (!pr) return finish('failed: the stored pull request is not a GitHub URL');
  await exec(conn, 'UPDATE launches SET picked_at = ? WHERE id = ?', [now, l.id]);
  return { id: l.id, kind: 'pr_queue', runtime: 'gh', cwd: l.cwd, pr_number: pr.number, repo_slug: pr.slug };
}

/** The runner's `gh pr view` finished: the facts are stored. A launch that already finished is ignored. */
export async function recordPrQueueOutput(ctx: Ctx, launchId: string, body: { code: number | null; stdout: string; stderr: string }) {
  return tx(ctx, async (conn) => {
    const l = await queryOne(conn, `SELECT run_id, finished_at FROM launches WHERE id = ? AND kind = 'pr_queue'`, [launchId]);
    if (!l || l.finished_at) return { ok: true, recorded: false };
    const rowId = String(l.run_id);
    const now = ctx.clock.now();
    if (body.code !== 0) return storeFailure(conn, rowId, `gh exited with ${body.code ?? 'no code'}`, now);
    const out = parsePrQueueOutput(body.stdout);
    if (!out) return storeFailure(conn, rowId, 'The PR data was not in the expected shape.', now);
    const { ci, failed } = ciOf(out.statusCheckRollup);
    const paths = out.files.map((f) => f.path);
    await exec(
      conn,
      `UPDATE initiative_pr_facts SET read_at = ?, state = ?, draft = ?, review_decision = ?, head_sha = ?, merged_at = ?, title = ?,
         ci = ?, ci_failed = ?, files_json = ?, error = NULL WHERE id = ?`,
      [now, out.state, out.isDraft ? 1 : 0, out.reviewDecision, out.headRefOid, out.mergedAt, out.title.slice(0, 300), ci, failed.join(', ').slice(0, 2000), JSON.stringify(paths), rowId],
    );
    return { ok: true, recorded: true };
  });
}

async function storeFailure(conn: Conn, rowId: string, reason: string, now: Date) {
  await exec(conn, 'UPDATE initiative_pr_facts SET read_at = ?, error = ? WHERE id = ? AND read_at IS NULL', [now, reason.slice(0, 300), rowId]);
  return { ok: true, recorded: false };
}

/** A launch that finished without a stored read says why, so the card never shows a read as pending forever. */
export async function failPrQueue(conn: Conn, ctx: Ctx, launchId: string, reason: string) {
  const l = await queryOne(conn, `SELECT run_id FROM launches WHERE id = ? AND kind = 'pr_queue'`, [launchId]);
  if (!l) return;
  await exec(conn, 'UPDATE initiative_pr_facts SET read_at = ?, error = ? WHERE id = ? AND read_at IS NULL', [ctx.clock.now(), reason.slice(0, 300), l.run_id]);
}

/**
 * The card's rows: the open PRs of the initiative, with their facts, their card, their open blockers and their overlaps. A PR
 * not read yet is shown as reading. Merged and closed PRs are left out. The order is by PR number: the merge position is
 * the Architect's judgement, which a later change adds.
 */
export async function prQueueOf(ctx: Ctx, key: string) {
  const i = await initiativeByKey(ctx.pool, key);
  const facts = await query(ctx.pool, 'SELECT * FROM initiative_pr_facts WHERE initiative_id = ?', [i.id]);
  const shown = facts.filter((f) => !f.read_at || f.state === 'OPEN' || f.error);
  const parsed = shown.map((f) => {
    const pr = parsePrUrl(String(f.pr_url));
    const paths: string[] = f.files_json ? (JSON.parse(String(f.files_json)) as string[]) : [];
    return { f, number: pr?.number ?? 0, paths };
  });
  const overlaps = overlapOf(parsed.filter((p) => p.f.state === 'OPEN').map((p) => ({ number: p.number, paths: p.paths })));
  const rows: PrQueueRow[] = [];
  for (const { f, number, paths } of parsed) {
    const title = f.title ? String(f.title) : '';
    const cardOf = await cardOfJobOrParent(ctx.pool, String(f.job_id));
    const blockers = await query(ctx.pool, 'SELECT kind, responsible FROM blockers WHERE job_id = ? AND resolved_at IS NULL', [f.job_id]);
    rows.push({
      number,
      title,
      jira: jiraKeyOf(title),
      url: String(f.pr_url),
      job_id: String(f.job_id),
      card_key: cardOf?.card_key ?? null,
      state: !f.read_at ? 'reading' : f.error ? 'refused' : 'OPEN',
      draft: f.draft === null || f.draft === undefined ? null : Boolean(f.draft),
      review_decision: f.review_decision ? String(f.review_decision) : null,
      head_sha: f.head_sha ? String(f.head_sha).slice(0, 7) : null,
      ci: (f.ci as CiState | null) ?? null,
      ci_failed: f.ci_failed ? String(f.ci_failed).split(', ').filter(Boolean) : [],
      area: paths.length ? areaOf(paths) : null,
      migrations: migrationsOf(paths),
      overlap: overlaps.get(number) ?? [],
      blockers: blockers.map((b) => ({ kind: String(b.kind), responsible: String(b.responsible) })),
      read_at: f.read_at ? toDate(f.read_at).toISOString() : null,
      error: f.error ? String(f.error) : null,
    });
  }
  rows.sort((a, b) => a.number - b.number);
  const last = facts.reduce<Date | null>((m, f) => (!m || toDate(f.requested_at) > m ? toDate(f.requested_at) : m), null);
  const now = ctx.clock.now();
  return {
    key: i.key,
    rows,
    last_sync_at: last ? last.toISOString() : null,
    sync_available_at: last && !syncAllowed(last, now) ? new Date(last.getTime() + SYNC_MIN_GAP_MS).toISOString() : null,
  };
}
