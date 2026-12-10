import type { Ctx } from './context.ts';
import { query } from './db.ts';

/** Restricts the feed to the events of these jobs (never empty-means-all), and optionally leaves out events a researcher wrote. */
export type FeedFilter = { jobIds: string[]; noResearcher?: boolean };

const FEED_TYPES = ['refinement.staff_posted', 'refinement.proposal_updated', 'refinement.approved', 'report.submitted', 'report.published', 'job_request.created', 'job_request.cancelled', 'artifact.recorded', 'review.submitted', 'review.verdict', 'delivery.reported', 'delivery.confirmed', 'job.status', 'message.posted', 'announcement.posted', 'question.opened', 'decision.recorded', 'blocker.raised'];

/** Short one-line notices for the Client: who did what on which job, with a link. No details. */
export async function feed(ctx: Ctx, filter?: FeedFilter) {
  // An explicit filter is never read as "no filter": an empty job list is an empty feed.
  if (filter && filter.jobIds.length === 0) return [];
  const where = filter ? ` AND e.job_id IN (?)${filter.noResearcher ? " AND (a.role IS NULL OR a.role <> 'researcher')" : ''}` : '';
  const rows = await query(
    ctx.pool,
    `SELECT e.id, e.type, e.job_id, e.thread_id, e.actor, e.payload, e.created_at, a.nickname, a.role, j.linear_identifier
     FROM events e LEFT JOIN agents a ON a.id = e.actor LEFT JOIN jobs j ON j.id = e.job_id
     WHERE e.type IN (?)${where} ORDER BY e.id DESC LIMIT 300`,
    filter ? [FEED_TYPES, filter.jobIds] : [FEED_TYPES],
  );
  const items = [];
  for (const r of rows) {
    const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : (r.payload ?? {});
    const who = r.actor === 'client' ? 'Client' : r.actor === 'scheduler' ? 'Scheduler' : r.nickname ? `${r.nickname} (${r.role})` : r.actor;
    const job = r.linear_identifier ?? 'a job';
    const jobLink = r.job_id ? `#/jobs/${r.job_id}` : null;
    let text: string | null = null;
    let link = jobLink;
    switch (r.type) {
      case 'artifact.recorded':
        text = `${who} ${p.kind === 'pr' ? 'opened or updated PR' : p.kind === 'branch' ? 'created branch' : 'pushed'} ${p.label} on ${job}`;
        link = p.url;
        break;
      case 'review.submitted':
        text = `${who} finished work on ${job} (review round ${p.round})`;
        break;
      case 'review.verdict':
        text = `${who} reviewed ${job}: ${p.outcome}`;
        break;
      case 'delivery.reported':
        text = `${who} reported delivery on ${job}`;
        break;
      case 'delivery.confirmed':
        text = `${who} confirmed delivery on ${job}`;
        break;
      case 'job.status':
        if (p.to === 'done') text = `${job} is done`;
        else if (p.to === 'blocked') text = `${job} is blocked`;
        break;
      case 'message.posted':
        if (r.role === 'researcher') text = `${who} commented on ${job}`;
        link = r.thread_id ? `#/threads/${r.thread_id}` : jobLink;
        break;
      case 'announcement.posted':
        text = `${who} worked out loud on ${job} (${p.announcement_kind ?? 'pickup'})`;
        link = r.thread_id ? `#/threads/${r.thread_id}` : jobLink;
        break;
      case 'question.opened':
        text = `${who} asked a question on ${job}`;
        link = r.thread_id ? `#/threads/${r.thread_id}` : jobLink;
        break;
      case 'decision.recorded':
        text = `${who} recorded a decision on ${job}`;
        link = r.thread_id ? `#/threads/${r.thread_id}` : jobLink;
        break;
      case 'refinement.staff_posted':
        text = `${who} wrote on ${job} while refining it`;
        link = r.thread_id ? `#/threads/${r.thread_id}` : jobLink;
        break;
      case 'refinement.proposal_updated':
        text = `${who} updated the proposal for ${job}`;
        break;
      case 'refinement.approved':
        text = `Client approved the criteria for ${job}`;
        break;
      case 'report.submitted':
        text = `${who} submitted report version ${p.version} on ${job}`;
        break;
      case 'report.published':
        text = `${who} published report version ${p.version} of ${job}`;
        break;
      case 'job_request.created':
        if (p.mode === 'takeover') {
          text = `Client asked for a new Staff to take over ${job}`;
          link = jobLink;
          break;
        }
        text = `Client asked to start a ${p.kind === 'research' ? 'research job' : p.mode === 'link' ? 'job from a ticket link' : 'job from a prompt'}`;
        link = '#/new';
        break;
      case 'job_request.cancelled':
        text = 'Client cancelled a job request before it started';
        link = '#/new';
        break;
      case 'blocker.raised':
        text = `${who} raised a ${String(p.kind ?? 'blocker').replaceAll('_', ' ')} blocker on ${job}`;
        link = '#/queue';
        break;
    }
    if (text) items.push({ id: Number(r.id), type: r.type, at: r.created_at, text, link, job_id: r.job_id });
    if (items.length >= 150) break;
  }
  return items;
}
