import { nowLabel, type Now } from './now-state.ts';

/** What the work line says before /api/map has answered, and when its first answer failed. */
export const WORK_LOADING = 'Loading current work';
export const WORK_UNAVAILABLE = 'Current work not available';
export const WORK_IDLE = 'Idle, no current work';
export const WORK_RUN_QUEUED = 'Research run queued';
export const WORK_RUN_ACTIVE = 'Research run in progress';

export type WorkSource = 'loading' | 'failed' | 'ready';

/**
 * The text of an agent's work line: its newest transcript action as the Live map shows it, else its newest progress
 * note, else the idle text. `source` is the state of the /api/map load the caller made.
 */
export function workText(
  source: WorkSource,
  now: Now | undefined,
  progress: { note?: string | null } | undefined,
  at: number,
  who?: { role?: string; presence?: string },
): string {
  if (source === 'loading') return WORK_LOADING;
  if (source === 'failed') return WORK_UNAVAILABLE;
  if (now) return nowLabel(now, at);
  const note = progress?.note?.trim();
  if (note) return note;
  // A researcher has no session between runs, so its own presence says whether a run is queued or open.
  if (who?.role === 'researcher') {
    if (who.presence === 'starting') return WORK_RUN_QUEUED;
    if (who.presence === 'working' || who.presence === 'active') return WORK_RUN_ACTIVE;
  }
  return WORK_IDLE;
}
