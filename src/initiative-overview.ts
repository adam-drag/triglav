import { listAgents } from './agents.ts';
import { jobIdsOfInitiative } from './card-links.ts';
import type { Ctx } from './context.ts';
import { query } from './db.ts';
import { feed } from './feed.ts';
import { cardStatesOf } from './initiative-jobs.ts';
import { initiativeByKey } from './initiatives.ts';
import { listJobs } from './jobs.ts';

/** Lines of recent activity the Overview tab shows. */
export const OVERVIEW_ACTIVITY = 10;
const CLOSED = ['done', 'cancelled'];

/**
 * What the room's Overview tab shows, for one initiative: its card states, its jobs (jobIdsOfInitiative: card jobs, retries and
 * subjobs, with the columns Home's job table reads), the Staff and Seniors on its open jobs whatever their presence, and the latest
 * activity of those jobs only. Everything is keyed on the job id set. An empty set is an empty tab, never "no filter".
 * Unknown key: 404 from initiativeByKey.
 */
export async function initiativeOverview(ctx: Ctx, key: string) {
  const i = await initiativeByKey(ctx.pool, key);
  const cards = await cardStatesOf(ctx.pool, i);
  const states: Record<string, number> = {};
  for (const c of cards) states[c.state] = (states[c.state] ?? 0) + 1;
  const ids = await jobIdsOfInitiative(ctx.pool, i.id);
  const jobs = await listJobs(ctx, ids);
  const open = jobs.filter((j) => !CLOSED.includes(String(j.status)));
  const openIds = open.map((j) => String(j.id));
  // Staff (the owner of an open job) and Seniors (a held implement assignment on one). Researchers and reviewers are left out.
  const wanted = new Set<string>();
  for (const j of open) if (j.staff_agent_id) wanted.add(String(j.staff_agent_id));
  if (openIds.length > 0) {
    const held = await query(ctx.pool, "SELECT DISTINCT owner_agent_id FROM assignments WHERE kind = 'implement' AND status = 'held' AND job_id IN (?)", [openIds]);
    for (const h of held) if (h.owner_agent_id) wanted.add(String(h.owner_agent_id));
  }
  const seen = new Set<string>();
  const agents = (wanted.size === 0 ? [] : await listAgents(ctx, { includeInactive: true }))
    .filter((a) => wanted.has(a.id) && (a.role === 'staff' || a.role === 'senior') && !seen.has(a.id) && seen.add(a.id))
    .map((a) => ({ id: a.id, nickname: a.nickname, role: a.role, presence: a.presence }));
  const activity = (await feed(ctx, { jobIds: ids, noResearcher: true })).slice(0, OVERVIEW_ACTIVITY);
  return {
    key: i.key,
    cards: { total: cards.length, states },
    jobs,
    jobs_running: open.length,
    jobs_closed: { done: jobs.filter((j) => j.status === 'done').length, cancelled: jobs.filter((j) => j.status === 'cancelled').length },
    open_blockers: jobs.reduce((n, j) => n + Number(j.open_blockers ?? 0), 0),
    agents,
    activity,
  };
}
