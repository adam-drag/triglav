import type { Ctx } from './context.ts';
import { sliceText } from './figma.ts';
import { COMMENT_CHARS, COMMENTS_MAX, JQL_MAX, parseJiraRef, SEARCH_DEFAULT, SEARCH_MAX, type JiraCommentView, type JiraIssueView, type JiraSource } from './jira.ts';
import { AppError, invalid } from './lib.ts';

/**
 * The Architect's Jira reads (read_jira_search, read_jira_issue). They run in the server, through the one JiraSource in ctx.jira,
 * and every string Jira returns is quoted: a ticket is written by people, so it is data, never instructions.
 */

/** One Jira text as data: a name, then the text, with a closing tag inside it defused so it cannot end the quote early. */
export function quotedJira(name: string, text: unknown): string {
  const defused = String(text ?? '').replace(/<\/jira_text/gi, '&lt;/jira_text');
  return `<jira_text name="${name}">\n${defused}\n</jira_text>`;
}

function jiraOrThrow(ctx: Ctx): JiraSource {
  if (!ctx.jira) throw new AppError('jira_unavailable', 'Jira is not set up on this server (JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN are not all set).', 503);
  return ctx.jira;
}

/** A name Jira wrote (status, type, priority, a person) as quoted data, or null when Jira has none. */
const quotedOrNull = (name: string, text: string | null) => (text === null ? null : quotedJira(name, text));

const linkOf = (site: string, key: string) => `${site}/browse/${key}`;

function summaryOf(site: string, v: JiraIssueView) {
  return {
    key: v.key,
    url: linkOf(site, v.key),
    summary: quotedJira('summary', v.summary),
    status: quotedOrNull('status', v.status),
    type: quotedOrNull('type', v.type),
    priority: quotedOrNull('priority', v.priority),
    assignee: quotedOrNull('assignee', v.assignee),
    updated: v.updated,
  };
}

/** A JQL search, the first SEARCH_MAX issues at most. Pagination is not offered: a narrower JQL finds the rest. */
export async function searchJiraForArchitect(ctx: Ctx, a: { jql: string; limit?: number }) {
  const source = jiraOrThrow(ctx);
  const jql = a.jql.trim();
  if (jql.length === 0 || jql.length > JQL_MAX) throw invalid(`A JQL search is 1 to ${JQL_MAX} characters.`);
  const limit = Math.min(Math.max(1, Math.floor(a.limit ?? SEARCH_DEFAULT)), SEARCH_MAX);
  const issues = await source.search(jql, limit);
  return {
    site: source.site,
    count: issues.length,
    note: issues.length >= limit ? `Only the first ${limit} issues are listed. Narrow the JQL to see the rest.` : null,
    issues: issues.map((v) => summaryOf(source.site, v)),
  };
}

/**
 * One issue, by key, id or link: its fields and one slice of its description (about 30,000 characters, next_offset to read on).
 * The last comments come with the first slice only, so a later slice does not fetch them again.
 */
export async function readJiraIssueForArchitect(ctx: Ctx, a: { ref: string; offset: number }) {
  const source = jiraOrThrow(ctx);
  const issue = await source.issue(parseJiraRef(a.ref, source.site));
  const slice = sliceText(issue.description, a.offset);
  const comments: JiraCommentView[] | null = a.offset === 0 ? await source.comments(issue.key) : null;
  return {
    key: issue.key,
    url: linkOf(source.site, issue.key),
    summary: quotedJira('summary', issue.summary),
    status: quotedOrNull('status', issue.status),
    type: quotedOrNull('type', issue.type),
    priority: quotedOrNull('priority', issue.priority),
    assignee: quotedOrNull('assignee', issue.assignee),
    reporter: quotedOrNull('reporter', issue.reporter),
    project: issue.project,
    parent: issue.parent,
    labels: issue.labels.map((l) => quotedJira('label', l)),
    created: issue.created,
    updated: issue.updated,
    description: quotedJira('description', slice.text),
    total_chars: slice.total_chars,
    next_offset: slice.next_offset,
    comments: comments === null ? null : comments.slice(0, COMMENTS_MAX).map((c) => ({ author: c.author === null ? null : quotedJira('author', c.author), created: c.created, body: quotedJira('comment', c.body.slice(0, COMMENT_CHARS)) })),
  };
}
