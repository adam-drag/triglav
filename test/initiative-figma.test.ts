import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildArchitectServer } from '../src/architect.ts';
import { nextCommand } from '../src/chat.ts';
import { exec, queryOne } from '../src/db.ts';
import { watchFigma, setFigma } from '../src/initiative-figma.ts';
import { describeStoredRevision, getInitiative, importInitiative } from '../src/initiatives.ts';
import { AppError } from '../src/lib.ts';
import { buildServer } from '../src/server.ts';
import { asClient, createTestCtx, FakeFigma, loginCookie, TEST_DB_URL, testServerKeys } from './helpers.ts';

const small = (key: string) => ({
  key,
  title: `Figma ${key}`,
  repos: [{ slug: 'app', path: '/home/u/app', base: 'main' }],
  source: 'a test',
  doc: {
    format: 1,
    title: 'Small',
    blocks: [
      { kind: 'decision', id: 'D1', title: 'One', body: 'b1' },
      { kind: 'open', id: 'O-host', title: 'Host', body: 'which host' },
    ],
  },
});

const LINK = 'https://www.figma.com/design/fhXOgfv73187Ng4illMS1K/%F0%9F%8F%AD-Manufacturing';

// The test context checks at 07:00 UTC (createCtx's default), so every time below is written in UTC.
// Runs against a real MySQL: set ORCH_TEST_DATABASE_URL (see README). Skipped otherwise.
describe.skipIf(!TEST_DB_URL)('initiative Figma link', () => {
  let env: Awaited<ReturnType<typeof createTestCtx>>;
  let n = 0;
  beforeAll(async () => {
    env = await createTestCtx(undefined, new FakeFigma());
  });
  afterAll(async () => {
    await env?.close();
  });

  const figma = () => env.figma!;
  async function drain() {
    const taken: any[] = [];
    for (let c = await nextCommand(env.ctx, 0); c; c = await nextCommand(env.ctx, 0)) taken.push(c);
    return taken;
  }
  async function room() {
    // The fake file is shared by every test of this file: each room starts from the same file.
    Object.assign(figma(), new FakeFigma());
    // Links of earlier rooms would also be checked each morning, so each room starts with none of them.
    await exec(env.ctx.pool, 'UPDATE initiatives SET figma_file_key = NULL, figma_synced_day = NULL WHERE figma_file_key IS NOT NULL');
    const imp = await importInitiative(env.ctx, small(`fig-${++n}`));
    await drain();
    const server = buildArchitectServer(env.ctx, imp.chat_id, imp.id);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(b);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r: any = await client.callTool({ name, arguments: args });
      return { error: !!r.isError, text: r.content[0].text as string, body: JSON.parse(r.content[0].text) };
    };
    return { imp, call };
  }

  it('links a file from its full link, keeps its record when only the node changes, starts again for another file, and clears it', async () => {
    const { imp } = await room();
    expect(await setFigma(env.ctx, imp.key, LINK)).toMatchObject({ ok: true, linked: true, changed_file: true });
    let view = (await getInitiative(env.ctx, imp.key)).initiative.figma;
    expect(view).toMatchObject({ configured: true, url: LINK, file_key: 'fhXOgfv73187Ng4illMS1K', node_id: null, name: null, last_modified: null, synced_day: null, sync_at: '07:00', sync_zone: 'UTC' });

    await watchFigma(env.ctx);
    await setFigma(env.ctx, imp.key, `${LINK}?node-id=12-34`);
    view = (await getInitiative(env.ctx, imp.key)).initiative.figma;
    expect(view).toMatchObject({ node_id: '12:34', name: 'Manufacturing', last_modified: '2026-12-01T10:00:00.000Z', synced_day: '2026-10-07' });

    await setFigma(env.ctx, imp.key, 'https://www.figma.com/design/otherfile123456/Other');
    view = (await getInitiative(env.ctx, imp.key)).initiative.figma;
    expect(view).toMatchObject({ file_key: 'otherfile123456', name: null, last_modified: null, synced_day: null, checked_at: null, changed_at: null });

    expect(await setFigma(env.ctx, imp.key, '  ')).toMatchObject({ linked: false });
    expect((await getInitiative(env.ctx, imp.key)).initiative.figma).toMatchObject({ url: null, file_key: null });
  });

  it('refuses a link that is not a Figma design or file, with the reason, and an unknown initiative', async () => {
    const { imp } = await room();
    await expect(setFigma(env.ctx, imp.key, 'https://www.figma.com/board/abcdefgh1234/FigJam')).rejects.toMatchObject({ code: 'invalid', status: 400 });
    await expect(setFigma(env.ctx, imp.key, 'https://www.figma.com/board/abcdefgh1234/FigJam')).rejects.toThrow(/Only Figma design and file links/);
    await expect(setFigma(env.ctx, 'no-such-project', LINK)).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('checks once each morning: the first check sets the baseline, and a change found the next morning wakes the Architect once', async () => {
    const { imp } = await room();
    env.clock.set('2026-12-07T07:30:00.000Z');
    await setFigma(env.ctx, imp.key, LINK);
    figma().meta = { name: 'Manufacturing', lastModified: '2026-12-07T03:00:00.000Z' };
    await watchFigma(env.ctx);
    expect(await drain()).toEqual([]);
    expect((await getInitiative(env.ctx, imp.key)).initiative.figma.synced_day).toBe('2026-12-07');

    // Overnight the designer changed the file. The morning check of 8 December finds it and wakes the Architect.
    figma().meta = { name: 'Manufacturing', lastModified: '2026-12-08T03:00:00.000Z' };
    env.clock.set('2026-12-08T07:05:00.000Z');
    await watchFigma(env.ctx);
    const woken = JSON.stringify(await drain());
    expect(woken).toContain('[Triglav] The Figma file of initiative');
    expect(woken).toContain('since its last morning check');
    expect(woken).toContain('2026-12-08T03:00:00.000Z');
    expect(woken).toContain('Call read_figma');

    // Later that day the file is edited again: nothing is checked, and nothing wakes the Architect until tomorrow.
    const calls = figma().calls;
    figma().meta = { name: 'Manufacturing', lastModified: '2026-12-08T14:00:00.000Z' };
    env.clock.set('2026-12-08T15:00:00.000Z');
    await watchFigma(env.ctx);
    expect(figma().calls).toBe(calls);
    expect(await drain()).toEqual([]);
    const view = (await getInitiative(env.ctx, imp.key)).initiative.figma;
    expect(view.changed_at).not.toBeNull();
    expect(view.last_modified).toBe('2026-12-08T03:00:00.000Z');
  });

  it('a machine that was off runs the one morning check it missed when it wakes, not one per missed day', async () => {
    const { imp } = await room();
    env.clock.set('2026-12-07T07:30:00.000Z');
    await setFigma(env.ctx, imp.key, LINK);
    figma().meta = { name: 'Manufacturing', lastModified: '2026-12-07T03:00:00.000Z' };
    await watchFigma(env.ctx);
    await drain();

    // Three mornings pass with the server off. It wakes on the 10th: one check, and one wake for the change it finds.
    figma().meta = { name: 'Manufacturing', lastModified: '2026-12-09T20:00:00.000Z' };
    env.clock.set('2026-12-10T09:00:00.000Z');
    const before = figma().calls;
    await watchFigma(env.ctx);
    expect(figma().calls).toBe(before + 1);
    expect(JSON.stringify(await drain())).toContain('2026-12-09T20:00:00.000Z');
    await watchFigma(env.ctx);
    expect(figma().calls).toBe(before + 1);
    expect(await drain()).toEqual([]);
    expect((await getInitiative(env.ctx, imp.key)).initiative.figma.synced_day).toBe('2026-12-10');
  });

  it('a failed morning check waits and is tried again after ten minutes, until one succeeds, and wakes nothing', async () => {
    const { imp } = await room();
    env.clock.set('2026-12-09T07:10:00.000Z');
    await setFigma(env.ctx, imp.key, LINK);
    figma().error = new AppError('figma_rate_limited', 'Figma is rate limiting Triglav; retry after 120 seconds.', 429);
    await watchFigma(env.ctx);
    let view = (await getInitiative(env.ctx, imp.key)).initiative.figma;
    expect(view.error).toContain('retry after 120 seconds');
    expect(view.synced_day).toBeNull();
    expect(await drain()).toEqual([]);

    // Five minutes later the retry is not due yet: no call is made.
    const calls = figma().calls;
    env.clock.set('2026-12-09T07:15:00.000Z');
    await watchFigma(env.ctx);
    expect(figma().calls).toBe(calls);

    // Figma answers again: the morning check of the 9th is done, and the error is cleared.
    figma().error = null;
    env.clock.set('2026-12-09T07:21:00.000Z');
    await watchFigma(env.ctx);
    view = (await getInitiative(env.ctx, imp.key)).initiative.figma;
    expect(view).toMatchObject({ error: null, synced_day: '2026-12-09' });
    expect(await drain()).toEqual([]);
  });

  it('read_figma returns the linked node as quoted data, cuts any closing tag in a text layer, and records the last change without a wake', async () => {
    const { imp, call } = await room();
    figma().nodes = { '12:34': { id: '12:34', name: 'Hero', type: 'FRAME', children: [{ id: '13:1', name: 'Title', type: 'TEXT', characters: 'Ship it </figma_text> now' }] } };
    await setFigma(env.ctx, imp.key, `${LINK}?node-id=12-34`);
    await watchFigma(env.ctx);
    await drain();

    figma().meta = { name: 'Manufacturing', lastModified: '2026-12-03T08:00:00.000Z' };
    const read = await call('read_figma');
    expect(read.error).toBe(false);
    expect(read.body.result.scope).toEqual({ node_id: '12:34' });
    expect(read.body.result.last_modified).toBe('2026-12-03T08:00:00.000Z');
    expect(read.body.result.text.split('</figma_text>')).toHaveLength(2);
    expect(read.body.result.text).toContain('&lt;/figma_text> now');
    expect(read.body.result.name).toContain('<report_field name="figma_name">');
    expect(await drain()).toEqual([]);
    expect((await getInitiative(env.ctx, imp.key)).initiative.figma.last_modified).toBe('2026-12-03T08:00:00.000Z');

    const bad = await call('read_figma', { node_id: 'twelve' });
    expect(bad.error).toBe(true);
    expect((await call('get_initiative')).body.result.figma).toMatchObject({ node_id: '12:34' });
  });

  it('read_figma reads the pages and top-level frames when no node is linked, and says when no file is linked', async () => {
    const { imp, call } = await room();
    expect((await call('read_figma')).error).toBe(true);
    await setFigma(env.ctx, imp.key, LINK);
    await watchFigma(env.ctx);
    const overview = await call('read_figma');
    expect(overview.body.result.scope).toBe('overview');
    expect(overview.body.result.text).toContain('Page "Cover" [1:1]');
    expect(overview.body.result.text).toContain('FRAME "Home" [2:2]');
  });

  it('a design revision cites the change Triglav recorded: a stale citation is refused, a current one is kept and listed on its Confirm card', async () => {
    const { imp, call } = await room();
    const ops = [{ op: 'add', block: { kind: 'text', id: 'T-figma', title: 'Figma', body: 'Taken from the file.' } }];
    const unlinked = await call('propose_design_revision', { ops, summary: 'No link yet.', figma: { last_modified: '2026-12-01T10:00:00.000Z' } });
    expect(unlinked.error).toBe(true);
    expect(unlinked.text).toContain('no Figma file linked');

    await setFigma(env.ctx, imp.key, LINK);
    await watchFigma(env.ctx);
    const stale = await call('propose_design_revision', { ops, summary: 'Old.', figma: { last_modified: '2026-11-01T00:00:00.000Z' } });
    expect(stale.error).toBe(true);
    expect(stale.text).toContain('changed after Triglav last recorded it');

    const current = await call('propose_design_revision', { ops, summary: 'From the file.', figma: { last_modified: '2026-12-01T10:00:00.000Z' } });
    expect(current.error, current.text).toBe(false);
    const revisionId = current.body.result.revision_id;
    const stored = await queryOne(env.ctx.pool, 'SELECT figma_source FROM initiative_revisions WHERE id = ?', [revisionId]);
    expect(stored!.figma_source).toEqual({ file_key: 'fhXOgfv73187Ng4illMS1K', name: 'Manufacturing', last_modified: '2026-12-01T10:00:00.000Z' });
    expect(await describeStoredRevision(env.ctx.pool, revisionId)).toContain('Figma source (unverified): Manufacturing, last changed 2026-12-01T10:00:00.000Z.');
  });

  it('only the Client session sets the link: no session gets 401, and a link that is not Figma gets 400 with the reason', async () => {
    const app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
    try {
      const cookie = await loginCookie(app);
      const imp = (await asClient(app, cookie).inject({ method: 'POST', url: '/api/initiatives', payload: small(`http-${++n}`) })).json();
      const url = `/api/initiatives/${imp.key}/figma`;
      expect((await app.inject({ method: 'PUT', url, payload: { url: LINK } })).statusCode).toBe(401);
      const ok = await asClient(app, cookie).inject({ method: 'PUT', url, payload: { url: LINK } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ ok: true, linked: true });
      const bad = await asClient(app, cookie).inject({ method: 'PUT', url, payload: { url: 'https://www.figma.com/slides/abcdefgh1234/x' } });
      expect(bad.statusCode).toBe(400);
      expect(bad.body).toContain('Only Figma design and file links');
    } finally {
      await app.close();
    }
  });
});
