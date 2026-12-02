import { describe, expect, it } from 'vitest';
import { workText } from '../web/src/work-line.tsx';

const at = Date.parse('2026-12-03T10:00:00Z');
const researcher = (presence: string) => ({ role: 'researcher', presence });

describe('workText', () => {
  it('says loading and unavailable before the map is there', () => {
    expect(workText('loading', undefined, undefined, at)).toBe('Loading current work');
    expect(workText('failed', undefined, undefined, at)).toBe('Current work not available');
  });
  it('prefers now, then the progress note, then the idle text', () => {
    const now = { at: new Date(at - 5000).toISOString(), doing: { text: 'Reading', since: new Date(at - 5000).toISOString(), running: true } };
    expect(workText('ready', now, { note: 'a note' }, at)).toBe('Reading · 5s');
    expect(workText('ready', undefined, { note: ' a note ' }, at)).toBe('a note');
    expect(workText('ready', undefined, { note: null }, at)).toBe('Idle, no current work');
  });
  it('shows a researcher its run state only when nothing else is known', () => {
    expect(workText('ready', undefined, undefined, at, researcher('starting'))).toBe('Research run queued');
    expect(workText('ready', undefined, undefined, at, researcher('working'))).toBe('Research run in progress');
    expect(workText('ready', undefined, undefined, at, researcher('waiting'))).toBe('Idle, no current work');
    expect(workText('ready', undefined, { note: 'a note' }, at, researcher('starting'))).toBe('a note');
    expect(workText('ready', undefined, undefined, at, { role: 'staff', presence: 'starting' })).toBe('Idle, no current work');
  });
});
