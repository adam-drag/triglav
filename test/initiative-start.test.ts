import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { nextCommand, getChat, sendChatMessage } from '../src/chat.ts';
import { exec, parseJson, query, queryOne } from '../src/db.ts';
import { DRAFT_TEXT_CREATE, createInitiative, setRepoGithub } from '../src/initiative-create.ts';
import { buildServer } from '../src/server.ts';
import { asClient, createTestCtx, loginCookie, TEST_DB_URL, testServerKeys } from './helpers.ts';

const failing = vi.hoisted(() => ({ next: null as string | null }));
vi.mock('../src/chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/chat.ts')>();
  return {
    ...actual,
    sendFirstMessage: (...a: Parameters<typeof actual.sendFirstMessage>) => {
      if (failing.next) {
        const m = failing.next;
        failing.next = null;
        return Promise.reject(new Error(m));
      }
      return actual.sendFirstMessage(...a);
    },
  };
});

const body = (over: Record<string, unknown> = {}) => ({
  title: 'Start check',
  repos: [{ path: '/home/adam/workspace/app', base: 'main', slug: 'app' }],
  prompt: 'Plan it.',
  ...over,
});
const make = (env: { ctx: any }, over: Record<string, unknown> = {}) => createInitiative(env.ctx, body(over), undefined);
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('expected a refusal');
};
/** Takes every queued command, returning them in order. */
async function drain(env: { ctx: any }) {
  const out: any[] = [];
  for (let c = await nextCommand(env.ctx, 0); c; c = await nextCommand(env.ctx, 0)) out.push(c);
  return out;
}

describe.skipIf(!TEST_DB_URL)('a new initiative asks its Architect to draft', () => {
  let env: Awaited<ReturnType<typeof createTestCtx>>;
  beforeAll(async () => {
    env = await createTestCtx();
  });
  afterAll(async () => {
    await env?.close();
  });
  const chatOf = (id: string) => getChat(env.ctx, id, 'architect') as Promise<any>;

  it('sends the draft request as the first message and starts the chat', async () => {
    const made = await make(env);
    expect(made.message_error).toBeNull();
    const chat = await chatOf(made.chat_id);
    expect(chat.messages.map((m: any) => [m.role, m.text])).toEqual([['client', DRAFT_TEXT_CREATE]]);
    expect(chat.state).toBe('working');
    expect(DRAFT_TEXT_CREATE).toBe('Draft the design of this initiative from T-brief. Read the code of its repositories first, then propose the design as a revision: the decisions, the open decisions, the waves and the job cards.');
    expect(await drain(env)).toContainEqual(expect.objectContaining({ kind: 'send', chat_id: made.chat_id, text: DRAFT_TEXT_CREATE }));
  });

  it('keeps the initiative and returns message_error when the send fails', async () => {
    failing.next = 'the queue is broken';
    const made = await make(env, { title: 'Send fails' });
    expect(made.message_error).toBe('the queue is broken');
    expect(await queryOne(env.ctx.pool, 'SELECT id FROM initiatives WHERE `key` = ?', [made.key])).toBeTruthy();
    expect((await chatOf(made.chat_id)).messages).toEqual([]);
  });

  it('is no error when a Retry got in before the automatic first message', async () => {
    // The initiative is visible before its first send runs: a Retry that wins the chat lock has asked the Architect already.
    failing.next = 'The Architect has already been asked. Write to it in the chat.';
    const made = await make(env, { title: 'Retry first' });
    expect(made.message_error).toBeNull();
  });

  it('refuses a GitHub slug that fails REPO_NAME, at create, naming the position and never the value', async () => {
    for (const bad of ['nope', 'o/.', 'o/..', '-x/y', 'a/b/c', 'secret-value with space/x']) {
      const msg = await refusal(make(env, { repos: [{ path: '/home/adam/workspace/app', base: 'main' }, { path: '/home/adam/workspace/b', base: 'main', github: bad }] }));
      expect(msg).toBe('Repository 2: The GitHub repository must be owner/name, for example acme/app.');
      expect(msg).not.toContain(bad);
    }
  });

  it('stores a GitHub slug at create, and treats an empty one as none', async () => {
    const made = await make(env, { repos: [{ path: '/home/adam/workspace/app', base: 'main', slug: 'app', github: ' acme/app ' }, { path: '/home/adam/workspace/b', base: 'main', slug: 'b', github: '' }] });
    const row = await queryOne(env.ctx.pool, 'SELECT repos FROM initiatives WHERE `key` = ?', [made.key]);
    const repos = parseJson<any[]>(row!.repos);
    expect(repos[0].github).toBe('acme/app');
    expect(repos[1]).not.toHaveProperty('github');
  });

  describe('the routes', () => {
    it('Retry sends once, a second one is refused, and both routes need the Client session', async () => {
      const app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
      const cookie = await loginCookie(app);
      const made = await make(env, { title: 'Retry check' });
      // A chat that never got its message: remove it, as a failed send leaves it.
      await exec(env.ctx.pool, 'DELETE FROM chat_messages WHERE chat_id = ?', [made.chat_id]);
      await exec(env.ctx.pool, "DELETE FROM chat_commands WHERE chat_id = ?", [made.chat_id]);
      await exec(env.ctx.pool, "UPDATE chats SET state = 'stopped' WHERE id = ?", [made.chat_id]);
      expect((await app.inject({ method: 'POST', url: `/api/initiatives/${made.key}/draft` })).statusCode).toBe(401);
      expect((await app.inject({ method: 'PUT', url: `/api/initiatives/${made.key}/repos/app/github`, payload: { github: 'a/b' } })).statusCode).toBe(401);
      const first = await asClient(app, cookie).inject({ method: 'POST', url: `/api/initiatives/${made.key}/draft` });
      expect(first.statusCode).toBe(200);
      const second = await asClient(app, cookie).inject({ method: 'POST', url: `/api/initiatives/${made.key}/draft` });
      expect(second.statusCode).toBe(409);
      expect(second.json().message).toBe('The Architect has already been asked. Write to it in the chat.');
      expect((await chatOf(made.chat_id)).messages.map((m: any) => m.text)).toEqual([DRAFT_TEXT_CREATE]);
    });

    it('two Retries at once send one message', async () => {
      const made = await make(env, { title: 'Race check' });
      await exec(env.ctx.pool, 'DELETE FROM chat_messages WHERE chat_id = ?', [made.chat_id]);
      const { requestDraft } = await import('../src/initiative-create.ts');
      const results = await Promise.allSettled([requestDraft(env.ctx, made.key), requestDraft(env.ctx, made.key)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((await chatOf(made.chat_id)).messages).toHaveLength(1);
    });

    it('refuses Retry for an imported initiative', async () => {
      const made = await make(env, { title: 'Import kind' });
      await exec(env.ctx.pool, "UPDATE initiative_versions SET trigger_kind = 'import' WHERE initiative_id = (SELECT id FROM initiatives WHERE `key` = ?)", [made.key]);
      await exec(env.ctx.pool, 'DELETE FROM chat_messages WHERE chat_id = ?', [made.chat_id]);
      const { requestDraft } = await import('../src/initiative-create.ts');
      expect(await refusal(requestDraft(env.ctx, made.key))).toMatch(/made from New job or from a report/);
    });

    it('refuses Retry once the design is past version 1', async () => {
      const made = await make(env, { title: 'Past v1' });
      await exec(env.ctx.pool, 'UPDATE initiatives SET current_version = 2 WHERE `key` = ?', [made.key]);
      await exec(env.ctx.pool, 'DELETE FROM chat_messages WHERE chat_id = ?', [made.chat_id]);
      const { requestDraft } = await import('../src/initiative-create.ts');
      expect(await refusal(requestDraft(env.ctx, made.key))).toMatch(/moved on from its first version/);
      expect((await chatOf(made.chat_id)).messages).toHaveLength(0);
    });

    it('sets, changes and clears a GitHub slug without a new design version', async () => {
      const app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
      const cookie = await loginCookie(app);
      const made = await make(env, { title: 'Slug route' });
      const put = (slug: string, github: unknown) => asClient(app, cookie).inject({ method: 'PUT', url: `/api/initiatives/${made.key}/repos/${slug}/github`, payload: { github } });
      const slugOf = async () => parseJson<any[]>((await queryOne(env.ctx.pool, 'SELECT repos FROM initiatives WHERE `key` = ?', [made.key]))!.repos)[0].github;
      expect((await put('app', 'acme/app')).statusCode).toBe(200);
      expect(await slugOf()).toBe('acme/app');
      expect((await put('app', 'acme/other')).statusCode).toBe(200);
      expect(await slugOf()).toBe('acme/other');
      for (const bad of ['o/.', 'o/..', 'bad', 'x'.repeat(50) + '/y']) {
        const r = await put('app', bad);
        expect(r.statusCode).toBe(400);
        expect(r.json().message).toBe('Repository app: The GitHub repository must be owner/name, for example acme/app.');
        expect(await slugOf()).toBe('acme/other');
      }
      expect((await put('nope', 'a/b')).statusCode).toBe(404);
      expect((await put('app', '')).statusCode).toBe(200);
      expect(await slugOf()).toBeUndefined();
      expect((await put('app', 'a/b')).statusCode).toBe(200);
      expect((await put('app', null)).statusCode).toBe(200);
      expect(await slugOf()).toBeUndefined();
      const room = (await asClient(app, cookie).inject({ method: 'GET', url: `/api/initiatives/${made.key}` })).json();
      expect(room.initiative.current_version).toBe(1);
      expect(room.versions).toHaveLength(1);
      expect(room.initiative.repos[0].github).toBeNull();
    });
  });

  describe('the restart mark', () => {
    const flagOf = async (id: string) => Number((await queryOne(env.ctx.pool, 'SELECT restart_pending AS f FROM chats WHERE id = ?', [id]))!.f);
    const setState = (id: string, state: string) => exec(env.ctx.pool, 'UPDATE chats SET state = ? WHERE id = ?', [state, id]);
    const kinds = async (id: string) => (await query(env.ctx.pool, 'SELECT kind FROM chat_commands WHERE chat_id = ? ORDER BY id', [id])).map((c: any) => c.kind);

    async function marked(title: string) {
      const made = await make(env, { title });
      await exec(env.ctx.pool, 'DELETE FROM chat_commands WHERE chat_id = ?', [made.chat_id]);
      // The change also queues one [Triglav] wake. Held back here (the Architect was woken just now), so the flag stays set until the next send.
      await exec(env.ctx.pool, 'UPDATE initiatives SET architect_woken_at = ? WHERE chat_id = ?', [env.clock.now(), made.chat_id]);
      await setRepoGithub(env.ctx, made.key, 'app', 'acme/app');
      expect(await flagOf(made.chat_id)).toBe(1);
      return made;
    }

    it('is set only when the value changed', async () => {
      const made = await make(env, { title: 'Unchanged' });
      await setRepoGithub(env.ctx, made.key, 'app', null);
      expect(await flagOf(made.chat_id)).toBe(0);
    });

    const commands = async (id: string) => (await query(env.ctx.pool, 'SELECT kind, restart FROM chat_commands WHERE chat_id = ? ORDER BY id', [id])).map((c: any) => `${c.kind}:${Number(c.restart)}`);

    it('marks the first send after the change with restart, whatever the state, and clears the flag', async () => {
      for (const state of ['idle', 'working', 'stopped']) {
        const made = await marked(`Restart ${state}`);
        await setState(made.chat_id, state);
        await sendChatMessage(env.ctx, made.chat_id, { text: 'hello' }, 'architect');
        // The database state is not read, and no stop row is queued: the runner decides, because it knows if a turn is running.
        expect(await commands(made.chat_id)).toEqual(['send:1']);
        expect(await flagOf(made.chat_id)).toBe(0);
        await sendChatMessage(env.ctx, made.chat_id, { text: 'again' }, 'architect');
        expect(await commands(made.chat_id)).toEqual(['send:1', 'send:0']);
      }
    });

    it('hands the runner the restart mark on the send command only', async () => {
      const made = await marked('Restart handout');
      await exec(env.ctx.pool, 'UPDATE chat_commands SET taken_at = NOW() WHERE chat_id <> ?', [made.chat_id]);
      await sendChatMessage(env.ctx, made.chat_id, { text: 'hello' }, 'architect');
      await sendChatMessage(env.ctx, made.chat_id, { text: 'again' }, 'architect');
      const first: any = await nextCommand(env.ctx, 0);
      const second: any = await nextCommand(env.ctx, 0);
      expect(first.restart).toBe(true);
      expect(second.restart).toBeUndefined();
    });
  });
});
