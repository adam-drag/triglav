/**
 * The `--settings` value of a Claude Code Staff session. A constant, never read from the environment, and no imports: the
 * server (`src/telemetry.ts`), the host runner (`scripts/runner.ts`) and the dashboard (`web/src/App.tsx`) all use it, so
 * the dashboard's web build stage copies this one file (Dockerfile).
 *
 * Staff sessions compact at about 130k tokens (autoCompactWindow 150000 gives effectiveWindow=130000, Claude Code 2.1.292:
 * the window minus 20k). Each turn re-reads the whole context, so this is the main cost lever. The window was chosen by
 * replaying the real transcripts (the triglav-models-and-usage skill). Seniors are Staff's subagents and inherit it.
 */
export const STAFF_CLAUDE_SETTINGS = '{"autoCompactWindow":150000}' as const;
