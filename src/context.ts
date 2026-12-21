import { EventEmitter } from 'node:events';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { withTx } from './db.ts';
import type { Clock } from './lib.ts';
import type { LinearSource } from './linear.ts';
import type { FigmaSource } from './figma.ts';
import type { BuildkiteSource } from './buildkite.ts';
import type { JiraSource } from './jira.ts';

/** Fixed policy values. They are constants until a real need for configuration appears. */
export const POLICY = {
  questionWindowDefaultSec: 180,
  questionWindowMinSec: 60,
  questionWindowMaxSec: 300,
  /** A researcher reply takes 1 to 2 minutes from the question (measured 2026-10-23); the review closes early when all answered. */
  planReviewWindowSec: 180,
  // Renewed by every Triglav call. Silent Seniors often stalled 25 to 30 minutes, and most of those that wrote again did so
  // within 10 minutes of expiry (2026-11-16 to 2026-11-23). 45 minutes covers that stall.
  leaseSec: 45 * 60,
  // Staff may take back a Senior's assignment (release_assignment) only after the Senior has shown no sign of life for this
  // long. Seniors have no transcript or busy report of their own, so the server sees only their calls and waits. It is below
  // leaseSec on purpose: Staff decides, and the scheduler never releases early, because silent Seniors stalled 25 to 30
  // minutes and then wrote again (2026-11-16 to 2026-11-23). The returning Senior is fenced.
  seniorSilentReleaseSec: 30 * 60,
  spawnTicketSec: 30 * 60,
  presenceActiveSec: 2 * 60,
  presenceOfflineSec: 15 * 60,
  // An unavailable_owner blocker is hidden from the Client's decision list while a Resume card covers its Staff. Open this
  // long, it is shown there anyway. Seen 2026-11-20: one job's blocker stayed hidden for 21 days behind that card.
  staffOfflineAttentionSec: 30 * 60,
  // A claude-code session inactive this long is not coming back: flagUnavailableStaff has long since reassigned its
  // job (presenceOfflineSec), and it is well past the longest legitimate silent wait (waitMaxSec). Past this point
  // reapAbandonedSessions (scheduler) queues the host runner to stop its process, so it stops holding host memory.
  // Seen 2026-10-19: sessions that lost their MCP connection (or hit an API error) sat idle for days uncollected.
  reapAgentSessionSec: 2 * 60 * 60,
  // The host runner reports the Claude Code sessions that `claude agents --json` lists as busy every 60 s
  // (scripts/runner.ts). A report counts as working for three intervals, so one missed or late report does not flip
  // presence. A long Bash tool call writes no transcript line until it returns (seen 2026-10-29: a Bash call of over 9 minutes), so
  // transcript_at alone ages out while the session works.
  busySessionSec: 180,
  // A session the runner keeps reporting busy with no Triglav call and no transcript line for this long no longer counts
  // as live for the Staff checks (LIVE_SESSION_SQL, flagUnavailableStaff), so the Client gets the unavailable_owner
  // blocker. It is still never reaped while busy: the runner refuses to stop a busy fork.
  busyLiveCapSec: 6 * 60 * 60,
  // A resumed or switched session's first orchestrator call can be several seconds away (claude --bg starts the first
  // turn before MCP servers connect: 3.5 to 13.7 s measured, AGENTS.md), so a successful resume/switch gets this much
  // grace before reapAbandonedSessions reconsiders it, instead of looking exactly as stale as it did the instant
  // before the Client asked for it back (STALE_FOR_REAP_SQL, src/agents.ts; not flagUnavailableStaff or presence,
  // which read agent_sessions directly and must still show the truth while the session has not actually called home).
  reconnectGraceSec: 5 * 60,
  // A reap_session launch that itself failed (a busy fork, an unverifiable lineage, a listing read failure) gets this
  // long before reapAbandonedSessions tries the same agent again, so a persistent failure is not retried on every
  // scheduler tick (Copilot review on PR 37, 2026-10-19: unbounded retries were growing the launches table and
  // re-invoking the CLI every few seconds).
  reapRetryCooldownSec: 10 * 60,
  // A finished job's worktree is removed by the runner (src/worktrees.ts). One it kept (unpushed or uncommitted work)
  // is checked again this often. At most this many removals wait at once, so a backlog does not delay resumes.
  worktreeReapRetrySec: 6 * 60 * 60,
  maxQueuedWorktreeReaps: 5,
  // A picked reap_worktree with no report is failed after this (the runner's checks and removal can take ~16 min).
  worktreeReapLostSec: 20 * 60,
  // No new Senior while the runner's last report (fresher than hostDiskFreshSec) shows less free disk than this.
  minFreeDiskBytes: 15 * 1024 ** 3,
  hostDiskFreshSec: 15 * 60,
  // Every return of a wait is a model turn that re-reads the whole context (300k to 700k tokens for a Staff), so waits
  // are as long as the CLI timeouts allow (Claude Code 300 s, Codex 330 s, set in the CLI setup).
  waitDefaultSec: 240,
  // Staff caches its context for an hour, so it can wait 50 minutes and still wake on a warm cache. This needs the
  // Claude Code MCP timeout at 3500000 ms (verified 2026-10-09: a 3000 s wait returned cleanly). Seniors cache for
  // only 5 minutes, so they keep waitDefaultSec. A session whose client cuts a long wait is capped (wait_cap_sec).
  staffWaitSec: 3000,
  waitMaxSec: 3300,
  maxRepliesPerThread: 5,
  maxReviewRounds: 3,
  maxFailedAttempts: 3,
  maxHeldPerParent: 3,
  maxHeldOverall: 10,
  linearRefreshSec: 5 * 60,
  // A Senior's start prompt lists the job's decisions already made (jobs.ts decisionsBlock). Each decision's text is cut
  // to the first number and the whole block to the second; what does not fit is counted and left to get_job.
  decisionTextMaxChars: 600,
  decisionsBlockMaxChars: 4000,
} as const;

export interface Ctx {
  pool: Pool;
  clock: Clock;
  linear: LinearSource | null;
  /** Figma's REST API, or null when FIGMA_TOKEN is not set: the links still save, and nothing is checked. */
  figma: FigmaSource | null;
  /** The morning check of linked Figma files: local time and zone (src/figma.ts, figmaSyncFromEnv). */
  figmaSync: { at: string; zone: string };
  /** Buildkite's REST API, or null when BUILDKITE_API_TOKEN is not set (src/buildkite.ts). */
  buildkite: BuildkiteSource | null;
  /** The organizations Buildkite reads may name (BUILDKITE_ORGS); empty means any the token can see. */
  buildkiteOrgs: string[];
  /** Jira's REST API, or null when JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN are not all set (src/jira.ts). */
  jira: JiraSource | null;
  bus: EventEmitter;
  baseUrl: string;
}

export function createCtx(opts: { pool: Pool; clock: Clock; linear: LinearSource | null; figma?: FigmaSource | null; figmaSync?: { at: string; zone: string }; jira?: JiraSource | null; buildkite?: BuildkiteSource | null; buildkiteOrgs?: string[]; baseUrl: string }): Ctx {
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  return { ...opts, figma: opts.figma ?? null, figmaSync: opts.figmaSync ?? { at: '07:00', zone: 'UTC' }, jira: opts.jira ?? null, buildkite: opts.buildkite ?? null, buildkiteOrgs: opts.buildkiteOrgs ?? [], bus };
}

/** Runs fn in a transaction and wakes waiters after commit. */
export async function tx<T>(ctx: Ctx, fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const result = await withTx(ctx.pool, fn);
  ctx.bus.emit('change');
  return result;
}
