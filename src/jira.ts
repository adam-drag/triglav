import { z } from 'zod';
import { AppError, invalid } from './lib.ts';

/**
 * Jira for initiatives (the triglav-initiatives skill, "Jira"). The Architect searches Jira with JQL and opens a ticket by its
 * key, its numeric id or its link on the Client's Jira site. The server holds the account (JIRA_EMAIL and JIRA_API_TOKEN, an
 * Atlassian API token): no agent process ever gets it, and the text Jira returns is written by people, so it is quoted and
 * never followed. Read-only: the only calls are GET requests to the one site in JIRA_SITE.
 */

/** A Jira issue key, such as ENG-123 (the project key, then the number). */
export const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,29}-\d{1,9}$/;
/** A numeric issue id, as Jira's API uses it internally. */
export const JIRA_ID = /^\d{1,20}$/;
/** The longest JQL a search accepts, in characters. */
export const JQL_MAX = 500;
/** The most issues one search returns, and the default. */
export const SEARCH_MAX = 50;
export const SEARCH_DEFAULT = 20;
/** The most recent comments read with an issue (on its first slice), and the cut of each one's text. */
export const COMMENTS_MAX = 20;
export const COMMENT_CHARS = 4000;

export type JiraRef = { key: string } | { id: string };

export type JiraIssueView = {
  id: string;
  key: string;
  summary: string;
  status: string | null;
  type: string | null;
  priority: string | null;
  assignee: string | null;
  reporter: string | null;
  project: string | null;
  parent: string | null;
  labels: string[];
  created: string | null;
  updated: string | null;
  /** The description as plain text, from Jira's document format. */
  description: string;
};

export type JiraCommentView = { author: string | null; created: string | null; body: string };

/** What the server reads from Jira. The reply shapes are checked by the schemas below, so a surprise fails as an error. */
export interface JiraSource {
  /** The site the account reads, as an https origin. */
  readonly site: string;
  search(jql: string, limit: number): Promise<JiraIssueView[]>;
  issue(ref: JiraRef): Promise<JiraIssueView>;
  comments(key: string): Promise<JiraCommentView[]>;
}

/** The three settings, read at start. None set means Jira is off; some set means a half-set config, which stops the server. */
export function jiraSiteFromEnv(env: NodeJS.ProcessEnv): { site: string; email: string; token: string } | null {
  const names = ['JIRA_SITE', 'JIRA_EMAIL', 'JIRA_API_TOKEN'] as const;
  const set = names.filter((n) => env[n]);
  if (set.length === 0) return null;
  const missing = names.filter((n) => !env[n]);
  if (missing.length) throw new Error(`Jira needs JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN together (missing: ${missing.join(', ')}).`);
  let url: URL;
  try {
    url = new URL(env.JIRA_SITE!);
  } catch {
    throw new Error('JIRA_SITE must be an https address, such as https://example.atlassian.net.');
  }
  if (url.protocol !== 'https:' || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new Error('JIRA_SITE must be an https origin with no path, such as https://example.atlassian.net.');
  }
  if (!env.JIRA_EMAIL!.includes('@')) throw new Error('JIRA_EMAIL must be the email address of the Atlassian account.');
  return { site: url.origin, email: env.JIRA_EMAIL!, token: env.JIRA_API_TOKEN! };
}

/**
 * A Jira reference the Architect gave: an issue key (case is ignored), a numeric id, or a link on the site. A link to another
 * host is refused, so the token is only ever sent to the Client's site.
 */
export function parseJiraRef(raw: string, site: string): JiraRef {
  const text = raw.trim();
  if (text.length === 0 || text.length > 2000) throw invalid('Give a Jira issue key (such as ENG-123), a numeric issue id, or the link to the ticket.');
  const upper = text.toUpperCase();
  if (JIRA_KEY.test(upper)) return { key: upper };
  if (JIRA_ID.test(text)) return { id: text };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid('Give a Jira issue key (such as ENG-123), a numeric issue id, or the link to the ticket.');
  }
  const host = new URL(site).host;
  if (url.protocol !== 'https:' || url.host !== host) throw invalid(`That link is not on your Jira site (${host}).`);
  const fromPath = /\/(?:browse|issues)\/([A-Za-z][A-Za-z0-9_]*-\d+)(?:\/|$)/.exec(url.pathname)?.[1];
  const found = (fromPath ?? url.searchParams.get('selectedIssue') ?? '').toUpperCase();
  if (!JIRA_KEY.test(found)) throw invalid('That Jira link names no issue key.');
  return { key: found };
}

type AdfNode = { type?: string; text?: string; content?: AdfNode[]; attrs?: Record<string, unknown> };

/**
 * Jira's rich text (Atlassian Document Format) as plain text: paragraphs and list items on their own lines, mentions and links
 * as their text. A node kind it does not know keeps its children's text, so nothing is dropped silently.
 */
export function adfText(node: unknown, depth = 0): string {
  if (!node || typeof node !== 'object' || depth > 60) return '';
  const n = node as AdfNode;
  const kids = () => (n.content ?? []).map((c) => adfText(c, depth + 1)).join('');
  switch (n.type) {
    case 'text':
      return n.text ?? '';
    case 'hardBreak':
      return '\n';
    case 'mention':
      return String(n.attrs?.text ?? '');
    case 'emoji':
      return String(n.attrs?.text ?? n.attrs?.shortName ?? '');
    case 'inlineCard':
      return String(n.attrs?.url ?? '');
    case 'blockCard':
      return `${String(n.attrs?.url ?? '')}\n`;
    case 'listItem':
      return `- ${kids().trim()}\n`;
    case 'rule':
      return '\n';
    case 'tableCell':
    case 'tableHeader':
      return `${kids().trim()} | `;
    case 'tableRow':
      return `${kids()}\n`;
    case 'paragraph':
    case 'heading':
    case 'blockquote':
    case 'codeBlock':
    case 'panel':
      return `${kids()}\n`;
    default:
      return kids();
  }
}

const Named = z.object({ name: z.string() }).passthrough().nullable().optional();
const Person = z.object({ displayName: z.string().optional() }).passthrough().nullable().optional();
const IssueSchema = z
  .object({
    id: z.string(),
    key: z.string(),
    fields: z
      .object({
        summary: z.string().nullable().optional(),
        description: z.unknown().optional(),
        status: Named,
        issuetype: Named,
        priority: Named,
        assignee: Person,
        reporter: Person,
        project: z.object({ key: z.string() }).passthrough().nullable().optional(),
        parent: z.object({ key: z.string() }).passthrough().nullable().optional(),
        labels: z.array(z.string()).optional(),
        created: z.string().nullable().optional(),
        updated: z.string().nullable().optional(),
      })
      .passthrough(),
  })
  .passthrough();
const SearchSchema = z.object({ issues: z.array(IssueSchema) }).passthrough();
const CommentsSchema = z
  .object({
    comments: z.array(z.object({ author: Person, created: z.string().optional(), body: z.unknown().optional() }).passthrough()),
  })
  .passthrough();

const SEARCH_FIELDS = 'summary,status,issuetype,priority,assignee,updated';
const ISSUE_FIELDS = 'summary,description,status,issuetype,priority,assignee,reporter,project,parent,labels,created,updated';

export function viewOf(r: z.infer<typeof IssueSchema>): JiraIssueView {
  const f = r.fields;
  return {
    id: r.id,
    key: r.key,
    summary: f.summary ?? '',
    status: f.status?.name ?? null,
    type: f.issuetype?.name ?? null,
    priority: f.priority?.name ?? null,
    assignee: f.assignee?.displayName ?? null,
    reporter: f.reporter?.displayName ?? null,
    project: f.project?.key ?? null,
    parent: f.parent?.key ?? null,
    labels: f.labels ?? [],
    created: f.created ?? null,
    updated: f.updated ?? null,
    description: adfText(f.description ?? null).replace(/\n{3,}/g, '\n\n').trim(),
  };
}

/**
 * Jira's REST API (v3) with an API token, read-only. Calls go to the one site, never follow a redirect, and time out. Errors
 * name the cause and never the token or Jira's body (Jira's error messages for a bad search are the one exception, cut short).
 */
export class JiraRest implements JiraSource {
  readonly site: string;
  private readonly auth: string;

  constructor(site: string, email: string, token: string) {
    this.site = site;
    this.auth = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
  }

  async search(jql: string, limit: number): Promise<JiraIssueView[]> {
    const q = new URLSearchParams({ jql, maxResults: String(limit), fields: SEARCH_FIELDS });
    const body = await this.get(`/rest/api/3/search/jql?${q}`, SearchSchema, 'jql');
    return body.issues.map(viewOf);
  }

  async issue(ref: JiraRef): Promise<JiraIssueView> {
    const id = 'key' in ref ? ref.key : ref.id;
    const q = new URLSearchParams({ fields: ISSUE_FIELDS });
    return viewOf(await this.get(`/rest/api/3/issue/${encodeURIComponent(id)}?${q}`, IssueSchema));
  }

  async comments(key: string): Promise<JiraCommentView[]> {
    const q = new URLSearchParams({ orderBy: '-created', maxResults: String(COMMENTS_MAX) });
    const body = await this.get(`/rest/api/3/issue/${encodeURIComponent(key)}/comment?${q}`, CommentsSchema);
    return body.comments.map((c) => ({ author: c.author?.displayName ?? null, created: c.created ?? null, body: adfText(c.body ?? null).replace(/\n{3,}/g, '\n\n').trim() }));
  }

  private async get<T>(path: string, schema: z.ZodType<T>, mode: 'jql' | 'item' = 'item'): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.site}${path}`, {
        headers: { Authorization: this.auth, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppError('jira_unavailable', 'Jira could not be reached, try again later.', 503);
    }
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after'));
      throw new AppError('jira_rate_limited', `Jira is rate limiting Triglav${wait > 0 ? `; retry after ${Math.ceil(wait)} seconds` : ''}.`, 429);
    }
    if (res.status === 401) throw new AppError('jira_unauthorized', 'Jira refused the account in JIRA_EMAIL and JIRA_API_TOKEN. Check that the token is still valid.', 401);
    if (res.status === 403) throw new AppError('jira_forbidden', 'Jira refused access to that item for this account.', 403);
    if (res.status === 404) throw new AppError('not_found', 'Jira has no issue with that key or id, or the account cannot see it.', 404);
    if (res.status === 400 && mode === 'jql') {
      const detail = await errorMessages(res);
      throw invalid(`Jira rejected the search${detail ? `: ${detail}` : ' (check the JQL)'}.`);
    }
    if (!res.ok) throw new AppError('jira_unavailable', `Jira returned HTTP ${res.status}, try again later.`, 503);
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new AppError('jira_unavailable', 'Jira sent a reply Triglav could not read.', 503);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new AppError('jira_unavailable', 'Jira sent a reply Triglav could not read.', 503);
    return parsed.data;
  }
}

/** Jira's own error messages for a bad search, cut short. They describe the query, never the account. */
async function errorMessages(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { errorMessages?: unknown };
    const list = Array.isArray(body.errorMessages) ? body.errorMessages.filter((m): m is string => typeof m === 'string') : [];
    return list.join('; ').slice(0, 300);
  } catch {
    return '';
  }
}

/** The Jira source the server runs with, or null when the three settings are not set. */
export function jiraFromEnv(env: NodeJS.ProcessEnv): JiraRest | null {
  const cfg = jiraSiteFromEnv(env);
  return cfg ? new JiraRest(cfg.site, cfg.email, cfg.token) : null;
}
