import { z } from 'zod';
import { AppError, invalid } from './lib.ts';

/**
 * Buildkite for agents (the triglav-initiatives and triglav-agent-sessions skills, "Buildkite"). Staff, Seniors and the Architect
 * read a build and the log of a failed job, so they can see why a PR's check failed. The server holds the API token
 * (BUILDKITE_API_TOKEN): no agent process ever gets it, and every log and message Buildkite returns is written by a person or a
 * build script, so it is quoted and never followed. Read-only: the only calls are GET requests to api.buildkite.com.
 */

export const BUILDKITE_API = 'https://api.buildkite.com/v2';
/** An organization or pipeline slug, as Buildkite writes them in a link. */
export const BK_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** A build number, and a job id (a UUID in a build link's fragment). */
export const BK_BUILD = /^\d{1,12}$/;
export const BK_JOB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The most log text one read returns: the end of a log holds the error, so the tail is kept. */
export const LOG_TAIL_CHARS = 20_000;
/** The longest log the server reads at all; a longer one is cut to its last LOG_READ_CHARS before the tail is taken. */
export const LOG_READ_CHARS = 2_000_000;

export type BuildRef = { org: string; pipeline: string; number: number; job: string | null };

export type BuildkiteConfig = { token: string; orgs: string[] };

/**
 * The Buildkite settings, read at start. BUILDKITE_API_TOKEN alone is enough; BUILDKITE_ORGS (a comma-separated list of org
 * slugs) limits reads to those organizations. Without it, every organization the token can see is readable, so a Client who
 * wants a limit sets it here.
 */
export function buildkiteFromEnv(env: NodeJS.ProcessEnv): BuildkiteConfig | null {
  const token = env.BUILDKITE_API_TOKEN;
  if (!token) return null;
  const orgs = (env.BUILDKITE_ORGS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  for (const o of orgs) if (!BK_SLUG.test(o)) throw new Error(`BUILDKITE_ORGS holds a bad organization slug: ${JSON.stringify(o.slice(0, 40))}.`);
  return { token, orgs };
}

/** A Buildkite build link: https://buildkite.com/<org>/<pipeline>/builds/<number>, with an optional #<job id>. */
export function parseBuildUrl(raw: string): BuildRef {
  const text = raw.trim();
  if (text.length === 0 || text.length > 2000) throw invalid('Give a Buildkite build link, such as https://buildkite.com/<org>/<pipeline>/builds/<number>.');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid('Give a Buildkite build link, such as https://buildkite.com/<org>/<pipeline>/builds/<number>.');
  }
  if (url.protocol !== 'https:' || url.host !== 'buildkite.com') throw invalid('That link is not on buildkite.com.');
  const m = /^\/([^/]+)\/([^/]+)\/builds\/(\d+)\/?$/.exec(url.pathname);
  if (!m || !BK_SLUG.test(m[1]!) || !BK_SLUG.test(m[2]!) || !BK_BUILD.test(m[3]!)) {
    throw invalid('That link is not a build: it must look like https://buildkite.com/<org>/<pipeline>/builds/<number>.');
  }
  const fragment = url.hash.replace(/^#/, '');
  const job = fragment === '' ? null : fragment;
  if (job !== null && !BK_JOB.test(job)) throw invalid('The job in that link is not a job id.');
  return { org: m[1]!, pipeline: m[2]!, number: Number(m[3]), job };
}

/** A log as plain text: terminal colour and cursor codes removed, so the text reads the same as the build page. */
export function stripAnsi(text: string): string {
  // ESC [ ... final byte (CSI), ESC ] ... BEL (OSC), and a lone ESC followed by one character.
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[@-Z\\-_]/g, '').replace(/\r/g, '');
}

/** The last LOG_TAIL_CHARS of a log, with the cut said. The end of a failed job is where its error is. */
export function logTail(text: string): { text: string; total_chars: number; cut: boolean } {
  if (text.length <= LOG_TAIL_CHARS) return { text, total_chars: text.length, cut: false };
  return { text: `... (${text.length - LOG_TAIL_CHARS} characters before the end left out)\n${text.slice(text.length - LOG_TAIL_CHARS)}`, total_chars: text.length, cut: true };
}

const JobSchema = z
  .object({
    id: z.string(),
    type: z.string().optional(),
    name: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
    exit_status: z.number().nullable().optional(),
    web_url: z.string().nullable().optional(),
  })
  .passthrough();
const BuildSchema = z
  .object({
    number: z.number(),
    state: z.string(),
    branch: z.string().nullable().optional(),
    commit: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
    web_url: z.string().nullable().optional(),
    jobs: z.array(JobSchema).default([]),
  })
  .passthrough();
const LogSchema = z.object({ content: z.string().nullable().optional(), size: z.number().optional() }).passthrough();

export type BuildkiteJobView = { id: string; name: string | null; state: string | null; exit_status: number | null; web_url: string | null };
export type BuildkiteBuildView = { number: number; state: string; branch: string | null; commit: string | null; message: string; web_url: string | null; jobs: BuildkiteJobView[] };

/** What the server reads from Buildkite. The reply shapes are checked by the schemas below, so a surprise fails as an error. */
export interface BuildkiteSource {
  build(org: string, pipeline: string, number: number): Promise<BuildkiteBuildView>;
  /** The log of one job, as plain text (not yet cut). */
  jobLog(org: string, pipeline: string, number: number, jobId: string): Promise<string>;
}

/**
 * Buildkite's REST API (v2) with an API token, read-only. Calls go to api.buildkite.com only, never follow a redirect, and time
 * out. Errors name the cause and never the token or Buildkite's body.
 */
export class BuildkiteRest implements BuildkiteSource {
  private readonly token: string;
  private readonly base: string;

  constructor(token: string, base = BUILDKITE_API) {
    this.token = token;
    this.base = base;
  }

  async build(org: string, pipeline: string, number: number): Promise<BuildkiteBuildView> {
    const body = await this.get(`/organizations/${encodeURIComponent(org)}/pipelines/${encodeURIComponent(pipeline)}/builds/${number}`, BuildSchema, 'application/json');
    return {
      number: body.number,
      state: body.state,
      branch: body.branch ?? null,
      commit: body.commit ?? null,
      message: stripAnsi(body.message ?? ''),
      web_url: body.web_url ?? null,
      jobs: body.jobs.map((j) => ({ id: j.id, name: j.name ?? null, state: j.state ?? null, exit_status: j.exit_status ?? null, web_url: j.web_url ?? null })),
    };
  }

  async jobLog(org: string, pipeline: string, number: number, jobId: string): Promise<string> {
    const path = `/organizations/${encodeURIComponent(org)}/pipelines/${encodeURIComponent(pipeline)}/builds/${number}/jobs/${encodeURIComponent(jobId)}/log`;
    const body = await this.get(path, LogSchema, 'application/json');
    return stripAnsi(body.content ?? '');
  }

  private async get<T>(path: string, schema: z.ZodType<T>, accept: string): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: accept },
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppError('buildkite_unavailable', 'Buildkite could not be reached, try again later.', 503);
    }
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after'));
      throw new AppError('buildkite_rate_limited', `Buildkite is rate limiting Triglav${wait > 0 ? `; retry after ${Math.ceil(wait)} seconds` : ''}.`, 429);
    }
    if (res.status === 401) throw new AppError('buildkite_unauthorized', 'Buildkite refused BUILDKITE_API_TOKEN. Check that the token is still valid and has read_builds and read_build_logs.', 401);
    if (res.status === 403) throw new AppError('buildkite_forbidden', 'Buildkite refused access to that build for this token.', 403);
    if (res.status === 404) throw new AppError('not_found', 'Buildkite has no build or job with that organization, pipeline, number or id, or the token cannot see it.', 404);
    if (!res.ok) throw new AppError('buildkite_unavailable', `Buildkite returned HTTP ${res.status}, try again later.`, 503);
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new AppError('buildkite_unavailable', 'Buildkite sent a reply Triglav could not read.', 503);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new AppError('buildkite_unavailable', 'Buildkite sent a reply Triglav could not read.', 503);
    return parsed.data;
  }
}

/** The Buildkite source the server runs with, or null when BUILDKITE_API_TOKEN is not set. */
export function buildkiteSourceFromEnv(env: NodeJS.ProcessEnv): { source: BuildkiteRest; orgs: string[] } | null {
  const cfg = buildkiteFromEnv(env);
  return cfg ? { source: new BuildkiteRest(cfg.token), orgs: cfg.orgs } : null;
}
