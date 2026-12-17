---
name: triglav-models-and-usage
description: How Triglav picks a runtime, model and effort per role, detects the installed Claude Code and Codex CLIs and their model lists, edits agents, reads transcripts for tokens and plan limits, and keeps token cost down (wake lists, wait lengths, compaction). Load before changing src/models.ts, src/agent-edit.ts, scripts/runtimes.ts, usage/limits code in src/telemetry.ts, the Models or Usage pages, or anything that changes how many turns or how much context an agent uses.
---

# Models, runtimes and usage

Verified against the code on 2026-12-18 (the compaction window sweep, below); on 2026-12-15 (the Architect's token cost levers); before that on 2026-11-17 (the architect role); before that on 2026-11-12 (facts moved from AGENTS.md, STAFF_CLAUDE_SETTINGS module); before that on 2026-10-15. If you find this out of date, fix it in the same PR.

## Role models

- Table `role_models` (roles `staff, senior, reviewer, researcher, architect`; the `architect` row is the initiative Architect's, Claude Code only: `updateRoleModel` refuses another runtime and `architectStart` in `src/chat.ts` falls back to the Claude Code `FALLBACK`): saved `runtime`, `model`, `effort`. Seniors and reviewers are Staff's subagents, so their model is handed out in the spawn ticket (`startHint`). Staff and researchers are launched from the dashboard or runner. A change applies to agents started afterwards.
- **Always read through `effectiveRoleModel(ctx, conn, role)` / `effective(det, m)`, never by SQL.** If the runner reported the saved CLI missing and exactly one other CLI present, `effective()` returns the other CLI with the `FALLBACK` model and effort for that role, and `replaces` shows what was swapped. It never writes the swap to `role_models`. Resumes of existing sessions use the session's own runtime, not `effective()`.
- `FALLBACK` (today): Claude Code staff opus-5-5 high, senior/reviewer sonnet-5-5 high, researcher opus-5-5 high, architect opus-5-5 high; Codex (no architect) `gpt-6.1-sol` (researcher medium, others high). Re-check the file; these change.
- Values must match `SAFE` (`/^[A-Za-z0-9][A-Za-z0-9._:-]*$/`), because they end up in commands the Client copies and in runner argv.
- `updateRoleModel` validates against the CLI's own model list (`checkAgainstCatalog`): unknown model or an effort the model does not accept is refused. With no list, anything safe passes.
- `settings.review_mode` (`auto | copilot | ci_only`) lives in `models.ts` too (`reviewMode`, `setReviewMode`). See `triglav-jobs-and-leases` for what it gates. `settings.review_panel` (the local code review panel, JSON, `settings.value` is TEXT since migration 035) is validated with the same `checkAgainstCatalog` and edited with the same `ModelPicker`; see `triglav-code-review`.

## Detection

- The server cannot see the host. `scripts/runtimes.ts` `detectRuntimes()` runs `claude --version` / `codex --version`; models come from `codex debug models` (visible ones with effort levels) and Claude Code's stream-json `initialize` control reply (`resolvedModel`, `supportedEffortLevels`; no model runs). Cached 1 h per CLI version; an empty answer is not cached.
- The runner posts to `/api/runner/runtimes` at start and every 5 min. `recordHostRuntimes` replaces the report. `detectedRuntimes().known` is false when there is no report or it is older than 15 min; **unknown changes nothing** (no fallback, no catalog check). `detectedRuntimes().reported` is true once the runner has ever reported, fresh or old, and the local code review (`requestCodeReview`) uses it instead of `known`: it follows the last reported availability and model lists, and only a never-reported machine is unknown (see the triglav-code-review skill).
- `usableRuntime(det, wanted)`: swap only when known, wanted is missing and exactly one other is present.
- Dropdowns (`ModelPicker` in `web/src/App.tsx`) come from this list; with no list they fall back to text fields. The Arch `openai-codex` 0.153.4 refuses `gpt-6.1-sol`; npm `@openai/codex` 0.162.0 accepts it.

## Editing an agent (`editAgent`, also the Operator's `edit_agent`)

Rename applies at once. Model/effort: needs both values; Seniors and reviewers cannot be switched (change the role instead); only a Claude Code Staff can be restarted (`requestSwitch` creates a `switch` launch, and the agent row changes only when the runner reports `ok`); a researcher persona keeps model/effort in `researcher_personas` and uses them from its next run. The runtime never changes.

## Transcript telemetry and usage

- `ingestTelemetry` (every 60 s, scheduler) walks `~/.claude/projects` and `~/.codex/sessions` (mounted read-only into the container). Only sessions that passed a Triglav session token to an orchestrator tool are counted. A re-read replaces the file's rows (idempotent). `telemetry_files` skips unchanged files (size + mtime); delete the row to force a re-read.
- Tables: `usage_daily` (tokens per day/model/agent), `artifacts` (branch, push, PR URLs found in transcripts), `claude_usage`, `codex_budget`.
- Plan limits: Codex writes 5-hour and weekly usage into every transcript (`ingestCodexBudget`). Claude writes only the reset time of a refused request (`ingestClaudeLimit`, source `transcript`, used = 100); exact readings come from `scripts/claude-statusline.sh` (posts to `/api/usage/claude`, source `statusline`) or the Operator's stream (`rate_limit_event`, source `stream`; the fraction scale is an assumption, see `translate()` in `scripts/operator.ts`). A reading never replaces a newer one; a window past its reset shows as reset (`planLimits`).
- A Claude session stopped by a usage limit keeps appending `queue-operation` lines; only model and tool lines count as activity.
- **Counting tokens by hand**: Claude Code writes one transcript line per content block with repeated `usage`, so dedupe by `message.id`.

## Token cost is a design constraint

Every return of a wait is a model turn that re-reads the whole context (300k to 700k tokens for Staff). Levers in the code:
- `STAFF_WAKE_TYPES` (`src/events.ts`): Staff wakes only for events it must act on.
- Waits: Staff 3000 s (one-hour prompt cache, MCP timeout 3500000 ms honoured by Claude Code, Codex `tool_timeout_sec` 330), Seniors 240 s (five-minute cache). `POLICY.waitDefaultSec`, `staffWaitSec`, `waitMaxSec` in `src/context.ts`.
- Staff compaction: `STAFF_CLAUDE_SETTINGS = {"autoCompactWindow":150000}` (effective window 130000; the window minus 20k, and the default for Opus is 980000, so an unset Staff never compacted). One definition, `src/staff-settings.ts`, imported by `src/telemetry.ts`, `scripts/runner.ts` and `web/src/App.tsx`. Seniors are subagents of Staff and inherit it: their transcripts compacted at about 265k under the old 300000 setting.
- Architect (measured on ideal-run-rate-2, 2026-12-03 to 12-15: 843 calls, median context 211k, compacting at about 365k on the default window; reads about 51% of the cost, cold one-hour cache rewrites after a gap of more than an hour about 26%): idle compaction before the cache expires, `unchanged` answers to repeated reads, trimmed replies, and confirmed results held for the next message. See `triglav-initiatives`, Token cost. Its compaction window is `ARCHITECT_CLAUDE_SETTINGS = {"autoCompactWindow":150000}` (`src/architect-args.ts`, passed as `--settings`; it loads no file and grants no rule).
- Researchers run on demand with a notebook (see `triglav-research`).
- Staff writes its prompt cache at the one-hour TTL; subagents at five minutes.
- Measure before and after a change that affects turns or context size.

## Compaction window sweep (2026-12-18)

Replay of the real transcripts on this machine (`~/.claude/projects`), each call re-priced under a window. Cost is input-equivalent tokens with assumed list-price ratios (cache read 0.1x, one-hour write 2x, output 5x), so compare rows, not absolute numbers. Each compaction is one extra full-context call plus an 8k summary, and the context restarts at 40k. The replay uses the window minus 20k as the trigger (observed). It cannot see quality: the 30 minutes after a compaction are the check to run live.

| Group (transcripts) | 300k (before) | 250k | 200k | 150k | 100k |
|---|---|---|---|---|---|
| Staff, main sessions (145 sessions, 7.4k calls) | 0.98 | 0.88 | 0.81 | **0.75** | 0.78 |
| Senior, subagent transcripts (116 sessions, 7.2k calls) | 1.00 | 0.97 | 0.90 | **0.86** | 0.91 |
| Architect, ideal-run-rate-2 (1.1k calls) | 0.82 | 0.79 | 0.69 | **0.65** | 0.67 |

Each value is the cost against the 980k no-compaction baseline (the Staff and Senior rows with 300k at 0.98 and 1.00 are the real config, which compacted at about 265k). 150k is the cost minimum in all three: below it, compactions double and their own cost outweighs the smaller reads. The replay script is not in the repository. To repeat it, read each transcript once per agent (main sessions and `subagents/`), dedupe by `message.id`, and re-price each call under the window; then compare compactions per session and rework (refused or reopened answers, calls per message) on the same initiatives after the change.

## Tests

`test/runtimes.test.ts`, `test/telemetry.test.ts`, `test/agent-edit.test.ts`, `test/plan-limits.test.ts`.
