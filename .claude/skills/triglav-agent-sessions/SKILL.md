---
name: triglav-agent-sessions
description: How agent registration, session tokens, presence, heartbeats, the event log and wait_for_events work in Triglav. Load before changing src/agents.ts, src/events.ts, src/context.ts, src/scheduler.ts, the wait_for_events tool, presence on the dashboard, or which events wake Staff or a researcher.
---

# Agent sessions, presence and events

Verified against the code on 2026-12-18 (`sessionActivity` and `seniorSilentReleaseSec`, used by `release_assignment` only); on 2026-11-24 (the lease, `POLICY.leaseSec`, now 45 minutes); on 2026-11-20 (`busy_at`, the busy-sessions report and migration 069, after the merge with main); before that on 2026-11-12 (wait and compaction facts moved from AGENTS.md); before that on 2026-10-15 (`endSession` 2026-10-18, stop hook 2026-10-21). If you find this out of date, fix it in the same PR.

## Files

| File | Owns |
| --- | --- |
| `src/agents.ts` | `registerAgent`, `authenticate`, `markWaiting`, `endSession`, `presenceOf`, `listAgents`, `pokeAgent`, `openWorkFor` (Stop hook), `controlFor` |
| `src/busy-sessions.ts` | `recordBusySessions`, `busyReportSchema` (the runner's busy report, `busy_at`, migration 069) |
| `src/events.ts` | `emit`, `readEvents`, `waitUntil`, `STAFF_WAKE_TYPES`, `RESEARCHER_WAKE_TYPES` |
| `src/context.ts` | `POLICY` constants, `Ctx` (pool, clock, linear, bus, baseUrl), `tx()` |
| `src/scheduler.ts` | `tick()` every second, `startScheduler` |
| `src/mcp.ts` | `wait_for_events` tool, `waitSecFor` |

## Registration and tokens

- Roles: `staff`, `senior`, `reviewer`, `researcher` (`ROLES`).
- A Senior or reviewer must register with a **spawn ticket** (issued by its Staff, single use, expires after `POLICY.spawnTicketSec`). Staff and researcher must not send one.
- Registering a ticket holder claims its assignment in the same transaction (`claimAssignment`), which starts a new attempt number. See the `triglav-jobs-and-leases` skill.
- The session token is `newSecret(TOKEN_PREFIX)`; only its SHA-256 is stored in `agent_sessions.token_hash`.
- `authenticate()` runs on every agent call. It updates `last_seen_at` and **renews the lease of every held assignment** (`POLICY.leaseSec`, 45 min). Any call is a heartbeat.
- A Senior has no transcript or busy signal, so silence is judged by `sessionActivity` (`src/agents.ts`): no live session and no timestamp (`last_seen_at`, `waiting_until`, `transcript_at`, `busy_at`) newer than `POLICY.seniorSilentReleaseSec` (30 min, `src/context.ts`). `leaseSec` (45 min) is unchanged. Only Staff's `release_assignment` uses it; the scheduler never releases before the lease expires, since silent Seniors stall 25 to 30 minutes and then write again.
- `endSession()` marks the session ended (it can never authenticate again) and gives back the assignments it holds at once; see the `triglav-jobs-and-leases` skill.

## Presence (derived, never stored)

`presenceOf()` from `last_seen_at`, `waiting_until`, `transcript_at`, `busy_at`, `ended_at`:
`ended` > `waiting` (inside a wait) > `active` (idle < `presenceActiveSec`, 2 min) > `working` (transcript moved recently, from telemetry; or `busy_at` < `busySessionSec`, 180 s) > `stale` (< `presenceOfflineSec`, 15 min) > `offline`.

- `busy_at` is set by the host runner's report of sessions `claude agents --json` lists as busy (every 60 s, `POST /api/runner/busy-sessions`, `recordBusySessions` in `src/busy-sessions.ts`). It covers a long tool call, which writes no transcript line until it returns. Only open sessions matched by `transcript_session`, claude-code, not Seniors (a subagent shares its parent's process). `idle`/`blocked` never sets it. No event and no `change` on the bus (no agent wake); a `presence` bus signal, sent to `/api/stream` as a message without an id, only when presence changed.
- A recent `busy_at` blocks reaping with no limit (`STALE_FOR_REAP_SQL`, `NO_LIVE_SIBLING_SQL`), because the runner's `reapSession` refuses a busy fork anyway. It counts as live in `LIVE_SESSION_SQL` (`ownerIsLive`, `clearReturnedStaff`) and `flagUnavailableStaff` only while `last_seen_at` or `transcript_at` is under `busyLiveCapSec` (6 h), so a session that is stuck busy gets the `unavailable_owner` blocker. It is not a wait: never write it into `waiting_until` (PR 37 revert). `presenceOf` reads it with no cap, so `resumeList` keeps that session's Resume card hidden while the runner reports it busy; after 6 h the Client's way out is the `unavailable_owner` blocker.

- Researcher personas have no session between runs. `listAgents()` overrides their presence (`starting` when a run is queued, else `waiting`, `offline` when disabled).
- `LIVE_SESSION_SQL` / `liveSessionParams` is the one definition of "live session". The scheduler and `ownerIsLive` share it. `ownerIsLive` locks the session rows, so take the job lock first, then these rows.

## Events

- Every state change calls `emit(conn, ctx, {type, jobId, threadId, actor, targets, payload})` inside the caller's transaction. `targets` is stored in `payload.targets`.
- `emit` also calls `routeToInbox` (`src/research.ts`) so researchers get inbox items in the same transaction. They do not poll.
- `readEvents` scopes: `owned` (targeted at me, my staff jobs, jobs where I hold an assignment) or `all_jobs`. The agent's own events are excluded. The cursor always advances to the newest event scanned.
- `tx()` emits `change` on `ctx.bus` after commit. `waitUntil` re-checks on every `change`.

## wait_for_events

- Staff wakes only for `STAFF_WAKE_TYPES`. Other events are collected and returned with the next waking event or the timeout. Reason: every return is a model turn that re-reads 300k to 700k tokens. See AGENTS.md "Token cost".
- Staff waits `staffWaitSec` (3000 s), others `waitDefaultSec` (240 s). A session whose client aborts a long wait early gets `wait_cap_sec` set to the default.
- Claude Code honors an MCP `timeout` of 3500000 ms; a 3000 s tool call returned cleanly (2026-10-09). The Codex `tool_timeout_sec` is 330.
- `claude --settings '{"autoCompactWindow":150000}'` gives `effectiveWindow=130000` (the window minus 20k; a 300000 setting gave 280000, debug log). Seniors inherit it: their subagent transcripts compacted at about 265k under 300000. Staff writes its prompt cache at the one-hour TTL; subagents (Seniors) at five minutes.
- `markWaiting` sets `waiting_until` for the duration and clears it in `finally`.
- Adding an event type: decide if Staff or researchers must wake for it. If yes add it to the matching list. A wake is a cost; default to not waking.

## Scheduler `tick()`

Order: due question deadlines (`reconcileQuestion`), `expireLeases` (3 failed attempts raise a `failed_execution` blocker), `flagUnavailableStaff` (offline owner raises `unavailable_owner`), `clearReturnedStaff`, `dispatchResearch`, `expireStaleLaunches`, `failUnregisteredStarts`, `expireStaleCards`, `queueGateChecks` (the last three are the initiative sweeps). Separate intervals: Linear refresh and telemetry ingest, 60 s each. `every()` never overlaps itself.

## Control signal and Stop hook

- `controlFor` returns `continue`, `pause` or `cancel`. A Senior keeps seeing `cancel` for a cancelled job so it learns to stop.
- `openWorkFor` backs `scripts/stop-hook.sh`: Staff owning open non-paused jobs, or a Senior/reviewer holding a live lease, may not end its turn. The script works as `Stop` (token from `transcript_path`) and as `SubagentStop` (token only from `agent_transcript_path`; none means exit 0). Seniors are subagents, so only `SubagentStop` can reach them; whether a block keeps a background Senior running is still an experiment.

## Tests

`test/coordination.test.ts`, `test/protocol.test.ts` (need the throwaway MySQL, see AGENTS.md).
