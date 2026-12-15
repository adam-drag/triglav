import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildArchitectServer } from '../src/architect.ts';
import { blockerViews, CLOSED_BLOCKERS_SHOWN } from '../src/architect-jobs.ts';
import { holdNotice, ingestChatEvents, issueChatToken, nextCommand, sendChatMessage } from '../src/chat.ts';
import { HELD_CLOSE, HELD_MAX_CHARS, HELD_OPEN, holdForNextSend } from '../src/chat-queue.ts';
import { tx } from '../src/context.ts';
import { queryOne } from '../src/db.ts';
import { importInitiative } from '../src/initiatives.ts';
import { readKey, RepeatReads, REPEAT_READS_MAX, UNCHANGED_NOTE } from '../src/repeat-reads.ts';
import { createTestCtx, TEST_DB_URL } from './helpers.ts';

// What cuts the Architect's tokens without losing what it can know: a repeated read answers in one line, a confirmed result
// rides on its next message, and get_job shows old closed blockers without their text.

describe('a repeated read', () => {
  it('answers the same text a second time with the note, and the call after the note in full', () => {
    const r = new RepeatReads();
    expect(r.answer('k', 'same')).toBeNull();
    expect(r.answer('k', 'same')).toBe(UNCHANGED_NOTE);
    // The Architect asked again after the note: it may no longer have the text, so it gets it.
    expect(r.answer('k', 'same')).toBeNull();
    expect(r.answer('k', 'same')).toBe(UNCHANGED_NOTE);
  });

  it('answers in full when the text changed, for other arguments, and after a clear', () => {
    const r = new RepeatReads();
    r.answer('k', 'one');
    expect(r.answer('k', 'two')).toBeNull();
    expect(r.answer('other', 'two')).toBeNull();
    r.clear();
    expect(r.answer('k', 'two')).toBeNull();
  });

  it('reads arguments in any order as the same call, and other values as another', () => {
    expect(readKey('get_job', { a: 1, b: { d: 2, c: [1, { y: 1, x: 2 }] } })).toBe(readKey('get_job', { b: { c: [1, { x: 2, y: 1 }], d: 2 }, a: 1 }));
    expect(readKey('get_job', { a: 1 })).not.toBe(readKey('get_job', { a: 2 }));
    expect(readKey('get_job', { a: 1 })).not.toBe(readKey('get_design', { a: 1 }));
    expect(readKey('get_initiative', undefined)).toBe(readKey('get_initiative', {}));
  });

  it('forgets the oldest result past its limit, which only means a full answer', () => {
    const r = new RepeatReads();
    r.answer('first', 'x');
    for (let i = 0; i < REPEAT_READS_MAX; i++) r.answer(`k${i}`, 'x');
    expect(r.answer('first', 'x')).toBeNull();
    expect(r.answer(`k${REPEAT_READS_MAX - 1}`, 'x')).toBe(UNCHANGED_NOTE);
  });
});

describe('the blockers get_job shows', () => {
  const at = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();
  const blocker = (id: string, day: number, closed: boolean) => ({ id, kind: 'client_decision', raised_by: 'staff', created_at: at(day), resolved_at: closed ? at(day + 1) : null, dismissed_at: null, requested_decision: `ask ${id}`, recommendation: 'rec', resolution: closed ? `done ${id}` : null });

  it('shows every open blocker and the newest closed ones in full, the older closed ones by id, kind and dates', () => {
    const closed = Array.from({ length: CLOSED_BLOCKERS_SHOWN + 2 }, (_, i) => blocker(`c${i}`, i + 1, true));
    const open = blocker('o1', 1, false);
    const views = blockerViews([open, ...closed], false);
    expect(views).toHaveLength(closed.length + 1);
    expect(views[0]).toMatchObject({ id: 'o1', open: true, requested_decision: 'ask o1' });
    const brief = views.filter((v) => 'text' in v).map((v) => v.id);
    // The two oldest closed ones (c0, c1) lose their text; c2 and later are among the newest ten.
    expect(brief).toEqual(['c0', 'c1']);
    expect(views.find((v) => v.id === 'c0')).toEqual({ id: 'c0', kind: 'client_decision', raised_by: 'staff', created_at: at(1), resolved_at: at(2), dismissed_at: null, open: false, text: 'left out: pass all_blockers' });
    expect(views.find((v) => v.id === 'c2')).toMatchObject({ resolution: 'done c2' });
  });

  it('shows all of them in full when asked', () => {
    const closed = Array.from({ length: CLOSED_BLOCKERS_SHOWN + 2 }, (_, i) => blocker(`c${i}`, i + 1, true));
    expect(blockerViews(closed, true).every((v) => 'resolution' in v)).toBe(true);
  });
});

// Runs against a real MySQL: set ORCH_TEST_DATABASE_URL (see README). Skipped otherwise.
describe.skipIf(!TEST_DB_URL)('the Architect in the database', () => {
  let env: Awaited<ReturnType<typeof createTestCtx>>;
  let n = 0;
  beforeAll(async () => {
    env = await createTestCtx();
  });
  afterAll(async () => {
    await env?.close();
  });

  const small = (key: string) => ({
    key,
    title: `Tokens ${key}`,
    repos: [{ slug: 'app', path: '/home/u/app', base: 'main' }],
    source: 'a test',
    doc: { format: 1, title: 'Small', blocks: [{ kind: 'decision', id: 'D1', title: 'One', body: 'b1' }] },
  });

  async function drain() {
    const taken: any[] = [];
    for (let c = await nextCommand(env.ctx, 0); c; c = await nextCommand(env.ctx, 0)) taken.push(c);
    return taken;
  }

  async function room() {
    const imp = await importInitiative(env.ctx, small(`tokens-${++n}`));
    await drain();
    const server = buildArchitectServer(env.ctx, imp.chat_id, imp.id);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(b);
    const call = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text).result;
    return { imp, call };
  }

  it('answers a repeated read with the note until the conversation compacts or a new process starts', async () => {
    const { imp, call } = await room();
    expect((await call('get_design', { ids: ['D1'] })).blocks).toHaveLength(1);
    expect(await call('get_design', { ids: ['D1'] })).toEqual({ unchanged: true, note: UNCHANGED_NOTE });
    // Other arguments are another read.
    expect((await call('get_design', {})).blocks).toHaveLength(1);
    // A compaction drops the earlier results from the conversation: the next read is in full.
    await ingestChatEvents(env.ctx, imp.chat_id, [{ type: 'compacted' }]);
    expect((await call('get_design', { ids: ['D1'] })).blocks).toHaveLength(1);
    expect(await call('get_design', { ids: ['D1'] })).toMatchObject({ unchanged: true });
    // So does a new process: its token is new.
    await issueChatToken(env.ctx, imp.chat_id);
    expect((await call('get_design', { ids: ['D1'] })).blocks).toHaveLength(1);
  });

  it('never answers a write with the note', async () => {
    const { call } = await room();
    expect(await call('suggest_replies', { replies: ['Yes'] })).toEqual({ replies: ['Yes'] });
    expect(await call('suggest_replies', { replies: ['Yes'] })).toEqual({ replies: ['Yes'] });
  });

  it('keeps a held notice off the queue, shows it in the room, and puts it before the next message once', async () => {
    const { imp } = await room();
    await holdNotice(env.ctx, imp.chat_id, 'Done: v2', '[Triglav] The Client confirmed your request: v2. Result: done.');
    expect(await drain()).toEqual([]);
    const roles = await queryOne(env.ctx.pool, `SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ? AND role = 'system' AND text = 'Done: v2'`, [imp.chat_id]);
    expect(Number(roles?.n)).toBe(1);
    await sendChatMessage(env.ctx, imp.chat_id, { text: 'Next?' }, 'architect');
    expect((await drain()).map((c) => c.text)).toEqual([`${HELD_OPEN}\n[Triglav] The Client confirmed your request: v2. Result: done.\n${HELD_CLOSE}\n\nNext?`]);
    await sendChatMessage(env.ctx, imp.chat_id, { text: 'Again?' }, 'architect');
    expect((await drain()).map((c) => c.text)).toEqual(['Again?']);
  });

  it('keeps the newest held notices within their limit', async () => {
    const { imp } = await room();
    await tx(env.ctx, async (conn) => {
      for (let i = 0; i < 8; i++) await holdForNextSend(conn, imp.chat_id, `${i}`.repeat(1500));
    });
    await sendChatMessage(env.ctx, imp.chat_id, { text: 'Next?' }, 'architect');
    const [cmd] = await drain();
    const lines = cmd.text.split('\n');
    expect(lines[0]).toBe(HELD_OPEN);
    const held = lines.slice(1, lines.indexOf(HELD_CLOSE));
    expect(held.join('\n').length).toBeLessThanOrEqual(HELD_MAX_CHARS);
    // The oldest fell out, and the Architect is told how many.
    expect(held).toEqual(['[Triglav] Left out: 4 earlier results were left out; the room shows them.', '4'.repeat(1500), '5'.repeat(1500), '6'.repeat(1500), '7'.repeat(1500)]);
  });
});

describe('the host server of an Architect', () => {
  it('answers a repeated git read with the note, and in full again after the runner marks a compaction', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'arch-host-memo-')));
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a], { cwd: repo });
    git('init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git('add', 'a.txt');
    git('commit', '-qm', 'one');
    const epoch = join(realpathSync(mkdtempSync(join(tmpdir(), 'arch-host-epoch-'))), 'epoch');
    writeFileSync(epoch, '0');
    const client = new Client({ name: 'test', version: '1' });
    const env = { ...(process.env as Record<string, string>), ARCHITECT_HOST_REPOS: JSON.stringify([{ slug: 'app', github: null, worktree: repo, checkout: null }]), ARCHITECT_HOST_EPOCH: epoch };
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve(import.meta.dirname, '..', 'scripts', 'architect-host-mcp.ts')], env, stderr: 'pipe' }));
    const log = async () => ((await client.callTool({ name: 'git_log', arguments: { repo: 'app', where: 'worktree' } })) as any).content[0].text as string;
    try {
      expect(await log()).toContain('one');
      expect(await log()).toBe(UNCHANGED_NOTE);
      writeFileSync(epoch, '1');
      expect(await log()).toContain('one');
      expect(await log()).toBe(UNCHANGED_NOTE);
    } finally {
      await client.close();
    }
  });
});
