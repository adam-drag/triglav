import { cardOfJobOrParent, jobIdsOfInitiative } from './card-links.ts';
import type { Ctx } from './context.ts';
import { tx } from './context.ts';
import { exec, query, queryOne, type Conn, type Row } from './db.ts';
import { initiativeByKey } from './initiatives.ts';
import { conflict, invalid, newId } from './lib.ts';
import { wakeForPrQueue } from './architect-wake.ts';
import { parsePrUrl } from './gate-check.ts';
import {
  areaOf,
  ciOf,
  dueInitiatives,
  isStale,
  jiraKeyOf,
  judgementErrors,
  migrationsOf,
  overlapOf,
  parsePrQueueOutput,
  prQueueArgs,
  queueChanges,
  reviewOf,
  type ReviewState,
  openHumanThreads,
  type OpenComments,
  syncAllowed,
  SYNC_MIN_GAP_MS,
  type CiState,
  type JudgementItem,
  type QueueFacts,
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
  review: { state: ReviewState; approvers: string[]; changers: string[] } | null;
  /** Unresolved review threads opened by people, per person; null until a read that asked for them. */
  open_comments: OpenComments | null;
  head_sha: string | null;
  ci: CiState | null;
  ci_failed: string[];
  area: 'backend' | 'frontend' | 'both' | 'other' | null;
  migrations: string[];
  overlap: { pr: number; paths: string[] }[];
  blockers: { kind: string; responsible: string }[];
  read_at: string | null;
  error: string | null;
  /** The Architect's judgement, or null before one is written. `stale` when the head moved after it. */
  judgement: { position: number; risk: 'low' | 'medium' | 'high'; risk_note: string; client_calls: string[]; merge_condition: string; checked_at_sha: string; stale: boolean } | null;
};

function toDate(v: unknown): Date {
  return v instanceof Date ? v : new Date(String(v));
}

/** The number of a PR from its URL, or 0 when the URL is not one (never stored: the sync checks it). */
function numberOf(url: string): number {
  return parsePrUrl(url)?.number ?? 0;
}

/** A comma-separated list of logins from a row, or none. */
function namesOf(v: unknown): string[] {
  return v ? String(v).split(', ').filter(Boolean) : [];
}

function filesOf(json: unknown): string[] {
  return json ? (JSON.parse(String(json)) as string[]) : [];
}

/** The last read of a row: from its own columns once read, else the ones it carried over. Null when no read was ever made. */
function lastReadOf(old: Row | null | undefined): (QueueFacts & object) | null {
  if (!old) return null;
  const read = old.read_at ? { state: old.state, head: old.head_sha, ci: old.ci, files: filesOf(old.files_json) } : { state: old.prev_state, head: old.prev_head_sha, ci: old.prev_ci, files: filesOf(old.prev_files_json) };
  return read.state ? { state: String(read.state), head: read.head ? String(read.head) : null, ci: (read.ci as CiState | null) ?? null, files: read.files } : null;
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
      // The last read before this sync goes onto the new row, so the read that answers this sync can be compared with it.
      const old = await queryOne(conn, 'SELECT state, head_sha, ci, files_json, read_at, prev_state, prev_head_sha, prev_ci, prev_files_json FROM initiative_pr_facts WHERE initiative_id = ? AND pr_url = ? ORDER BY requested_at DESC LIMIT 1', [i.id, q.pr_url]);
      const prev = lastReadOf(old);
      await exec(conn, 'DELETE FROM initiative_pr_facts WHERE initiative_id = ? AND pr_url = ?', [i.id, q.pr_url]);
      const rowId = newId('pqf');
      await exec(
        conn,
        `INSERT INTO initiative_pr_facts (id, initiative_id, job_id, pr_url, requested_at, prev_state, prev_head_sha, prev_ci, prev_files_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [rowId, i.id, q.job_id, q.pr_url, now, prev?.state ?? null, prev?.head ?? null, prev?.ci ?? null, prev ? JSON.stringify(prev.files) : null],
      );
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
export async function recordPrQueueOutput(
  ctx: Ctx,
  launchId: string,
  body: { code: number | null; stdout: string; stderr: string; threads?: { code: number | null; stdout: string; stderr: string } },
) {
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
    const review = reviewOf(out.reviews, out.headRefOid);
    // The thread read answers only when the PR read did: a read that failed its threads keeps the count as it was (null for a new row).
    const openComments = body.threads && body.threads.code === 0 ? openHumanThreads(body.threads.stdout) : null;
    await exec(
      conn,
      `UPDATE initiative_pr_facts SET read_at = ?, state = ?, draft = ?, review_decision = ?, approvers = ?, changers = ?, open_comments = ?, head_sha = ?, merged_at = ?, title = ?,
         ci = ?, ci_failed = ?, files_json = ?, error = NULL WHERE id = ?`,
      [now, out.state, out.isDraft ? 1 : 0, review.state, review.approvers.join(', ').slice(0, 300), review.changers.join(', ').slice(0, 300), openComments ? JSON.stringify(openComments) : null, out.headRefOid, out.mergedAt, out.title.slice(0, 300), ci, failed.join(', ').slice(0, 2000), JSON.stringify(paths), rowId],
    );
    // What changed since the last read, for the Architect's next wake (src/pr-queue.ts flushPrQueueWakes). Other PRs are the open ones read.
    const row = await queryOne(conn, 'SELECT initiative_id, pr_url, prev_state, prev_head_sha, prev_ci, prev_files_json FROM initiative_pr_facts WHERE id = ?', [rowId]);
    if (row) {
      const others = await query(conn, `SELECT pr_url, files_json FROM initiative_pr_facts WHERE initiative_id = ? AND pr_url <> ? AND state = 'OPEN' AND read_at IS NOT NULL`, [row.initiative_id, row.pr_url]);
      const prev = lastReadOf({ read_at: null, prev_state: row.prev_state, prev_head_sha: row.prev_head_sha, prev_ci: row.prev_ci, prev_files_json: row.prev_files_json });
      const changes = queueChanges(prev, { number: numberOf(String(row.pr_url)), state: out.state, head: out.headRefOid, ci, files: paths }, others.map((o) => ({ number: numberOf(String(o.pr_url)), files: filesOf(o.files_json) })));
      for (const c of changes) {
        await exec(conn, 'INSERT INTO initiative_pr_queue_events (id, initiative_id, pr_number, kind, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)', [newId('pqe'), row.initiative_id, numberOf(String(row.pr_url)), c.kind, c.detail.slice(0, 200), now]);
      }
    }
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
  const judged = await judgementsOf(ctx.pool, i.id);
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
      open_comments: f.open_comments ? (JSON.parse(String(f.open_comments)) as OpenComments) : null,
      review: f.review_decision ? { state: String(f.review_decision) as ReviewState, approvers: namesOf(f.approvers), changers: namesOf(f.changers) } : null,
      head_sha: f.head_sha ? String(f.head_sha).slice(0, 7) : null,
      ci: (f.ci as CiState | null) ?? null,
      ci_failed: f.ci_failed ? String(f.ci_failed).split(', ').filter(Boolean) : [],
      area: paths.length ? areaOf(paths) : null,
      migrations: migrationsOf(paths),
      overlap: overlaps.get(number) ?? [],
      blockers: blockers.map((b) => ({ kind: String(b.kind), responsible: String(b.responsible) })),
      read_at: f.read_at ? toDate(f.read_at).toISOString() : null,
      error: f.error ? String(f.error) : null,
      judgement: judgementView(judged.get(String(f.pr_url)), f.head_sha ? String(f.head_sha) : null),
    });
  }
  // Judged PRs by their merge position first, then the rest by PR number.
  rows.sort((a, b) => (a.judgement && b.judgement ? a.judgement.position - b.judgement.position : a.judgement ? -1 : b.judgement ? 1 : a.number - b.number));
  const last = facts.reduce<Date | null>((m, f) => (!m || toDate(f.requested_at) > m ? toDate(f.requested_at) : m), null);
  const now = ctx.clock.now();
  return {
    key: i.key,
    rows,
    last_sync_at: last ? last.toISOString() : null,
    sync_available_at: last && !syncAllowed(last, now) ? new Date(last.getTime() + SYNC_MIN_GAP_MS).toISOString() : null,
  };
}

/** The judgement rows of an initiative, by PR URL. */
async function judgementsOf(conn: Conn, initiativeId: string): Promise<Map<string, Row>> {
  const rows = await query(conn, 'SELECT * FROM initiative_pr_judgements WHERE initiative_id = ?', [initiativeId]);
  return new Map(rows.map((r) => [String(r.pr_url), r]));
}

function judgementView(j: Row | undefined, head: string | null): PrQueueRow['judgement'] {
  if (!j) return null;
  const checked = String(j.checked_at_sha);
  return {
    position: Number(j.position),
    risk: String(j.risk) as 'low' | 'medium' | 'high',
    risk_note: String(j.risk_note),
    client_calls: JSON.parse(String(j.client_calls)) as string[],
    merge_condition: String(j.merge_condition),
    checked_at_sha: checked,
    stale: isStale(checked, head),
  };
}

/**
 * The Architect's update_pr_queue. The call is checked first (judgementErrors): each PR is an open PR of this initiative that
 * has been read, named once, judged at its current head, with unique positions. Nothing is written when one item is refused.
 * Each change keeps its history row (who, when, before and after). A fact is never changed here.
 */
export async function writeJudgements(ctx: Ctx, writerId: string, initiativeId: string, items: JudgementItem[]) {
  return tx(ctx, async (conn) => {
    const rows = await query(conn, `SELECT pr_url, head_sha FROM initiative_pr_facts WHERE initiative_id = ? AND read_at IS NOT NULL AND state = 'OPEN' AND error IS NULL`, [initiativeId]);
    const queue = rows.map((r) => ({ number: numberOf(String(r.pr_url)), head: r.head_sha ? String(r.head_sha) : null, url: String(r.pr_url) }));
    const errors = judgementErrors(items, queue);
    if (errors.length > 0) throw invalid(errors.join(' '));
    const now = ctx.clock.now();
    for (const it of items) {
      const url = queue.find((q) => q.number === it.pr)!.url;
      const before = await queryOne(conn, 'SELECT position, risk, risk_note, client_calls, merge_condition, checked_at_sha FROM initiative_pr_judgements WHERE initiative_id = ? AND pr_url = ?', [initiativeId, url]);
      const after = { position: it.position, risk: it.risk, risk_note: it.risk_note, client_calls: it.client_calls, merge_condition: it.merge_condition, checked_at_sha: it.checked_at_sha };
      await exec(
        conn,
        `INSERT INTO initiative_pr_judgements (initiative_id, pr_url, position, risk, risk_note, client_calls, merge_condition, checked_at_sha, written_by, written_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE position = VALUES(position), risk = VALUES(risk), risk_note = VALUES(risk_note), client_calls = VALUES(client_calls),
           merge_condition = VALUES(merge_condition), checked_at_sha = VALUES(checked_at_sha), written_by = VALUES(written_by), written_at = VALUES(written_at)`,
        [initiativeId, url, it.position, it.risk, it.risk_note, JSON.stringify(it.client_calls), it.merge_condition, it.checked_at_sha, writerId, now],
      );
      await exec(conn, 'INSERT INTO initiative_pr_judgement_history (id, initiative_id, pr_url, written_by, written_at, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        newId('pqh'),
        initiativeId,
        url,
        writerId,
        now,
        before ? JSON.stringify({ ...before, client_calls: JSON.parse(String(before.client_calls)) }) : null,
        JSON.stringify(after),
      ]);
    }
    return { written: items.length };
  });
}

/**
 * Sends the queue's pending changes once each initiative's oldest change is two minutes old: one wake per initiative, listing
 * the PR numbers and what changed, as data. Runs in the scheduler tick, before the Architect's wake flush.
 */
export async function flushPrQueueWakes(ctx: Ctx) {
  const now = ctx.clock.now();
  const oldest = await query(ctx.pool, 'SELECT initiative_id, MIN(created_at) AS at FROM initiative_pr_queue_events GROUP BY initiative_id', []);
  const due = dueInitiatives(oldest.map((o) => ({ initiative_id: String(o.initiative_id), at: toDate(o.at) })), now);
  for (const initiativeId of due) {
    await tx(ctx, async (conn) => {
      const events = await query(conn, 'SELECT id, pr_number, kind, detail FROM initiative_pr_queue_events WHERE initiative_id = ? ORDER BY created_at FOR UPDATE', [initiativeId]);
      if (events.length === 0) return;
      await exec(conn, 'DELETE FROM initiative_pr_queue_events WHERE id IN (?)', [events.map((e) => String(e.id))]);
      const lines = [...new Set(events.map((e) => `PR #${Number(e.pr_number)} ${String(e.detail)}`))];
      await wakeForPrQueue(conn, ctx, initiativeId, lines.join('; '));
    });
  }
}
