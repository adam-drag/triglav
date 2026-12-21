import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentActivity, openWorkFor, authenticate, controlFor, endSession, listAgents, markWaiting, pokeAgent, registerAgent, type Agent } from '../src/agents.ts';
import { clientQueue, dismissBlocker, raiseBlocker, resolveBlocker } from '../src/blockers.ts';
import { askQuestion, awaitQuestion, clientInbox, markInboxSeen, postMessage, readThread, recordDecision } from '../src/board.ts';
import { POLICY } from '../src/context.ts';
import { addSeconds } from '../src/lib.ts';
import { exec, query, queryOne } from '../src/db.ts';
import { latestEventId, readEvents, RESEARCHER_WAKE_TYPES } from '../src/events.ts';
import { cancelJobRequest, createJobRequest, MAX_QUEUED_REQUESTS, readJobRequest, replaceStaffForJob, startStaffForJob } from '../src/job-requests.ts';
import { dismissResume, expireStaleLaunches, finishLaunch, nextLaunch, recentLaunches, requestResume, requestSwitch, resumeList } from '../src/telemetry.ts';
import { clientFinished, completeParent, createSpawnTicket, getJob, listJobs, markFinishedSeen, reassignStaff, registerJob, releaseAssignment, reopenForDelivery, reportProgress, setControl, updateJob } from '../src/jobs.ts';
import { recordVerdict, submitReviewPackage } from '../src/reviews.ts';
import { markDone, confirmDelivery, reportDelivery } from '../src/delivery.ts';
import { reviewMode, setReviewMode } from '../src/models.ts';
import { tick } from '../src/scheduler.ts';
import { recordHostDisk } from '../src/worktrees.ts';
import { listRoleModels, updateRoleModel } from '../src/models.ts';
import { buildServer } from '../src/server.ts';
import { asClient, createTestCtx, GATE_HEAD, issue, loginCookie, passGate, TEST_DB_URL, testServerKeys } from './helpers.ts';

// Runs against a real MySQL: set ORCH_TEST_DATABASE_URL (see README). Skipped otherwise.
describe.skipIf(!TEST_DB_URL)('coordination', () => {
  let env: Awaited<ReturnType<typeof createTestCtx>>;
  let n = 0;

  beforeAll(async () => {
    env = await createTestCtx();
  });
  afterAll(async () => {
    await env?.close();
  });

  const agentFor = async (token: string) => authenticate(env.ctx, token);
  async function register(role: 'staff' | 'researcher', nickname = `${role}-${++n}`) {
    const reg = await registerAgent(env.ctx, { role, nickname, runtime: 'test' });
    return { reg, agent: await agentFor(reg.session_token) };
  }

  /** Registers ENG-<k> with two subjobs and returns ids. */
  async function setupJob(staff: Agent) {
    const k = ++n;
    const parent = issue(`ENG-${k}00`, 'Export reports as PDF', {
      children: [issue(`ENG-${k}01`, 'PDF service endpoint'), issue(`ENG-${k}02`, 'Export button')],
    });
    env.linear.add(parent as any);
    const job = await registerJob(env.ctx, staff, { linearIssue: parent.identifier, repoPath: '/repo', baseBranch: 'main' });
    const [a, b] = job.subjob_ids as [string, string];
    for (const id of [job.job_id, a, b]) {
      await updateJob(env.ctx, staff, { jobId: id, status: 'planning' });
      await updateJob(env.ctx, staff, { jobId: id, acceptanceCriteria: 'Works and has tests' });
    }
    await updateJob(env.ctx, staff, { jobId: b, dependsOn: [a] });
    await updateJob(env.ctx, staff, { jobId: a, status: 'ready' });
    return { parentId: job.job_id, a, b };
  }

  async function spawnSenior(staff: Agent, jobId: string) {
    const t = await createSpawnTicket(env.ctx, staff, { jobId, role: 'senior', brief: 'Implement it' });
    const reg = await registerAgent(env.ctx, { role: 'senior', nickname: `senior-${++n}`, runtime: 'test', spawnTicket: t.spawn_ticket });
    return { reg, agent: await agentFor(reg.session_token), ticket: t };
  }

  it('runs the 10:00 acceptance example: full window, all timely answers, late reply kept', async () => {
    env.clock.set('2026-10-07T09:50:00.000Z');
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    const { agent: senior } = await spawnSenior(staff, a);
    const { agent: r1 } = await register('researcher');
    const { agent: r2 } = await register('researcher');
    const r1Cursor = 0;

    env.clock.set('2026-10-07T10:00:00.000Z');
    const q = await askQuestion(env.ctx, { kind: 'agent', agent: senior }, {
      jobId: a,
      title: 'In-process or queue?',
      summary: 'Building the PDF endpoint; criteria: works and has tests; endpoint skeleton exists.',
      question: 'Generate PDFs in-process or through a worker queue?',
      whyItMatters: 'Large reports may exceed the request timeout.',
      waitingWork: 'Rendering implementation',
      windowSec: 300,
    });
    expect((q.deadline_at as Date).toISOString()).toBe('2026-10-07T10:05:00.000Z');

    // Researchers discover it through the all-jobs feed without an invitation.
    const feed = await readEvents(env.ctx.pool, r1.id, { cursor: r1Cursor, scope: 'all_jobs', types: ['question.opened'] });
    expect(feed.events.some((e) => e.type === 'question.opened' && e.thread_id === q.thread_id)).toBe(true);

    env.clock.set('2026-10-07T10:01:00.000Z');
    const staffReply = await postMessage(env.ctx, { kind: 'agent', agent: staff }, { threadId: q.thread_id, type: 'reply', body: 'In-process for v1.', intendedDecision: true });
    // An early Staff answer does not end the window.
    const early = await awaitQuestion(env.ctx, senior, q.thread_id, 1);
    expect(early.window_closed).toBe(false);
    await expect(
      recordDecision(env.ctx, { kind: 'agent', agent: staff }, { threadId: q.thread_id, body: 'In-process', rationale: 'simple', consideredMessageIds: [staffReply.message_id] }),
    ).rejects.toThrow(/still open/);

    env.clock.set('2026-10-07T10:03:00.000Z');
    const challenge = await postMessage(env.ctx, { kind: 'agent', agent: r1 }, { threadId: q.thread_id, type: 'reply', stance: 'challenge', reason: 'Reports over 50 pages exceed the 30s timeout.', body: 'Use a queue for large reports.' });
    env.clock.set('2026-10-07T10:04:00.000Z');
    const info = await postMessage(env.ctx, { kind: 'agent', agent: r2 }, { threadId: q.thread_id, type: 'reply', body: 'Sanitize HTML input to the renderer.' });
    expect(challenge.timely).toBe(true);
    // A timely objection wakes the owning Staff at once, not only at the deadline.
    const staffNow = await readEvents(env.ctx.pool, staff.id, { cursor: 0, scope: 'owned' });
    expect(staffNow.events.some((e) => e.type === 'question.challenged' && e.payload.message_id === challenge.message_id)).toBe(true);

    env.clock.set('2026-10-07T10:05:00.000Z');
    await tick(env.ctx);
    const closed = await awaitQuestion(env.ctx, senior, q.thread_id, 1);
    expect(closed.window_closed).toBe(true);
    // A timely challenge blocks automatic promotion of the Staff intended decision.
    expect(closed.state).toBe('awaiting_staff_decision');
    expect(closed.thread.messages.filter((m: any) => m.timely).length).toBe(4);

    // The decision must consider every timely reply.
    await expect(
      recordDecision(env.ctx, { kind: 'agent', agent: staff }, { threadId: q.thread_id, body: 'In-process with a size limit', rationale: 'r', consideredMessageIds: [staffReply.message_id] }),
    ).rejects.toThrow(/every timely reply/);
    // Researchers cannot decide.
    await expect(
      recordDecision(env.ctx, { kind: 'agent', agent: r1 }, { threadId: q.thread_id, body: 'Queue', rationale: 'r', consideredMessageIds: [] }),
    ).rejects.toThrow(/Only the owning Staff/);

    env.clock.set('2026-10-07T10:06:00.000Z');
    const late = await postMessage(env.ctx, { kind: 'agent', agent: r2 }, { threadId: q.thread_id, type: 'reply', stance: 'support', reason: 'agree with the size limit', body: 'Late but agree.' });
    expect(late.timely).toBe(false);
    await recordDecision(env.ctx, { kind: 'agent', agent: staff }, {
      threadId: q.thread_id,
      body: 'In-process with a 50 page limit; queue is a follow-up ticket.',
      rationale: 'Addresses the timeout challenge without a queue in v1.',
      consideredMessageIds: [staffReply.message_id, challenge.message_id, info.message_id],
    });
    const thread = await readThread(env.ctx, q.thread_id);
    expect(thread.question!.state).toBe('resolved');
    expect(thread.messages.find((m: any) => m.id === late.message_id)!.timely).toBe(false);

    // A late objection on a resolved question notifies Staff; nothing changes silently.
    env.clock.set('2026-10-07T10:07:00.000Z');
    await postMessage(env.ctx, { kind: 'agent', agent: r1 }, { threadId: q.thread_id, type: 'reply', stance: 'reject', reason: 'The limit breaks the annual report.', body: 'Annual reports are 80 pages.' });
    const staffEvents = await readEvents(env.ctx.pool, staff.id, { cursor: 0, scope: 'owned' });
    expect(staffEvents.events.some((e) => e.type === 'question.late_challenge')).toBe(true);
    expect((await readThread(env.ctx, q.thread_id)).question!.state).toBe('resolved');
  });

  it('moves a ready job to in_progress when a Senior claims it, with the same event as every other status move', async () => {
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    expect((await getJob(env.ctx.pool, a)).job.status).toBe('ready');
    const { agent: senior } = await spawnSenior(staff, a);
    expect((await getJob(env.ctx.pool, a)).job.status).toBe('in_progress');
    const events = (await query(env.ctx.pool, `SELECT actor, payload FROM events WHERE job_id = ? AND type = 'job.status' ORDER BY id`, [a])).map((e) => ({ actor: e.actor, payload: typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload }));
    const move = events.find((e) => e.payload.from === 'ready' && e.payload.to === 'in_progress')!;
    expect(move.actor).toBe(senior.id);
    // setStatus targets the job's Staff, so the move is in Staff's inbox like any other.
    expect(move.payload.targets).toEqual([staff.id]);
  });

  it('validates the limit of /api/events: 1 to 500, default 100, anything else is a 400', async () => {
    const { agent: staff } = await register('staff');
    await setupJob(staff);
    const app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
    try {
      const client = asClient(app, await loginCookie(app));
      const get = (query: string) => client.inject({ method: 'GET', url: `/api/events${query}` });
      for (const bad of ['-1', '0', '501', 'abc', '1.5', '', '1e9', 'Infinity', 'NaN']) expect((await get(`?limit=${bad}`)).statusCode, `limit=${bad}`).toBe(400);
      const some = await get('?limit=2');
      expect(some.statusCode).toBe(200);
      expect(some.json()).toHaveLength(2);
      expect((await get('?limit=500')).statusCode).toBe(200);
      const dflt = await get('');
      expect(dflt.statusCode).toBe(200);
      expect(dflt.json().length).toBeLessThanOrEqual(100);
      // The job filter still works with a limit, which is what the dashboard sends.
      expect((await get('?job_id=job_x&limit=60')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('refuses a base branch git could read as an option or a range when a job has no request', async () => {
    const { agent: staff } = await register('staff');
    for (const bad of ['--upload-pack=x', '-main', 'a..b', 'a b', 'main;ls', '/main', 'main/', 'a//b', 'x.lock', '', '$(id)']) {
      const k = ++n;
      const t = issue(`BR-${k}`, 'Branch check');
      env.linear.add(t as any);
      await expect(registerJob(env.ctx, staff, { linearIssue: t.identifier, repoPath: '/repo', baseBranch: bad }), JSON.stringify(bad)).rejects.toThrow(/base branch|branch name/i);
    }
    const ok = issue(`BR-${++n}`, 'Branch check ok');
    env.linear.add(ok as any);
    await registerJob(env.ctx, staff, { linearIssue: ok.identifier, repoPath: '/repo', baseBranch: 'release/1.2' });
    const dflt = issue(`BR-${++n}`, 'Default branch');
    env.linear.add(dflt as any);
    const reg = await registerJob(env.ctx, staff, { linearIssue: dflt.identifier, repoPath: '/repo' });
    expect((await getJob(env.ctx.pool, reg.job_id)).job.base_branch).toBe('main');
  });

  it('promotes the Staff intended decision at the deadline when another agent replied and nobody objects', async () => {
    env.clock.set('2026-10-07T11:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { agent: r } = await register('researcher');
    const { a } = await setupJob(staff);
    const { agent: senior } = await spawnSenior(staff, a);
    const q = await askQuestion(env.ctx, { kind: 'agent', agent: senior }, { jobId: a, title: 't', summary: 's', question: 'q?', whyItMatters: 'w', waitingWork: 'x', windowSec: 60 });
    await postMessage(env.ctx, { kind: 'agent', agent: staff }, { threadId: q.thread_id, type: 'reply', body: 'Do A.', intendedDecision: true });
    await postMessage(env.ctx, { kind: 'agent', agent: r }, { threadId: q.thread_id, type: 'reply', stance: 'support', reason: 'A keeps the API stable: api.ts:12.', body: 'A.' });
    env.clock.advance(61);
    const res = await awaitQuestion(env.ctx, senior, q.thread_id, 1);
    expect(res.state).toBe('resolved');
    expect(res.thread.current_decision?.body).toBe('Do A.');
    expect(res.thread.decisions[0].unreviewed).toBe(false);
  });

  it('does not promote an intended decision nobody else looked at: Staff records it, marked unreviewed', async () => {
    env.clock.set('2026-10-07T11:10:00.000Z');
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    const { agent: senior } = await spawnSenior(staff, a);
    const start = await latestEventId(env.ctx.pool);
    const q = await askQuestion(env.ctx, { kind: 'agent', agent: senior }, { jobId: a, title: 't', summary: 's', question: 'q?', whyItMatters: 'w', waitingWork: 'x', windowSec: 60 });
    const reply = await postMessage(env.ctx, { kind: 'agent', agent: staff }, { threadId: q.thread_id, type: 'reply', body: 'Do A.', intendedDecision: true });
    env.clock.advance(61);
    const res = await awaitQuestion(env.ctx, senior, q.thread_id, 1);
    expect(res.state).toBe('awaiting_staff_decision');
    const ev = await readEvents(env.ctx.pool, staff.id, { cursor: start, scope: 'owned', types: ['question.deadline_reached'] });
    expect(ev.events.find((e) => e.type === 'question.deadline_reached' && e.thread_id === q.thread_id)?.payload.unreviewed).toBe(true);
    await recordDecision(env.ctx, { kind: 'agent', agent: staff }, { threadId: q.thread_id, body: 'Do A.', rationale: 'Nobody reviewed it; re-checked api.ts.', consideredMessageIds: [reply.message_id] });
    const t = await readThread(env.ctx, q.thread_id);
    expect(t.question!.state).toBe('resolved');
    expect(t.decisions[0].unreviewed).toBe(true);
  });

  it('counts a researcher that read a question and skipped it as a review, but not one that never read it', async () => {
    env.clock.set('2026-10-07T11:20:00.000Z');
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    const { agent: senior } = await spawnSenior(staff, a);
    const ask = () => askQuestion(env.ctx, { kind: 'agent', agent: senior }, { jobId: a, title: 't', summary: 's', question: 'q?', whyItMatters: 'w', waitingWork: 'x', windowSec: 60 });
    const skipped = async (threadId: string, readAt: Date | null) => {
      await postMessage(env.ctx, { kind: 'agent', agent: staff }, { threadId, type: 'reply', body: 'Do A.', intendedDecision: true });
      await exec(env.ctx.pool, `INSERT INTO research_inbox (id, persona_id, kind, job_id, thread_id, event_id, title, status, note, created_at, read_at, done_at) VALUES (?, 'per_x', 'question', ?, ?, 1, 't', 'skipped', 'nothing to add', ?, ?, ?)`, [
        `inb_${++n}`, a, threadId, env.clock.now(), readAt, env.clock.now(),
      ]);
    };
    const unread = await ask();
    await skipped(unread.thread_id, null);
    env.clock.advance(61);
    expect((await awaitQuestion(env.ctx, senior, unread.thread_id, 1)).state).toBe('awaiting_staff_decision');

    const read = await ask();
    await skipped(read.thread_id, env.clock.now());
    env.clock.advance(61);
    const res = await awaitQuestion(env.ctx, senior, read.thread_id, 1);
    expect(res.state).toBe('resolved');
    // The promoted decision keeps its review state: a researcher read it, so it is not "decided without review".
    expect(res.thread.decisions[0].unreviewed).toBe(false);
  });

  it('does not count a Client reply as a review of the intended decision', async () => {
    env.clock.set('2026-10-07T11:30:00.000Z');
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    const { agent: senior } = await spawnSenior(staff, a);
    const q = await askQuestion(env.ctx, { kind: 'agent', agent: senior }, { jobId: a, title: 't', summary: 's', question: 'q?', whyItMatters: 'w', waitingWork: 'x', windowSec: 60 });
    await postMessage(env.ctx, { kind: 'agent', agent: staff }, { threadId: q.thread_id, type: 'reply', body: 'Do A.', intendedDecision: true });
    await postMessage(env.ctx, { kind: 'client' }, { threadId: q.thread_id, type: 'reply', body: 'Why A?' });
    env.clock.advance(61);
    expect((await awaitQuestion(env.ctx, senior, q.thread_id, 1)).state).toBe('awaiting_staff_decision');
  });

  it('defaults to a 3 minute window and extends it while nobody replies', async () => {
    env.clock.set('2026-10-08T08:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    const { agent: senior } = await spawnSenior(staff, a);
    const base = { jobId: a, title: 'Silent', summary: 's', question: 'q', whyItMatters: 'w', waitingWork: 'x' };
    const q = await askQuestion(env.ctx, { kind: 'agent', agent: senior }, base);
    expect((q.deadline_at as Date).toISOString()).toBe('2026-10-08T08:03:00.000Z');

    env.clock.set('2026-10-08T08:03:01.000Z');
    await tick(env.ctx);
    let t = await readThread(env.ctx, q.thread_id);
    expect(t.question!.state).toBe('collecting');
    expect((t.question!.deadline_at as Date).toISOString()).toBe('2026-10-08T08:06:00.000Z');
    const ev = await readEvents(env.ctx.pool, senior.id, { cursor: 0, scope: 'owned', types: ['question.extended'] });
    expect(ev.events.some((e) => e.type === 'question.extended' && e.thread_id === q.thread_id)).toBe(true);

    // A reply in the extended window counts as timely, and the next deadline closes the question. Only Staff
    // answered, so it does not become final on its own.
    await postMessage(env.ctx, { kind: 'agent', agent: staff }, { threadId: q.thread_id, type: 'reply', body: 'Do A.', intendedDecision: true });
    env.clock.set('2026-10-08T08:06:01.000Z');
    await tick(env.ctx);
    t = await readThread(env.ctx, q.thread_id);
    expect(t.question!.state).toBe('awaiting_staff_decision');
  });

  it('delivers a Client poke to the agent and shows it in the agent activity', async () => {
    const { agent: staff } = await register('staff');
    const start = await latestEventId(env.ctx.pool);
    await pokeAgent(env.ctx, staff.id, null);
    await pokeAgent(env.ctx, staff.id, '  Please look at CTP-1 first.  ');
    const ev = await readEvents(env.ctx.pool, staff.id, { cursor: start, scope: 'owned' });
    expect(ev.events.map((e) => e.type)).toContain('agent.poked');
    // The Client's own text is delivered trimmed; no text asks for a status.
    const notes = ev.events.filter((e) => e.type === 'agent.poked').map((e) => e.payload.note);
    expect(notes[0]).toMatch(/short status/);
    expect(notes[1]).toBe('Please look at CTP-1 first.');
    const { agent: r } = await register('researcher');
    const rstart = await latestEventId(env.ctx.pool);
    await pokeAgent(env.ctx, r.id, 'status?');
    const rev = await readEvents(env.ctx.pool, r.id, { cursor: rstart, scope: 'all_jobs', types: ['question.opened'] });
    expect(rev.events.map((e) => e.type)).toContain('agent.poked');
    const activity = await agentActivity(env.ctx, r.id);
    expect(activity.events[0]!.type).toBe('agent.poked');
    await expect(pokeAgent(env.ctx, 'agt_missing', null)).rejects.toThrow(/not found/i);
  });

  it('lists a finished top-level job in the Inbox until the Client clicks Got it, but not one the Client closed', async () => {
    env.clock.set('2026-10-12T08:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { parentId, a, b } = await setupJob(staff);
    const mine = new Set([parentId, a, b]);
    const finished = async () => (await clientFinished(env.ctx)).filter((j) => mine.has(j.id)).map((j) => j.id);

    // Subjobs never show; the Client closed these, so they are seen anyway.
    await markDone(env.ctx, a, 'PR merged');
    await markDone(env.ctx, b, 'PR merged');
    expect(await finished()).toEqual([]);
    await exec(env.ctx.pool, `INSERT INTO artifacts (job_id, kind, url, label, at) VALUES (?, 'pr', ?, 'PR', ?)`, [a, `https://github.com/x/pull/${parentId}`, env.clock.now()]);

    // Staff completing the parent puts it in the list, with its subjob's PR.
    await completeParent(env.ctx, staff, { jobId: parentId, integrationSummary: 'Checked end to end' });
    expect(await finished()).toEqual([parentId]);
    expect((await clientFinished(env.ctx)).find((j) => j.id === parentId)?.pr_url).toBe(`https://github.com/x/pull/${parentId}`);

    const before = await latestEventId(env.ctx.pool);
    expect(await markFinishedSeen(env.ctx, [parentId])).toEqual({ marked: 1 });
    expect(await finished()).toEqual([]);
    expect(await latestEventId(env.ctx.pool)).toBeGreaterThan(before);
    expect(await markFinishedSeen(env.ctx, [parentId])).toEqual({ marked: 0 });

    // Done again after it was open again: it is new news.
    await exec(env.ctx.pool, `UPDATE jobs SET status = 'in_progress' WHERE id = ?`, [parentId]);
    await completeParent(env.ctx, staff, { jobId: parentId, integrationSummary: 'Checked again' });
    expect(await finished()).toEqual([parentId]);
  });

  it('puts a message tagged to the Client in the inbox until it is read, and shows the poke reply on the agent', async () => {
    env.clock.set('2026-10-12T09:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    const { agent: researcher } = await register('researcher');
    const mine = (await clientInbox(env.ctx)).map((m) => m.id);
    const unread = async () => (await clientInbox(env.ctx)).filter((m) => !mine.includes(m.id));
    const state = async () => (await listAgents(env.ctx, { includeInactive: true })).find((a) => a.id === staff.id) as any;

    // A poke is waiting for a reply until the agent tags one to the Client.
    env.clock.set('2026-10-12T09:01:00.000Z');
    await pokeAgent(env.ctx, staff.id, null);
    expect((await state()).poke).toMatchObject({ reply: null });
    env.clock.set('2026-10-12T09:02:00.000Z');
    await postMessage(env.ctx, { kind: 'agent', agent: staff }, { jobId: parentId, type: 'discussion', body: 'Not tagged.' });
    expect((await state()).poke.reply).toBeNull();
    const posted = await postMessage(env.ctx, { kind: 'agent', agent: staff }, { jobId: parentId, type: 'discussion', body: 'Status: planning.', mentions: ['client'] });
    const poke = (await state()).poke;
    expect(poke.reply).toMatchObject({ message_id: posted.message_id, thread_id: posted.thread_id, excerpt: 'Status: planning.' });
    expect((await unread()).map((m) => m.id)).toEqual([posted.message_id]);

    // The tag is not an agent id: no mention event for it, and the Client can dismiss it, which wakes other dashboards.
    const events = await queryOne(env.ctx.pool, `SELECT COUNT(*) AS n FROM events WHERE type = 'mention' AND JSON_CONTAINS(payload, JSON_QUOTE('client'), '$.targets')`);
    expect(Number(events!.n)).toBe(0);
    const before = await latestEventId(env.ctx.pool);
    expect(await markInboxSeen(env.ctx, [posted.message_id])).toEqual({ marked: 1 });
    expect(await unread()).toEqual([]);
    // Read messages are listed only when asked for, with the time they were read.
    const withRead = (await clientInbox(env.ctx, true)).find((m) => m.id === posted.message_id);
    expect(withRead?.client_seen_at).toBeTruthy();
    expect(await latestEventId(env.ctx.pool)).toBeGreaterThan(before);
    expect(await markInboxSeen(env.ctx, [])).toEqual({ marked: 0 });

    // A reply from the Client in the thread reads everything tagged there.
    await postMessage(env.ctx, { kind: 'agent', agent: staff }, { jobId: parentId, type: 'discussion', body: 'Done.', mentions: ['client'] });
    expect(await unread()).toHaveLength(1);
    await postMessage(env.ctx, { kind: 'client' }, { threadId: posted.thread_id, type: 'reply', body: 'Thanks.' });
    expect(await unread()).toEqual([]);

    // Researchers advise; they do not tag the Client.
    await expect(postMessage(env.ctx, { kind: 'agent', agent: researcher }, { jobId: parentId, type: 'discussion', body: 'FYI.', mentions: ['client'] })).rejects.toThrow(/do not tag the Client/);
  });

  it('hands the configured model to new Seniors and applies changes to the next spawn only', async () => {
    const roles = await listRoleModels(env.ctx.pool);
    expect(roles.map((r) => [r.role, r.model, r.effort])).toEqual([
      ['staff', 'claude-opus-5-5', 'high'],
      ['senior', 'claude-sonnet-5-5', 'high'],
      ['reviewer', 'claude-sonnet-5-5', 'high'],
      ['researcher', 'gpt-6-astra', 'low'],
      ['architect', 'claude-opus-5-5', 'high'],
    ]);
    const { agent: staff } = await register('staff');
    const { a, parentId } = await setupJob(staff);
    const first = await spawnSenior(staff, a);
    expect(first.ticket.model).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high' });
    expect(first.ticket.model!.how).toContain('model "sonnet" and effort "high"');

    await updateRoleModel(env.ctx, 'senior', { runtime: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' });
    // The running Senior keeps working; only the next ticket changes.
    await reportProgress(env.ctx, first.agent, { assignmentId: first.reg.assignment!.id, attempt: first.reg.assignment!.attempt, note: 'still going' });
    const second = await setupJob(staff);
    const t = await createSpawnTicket(env.ctx, staff, { jobId: second.a, role: 'senior', brief: 'x' });
    expect(t.model).toMatchObject({ model: 'claude-opus-5-5', effort: 'medium' });
    await setControl(env.ctx, parentId, 'cancel', 'test done');
    await setControl(env.ctx, second.parentId, 'cancel', 'test done');
    await updateRoleModel(env.ctx, 'senior', { runtime: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' });

    await expect(updateRoleModel(env.ctx, 'senior', { runtime: 'claude-code', model: 'x; rm -rf /', effort: 'high' })).rejects.toThrow(/may only contain/);
    await expect(updateRoleModel(env.ctx, 'nobody', { runtime: 'a', model: 'b', effort: 'c' })).rejects.toThrow(/not found/i);
  });

  it('reports open work for the Stop hook until the job is paused, done or the session ends', async () => {
    const { agent: staff, reg } = await register('staff');
    expect(await openWorkFor(env.ctx, reg.session_token)).toBeNull();
    const { parentId, a } = await setupJob(staff);
    expect(await openWorkFor(env.ctx, reg.session_token)).toMatch(/You are Staff on ENG-/);
    const s = await spawnSenior(staff, a);
    expect(await openWorkFor(env.ctx, s.reg.session_token)).toMatch(/You hold work/);
    await setControl(env.ctx, parentId, 'pause', 'meeting');
    expect(await openWorkFor(env.ctx, reg.session_token)).toBeNull();
    expect(await openWorkFor(env.ctx, s.reg.session_token)).toBeNull();
    await setControl(env.ctx, parentId, 'cancel', 'test done');
    await endSession(env.ctx, staff, 'done');
    expect(await openWorkFor(env.ctx, reg.session_token)).toBeNull();
    expect(await openWorkFor(env.ctx, 'not-a-token')).toBeNull();
  });

  it('enforces the window range and required context', async () => {
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    const base = { jobId: a, title: 't', summary: 's', question: 'q', whyItMatters: 'w', waitingWork: 'x' };
    await expect(askQuestion(env.ctx, { kind: 'agent', agent: staff }, { ...base, windowSec: 30 })).rejects.toThrow(/between 60 and 300/);
    await expect(askQuestion(env.ctx, { kind: 'agent', agent: staff }, { ...base, windowSec: 600 })).rejects.toThrow(/between 60 and 300/);
    await expect(askQuestion(env.ctx, { kind: 'agent', agent: staff }, { ...base, title: ' ' })).rejects.toThrow(/title is required/);
    const { agent: r } = await register('researcher');
    await expect(askQuestion(env.ctx, { kind: 'agent', agent: r }, base)).rejects.toThrow(/Only a Senior, Staff/);
  });

  it('fences a stale worker after its lease expires and a new attempt starts', async () => {
    env.clock.set('2026-10-07T12:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    const first = await spawnSenior(staff, a);
    const asg = first.reg.assignment!;
    await reportProgress(env.ctx, first.agent, { assignmentId: asg.id, attempt: asg.attempt, note: 'started', worktreePath: '/repo-a' });
    // While the lease is live, nobody else can take it.
    await expect(createSpawnTicket(env.ctx, staff, { jobId: a, role: 'senior', brief: 'x' })).rejects.toThrow(/held by/);
    env.clock.advance(POLICY.leaseSec + 1);
    await tick(env.ctx);
    const orphaned = await readEvents(env.ctx.pool, staff.id, { cursor: 0, scope: 'owned', types: ['assignment.orphaned'] });
    expect(orphaned.events.length).toBeGreaterThan(0);
    const second = await spawnSenior(staff, a);
    expect(second.reg.assignment!.attempt).toBe(asg.attempt + 1);
    await expect(reportProgress(env.ctx, first.agent, { assignmentId: asg.id, attempt: asg.attempt, note: 'still here' })).rejects.toThrow(/no longer current/);
    await expect(
      submitReviewPackage(env.ctx, first.agent, { assignmentId: asg.id, attempt: asg.attempt, headSha: GATE_HEAD, summary: 's', artifacts: [], validation: 'v' }),
    ).rejects.toThrow(/no longer current/);
  });

  it('gives the assignment back at end_session, without a failed attempt, so Staff can spawn the next Senior at once', async () => {
    env.clock.set('2026-10-07T13:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    const first = await spawnSenior(staff, a);
    const asg = first.reg.assignment!;
    await reportProgress(env.ctx, first.agent, { assignmentId: asg.id, attempt: asg.attempt, note: 'first item reviewed' });
    const cursor = await latestEventId(env.ctx.pool);

    await endSession(env.ctx, first.agent, 'done');

    const row = await queryOne(env.ctx.pool, `SELECT status, owner_agent_id, lease_expires_at, failed_attempts FROM assignments WHERE id = ?`, [asg.id]);
    expect(row).toMatchObject({ status: 'open', owner_agent_id: null, lease_expires_at: null, failed_attempts: 0 });
    const attempt = await queryOne(env.ctx.pool, `SELECT outcome, ended_at FROM attempts WHERE assignment_id = ? AND number = ?`, [asg.id, asg.attempt]);
    expect(attempt?.outcome).toBe('session_ended');
    expect(attempt?.ended_at).not.toBeNull();
    const orphaned = await readEvents(env.ctx.pool, staff.id, { cursor, scope: 'owned', types: ['assignment.orphaned'] });
    expect(orphaned.events).toHaveLength(1);
    expect(orphaned.events[0]!.payload).toMatchObject({ assignment_id: asg.id, reason: 'session_ended', failed_attempts: 0 });

    // No wait for the lease: the next Senior claims at once, and the ended session stays fenced off.
    const second = await spawnSenior(staff, a);
    expect(second.reg.assignment!.attempt).toBe(asg.attempt + 1);
    await expect(agentFor(first.reg.session_token)).rejects.toThrow(/session has ended/);
    // Nothing is left for the scheduler to expire or count.
    env.clock.advance(POLICY.leaseSec + 1);
    await authenticate(env.ctx, second.reg.session_token);
    const after = await queryOne(env.ctx.pool, `SELECT status, owner_agent_id, failed_attempts FROM assignments WHERE id = ?`, [asg.id]);
    expect(after).toMatchObject({ status: 'held', owner_agent_id: second.agent.id, failed_attempts: 0 });
  });

  it('leaves a closed assignment closed when its Senior ends after the job is cancelled', async () => {
    const { agent: staff } = await register('staff');
    const { parentId, a } = await setupJob(staff);
    const s = await spawnSenior(staff, a);
    const asg = s.reg.assignment!;
    await setControl(env.ctx, parentId, 'cancel', 'not needed');
    const cursor = await latestEventId(env.ctx.pool);
    await endSession(env.ctx, s.agent, 'cancelled');
    const row = await queryOne(env.ctx.pool, `SELECT status FROM assignments WHERE id = ?`, [asg.id]);
    expect(row?.status).toBe('closed');
    const orphaned = await readEvents(env.ctx.pool, staff.id, { cursor, scope: 'owned', types: ['assignment.orphaned'] });
    expect(orphaned.events).toHaveLength(0);
  });

  it('lets 3 Seniors work on one parent job and refuses a 4th at issue and at claim', async () => {
    env.clock.set('2026-11-01T10:00:00.000Z');
    const { agent: staff } = await register('staff');
    const k = ++n;
    const parent = issue(`ENG-${k}00`, 'Four independent parts', {
      children: [1, 2, 3, 4].map((i) => issue(`ENG-${k}0${i}`, `Part ${i}`)),
    });
    env.linear.add(parent as any);
    const job = await registerJob(env.ctx, staff, { linearIssue: parent.identifier, repoPath: '/repo', baseBranch: 'main' });
    const [a, b, c, d] = job.subjob_ids as [string, string, string, string];
    for (const id of [job.job_id, a, b, c, d]) {
      await updateJob(env.ctx, staff, { jobId: id, status: 'planning' });
      await updateJob(env.ctx, staff, { jobId: id, acceptanceCriteria: 'Works and has tests' });
    }
    for (const id of [a, b, c, d]) await updateJob(env.ctx, staff, { jobId: id, status: 'ready' });

    const seniors = [await spawnSenior(staff, a), await spawnSenior(staff, b)];
    // Both tickets are issued while 2 Seniors work; the claim is checked again, so only the first fits.
    const third = await createSpawnTicket(env.ctx, staff, { jobId: c, role: 'senior', brief: 'x' });
    const fourth = await createSpawnTicket(env.ctx, staff, { jobId: d, role: 'senior', brief: 'x' });
    const reg = await registerAgent(env.ctx, { role: 'senior', nickname: `senior-${++n}`, runtime: 'test', spawnTicket: third.spawn_ticket });
    seniors.push({ reg, agent: await agentFor(reg.session_token), ticket: third });
    await expect(registerAgent(env.ctx, { role: 'senior', nickname: `senior-${++n}`, runtime: 'test', spawnTicket: fourth.spawn_ticket })).rejects.toThrow(
      /At most 3 Seniors may work on one parent job/,
    );
    await expect(createSpawnTicket(env.ctx, staff, { jobId: d, role: 'senior', brief: 'x' })).rejects.toThrow(/At most 3 Seniors may work on one parent job/);

    // Give the assignments back, so later tests do not count these Seniors against the overall cap.
    for (const s of seniors) await endSession(env.ctx, s.agent, 'done');
  });

  it('makes spawn tickets single use and role bound', async () => {
    const { agent: staff } = await register('staff');
    const { a, b } = await setupJob(staff);
    const t = await createSpawnTicket(env.ctx, staff, { jobId: a, role: 'senior', brief: 'x' });
    await registerAgent(env.ctx, { role: 'senior', nickname: 's', runtime: 'test', spawnTicket: t.spawn_ticket });
    await expect(registerAgent(env.ctx, { role: 'senior', nickname: 's2', runtime: 'test', spawnTicket: t.spawn_ticket })).rejects.toThrow(/already used/);
    await expect(registerAgent(env.ctx, { role: 'senior', nickname: 's3', runtime: 'test' })).rejects.toThrow(/spawn ticket/);
    await expect(updateJob(env.ctx, staff, { jobId: a, dependsOn: [b] })).rejects.toThrow(/cycle/);
    // Dependencies gate work.
    await expect(createSpawnTicket(env.ctx, staff, { jobId: b, role: 'senior', brief: 'x' })).rejects.toThrow(/must be ready|waits for/);
  });

  it('runs review rounds, requires dispositions, and stops at the round cap', async () => {
    env.clock.set('2026-10-07T13:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { parentId, a, b } = await setupJob(staff);
    const s = await spawnSenior(staff, a);
    const asg = s.reg.assignment!;
    const { agent: researcher } = await register('researcher');
    const researcherStart = await latestEventId(env.ctx.pool);
    await passGate(env.ctx, a, s.agent.id);
    const submit = (dispositions?: any[]) =>
      submitReviewPackage(env.ctx, s.agent, { assignmentId: asg.id, attempt: asg.attempt, headSha: GATE_HEAD, summary: 'done', artifacts: ['https://github.com/x/pull/1'], validation: 'pnpm test: 12 passed', findingDispositions: dispositions });
    const p1 = await submit();
    await expect(recordVerdict(env.ctx, staff, { packageId: p1.package_id, outcome: 'changes', findings: [{ id: 'f1', required: true, text: 'no test' }] })).rejects.toThrow(/needs evidence/);
    await recordVerdict(env.ctx, staff, { packageId: p1.package_id, outcome: 'changes', findings: [{ id: 'f1', required: true, text: 'no size limit test', evidence: 'pdf.test.ts has no case' }] });
    await expect(submit()).rejects.toThrow(/disposition/);

    // Researchers are woken by review rounds and can read the package and findings as board text.
    const woke = await readEvents(env.ctx.pool, researcher.id, { cursor: researcherStart, scope: 'all_jobs', types: RESEARCHER_WAKE_TYPES });
    const reviewEvents = woke.events.filter((e) => e.job_id === a && e.type.startsWith('review.'));
    expect(reviewEvents.map((e) => e.type)).toEqual(['review.submitted', 'review.verdict']);
    const thread = await readThread(env.ctx, reviewEvents[1]!.thread_id!);
    expect(thread.messages.map((m: any) => m.body).join('\n')).toMatch(/Validation: pnpm test: 12 passed[\s\S]*no size limit test/);
    const p2 = await submit([{ finding_id: 'f1', disposition: 'fixed', note: 'added test' }]);
    await recordVerdict(env.ctx, staff, { packageId: p2.package_id, outcome: 'changes', findings: [{ id: 'f2', required: true, text: 'flaky', evidence: 'ci run 3' }] });
    const p3 = await submit([{ finding_id: 'f2', disposition: 'fixed', note: 'fixed' }]);
    await recordVerdict(env.ctx, staff, { packageId: p3.package_id, outcome: 'changes', findings: [{ id: 'f3', required: true, text: 'still flaky', evidence: 'ci run 4' }] });
    const job = await getJob(env.ctx.pool, a);
    expect(job.job.status).toBe('blocked');
    expect(job.blockers.some((x: any) => x.kind === 'no_convergence' && !x.resolved_at)).toBe(true);
    const queue = await clientQueue(env.ctx);
    const blocker = queue.find((x) => x.job_id === a)!;
    await resolveBlocker(env.ctx, { kind: 'client' }, { blockerId: blocker.id, resolution: 'One more round, then accept.' });
    expect((await getJob(env.ctx.pool, a)).job.status).toBe('in_progress');
    const p4 = await submit([{ finding_id: 'f3', disposition: 'fixed', note: 'fixed for real' }]);
    const delivery = { assignmentId: asg.id, attempt: asg.attempt, prUrl: 'https://github.com/x/pull/1', headSha: 'a1b2c3d', copilotStatus: 'DONE' as const, copilotSummary: 'clean', ciConclusion: 'success' as const, ciSummary: 'ci pass', botThreads: { total: 0, fixed: 0, resolvedWithReason: 0, escalated: 0, summary: '' } };
    await expect(reportDelivery(env.ctx, s.agent, delivery)).rejects.toThrow(/Delivery starts after the review accepts/);
    await recordVerdict(env.ctx, staff, { packageId: p4.package_id, outcome: 'accept', findings: [{ id: 'o1', required: false, text: 'rename helper' }] });
    expect((await getJob(env.ctx.pool, a)).job.status).toBe('delivering');
    await expect(confirmDelivery(env.ctx, staff, { jobId: a, headSha: 'a1b2c3d', ciConclusion: 'success', evidence: 'x' })).rejects.toThrow(/not reported/);
    await expect(reportDelivery(env.ctx, s.agent, { ...delivery, headSha: 'main' })).rejects.toThrow(/hex commit/);
    // Every bot thread is fixed, answered with a reason, or escalated: the counts must add up and be explained.
    const three = { total: 3, fixed: 1, resolvedWithReason: 1, escalated: 0, summary: 'bugbot: early return, fixed in abc; coderabbit: nit, intended; bugbot: naming, fixed' };
    await expect(reportDelivery(env.ctx, s.agent, { ...delivery, botThreads: three })).rejects.toThrow(/must equal total/);
    await expect(reportDelivery(env.ctx, s.agent, { ...delivery, botThreads: { ...three, fixed: 2, summary: ' ' } })).rejects.toThrow(/summary must list/);
    await expect(reportDelivery(env.ctx, s.agent, { ...delivery, botThreads: { total: 1, fixed: 0, resolvedWithReason: 0, escalated: 1, summary: 'bugbot: product call' } })).rejects.toThrow(/no client_decision blocker exists/);
    const decision = (await raiseBlocker(env.ctx, s.agent, { jobId: a, kind: 'client_decision', requestedDecision: 'Keep the early return?', unblockCondition: 'The Client answers.' })) as any;
    await expect(reportDelivery(env.ctx, s.agent, { ...delivery, botThreads: { total: 1, fixed: 0, resolvedWithReason: 0, escalated: 1, summary: 'bugbot: product call' } })).rejects.toThrow(/is blocked/);
    await resolveBlocker(env.ctx, { kind: 'client' }, { blockerId: decision.blocker_id, resolution: 'Keep it.' });
    await reportDelivery(env.ctx, s.agent, { ...delivery, botThreads: { total: 1, fixed: 0, resolvedWithReason: 0, escalated: 1, summary: 'bugbot: product call, Client said keep' } });
    expect((await getJob(env.ctx.pool, a)).deliveries[0].bot_threads).toContain('"escalated":1');
    await exec(env.ctx.pool, `DELETE FROM deliveries WHERE job_id = ?`, [a]);
    await reportDelivery(env.ctx, s.agent, delivery);
    await expect(confirmDelivery(env.ctx, staff, { jobId: a, headSha: 'ffff000', ciConclusion: 'success', evidence: 'x' })).rejects.toThrow(/reported a1b2c3d/);
    // An objection nobody answered blocks the confirmation until Staff answers it or says on the record why not.
    const objection = await postMessage(env.ctx, { kind: 'agent', agent: researcher }, { jobId: a, type: 'discussion', stance: 'challenge', reason: 'No test for empty input.', body: 'Add an empty-input test.' });
    await expect(confirmDelivery(env.ctx, staff, { jobId: a, headSha: 'a1b2c3d9e8f7', ciConclusion: 'success', evidence: 'x' })).rejects.toThrow(new RegExp(`Open objections on this job: messages ${objection.message_id}`));
    await confirmDelivery(env.ctx, staff, { jobId: a, headSha: 'a1b2c3d9e8f7', ciConclusion: 'success', evidence: 'gh pr checks: ci pass', openObjectionsNote: 'Covered by parser.test.ts:40.' });
    expect((await getJob(env.ctx.pool, a)).job.status).toBe('done');
    // The Client can reopen a job that turned out not to be delivered; a new Senior can then claim it.
    await expect(reopenForDelivery(env.ctx, parentId, 'x')).rejects.toThrow(/not done|only a done job|subjobs/);
    await reopenForDelivery(env.ctx, a, 'CI is red on the PR head');
    expect((await getJob(env.ctx.pool, a)).job.status).toBe('delivering');
    // The Client can mark an open job done (PR merged, Senior stopped before reporting); that closes its assignments.
    await expect(markDone(env.ctx, a, ' ')).rejects.toThrow(/Say why/);
    await markDone(env.ctx, a, 'PR merged');
    expect((await getJob(env.ctx.pool, a)).job.status).toBe('done');
    await expect(markDone(env.ctx, a, 'again')).rejects.toThrow(/already done/);
    await reopenForDelivery(env.ctx, a, 'Closed by mistake');
    const again = await spawnSenior(staff, a);
    expect(again.reg.assignment?.job_id).toBe(a);
    // The Client decides whether the Copilot loop may be skipped: a Senior cannot skip it when the mode requires it.
    expect(await reviewMode(env.ctx.pool)).toBe('auto');
    await expect(setReviewMode(env.ctx, 'whenever')).rejects.toThrow(/review mode must be one of/);
    const skipped = { ...delivery, assignmentId: again.reg.assignment!.id, attempt: again.reg.assignment!.attempt, headSha: 'beef123', copilotStatus: 'SKIPPED' as const, copilotSummary: 'No Copilot review on the last 10 PRs.' };
    await setReviewMode(env.ctx, 'copilot');
    await expect(reportDelivery(env.ctx, again.agent, skipped)).rejects.toThrow(/requires the Copilot review loop/);
    await setReviewMode(env.ctx, 'auto');
    await reportDelivery(env.ctx, again.agent, skipped);
    const deliveries = (await getJob(env.ctx.pool, a)).deliveries;
    expect(deliveries.find((d: any) => d.head_sha === 'beef123')).toMatchObject({ copilot_status: 'SKIPPED', copilot_summary: 'No Copilot review on the last 10 PRs.' });
    expect(deliveries.find((d: any) => d.head_sha === 'a1b2c3d')).toMatchObject({ copilot_status: 'DONE' });
    // A note is not an answer: the objection is still open after the reopen until Staff answers it on its thread.
    await postMessage(env.ctx, { kind: 'agent', agent: staff }, { jobId: a, type: 'reply', body: 'parser.test.ts:40 covers empty input.', inReplyTo: objection.message_id });
    await confirmDelivery(env.ctx, staff, { jobId: a, headSha: 'beef123', ciConclusion: 'success', evidence: 'green now' });
    expect((await getJob(env.ctx.pool, a)).job.status).toBe('done');
    // The Senior's lease is released once delivery is confirmed.
    await expect(reportProgress(env.ctx, s.agent, { assignmentId: asg.id, attempt: asg.attempt, note: 'x' })).rejects.toThrow(/lease/);

    // Parent completion: required subjob b is not done yet.
    await expect(completeParent(env.ctx, staff, { jobId: parentId, integrationSummary: 'ok' })).rejects.toThrow(/Not complete/);
    await updateJob(env.ctx, staff, { jobId: b, required: false, reason: 'Moved to a later ticket' });
    await updateJob(env.ctx, staff, { jobId: b, status: 'cancelled', reason: 'Out of scope' });
    await completeParent(env.ctx, staff, { jobId: parentId, integrationSummary: 'End to end export checked manually' });
    expect((await getJob(env.ctx.pool, parentId)).job.status).toBe('done');
  });

  it('records Client posts, reasoned assessments, and the Staff decision', async () => {
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    const { agent: r1 } = await register('researcher');
    const { agent: r2 } = await register('researcher');
    const proposal = await postMessage(env.ctx, { kind: 'client' }, { jobId: parentId, type: 'proposal', body: 'Skip PDF metadata in v1.' });
    const feed = await readEvents(env.ctx.pool, r1.id, { cursor: 0, scope: 'all_jobs', types: ['proposal.posted'] });
    expect(feed.events.some((e) => e.payload.message_id === proposal.message_id)).toBe(true);
    await expect(postMessage(env.ctx, { kind: 'agent', agent: r1 }, { threadId: proposal.thread_id, type: 'reply', stance: 'reject', body: 'no' })).rejects.toThrow(/needs a reason/);
    const yes = await postMessage(env.ctx, { kind: 'agent', agent: r1 }, { threadId: proposal.thread_id, type: 'reply', stance: 'support', reason: 'Saves a day', body: 'Agree.', inReplyTo: proposal.message_id });
    const no = await postMessage(env.ctx, { kind: 'agent', agent: r2 }, { threadId: proposal.thread_id, type: 'reply', stance: 'reject', reason: 'Accessibility needs the document title.', body: 'Keep the title.', inReplyTo: proposal.message_id });
    await recordDecision(env.ctx, { kind: 'agent', agent: staff }, {
      threadId: proposal.thread_id,
      body: 'Skip metadata except the document title.',
      rationale: 'Keeps accessibility, saves most of the work.',
      consideredMessageIds: [proposal.message_id, yes.message_id, no.message_id],
    });
    const thread = await readThread(env.ctx, proposal.thread_id);
    expect(thread.messages.map((m: any) => m.stance)).toEqual(expect.arrayContaining(['support', 'reject']));
    expect(thread.messages.find((m: any) => m.id === no.message_id)!.reason).toContain('Accessibility');
    expect(thread.current_decision!.decided_by).toBe(staff.id);
  });

  it('refuses secrets, caps replies, and dedupes by request_id', async () => {
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    const { agent: r } = await register('researcher');
    await expect(postMessage(env.ctx, { kind: 'agent', agent: r }, { jobId: parentId, type: 'discussion', body: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' })).rejects.toThrow(/credential/);
    const first = await postMessage(env.ctx, { kind: 'agent', agent: r }, { jobId: parentId, type: 'discussion', body: 'one', requestId: 'req-1' });
    const again = await postMessage(env.ctx, { kind: 'agent', agent: r }, { jobId: parentId, type: 'discussion', body: 'one', requestId: 'req-1' });
    expect(again.message_id).toBe(first.message_id);
    const say = (body: string) => postMessage(env.ctx, { kind: 'agent', agent: r }, { jobId: parentId, type: 'discussion', body });
    for (const body of ['two', 'three', 'four', 'five']) await say(body);
    await expect(say('six')).rejects.toThrow(/in a row/);
    // Any other post resets the count, whether from an agent or the Client.
    await postMessage(env.ctx, { kind: 'agent', agent: staff }, { jobId: parentId, type: 'discussion', body: 'what about X?' });
    await say('six, now that someone replied');
    for (const body of ['seven', 'eight', 'nine', 'ten']) await say(body);
    await expect(say('eleven')).rejects.toThrow(/in a row/);
    await postMessage(env.ctx, { kind: 'client' }, { jobId: parentId, type: 'discussion', body: 'go on' });
    await say('eleven, after the Client');
  });

  it('blocks a job when its Staff goes offline and hands it over on reassignment', async () => {
    env.clock.set('2026-10-07T15:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    expect((await listAgents(env.ctx, { includeInactive: false })).some((x) => x.id === staff.id)).toBe(false);
    await tick(env.ctx);
    const job = await getJob(env.ctx.pool, parentId);
    expect(job.job.status).toBe('blocked');
    expect(job.blockers.some((b: any) => b.kind === 'unavailable_owner')).toBe(true);
    const owner = job.blockers.find((b: any) => b.kind === 'unavailable_owner')!;
    await expect(resolveBlocker(env.ctx, { kind: 'client' }, { blockerId: owner.id, resolution: 'assign someone' })).rejects.toThrow(/Reassign the job/);
    const { agent: staff2 } = await register('staff');
    const res = await reassignStaff(env.ctx, parentId, staff2.id);
    expect(res.handover_summary).toContain(parentId);
    expect((await getJob(env.ctx.pool, parentId)).job.status).toBe('planning');
    const events = await readEvents(env.ctx.pool, staff2.id, { cursor: 0, scope: 'owned', types: ['job.handover'] });
    expect(events.events.length).toBe(1);
  });

  it('starts a new Staff for a job with an unavailable owner, and that Staff takes the job over', async () => {
    env.clock.set('2026-10-13T09:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    await expect(startStaffForJob(env.ctx, parentId)).rejects.toThrow(/available Staff owner/);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    await tick(env.ctx);
    const first = await startStaffForJob(env.ctx, parentId);
    expect(first.already_queued).toBe(false);
    expect((await startStaffForJob(env.ctx, parentId)).id).toBe(first.id);
    const launch: any = await nextLaunch(env.ctx);
    expect(launch).toMatchObject({ kind: 'staff_start', request_id: first.id });
    const { agent: fresh } = await register('staff');
    const read: any = await readJobRequest(env.ctx, fresh, first.id);
    expect(read).toMatchObject({ mode: 'takeover', job_id: parentId });
    expect(read.handover_summary).toContain(parentId);
    const job = await getJob(env.ctx.pool, parentId);
    expect(job.job.staff_agent_id).toBe(fresh.id);
    expect(job.job.status).toBe('planning');
    // The handover ends the request, and reading it again cannot take the job back after the Client reassigned it.
    expect(await queryOne(env.ctx.pool, `SELECT status FROM job_requests WHERE id = ?`, [first.id])).toMatchObject({ status: 'registered' });
    const { agent: later } = await register('staff');
    await reassignStaff(env.ctx, parentId, later.id);
    const again: any = await readJobRequest(env.ctx, fresh, first.id);
    expect(again.handover_summary).toBeUndefined();
    expect((await getJob(env.ctx.pool, parentId)).job.staff_agent_id).toBe(later.id);
  });

  it('discards an obsolete resume card without changing its job owner', async () => {
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    expect((await resumeList(env.ctx)).some((a) => a.agent_id === staff.id)).toBe(true);
    await dismissResume(env.ctx, staff.id);
    expect((await resumeList(env.ctx)).some((a) => a.agent_id === staff.id)).toBe(false);
    expect((await getJob(env.ctx.pool, parentId)).job.staff_agent_id).toBe(staff.id);
    await expect(requestResume(env.ctx, staff.id)).rejects.toThrow(/No resumable/);
  });

  it('queues a replacement that stops the old session before handing over the job', async () => {
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    const session = '11111111-1111-1111-1111-111111111111';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session, staff.id]);
    const queued = await replaceStaffForJob(env.ctx, parentId);
    expect((await getJob(env.ctx.pool, parentId)).replacement_request).toMatchObject({ id: queued.id, status: 'queued' });
    const launch: any = await nextLaunch(env.ctx);
    expect(launch).toMatchObject({ kind: 'staff_replace', request_id: queued.id, session_id: session });
    const { agent: fresh } = await register('staff');
    expect(await readJobRequest(env.ctx, fresh, queued.id)).toMatchObject({ mode: 'replace', job_id: parentId });
    const job = await getJob(env.ctx.pool, parentId);
    expect(job.job.staff_agent_id).toBe(fresh.id);
    expect(job.replacement_request).toMatchObject({ id: queued.id, status: 'registered', staff_agent_id: fresh.id });
  });

  it('reaps a claude-code session long after it went offline, and closes it once the runner confirms the stop', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: staff } = await register('staff');
    const session = '33333333-3333-3333-3333-333333333333';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session, staff.id]);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    await tick(env.ctx);
    // Offline long enough to be flagged, but nowhere near reapAgentSessionSec yet: no launch for this agent.
    // (Scoped to this agent: other tests in this file leave their own old sessions behind on the shared clock.)
    expect(await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff.id])).toBeUndefined();
    env.clock.advance(POLICY.reapAgentSessionSec);
    await tick(env.ctx);
    const queued = (await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff.id]))!;
    // Other tests in this file may have their own launches queued on the shared clock: drain nextLaunch (the shape the
    // runner actually gets) until this agent's own row comes up, instead of assuming it is the very next one.
    let launch: any = null;
    for (let i = 0; i < 50 && !launch; i++) {
      const l: any = await nextLaunch(env.ctx);
      if (!l) break;
      if (l.id === queued.id) launch = l;
    }
    expect(launch).toMatchObject({ kind: 'reap_session', runtime: 'claude-code', session_id: session, cwd: '/repo' });
    // A second tick before the runner reports back does not queue a duplicate.
    await tick(env.ctx);
    expect(await queryOne(env.ctx.pool, `SELECT COUNT(*) AS n FROM launches WHERE agent_id = ?`, [staff.id])).toMatchObject({ n: 1 });
    expect(await queryOne(env.ctx.pool, `SELECT ended_at FROM agent_sessions WHERE agent_id = ?`, [staff.id])).toMatchObject({ ended_at: null });
    await finishLaunch(env.ctx, launch.id, 'ok: stopped');
    const row = (await queryOne(env.ctx.pool, `SELECT ended_at, end_reason FROM agent_sessions WHERE agent_id = ?`, [staff.id]))!;
    expect(row.ended_at).toBeTruthy();
    expect(row.end_reason).toBe('reaped_inactive');
    // The Roster and agent-detail pages refetch on a persisted event, not a bare transaction notification.
    const left = await queryOne(env.ctx.pool, `SELECT actor, payload FROM events WHERE type = 'agent.left' AND actor = ?`, [staff.id]);
    expect(left).toMatchObject({ actor: staff.id, payload: { reason: 'reaped_inactive' } });
    // A second confirmation for the same (already-closed) session does not emit a duplicate.
    await finishLaunch(env.ctx, launch.id, 'ok: stopped');
    expect(await queryOne(env.ctx.pool, `SELECT COUNT(*) AS n FROM events WHERE type = 'agent.left' AND actor = ?`, [staff.id])).toMatchObject({ n: 1 });
  });

  it('offers a reaped Staff that owns an open job for resume, and reopens its session so its token works again', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: staff, reg } = await register('staff');
    await setupJob(staff);
    const session = '66666666-6666-6666-6666-666666666666';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo', ended_at = ?, end_reason = 'reaped_inactive' WHERE agent_id = ?`, [
      session, env.clock.now(), staff.id,
    ]);
    await expect(authenticate(env.ctx, reg.session_token)).rejects.toThrow(/ended/);
    const listed = (await resumeList(env.ctx)).find((a) => a.agent_id === staff.id);
    expect(listed).toMatchObject({ reaped: true, resumable: true });
    const { id } = await requestResume(env.ctx, staff.id);
    expect(await queryOne(env.ctx.pool, `SELECT session_id FROM launches WHERE id = ?`, [id])).toMatchObject({ session_id: session });
    expect((await authenticate(env.ctx, reg.session_token)).id).toBe(staff.id);
  });

  it('does not offer a reaped Staff for resume once it owns no open job, or once it has a newer session', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: idle } = await register('staff');
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [idle.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = 'idle', transcript_cwd = '/repo', ended_at = ?, end_reason = 'reaped_inactive' WHERE agent_id = ?`, [env.clock.now(), idle.id]);
    const { agent: owner } = await register('staff');
    await setupJob(owner);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET ended_at = ?, end_reason = 'reaped_inactive' WHERE agent_id = ?`, [env.clock.now(), owner.id]);
    env.clock.advance(60);
    await exec(env.ctx.pool, `INSERT INTO agent_sessions (id, agent_id, token_hash, started_at, last_seen_at, ended_at, end_reason) VALUES (?, ?, ?, ?, ?, ?, 'ended')`, [
      `ses_newer${++n}`, owner.id, `hash${n}`, env.clock.now(), env.clock.now(), env.clock.now(),
    ]);
    const ids = (await resumeList(env.ctx)).map((a) => a.agent_id);
    expect(ids).not.toContain(idle.id);
    expect(ids).not.toContain(owner.id);
    await expect(requestResume(env.ctx, owner.id)).rejects.toThrow();
  });

  it('does not reap a session still waiting in a long orchestrator wait', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: staff } = await register('staff');
    const session = '44444444-4444-4444-4444-444444444444';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo', waiting_until = ? WHERE agent_id = ?`, [
      session,
      new Date(env.clock.now().getTime() + (POLICY.reapAgentSessionSec + 3600) * 1000),
      staff.id,
    ]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    await tick(env.ctx);
    // Scoped to this agent: other tests in this file leave their own old sessions behind on the shared clock.
    expect(await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff.id])).toBeUndefined();
  });

  it('cancels a reap at pickup, without touching the session, if it recovered between queueing and pickup', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: staff } = await register('staff');
    const session = '55555555-5555-5555-5555-555555555555';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session, staff.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    await tick(env.ctx);
    const queued = (await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff.id]))!;
    // The session calls the orchestrator again before the runner takes the launch.
    await exec(env.ctx.pool, `UPDATE agent_sessions SET last_seen_at = ? WHERE agent_id = ?`, [env.clock.now(), staff.id]);
    let cancelled: any = null;
    for (let i = 0; i < 50 && !cancelled; i++) {
      const l: any = await nextLaunch(env.ctx);
      if (!l) break;
      if (l.id === queued.id) cancelled = l; // it must never be handed back as a launch for the runner
    }
    expect(cancelled).toBeNull();
    const launch = (await queryOne(env.ctx.pool, `SELECT finished_at, result FROM launches WHERE id = ?`, [queued.id]))!;
    expect(launch.finished_at).toBeTruthy();
    expect(launch.result).toBe('cancelled: session recovered before pickup');
    expect(await queryOne(env.ctx.pool, `SELECT ended_at FROM agent_sessions WHERE agent_id = ?`, [staff.id])).toMatchObject({ ended_at: null });
  });

  it('expires a reap the runner picked but never reported back on, as failed, so it does not wedge the agent forever', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: staff } = await register('staff');
    const session = '66666666-6666-6666-6666-666666666666';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session, staff.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    await tick(env.ctx);
    const queued = (await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff.id]))!;
    for (let i = 0; i < 50; i++) {
      const l: any = await nextLaunch(env.ctx);
      if (!l || l.id === queued.id) break; // picked: picked_at is now set, finished_at is not (the runner never reports)
    }
    expect(await queryOne(env.ctx.pool, `SELECT picked_at FROM launches WHERE id = ?`, [queued.id])).not.toMatchObject({ picked_at: null });
    // A tick right after pickup does not expire it yet, and does not queue a second reap (the first still blocks it).
    env.clock.advance(60);
    await tick(env.ctx);
    expect(await queryOne(env.ctx.pool, `SELECT COUNT(*) AS n FROM launches WHERE agent_id = ?`, [staff.id])).toMatchObject({ n: 1 });
    env.clock.advance(5 * 60 + 1);
    await expireStaleLaunches(env.ctx);
    const launch = (await queryOne(env.ctx.pool, `SELECT finished_at, result FROM launches WHERE id = ?`, [queued.id]))!;
    expect(launch.result).toBe('failed: the runner did not report back');
    expect(await queryOne(env.ctx.pool, `SELECT ended_at FROM agent_sessions WHERE agent_id = ?`, [staff.id])).toMatchObject({ ended_at: null });
    // The failed attempt is not retried immediately: a tick right after the expiry, well inside the cooldown, queues nothing.
    await tick(env.ctx);
    expect(await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ? AND id <> ?`, [staff.id, queued.id])).toBeUndefined();
    // Once the cooldown passes, and the session is still stale, a fresh reap is queued.
    env.clock.advance(POLICY.reapRetryCooldownSec + 1);
    await tick(env.ctx);
    const fresh = await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ? AND id <> ? AND finished_at IS NULL`, [staff.id, queued.id]);
    expect(fresh).toBeTruthy();
  });

  it('lets an explicit resume supersede a reap that has not been picked up yet, but not one already running', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: staff } = await register('staff');
    const session = '77777777-7777-7777-7777-777777777777';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session, staff.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    await tick(env.ctx);
    const reap = (await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff.id]))!;
    // Unpicked: the Client's own Resume wins over the queued reap, not the other way around.
    const resumed = await requestResume(env.ctx, staff.id);
    expect(resumed.already_queued).toBe(false);
    expect(await queryOne(env.ctx.pool, `SELECT result FROM launches WHERE id = ?`, [reap.id])).toMatchObject({ result: 'cancelled: superseded by a resume request' });
    const resumeLaunch = (await queryOne(env.ctx.pool, `SELECT kind FROM launches WHERE id = ?`, [resumed.id]))!;
    expect(resumeLaunch.kind).toBe('resume');
    // Picked (in flight): a second reap cannot be safely superseded mid-stop. It is also hidden from /api/resume's
    // launches (cleanup, not resume progress), so Resume refuses with a conflict rather than reporting it as queued,
    // which would leave the Client's optimistic "Resume request sent..." with nothing in the list to replace it.
    const session2 = '88888888-8888-8888-8888-888888888888';
    const { agent: staff2 } = await register('staff');
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff2.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session2, staff2.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    await tick(env.ctx);
    const reap2 = (await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff2.id]))!;
    for (let i = 0; i < 50; i++) {
      const l: any = await nextLaunch(env.ctx);
      if (!l || l.id === reap2.id) break;
    }
    await expect(requestResume(env.ctx, staff2.id)).rejects.toThrow(/cleanup of this session is in progress/);
  });

  it('lets an explicit model switch supersede a reap that has not been picked up yet', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: staff } = await register('staff');
    const session = '99999999-9999-9999-9999-999999999999';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code', model = 'claude-sonnet-5-5', effort = 'medium' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session, staff.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    await tick(env.ctx);
    const reap = (await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff.id]))!;
    const switched = await requestSwitch(env.ctx, staff.id, 'claude-opus-5-5', 'high');
    expect(await queryOne(env.ctx.pool, `SELECT result FROM launches WHERE id = ?`, [reap.id])).toMatchObject({ result: 'cancelled: superseded by a resume request' });
    expect(await queryOne(env.ctx.pool, `SELECT kind FROM launches WHERE id = ?`, [switched.id])).toMatchObject({ kind: 'switch' });
  });

  it('gives a resumed session a grace period before it is eligible for reaping again', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: staff } = await register('staff');
    const session = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session, staff.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1); // already well past raw staleness before the Client acts
    const resumed = await requestResume(env.ctx, staff.id);
    await finishLaunch(env.ctx, resumed.id, 'ok: started');
    // Confirmed just now: the session has not had a chance to call home yet, but the grace period keeps the still-old
    // last_seen_at from making it reap-eligible again immediately.
    await tick(env.ctx);
    expect(await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ? AND id <> ? AND finished_at IS NULL`, [staff.id, resumed.id])).toBeUndefined();
    env.clock.advance(POLICY.reconnectGraceSec + 1);
    await tick(env.ctx);
    const fresh = await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ? AND id <> ? AND finished_at IS NULL`, [staff.id, resumed.id]);
    expect(fresh).toBeTruthy();
  });

  it('does not reap a stale registration while another agent shares its live underlying conversation', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: old } = await register('staff'); // abandoned: re-registered without ending this session
    const { agent: fresh } = await register('staff'); // the same conversation, registered again
    const session = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id IN (?, ?)`, [old.id, fresh.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id IN (?, ?)`, [session, old.id, fresh.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    // fresh is still calling the orchestrator; old looks exactly as stale, but ingestTelemetry would point both of
    // their transcript_session at the one process that fresh is actually using.
    await exec(env.ctx.pool, `UPDATE agent_sessions SET last_seen_at = ? WHERE agent_id = ?`, [env.clock.now(), fresh.id]);
    await tick(env.ctx);
    expect(await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [old.id])).toBeUndefined();
  });

  it('does not reap a stale registration while a sibling has only fresh transcript activity, no recent orchestrator call', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: old } = await register('staff');
    const { agent: fresh } = await register('staff');
    const session = 'cccccccc-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id IN (?, ?)`, [old.id, fresh.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id IN (?, ?)`, [session, old.id, fresh.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    // fresh is busy in a long tool call: transcript_at is current, but it has not called the orchestrator in the
    // (much shorter) presenceActiveSec window a plain "is it live" check would use.
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_at = ? WHERE agent_id = ?`, [env.clock.now(), fresh.id]);
    await tick(env.ctx);
    expect(await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [old.id])).toBeUndefined();
  });

  it('does not let a late confirmation reopen or re-close a launch that already expired', async () => {
    env.clock.set('2026-10-19T00:00:00.000Z');
    const { agent: staff } = await register('staff');
    const session = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session, staff.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    await tick(env.ctx);
    const queued = (await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff.id]))!;
    for (let i = 0; i < 50; i++) {
      const l: any = await nextLaunch(env.ctx);
      if (!l || l.id === queued.id) break;
    }
    env.clock.advance(5 * 60 + 1);
    await expireStaleLaunches(env.ctx);
    // A late /done arrives after the expiry (the runner was just slow, not dead): it must not undo the expiry.
    await finishLaunch(env.ctx, queued.id, 'ok: stopped abcd1234');
    const launch = (await queryOne(env.ctx.pool, `SELECT result FROM launches WHERE id = ?`, [queued.id]))!;
    expect(launch.result).toBe('failed: the runner did not report back');
    expect(await queryOne(env.ctx.pool, `SELECT ended_at FROM agent_sessions WHERE agent_id = ?`, [staff.id])).toMatchObject({ ended_at: null });
  });

  it('does not show a queued reap_session as resume progress on the Resume card', async () => {
    // recentLaunches() returns only the ten most recent launches system-wide: set the clock past every other test's
    // (arbitrary, not monotonic) date in this file, so this one is unambiguously among them regardless of the shared
    // clock's history, and the assertion below tests the filter rather than an accident of ordering.
    env.clock.set('2030-01-01T00:00:00.000Z');
    const { agent: staff } = await register('staff');
    const session = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [staff.id]);
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [session, staff.id]);
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    await tick(env.ctx);
    const reap = (await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE agent_id = ?`, [staff.id]))!;
    // Sanity check: it really is in the unfiltered top ten, so its absence below tests the filter, not an ordering fluke.
    expect((await recentLaunches(env.ctx)).some((l) => l.id === reap.id)).toBe(true);
    const app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
    try {
      const body = (await asClient(app, await loginCookie(app)).inject({ method: 'GET', url: '/api/resume' })).json() as { launches: any[] };
      expect(body.launches.some((l) => l.id === reap.id)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('does not show a queued gate_check as resume progress on the Resume card', async () => {
    // Same setup as the reap_session case above: a clock past every other test's date, so the launch is among the ten.
    env.clock.set('2030-03-01T00:00:00.000Z');
    const check = 'lch_gate_check_resume_test';
    await exec(env.ctx.pool, `INSERT INTO launches (id, agent_id, kind, run_id, cwd, runtime, requested_at) VALUES (?, NULL, 'gate_check', 'gat_resume_test', '/repo', 'gh', ?)`, [check, env.clock.now()]);
    expect((await recentLaunches(env.ctx)).some((l) => l.id === check)).toBe(true);
    const app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
    try {
      const body = (await asClient(app, await loginCookie(app)).inject({ method: 'GET', url: '/api/resume' })).json() as { launches: any[] };
      expect(body.launches.some((l) => l.id === check)).toBe(false);
    } finally {
      await app.close();
      // Finished here, so nextLaunch in a later test does not pick this row up.
      await exec(env.ctx.pool, 'UPDATE launches SET finished_at = ? WHERE id = ?', [env.clock.now(), check]);
    }
  });

  it('does not let newer reap_session launches push a real resume result out of the Resume card', async () => {
    env.clock.set('2030-02-01T00:00:00.000Z');
    const { agent: resumed } = await register('staff');
    const resumedSession = '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo', resume_dismissed_at = NULL WHERE agent_id = ?`, [resumedSession, resumed.id]);
    const resumeLaunch = await requestResume(env.ctx, resumed.id);
    // Twelve reap_session launches, all requested after the resume above: recentLaunches' own LIMIT 10 would drop the
    // resume result entirely if reap_session were filtered out after that limit instead of before it.
    for (let i = 0; i < 12; i++) {
      const { agent: a } = await register('staff');
      await exec(env.ctx.pool, `UPDATE agents SET runtime = 'claude-code' WHERE id = ?`, [a.id]);
      await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_session = ?, transcript_cwd = '/repo' WHERE agent_id = ?`, [`22222222-${String(i).padStart(4, '0')}-aaaa-aaaa-aaaaaaaaaaaa`, a.id]);
      env.clock.advance(1);
    }
    env.clock.advance(POLICY.reapAgentSessionSec + 1);
    await tick(env.ctx);
    // At least the twelve just created (jumping the shared clock this far forward can also make an earlier test's
    // leftover claude-code agent reap-eligible again; either way there are well over ten newer than the resume).
    const reapCount = await queryOne(env.ctx.pool, `SELECT COUNT(*) AS n FROM launches WHERE kind = 'reap_session' AND requested_at > ?`, [new Date('2030-02-01T00:00:00.000Z')]);
    expect(Number(reapCount?.n)).toBeGreaterThanOrEqual(12);
    const app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
    try {
      const body = (await asClient(app, await loginCookie(app)).inject({ method: 'GET', url: '/api/resume' })).json() as { launches: any[] };
      expect(body.launches.some((l) => l.id === resumeLaunch.id)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('lets the Client cancel a takeover the runner has not taken, and counts it against the queue limit', async () => {
    env.clock.set('2026-10-13T10:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    await tick(env.ctx);
    const first = await startStaffForJob(env.ctx, parentId);
    // The activity feed names a takeover, not a job started from a prompt, and links to the job.
    const app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
    try {
      const feed = (await asClient(app, await loginCookie(app)).inject({ method: 'GET', url: '/api/feed' })).json() as any[];
      const item = feed.find((i) => i.type === 'job_request.created' && i.job_id === parentId);
      expect(item).toMatchObject({ link: `#/jobs/${parentId}` });
      expect(item.text).toMatch(/take over/);
    } finally {
      await app.close();
    }
    await cancelJobRequest(env.ctx, first.id);
    expect(await queryOne(env.ctx.pool, `SELECT status FROM job_requests WHERE id = ?`, [first.id])).toMatchObject({ status: 'cancelled' });
    // Scoped to this request: a reap_session launch left over from another test's old session (shared clock) is not
    // this test's concern, and nextLaunch would otherwise hand it back instead of null.
    expect(await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE run_id = ? AND finished_at IS NULL`, [first.id])).toBeUndefined();
    // A cancelled takeover is not "already queued": the Client may start another one.
    const second = await startStaffForJob(env.ctx, parentId);
    expect(second.already_queued).toBe(false);
    // The takeover has no job to cancel once the runner took it.
    const launch: any = await nextLaunch(env.ctx);
    expect(launch.request_id).toBe(second.id);
    await expect(cancelJobRequest(env.ctx, second.id)).rejects.toThrow(/already taken/);
    // A takeover waits for the runner like any other request, so the queue limit applies to it.
    await exec(env.ctx.pool, `UPDATE job_requests SET status = 'failed' WHERE id = ?`, [second.id]);
    const waiting = Number((await queryOne(env.ctx.pool, `SELECT COUNT(*) AS n FROM job_requests WHERE status = 'queued'`))?.n);
    for (let i = waiting; i < MAX_QUEUED_REQUESTS; i++) await createJobRequest(env.ctx, { mode: 'prompt', prompt: `Fill ${i}`, repoPath: '/r' });
    await expect(startStaffForJob(env.ctx, parentId)).rejects.toThrow(/waiting for the runner/);
  });

  it('does not let a takeover queued earlier take a job whose owner is available again', async () => {
    env.clock.set('2026-10-13T11:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    await tick(env.ctx);
    const queued = await startStaffForJob(env.ctx, parentId);
    const { agent: other } = await register('staff');
    await reassignStaff(env.ctx, parentId, other.id);
    const { agent: fresh } = await register('staff');
    const read: any = await readJobRequest(env.ctx, fresh, queued.id);
    expect(read).toMatchObject({ mode: 'takeover', job_id: parentId });
    expect(read.handover_summary).toBeUndefined();
    expect(read.next).toMatch(/not yours|nothing to take over/i);
    expect((await getJob(env.ctx.pool, parentId)).job.staff_agent_id).toBe(other.id);
    expect(await queryOne(env.ctx.pool, `SELECT status FROM job_requests WHERE id = ?`, [queued.id])).toMatchObject({ status: 'cancelled' });
  });

  it('does not hand a job over while its owner is live, even before the scheduler resolves the blocker', async () => {
    env.clock.set('2026-10-13T12:00:00.000Z');
    const { reg, agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    await tick(env.ctx);
    const queued = await startStaffForJob(env.ctx, parentId);
    // The owner calls the orchestrator again; the blocker stays open until the next tick.
    await authenticate(env.ctx, reg.session_token);
    expect(await queryOne(env.ctx.pool, `SELECT id FROM blockers WHERE job_id = ? AND kind = 'unavailable_owner' AND resolved_at IS NULL`, [parentId])).toBeTruthy();
    const { agent: fresh } = await register('staff');
    const read: any = await readJobRequest(env.ctx, fresh, queued.id);
    expect(read.handover_summary).toBeUndefined();
    expect((await getJob(env.ctx.pool, parentId)).job.staff_agent_id).toBe(staff.id);
    expect(await queryOne(env.ctx.pool, `SELECT status FROM job_requests WHERE id = ?`, [queued.id])).toMatchObject({ status: 'cancelled' });
  });

  it('unblocks the job by itself when the offline Staff comes back', async () => {
    env.clock.set('2026-10-08T09:00:00.000Z');
    const { agent: staff, reg } = await register('staff');
    const { parentId } = await setupJob(staff);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    await tick(env.ctx);
    expect((await getJob(env.ctx.pool, parentId)).job.status).toBe('blocked');
    const start = await latestEventId(env.ctx.pool);

    await agentFor(reg.session_token);
    await tick(env.ctx);
    const job = await getJob(env.ctx.pool, parentId);
    expect(job.job.status).toBe('planning');
    expect(job.blockers.find((b: any) => b.kind === 'unavailable_owner')?.resolved_by).toBe('scheduler');
    const ev = await readEvents(env.ctx.pool, staff.id, { cursor: start, scope: 'owned', types: ['blocker.resolved'] });
    expect(ev.events.filter((e) => e.type === 'blocker.resolved').length).toBe(1);
  });

  it('unblocks the job when the offline Staff is only working off the board', async () => {
    env.clock.set('2026-10-08T09:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    await tick(env.ctx);
    expect((await getJob(env.ctx.pool, parentId)).job.status).toBe('blocked');

    await exec(env.ctx.pool, `UPDATE agent_sessions SET transcript_at = ? WHERE agent_id = ?`, [env.clock.now(), staff.id]);
    await tick(env.ctx);
    expect((await getJob(env.ctx.pool, parentId)).job.status).toBe('planning');
  });

  it('delivers pause and cancel as control and refuses work after cancel', async () => {
    const { agent: staff } = await register('staff');
    const { parentId, a } = await setupJob(staff);
    const s = await spawnSenior(staff, a);
    await setControl(env.ctx, parentId, 'pause', 'checking costs');
    expect((await controlFor(env.ctx.pool, s.agent.id)).action).toBe('pause');
    await setControl(env.ctx, parentId, 'resume', null);
    expect((await controlFor(env.ctx.pool, s.agent.id)).action).toBe('continue');
    await setControl(env.ctx, parentId, 'cancel', 'not needed');
    // The Senior learns on its next call even though cancel closed its assignment.
    expect((await controlFor(env.ctx.pool, s.agent.id)).action).toBe('cancel');
    const senEvents = await readEvents(env.ctx.pool, s.agent.id, { cursor: 0, scope: 'owned', types: ['job.cancelled'] });
    expect(senEvents.events.some((e) => e.job_id === a)).toBe(true);
    // Staff is not stuck with a permanent cancel signal for a job it already knows is cancelled.
    expect((await controlFor(env.ctx.pool, staff.id)).action).toBe('continue');
    const asg = s.reg.assignment!;
    await expect(submitReviewPackage(env.ctx, s.agent, { assignmentId: asg.id, attempt: asg.attempt, headSha: GATE_HEAD, summary: 's', artifacts: [], validation: 'v' })).rejects.toThrow(/lease on .* is gone|no longer current/);
    const row = await queryOne(env.ctx.pool, `SELECT status FROM jobs WHERE id = ?`, [a]);
    expect(row!.status).toBe('cancelled');
  });

  it('raises and resolves a client decision blocker, restoring the previous state', async () => {
    const { agent: staff } = await register('staff');
    const { b } = await setupJob(staff);
    const { blocker_id } = await raiseBlocker(env.ctx, staff, {
      jobId: b,
      kind: 'client_decision',
      requestedDecision: 'One-click export or choose page size first?',
      recommendation: 'One-click, matching the ticket priority.',
      recommendationActionable: true,
      unblockCondition: 'Client picks one.',
    });
    expect(Number((await clientQueue(env.ctx)).find((x) => x.id === blocker_id)?.recommendation_actionable)).toBe(1);
    await expect(raiseBlocker(env.ctx, staff, { jobId: b, kind: 'client_decision', requestedDecision: 'q', recommendationActionable: true, unblockCondition: 'u' })).rejects.toThrow(/needs a recommendation/);
    expect((await clientQueue(env.ctx)).some((x) => x.id === blocker_id)).toBe(true);
    await expect(resolveBlocker(env.ctx, { kind: 'agent', agent: staff }, { blockerId: blocker_id, resolution: 'I pick' })).rejects.toThrow(/Only the Client/);
    await resolveBlocker(env.ctx, { kind: 'client' }, { blockerId: blocker_id, resolution: 'One-click.' });
    expect((await getJob(env.ctx.pool, b)).job.status).toBe('planning');
  });

  it('dismisses a client decision that no longer applies, without an answer', async () => {
    const { agent: staff } = await register('staff');
    const { b } = await setupJob(staff);
    const { blocker_id } = await raiseBlocker(env.ctx, staff, { jobId: b, kind: 'client_decision', requestedDecision: 'Reopen and reassign?', unblockCondition: 'Client decides.' });
    const { blocker_id: second } = await raiseBlocker(env.ctx, staff, { jobId: b, kind: 'client_decision', requestedDecision: 'q2', unblockCondition: 'u2' });
    expect((await clientQueue(env.ctx)).some((x) => x.id === blocker_id)).toBe(true);
    await dismissBlocker(env.ctx, blocker_id, 'The job already finished another way.');
    expect((await clientQueue(env.ctx)).some((x) => x.id === blocker_id)).toBe(false);
    await expect(dismissBlocker(env.ctx, blocker_id)).rejects.toThrow(/already closed/);
    // A late answer must not reopen a dismissed decision as resolved too.
    await expect(resolveBlocker(env.ctx, { kind: 'client' }, { blockerId: blocker_id, resolution: 'Late answer' })).rejects.toThrow(/already closed/);
    // Still blocked: the other decision on the same job is still open.
    expect((await getJob(env.ctx.pool, b)).job.status).toBe('blocked');
    expect((await listJobs(env.ctx)).find((j: any) => j.id === b)).toMatchObject({ open_blockers: 1 });
    await dismissBlocker(env.ctx, second);
    // That was the last open blocker, so the job unblocks on its own.
    expect((await getJob(env.ctx.pool, b)).job.status).toBe('planning');
    expect((await listJobs(env.ctx)).find((j: any) => j.id === b)).toMatchObject({ open_blockers: 0, blocked_reason: null });
  });

  it('keeps dismissed decisions out of the handover summary and closed as dismissed when the job is marked done', async () => {
    const { agent: staff } = await register('staff');
    const { agent: next } = await register('staff');
    const { parentId, b } = await setupJob(staff);
    const { blocker_id } = await raiseBlocker(env.ctx, staff, { jobId: b, kind: 'client_decision', requestedDecision: 'Withdrawn question?', unblockCondition: 'u' });
    await dismissBlocker(env.ctx, blocker_id);
    const { handover_summary } = await reassignStaff(env.ctx, parentId, next.id);
    expect(handover_summary).toContain('Open blockers: none');
    await markDone(env.ctx, b, 'Finished outside Triglav');
    const row = await queryOne(env.ctx.pool, `SELECT resolved_at, dismissed_at FROM blockers WHERE id = ?`, [blocker_id]);
    expect(row!.resolved_at).toBeNull();
    expect(row!.dismissed_at).not.toBeNull();
  });

  it('refuses to dismiss an unavailable_owner blocker', async () => {
    const { agent: staff } = await register('staff');
    const { parentId } = await setupJob(staff);
    env.clock.advance(POLICY.presenceOfflineSec + 1);
    await tick(env.ctx);
    const job = await getJob(env.ctx.pool, parentId);
    const owner = job.blockers.find((b: any) => b.kind === 'unavailable_owner')!;
    await expect(dismissBlocker(env.ctx, owner.id)).rejects.toThrow(/Only a Client decision/);
  });

  it('completes a parent job with its own open blocker, instead of leaving it orphaned', async () => {
    const { agent: staff } = await register('staff');
    const { parentId, a, b } = await setupJob(staff);
    await updateJob(env.ctx, staff, { jobId: a, status: 'cancelled', reason: 'Dropped' });
    await updateJob(env.ctx, staff, { jobId: a, required: false, reason: 'Dropped from scope' });
    await updateJob(env.ctx, staff, { jobId: b, status: 'cancelled', reason: 'Dropped' });
    await updateJob(env.ctx, staff, { jobId: b, required: false, reason: 'Dropped from scope' });
    const { blocker_id } = await raiseBlocker(env.ctx, staff, { jobId: parentId, kind: 'client_decision', requestedDecision: 'Ship as is?', unblockCondition: 'Client answers.' });
    await completeParent(env.ctx, staff, { jobId: parentId, integrationSummary: 'Both subjobs dropped from scope' });
    expect((await getJob(env.ctx.pool, parentId)).job.status).toBe('done');
    expect((await clientQueue(env.ctx)).some((x) => x.id === blocker_id)).toBe(false);
  });

  it('lets Staff mark an already cancelled required subjob optional so the parent can finish', async () => {
    const { agent: staff } = await register('staff');
    const { parentId, a, b } = await setupJob(staff);
    await updateJob(env.ctx, staff, { jobId: b, status: 'cancelled', reason: 'Dropped' });
    await expect(updateJob(env.ctx, staff, { jobId: b, plan: 'x' })).rejects.toThrow(/cancelled/);
    await updateJob(env.ctx, staff, { jobId: b, required: false, reason: 'Dropped from scope' });
    await updateJob(env.ctx, staff, { jobId: a, status: 'cancelled', reason: 'Dropped too' });
    await updateJob(env.ctx, staff, { jobId: a, required: false, reason: 'Dropped from scope' });
    await completeParent(env.ctx, staff, { jobId: parentId, integrationSummary: 'Nothing left in scope' });
    expect((await getJob(env.ctx.pool, parentId)).job.status).toBe('done');
  });

  it('refuses to claim a ticket when the job left ready', async () => {
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    const t = await createSpawnTicket(env.ctx, staff, { jobId: a, role: 'senior', brief: 'x' });
    await updateJob(env.ctx, staff, { jobId: a, status: 'planning' });
    await expect(registerAgent(env.ctx, { role: 'senior', nickname: 'late', runtime: 'test', spawnTicket: t.spawn_ticket })).rejects.toThrow(/planning/);
    expect((await getJob(env.ctx.pool, a)).job.status).toBe('planning');
  });

  it('ends a session with a long reason and refuses its token afterwards', async () => {
    const { reg, agent } = await register('researcher');
    await endSession(env.ctx, agent, 'x'.repeat(200));
    await expect(authenticate(env.ctx, reg.session_token)).rejects.toThrow(/ended/);
  });

  it('keeps open jobs working when Linear is down and refuses new registration', async () => {
    const { agent: staff } = await register('staff');
    env.linear.down = true;
    await expect(registerJob(env.ctx, staff, { linearIssue: 'ENG-999', repoPath: '/r', baseBranch: 'main' })).rejects.toThrow();
    env.linear.down = false;
  });
  /** A Senior on a fresh job that recorded `path` as its worktree. Other tests' worktrees are set aside first, so they take no queue slot. */
  async function seniorWithWorktree(path: string) {
    await exec(env.ctx.pool, `UPDATE worktrees SET removed_at = ? WHERE removed_at IS NULL`, [env.clock.now()]);
    await exec(env.ctx.pool, `UPDATE launches SET finished_at = ?, result = 'cancelled: test' WHERE kind = 'reap_worktree' AND finished_at IS NULL`, [env.clock.now()]);
    const { agent: staff } = await register('staff');
    const { parentId, a } = await setupJob(staff);
    const s = await spawnSenior(staff, a);
    const asg = s.reg.assignment!;
    await reportProgress(env.ctx, s.agent, { assignmentId: asg.id, attempt: asg.attempt, note: 'started', worktreePath: path });
    return { staff, parentId, a };
  }
  const reapsOf = (path: string) => queryOne(env.ctx.pool, `SELECT COUNT(*) AS n FROM launches WHERE kind = 'reap_worktree' AND cwd = ?`, [path]);
  async function pick(path: string) {
    const queued = (await queryOne(env.ctx.pool, `SELECT id FROM launches WHERE kind = 'reap_worktree' AND cwd = ? AND finished_at IS NULL`, [path]))!;
    for (let i = 0; i < 50; i++) {
      const l: any = await nextLaunch(env.ctx);
      if (!l || l.id === queued.id) return l;
    }
    return null;
  }

  it('removes a Senior worktree through the runner once its job is cancelled, and not while the job is open', async () => {
    env.clock.set('2026-10-20T00:00:00.000Z');
    const path = '/home/u/repo-job_wt1';
    const { parentId, a } = await seniorWithWorktree(path);
    await tick(env.ctx);
    expect(await reapsOf(path)).toMatchObject({ n: 0 });
    await setControl(env.ctx, parentId, 'cancel', 'not needed');
    await tick(env.ctx);
    await tick(env.ctx);
    expect(await reapsOf(path)).toMatchObject({ n: 1 });
    const launch = await pick(path);
    expect(launch).toMatchObject({ kind: 'reap_worktree', runtime: 'git', cwd: path });
    await finishLaunch(env.ctx, launch.id, `ok: removed ${path}`);
    const job: any = await getJob(env.ctx.pool, a);
    expect(job.worktrees).toHaveLength(1);
    expect(job.worktrees[0]).toMatchObject({ path, last_result: `ok: removed ${path}` });
    expect(job.worktrees[0].removed_at).toBeTruthy();
    env.clock.advance(POLICY.worktreeReapRetrySec + 1);
    await tick(env.ctx);
    expect(await reapsOf(path)).toMatchObject({ n: 1 });
  });

  it('keeps a worktree the runner refused to remove, and tries again only after the retry window', async () => {
    env.clock.set('2026-10-20T01:00:00.000Z');
    const path = '/home/u/repo-job_wt2';
    const { parentId } = await seniorWithWorktree(path);
    await setControl(env.ctx, parentId, 'cancel', 'not needed');
    await tick(env.ctx);
    const launch = await pick(path);
    await finishLaunch(env.ctx, launch.id, 'failed: kept: 1 commit(s) are on no remote branch');
    expect(await queryOne(env.ctx.pool, `SELECT removed_at, last_result FROM worktrees WHERE path = ?`, [path])).toMatchObject({ removed_at: null, last_result: 'failed: kept: 1 commit(s) are on no remote branch' });
    env.clock.advance(60);
    await tick(env.ctx);
    expect(await reapsOf(path)).toMatchObject({ n: 1 });
    env.clock.advance(POLICY.worktreeReapRetrySec);
    await tick(env.ctx);
    expect(await reapsOf(path)).toMatchObject({ n: 2 });
  });

  it('cancels a queued removal at pickup when another open job records the same path', async () => {
    env.clock.set('2026-10-20T02:00:00.000Z');
    const path = '/home/u/repo-shared';
    const { parentId } = await seniorWithWorktree(path);
    await setControl(env.ctx, parentId, 'cancel', 'not needed');
    await tick(env.ctx);
    expect(await reapsOf(path)).toMatchObject({ n: 1 });
    const { agent: staff2 } = await register('staff');
    const second = await setupJob(staff2);
    const s2 = await spawnSenior(staff2, second.a);
    await reportProgress(env.ctx, s2.agent, { assignmentId: s2.reg.assignment!.id, attempt: s2.reg.assignment!.attempt, note: 'reusing it', worktreePath: path });
    expect(await pick(path)).toBeNull();
    expect(await queryOne(env.ctx.pool, `SELECT result FROM launches WHERE kind = 'reap_worktree' AND cwd = ?`, [path])).toMatchObject({ result: 'cancelled: the worktree is in use again' });
  });

  it('refuses to record a path the runner is removing right now, and fails a removal that never reports only after 20 minutes', async () => {
    env.clock.set('2026-10-20T02:30:00.000Z');
    const path = '/home/u/repo-inflight';
    const { parentId } = await seniorWithWorktree(path);
    await setControl(env.ctx, parentId, 'cancel', 'not needed');
    await tick(env.ctx);
    const launch = await pick(path);
    expect(launch).toMatchObject({ kind: 'reap_worktree', cwd: path });
    const { agent: staff2 } = await register('staff');
    const second = await setupJob(staff2);
    const s2 = await spawnSenior(staff2, second.a);
    const asg2 = s2.reg.assignment!;
    await expect(reportProgress(env.ctx, s2.agent, { assignmentId: asg2.id, attempt: asg2.attempt, note: 'reusing it', worktreePath: path })).rejects.toThrow(/is being removed/);
    // The refused record changed nothing: the assignment keeps no path.
    expect(await queryOne(env.ctx.pool, `SELECT worktree_path FROM assignments WHERE id = ?`, [asg2.id])).toMatchObject({ worktree_path: null });
    // Five minutes is not enough for a slow removal: the launch is still in flight, and the path still refused.
    env.clock.advance(6 * 60);
    await expireStaleLaunches(env.ctx);
    expect(await queryOne(env.ctx.pool, `SELECT finished_at FROM launches WHERE id = ?`, [launch.id])).toMatchObject({ finished_at: null });
    env.clock.advance(POLICY.worktreeReapLostSec);
    await expireStaleLaunches(env.ctx);
    expect(await queryOne(env.ctx.pool, `SELECT result FROM launches WHERE id = ?`, [launch.id])).toMatchObject({ result: 'failed: the runner did not report back' });
    expect(await queryOne(env.ctx.pool, `SELECT removed_at, last_result FROM worktrees WHERE path = ?`, [path])).toMatchObject({ removed_at: null, last_result: 'failed: the runner did not report back' });
  });

  it('never queues the removal of a job repository, even when a Senior named it as its worktree', async () => {
    env.clock.set('2026-10-20T03:00:00.000Z');
    const { parentId } = await seniorWithWorktree('/repo');
    await setControl(env.ctx, parentId, 'cancel', 'not needed');
    await tick(env.ctx);
    expect(await reapsOf('/repo')).toMatchObject({ n: 0 });
  });

  it('starts no new Senior while the runner reports a nearly full disk, and ignores an old report', async () => {
    env.clock.set('2026-10-20T04:00:00.000Z');
    const { agent: staff } = await register('staff');
    const { a } = await setupJob(staff);
    try {
      await recordHostDisk(env.ctx, { free_bytes: 2 * 1024 ** 3, total_bytes: 400 * 1024 ** 3 });
      await expect(createSpawnTicket(env.ctx, staff, { jobId: a, role: 'senior', brief: 'Implement it' })).rejects.toThrow(/2\.0 GiB free, below 15 GiB.*external blocker/);
      await recordHostDisk(env.ctx, { free_bytes: 100 * 1024 ** 3, total_bytes: 400 * 1024 ** 3 });
      await expect(createSpawnTicket(env.ctx, staff, { jobId: a, role: 'senior', brief: 'Implement it' })).resolves.toBeTruthy();
      // A ticket issued while there was room is refused at claim once the disk runs low (tickets live 30 minutes).
      const t = await createSpawnTicket(env.ctx, staff, { jobId: a, role: 'senior', brief: 'Implement it' });
      await recordHostDisk(env.ctx, { free_bytes: 1, total_bytes: 400 * 1024 ** 3 });
      await expect(registerAgent(env.ctx, { role: 'senior', nickname: `senior-${++n}`, runtime: 'test', spawnTicket: t.spawn_ticket })).rejects.toThrow(/GiB free.*tell your Staff/);
      env.clock.advance(POLICY.hostDiskFreshSec + 1);
      await expect(createSpawnTicket(env.ctx, staff, { jobId: a, role: 'senior', brief: 'Implement it' })).resolves.toBeTruthy();
    } finally {
      await exec(env.ctx.pool, `DELETE FROM host_disk`);
    }
  });

  describe('silent Senior release', () => {
    const silentRow = (asg: string) => queryOne(env.ctx.pool, `SELECT status, owner_agent_id, lease_expires_at, failed_attempts, current_attempt FROM assignments WHERE id = ?`, [asg]);
    /** Every assignment.orphaned event of a job after a cursor. Read from the table: readEvents hides a reader's own events. */
    const orphanEvents = async (jobId: string, cursor: number) => {
      const rows = await query(env.ctx.pool, `SELECT payload FROM events WHERE id > ? AND type = 'assignment.orphaned' AND job_id = ? ORDER BY id`, [cursor, jobId]);
      return rows.map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as Record<string, unknown>);
    };

    it('fences a Senior that returns after Staff released its assignment', async () => {
      env.clock.set('2026-12-18T13:00:00.000Z');
      const { agent: staff } = await register('staff');
      const { a } = await setupJob(staff);
      const first = await spawnSenior(staff, a);
      const asg = first.reg.assignment!;
      await reportProgress(env.ctx, first.agent, { assignmentId: asg.id, attempt: asg.attempt, note: 'started' });
      env.clock.advance(POLICY.seniorSilentReleaseSec + 60);
      await tick(env.ctx);
      // The scheduler leaves it alone: the lease (45 minutes) has not run out.
      expect(await silentRow(asg.id)).toMatchObject({ status: 'held', owner_agent_id: first.agent.id, failed_attempts: 0 });
      await releaseAssignment(env.ctx, staff, { jobId: a, reason: 'silent' });
      expect(await silentRow(asg.id)).toMatchObject({ status: 'open', owner_agent_id: null });

      await expect(reportProgress(env.ctx, first.agent, { assignmentId: asg.id, attempt: asg.attempt, note: 'back' })).rejects.toThrow(/no longer current/);
      const second = await spawnSenior(staff, a);
      expect(second.reg.assignment!.attempt).toBe(asg.attempt + 1);
      await expect(reportProgress(env.ctx, first.agent, { assignmentId: asg.id, attempt: asg.attempt, note: 'late' })).rejects.toThrow(/no longer current/);
    });

    it('refuses a release while the Senior is waiting or called recently', async () => {
      env.clock.set('2026-12-18T11:00:00.000Z');
      const { agent: staff } = await register('staff');
      const { a } = await setupJob(staff);
      const waiting = await spawnSenior(staff, a);
      const wAsg = waiting.reg.assignment!;
      await reportProgress(env.ctx, waiting.agent, { assignmentId: wAsg.id, attempt: wAsg.attempt, note: 'waiting' });
      await markWaiting(env.ctx, waiting.agent, addSeconds(env.clock.now(), 3600));
      env.clock.advance(POLICY.seniorSilentReleaseSec + 60);
      await expect(releaseAssignment(env.ctx, staff, { jobId: a, reason: 'x' })).rejects.toThrow(/still live/);

      const b = await setupJob(staff);
      const recent = await spawnSenior(staff, b.a);
      const rAsg = recent.reg.assignment!;
      await reportProgress(env.ctx, recent.agent, { assignmentId: rAsg.id, attempt: rAsg.attempt, note: 'start' });
      env.clock.advance(POLICY.seniorSilentReleaseSec - 300);
      await reportProgress(env.ctx, recent.agent, { assignmentId: rAsg.id, attempt: rAsg.attempt, note: 'still here' });
      env.clock.advance(120);
      await expect(releaseAssignment(env.ctx, staff, { jobId: b.a, reason: 'x' })).rejects.toThrow(/still live/);
    });

    it('lets the job\'s own Staff release a silent Senior, and refuses a live one, another Staff and a Senior', async () => {
      env.clock.set('2026-12-18T15:00:00.000Z');
      const { agent: staff } = await register('staff');
      const { agent: other } = await register('staff');
      const { a } = await setupJob(staff);
      const first = await spawnSenior(staff, a);
      const asg = first.reg.assignment!;
      await reportProgress(env.ctx, first.agent, { assignmentId: asg.id, attempt: asg.attempt, note: 'started' });
      const cursor = await latestEventId(env.ctx.pool);

      env.clock.advance(5 * 60);
      await expect(releaseAssignment(env.ctx, staff, { jobId: a, reason: 'checking' })).rejects.toThrow(/still live/);
      await expect(releaseAssignment(env.ctx, other, { jobId: a, reason: 'not mine' })).rejects.toThrow(/Only the owning Staff/);
      await expect(releaseAssignment(env.ctx, first.agent, { jobId: a, reason: 'mine?' })).rejects.toThrow(/Only the owning Staff/);
      expect(await silentRow(asg.id)).toMatchObject({ status: 'held', owner_agent_id: first.agent.id });

      env.clock.advance(POLICY.seniorSilentReleaseSec);
      const out = await releaseAssignment(env.ctx, staff, { jobId: a, reason: 'Senior is stuck on a stale branch' });
      expect(out).toMatchObject({ released: true, assignment_id: asg.id, previous_owner: first.agent.id });
      expect(await silentRow(asg.id)).toMatchObject({ status: 'open', owner_agent_id: null, failed_attempts: 0 });
      const attempt = await queryOne(env.ctx.pool, `SELECT outcome FROM attempts WHERE assignment_id = ? AND number = ?`, [asg.id, asg.attempt]);
      expect(attempt?.outcome).toBe('released_by_staff');
      const events = await orphanEvents(a, cursor);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ reason: 'released_by_staff', note: 'Senior is stuck on a stale branch', failed_attempts: 0 });
      await expect(releaseAssignment(env.ctx, staff, { jobId: a, reason: 'again' })).rejects.toThrow(/No Senior holds/);
    });
  });
});
