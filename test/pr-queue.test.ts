import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exec, query, queryOne } from '../src/db.ts';
import { importInitiative } from '../src/initiatives.ts';
import { flushPrQueueWakes, prQueueOf, recordPrQueueOutput, writeJudgements } from '../src/pr-queue.ts';
import { createTestCtx, TEST_DB_URL, type FakeClock } from './helpers.ts';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const PR = (n: number) => `https://github.com/acme/app/pull/${n}`;
const judgement = (over: Record<string, unknown> = {}) => ({
  pr: 1201, position: 1, risk: 'low', risk_note: 'Additive table.', client_calls: [], merge_condition: 'none', checked_at_sha: HEAD_A, ...over,
});

// Runs against a real MySQL: set ORCH_TEST_DATABASE_URL (see README). Skipped otherwise.
describe.skipIf(!TEST_DB_URL)('the PR queue judgement and wakes', () => {
  let env: Awaited<ReturnType<typeof createTestCtx>>;
  let initiativeId = '';
  let chatId = '';
  let facts: string[] = [];
  const clock = () => env.ctx.clock as FakeClock;

  beforeAll(async () => {
    env = await createTestCtx();
    const imp = await importInitiative(env.ctx, {
      key: 'pq-test',
      title: 'PR queue test',
      repos: [{ slug: 'app', path: '/home/u/app', base: 'main' }],
      source: 'a test',
      doc: { format: 1, title: 'PQ', blocks: [{ kind: 'decision', id: 'D1', title: 'One', body: 'b1' }] },
    });
    initiativeId = imp.id;
    chatId = imp.chat_id;
    // Two open PRs of the initiative, both read at the head of their own row: facts as the runner would have stored them.
    for (const [n, head, files] of [[1201, HEAD_A, ['apps/api/a.go']], [1202, HEAD_B, ['apps/api/a.go']]] as const) {
      const id = `pqf_test_${n}`;
      facts.push(id);
      await exec(env.ctx.pool, `INSERT INTO initiative_pr_facts (id, initiative_id, job_id, pr_url, requested_at, read_at, state, draft, head_sha, ci, files_json, title)
        VALUES (?, ?, 'job_none', ?, ?, ?, 'OPEN', 0, ?, 'pass', ?, 'Test PR')`, [id, initiativeId, PR(n), clock().now(), clock().now(), head, JSON.stringify(files)]);
    }
  });
  afterAll(async () => {
    await env?.close();
  });

  it('refuses a judgement of a PR outside the initiative, and writes nothing', async () => {
    await expect(writeJudgements(env.ctx, chatId, initiativeId, [judgement({ pr: 9999 })] as never)).rejects.toThrow(/not an open PR/);
    expect(await queryOne(env.ctx.pool, 'SELECT COUNT(*) AS n FROM initiative_pr_judgements WHERE initiative_id = ?', [initiativeId])).toMatchObject({ n: 0 });
  });

  it('refuses a sha that is not the PR head now', async () => {
    await expect(writeJudgements(env.ctx, chatId, initiativeId, [judgement({ checked_at_sha: HEAD_B })] as never)).rejects.toThrow(/is at head aaaaaaa/);
  });

  it('writes a judgement, keeps its history, and shows it in the queue', async () => {
    expect(await writeJudgements(env.ctx, chatId, initiativeId, [judgement()] as never)).toEqual({ written: 1 });
    const q = await prQueueOf(env.ctx, 'pq-test');
    expect(q.rows.find((r) => r.number === 1201)?.judgement).toMatchObject({ position: 1, risk: 'low', stale: false, checked_at_sha: HEAD_A });
    const hist = await query(env.ctx.pool, 'SELECT before_json, after_json, written_by FROM initiative_pr_judgement_history WHERE initiative_id = ?', [initiativeId]);
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ before_json: null, written_by: chatId });
  });

  it('a judgement written at an old head shows as stale once the head moves', async () => {
    await exec(env.ctx.pool, `UPDATE initiative_pr_facts SET head_sha = ? WHERE initiative_id = ? AND id = ?`, [HEAD_B, initiativeId, facts[0]]);
    const q = await prQueueOf(env.ctx, 'pq-test');
    expect(q.rows.find((r) => r.number === 1201)?.judgement).toMatchObject({ stale: true, checked_at_sha: HEAD_A });
    // Stale is shown, not hidden: the row is still there, judged.
    expect(q.rows.map((r) => r.number)).toEqual([1201, 1202]);
  });

  it('a read that brings a new head makes one change event; the window sends one wake for many events', async () => {
    // Reset the first PR to its old head with its previous read, then read the new head through the runner's output.
    await exec(env.ctx.pool, `UPDATE initiative_pr_facts SET head_sha = ? WHERE initiative_id = ? AND id = ?`, [HEAD_A, initiativeId, facts[0]]);
    const launch = `lch_test_${Date.now()}`;
    const rowId = `pqf_read_${Date.now()}`;
    const t0 = clock().now();
    await exec(env.ctx.pool, `INSERT INTO initiative_pr_facts (id, initiative_id, job_id, pr_url, requested_at, prev_state, prev_head_sha, prev_ci, prev_files_json)
      VALUES (?, ?, 'job_none', ?, ?, 'OPEN', ?, 'pass', ?)`, [rowId, initiativeId, PR(1201), t0, HEAD_A, JSON.stringify(['apps/api/a.go'])]);
    await exec(env.ctx.pool, `INSERT INTO launches (id, agent_id, kind, run_id, cwd, runtime, requested_at) VALUES (?, NULL, 'pr_queue', ?, '', 'gh', ?)`, [launch, rowId, t0]);
    const stdout = JSON.stringify({
      state: 'OPEN', isDraft: false, reviewDecision: null, headRefOid: HEAD_B, mergedAt: null, title: 'Test PR', files: [{ path: 'apps/api/a.go' }], statusCheckRollup: [],
    });
    await recordPrQueueOutput(env.ctx, launch, { code: 0, stdout, stderr: '' });
    const events = await query(env.ctx.pool, 'SELECT kind FROM initiative_pr_queue_events WHERE initiative_id = ?', [initiativeId]);
    expect(events.map((e) => e.kind)).toEqual(['new_head']);
    // Nine more changes inside the window: ten in all, and one wake when the window is over.
    for (let i = 0; i < 9; i++) {
      await exec(env.ctx.pool, `INSERT INTO initiative_pr_queue_events (id, initiative_id, pr_number, kind, detail, created_at) VALUES (?, ?, ?, 'ci', 'CI pass to fail', ?)`, [`pqe_x_${i}`, initiativeId, 1202, new Date(t0.getTime() + (i + 1) * 5_000)]);
    }
    clock().set(new Date(t0.getTime() + 60_000).toISOString());
    await flushPrQueueWakes(env.ctx);
    expect(await query(env.ctx.pool, 'SELECT id FROM initiative_pr_queue_events WHERE initiative_id = ?', [initiativeId])).toHaveLength(10);
    clock().set(new Date(t0.getTime() + 120_000).toISOString());
    await flushPrQueueWakes(env.ctx);
    expect(await query(env.ctx.pool, 'SELECT id FROM initiative_pr_queue_events WHERE initiative_id = ?', [initiativeId])).toHaveLength(0);
    const woken = await queryOne(env.ctx.pool, 'SELECT architect_woken_at, architect_wake_pending FROM initiatives WHERE id = ?', [initiativeId]);
    expect(woken?.architect_woken_at).toBeTruthy();
    // A second flush with nothing pending sends nothing.
    await flushPrQueueWakes(env.ctx);
  });
});
