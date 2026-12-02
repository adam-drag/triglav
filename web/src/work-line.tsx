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

/**
 * One line of what an agent is doing, cut with an ellipsis when it does not fit, the full text in the title. The text
 * comes from an agent's transcript or progress note, so it is only ever a React text node: no HTML, markdown or links.
 */
export function WorkLine(props: { source: WorkSource; now?: Now; progress?: { note?: string | null }; at: number; role?: string; presence?: string }) {
  const text = workText(props.source, props.now, props.progress, props.at, { role: props.role, presence: props.presence });
  return (
    <span className="work-line muted" data-testid="work-line" title={text}>
      {text}
    </span>
  );
}
