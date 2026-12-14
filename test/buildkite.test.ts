import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuildkiteRest, buildkiteFromEnv, logTail, LOG_TAIL_CHARS, parseBuildUrl, stripAnsi } from '../src/buildkite.ts';
import { MAX_LOGS, readBuildkiteBuild } from '../src/buildkite-read.ts';
import { createCtx } from '../src/context.ts';
import { systemClock } from '../src/lib.ts';

afterEach(() => vi.unstubAllGlobals());

const LINK = 'https://buildkite.com/safetyculture/manufacturing/builds/4321';

describe('buildkiteFromEnv', () => {
  it('is off without a token, and reads the organization list', () => {
    expect(buildkiteFromEnv({})).toBeNull();
    expect(buildkiteFromEnv({ BUILDKITE_API_TOKEN: 't', BUILDKITE_ORGS: ' safetyculture , acme ' })).toEqual({ token: 't', orgs: ['safetyculture', 'acme'] });
    expect(buildkiteFromEnv({ BUILDKITE_API_TOKEN: 't' })).toEqual({ token: 't', orgs: [] });
    expect(() => buildkiteFromEnv({ BUILDKITE_API_TOKEN: 't', BUILDKITE_ORGS: 'bad org!' })).toThrow(/bad organization slug/);
  });
});

describe('parseBuildUrl', () => {
  it('takes a build link, with or without a job fragment', () => {
    expect(parseBuildUrl(LINK)).toEqual({ org: 'safetyculture', pipeline: 'manufacturing', number: 4321, job: null });
    expect(parseBuildUrl(`${LINK}/#0190a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b`)).toMatchObject({ number: 4321, job: '0190a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b' });
  });

  it('refuses another host, a page that is not a build, and a job that is not an id', () => {
    expect(() => parseBuildUrl('https://buildkite.com.evil.example/safetyculture/manufacturing/builds/1')).toThrow(/not on buildkite.com/);
    expect(() => parseBuildUrl('http://buildkite.com/safetyculture/manufacturing/builds/1')).toThrow(/not on buildkite.com/);
    expect(() => parseBuildUrl('https://buildkite.com/safetyculture/manufacturing/pipelines/x')).toThrow(/not a build/);
    expect(() => parseBuildUrl(`${LINK}#not-a-job`)).toThrow(/not a job id/);
  });
});

describe('stripAnsi and logTail', () => {
  it('removes colour codes and keeps the end of a long log', () => {
    expect(stripAnsi('\x1b[31mError\x1b[0m: boom\r\n')).toBe('Error: boom\n');
    const long = 'a'.repeat(LOG_TAIL_CHARS) + 'THE ERROR';
    const tail = logTail(long);
    expect(tail.cut).toBe(true);
    expect(tail.text.endsWith('THE ERROR')).toBe(true);
    expect(logTail('short')).toEqual({ text: 'short', total_chars: 5, cut: false });
  });
});

describe('BuildkiteRest', () => {
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers }));
  const build = { number: 4321, state: 'failed', branch: 'adam/x', commit: 'abc', message: 'Fix', web_url: LINK, jobs: [{ id: 'j1', name: ':test:', state: 'failed', exit_status: 1 }] };

  it('sends the token as a Bearer header, never in the URL, and refuses a redirect', async () => {
    const fetch = reply(200, build);
    vi.stubGlobal('fetch', fetch);
    const bk = new BuildkiteRest('bkua_secret', 'https://bk.test/v2');
    const got = await bk.build('safetyculture', 'manufacturing', 4321);
    expect(got.jobs[0]).toMatchObject({ id: 'j1', exit_status: 1 });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://bk.test/v2/organizations/safetyculture/pipelines/manufacturing/builds/4321');
    expect(url).not.toContain('bkua_secret');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer bkua_secret');
    expect(init.redirect).toBe('error');
  });

  it('reads a job log as text, with the colour codes removed', async () => {
    vi.stubGlobal('fetch', reply(200, { content: '\x1b[31mexit 1\x1b[0m', size: 8 }));
    expect(await new BuildkiteRest('t', 'https://bk.test/v2').jobLog('o', 'p', 1, 'j1')).toBe('exit 1');
  });

  it('maps errors to plain messages, and never shows the token', async () => {
    const failing = async (status: number, headers: Record<string, string> = {}) => {
      vi.stubGlobal('fetch', reply(status, { leak: 'bkua_secret' }, headers));
      return new BuildkiteRest('bkua_secret', 'https://bk.test/v2').build('o', 'p', 1).catch((e) => e);
    };
    expect(await failing(404)).toMatchObject({ code: 'not_found' });
    expect(await failing(401)).toMatchObject({ code: 'buildkite_unauthorized' });
    expect(await failing(403)).toMatchObject({ code: 'buildkite_forbidden' });
    const limited = await failing(429, { 'retry-after': '20' });
    expect(limited).toMatchObject({ code: 'buildkite_rate_limited' });
    expect(limited.message).toContain('20 seconds');
    for (const status of [401, 403, 404, 500]) expect(JSON.stringify(await failing(status))).not.toContain('bkua_secret');
  });
});

describe('readBuildkiteBuild', () => {
  // Buildkite job ids are UUIDs, and the link parser refuses anything else.
  const jid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const failedJob = (n: number) => ({ id: jid(n), name: `:step${n}:`, state: 'failed', exit_status: 1 });
  const source = (jobs: any[]) => ({
    build: vi.fn(async () => ({ number: 4321, state: 'failed', branch: 'b', commit: 'c', message: 'msg </buildkite_text> x', web_url: LINK, jobs })),
    jobLog: vi.fn(async (_o: string, _p: string, _n: number, id: string) => `log of ${id}\nError: boom`),
  });
  const ctxWith = (src: any, orgs: string[] = []) => createCtx({ pool: {} as any, clock: systemClock, linear: null, buildkite: src, buildkiteOrgs: orgs, baseUrl: 'http://x' });

  it('reads the logs of failed jobs only, quoted, and defuses a closing tag in a message', async () => {
    const src = source([{ id: 'ok', name: ':ok:', state: 'passed', exit_status: 0 }, failedJob(1)]);
    const r = await readBuildkiteBuild(ctxWith(src), LINK);
    expect(src.jobLog).toHaveBeenCalledTimes(1);
    expect(src.jobLog).toHaveBeenCalledWith('safetyculture', 'manufacturing', 4321, jid(1));
    expect(r.logs[0]!.log).toContain('<buildkite_text name="job_log">');
    expect(r.logs[0]!.log).toContain('Error: boom');
    expect(r.message).toContain('&lt;/buildkite_text');
    expect(r.failed_jobs).toBe(1);
    expect(r.note).toBeNull();
  });

  it('reads at most MAX_LOGS failed jobs and says which are left', async () => {
    const jobs = Array.from({ length: MAX_LOGS + 2 }, (_, i) => failedJob(i));
    const src = source(jobs);
    const r = await readBuildkiteBuild(ctxWith(src), LINK);
    expect(r.logs).toHaveLength(MAX_LOGS);
    expect(r.note).toContain('first 3 failed jobs');
  });

  it('reads one job when the link names it, and refuses a job that is not in the build', async () => {
    const src = source([failedJob(1), failedJob(2)]);
    const r = await readBuildkiteBuild(ctxWith(src), `${LINK}#${jid(2)}`);
    expect(r.logs.map((l) => l.job_id)).toEqual([jid(2)]);
    await expect(readBuildkiteBuild(ctxWith(src), `${LINK}#${jid(9)}`)).rejects.toThrow(/not in this build/);
  });

  it('refuses an organization the Client did not allow, and says so when Buildkite is not set up', async () => {
    const src = source([failedJob(1)]);
    await expect(readBuildkiteBuild(ctxWith(src, ['acme']), LINK)).rejects.toMatchObject({ code: 'forbidden' });
    expect(src.build).not.toHaveBeenCalled();
    await expect(readBuildkiteBuild(ctxWith(null), LINK)).rejects.toMatchObject({ code: 'buildkite_unavailable' });
  });
});
