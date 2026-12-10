import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ALREADY_ASKED, sendFirstMessage } from './chat.ts';
import { REPO_NAME, WORKFLOW_FILE } from './gate-check.ts';
import { wakeForSettings } from './architect-wake.ts';
import { emit } from './events.ts';
import { openProjectJobs } from './initiative-jobs.ts';
import { tx, type Ctx } from './context.ts';
import { exec, parseJson, query, queryOne, type Conn } from './db.ts';
import { checkDoc, DesignError, DOC_FORMAT, MAX_BODY, stable, type Doc } from './design.ts';
import { initiativeByKey, insertInitiative, keyTaken, RepoSchema, versionOf, type NewInitiative, type Repo } from './initiatives.ts';
import { checkBranch, checkRepoPath } from './job-requests.ts';
import { closeResearchJob, lockJob } from './jobs.ts';
import { AppError, assertNoSecrets, conflict, invalid, newId, notFound } from './lib.ts';

/**
 * New initiative from the New job form (docs/plans/initiative-room.md, card new-initiative-form, C-create and C-skeleton).
 * The Client gives a title, the repositories and a prompt; the server makes the key and the version 1 skeleton. It lives in
 * its own module because it needs checkRepoPath (job-requests.ts), which imports the initiative jobs module, and that
 * module imports initiatives.ts: importing it from initiatives.ts would close an import cycle.
 */

/** The key is the title's slug, a dash and a random suffix; the whole key must fit INITIATIVE_KEY (63 characters). */
const SUFFIX_CHARS = 6;
const KEY_SLUG_MAX = 63 - SUFFIX_CHARS - 1;
/** A repository slug is at most 40 characters (REPO_SLUG, src/design.ts). */
const REPO_SLUG_MAX = 40;
/** A random suffix collides with an existing key almost never; a bounded number of new suffixes is still enough. */
const KEY_TRIES = 5;

/** An initiative has at most this many repositories. */
const MAX_REPOS = 10;
const RepoInput = z
  .object({
    path: z.string(),
    base: z.string().max(200),
    slug: z.string().max(100).optional(),
    // Checked with REPO_NAME in reposOf, which names the repository's position and never the value.
    github: z.string().max(200).optional(),
  })
  .strict();

export const CreateSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    repos: z.array(RepoInput).min(1).max(MAX_REPOS),
    prompt: z.string().trim().min(1).max(MAX_BODY),
  })
  .strict();
export type CreateInput = z.infer<typeof CreateSchema>;

/** Lowercase, hyphens for each run of other characters, no leading or trailing hyphen. */
function titleSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** The key of a new initiative: the title's slug (or "initiative" when it has none), a dash and the suffix. */
export function initiativeKey(title: string, suffix: string): string {
  const slug = titleSlug(title).slice(0, KEY_SLUG_MAX).replace(/-+$/, '');
  return `${slug || 'initiative'}-${suffix}`;
}

/** A repository's default slug: its folder name, lowercase, other characters made hyphens. */
function folderSlug(path: string): string {
  const folder = path.split('/').pop() ?? '';
  return folder
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '') || 'repo';
}

/** The first free slug of a folder: the folder's own, then with -2, -3 and so on, all at most 40 characters. */
function freeSlug(folder: string, taken: Set<string>): string {
  const base = folderSlug(folder);
  for (let n = 1; ; n++) {
    const tail = n === 1 ? '' : `-${n}`;
    const candidate = `${base.slice(0, REPO_SLUG_MAX - tail.length).replace(/-+$/, '')}${tail}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/** The GitHub slug of a repository as stored: empty means none; anything else must be owner/name. The value is never echoed. */
export function githubOf(value: string | null | undefined, who: string): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (!REPO_NAME.test(v)) throw invalid(`${who} must be owner/name, for example acme/app.`);
  return v;
}

/** The first message to the Architect of a project from the New job form. Chosen here, never by the browser. */
export const DRAFT_TEXT_CREATE = 'Draft the design of this initiative from T-brief. Read the code of its repositories first, then propose the design as a revision: the decisions, the open decisions, the waves and the job cards.';
/** The same for a project from a research report; `source` names the report version. */
export const draftTextResearch = (source: string) =>
  `Draft the design of this initiative from ${source}. Read the whole report with read_report, then propose the design as a revision: the decisions, the open questions, the contracts, the waves and the job cards. Cite the report where it gives the reason.`;
const researchSource = (ident: string, version: number) => `version ${version} of the report of research job ${ident}`;

/** Runs one repository's checks and names its position in any refusal, never its path or its value. */
function atRepo<T>(index: number, check: () => T): T {
  try {
    return check();
  } catch (e) {
    if (e instanceof AppError) throw invalid(`Repository ${index + 1}: ${e.message}`);
    if (e instanceof z.ZodError) throw invalid(`Repository ${index + 1}: ${e.issues[0]?.path.join('.') || 'value'} is not valid.`);
    throw e;
  }
}

/**
 * The repositories of a new initiative. Each path goes through checkRepoPath (which expands ~ with the host home), then the
 * home bound when ORCH_HOST_HOME is set, then RepoSchema. Without ORCH_HOST_HOME there is no bound: checkRepoPath still
 * refuses a ~ path, and the runner checks the directory itself.
 */
export function reposOf(rows: CreateInput['repos'], home: string | undefined, alreadyTaken: Iterable<string> = []): Repo[] {
  const explicit = rows.map((r) => r.slug).filter((s): s is string => s !== undefined);
  if (new Set(explicit).size !== explicit.length) throw invalid('Two repositories have the same slug.');
  // A slug of the project (current, or removed earlier: a card of an older version may still name it) is never made again.
  const before = new Set(alreadyTaken);
  if (explicit.some((s) => before.has(s))) throw invalid('That repository slug is already used by this project.');
  const taken = new Set([...explicit, ...before]);
  const root = home?.replace(/\/+$/, '');
  return rows.map((row, index) =>
    atRepo(index, () => {
      const path = checkRepoPath(row.path, home);
      if (root !== undefined && (path === root || !path.startsWith(`${root}/`))) throw invalid('The path must be inside the home folder (ORCH_HOST_HOME).');
      const slug = row.slug ?? freeSlug(path, taken);
      return RepoSchema.parse({ slug, path, base: row.base, github: githubOf(row.github, 'The GitHub repository') });
    }),
  );
}

/** The version 1 skeleton (C-skeleton): the title and one text block that holds the prompt. No cards, gates or decisions. */
function skeletonOf(title: string, prompt: string): Doc {
  try {
    return checkDoc({ format: DOC_FORMAT, title, blocks: [{ kind: 'text', id: 'T-brief', body: prompt }] });
  } catch (e) {
    throw e instanceof DesignError ? invalid(e.message) : e;
  }
}

/**
 * Creates an empty initiative from the New job form: a key the server makes, the repositories, and version 1 with the prompt
 * as data. `home` is ORCH_HOST_HOME; it is read from the environment when the caller does not pass one.
 */
export async function createInitiative(ctx: Ctx, raw: unknown, home: string | undefined = process.env.ORCH_HOST_HOME) {
  const input = CreateSchema.parse(raw);
  assertNoSecrets(input.title, input.prompt);
  const repos = reposOf(input.repos, home);
  const doc = skeletonOf(input.title, input.prompt);
  const { key, chatId } = await tx(ctx, (conn) => insertWithKey(conn, ctx, { title: input.title, repos, doc, trigger: 'create', triggerRef: null, summary: 'Created from the New job form' }));
  // The initiative stands without the message: if it cannot be sent, the room shows the error with Retry.
  let messageError: string | null = null;
  try {
    await sendFirstMessage(ctx, chatId, DRAFT_TEXT_CREATE);
  } catch (e) {
    messageError = firstMessageError(e);
  }
  return { key, version: 1, chat_id: chatId, message_error: messageError };
}

/**
 * The error to show for a first message that was not sent. A Retry that got in first has asked the Architect already, which
 * is what the creation wanted, so it is no error (the initiative is visible to the Client before this send runs).
 */
const firstMessageError = (e: unknown) => (e instanceof Error && e.message === ALREADY_ASKED ? null : e instanceof Error ? e.message : String(e));

/**
 * Retry of the first message (POST /api/initiatives/:key/draft). The text comes from the version 1 trigger of the
 * initiative; any other initiative is refused. sendFirstMessage refuses a chat that already has a message, under the chat lock.
 */
export async function requestDraft(ctx: Ctx, key: string) {
  const i = await initiativeByKey(ctx.pool, key);
  if (!i.chat_id) throw notFound(`Chat of initiative ${key}`);
  // Once the design has moved on, the first-draft request no longer fits, and the room does not offer it.
  if (i.current_version !== 1) throw conflict('The design has moved on from its first version. Write to the Architect in the chat.');
  const v1 = await versionOf(ctx.pool, i.id, 1);
  let text: string;
  if (v1.trigger_kind === 'create') text = DRAFT_TEXT_CREATE;
  else if (v1.trigger_kind === 'research') {
    const m = /^(.+)@v(\d+)$/.exec(v1.trigger_ref ?? '');
    const job = m ? await queryOne(ctx.pool, 'SELECT linear_identifier FROM jobs WHERE id = ?', [m[1]]) : undefined;
    text = draftTextResearch(m && job ? researchSource(String(job.linear_identifier), Number(m[2])) : 'the linked research report');
  } else throw conflict('Only a project made from New job or from a report is drafted by the Architect on request.');
  return sendFirstMessage(ctx, i.chat_id, text);
}

/**
 * Inserts a new initiative at version 1 under a key made from its title. The key check runs inside the caller's
 * transaction: the write lock makes the check and the insert one step, and a deadlock retry (withTx) runs the callback
 * again with a new suffix.
 */
async function insertWithKey(conn: Conn, ctx: Ctx, a: Pick<NewInitiative, 'title' | 'repos' | 'doc' | 'trigger' | 'triggerRef' | 'summary'>) {
  const id = newId('ini');
  const chatId = newId('cht');
  for (let attempt = 0; attempt < KEY_TRIES; attempt++) {
    const key = initiativeKey(a.title, randomBytes(SUFFIX_CHARS / 2).toString('hex'));
    if (await keyTaken(conn, key)) continue;
    await insertInitiative(conn, { ...a, id, chatId, key, cap: 3, milestones_started: [], version: 1, now: ctx.clock.now() });
    return { id, key, chatId };
  }
  throw conflict('Could not find a free address for the initiative. Try again.');
}

/** Start an initiative from a version of a research report: the title, the repositories besides the report's own, a note. */
export const FromReportSchema = z
  .object({
    version: z.number().int().min(1),
    title: z.string().trim().min(1).max(300),
    repos: z.array(RepoInput).max(MAX_REPOS - 1),
    note: z.string().trim().max(4000).optional(),
  })
  .strict();

/**
 * A new initiative from a version of a research job's report (the report page's Start an initiative). In one transaction:
 * the research job's repository comes first, version 1 holds a brief that names the report with its summary and the
 * Client's note, the report is linked (so the Architect reads it with read_report and can cite it), and the research job is
 * closed, as Start implementation closes it. The report body is not copied: it can be ten times the size of a design text.
 * Then the Architect gets a first message to draft the design from the report; the Client's click is the yes for that run.
 */
export async function createInitiativeFromReport(ctx: Ctx, jobId: string, raw: unknown, home: string | undefined = process.env.ORCH_HOST_HOME) {
  const input = FromReportSchema.parse(raw);
  assertNoSecrets(input.title, input.note ?? '');
  const job = await queryOne(ctx.pool, 'SELECT id, kind, linear_identifier, title, repo_path, base_branch FROM jobs WHERE id = ?', [jobId]);
  if (!job) throw notFound(`Job ${jobId}`);
  if (job.kind !== 'research') throw conflict('Only a research job has a report to start an initiative from.');
  const report = await queryOne(ctx.pool, 'SELECT version, summary FROM job_reports WHERE job_id = ? AND version = ?', [jobId, input.version]);
  if (!report) throw notFound(`Version ${input.version} of the report of job ${jobId}`);
  const repos = reposOf([{ path: String(job.repo_path), base: String(job.base_branch) }, ...input.repos], home);
  if (new Set(repos.map((r) => r.path)).size !== repos.length) throw invalid('A repository is listed twice.');
  const source = researchSource(String(job.linear_identifier), input.version);
  const brief = [
    `This initiative starts from ${source}: ${job.title}. The report is linked to this initiative: read it with read_report.`,
    `Summary of the report:\n${report.summary}`,
    input.note ? `The Client's note:\n${input.note}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const doc = skeletonOf(input.title, brief);
  const made = await tx(ctx, async (conn) => {
    // The research job is locked first, so two clicks, or a click and Start implementation, cannot both pass.
    const locked = await lockJob(conn, jobId);
    if (locked.status !== 'report_ready') throw conflict(`Job ${jobId} is ${locked.status}. Start an initiative from a report you are reading (status report_ready).`);
    const linked = await queryOne(conn, 'SELECT i.`key` FROM initiative_reports r JOIN initiatives i ON i.id = r.initiative_id WHERE r.job_id = ?', [jobId]);
    if (linked) throw conflict(`This report is already linked to initiative ${linked.key}.`);
    const starting = await queryOne(conn, `SELECT id FROM job_requests WHERE from_job_id = ? AND status IN ('queued', 'started') AND dismissed_at IS NULL`, [jobId]);
    if (starting) throw conflict(`An implementation job is already starting from this report (request ${starting.id}). Cancel it first to start an initiative.`);
    const ini = await insertWithKey(conn, ctx, { title: input.title, repos, doc, trigger: 'research', triggerRef: `${jobId}@v${input.version}`, summary: `Created from ${source}` });
    await exec(conn, 'INSERT INTO initiative_reports (job_id, initiative_id, linked_at) VALUES (?, ?, ?)', [jobId, ini.id, ctx.clock.now()]);
    await closeResearchJob(conn, ctx, jobId, `Initiative started: ${ini.key} (${input.title}).`);
    return ini;
  });
  const text = draftTextResearch(source);
  // The initiative stands without the message: if it cannot be sent, the room opens and the Client writes to the Architect.
  let messageError: string | null = null;
  try {
    await sendFirstMessage(ctx, made.chatId, text);
  } catch (e) {
    messageError = firstMessageError(e);
  }
  return { key: made.key, version: 1, chat_id: made.chatId, message_error: messageError };
}

/**
 * Sets, changes or clears one repository's GitHub slug (PUT /api/initiatives/:key/repos/:slug/github). It writes
 * initiatives.repos only: no design version. The initiative row is locked, so two saves do not lose one another. When the
 * value changed, the Architect chat is marked to restart: the runner writes the slugs into its MCP config at the process
 * start, so the next message carries a restart mark (queueSend in src/chat-queue.ts) and the runner restarts the process after its turn, never during one.
 */
export async function setRepoGithub(ctx: Ctx, key: string, slug: string, github: string | null) {
  const next = githubOf(github, `Repository ${slug}: The GitHub repository`) ?? null;
  return tx(ctx, async (conn) => {
    const r = await queryOne(conn, 'SELECT id, status, repos, chat_id FROM initiatives WHERE `key` = ? FOR UPDATE', [key]);
    if (!r) throw notFound(`Initiative ${key}`);
    refuseInactive(r, key);
    const repos = parseJson<Repo[]>(r.repos);
    const at = repos.find((x) => x.slug === slug);
    if (!at) throw notFound(`Repository ${slug} of initiative ${key}`);
    const changed = (at.github ?? null) !== next;
    if (changed) {
      await refuseWhileChecking(conn, String(r.id), at, 'its GitHub repository');
      const before = at.github ?? null;
      if (next === null) delete at.github;
      else at.github = next;
      await saveRepos(conn, ctx, r, repos);
      await logChange(conn, ctx, String(r.id), 'repo_github', slug, before, next);
      await repoChanged(conn, ctx, r, `Repository ${slug}: the GitHub repository changed from ${before ?? 'none'} to ${next ?? 'none'}.`);
    }
    return { ok: true, slug, github: next, changed };
  });
}

// ---------------------------------------------------------------- settings of a started project (card project-settings, D14)

/** The running-card limit the Client may set. A larger imported value is shown as it is until changed (initiatives.ts, ImportSchema). */
export const CAP_MIN = 1;
export const CAP_MAX = 10;

type Locked = Record<string, unknown>;

/** Every settings change on a project that is not active (a cancelled one) is refused, with the reason a Client reads. */
function refuseInactive(r: Locked, key: string) {
  if (r.status === 'archived') throw conflict(`Initiative ${key} is cancelled. Restore it before you change its settings.`);
  if (r.status !== 'active') throw conflict(`Initiative ${key} is ${r.status}.`);
}

/** Locks the initiative row; the card start and the removal check both take this lock first, so they cannot race. */
async function lockSettings(conn: Conn, key: string): Promise<Locked> {
  const r = await queryOne(conn, 'SELECT id, `key`, title, status, repos, cap, chat_id, architect_agent_id, current_version FROM initiatives WHERE `key` = ? FOR UPDATE', [key]);
  if (!r) throw notFound(`Initiative ${key}`);
  refuseInactive(r, key);
  return r;
}

/** One append-only row of the settings log, with the value before and after. The caller is in the change's transaction. */
async function logChange(conn: Conn, ctx: Ctx, initiativeId: string, field: string, repoSlug: string | null, before: unknown, after: unknown) {
  assertNoSecrets(JSON.stringify(before ?? null), JSON.stringify(after ?? null));
  await exec(conn, 'INSERT INTO initiative_settings_log (initiative_id, field, repo_slug, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
    initiativeId,
    field,
    repoSlug,
    before === undefined ? null : JSON.stringify(before),
    after === undefined ? null : JSON.stringify(after),
    ctx.clock.now(),
  ]);
}

async function saveRepos(conn: Conn, ctx: Ctx, r: Locked, repos: Repo[]) {
  await exec(conn, 'UPDATE initiatives SET repos = ?, updated_at = ? WHERE id = ?', [JSON.stringify(repos), ctx.clock.now(), r.id]);
}

/**
 * A change of repositories reaches the Architect from its next start (the runner makes its worktrees and its MCP config then): the
 * chat is marked to restart after its turn, and one [Triglav] line says what changed. `what` is built from checked values.
 */
async function repoChanged(conn: Conn, ctx: Ctx, r: Locked, what: string) {
  if (r.chat_id) await exec(conn, 'UPDATE chats SET restart_pending = 1 WHERE id = ?', [r.chat_id]);
  await wakeForSettings(conn, ctx, String(r.id), what);
  await emit(conn, ctx, { type: 'initiative.settings_changed', actor: 'client', targets: [], payload: { initiative_id: r.id, key: r.key } });
}

/** The same repository after one field changed, checked as a whole so a refusal reads the way the creation form's does. */
function checkedRepo(repo: unknown, who: string): Repo {
  try {
    return RepoSchema.parse(repo);
  } catch (e) {
    if (e instanceof z.ZodError) throw invalid(`${who}: ${e.issues[0]?.path.join('.') || 'the value'} is not valid.`);
    throw e;
  }
}

/** A base branch git accepts (the check a job request applies), refused in the settings' own voice. */
function branchOf(raw: string, who: string): string {
  try {
    return checkBranch(raw);
  } catch (e) {
    if (e instanceof AppError) throw invalid(`${who}: ${e.message}`);
    throw e;
  }
}

/** Renames the project. The key, and so the room's address, stays; so does the design document's own title. */
export async function setTitle(ctx: Ctx, key: string, raw: string) {
  const title = raw.trim();
  if (!title) throw invalid('Give the project a title.');
  if (title.length > 300) throw invalid('The title is longer than 300 characters.');
  assertNoSecrets(title);
  return tx(ctx, async (conn) => {
    const r = await lockSettings(conn, key);
    if (r.title === title) return { ok: true, title, changed: false };
    await exec(conn, 'UPDATE initiatives SET title = ?, updated_at = ? WHERE id = ?', [title, ctx.clock.now(), r.id]);
    // The Architect's agent row shows the title as its focus (insertArchitectAgent).
    if (r.architect_agent_id) await exec(conn, 'UPDATE agents SET focus = ? WHERE id = ?', [title.slice(0, 200), r.architect_agent_id]);
    await logChange(conn, ctx, String(r.id), 'title', null, r.title, title);
    await emit(conn, ctx, { type: 'initiative.settings_changed', actor: 'client', targets: [], payload: { initiative_id: r.id, key: r.key } });
    return { ok: true, title, changed: true };
  });
}

/** Sets the limit of running cards, a whole number from CAP_MIN to CAP_MAX. */
export async function setCap(ctx: Ctx, key: string, cap: number) {
  if (!Number.isInteger(cap) || cap < CAP_MIN || cap > CAP_MAX) throw invalid(`The limit must be a whole number from ${CAP_MIN} to ${CAP_MAX}.`);
  return tx(ctx, async (conn) => {
    const r = await lockSettings(conn, key);
    const before = Number(r.cap);
    if (before === cap) return { ok: true, cap, changed: false };
    await exec(conn, 'UPDATE initiatives SET cap = ?, updated_at = ? WHERE id = ?', [cap, ctx.clock.now(), r.id]);
    await logChange(conn, ctx, String(r.id), 'cap', null, before, cap);
    await emit(conn, ctx, { type: 'initiative.settings_changed', actor: 'client', targets: [], payload: { initiative_id: r.id, key: r.key } });
    return { ok: true, cap, changed: true };
  });
}

/** The repository of the slug, from the locked row's repos. */
function repoIn(repos: Repo[], slug: string, key: string): Repo {
  const at = repos.find((x) => x.slug === slug);
  if (!at) throw notFound(`Repository ${slug} of initiative ${key}`);
  return at;
}

/**
 * Changes a repository's base branch. Refused while an open job of the project runs in the repository, or while a deployed check
 * of it is queued or running, because both read the base. A card started later gets the new base; a retry of an earlier start is
 * the request it already has and keeps that start's base.
 */
export async function setRepoBase(ctx: Ctx, key: string, slug: string, base: string) {
  return tx(ctx, async (conn) => {
    const r = await lockSettings(conn, key);
    const repos = parseJson<Repo[]>(r.repos);
    const at = repoIn(repos, slug, key);
    const next = checkedRepo({ ...at, base: branchOf(base, `Repository ${slug}`) }, `Repository ${slug}`).base;
    if (next === at.base) return { ok: true, slug, base: next, changed: false };
    const jobs = await openProjectJobs(conn, String(r.id), at.path);
    if (jobs.length) throw conflict(`A job of this project is running in repository ${slug}, so its base branch cannot change now. Change it when the job is done.`);
    await refuseWhileChecking(conn, String(r.id), at, 'its base branch');
    const before = at.base;
    at.base = next;
    await saveRepos(conn, ctx, r, repos);
    await logChange(conn, ctx, String(r.id), 'repo_base', slug, before, next);
    await repoChanged(conn, ctx, r, `Repository ${slug}: the base branch changed from ${before} to ${next}.`);
    return { ok: true, slug, base: next, changed: true };
  });
}

/** A deployed check reads the base, the deploy settings and the GitHub slug when it is picked and again when its output is judged. */
async function refuseWhileChecking(conn: Conn, initiativeId: string, repo: Repo, what: string) {
  if (await deployedCheckRunning(conn, initiativeId)) throw conflict(`A deployed check of this project is running or waiting to run, so ${what} cannot change now. Try again in a minute.`);
}

/** A deployed gate check of this project (its source card can be in another repository, so any) that is queued or running (its launch has not finished). */
async function deployedCheckRunning(conn: Conn, initiativeId: string): Promise<boolean> {
  const row = await queryOne(
    conn,
    `SELECT l.id FROM launches l JOIN initiative_gates g ON g.id = l.run_id
      WHERE l.kind = 'gate_check' AND l.finished_at IS NULL AND g.initiative_id = ? AND g.gate_key LIKE 'deployed:%' LIMIT 1`,
    [initiativeId],
  );
  return row !== undefined;
}

const DeployInput = z.object({ workflow: z.string().max(200), job: z.string().max(200).optional(), step: z.string().max(200).optional(), note: z.string().max(1000).optional() }).strict();

/** Sets, changes or clears (null) a repository's deploy settings. The workflow must be a workflow file name. */
export async function setRepoDeploy(ctx: Ctx, key: string, slug: string, raw: unknown) {
  let next: Repo['deploy'] | null = null;
  if (raw !== null) {
    const parsed = DeployInput.safeParse(raw);
    if (!parsed.success) throw invalid('The deploy settings are not valid: give a workflow and, if you like, a job, a step and a note.');
    const d = parsed.data;
    const pick = (v: string | undefined) => (v?.trim() ? v.trim() : undefined);
    next = { workflow: d.workflow.trim(), job: pick(d.job), step: pick(d.step), note: pick(d.note) };
    if (!WORKFLOW_FILE.test(next.workflow)) throw invalid('The workflow must be a workflow file name such as deploy.yml.');
    // deploySource never checks a deployed gate whose repository has no job, so settings without one would do nothing.
    if (!next.job) throw invalid('Give the job to check as well: a deployed check needs the workflow and the job.');
    assertNoSecrets(next.workflow, next.job, next.step, next.note);
    for (const k of ['job', 'step', 'note'] as const) if (next[k] === undefined) delete next[k];
  }
  return tx(ctx, async (conn) => {
    const r = await lockSettings(conn, key);
    const repos = parseJson<Repo[]>(r.repos);
    const at = repoIn(repos, slug, key);
    const before = at.deploy ?? null;
    if (stable(before) === stable(next)) return { ok: true, slug, deploy: next, changed: false };
    await refuseWhileChecking(conn, String(r.id), at, 'its deploy settings');
    if (next === null) delete at.deploy;
    else at.deploy = next;
    checkedRepo(at, `Repository ${slug}`);
    await saveRepos(conn, ctx, r, repos);
    await logChange(conn, ctx, String(r.id), 'repo_deploy', slug, before, next);
    await emit(conn, ctx, { type: 'initiative.settings_changed', actor: 'client', targets: [], payload: { initiative_id: r.id, key: r.key } });
    return { ok: true, slug, deploy: next, changed: true };
  });
}

const AddRepoSchema = z.object({ path: z.string().max(600), base: z.string().max(200), github: z.string().max(200).nullish() }).strict();

/**
 * Adds a repository: the path goes through checkRepoPath and the home bound (reposOf), the slug is made as at creation and never
 * reuses one of a current or removed repository, and a path the project already has is refused.
 */
export async function addRepo(ctx: Ctx, key: string, raw: unknown, home: string | undefined = process.env.ORCH_HOST_HOME) {
  const input = AddRepoSchema.parse(raw);
  return tx(ctx, async (conn) => {
    const r = await lockSettings(conn, key);
    const repos = parseJson<Repo[]>(r.repos);
    if (repos.length >= MAX_REPOS) throw conflict(`A project has at most ${MAX_REPOS} repositories.`);
    const removed = (await query(conn, `SELECT DISTINCT repo_slug FROM initiative_settings_log WHERE initiative_id = ? AND field = 'repo_removed'`, [r.id])).map((x) => String(x.repo_slug));
    let added: Repo;
    try {
      [added] = reposOf([{ path: input.path, base: branchOf(input.base, 'The new repository'), github: input.github ?? undefined }], home, [...repos.map((x) => x.slug), ...removed]) as [Repo];
    } catch (e) {
      // reposOf names a position; there is one row here, so say which repository it means.
      if (e instanceof AppError) throw invalid(e.message.replace(/^Repository 1: /, 'The new repository: '));
      throw e;
    }
    if (repos.some((x) => x.path === added.path)) throw conflict('This project already has a repository at that path.');
    repos.push(added);
    await saveRepos(conn, ctx, r, repos);
    await logChange(conn, ctx, String(r.id), 'repo_added', added.slug, null, added);
    await repoChanged(conn, ctx, r, `Repository ${added.slug} was added (path ${added.path}, base ${added.base}).`);
    return { ok: true, repo: added, changed: true };
  });
}

/**
 * Removes a repository, only when no card of the current design names it (as its repository or as a deployed gate's) and no open
 * job of the project runs in it. Its Architect worktree stays on disk and is not used from the Architect's next start.
 */
export async function removeRepo(ctx: Ctx, key: string, slug: string) {
  return tx(ctx, async (conn) => {
    const r = await lockSettings(conn, key);
    const repos = parseJson<Repo[]>(r.repos);
    const at = repoIn(repos, slug, key);
    if (repos.length === 1) throw conflict('A project needs at least one repository, so the last one cannot be removed.');
    const v = await versionOf(conn, String(r.id), Number(r.current_version));
    const names = v.doc.blocks.filter((b) => b.kind === 'card' && (b.repo === slug || b.gates.some((g) => g.kind === 'deployed' && g.repo === slug))).map((b) => b.id);
    if (names.length) throw conflict(`Repository ${slug} cannot be removed: card ${names.slice(0, 5).join(', ')}${names.length > 5 ? ' and others' : ''} of the current design names it. Ask the Architect to change the design first.`);
    if ((await openProjectJobs(conn, String(r.id), at.path)).length) throw conflict(`Repository ${slug} cannot be removed: a job of this project is running in it.`);
    await saveRepos(conn, ctx, r, repos.filter((x) => x.slug !== slug));
    await logChange(conn, ctx, String(r.id), 'repo_removed', slug, at, null);
    await repoChanged(conn, ctx, r, `Repository ${slug} was removed.`);
    return { ok: true, slug, changed: true };
  });
}
