/**
 * Host runner: carries out the launches the Client clicks in the dashboard.
 *
 * Triglav runs in Docker and cannot start processes on this machine, so this small loop runs on the host,
 * asks Triglav for the next launch and starts it. It never runs a command string from the server: it builds
 * the command shape for each runtime itself (`claude --bg --resume`, `claude --bg` or `codex exec` for a new Staff, or `codex exec resume`), after checking every field.
 *
 *   node scripts/runner.ts            # reads ORCH_RUNNER_KEY from .env, Triglav at http://127.0.0.1:7400
 *
 * It also reads ORCH_ENROLLMENT_KEY from .env, for one purpose: the MCP config file of a Claude research run (see research-run.ts)
 * and of the read-only Staff of a research job (see documentPaths). That key never goes into a child's environment, arguments or log. Only the runner key is used to talk to Triglav's runner API.
 */
import { execFile, spawn } from 'node:child_process';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statfsSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { streamReader } from './claude-stream.ts';
import { busyReport, busyReporter, lineageOf, liveForkIds, liveForksOf, runningFork } from './forks.ts';
import { DEFAULT_ORCH_URL, loopbackBase, loopbackFetch } from './loopback.ts';
import { OperatorChats } from './operator.ts';
import { cleanStalePrivateDirs, type PrivateFile, removeAllPrivateFiles, writePrivateFile } from './private-file.ts';
import { repositoryRules } from './review-rules.ts';
import { baseChecks, claudeReviewArgs, codexKeepLine, codexReviewArgs, diffForSeat, handWrittenSizeOf, reviewSchemaJson, reviewerReport, reviewPrompt, runReviewer, SHA, structureLimitsAt, worktreeDiff } from './code-review-run.ts';
import { structureSection } from '../src/structure.ts';
import { claudeResearchArgs, codexMcpDisableArgs, exitTail, LOG_MAX, logLine, RESEARCH_KILL_MS, researchMcpConfig } from './research-run.ts';
import { personaFolder, type ResearchTree, prepareTrees, studyBlock, sweepTrees } from './research-trees.ts';
import { claudeStaffArgs, documentStaffSettings, reportsFolderNote } from '../src/claude-args.ts';
import { codexRoleArgs } from '../src/codex-args.ts';
import { callTimeoutMs, deployCompareArgs, deployRunListArgs, deployRunViewArgs, parseRunList, prBodyArgs, prViewArgs, readCompare, readRunView } from '../src/gate-check.ts';
import { prQueueArgs, threadsArgs } from '../src/pr-queue-facts.ts';
import { STAFF_CLAUDE_SETTINGS } from '../src/staff-settings.ts';
import { detectRuntimes } from './runtimes.ts';
import { checkLaunchId, type DocumentLaunch, documentMcpConfig, fireworksClaudeEnv, MODEL as SAFE_MODEL, REQUEST_ID, runCodexStaffStart, runStaffStart, staffStartEnv } from './staff-start.ts';
import { reapWorktree } from './worktree-reap.ts';

// The key goes to this URL, so it must be a loopback one. Checked before anything else.
let base: string;
try {
  base = loopbackBase(process.env.ORCH_URL ?? DEFAULT_ORCH_URL);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const key = process.env.ORCH_RUNNER_KEY ?? envFile().ORCH_RUNNER_KEY;
if (!key) {
  console.error('ORCH_RUNNER_KEY is not set and not found in .env. It is not the agents\' ORCH_ENROLLMENT_KEY: see .env.example.');
  process.exit(1);
}

// Config files that hold a bearer token are removed when the runner ends (a restart sends SIGTERM), and the ones a runner
// that was killed left behind are removed now.
process.on('exit', removeAllPrivateFiles);
// The Operator processes are stopped first, so their tokens are revoked; a second signal ends the runner at once.
let shutdown: () => Promise<void> = async () => {};
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => void shutdown().finally(() => process.exit(0)));
cleanStalePrivateDirs();

// ORCH_RUNNER_POLL_MS is for tests: how long to wait between two polls for a launch.
const POLL_MS = Number(process.env.ORCH_RUNNER_POLL_MS) || 5000;

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOME = realpathSync(homedir());

function envFile(): Record<string, string> {
  try {
    const text = readFileSync(join(import.meta.dirname, '..', '.env'), 'utf8');
    return Object.fromEntries(
      text.split('\n').flatMap((l) => {
        const m = /^\s*([A-Z0-9_]+)=(.*)$/.exec(l);
        return m ? [[m[1], m[2].trim()]] : [];
      }),
    );
  } catch {
    return {};
  }
}

async function call(path: string, body: unknown) {
  const res = await loopbackFetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 10_000,
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

/** The directory must be an existing directory inside the home directory, after resolving symlinks. */
function checkedCwd(cwd: string): string {
  const real = realpathSync(cwd);
  if (!(real === HOME || real.startsWith(HOME + '/'))) throw new Error(`cwd ${cwd} is outside ${HOME}`);
  if (!statSync(real).isDirectory()) throw new Error(`cwd ${cwd} is not a directory`);
  return real;
}

// A value must start with a letter or digit, so it can never be read as an option.
const MODEL = SAFE_MODEL;
const EFFORT = /^[a-z]{1,20}$/;
const LOGS = join(HOME, '.local', 'state', 'triglav');

type Launch = { id: string; kind: string; pr_number?: number; repo_slug?: string; sha?: string; path?: string; base_sha?: string; head_sha?: string; base_branch?: string | null; expect_merge_base?: boolean; expect_ancestor?: boolean; answers_resolved?: boolean; seat?: string; lens?: string | null; runtime: string; session_id?: string; request_id?: string; cwd: string; prompt: string; model?: string | null; effort?: string | null; role?: string | null; access?: string | null; web?: boolean | null; report_key?: string | null; check?: string; workflow?: string; base?: string; job?: string; step?: string | null; merge_sha?: string; same_repo?: boolean; persona?: string | null; trees?: ResearchTree[] };

function resume(l: Launch): Promise<string> {
  // A new Staff for a job request: the command and the prompt are built in staff-start.ts from the validated request id.
  if (l.kind === 'staff_start') return startStaff(l);
  if (l.kind === 'staff_replace') return replaceStaff(l);
  if (l.kind === 'switch') return switchStaff(l);
  if (l.kind === 'code_review') return codeReviewRun(l, checkedCwd(l.cwd));
  if (l.kind === 'reap_session') return reapSession(l);
  // A finished job's worktree: removed only when nothing in it is uncommitted or unpushed (worktree-reap.ts).
  if (l.kind === 'reap_worktree') return reapWorktree(l.cwd, HOME, staffStartEnv(process.env));
  // A merged or deployed check of an initiative gate (docs/plans/initiative-room.md): fixed gh argv, no shell, its JSON posted back.
  if (l.kind === 'gate_check') return l.check === 'deployed' ? deployedCheck(l) : gateCheck(l);
  // The body of a merged PR for the Architect (src/architect-wake.ts): a fixed `gh pr view`, no shell, its JSON posted back.
  if (l.kind === 'pr_read') return prRead(l);
  // One open PR of an initiative's queue: the fixed `gh pr view` of prQueueArgs (src/pr-queue-facts.ts), its JSON posted back.
  if (l.kind === 'pr_queue') return prQueue(l);
  // A cited line of an Architect answer: `git show <sha>:<path>` in the repository, no shell (src/architect-answers.ts).
  if (l.kind === 'quote_check') return quoteCheck(l);
  if (l.kind === 'senior_start') return seniorStart(l);
  if (l.kind !== 'resume' && l.kind !== 'research_run') return Promise.reject(new Error(`unknown launch kind ${JSON.stringify(l.kind).slice(0, 40)}`));
  // A Claude run works in its persona's folder and needs no repository path; a Codex run still starts in the persona's repository.
  if (l.kind === 'research_run') return researchRun(l, l.runtime === 'codex' ? checkedCwd(l.cwd) : '');
  const session = l.session_id ?? '';
  if (!SESSION.test(session)) return Promise.reject(new Error(`bad session id ${session}`));
  const cwd = checkedCwd(l.cwd);
  if (l.runtime === 'codex') return l.access == null || l.access === 'full' ? resumeCodex({ ...l, session_id: session }, cwd) : Promise.reject(new Error('a research job needs a Claude Code Staff'));
  if (l.runtime !== 'claude-code') return Promise.reject(new Error(`unsupported runtime ${l.runtime}`));
  const running = runningFork(HOME, session, cwd);
  if (running) return Promise.resolve(`skipped: this session already runs as background session ${running}`);
  return stopIdleForks(session, cwd).then(() => withStaffAccess(l, cwd, (doc) => run('claude', ['--bg', '--settings', doc?.settings ?? STAFF_CLAUDE_SETTINGS, '--resume', session, ...promptAfterAccess(l, doc)], cwd)));
}

// The merged check runs the gh on this machine's PATH, with the argv prViewArgs builds (src/gate-check.ts), never a shell.
const GH_BIN = 'gh';

/**
 * Checks one pull request for an initiative gate. The number and the repository come from the server (src/initiative-jobs.ts)
 * and prViewArgs refuses any other shape. The output goes back to the server, which decides whether the gate is met.
 */
async function gateCheck(l: Launch): Promise<string> {
  if (typeof l.pr_number !== 'number' || typeof l.repo_slug !== 'string') throw new Error('gate check without a pull request');
  const args = prViewArgs(l.pr_number, l.repo_slug);
  const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile(GH_BIN, args, { env: staffStartEnv(process.env), timeout: 60_000, maxBuffer: 64 * 1024, cwd: HOME }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
        stdout: String(stdout).slice(0, 20_000),
        stderr: (String(stderr) || (err?.message ?? '')).slice(0, 8000),
      });
    });
  });
  const send = (n: number): Promise<unknown> =>
    call(`/api/runner/${l.id}/gate-output`, out).catch(async (e) => {
      console.error(new Date().toISOString(), 'report gate output:', (e as Error).message);
      if (n > 0) {
        await new Promise((r) => setTimeout(r, 5000));
        await send(n - 1);
      }
    });
  await send(3);
  return `checked PR ${l.pr_number} of ${l.repo_slug}: ${out.code === 0 ? 'answered' : `gh exited with ${out.code}`}`;
}

/** The most text a deployed check posts. A longer answer is replaced by an error, so the server never reads half a JSON. */
const DEPLOYED_OUT_MAX = 200_000;
// The server marks a gate_check launch lost after five minutes (src/telemetry.ts). The check stops after four, which leaves a margin
// to report; a check that hits the deadline reports an error, so its gate stays unmet.
const DEPLOYED_BUDGET_MS = 4 * 60_000;

/**
 * Reads the deploy of a merged initiative job (phase 4): the runs of the workflow on the base branch that gh lists, each run's jobs, and,
 * for a deploy from the same repository, whether its head contains the merge commit. Every call uses
 * an argv builder of src/gate-check.ts. The runner only collects GitHub's answers; the server decides (provesDeployed).
 */
async function deployedCheck(l: Launch): Promise<string> {
  const slug = l.repo_slug;
  const workflow = l.workflow;
  const base = l.base;
  const mergeSha = l.merge_sha;
  if (typeof slug !== 'string' || typeof workflow !== 'string' || typeof base !== 'string' || typeof mergeSha !== 'string') throw new Error('deployed check without its repository, workflow, branch or merge');
  // The calls share one budget: up to 21 of them, each with its own timeout, could outlast the launch.
  const deadline = Date.now() + DEPLOYED_BUDGET_MS;
  const gh = (args: string[], maxBuffer = 2 * 1024 * 1024) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const timeout = callTimeoutMs(deadline, Date.now());
      if (timeout === null) return resolve({ code: null, stdout: '', stderr: 'The deployed check ran out of its time budget.' });
      execFile(GH_BIN, args, { env: staffStartEnv(process.env), timeout, maxBuffer, cwd: HOME }, (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
          stdout: String(stdout),
          stderr: (String(stderr) || (err?.message ?? '')).slice(0, 8000),
        });
      });
    });
  const answer = (o: { runs: unknown[]; error: string | null }) => {
    const text = JSON.stringify(o);
    if (text.length <= DEPLOYED_OUT_MAX) return { code: 0, stdout: text, stderr: '' };
    return { code: 0, stdout: JSON.stringify({ runs: [], error: 'GitHub answered with more text than the check reads.' }), stderr: '' };
  };
  // Every run the list names is read, and each head is compared with the merge commit. The server picks the run whose named job
  // completed (decidingRun), so the runner never chooses a run itself.
  const out = await (async () => {
    const list = await gh(deployRunListArgs(slug, workflow, base));
    if (list.code !== 0) return list;
    const runs = parseRunList(list.stdout);
    if (!runs) return answer({ runs: [], error: 'GitHub did not list the runs in the expected shape.' });
    const entries: unknown[] = [];
    for (const run of runs) {
      const view = await gh(deployRunViewArgs(slug, run.databaseId));
      if (view.code !== 0) return view;
      // The server reads only these fields. A view that does not read refuses the check: an older run must not decide for it.
      const runView = readRunView(view.stdout);
      if (!runView) return answer({ runs: [], error: 'GitHub answered a run view in an unexpected shape.' });
      let compare: unknown = null;
      if (l.same_repo === true) {
        // The comparison lists up to 250 commits and 300 files, so this call gets a larger cap than the others. Only its status is kept.
        const c = await gh(deployCompareArgs(slug, mergeSha, run.headSha), 16 * 1024 * 1024);
        if (c.code !== 0) return c;
        compare = readCompare(c.stdout);
        if (!compare) return answer({ runs: [], error: 'GitHub answered a comparison in an unexpected shape.' });
      }
      entries.push({ run, view: runView, compare });
    }
    return answer({ runs: entries, error: null });
  })();
  const send = (n: number): Promise<unknown> =>
    call(`/api/runner/${l.id}/gate-output`, out).catch(async (e) => {
      console.error(new Date().toISOString(), 'report deployed check output:', (e as Error).message);
      if (n > 0) {
        await new Promise((r) => setTimeout(r, 5000));
        await send(n - 1);
      }
    });
  await send(3);
  return `checked the deploy of ${slug} ${workflow} on ${base}: ${out.code === 0 ? 'answered' : `gh exited with ${out.code}`}`;
}

/**
 * Reads the body of a merged PR for the Architect (initiative-room phase 4). The argv is prBodyArgs (src/gate-check.ts), which
 * refuses any shape but a PR number and an owner/name slug. The server parses the JSON.
 */
async function prRead(l: Launch): Promise<string> {
  if (typeof l.pr_number !== 'number' || typeof l.repo_slug !== 'string') throw new Error('PR read without a pull request');
  const args = prBodyArgs(l.pr_number, l.repo_slug);
  const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile(GH_BIN, args, { env: staffStartEnv(process.env), timeout: 60_000, maxBuffer: 2 * 1024 * 1024, cwd: HOME }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
        stdout: String(stdout).slice(0, 1_000_000),
        stderr: (String(stderr) || (err?.message ?? '')).slice(0, 8000),
      });
    });
  });
  const send = (n: number): Promise<unknown> =>
    call(`/api/runner/${l.id}/pr-output`, out).catch(async (e) => {
      console.error(new Date().toISOString(), 'report PR output:', (e as Error).message);
      if (n > 0) {
        await new Promise((r) => setTimeout(r, 5000));
        await send(n - 1);
      }
    });
  await send(3);
  return `read PR ${l.pr_number} of ${l.repo_slug}: ${out.code === 0 ? 'answered' : `gh exited with ${out.code}`}`;
}

/** One gh call with no shell: the argv is built by the caller, and what it printed comes back capped. */
function ghOnce(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(GH_BIN, args, { env: staffStartEnv(process.env), timeout: 60_000, maxBuffer: 2 * 1024 * 1024, cwd: HOME }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
        stdout: String(stdout).slice(0, 1_000_000),
        stderr: (String(stderr) || (err?.message ?? '')).slice(0, 8000),
      });
    });
  });
}

/**
 * One PR of an initiative's queue (src/pr-queue.ts): the fixed `gh pr view` of prQueueArgs, then, when that answered, the fixed
 * `gh api graphql` of threadsArgs (src/pr-queue-facts.ts) for the unresolved review threads. Both outputs are posted to pr-queue-output.
 */
async function prQueue(l: Launch): Promise<string> {
  if (typeof l.pr_number !== 'number' || typeof l.repo_slug !== 'string') throw new Error('PR queue read without a pull request');
  const out = await ghOnce(prQueueArgs(l.pr_number, l.repo_slug));
  const threads = out.code === 0 ? await ghOnce(threadsArgs(l.pr_number, l.repo_slug)) : undefined;
  const send = (n: number): Promise<unknown> =>
    call(`/api/runner/${l.id}/pr-queue-output`, { ...out, threads }).catch(async (e) => {
      console.error(new Date().toISOString(), 'report PR queue output:', (e as Error).message);
      if (n > 0) {
        await new Promise((r) => setTimeout(r, 5000));
        await send(n - 1);
      }
    });
  await send(3);
  return `read PR ${l.pr_number} of ${l.repo_slug} for the queue: ${out.code === 0 ? 'answered' : `gh exited with ${out.code}`}`;
}

/** A full commit id, and a repository-relative path with no empty, "." or ".." segment: the same rules as the server. */
const QUOTE_SHA = /^[0-9a-f]{40}$/;
const QUOTE_PATH = /^(?!\/)[A-Za-z0-9._@+/-]{1,300}$/;

/**
 * Reads a cited file at a commit for an Architect answer. The argv is fixed: `git -C <repo> show <sha>:<path>`, with the sha
 * and the path checked first, and the output capped. The server compares the quote; the runner only reads.
 */
async function quoteCheck(l: Launch): Promise<string> {
  if (typeof l.sha !== 'string' || !QUOTE_SHA.test(l.sha)) throw new Error('quote check without a full commit id');
  if (typeof l.path !== 'string' || !QUOTE_PATH.test(l.path) || l.path.split('/').some((s) => s === '' || s === '.' || s === '..')) throw new Error('quote check with a bad path');
  const repo = checkedCwd(l.cwd);
  const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile('git', ['-C', repo, 'show', `${l.sha}:${l.path}`], { env: staffStartEnv(process.env), timeout: 60_000, maxBuffer: 2 * 1024 * 1024, cwd: HOME }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
        stdout: String(stdout).slice(0, 600_000),
        stderr: (String(stderr) || (err?.message ?? '')).slice(0, 8000),
      });
    });
  });
  const send = (n: number): Promise<unknown> =>
    call(`/api/runner/${l.id}/quote-output`, out).catch(async (e) => {
      console.error(new Date().toISOString(), 'report quote output:', (e as Error).message);
      if (n > 0) {
        await new Promise((r) => setTimeout(r, 5000));
        await send(n - 1);
      }
    });
  await send(3);
  return `read ${l.path} at ${l.sha.slice(0, 12)}: ${out.code === 0 ? 'read' : `git exited with ${out.code}`}`;
}

/** Triglav's own Stop hook, given to a document Staff in --settings because it loads no settings file (src/claude-args.ts). */
const STOP_HOOK = join(import.meta.dirname, 'stop-hook.sh');

/**
 * The private MCP config and the reports folder of a document Staff (a research job) for one start or resume. The folder is
 * fixed per job (~/.local/state/triglav/reports/<request id>), so the Staff finds its earlier drafts after a resume. The
 * config holds the enrollment key, like a research run's.
 */
function documentLaunch(l: Launch, repoDir: string): { doc: DocumentLaunch; file: PrivateFile } {
  const key = l.report_key ?? '';
  if (!REQUEST_ID.test(key)) throw new Error(`bad report key ${JSON.stringify(String(key)).slice(0, 60)}`);
  const reportsDir = join(LOGS, 'reports', key);
  mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
  // The mode above applies only to a new folder, so one left by an earlier runner or changed since is tightened on every launch.
  const folder = lstatSync(reportsDir);
  if (!folder.isDirectory() || folder.uid !== process.getuid?.()) throw new Error(`the reports folder ${reportsDir} is not a directory of this user`);
  chmodSync(reportsDir, 0o700);
  const enrollmentKey = process.env.ORCH_ENROLLMENT_KEY ?? envFile().ORCH_ENROLLMENT_KEY;
  if (!enrollmentKey) throw new Error('ORCH_ENROLLMENT_KEY is not set and not found in .env. The Staff of a research job needs it to connect to the orchestrator: see .env.example.');
  const settings = documentStaffSettings(STAFF_CLAUDE_SETTINGS, STOP_HOOK);
  const file = writePrivateFile('staff-mcp.json', documentMcpConfig({ mcpUrl: `${base}/mcp`, key: enrollmentKey }));
  return { doc: { mcpConfig: file.path, reportsDir, repoDir, settings }, file };
}

/**
 * Runs a Claude Staff command with the access the server named. Claude Code reads a document Staff's MCP config while
 * `claude --bg` runs, so the file is removed as soon as the command returns (verified 2026-11-02).
 */
async function withStaffAccess(l: Launch, cwd: string, start: (doc?: DocumentLaunch) => Promise<string>): Promise<string> {
  if (l.access == null || l.access === 'full') return start();
  if (l.access !== 'document') throw new Error(`bad access ${JSON.stringify(String(l.access)).slice(0, 40)}`);
  const { doc, file } = documentLaunch(l, cwd);
  try {
    return await start(doc);
  } finally {
    file.remove();
  }
}

/** The end of a Claude Staff resume. A resume with flags starts a copy with exactly those flags, so a document Staff gets its restrictions on every resume. */
function promptAfterAccess(l: Launch, doc?: DocumentLaunch): string[] {
  return l.access === 'document' ? [...claudeStaffArgs('document', { web: l.web === true, ...doc }), '--', `${l.prompt} ${reportsFolderNote(doc?.reportsDir ?? '')}`] : [l.prompt];
}

/**
 * The scheduler gave up on this session (src/scheduler.ts, reapAbandonedSessions): stop every live fork of its
 * conversation, same as `stopIdleForks`, so a usage-limit continuation that picked up a new session id is not left
 * running (the recorded id alone would miss it, same reason `runningFork`/`liveForkIds` match by lineage everywhere
 * else). Its conversation is kept. A session no longer listed was already stopped by hand or by an earlier reap; that
 * is success, not an error (`finishLaunch` needs `ok: ...` to close the row). A failure to even read the listing is
 * not caught here: it must fail the launch, not be read as "gone" and close a session nothing actually stopped.
 * `liveForksOf` returns `[]` without reading the listing at all when the lineage itself cannot be determined (a
 * missing or unreadable transcript); that is not proof the process is gone either, so it is checked and failed
 * closed here first, the same way `replaceStaff` already does before it trusts an empty fork list.
 *
 * A re-registration in the same conversation without `end_session` can leave the database's sibling check
 * (`NO_LIVE_SIBLING_SQL`) unable to see a newer registration that moved to a different session id on this lineage
 * (a usage-limit continuation, same as above): it only compares exact `transcript_session` values, which the
 * database has no way to relate across a lineage. A fork this host-side check finds `busy`, not idle, is decisive
 * regardless of which agent row the database thinks is current: the launch fails rather than stopping it.
 */
async function reapSession(l: Launch): Promise<string> {
  const session = l.session_id ?? '';
  if (!SESSION.test(session)) return Promise.reject(new Error(`bad session id ${session}`));
  const cwd = checkedCwd(l.cwd);
  if (!lineageOf(HOME, cwd, session)) return Promise.reject(new Error(`session ${session} lineage could not be verified`));
  const forks = liveForksOf(HOME, session, cwd);
  if (!forks.length) return 'already gone';
  const busy = forks.find((f) => f.status === 'busy');
  if (busy) return Promise.reject(new Error(`session ${session} has a live fork (${busy.id}) actively working; not stopping it`));
  for (const { id } of forks) await run('claude', ['stop', id], cwd);
  return `stopped ${forks.map((f) => f.id).join(', ')}`;
}

/**
 * A fork that is alive but idle (it hit an API error and ended its turn) will not do anything again, yet it still holds the
 * session. Stop it, its conversation is kept, so the resume that follows is the only live copy.
 */
async function stopIdleForks(session: string, cwd: string) {
  let ids: string[];
  try {
    ids = liveForkIds(HOME, session, cwd);
  } catch (e) {
    console.error('claude agents --json failed, resuming anyway:', (e as Error).message);
    return;
  }
  for (const id of ids) await run('claude', ['stop', id], cwd);
}

async function replaceStaff(l: Launch): Promise<string> {
  const session = l.session_id ?? '';
  if (!SESSION.test(session)) throw new Error('bad previous Staff session id');
  const cwd = checkedCwd(l.cwd);
  if (!lineageOf(HOME, cwd, session)) throw new Error('previous Staff session lineage could not be verified');
  const forks = liveForkIds(HOME, session, cwd);
  for (const id of forks) await run('claude', ['stop', id], cwd);
  if (liveForkIds(HOME, session, cwd).length) throw new Error('previous Staff background session did not stop');
  return startStaff(l);
}

/** Claude Code cannot change a live session's model: stop it, then resume the same conversation with the new model and effort. */
async function switchStaff(l: Launch): Promise<string> {
  const session = l.session_id ?? '';
  if (!SESSION.test(session)) throw new Error(`bad session id ${session}`);
  if (l.runtime !== 'claude-code') throw new Error(`unsupported runtime ${l.runtime}`);
  if (!l.model || !MODEL.test(l.model)) throw new Error(`bad model ${JSON.stringify(String(l.model)).slice(0, 60)}`);
  if (!l.effort || !EFFORT.test(l.effort)) throw new Error(`bad effort ${JSON.stringify(String(l.effort)).slice(0, 60)}`);
  const cwd = checkedCwd(l.cwd);
  for (const id of liveForkIds(HOME, session, cwd)) await run('claude', ['stop', id], cwd);
  // A fork that is still alive after the stop would give two Staff with one token.
  const left = runningFork(HOME, session, cwd);
  if (left) throw new Error(`session ${left} did not stop`);
  const model = l.model;
  const effort = l.effort;
  return withStaffAccess(l, cwd, (doc) => run('claude', ['--bg', '--settings', doc?.settings ?? STAFF_CLAUDE_SETTINGS, '--model', model, '--effort', effort, '--resume', session, ...promptAfterAccess(l, doc)], cwd));
}

const run = (cmd: string, args: string[], cwd: string) =>
  new Promise<string>((resolve, reject) => {
    execFile(cmd, args, { cwd, env: staffStartEnv(process.env), timeout: 60_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}\n${stderr}`.trim()));
      else resolve(stdout.trim().split('\n')[0] || 'started');
    });
  });

/** The runner reads the Fireworks key from its environment or from .env, as it does the ORCH_* keys. */
function fireworksKey(): string | undefined {
  return process.env.FIREWORKS_API_KEY ?? envFile().FIREWORKS_API_KEY;
}

async function startStaff(l: Launch): Promise<string> {
  if (l.runtime === 'codex') return runCodexStaffStart(l, checkedCwd(l.cwd), LOGS);
  if (l.runtime === 'fireworks') {
    const key = fireworksKey();
    if (!key) throw new Error('FIREWORKS_API_KEY is not set on the runner, so a Fireworks Staff cannot start.');
    const cwd = checkedCwd(l.cwd);
    return withStaffAccess(l, cwd, (doc) => runStaffStart(l, cwd, STAFF_CLAUDE_SETTINGS, { doc, env: fireworksClaudeEnv(process.env, key) }));
  }
  if (l.runtime !== 'claude-code') throw new Error(`unsupported runtime ${l.runtime}`);
  const cwd = checkedCwd(l.cwd);
  return withStaffAccess(l, cwd, (doc) => runStaffStart(l, cwd, STAFF_CLAUDE_SETTINGS, { doc }));
}

/** Codex has no background mode: start it detached, with its output in a log file, and let it run. */
async function resumeCodex(l: Launch & { session_id: string }, cwd: string): Promise<string> {
  if (l.model && !MODEL.test(l.model)) throw new Error(`bad model ${l.model}`);
  if (l.effort && !EFFORT.test(l.effort)) throw new Error(`bad effort ${l.effort}`);
  // The role comes from the server's launch record and picks a fixed set of settings; an unknown role throws.
  const args = ['exec', 'resume', '--skip-git-repo-check', ...codexRoleArgs(l.role)];
  if (l.model) args.push('-m', l.model);
  if (l.effort) args.push('-c', `model_reasoning_effort="${l.effort}"`);
  args.push(l.session_id, l.prompt);
  mkdirSync(LOGS, { recursive: true });
  const log = join(LOGS, `codex-${l.session_id}.log`);
  const fd = openSync(log, 'a');
  const child = spawn('codex', args, { cwd, env: staffStartEnv(process.env), detached: true, stdio: ['ignore', fd, fd] });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  return `started codex pid ${child.pid}, log ${log}`;
}

/** A short research run that handles its inbox items and exits: `codex exec` or `claude -p`, in the persona's runtime (the one installed CLI when only one is). */
/**
 * A Senior on Fireworks, started by the runner instead of by Staff. It runs headless with the orchestrator's MCP server only,
 * and edits files without asking (acceptEdits). Its Bash and other tool permissions are the allow rules in the user's own Claude
 * Code settings, which a headless run still reads, so a command outside them is refused rather than prompted.
 */
async function seniorStart(l: Launch): Promise<string> {
  if (!l.model || !MODEL.test(l.model)) throw new Error(`bad model ${l.model}`);
  const key = fireworksKey();
  if (!key) throw new Error('FIREWORKS_API_KEY is not set on the runner, so a Fireworks Senior cannot start.');
  const enrollmentKey = process.env.ORCH_ENROLLMENT_KEY ?? envFile().ORCH_ENROLLMENT_KEY;
  if (!enrollmentKey) throw new Error('ORCH_ENROLLMENT_KEY is not set and not found in .env. A Senior needs it to connect to the orchestrator: see .env.example.');
  const cwd = checkedCwd(l.cwd);
  const config = writePrivateFile('senior-mcp.json', researchMcpConfig({ mcpUrl: `${base}/mcp`, key: enrollmentKey }));
  try {
    const args = ['-p', '--model', l.model, '--permission-mode', 'acceptEdits', '--mcp-config', config.path, '--strict-mcp-config'];
    return await watchedRun(l, 'claude', args, cwd, 'senior', { stdin: l.prompt, env: { ...fireworksClaudeEnv(process.env, key), ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }, privateFile: config, stream: true });
  } catch (e) {
    config.remove();
    throw e;
  }
}

async function researchRun(l: Launch, cwd: string): Promise<string> {
  if (l.model && !MODEL.test(l.model)) throw new Error(`bad model ${l.model}`);
  if (l.effort && !EFFORT.test(l.effort)) throw new Error(`bad effort ${l.effort}`);
  if (l.runtime === 'claude-code') {
    if (!l.model || !l.effort) throw new Error('a Claude research run needs a model and an effort');
    // The run reads code and talks to the orchestrator, nothing else (see research-run.ts). It connects with the agents'
    // enrollment key, which the runner otherwise never uses: the key goes only into a private file that is removed when
    // the run exits, never into the child's environment, its arguments or a log.
    const enrollmentKey = process.env.ORCH_ENROLLMENT_KEY ?? envFile().ORCH_ENROLLMENT_KEY;
    if (!enrollmentKey) throw new Error('ORCH_ENROLLMENT_KEY is not set and not found in .env. A Claude research run needs it to connect to the orchestrator: see .env.example.');
    const config = writePrivateFile('research-mcp.json', researchMcpConfig({ mcpUrl: `${base}/mcp`, key: enrollmentKey }));
    try {
      // The run works in its persona's own folder, which holds the review diffs of its runs. The code is the pinned trees the
      // server chose for its jobs (research-trees.ts): the runner makes them, and the prompt says where they are.
      const env = staffStartEnv(process.env);
      const folder = personaFolder(HOME, String(l.persona ?? ''));
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      await sweepTrees(HOME, new Date(), env).catch(() => 0);
      const trees = await prepareTrees(l.trees ?? [], HOME, env, String(l.persona ?? ''));
      const args = claudeResearchArgs(l, config.path, [folder, ...trees.flatMap((t) => (t.path ? [t.path] : []))]);
      // The prompt goes on stdin: --allowedTools and --mcp-config take several values and would swallow a trailing prompt argument.
      return await watchedRun(l, 'claude', args, folder, 'research', { stdin: l.prompt + studyBlock(trees), env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }, privateFile: config, stream: true });
    } catch (e) {
      config.remove();
      throw e;
    }
  }
  if (l.runtime !== 'codex') throw new Error(`unsupported runtime ${l.runtime}`);
  // `-s read-only` does not stop MCP tools, so every MCP server but the orchestrator is switched off (see research-run.ts).
  // If the list cannot be read, the run does not start: its items go back to the inbox.
  const listed = await new Promise<string>((resolve, reject) =>
    execFile('codex', ['mcp', 'list', '--json'], { cwd, env: staffStartEnv(process.env), timeout: 30_000 }, (err, stdout) => (err ? reject(new Error(`could not list the MCP servers of Codex: ${err.message.split('\n')[0]}`)) : resolve(stdout))),
  );
  const args = ['exec', '--skip-git-repo-check', '-s', 'read-only', '-c', 'approval_policy="never"', ...codexMcpDisableArgs(JSON.parse(listed), `${base}/mcp`), '-C', cwd];
  if (l.model) args.push('-m', l.model);
  if (l.effort) args.push('-c', `model_reasoning_effort="${l.effort}"`);
  args.push(l.prompt);
  return watchedRun(l, 'codex', args, cwd, 'research');
}

/**
 * Starts a short run and tells Triglav when it exits, so a run that crashed or hit the usage limit is closed at once
 * (a research run's items go back to the inbox). A run still going after RESEARCH_KILL_MS is stopped. With `stream`, the
 * process prints Claude's stream-json: the runner keeps a short copy in the log and reports the run's usage and the plan
 * windows with the exit, as numbers it checked (scripts/claude-stream.ts), never as text from the stream.
 */
async function watchedRun(l: Launch, cmd: string, args: string[], cwd: string, label: string, o: { stdin?: string; env?: Record<string, string>; privateFile?: PrivateFile; stream?: boolean } = {}): Promise<string> {
  mkdirSync(LOGS, { recursive: true });
  const log = join(LOGS, `${label}-${l.id}.log`);
  const fd = openSync(log, 'a');
  const child = spawn(cmd, args, { cwd, env: { ...staffStartEnv(process.env), ...o.env }, stdio: [o.stdin === undefined ? 'ignore' : 'pipe', o.stream ? 'pipe' : fd, fd] });
  if (o.stdin !== undefined) child.stdin?.end(o.stdin);
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const reader = o.stream ? streamReader() : null;
  let logOpen = true;
  if (reader && child.stdout) {
    let written = 0;
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      reader.feed(line);
      // A write to the closed log would throw here and stop the runner.
      if (!logOpen || written >= LOG_MAX) return;
      const kept = `${logLine(line)}\n`;
      // The runner has no handler for an uncaught error, so a failed write (a full disk) only ends the log, not the runner.
      try {
        writeSync(fd, kept);
        written += kept.length;
      } catch {
        logOpen = false;
      }
    });
  }
  let stopped = false;
  const stop = setTimeout(() => {
    stopped = true;
    child.kill('SIGTERM');
    setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'), 10_000).unref();
  }, RESEARCH_KILL_MS);
  // The private file (the enrollment key) goes as soon as the process exits; the report waits for 'close', which comes after
  // the process has exited and its output is read, so the usage line is in.
  child.once('exit', () => o.privateFile?.remove());
  child.once('close', (code) => {
    clearTimeout(stop);
    logOpen = false;
    closeSync(fd);
    const tail = (() => {
      try {
        // A stream's lines are mostly tool results (file contents), so the tail of a Claude run is its stderr and its final text.
        const text = readFileSync(log, 'utf8');
        const kept = reader ? `${text.split('\n').filter((x) => !x.startsWith('{')).join('\n')}\n${reader.resultText()}` : text;
        return exitTail(`${kept}${stopped ? `\nstopped by the runner after ${RESEARCH_KILL_MS / 60_000} minutes` : ''}`);
      } catch {
        return '';
      }
    })();
    console.log(new Date().toISOString(), label, 'run', l.id, 'exited', code, stopped ? '(stopped at the time limit)' : '');
    call(`/api/runner/${l.id}/exited`, { code, tail, ...reader?.report() }).catch((e) => console.error('report exit:', (e as Error).message));
  });
  return `started ${label} run pid ${child.pid}, log ${log}`;
}

/** The most characters of a reviewer's answer that are kept (for Codex only the answer and usage lines count); a longer one fails the seat. */
const REVIEW_STDOUT_MAX = 500_000;
const REVIEW_TIMEOUT_MS = 20 * 60_000;

/**
 * A code review seat: one read-only reviewer process (`codex exec` or `claude -p`, see code-review-run.ts) on a diff.
 * The runner computes the diff itself from the shas, so the server never sends a command or a diff. The process's output
 * goes to Triglav as data (`/review-output`) when it closes; nothing in it is run here.
 */
async function codeReviewRun(l: Launch, cwd: string): Promise<string> {
  if (!SHA.test(l.base_sha ?? '') || !SHA.test(l.head_sha ?? '')) throw new Error('bad base or head sha');
  if (!l.model || !MODEL.test(l.model) || !l.effort || !EFFORT.test(l.effort)) throw new Error('bad model or effort');
  const env = staffStartEnv(process.env);
  // The first review of a piece of work must start at the merge base with the job's base branch (the server says so in expect_merge_base).
  // A piece that starts at the job's last passing head must descend from it (expect_ancestor).
  if (l.answers_resolved !== undefined && typeof l.answers_resolved !== 'boolean') throw new Error('bad answers_resolved');
  const { diff, ranges } = await worktreeDiff({ cwd, base: l.base_sha!, head: l.head_sha!, env, ...baseChecks(l) });
  // The repository rules, read with git at the merge base with the base branch (never from the worktree files); the seat fails only when no source can be read.
  if (l.base_branch !== undefined && l.base_branch !== null && typeof l.base_branch !== 'string') throw new Error('bad base branch');
  const rules = await repositoryRules({ cwd, head: l.head_sha!, base: l.base_sha!, branch: l.base_branch ?? null, env });
  if (rules.skipped.length) console.log(new Date().toISOString(), 'code review run', l.id, 'rules from', rules.summary.source, rules.skipped.join('; '));
  // The structure seat also gets the repository's limits and the size of the whole change, both read at the rules commit (structure.ts).
  let structure: string | null = null;
  if (l.lens === 'structure') {
    const limits = await structureLimitsAt({ cwd, commit: rules.summary.commit, env });
    const size = await handWrittenSizeOf({ cwd, base: rules.summary.commit, head: l.head_sha!, env }).catch((e: Error) => {
      console.log(new Date().toISOString(), 'code review run', l.id, 'could not count the size:', e.message.split('\n')[0]);
      return null;
    });
    structure = structureSection({ settings: limits.settings, note: limits.note, commit: rules.summary.commit, size });
  }
  const data = [rules.section, structure].filter((s): s is string => !!s).join('\n\n') || null;
  const stdin = reviewPrompt(l.prompt, l.base_sha!, l.head_sha!, diffForSeat(diff, l.seat, l.head_sha!), data);
  let cmd: string;
  let args: string[];
  let childEnv: Record<string, string> = {};
  let schema: PrivateFile | undefined;
  if (l.runtime === 'codex') {
    // `-s read-only` does not stop MCP tools: every server of the list is switched off, the orchestrator too.
    const listed = await new Promise<string>((resolve, reject) =>
      execFile('codex', ['mcp', 'list', '--json'], { cwd, env, timeout: 30_000 }, (err, stdout) => (err ? reject(new Error(`could not list the MCP servers of Codex: ${err.message.split('\n')[0]}`)) : resolve(stdout))),
    );
    schema = writePrivateFile('review-schema.json', reviewSchemaJson('codex', l.answers_resolved === true));
    try {
      args = codexReviewArgs(l, cwd, JSON.parse(listed), schema.path);
    } catch (e) {
      schema.remove();
      throw e;
    }
    cmd = 'codex';
  } else if (l.runtime === 'claude-code') {
    args = claudeReviewArgs(l);
    cmd = 'claude';
    childEnv = { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' };
  } else {
    throw new Error(`unsupported runtime ${l.runtime}`);
  }
  // Runs in the background; the launch is acknowledged now and the output is posted when the process closes.
  void runReviewer({ cmd, args, cwd, env: { ...env, ...childEnv }, stdin, maxStdout: REVIEW_STDOUT_MAX, timeoutMs: REVIEW_TIMEOUT_MS, keepLine: l.runtime === 'codex' ? codexKeepLine : undefined })
    .then((r) => reviewerReport(r, ranges, rules.summary, rules.paths), (e: Error) => ({ code: 1, stdout: '', stderr: `could not start the reviewer: ${e.message.split('\n')[0]}`, secs: 0 }))
    .then((body) => {
      schema?.remove();
      console.log(new Date().toISOString(), 'code review run', l.id, 'finished', body.code);
      const send = (n: number): Promise<unknown> => call(`/api/runner/${l.id}/review-output`, body).catch(async (e) => {
        console.error('report review output:', (e as Error).message);
        if (n > 0) {
          await new Promise((r) => setTimeout(r, 5000));
          await send(n - 1);
        }
      });
      return send(3);
    });
  return 'started code review run';
}

async function tick() {
  const { launch } = await call('/api/runner/next', {});
  if (!launch) return;
  // The id goes into a log file name and a URL below, so a malformed one stops here. The server expires the launch.
  try {
    checkLaunchId(launch.id);
  } catch (e) {
    console.error(new Date().toISOString(), 'refused a launch:', (e as Error).message);
    return;
  }
  console.log(new Date().toISOString(), launch.kind === 'resume' ? 'resuming' : launch.kind, launch.session_id ?? launch.request_id ?? launch.id, 'in', launch.cwd);
  let result: string;
  try {
    result = `ok: ${await resume(launch)}`;
  } catch (e) {
    result = `failed: ${(e as Error).message}`;
  }
  console.log(new Date().toISOString(), result.split('\n')[0]);
  await call(`/api/runner/${launch.id}/done`, { result });
}

// The Operator and Architect chats: one long poll of its own, apart from the launches below. ORCH_CLAUDE_BIN is for tests.
mkdirSync(LOGS, { recursive: true });
const operatorChats = new OperatorChats({
  base,
  key,
  bin: process.env.ORCH_CLAUDE_BIN ?? 'claude',
  cwd: join(import.meta.dirname, '..'),
  logs: LOGS,
  model: process.env.ORCH_OPERATOR_MODEL ?? 'claude-sonnet-5-5',
  effort: process.env.ORCH_OPERATOR_EFFORT ?? 'medium',
  // Architects: their repositories must be inside the home folder, their worktrees live under the state folder.
  // ORCH_INITIATIVES_DIR is for tests, so a test never adds a worktree to the real state folder.
  home: HOME,
  initiatives: process.env.ORCH_INITIATIVES_DIR ?? join(LOGS, 'initiatives'),
});
shutdown = () => operatorChats.shutdown();
void operatorChats.run();

// ORCH_RUNNER_CHAT_ONLY is for tests: serve the Operator and leave the launches alone, so a test never starts a real agent.
if (process.env.ORCH_RUNNER_CHAT_ONLY) await new Promise(() => {});

// Tells Triglav which agent CLIs are on this machine, now and every five minutes (it trusts a report for fifteen).
async function reportRuntimes() {
  try {
    const found = await detectRuntimes({}, fireworksKey());
    await call('/api/runner/runtimes', found);
    console.log(new Date().toISOString(), 'runtimes:', Object.entries(found).map(([k, v]) => `${k} ${v ? `${v.version} (${v.models.length} models)` : 'missing'}`).join(', '));
  } catch (e) {
    console.error(new Date().toISOString(), 'report runtimes:', (e as Error).message);
  }
}
void reportRuntimes();
setInterval(reportRuntimes, 5 * 60_000).unref();

// Free space of the disk that holds the home directory, where the worktrees are. Triglav starts no new Senior when it is low.
async function reportDisk() {
  try {
    const s = statfsSync(HOME);
    await call('/api/runner/disk', { free_bytes: Number(s.bavail) * Number(s.bsize), total_bytes: Number(s.blocks) * Number(s.bsize) });
  } catch (e) {
    console.error(new Date().toISOString(), 'report disk:', (e as Error).message);
  }
}
void reportDisk();
setInterval(reportDisk, 5 * 60_000).unref();

// Busy Claude Code sessions, so presence shows a Staff in a long tool call as working (src/busy-sessions.ts). See
// busyReport in forks.ts: only sessionId, status and state of busy entries are sent; the raw output is never logged or
// sent. busyReporter skips a tick while the previous one still runs.
const reportBusySessions = busyReporter(
  () => busyReport(HOME),
  (body) => call('/api/runner/busy-sessions', body),
  (line) => console.error(new Date().toISOString(), line),
);
void reportBusySessions();
setInterval(reportBusySessions, 60_000).unref();

console.log(`Triglav runner polling ${base}`);
for (;;) {
  try {
    await tick();
  } catch (e) {
    console.error(new Date().toISOString(), (e as Error).message);
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
