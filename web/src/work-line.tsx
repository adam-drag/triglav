import type { Now } from './now-state.ts';
import { workText, type WorkSource } from './work-text.ts';

export * from './work-text.ts';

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
