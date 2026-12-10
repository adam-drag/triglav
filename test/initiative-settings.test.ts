import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { authenticate, registerAgent, type Agent } from '../src/agents.ts';
import { tx } from '../src/context.ts';
import { exec, parseJson, query, queryOne } from '../src/db.ts';
import { cancelInitiative, restoreInitiative } from '../src/initiative-cancel.ts';
import { addRepo, removeRepo, setCap, setRepoBase, setRepoDeploy, setRepoGithub, setTitle } from '../src/initiative-create.ts';
import { previewStart, startCard } from '../src/initiative-jobs.ts';
import { applyRevision, getInitiative, importInitiative, initiativeByKey, storeRevision } from '../src/initiatives.ts';
import { registerJob } from '../src/jobs.ts';
import { buildServer } from '../src/server.ts';
import { finishLaunch, nextLaunch } from '../src/telemetry.ts';
import { asClient, createTestCtx, loginCookie, TEST_DB_URL, TEST_ENROLLMENT_KEY, TEST_RUNNER_KEY, testServerKeys } from './helpers.ts';

// The settings of a started project (card project-settings, D14) against a real MySQL (ORCH_TEST_DATABASE_URL).

const HOME = '/home/u';

function card(id: string, repo: string, gates: unknown[] = []) {
  return { kind: 'card', id, title: `Card ${id}`, repo, wave: 'W-1', deps: [], goal: `Goal of ${id}.`, scope: ['Scope'], out: [], accept: ['Accept'], verify: ['Verify'], traps: [], safety: [], dod: [], gates };
}

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('expected the call to be refused');
};

describe.skipIf(!TEST_DB_URL)('project settings', () => {
  let env: Awaited<ReturnType<typeof createTestCtx>>;
  let n = 0;
  beforeAll(async () => {
    env = await createTestCtx();
  });
  afterAll(async () => {
    await env?.close();
  });
  afterEach(async () => {
    await exec(env.ctx.pool, `UPDATE job_requests SET status = 'failed' WHERE status = 'queued'`);
    await exec(env.ctx.pool, `UPDATE launches SET finished_at = ? WHERE finished_at IS NULL`, [env.clock.now()]);
  });

  /** A project with repositories app and lib; card a (repo app) is ready, card b (repo app) has a deployed gate on lib. */
  async function room(cap?: number) {
    const key = `settings-${++n}`;
    await importInitiative(env.ctx, {
      key,
      title: `Settings ${n}`,
      repos: [
        { slug: 'app', path: `${HOME}/app`, base: 'main', github: 'owner/app' },
        { slug: 'lib', path: `${HOME}/lib`, base: 'main' },
        { slug: 'spare', path: `${HOME}/spare`, base: 'main' },
      ],
      source: 'a test',
      doc: {
        format: 1,
        title: 'Design title',
        blocks: [
          { kind: 'wave', id: 'W-1', title: 'First', when: 'now', jobs: ['a', 'b'] },
          card('a', 'app'),
          card('b', 'app', [{ kind: 'merged', job: 'a' }, { kind: 'deployed', repo: 'lib', after: 'a' }]),
        ],
      },
      ...(cap ? { cap } : {}),
    });
    return key;
  }

  const rowOf = async (key: string) => (await queryOne(env.ctx.pool, 'SELECT * FROM initiatives WHERE `key` = ?', [key]))!;
  // The driver parses a JSON column, so before and after read as the values themselves.
  const logOf = async (key: string) => (await query(env.ctx.pool, 'SELECT field, repo_slug, before_json AS `before`, after_json AS `after` FROM initiative_settings_log WHERE initiative_id = ? ORDER BY seq', [(await rowOf(key)).id])) as any[];
  const versions = async (key: string) => Number((await queryOne(env.ctx.pool, 'SELECT COUNT(*) AS c FROM initiative_versions WHERE initiative_id = ?', [(await rowOf(key)).id]))!.c);
  // The mark is consumed by the wake that is sent at once: its send command then carries restart = 1. A held wake leaves the flag set.
  const restartOf = async (key: string) => {
    const chat = (await rowOf(key)).chat_id;
    const flag = Number((await queryOne(env.ctx.pool, 'SELECT restart_pending AS f FROM chats WHERE id = ?', [chat]))!.f);
    const sent = Number((await queryOne(env.ctx.pool, `SELECT COUNT(*) AS c FROM chat_commands WHERE chat_id = ? AND kind = 'send' AND restart = 1`, [chat]))!.c);
    return flag + sent > 0 ? 1 : 0;
  };
  const sends = async (key: string) => Number((await queryOne(env.ctx.pool, `SELECT COUNT(*) AS c FROM chat_commands WHERE chat_id = ? AND kind = 'send'`, [(await rowOf(key)).chat_id]))!.c);
  const reposOf = async (key: string) => (await initiativeByKey(env.ctx.pool, key)).repos;

  async function staff(): Promise<Agent> {
    const reg = await registerAgent(env.ctx, { role: 'staff', nickname: `sstaff-${++n}`, runtime: 'claude-code' });
    return authenticate(env.ctx, reg.session_token);
  }

  /** Starts a card and has Staff register its job, so an open job runs in the card's repository. */
  async function startJob(key: string, cardKey: string) {
    const preview = await previewStart(env.ctx, key, cardKey);
    const started = await startCard(env.ctx, key, cardKey, preview.started_from_version);
    for (let l: any = await nextLaunch(env.ctx); l; l = await nextLaunch(env.ctx)) {
      await finishLaunch(env.ctx, l.id, 'ok: started');
      if (l.request_id === started.request_id) break;
    }
    await registerJob(env.ctx, await staff(), { requestId: started.request_id, title: `Job for ${cardKey}` });
    return started.request_id;
  }

  describe('title', () => {
    it('renames the project, its Architect agent and nothing else: no version, no wake, no restart, the design title stays', async () => {
      const key = await room();
      const before = await rowOf(key);
      const out = await setTitle(env.ctx, key, '  A better title  ');
      expect(out).toMatchObject({ title: 'A better title', changed: true });
      const after = await rowOf(key);
      expect(after.title).toBe('A better title');
      expect(after.key).toBe(key);
      expect((await queryOne(env.ctx.pool, 'SELECT focus FROM agents WHERE id = ?', [after.architect_agent_id]))!.focus).toBe('A better title');
      const room1 = await getInitiative(env.ctx, key);
      expect(room1.version.doc.title).toBe('Design title');
      expect(await versions(key)).toBe(1);
      expect(await restartOf(key)).toBe(0);
      expect(await sends(key)).toBe(0);
      expect(after.architect_wake_pending).toBeNull();
      expect(await logOf(key)).toEqual([expect.objectContaining({ field: 'title', repo_slug: null, before: before.title, after: 'A better title' })]);
      expect(room1.settings_log).toHaveLength(1);
      expect(room1.settings_log[0]).toMatchObject({ field: 'title', before: before.title, after: 'A better title' });
    });

    it('refuses an empty title, a long one and a secret, and writes nothing for an unchanged title', async () => {
      const key = await room();
      expect(await refusal(setTitle(env.ctx, key, '   '))).toMatch(/Give the project a title/);
      expect(await refusal(setTitle(env.ctx, key, 'x'.repeat(301)))).toMatch(/longer than 300/);
      expect(await refusal(setTitle(env.ctx, key, 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789'))).toBeTruthy();
      const title = String((await rowOf(key)).title);
      expect(await setTitle(env.ctx, key, title)).toMatchObject({ changed: false });
      expect(await logOf(key)).toHaveLength(0);
    });
  });

  describe('cap', () => {
    it('takes 1 to 10 and refuses the rest with a plain reason', async () => {
      const key = await room(15);
      expect((await getInitiative(env.ctx, key)).initiative.cap).toBe(15);
      for (const bad of [0, 11, 2.5, -1, Number.NaN]) expect(await refusal(setCap(env.ctx, key, bad)), String(bad)).toMatch(/whole number from 1 to 10/);
      expect((await getInitiative(env.ctx, key)).initiative.cap).toBe(15);
      expect(await setCap(env.ctx, key, 10)).toMatchObject({ cap: 10, changed: true });
      expect(await setCap(env.ctx, key, 1)).toMatchObject({ cap: 1, changed: true });
      expect(await setCap(env.ctx, key, 1)).toMatchObject({ changed: false });
      expect((await getInitiative(env.ctx, key)).initiative.cap).toBe(1);
      expect((await logOf(key)).map((l: any) => [l.field, l.before, l.after])).toEqual([['cap', 15, 10], ['cap', 10, 1]]);
      expect(await versions(key)).toBe(1);
      expect(await restartOf(key)).toBe(0);
      expect(await sends(key)).toBe(0);
    });
  });

  describe('base branch', () => {
    it('changes the base, logs it, marks the Architect to restart and sends one wake; the next card gets the new base, an earlier start keeps its own', async () => {
      const key = await room();
      const first = await previewStart(env.ctx, key, 'a');
      const started = await startCard(env.ctx, key, 'a', first.started_from_version);
      const old = await queryOne(env.ctx.pool, 'SELECT base_branch FROM job_requests WHERE id = ?', [started.request_id]);
      expect(old!.base_branch).toBe('main');
      // The request has no job yet and its launch has not run: nothing is running in the repository.
      expect(await setRepoBase(env.ctx, key, 'app', 'develop')).toMatchObject({ base: 'develop', changed: true });
      expect((await reposOf(key)).find((r) => r.slug === 'app')!.base).toBe('develop');
      expect((await queryOne(env.ctx.pool, 'SELECT base_branch FROM job_requests WHERE id = ?', [started.request_id]))!.base_branch).toBe('main');
      expect(await restartOf(key)).toBe(1);
      expect(await sends(key)).toBe(1);
      const sent = await queryOne(env.ctx.pool, `SELECT text FROM chat_commands WHERE chat_id = ? AND kind = 'send'`, [(await rowOf(key)).chat_id]);
      expect(String(sent!.text)).toContain('the base branch changed from main to develop');
      expect(await versions(key)).toBe(1);
      expect(await logOf(key)).toEqual([expect.objectContaining({ field: 'repo_base', repo_slug: 'app', before: 'main', after: 'develop' })]);
      // The next start names the new base: card b cannot start yet, but its preview shows the prompt a start would send.
      const next = await previewStart(env.ctx, key, 'b');
      expect(next.prompt).toContain('Base branch: develop');
    });

    it('a Start confirmed against a base that has since changed is refused', async () => {
      const key = await room();
      const preview: any = await previewStart(env.ctx, key, 'a');
      await setRepoBase(env.ctx, key, 'app', 'develop');
      expect(await refusal(startCard(env.ctx, key, 'a', preview.started_from_version, preview.repo.base))).toMatch(/base branch of repository app changed to develop/);
      expect(await startCard(env.ctx, key, 'a', preview.started_from_version, 'develop')).toMatchObject({ started_from_version: 1 });
    });

    it('is refused for a bad branch name, an unknown repository and an unchanged value writes nothing', async () => {
      const key = await room();
      for (const bad of ['', '-x', 'a..b', 'has space', 'x'.repeat(101), 'feature/', 'release.lock', 'feature//x']) expect(await refusal(setRepoBase(env.ctx, key, 'app', bad)), bad).toMatch(/Repository app/);
      expect(await refusal(setRepoBase(env.ctx, key, 'nope', 'main'))).toMatch(/not found|Repository nope/i);
      expect(await setRepoBase(env.ctx, key, 'app', 'main')).toMatchObject({ changed: false });
      expect(await logOf(key)).toHaveLength(0);
      expect(await restartOf(key)).toBe(0);
    });

    it('is refused while an open job runs in the repository, and allowed in another repository', async () => {
      const key = await room();
      await startJob(key, 'a');
      expect(await refusal(setRepoBase(env.ctx, key, 'app', 'develop'))).toMatch(/running in repository app/);
      expect((await reposOf(key)).find((r) => r.slug === 'app')!.base).toBe('main');
      expect(await setRepoBase(env.ctx, key, 'lib', 'develop')).toMatchObject({ changed: true });
    });

    it('is refused while the open job belongs to a retry of a retry of the start', async () => {
      const key = await room();
      const r0 = await startJob(key, 'a');
      const job = String((await queryOne(env.ctx.pool, 'SELECT job_id FROM job_requests WHERE id = ?', [r0]))!.job_id);
      // Copy the request twice (r1 retries r0, r2 retries r1) and hand the job to the last one.
      for (const [id, of] of [['req_chain_1', r0], ['req_chain_2', 'req_chain_1']]) {
        await exec(env.ctx.pool, 'CREATE TEMPORARY TABLE tmp_req AS SELECT * FROM job_requests WHERE id = ?', [r0]);
        await exec(env.ctx.pool, 'UPDATE tmp_req SET id = ?, retry_of = ?, job_id = NULL', [id, of]);
        await exec(env.ctx.pool, 'INSERT INTO job_requests SELECT * FROM tmp_req');
        await exec(env.ctx.pool, 'DROP TEMPORARY TABLE tmp_req');
      }
      await exec(env.ctx.pool, 'UPDATE job_requests SET job_id = NULL WHERE id = ?', [r0]);
      await exec(env.ctx.pool, 'UPDATE job_requests SET job_id = ? WHERE id = ?', [job, 'req_chain_2']);
      expect(await refusal(setRepoBase(env.ctx, key, 'app', 'develop'))).toMatch(/running in repository app/);
    });

    it('is refused while a deployed check of the repository is queued or running, and allowed when it is finished', async () => {
      const key = await room();
      const i = await rowOf(key);
      const gateId = 'gat_settings_test';
      await exec(env.ctx.pool, 'INSERT INTO initiative_gates (id, initiative_id, card_key, gate_key) VALUES (?, ?, ?, ?)', [gateId, i.id, 'b', 'deployed:lib:a']);
      await exec(env.ctx.pool, `INSERT INTO launches (id, agent_id, kind, run_id, cwd, runtime, requested_at) VALUES ('lch_settings_test', NULL, 'gate_check', ?, ?, 'gh', ?)`, [gateId, `${HOME}/app`, env.clock.now()]);
      // The gate is on the lib repository and its launch runs in card b's repository: both are held.
      expect(await refusal(setRepoBase(env.ctx, key, 'lib', 'develop'))).toMatch(/deployed check/);
      expect(await refusal(setRepoBase(env.ctx, key, 'app', 'develop'))).toMatch(/deployed check/);
      // The deploy settings and the GitHub slug are read by the check too.
      expect(await refusal(setRepoDeploy(env.ctx, key, 'lib', { workflow: 'd.yml', job: 'ship' }))).toMatch(/deployed check/);
      expect(await refusal(setRepoGithub(env.ctx, key, 'app', 'owner/other'))).toMatch(/deployed check/);
      // The gate's source card can be in a third repository, so every repository of the project is held while a check runs.
      expect(await refusal(setRepoBase(env.ctx, key, 'spare', 'develop'))).toMatch(/deployed check/);
      await exec(env.ctx.pool, `UPDATE launches SET finished_at = ? WHERE id = 'lch_settings_test'`, [env.clock.now()]);
      expect(await setRepoBase(env.ctx, key, 'lib', 'develop')).toMatchObject({ changed: true });
    });
  });

  describe('deploy settings', () => {
    it('sets, changes and clears them within the schema limits, and logs each change', async () => {
      const key = await room();
      expect(await setRepoDeploy(env.ctx, key, 'app', { workflow: 'deploy.yml', job: ' ship ', step: '', note: 'by hand' })).toMatchObject({ deploy: { workflow: 'deploy.yml', job: 'ship', note: 'by hand' }, changed: true });
      expect((await reposOf(key)).find((r) => r.slug === 'app')!.deploy).toEqual({ workflow: 'deploy.yml', job: 'ship', note: 'by hand' });
      expect(await setRepoDeploy(env.ctx, key, 'app', { workflow: 'deploy.yml', job: 'ship', note: 'by hand' })).toMatchObject({ changed: false });
      expect(await setRepoDeploy(env.ctx, key, 'app', null)).toMatchObject({ deploy: null, changed: true });
      expect((await reposOf(key)).find((r) => r.slug === 'app')!.deploy).toBeUndefined();
      expect((await logOf(key)).map((l: any) => [l.field, l.repo_slug])).toEqual([['repo_deploy', 'app'], ['repo_deploy', 'app']]);
      // A deploy change reaches no Architect line and no restart.
      expect(await restartOf(key)).toBe(0);
      expect(await sends(key)).toBe(0);
      expect(await versions(key)).toBe(1);
    });

    it('refuses a workflow that is not a workflow file name, a long field, an unknown field and a secret', async () => {
      const key = await room();
      for (const workflow of ['deploy', '-deploy.yml', 'a/b.yml', '../x.yml', '']) expect(await refusal(setRepoDeploy(env.ctx, key, 'app', { workflow })), workflow).toMatch(/workflow file name/);
      expect(await refusal(setRepoDeploy(env.ctx, key, 'app', { workflow: 'deploy.yml' }))).toMatch(/needs the workflow and the job/);
      expect(await refusal(setRepoDeploy(env.ctx, key, 'app', { workflow: 'deploy.yml', job: 'x'.repeat(201) }))).toMatch(/not valid/);
      expect(await refusal(setRepoDeploy(env.ctx, key, 'app', { workflow: 'deploy.yml', extra: 1 }))).toMatch(/not valid/);
      expect(await refusal(setRepoDeploy(env.ctx, key, 'app', { workflow: 'deploy.yml', job: 'ship', note: 'key ghp_abcdefghijklmnopqrstuvwxyz0123456789' }))).toBeTruthy();
      expect(await logOf(key)).toHaveLength(0);
    });
  });

  describe('add a repository', () => {
    it('adds it with the slug made as at creation, logs it, restarts the Architect and sends one wake; a card of a later design can name it', async () => {
      const key = await room();
      const out = await addRepo(env.ctx, key, { path: `${HOME}/billing`, base: 'main', github: 'owner/billing' }, HOME);
      expect(out.repo).toEqual({ slug: 'billing', path: `${HOME}/billing`, base: 'main', github: 'owner/billing' });
      expect((await reposOf(key)).map((r) => r.slug)).toEqual(['app', 'lib', 'spare', 'billing']);
      expect(await restartOf(key)).toBe(1);
      expect(await sends(key)).toBe(1);
      expect(await versions(key)).toBe(1);
      expect(await logOf(key)).toEqual([expect.objectContaining({ field: 'repo_added', repo_slug: 'billing', before: null })]);
      // The design may now name it.
      const i = await initiativeByKey(env.ctx.pool, key);
      const rev = await tx(env.ctx, (conn) => storeRevision(conn, env.ctx, i.id, [{ op: 'update', id: 'a', set: { repo: 'billing' } }], 'Moves a to billing.'));
      expect(rev).toBeTruthy();
    });

    it('goes through checkRepoPath and the home bound, and refuses a path the project has, a bad base and a bad slug', async () => {
      const key = await room();
      expect(await refusal(addRepo(env.ctx, key, { path: '/etc/app', base: 'main' }, HOME))).toMatch(/inside the home folder/);
      expect(await refusal(addRepo(env.ctx, key, { path: `${HOME}/x/../../etc`, base: 'main' }, HOME))).toMatch(/\.\./);
      expect(await refusal(addRepo(env.ctx, key, { path: 'relative', base: 'main' }, HOME))).toMatch(/absolute/);
      expect(await refusal(addRepo(env.ctx, key, { path: `${HOME}/app/`, base: 'main' }, HOME))).toMatch(/already has a repository at that path/);
      expect(await refusal(addRepo(env.ctx, key, { path: `${HOME}/new`, base: '--x' }, HOME))).toMatch(/^The new repository: /);
      expect(await refusal(addRepo(env.ctx, key, { path: `${HOME}/new`, base: 'main', github: 'not a slug' }, HOME))).toMatch(/owner\/name/);
      expect(await refusal(addRepo(env.ctx, key, { path: `${HOME}/new`, base: 'main', slug: 'x' }, HOME))).toBeTruthy();
      expect(await logOf(key)).toHaveLength(0);
      expect(await restartOf(key)).toBe(0);
    });

    it('makes a new slug when the folder name is already a slug, and never reuses the slug of a removed repository', async () => {
      const key = await room();
      expect((await addRepo(env.ctx, key, { path: `${HOME}/other/app`, base: 'main' }, HOME)).repo.slug).toBe('app-2');
      await removeRepo(env.ctx, key, 'spare');
      expect((await addRepo(env.ctx, key, { path: `${HOME}/more/spare`, base: 'main' }, HOME)).repo.slug).toBe('spare-2');
    });
  });

  describe('remove a repository', () => {
    it('removes one nothing names, logs the repository as it was, and restarts the Architect', async () => {
      const key = await room();
      expect(await removeRepo(env.ctx, key, 'spare')).toMatchObject({ slug: 'spare', changed: true });
      expect((await reposOf(key)).map((r) => r.slug)).toEqual(['app', 'lib']);
      const log: any = (await logOf(key))[0];
      expect(log).toMatchObject({ field: 'repo_removed', repo_slug: 'spare', after: null });
      expect(log.before).toEqual({ slug: 'spare', path: `${HOME}/spare`, base: 'main' });
      expect(await restartOf(key)).toBe(1);
      expect(await sends(key)).toBe(1);
      expect(await versions(key)).toBe(1);
    });

    it('is refused while a card of the current design names the repository, as its repository or as a deployed gate repository', async () => {
      const key = await room();
      expect(await refusal(removeRepo(env.ctx, key, 'app'))).toMatch(/card a, b of the current design names it|card a/);
      expect(await refusal(removeRepo(env.ctx, key, 'lib'))).toMatch(/card b of the current design names it/);
      expect(await logOf(key)).toHaveLength(0);
    });

    it('is refused while an open job runs in it, and the last repository stays', async () => {
      const key = await room();
      await exec(env.ctx.pool, `UPDATE initiatives SET repos = ? WHERE \`key\` = ?`, [JSON.stringify([{ slug: 'app', path: `${HOME}/app`, base: 'main' }, { slug: 'spare', path: `${HOME}/spare`, base: 'main' }]), key]);
      await startJob(key, 'a');
      // Make the job's repository the one to remove: the design's card names app, so point the check at a repository with a job.
      await exec(env.ctx.pool, `UPDATE jobs SET repo_path = ? WHERE repo_path = ?`, [`${HOME}/spare`, `${HOME}/app`]);
      expect(await refusal(removeRepo(env.ctx, key, 'spare'))).toMatch(/a job of this project is running in it/);
      const solo = await room();
      await exec(env.ctx.pool, `UPDATE initiatives SET repos = ? WHERE \`key\` = ?`, [JSON.stringify([{ slug: 'app', path: `${HOME}/app`, base: 'main' }]), solo]);
      expect(await refusal(removeRepo(env.ctx, solo, 'app'))).toMatch(/at least one repository/);
    });
  });

  describe('the GitHub slug', () => {
    it('writes a log row with the value before and after, and one wake', async () => {
      const key = await room();
      await setRepoGithub(env.ctx, key, 'lib', 'owner/lib');
      expect(await logOf(key)).toEqual([expect.objectContaining({ field: 'repo_github', repo_slug: 'lib', before: null, after: 'owner/lib' })]);
      expect(await sends(key)).toBe(1);
      await setRepoGithub(env.ctx, key, 'lib', 'owner/lib');
      expect(await logOf(key)).toHaveLength(1);
    });
  });

  describe('versions and revisions', () => {
    it('no change writes a design version or makes a pending revision stale', async () => {
      const key = await room();
      const i = await initiativeByKey(env.ctx.pool, key);
      const rev = await tx(env.ctx, (conn) => storeRevision(conn, env.ctx, i.id, [{ op: 'update', id: 'a', set: { goal: 'A new goal for a.' } }], 'Changes a.'));
      await setTitle(env.ctx, key, 'Renamed');
      await setCap(env.ctx, key, 4);
      await setRepoBase(env.ctx, key, 'spare', 'trunk');
      await setRepoDeploy(env.ctx, key, 'spare', { workflow: 'd.yml', job: 'ship' });
      await addRepo(env.ctx, key, { path: `${HOME}/fresh`, base: 'main' }, HOME);
      await removeRepo(env.ctx, key, 'spare');
      expect(await versions(key)).toBe(1);
      expect((await initiativeByKey(env.ctx.pool, key)).current_version).toBe(1);
      const r = await queryOne(env.ctx.pool, 'SELECT state, base_version FROM initiative_revisions WHERE id = ?', [(rev as any).id ?? (rev as any).revision_id]);
      expect(r).toMatchObject({ state: 'pending', base_version: 1 });
      expect((await logOf(key)).map((l: any) => l.field)).toEqual(['title', 'cap', 'repo_base', 'repo_deploy', 'repo_added', 'repo_removed']);
    });
  });

  describe('a pending revision after a repository was removed', () => {
    it('cannot be confirmed when it moves a card to the removed repository, and an unrelated one still can', async () => {
      const key = await room();
      const i = await initiativeByKey(env.ctx.pool, key);
      const bad: any = await tx(env.ctx, (conn) => storeRevision(conn, env.ctx, i.id, [{ op: 'update', id: 'a', set: { repo: 'spare' } }], 'Moves a to spare.'));
      await removeRepo(env.ctx, key, 'spare');
      expect(await refusal(applyRevision(env.ctx, bad.id ?? bad.revision_id))).toMatch(/not in repos|propose it again/);
      const ok: any = await tx(env.ctx, (conn) => storeRevision(conn, env.ctx, i.id, [{ op: 'update', id: 'a', set: { goal: 'A new goal for a.' } }], 'Changes a.'));
      expect(await applyRevision(env.ctx, ok.id ?? ok.revision_id)).toMatchObject({ stale: false });
    });
  });

  describe('a cancelled project', () => {
    it('refuses every settings change with a plain reason, and works again after a restore', async () => {
      const key = await room();
      await cancelInitiative(env.ctx, key, null);
      const calls: [string, () => Promise<unknown>][] = [
        ['title', () => setTitle(env.ctx, key, 'New')],
        ['cap', () => setCap(env.ctx, key, 2)],
        ['base', () => setRepoBase(env.ctx, key, 'app', 'develop')],
        ['deploy', () => setRepoDeploy(env.ctx, key, 'app', { workflow: 'd.yml', job: 'ship' })],
        ['add', () => addRepo(env.ctx, key, { path: `${HOME}/z`, base: 'main' }, HOME)],
        ['remove', () => removeRepo(env.ctx, key, 'spare')],
        ['github', () => setRepoGithub(env.ctx, key, 'app', 'owner/other')],
      ];
      for (const [name, call] of calls) expect(await refusal(call()), name).toMatch(/is cancelled\. Restore it before you change its settings/);
      expect(await logOf(key)).toHaveLength(0);
      await restoreInitiative(env.ctx, key);
      expect(await setTitle(env.ctx, key, 'Back')).toMatchObject({ changed: true });
    });
  });

  describe('routes', () => {
    it('need the Client session: no session, an agent token and the runner key are refused, and a Client session works', async () => {
      const key = await room();
      const app = buildServer(env.ctx, { ...(await testServerKeys()), webDir: '/nonexistent' });
      const cookie = await loginCookie(app);
      const calls: [string, string, unknown][] = [
        ['PUT', `/api/initiatives/${key}/title`, { title: 'Via route' }],
        ['PUT', `/api/initiatives/${key}/cap`, { cap: 5 }],
        ['PUT', `/api/initiatives/${key}/repos/app/base`, { base: 'trunk' }],
        ['PUT', `/api/initiatives/${key}/repos/lib/deploy`, { deploy: { workflow: 'deploy.yml', job: 'ship' } }],
        ['POST', `/api/initiatives/${key}/repos`, { path: `${HOME}/viaroute`, base: 'main' }],
        ['DELETE', `/api/initiatives/${key}/repos/spare`, undefined],
      ];
      for (const [method, url, payload] of calls) {
        for (const headers of [{}, { authorization: `Bearer ${TEST_ENROLLMENT_KEY}` }, { authorization: `Bearer ${TEST_RUNNER_KEY}` }]) {
          const res = await app.inject({ method: method as 'PUT', url, headers, payload: payload as object });
          expect(res.statusCode, `${method} ${url} ${Object.keys(headers)}`).toBe(401);
        }
      }
      expect(await logOf(key)).toHaveLength(0);
      // A deploy body without the key is refused, never read as "clear".
      const noKey = await asClient(app, cookie).inject({ method: 'PUT', url: `/api/initiatives/${key}/repos/lib/deploy`, payload: {} });
      expect(noKey.statusCode).toBe(400);
      expect(noKey.json().message).toMatch(/Give the deploy settings, or null to clear them/);
      for (const [method, url, payload] of calls) {
        const res = await asClient(app, cookie).inject({ method: method as 'PUT', url, payload: payload as object });
        expect(res.statusCode, `${method} ${url} ${res.body}`).toBe(200);
      }
      expect((await logOf(key)).map((l: any) => l.field)).toEqual(['title', 'cap', 'repo_base', 'repo_deploy', 'repo_added', 'repo_removed']);
      const view = (await asClient(app, cookie).inject({ method: 'GET', url: `/api/initiatives/${key}` })).json();
      expect(view.initiative ?? view.initiative).toMatchObject({ title: 'Via route', cap: 5 });
      expect(view.settings_log).toHaveLength(6);
      // A refusal is a 4xx with a plain reason, and a cancelled project is refused by every route.
      const bad = await asClient(app, cookie).inject({ method: 'PUT', url: `/api/initiatives/${key}/cap`, payload: { cap: 11 } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().message).toMatch(/whole number from 1 to 10/);
      await cancelInitiative(env.ctx, key, null);
      for (const [method, url, payload] of calls) {
        const res = await asClient(app, cookie).inject({ method: method as 'PUT', url, payload: payload as object });
        expect(res.statusCode, `${method} ${url}`).toBe(409);
        expect(res.json().message).toMatch(/cancelled/);
      }
    });

    it('has no MCP tool for a settings change', async () => {
      const { readFileSync, readdirSync } = await import('node:fs');
      for (const f of readdirSync('src').filter((x) => /^(mcp|architect|operator).*\.ts$/.test(x))) {
        expect(readFileSync(`src/${f}`, 'utf8'), f).not.toMatch(/setRepoBase|setRepoDeploy|\baddRepo\b|\bremoveRepo\b|\bsetCap\b|\bsetTitle\b/);
      }
    });
  });
});
