import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { authenticate, registerAgent, type Agent } from '../src/agents.ts';
import { exec, queryOne } from '../src/db.ts';
import { emit } from '../src/events.ts';
import { importInitiative } from '../src/initiatives.ts';
import { previewStart, startCard } from '../src/initiative-jobs.ts';
import { initiativeOverview } from '../src/initiative-overview.ts';
import { registerJob } from '../src/jobs.ts';
import { newId } from '../src/lib.ts';
import { buildServer } from '../src/server.ts';
import { finishLaunch, nextLaunch } from '../src/telemetry.ts';
import { asClient, createTestCtx, loginCookie, TEST_DB_URL, TEST_ENROLLMENT_KEY, TEST_RUNNER_KEY, testServerKeys } from './helpers.ts';

const card = (id: string) => ({
  kind: 'card', id, title: `Card ${id}`, repo: 'app', wave: 'W-1', deps: [], goal: `Goal of ${id}.`, scope: ['Scope'], out: [], accept: ['Accept'], verify: ['Verify'], traps: [], safety: [], dod: [], gates: [],
});

describe.skipIf(!TEST_DB_URL)('the room overview', () => {
  let env: Awaited<ReturnType<typeof createTestCtx>>;
  let app: ReturnType<typeof buildServer>;
  let base = '';
  let cookie = '';
  let n = 0;
  beforeAll(async () => {
    env = await createTestCtx();
    app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://localhost:${(app.server.address() as AddressInfo).port}`;
    cookie = await loginCookie(app);
  });
  afterAll(async () => {
    app?.server.closeAllConnections();
    await app?.close();
    await env?.close();
  });
  afterEach(async () => {
    await exec(env.ctx.pool, `UPDATE launches SET finished_at = ? WHERE finished_at IS NULL`, [env.clock.now()]);
  });

  async function room(cards: string[]) {
    const key = `ov-${++n}`;
    await importInitiative(env.ctx, {
      key,
      title: `Overview ${n}`,
      repos: [{ slug: 'app', path: '/home/u/app', base: 'main', github: 'owner/app' }],
      source: 'a test',
      doc: { format: 1, title: 'O', blocks: [{ kind: 'wave', id: 'W-1', title: 'First', when: 'now', jobs: cards }, ...cards.map(card)] },
    });
    return key;
  }
  async function staff(): Promise<Agent> {
    const reg = await registerAgent(env.ctx, { role: 'staff', nickname: `ovstaff-${++n}`, runtime: 'claude-code' });
    return authenticate(env.ctx, reg.session_token);
  }
  async function started(s: Agent, key: string, cardKey: string) {
    const preview = await previewStart(env.ctx, key, cardKey);
    const st = await startCard(env.ctx, key, cardKey, preview.started_from_version);
    for (let l: any = await nextLaunch(env.ctx); l; l = await nextLaunch(env.ctx)) {
      await finishLaunch(env.ctx, l.id, 'ok: started');
      if (l.request_id === st.request_id) break;
    }
    await registerJob(env.ctx, s, { requestId: st.request_id, title: `Job for ${cardKey}` });
    const row = await queryOne(env.ctx.pool, 'SELECT job_id FROM job_requests WHERE id = ?', [st.request_id]);
    return String(row!.job_id);
  }
  async function agentRow(role: string, nickname: string) {
    const id = newId('agt');
    await exec(env.ctx.pool, `INSERT INTO agents (id, nickname, role, runtime, created_at) VALUES (?, ?, ?, 'claude-code', ?)`, [id, nickname, role, env.clock.now()]);
    await exec(env.ctx.pool, `INSERT INTO agent_sessions (id, agent_id, token_hash, started_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`, [newId('ses'), id, newId('hash'), env.clock.now(), env.clock.now()]);
    return id;
  }
  const hold = (jobId: string, agentId: string) =>
    exec(env.ctx.pool, `INSERT INTO assignments (id, job_id, kind, status, owner_agent_id, lease_expires_at, created_at) VALUES (?, ?, 'implement', 'held', ?, '2099-01-01 00:00:00', ?)`, [newId('asg'), jobId, agentId, env.clock.now()]);
  const event = (jobId: string, actor: string, type = 'message.posted') => exec(env.ctx.pool, `INSERT INTO events (type, job_id, actor, payload, created_at) VALUES (?, ?, ?, '{}', ?)`, [type, jobId, actor, env.clock.now()]);

  it('lists this initiative\'s jobs, agents and events only, and an empty initiative is empty', async () => {
    const s = await staff();
    const key = await room(['a', 'b']);
    const other = await room(['x']);
    const ja = await started(s, key, 'a');
    const jb = await started(s, key, 'b');
    const jx = await started(s, other, 'x');
    // A subjob of card a is in through its parent. A job of the other initiative and its Senior are out.
    const sub = newId('job');
    await exec(env.ctx.pool, `INSERT INTO jobs (id, parent_job_id, linear_issue_id, linear_identifier, linear_url, repo_path, base_branch, title, status, staff_agent_id, linear_snapshot, linear_fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'https://x.test/s', '/home/u/app', 'main', 'Sub of a', 'in_progress', ?, '{}', ?, ?, ?)`, [sub, ja, `iss_${sub}`, `SUB-${n}`, s.id, env.clock.now(), env.clock.now(), env.clock.now()]);
    const senior = await agentRow('senior', 'ov-senior');
    const otherSenior = await agentRow('senior', 'ov-other-senior');
    const researcher = await agentRow('researcher', 'ov-researcher');
    await hold(jb, senior);
    await hold(jx, otherSenior);
    await event(ja, s.id);
    await event(jb, researcher, 'message.posted');
    await event(jx, s.id);
    await emit(env.ctx.pool, env.ctx, { type: 'job_request.created', jobId: ja, actor: 'client', payload: { mode: 'takeover' } });

    const res = await fetch(`${base}/api/initiatives/${key}/overview`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const o: any = await res.json();
    expect(o.jobs.map((j: any) => j.id).sort()).toEqual([ja, jb, sub].sort());
    expect(o.jobs.every((j: any) => 'next_action' in j && 'open_blockers' in j && 'last_activity' in j)).toBe(true);
    expect(o.jobs_running).toBe(3);
    const names = o.agents.map((a: any) => a.nickname);
    expect(names).toContain('ov-senior');
    expect(names).not.toContain('ov-other-senior');
    expect(names).not.toContain('ov-researcher');
    expect(o.agents.every((a: any) => a.presence)).toBe(true);
    // Another job's event and a researcher's event are left out; the Client's request that carries a job id stays.
    expect(o.activity.every((a: any) => [ja, jb, sub].includes(a.job_id))).toBe(true);
    expect(o.activity.some((a: any) => a.job_id === jx)).toBe(false);
    expect(o.activity.some((a: any) => a.type === 'job_request.created' && a.job_id === ja)).toBe(true);
    expect(o.activity.length).toBeLessThanOrEqual(10);

    const empty = await initiativeOverview(env.ctx, await room(['z']));
    expect(empty).toMatchObject({ jobs: [], agents: [], activity: [], jobs_running: 0, open_blockers: 0 });
  });

  it('answers 404 for an unknown key, and 401 without a Client session', async () => {
    expect((await asClient(app, cookie).inject({ method: 'GET', url: '/api/initiatives/nope-zz/overview' })).statusCode).toBe(404);
    const url = `${base}/api/initiatives/ov-1/overview`;
    expect((await fetch(url)).status).toBe(401);
    for (const key of [TEST_ENROLLMENT_KEY, TEST_RUNNER_KEY]) expect((await fetch(url, { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
  });
});
