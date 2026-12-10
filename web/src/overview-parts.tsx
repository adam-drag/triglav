import { useEffect, useState } from 'react';
import { fmt, useData, type Json } from './api.ts';
import { nowState, type Now } from './now-state.ts';
import { WorkLine, type WorkSource } from './work-line.tsx';

/**
 * The parts Home and the room's Overview tab share: tiles, the job table, the agent rows with their work line, and the
 * activity list. Every string in them comes from the server or from agents and is a React text node, never HTML.
 */

export const Pill = ({ value, kind = 'status' }: { value: string | null | undefined; kind?: string }) => (value ? <span className={`pill ${kind}-${value}`}>{value.replaceAll('_', ' ')}</span> : null);

/** "5 min ago", with the exact time on hover. */
export function Ago({ ts }: { ts: string | null | undefined }) {
  if (!ts) return null;
  const sec = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  const label = sec < 60 ? 'just now' : sec < 3600 ? `${Math.floor(sec / 60)} min ago` : sec < 86400 ? `${Math.floor(sec / 3600)} h ago` : fmt(ts);
  return (
    <time dateTime={ts} title={fmt(ts)}>
      {label}
    </time>
  );
}

export const CLOSED = new Set(['done', 'cancelled']);
export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * The agents' current work comes from transcripts, which raise no event, so /api/map reloads on its own 10 s tick like the
 * Live page. It is keyed on the tick only (an SSE event must not refetch it) and the tick pauses while the tab is hidden.
 */
export function useWorkNow() {
  const [tick, setTick] = useState(0);
  const [nowMs, setNowMs] = useState(Date.now());
  useEffect(() => {
    let last = Date.now();
    let timer = 0;
    // One 10 s minimum gap for every fetch: each fetch restarts the timer, so the next tick is a full period later, and
    // showing the tab fetches only when the last one is a full period old.
    const bump = () => {
      last = Date.now();
      setNowMs(last);
      setTick((n) => n + 1);
      clearTimeout(timer);
      timer = window.setTimeout(onTimer, 10_000);
    };
    // A hidden tab lets the timer lapse; showing it fetches (its last fetch is old by then).
    const onTimer = () => {
      if (document.visibilityState !== 'hidden') bump();
    };
    const shown = () => {
      if (document.visibilityState !== 'hidden' && Date.now() - last >= 10_000) bump();
    };
    timer = window.setTimeout(onTimer, 10_000);
    document.addEventListener('visibilitychange', shown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', shown);
    };
  }, []);
  const map = useData<Json>('/api/map', tick);
  const source: WorkSource = map.data ? 'ready' : map.error ? 'failed' : 'loading';
  return { map: map.data, source, nowMs };
}

export type Tile = { label: string; value: number | string; note: string; href?: string; tone: string };

/** A row of tiles. A tile without a link is a plain box. */
export function Tiles({ tiles, testid = (t: Tile) => `tile-${t.label.toLowerCase().replaceAll(' ', '-')}` }: { tiles: Tile[]; testid?: (t: Tile) => string }) {
  return (
    <div className="tiles">
      {tiles.map((t) => {
        const body = (
          <>
            <span className="tile-label">{t.label}</span>
            <strong className={t.tone}>{t.value}</strong>
            <span className="muted">{t.note}</span>
          </>
        );
        return t.href ? (
          <a key={t.label} className="tile" href={t.href} data-testid={testid(t)}>
            {body}
          </a>
        ) : (
          <div key={t.label} className="tile" data-testid={testid(t)}>
            {body}
          </div>
        );
      })}
    </div>
  );
}

/** Home's order: blocked or waiting for the Client first, then work in flight, then the rest, each newest first. */
export const rankJobs = (jobs: Json[]) => {
  const rank = (j: Json) => (j.status === 'blocked' || j.next_action === 'Client decision needed' ? 0 : ['in_progress', 'in_review', 'delivering'].includes(j.status) ? 1 : 2);
  return [...jobs].sort((a, b) => rank(a) - rank(b) || String(b.last_activity).localeCompare(String(a.last_activity)));
};

export function JobTable({ jobs, testid }: { jobs: Json[]; testid: string }) {
  return (
    <table>
      <thead>
        <tr>
          <th>Job</th>
          <th>State</th>
          <th>Next action</th>
        </tr>
      </thead>
      <tbody>
        {jobs.map((j) => (
          <tr key={j.id} data-testid={testid} data-identifier={j.linear_identifier}>
            <td>
              <a href={`#/jobs/${j.id}`}>{j.linear_identifier}</a> {j.title}
            </td>
            <td>
              <Pill value={j.status} />
            </td>
            <td className={j.next_action === 'Client decision needed' ? 'attention' : ''}>{j.next_action}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Agent rows: name, role and the one-line current work from /api/map (D4). */
export function AgentRows({ agents, work, testid, showPresence = false }: { agents: Json[]; work: ReturnType<typeof useWorkNow>; testid: string; showPresence?: boolean }) {
  return (
    <ul className="dash-list agents">
      {agents.map((a) => {
        const now = work.map?.now?.[a.id] as Now | undefined;
        return (
          <li key={a.id} data-testid={testid} data-presence={a.presence}>
            <span className={`dot ${now ? `now-${nowState(now, work.nowMs)}` : ''}`} />
            <span className="grow">
              <span className="dash-name">
                <a href={`#/agents/${a.id}`}>{a.nickname}</a> <span className="muted">{a.role}</span>{showPresence && (
                  <>
                    {' '}
                    <span className="muted" data-testid="overview-agent-presence">{a.presence}</span>
                  </>
                )}
              </span>
              <WorkLine source={work.source} now={now} progress={work.map?.progress?.[a.id]} at={work.nowMs} role={a.role} presence={a.presence} />
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const FEED_ICON: Record<string, string> = {
  'artifact.recorded': '⎇',
  'review.submitted': '✓',
  'review.verdict': '⚖',
  'delivery.reported': '⇪',
  'delivery.confirmed': '★',
  'job.status': '●',
  'message.posted': '✎',
  'announcement.posted': '✎',
  'question.opened': '?',
  'decision.recorded': '◆',
  'blocker.raised': '!',
};

export function FeedList({ items }: { items: Json[] }) {
  if (items.length === 0) return <p className="muted">Nothing yet</p>;
  return (
    <ul className="feed" data-testid="feed">
      {items.map((f) => (
        <li key={f.id} className={`feed-${f.type.replace('.', '-')}`}>
          <span className="feed-icon">{FEED_ICON[f.type] ?? '•'}</span>
          {f.link ? (
            <a href={f.link} {...(f.link.startsWith('http') ? { target: '_blank', rel: 'noreferrer' } : {})}>
              {f.text}
            </a>
          ) : (
            <span>{f.text}</span>
          )}
          <span className="muted feed-at">
            <Ago ts={f.at} />
          </span>
        </li>
      ))}
    </ul>
  );
}
