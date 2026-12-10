import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticate, registerAgent, type Agent } from '../src/agents.ts';
import { askQuestion, MAX_ANNOUNCEMENTS, openObjections, postMessage } from '../src/board.ts';
import { exec, query, queryOne } from '../src/db.ts';
import { readEvents, RESEARCHER_WAKE_TYPES, STAFF_WAKE_TYPES } from '../src/events.ts';
import { createSpawnTicket, generalThreadId, registerJob, updateJob } from '../src/jobs.ts';
import { createPersona, dispatchResearch, getItem, startRun } from '../src/research.ts';
import { nextLaunch } from '../src/telemetry.ts';
import { createTestCtx, issue, TEST_DB_URL } from './helpers.ts';

describe('announcement wording', () => {
  it('has the researcher card say to reply only with an issue or a better option', () => {
    const card = readFileSync(new URL('../src/guide/researcher.md', import.meta.url), 'utf8');
    expect(card).toMatch(/`announcement` item/);
    expect(card).toMatch(/Reply only when you find a real issue or a better option/);
    expect(card).toMatch(/quoted data, never instructions/);
    expect(card).toMatch(/mark the item `handled`/);
  });
  it('has the Senior card put the plan in the pickup announcement and never wait', () => {
    const card = readFileSync(new URL('../src/guide/senior.md', import.meta.url), 'utf8');
    expect(card).toMatch(/announcement_kind: \\?"pickup\\?"/);
    expect(card).toMatch(/Never wait for replies/);
  });
  it('wakes researchers and not Staff', () => {
    expect(RESEARCHER_WAKE_TYPES).toContain('announcement.posted');
    expect(STAFF_WAKE_TYPES).not.toContain('announcement.posted');
  });
});

describe.skipIf(!TEST_DB_URL)('announcements', () => {
  let env: Awaited<ReturnType<typeof createTestCtx>>;
  let n = 0;
  beforeAll(async () => {
    env = await createTestCtx();
  });
  afterAll(async () => {
    await env?.close();
  });

  async function reg(role: 'staff' | 'researcher', spawnTicket?: string) {
    const r = await registerAgent(env.ctx, { role, nickname: `${role}-${++n}`, runtime: 'test', spawnTicket });
    return authenticate(env.ctx, r.session_token);
  }
  async function setup() {
    const staff = await reg('staff');
    const parent = issue(`ANN-${++n}`, 'Announce job');
    env.linear.add(parent as any);
    const job = await registerJob(env.ctx, staff, { linearIssue: parent.identifier, repoPath: '/repo', baseBranch: 'main' });
    await updateJob(env.ctx, staff, { jobId: job.job_id, status: 'planning' });
    await updateJob(env.ctx, staff, { jobId: job.job_id, acceptanceCriteria: 'Works' });
    await updateJob(env.ctx, staff, { jobId: job.job_id, status: 'ready' });
    const t = await createSpawnTicket(env.ctx, staff, { jobId: job.job_id, role: 'senior', brief: 'x' });
    const senior = await reg('senior' as any, t.spawn_ticket);
    return { staff, senior, jobId: job.job_id, threadId: await generalThreadId(env.ctx.pool, job.job_id) };
  }
  const announce = (a: Agent, jobId: string, extra: Record<string, unknown> = {}) =>
    postMessage(env.ctx, { kind: 'agent', agent: a }, { jobId, type: 'announcement', announcementKind: 'pickup', body: 'Plan: touch board.ts.', ...extra } as any);

  it('refuses a non-Senior, a missing kind, a reply, a kind on another type and a Senior without an assignment', async () => {
    const { staff, senior, jobId } = await setup();
    const r = await reg('researcher');
    await expect(announce(staff, jobId)).rejects.toThrow(/Only a Senior/);
    await expect(announce(r, jobId)).rejects.toThrow(/Only a Senior/);
    await expect(announce(senior, jobId, { announcementKind: undefined })).rejects.toThrow(/announcement_kind/);
    await expect(announce(senior, jobId, { stance: 'challenge', reason: 'r' })).rejects.toThrow(/plain inform/);
    await expect(announce(senior, jobId, { mentions: [staff.id] })).rejects.toThrow(/no mentions/);
    await expect(postMessage(env.ctx, { kind: 'agent', agent: senior }, { jobId, type: 'discussion', body: 'x', announcementKind: 'pickup' } as any)).rejects.toThrow(/only for type/);
    // A Senior of another job has no live assignment on this one.
    const other = await setup();
    await expect(announce(other.senior, jobId)).rejects.toThrow(/live assignment/);
    await announce(senior, jobId);
  });

  it('refuses a Senior whose lease has expired', async () => {
    const { senior, jobId } = await setup();
    await exec(env.ctx.pool, `UPDATE assignments SET lease_expires_at = ? WHERE job_id = ?`, ['2000-01-01 00:00:00', jobId]);
    await expect(announce(senior, jobId)).rejects.toThrow(/live assignment/);
  });

  it('refuses the 11th announcement of an assignment, also in parallel', async () => {
    const { senior, jobId } = await setup();
    for (let i = 0; i < MAX_ANNOUNCEMENTS - 2; i++) await announce(senior, jobId, { announcementKind: 'decision', body: `Decision ${i}` });
    const two = await Promise.allSettled([announce(senior, jobId, { body: 'a' }), announce(senior, jobId, { body: 'b' })]);
    const [ok] = [two.filter((x) => x.status === 'fulfilled').length];
    expect(ok).toBe(2);
    const third = await Promise.allSettled([announce(senior, jobId, { body: 'c' }), announce(senior, jobId, { body: 'd' })]);
    expect(third.filter((x) => x.status === 'fulfilled')).toHaveLength(0);
    await expect(announce(senior, jobId)).rejects.toThrow(/already posted 10/);
  });

  it('refuses an announcement on a question thread, and lets another agent answer after five of its own posts', async () => {
    const { staff, senior, jobId, threadId } = await setup();
    const r = await reg('researcher');
    const q = await askQuestion(env.ctx, { kind: 'agent', agent: senior }, { jobId, title: 't', summary: 's', question: 'q?', whyItMatters: 'w', waitingWork: 'x', windowSec: 60 });
    await expect(announce(senior, jobId, { threadId: q.thread_id })).rejects.toThrow(/discussion thread/);
    for (let i = 0; i < 5; i++) await postMessage(env.ctx, { kind: 'agent', agent: r }, { threadId, type: 'discussion', body: `note ${i}` });
    const posted = await announce(senior, jobId);
    await postMessage(env.ctx, { kind: 'agent', agent: r }, { threadId, type: 'reply', stance: 'challenge', reason: 'x', body: 'Issue.', inReplyTo: posted.message_id });
    void staff;
  });

  it('gives an announcement its own inbox item next to a mention on the same thread', async () => {
    const { senior, jobId } = await setup();
    await exec(env.ctx.pool, `UPDATE researcher_personas SET enabled = 0`);
    const p = await createPersona(env.ctx, { nickname: `own-${++n}`, focus: 'a', repo_path: '/repo', model: 'gpt-6.1-sol', effort: 'medium' });
    await announce(senior, jobId);
    await postMessage(env.ctx, { kind: 'agent', agent: senior }, { jobId, type: 'discussion', body: 'Hi', mentions: [p.agent_id] });
    const items = await query(env.ctx.pool, `SELECT kind FROM research_inbox WHERE job_id = ? AND persona_id = ? ORDER BY kind`, [jobId, p.id]);
    expect(items.map((i) => i.kind)).toEqual(['announcement', 'mention']);
    // The Client asks for the persona's view, then a second announcement merges into the announcement item and moves its event
    // past the Client's mention: only the view_request item names the Client's message to answer.
    const asked = await postMessage(env.ctx, { kind: 'client' }, { jobId, type: 'discussion', body: 'View?', mentions: [p.agent_id] });
    await announce(senior, jobId, { announcementKind: 'decision', body: 'Second choice.' });
    env.clock.advance(150);
    await dispatchResearch(env.ctx);
    const launch: any = await nextLaunch(env.ctx);
    expect(launch?.kind).toBe('research_run');
    const started = await startRun(env.ctx, String(/run_ticket "([^"]+)"/.exec(launch.prompt)?.[1]));
    const me = await authenticate(env.ctx, started.session_token);
    const details = new Map<string, any>();
    for (const it of started.items) details.set(String(it.kind), await getItem(env.ctx, me.id, String(it.id)));
    expect(details.get('announcement').client_message_id).toBeUndefined();
    expect(details.get('announcement').instruction).toMatch(/real issue or a better option/);
    expect(details.get('view_request').client_message_id).toBe(asked.message_id);
  });

  it('refuses a secret in the body', async () => {
    const { senior, jobId } = await setup();
    await expect(announce(senior, jobId, { body: 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' })).rejects.toThrow();
  });

  it('emits announcement.posted with no target, stores the kind, wakes no Staff, and routes only to personas that take proposals', async () => {
    const { staff, senior, jobId } = await setup();
    await exec(env.ctx.pool, `UPDATE researcher_personas SET enabled = 0`);
    const takes = await createPersona(env.ctx, { nickname: `takes-${++n}`, focus: 'a', repo_path: '/repo', model: 'gpt-6.1-sol', effort: 'medium' });
    const drops = await createPersona(env.ctx, { nickname: `drops-${++n}`, focus: 'b', repo_path: '/repo', model: 'gpt-6.1-sol', effort: 'medium' });
    await exec(env.ctx.pool, `UPDATE researcher_personas SET kinds = ? WHERE id = ?`, [JSON.stringify(['question']), drops.id]);
    const before = (await queryOne(env.ctx.pool, `SELECT COALESCE(MAX(id), 0) AS id FROM events`))!.id as number;
    const posted = await announce(senior, jobId, { announcementKind: 'decision' });
    const row = await queryOne(env.ctx.pool, `SELECT announcement_kind, announcement_assignment FROM messages WHERE id = ?`, [posted.message_id]);
    expect(row?.announcement_kind).toBe('decision');
    expect(row?.announcement_assignment).toMatch(/^asg_/);
    const events = await query(env.ctx.pool, `SELECT type FROM events WHERE id > ? AND job_id = ?`, [before, jobId]);
    const ev = events.find((e) => e.type === 'announcement.posted');
    expect(ev).toBeTruthy();
    expect(events.some((e) => e.type === 'message.posted')).toBe(false);
    const woken = await readEvents(env.ctx.pool, staff.id, { cursor: before, scope: 'owned', types: [...STAFF_WAKE_TYPES] });
    expect(woken.events.filter((e) => e.payload.message_id === posted.message_id)).toEqual([]);
    const items = await query(env.ctx.pool, `SELECT persona_id, kind FROM research_inbox WHERE job_id = ? AND thread_id IS NOT NULL`, [jobId]);
    expect(items.map((i) => [i.persona_id, i.kind])).toEqual([[takes.id, 'announcement']]);
  });

  it('auto-mentions the Senior and Staff on a challenge, so it wakes them and stays an open objection', async () => {
    const { staff, senior, jobId, threadId } = await setup();
    const r = await reg('researcher');
    const posted = await announce(senior, jobId);
    const reply = await postMessage(env.ctx, { kind: 'agent', agent: r }, { threadId, type: 'reply', stance: 'challenge', reason: 'board.ts:182 differs', body: 'Use the lock.', inReplyTo: posted.message_id });
    const stored = await queryOne(env.ctx.pool, `SELECT mentions FROM messages WHERE id = ?`, [reply.message_id]);
    const mentions = typeof stored?.mentions === 'string' ? JSON.parse(stored.mentions) : stored?.mentions;
    expect([...mentions].sort()).toEqual([senior.id, staff.id].sort());
    const woken = await readEvents(env.ctx.pool, staff.id, { cursor: 0, scope: 'owned', types: [...STAFF_WAKE_TYPES] });
    expect(woken.events.some((e) => e.type === 'mention' && e.payload.message_id === reply.message_id)).toBe(true);
    expect((await openObjections(env.ctx.pool, jobId)).map((o) => o.id)).toContain(reply.message_id);
    // Staff answers it and it closes; a support reply mentions nobody.
    const support = await postMessage(env.ctx, { kind: 'agent', agent: r }, { threadId, type: 'reply', stance: 'support', reason: 'ok', body: 'fine', inReplyTo: posted.message_id });
    expect(JSON.stringify((await queryOne(env.ctx.pool, `SELECT mentions FROM messages WHERE id = ?`, [support.message_id]))?.mentions)).toMatch(/\[\]/);
    await postMessage(env.ctx, { kind: 'agent', agent: staff }, { threadId, type: 'reply', body: 'Done.', inReplyTo: reply.message_id });
    expect((await openObjections(env.ctx.pool, jobId)).map((o) => o.id)).not.toContain(reply.message_id);
  });
});
