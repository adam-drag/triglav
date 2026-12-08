import { tx, type Ctx } from './context.ts';
import { exec, query, queryOne, type Conn } from './db.ts';
import { emit } from './events.ts';
import { latestStarts } from './initiative-jobs.ts';
import { cancelJobTreeIn } from './jobs.ts';
import { assertNoSecrets, conflict, invalid, notFound } from './lib.ts';
import { ARCHITECT_ACTIONS, publishAction } from './operator-actions.ts';
import { publish, publishReplies } from './chat-queue.ts';

/**
 * Cancel a project and restore it (card project-cancel, decision D13). A cancelled project has `initiatives.status =
 * 'archived'`; the dashboard calls it Cancelled. Both are Client-session routes with no agent tool, so an agent cannot reach
 * them. Every write that already refuses a project that is not active keeps refusing it.
 */

export const MAX_CANCEL_REASON = 500;
/** What the confirm may list: above the 600 blocks a design allows, so the list the preview returns is always accepted. */
export const MAX_LISTED = 1000;
const CLOSED = ['done', 'cancelled'];
const OPEN_REQUEST = ['queued', 'started'];

type SubJob = { id: string; identifier: string | null; title: string; status: string };
type Open = { jobs: (SubJob & { card_key: string; subjobs: SubJob[] })[]; starting: { card_key: string; request_id: string }[] };

const subJobOf = (c: Record<string, unknown>): SubJob => ({ id: String(c.id), identifier: (c.linear_identifier as string | null) ?? null, title: String(c.title), status: String(c.status) });

/**
 * What a cancel would stop: the open implementation jobs that this project's cards started (the latest start of each card)
 * with their open subjobs, and the starts that have no job yet. A job here is the root of its card's request.
 */
async function openWork(conn: Conn, initiativeId: string): Promise<Open> {
  const out: Open = { jobs: [], starting: [] };
  for (const s of (await latestStarts(conn, initiativeId)).values()) {
    const r = await queryOne(conn, 'SELECT id, status, job_id, dismissed_at FROM job_requests WHERE id = ?', [s.request_id]);
    if (!r) continue;
    if (!r.job_id) {
      if (OPEN_REQUEST.includes(String(r.status)) && !r.dismissed_at) out.starting.push({ card_key: s.card_key, request_id: String(r.id) });
      continue;
    }
    const j = await queryOne(conn, 'SELECT id, linear_identifier, title, status FROM jobs WHERE id = ?', [r.job_id]);
    if (!j) continue;
    const subs = (await query(conn, 'SELECT id, linear_identifier, title, status FROM jobs WHERE parent_job_id = ? ORDER BY created_at', [j.id])).filter((c) => !CLOSED.includes(String(c.status)));
    if (CLOSED.includes(String(j.status))) {
      // A closed parent (a cancelled split) can still have a subjob that was reopened for delivery: each is its own entry.
      for (const c of subs) out.jobs.push({ ...subJobOf(c), card_key: s.card_key, subjobs: [] });
      continue;
    }
    out.jobs.push({ ...subJobOf(j), card_key: s.card_key, subjobs: subs.map(subJobOf) });
  }
  return out;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && b.every((x) => a.includes(x));

/** The confirm's list: what cancelling the project would cancel. Read only; the cancel reads it again under the lock. */
export async function cancelPreview(ctx: Ctx, key: string) {
  const i = await queryOne(ctx.pool, 'SELECT id, `key`, title, status FROM initiatives WHERE `key` = ?', [key]);
  if (!i) throw notFound(`Initiative ${key}`);
  const open = await openWork(ctx.pool, String(i.id));
  return { key: String(i.key), title: String(i.title), status: String(i.status), jobs: open.jobs, starting: open.starting };
}

/**
 * Cancels the project in one transaction. The row is locked first (the order Start uses: the initiative, then its jobs) and
 * the status is set before anything that could wake the Architect, so a failure anywhere leaves the project active and its
 * jobs as they were. When the confirm sends what it listed, the open work read under the lock must be exactly that, so a job
 * that appeared after the Client read the confirm is never cancelled unseen. Only the top-level jobs and the starts are compared: a subjob that Staff opens under a listed job meanwhile is cancelled with its parent, as the job page's Cancel does.
 */
export async function cancelInitiative(ctx: Ctx, key: string, rawReason?: string | null, listed?: { jobs: string[]; starts: string[] }) {
  const reason = rawReason?.trim() || null;
  if (reason) {
    if (reason.length > MAX_CANCEL_REASON) throw invalid(`The reason is longer than ${MAX_CANCEL_REASON} characters.`);
    assertNoSecrets(reason);
  }
  const expired: string[] = [];
  const result = await tx(ctx, async (conn) => {
    const i = await queryOne(conn, 'SELECT id, `key`, status, chat_id FROM initiatives WHERE `key` = ? FOR UPDATE', [key]);
    if (!i) throw notFound(`Initiative ${key}`);
    if (i.status !== 'active') throw conflict(`Initiative ${i.key} is ${i.status}, so it cannot be cancelled.`);
    // Compared before anything is written, as sets of job ids and of starts with no job (subjobs may come and go).
    const open = await openWork(conn, String(i.id));
    if (listed && (!sameSet(listed.jobs, open.jobs.map((j) => j.id)) || !sameSet(listed.starts, open.starting.map((x) => x.request_id)))) {
      throw conflict('The open work changed. Reload and confirm again.');
    }
    const now = ctx.clock.now();
    // Status first: a wake that a job cancel below would queue sees a project that is not active and does nothing.
    await exec(conn, `UPDATE initiatives SET status = 'archived', cancel_reason = ?, cancelled_at = ?, auto_mode_until = NULL, auto_mode_refusals = 0, architect_wake_pending = NULL, updated_at = ? WHERE id = ?`, [reason, now, now, i.id]);

    // The Architect's pending Confirm cards expire, each through its own close step (a revision's card closes its revision).
    if (i.chat_id) {
      const cards = await query(conn, `SELECT id, kind, args FROM chat_actions WHERE chat_id = ? AND state = 'pending' FOR UPDATE`, [i.chat_id]);
      for (const a of cards) {
        await exec(conn, `UPDATE chat_actions SET state = 'expired', decided_at = ? WHERE id = ?`, [now, a.id]);
        const def = ARCHITECT_ACTIONS[String(a.kind)];
        if (def?.close) await def.close(conn, ctx, def.schema.parse(JSON.parse(String(a.args))), 'expired');
        expired.push(String(a.id));
      }
    }
    if (i.chat_id) {
      // A card the Client already confirmed, or an auto-mode action, that has not reported back is failed here, so its result
      // never wakes the stopped Architect (finishHostAction acts only on a running card). A host command not yet taken is dropped.
      for (const r of await query(conn, `SELECT id FROM chat_actions WHERE chat_id = ? AND state = 'running'`, [i.chat_id])) expired.push(String(r.id));
      await exec(conn, `UPDATE chat_actions SET state = 'failed', result = 'The project was cancelled before this finished.' WHERE chat_id = ? AND state = 'running'`, [i.chat_id]);
      await exec(conn, `UPDATE chat_commands SET taken_at = ? WHERE chat_id = ? AND kind = 'host' AND taken_at IS NULL`, [now, i.chat_id]);
    }
    // A revision that has no card left to answer it.
    await exec(conn, `UPDATE initiative_revisions SET state = 'expired', decided_at = ? WHERE initiative_id = ? AND state = 'pending'`, [now, i.id]);

    for (const j of open.jobs) await cancelJobTreeIn(conn, ctx, j.id, 'client', reason ? `Project cancelled: ${reason}` : 'Project cancelled');
    for (const s of open.starting) await cancelStart(conn, ctx, s.request_id);

    if (i.chat_id) {
      // Nothing queued for the Architect runs, its process stops, and the chat does not claim to be working.
      await exec(conn, `UPDATE chat_commands SET taken_at = ? WHERE chat_id = ? AND kind = 'send' AND taken_at IS NULL`, [now, i.chat_id]);
      await exec(conn, `INSERT INTO chat_commands (chat_id, kind, created_at) VALUES (?, 'stop', ?)`, [i.chat_id, now]);
      await exec(conn, `UPDATE chats SET state = 'stopped', suggested_replies = NULL WHERE id = ?`, [i.chat_id]);
    }
    await emit(conn, ctx, { type: 'initiative.cancelled', actor: 'client', targets: [], payload: { initiative_id: i.id, key: i.key, jobs: open.jobs.length, starting: open.starting.length, reason } });
    return { ok: true, key: String(i.key), status: 'archived', cancelled_jobs: open.jobs.length, cancelled_starts: open.starting.length, chat_id: (i.chat_id as string | null) ?? null };
  });
  for (const id of expired) await publishAction(ctx, id);
  const { chat_id: chatId, ...out } = result;
  if (chatId) {
    publish(chatId, { type: 'state', state: 'stopped' });
    publishReplies(chatId, null);
  }
  return out;
}

/**
 * A card start that has no job yet: its request is closed so no Staff registers a job for it. A request the runner has not
 * picked up is cancelled with its launch, as the Client's own cancel does; one the runner took is dismissed, and register_job
 * refuses a dismissed request.
 */
async function cancelStart(conn: Conn, ctx: Ctx, requestId: string) {
  const r = await queryOne(conn, 'SELECT id, status, job_id, launch_id, dismissed_at FROM job_requests WHERE id = ? FOR UPDATE', [requestId]);
  if (!r || r.dismissed_at) return;
  // A job registered after the snapshot above is cancelled with its subjobs, as any open job of the project.
  if (r.job_id) return cancelJobTreeIn(conn, ctx, String(r.job_id), 'client', 'Project cancelled');
  const now = ctx.clock.now();
  const l = r.launch_id ? await queryOne(conn, 'SELECT picked_at, finished_at FROM launches WHERE id = ? FOR UPDATE', [r.launch_id]) : null;
  if (r.status === 'queued' && l && !l.picked_at && !l.finished_at) {
    await exec(conn, `UPDATE launches SET finished_at = ?, result = 'cancelled: the project was cancelled' WHERE id = ?`, [now, r.launch_id]);
    await exec(conn, `UPDATE job_requests SET status = 'cancelled', updated_at = ?, dismissed_at = ? WHERE id = ?`, [now, now, requestId]);
  } else {
    await exec(conn, `UPDATE job_requests SET dismissed_at = ?, updated_at = ? WHERE id = ?`, [now, now, requestId]);
  }
  await emit(conn, ctx, { type: 'job_request.cancelled', actor: 'client', payload: { request_id: requestId } });
}

/** Restore: active again. Cancelled jobs stay cancelled and auto mode stays off; the Client starts cards again from the Plan tab. */
export async function restoreInitiative(ctx: Ctx, key: string) {
  return tx(ctx, async (conn) => {
    const i = await queryOne(conn, 'SELECT id, `key`, status FROM initiatives WHERE `key` = ? FOR UPDATE', [key]);
    if (!i) throw notFound(`Initiative ${key}`);
    if (i.status !== 'archived') throw conflict(`Initiative ${i.key} is ${i.status}, so there is nothing to restore.`);
    await exec(conn, `UPDATE initiatives SET status = 'active', cancel_reason = NULL, cancelled_at = NULL, updated_at = ? WHERE id = ?`, [ctx.clock.now(), i.id]);
    await emit(conn, ctx, { type: 'initiative.restored', actor: 'client', targets: [], payload: { initiative_id: i.id, key: i.key } });
    return { ok: true, key: String(i.key), status: 'active' };
  });
}
