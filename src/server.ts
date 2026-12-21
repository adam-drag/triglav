import { acceptStructureFinding, jobReviewsView, recordReviewOutput, reviewsOverview } from './code-review.ts';
import { resetReviewPanel, reviewPanelView, setReviewPanel } from './review-panel.ts';
import { closeRunOfLaunch, createPersona, deletePersona, PERSONA_KINDS, recordRunExit, researchOverview, updatePersona } from './research.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { editAgent } from './agent-edit.ts';
import { agentStream, DEFAULT_LIMIT, MAX_LIMIT } from './agent-stream.ts';
import { agentActivity, listAgents, openWorkFor, pokeAgent } from './agents.ts';
import { cookieFor, createSession, destroySession, LoginLimiter, MAX_PASSWORD_LENGTH, MIN_PUBLIC_PASSWORD_LENGTH, passwordLength, PublicLoginLimiter, recentPublicLogins, recordPublicLogin, type SessionScope, sessionSeconds, sessionValid, verifyPassword } from './client-auth.ts';
import type { DashboardConfig } from './config.ts';
import { clientQueue, dismissBlocker, resolveBlocker } from './blockers.ts';
import { assertChatKind, chatByToken, createChat, getChat, ingestChatEvents, issueChatToken, revokeChatToken, listChats, nextCommand, resetChatStates, sendChatMessage, stopChat, MAX_CHAT_TEXT } from './chat.ts';
import { subscribe } from './chat-queue.ts';
import { askQuestion, CLIENT_TAG, clientInbox, countBoard, listBoard, markInboxSeen, openObjections, postMessage, readThread, recordDecision, STANCES, VIEW_REQUEST_BODY, viewCandidates } from './board.ts';
import type { Ctx } from './context.ts';
import { query, queryOne } from './db.ts';
import { latestEventId, toEventRow } from './events.ts';
import { markDone } from './delivery.ts';
import { clientFinished, getJob, listJobs, markFinishedSeen, reassignStaff, reopenForDelivery, setControl } from './jobs.ts';
import { cancelJobRequest, createImplementRequest, createJobRequest, dismissJobRequest, JOB_KINDS, listJobRequests, MAX_PATH, MAX_PROMPT, MAX_URL, RESEARCH_DEPTHS, RESEARCH_SOURCES, retryJobRequest, replaceStaffForJob, startStaffForJob } from './job-requests.ts';
import { listReports, MAX_FEEDBACK_CHARS, reportFeedback, reportVersion, requestPublish } from './reports.ts';
import { approveSplit, MAX_SPLIT_NOTE_CHARS, returnSplit } from './splits.ts';
import { approveRefinement, clientRefine, MAX_REFINE_TEXT } from './refine.ts';
import { AppError, notFound, redactSecrets } from './lib.ts';
import { buildMcpServer, GUIDE_ROLES, loadGuide } from './mcp.ts';
import { policyPluginsFor } from './policy-plugins.ts';
import { buildOperatorServer } from './operator.ts';
import { buildArchitectServer } from './architect.ts';
import { architectMessage, MAX_REFS, RefSchema } from './architect-refs.ts';
import { architectImage, ARCHITECT_BODY_LIMIT, decodeImages } from './chat-images.ts';
import { MAX_IMAGES, MAX_IMAGE_B64 } from './image-types.ts';
import { getInitiative, importInitiative, initiativeByKey, keepGateMet, listInitiatives, revisionView, versionDiff, versionMarkdown } from './initiatives.ts';
import { setFigma } from './initiative-figma.ts';
import { addRepo, createInitiative, createInitiativeFromReport, removeRepo, requestDraft, setCap, setRepoBase, setRepoDeploy, setRepoGithub, setTitle } from './initiative-create.ts';
import { linkReport, reportsOfInitiative, unlinkReport } from './initiative-reports.ts';
import { answerOpenBlock, cardJobs, dismissCardChange, markGate, previewStart, recordGateOutput, startCard, startMilestone } from './initiative-jobs.ts';
import { recordPrOutput } from './architect-wake.ts';
import { feed } from './feed.ts';
import { initiativeOverview } from './initiative-overview.ts';
import { prQueueOf, recordPrQueueOutput, requestPrQueueSync } from './pr-queue.ts';
import { initiativeInbox } from './initiative-inbox.ts';
import { initiativeSummaries } from './initiative-summary.ts';
import { cancelInitiative, cancelPreview, MAX_CANCEL_REASON, MAX_LISTED, restoreInitiative } from './initiative-cancel.ts';
import { acceptEscalation, answersOfInitiative, autoDecisionsOf, approveAnswer, recordQuoteOutput, reopenAnswer, undoDecision } from './architect-answers.ts';
import { autoModeOf, setAutoMode } from './architect-auto.ts';
import { decideAction, expireHostActions, finishHostAction } from './operator-actions.ts';
import { detectedRuntimes, recordHostRuntimes, REVIEW_MODES, roleModelsView, setReviewMode, updateRoleModel } from './models.ts';
import { listArtifacts, mapExtras, usageReport, resumeList, requestResume, dismissResume, nextLaunch, finishLaunch, recentLaunches , planLimits, recordClaudeUsage} from './telemetry.ts';
import { recordHostDisk } from './worktrees.ts';
import { BUSY_BODY_LIMIT, busyReportSchema, recordBusySessions } from './busy-sessions.ts';

/** The longest persona focus. `agents.focus` (migration 049) and the Researchers form (`web/src/App.tsx`) use the same number. */
const PERSONA_FOCUS_MAX = 500;
const tokenCount = z.number().int().min(0).max(1e12).nullable();
/**
 * The numbers a research run's exit report may carry (scripts/claude-stream.ts builds them from the run's stream). Each part
 * is parsed on its own, so a bad window loses only the windows. `cost_usd` fits `research_runs.cost_usd` (DECIMAL(12,6)).
 */
const runExitUsage = z.object({
  usage: z.object({ tokens_in: tokenCount, tokens_cache_write: tokenCount, tokens_cached: tokenCount, tokens_out: tokenCount, turns: z.number().int().min(0).max(1e6).nullable(), cost_usd: z.number().min(0).max(999_999).nullable() }),
});
const runExitWindows = z.object({
  windows: z.array(z.object({ window: z.string().regex(/^[a-z0-9_]{1,20}$/), used: z.number().min(0).max(1000), resets_at: z.number().min(0).max(1e11).nullable() })).max(10),
  windows_at: z.number().int().min(0),
});
/** A run's plan reading older than this is not stored: the run is stopped after 14 minutes, so its last reading is younger. */
const RUN_READING_MAX_AGE_MS = 20 * 60_000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json' };

function hostOf(header: string | undefined): string {
  if (!header) return '';
  return header.startsWith('[') ? header.slice(0, header.indexOf(']') + 1) : header.split(':')[0]!;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The /api/ routes that need no Client session. Everything else under /api/ is the Client's and needs the session cookie,
 * except /api/runner/*, which needs the runner key. Matched on the route pattern, never on the raw URL.
 * - health: the container health check.
 * - hooks/stop: the agents' Stop hook; it carries an agent session token.
 * - usage/claude: the Client's Claude status line posts plan usage without a key. A caller can only fake those numbers.
 * - login and logout: they make and end the session.
 */
const OPEN_API_ROUTES = new Set(['/api/health', '/api/hooks/stop', '/api/usage/claude', '/api/login', '/api/logout']);
const includeCancelled = (req: FastifyRequest) => (req.query as { include_cancelled?: string }).include_cancelled === '1';

/** The open routes the public dashboard listener keeps. The stop hook and the status line usage are for this machine only. */
const PUBLIC_OPEN_ROUTES = new Set(['/api/health', '/api/login', '/api/logout']);

/**
 * What the public dashboard listener serves, matched on the route pattern and denied by default: the static dashboard,
 * the Client's /api/ routes (each needs a public session), and login, logout and health. Not /mcp, /operator/mcp,
 * /api/runner/*, the stop hook, the status line usage or /guide.md: agents and the runner use the local listener.
 */
function publicRouteAllowed(route: string, url: string): boolean {
  if (route === '/*') return !url.startsWith('/api/');
  if (!route.startsWith('/api/') || route.startsWith('/api/runner/')) return false;
  return OPEN_API_ROUTES.has(route) ? PUBLIC_OPEN_ROUTES.has(route) : true;
}

/**
 * The client address on the public listener: the rightmost X-Forwarded-For entry, which the reverse proxy appended,
 * when it is an IP address; otherwise the socket address. Entries further left are whatever the client sent. Fastify's
 * trustProxy is not used: it would also take the host and protocol from X-Forwarded-* headers.
 */
export function clientAddress(req: FastifyRequest): string {
  const header = req.headers['x-forwarded-for'];
  const last = (Array.isArray(header) ? header.join(',') : (header ?? '')).split(',').pop()!.trim();
  return isIP(last) ? last : (req.socket.remoteAddress ?? 'unknown');
}

export const HSTS = 'max-age=31536000';

/** What the built dashboard needs and nothing more: its own scripts, styles, images and API. */
export const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/**
 * One listener. Without `dashboard` it is the local listener: agents, the runner and the local dashboard. With
 * `dashboard` it is the opt-in public listener for an HTTPS reverse proxy: only the dashboard, its own Host and Origin,
 * its own login limit, `public` sessions in a `__Host-` cookie, and HSTS.
 */
export function buildServer(ctx: Ctx, opts: { enrollmentKey: string; runnerKey: string; passwordHash: string; webDir: string; extraHosts?: string[]; streamCheckMs?: number; transcriptDirs?: { claude?: string; codex?: string }; dashboard?: DashboardConfig }): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1_000_000 });
  const dashboard = opts.dashboard;
  const scope: SessionScope = dashboard ? 'public' : 'local';
  const limiter = new LoginLimiter();
  const publicLimiter = new PublicLoginLimiter();
  const allowedHosts = new Set([...LOCAL_HOSTS, ...(opts.extraHosts ?? [])]);
  const sessionOk = (req: FastifyRequest) => sessionValid(ctx, opts.passwordHash, req.headers.cookie, scope);
  // Only JSON bodies: a cross-site form or text/plain post cannot reach a handler.
  app.removeContentTypeParser('text/plain');

  // The public listener: only the dashboard's own host, writes only from its own origin, and only the dashboard's routes.
  // Unknown routes get a JSON 404 here, before the static fallback below could answer with index.html.
  if (dashboard) {
    app.addHook('onRequest', async (req, reply) => {
      if ((req.headers.host ?? '').toLowerCase() !== dashboard.host) return reply.code(403).send({ error: 'forbidden', message: 'Unexpected Host header.' });
      if (req.method !== 'GET' && req.headers.origin !== dashboard.origin) return reply.code(403).send({ error: 'forbidden', message: 'Cross-origin request refused.' });
      if (!publicRouteAllowed(req.routeOptions?.url ?? '', req.url)) return reply.code(404).send({ error: 'not_found', message: 'Not found' });
    });
  } else {
    // DNS rebinding and cross-site protection: only local Host headers, and browser writes only from our own origin.
    app.addHook('onRequest', async (req, reply) => {
      if (!allowedHosts.has(hostOf(req.headers.host))) return reply.code(403).send({ error: 'forbidden', message: 'Unexpected Host header.' });
      const origin = req.headers.origin;
      if (origin && req.method !== 'GET') {
        let originHost = '';
        let originAuthority = '';
        try {
          const u = new URL(origin);
          originHost = u.hostname;
          originAuthority = u.host;
        } catch {}
        const bracketed = originHost.includes(':') ? `[${originHost}]` : originHost;
        // Same origin only: a page on another local port (http://localhost:<other>) has an allowed host name but is not us.
        if (!allowedHosts.has(bracketed) || originAuthority !== req.headers.host) return reply.code(403).send({ error: 'forbidden', message: 'Cross-origin request refused.' });
      }
    });
  }

  // Who may call what. The runner key opens /api/runner/*, a Client session opens the rest of /api/ except the open list.
  // Every /api/ route needs the Client session by default. Add a route to OPEN_API_ROUTES only when it must work without a session, which is rare.
  app.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions?.url ?? '';
    if (!route.startsWith('/api/')) return;
    if (route.startsWith('/api/runner/')) {
      if (!safeEqual(String(req.headers.authorization ?? ''), `Bearer ${opts.runnerKey}`)) return reply.code(401).send({ error: 'unauthorized', message: 'Runner key required.' });
      return;
    }
    if (OPEN_API_ROUTES.has(route)) return;
    if (!(await sessionOk(req))) return reply.code(401).send({ error: 'unauthorized', message: 'Log in to use the dashboard.' });
  });

  // The dashboard has buttons that start Staff and approve criteria; do not let another page frame it.
  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-frame-options', 'DENY');
    reply.header('content-security-policy', CONTENT_SECURITY_POLICY);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    if (dashboard) reply.header('strict-transport-security', HSTS);
  });
  // A hijacked stream skips onSend, so its head gets the same header here.
  const streamHead = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', ...(dashboard ? { 'strict-transport-security': HSTS } : {}) };

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof AppError) return reply.code(error.status).send({ error: error.code, message: error.message });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid', message: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    // A value that fits the API schema but not its column is the caller's input, so it is a 400 that names the field, not a 500.
    if ((error as { code?: string }).code === 'ER_DATA_TOO_LONG') {
      const column = /column '([^']+)'/.exec((error as { sqlMessage?: string }).sqlMessage ?? '')?.[1];
      return reply.code(400).send({ error: 'invalid', message: `${column ? `"${column}"` : 'A value'} is too long.` });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: 'invalid', message: (error as Error).message });
    console.error(error);
    return reply.code(500).send({ error: 'internal', message: 'Internal error' });
  });

  // A stream is checked when it opens, so it also has to notice a logout or an expired session later: every tick it sends a
  // keep-alive, and ends the response when the session is gone or cannot be checked. `cleanup` runs once, on the close or on the end.
  const keepStreamAlive = (req: FastifyRequest, res: ServerResponse, cleanup: () => void) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      cleanup();
    };
    const timer = setInterval(() => {
      // A check that fails counts as an invalid session: the stream cannot show that it is still allowed.
      void sessionOk(req).then(
        (ok) => ok,
        () => false,
      ).then((ok) => {
        if (done) return;
        if (ok) res.write(': keep-alive\n\n');
        else {
          finish();
          res.end();
        }
      });
    }, opts.streamCheckMs ?? 15_000);
    req.raw.on('close', finish);
  };

  const mcp = async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = req.headers.authorization ?? '';
    if (!safeEqual(auth, `Bearer ${opts.enrollmentKey}`)) {
      return reply.code(401).send({ error: 'unauthorized', message: 'MCP requests need Authorization: Bearer <ORCH_ENROLLMENT_KEY>.' });
    }
    const server = buildMcpServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };
  app.post('/mcp', mcp);
  app.get('/mcp', mcp);
  app.delete('/mcp', mcp);

  app.get('/guide.md', async (req, reply) => {
    const role = (req.query as { role?: string }).role;
    const known = GUIDE_ROLES.find((r) => r === role);
    return reply.type('text/markdown; charset=utf-8').send(loadGuide(ctx.baseUrl, known));
  });
  app.get('/api/health', async () => ({ ok: true }));

  // The Client's login. The password is checked against the scrypt hash from .env; a session is a random id in an HttpOnly cookie.
  app.post('/api/login', async (req, reply) => {
    const body = z
      .object({
        // The input is capped before it is normalized, so the check costs little. The shared maximum then counts what is hashed.
        password: z.string().min(1).max(MAX_PASSWORD_LENGTH * 10).refine((p) => passwordLength(p) <= MAX_PASSWORD_LENGTH, `The password can have at most ${MAX_PASSWORD_LENGTH} characters.`),
      })
      .parse(req.body);
    // From the internet a short password is refused before scrypt runs, and the attempt is not counted.
    if (dashboard && passwordLength(body.password) < MIN_PUBLIC_PASSWORD_LENGTH)
      return reply.code(400).send({ error: 'invalid', message: `Logging in through the reverse proxy needs a password of at least ${MIN_PUBLIC_PASSWORD_LENGTH} characters. Set a longer one on the server with: node scripts/set-password.ts` });
    const address = dashboard ? clientAddress(req) : '';
    const attempt = dashboard ? publicLimiter.take(ctx.clock.now(), address) : limiter.take(ctx.clock.now());
    if (attempt.waitSec > 0) return reply.code(429).header('retry-after', String(attempt.waitSec)).send({ error: 'too_many_attempts', message: `Too many failed logins. Try again in ${attempt.waitSec} seconds.` });
    if (!(await verifyPassword(opts.passwordHash, body.password))) return reply.code(401).send({ error: 'unauthorized', message: 'Wrong password.' });
    attempt.refund();
    const id = await createSession(ctx, opts.passwordHash, scope);
    if (dashboard) await recordPublicLogin(ctx, address);
    return reply.header('set-cookie', cookieFor(scope, id, sessionSeconds(scope))).send({ ok: true });
  });
  app.post('/api/logout', async (req, reply) => {
    await destroySession(ctx, opts.passwordHash, req.headers.cookie, scope);
    return reply.header('set-cookie', cookieFor(scope, '', 0)).send({ ok: true });
  });
  // The Client's Security page: recent logins through the reverse proxy, with time and client address.
  app.get('/api/security/logins', async () => ({ logins: await recentPublicLogins(ctx) }));
  // The dashboard asks this once to decide between the login form and the app.
  app.get('/api/session', async () => ({ ok: true }));

  // Dashboard API. The Client is the only caller; the server binds to localhost.
  app.get('/api/jobs', async () => listJobs(ctx));
  app.get('/api/jobs/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    const full = await getJob(ctx.pool, id);
    // Names only: the dashboard shows which plugins apply, the text goes to the agents.
    return { ...full, open_objections: await openObjections(ctx.pool, id), policy_plugins: policyPluginsFor(String(full.job.repo_path ?? '')).map((p) => p.plugin) };
  });
  // Local review rounds and Copilot rounds of a job. A separate route: reviewer text is large and only the dashboard needs it.
  app.get('/api/jobs/:id/reviews', async (req) => {
    const id = (req.params as { id: string }).id;
    if (!(await queryOne(ctx.pool, `SELECT id FROM jobs WHERE id = ?`, [id]))) throw notFound(`Job ${id}`);
    return jobReviewsView(ctx.pool, id);
  });
  // Every job with review rounds, as counts. The Client's Reviews page; the text comes from the route above.
  app.get('/api/reviews', async () => reviewsOverview(ctx.pool));
  // The Client accepts (or takes back) a structure finding the Senior answered debatable (structure.ts). Client session only: not in OPEN_API_ROUTES.
  app.put('/api/code-review-findings/:id/acceptance', async (req) => {
    const id = (req.params as { id: string }).id;
    const body = z.object({ accept: z.boolean(), reason: z.string().max(2000).optional() }).strict().parse(req.body);
    return acceptStructureFinding(ctx, { findingId: id, accept: body.accept, reason: body.reason });
  });
  app.get('/api/threads/:id', async (req) => {
    const t = await readThread(ctx, (req.params as { id: string }).id);
    return { ...t, view_candidates: await viewCandidates(ctx.pool, t.thread.job_id, ctx.clock.now()) };
  });
  app.get('/api/agents', async (req) => listAgents(ctx, { includeInactive: (req.query as { all?: string }).all === '1' }));
  app.post('/api/hooks/stop', async (req) => {
    const body = z.object({ session_token: z.string() }).parse(req.body);
    return { open_work: await openWorkFor(ctx, body.session_token) };
  });
  app.get('/api/agents/:id', async (req) => agentActivity(ctx, (req.params as { id: string }).id));
  app.get('/api/agents/:id/stream', async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT) }).parse(req.query);
    return agentStream(ctx, (req.params as { id: string }).id, opts.transcriptDirs ?? {}, q.limit);
  });
  app.post('/api/agents/:id/poke', async (req) => {
    const body = z.object({ note: z.string().max(8000).nullish() }).parse(req.body ?? {});
    return pokeAgent(ctx, (req.params as { id: string }).id, body.note ?? null);
  });
  app.put('/api/agents/:id', async (req) => {
    const body = z.object({ nickname: z.string().min(1).max(100).optional(), model: z.string().min(1).max(100).optional(), effort: z.string().min(1).max(20).optional() }).parse(req.body);
    return editAgent(ctx, (req.params as { id: string }).id, body);
  });
  // base_url is the agents' address (ORCH_PUBLIC_URL, loopback) for the Models page's launch commands: opened through the
  // reverse proxy, the page's own origin serves no /guide.md or /mcp. No trailing slash: the page appends paths to it.
  app.get('/api/role-models', async () => ({ ...(await roleModelsView(ctx)), base_url: ctx.baseUrl.replace(/\/+$/, '') }));
  app.put('/api/review-mode', async (req) => setReviewMode(ctx, z.object({ mode: z.enum(REVIEW_MODES) }).parse(req.body).mode));
  // The local code review panel: the Client's setting, read by request_code_review when a review is requested.
  app.get('/api/review-panel', async () => reviewPanelView(ctx));
  app.put('/api/review-panel', async (req) => setReviewPanel(ctx, req.body));
  app.post('/api/review-panel/reset', async () => resetReviewPanel(ctx));
  app.get('/api/runtimes', async () => detectedRuntimes(ctx));
  app.put('/api/role-models/:role', async (req) => {
    const body = z.object({ runtime: z.string().min(1).max(40), model: z.string().min(1).max(100), effort: z.string().min(1).max(20) }).parse(req.body);
    return updateRoleModel(ctx, (req.params as { role: string }).role, body);
  });
  app.get('/api/usage', async () => ({ ...(await usageReport(ctx.pool)), limits: await planLimits(ctx.pool, ctx.clock.now()) }));
  // Claude Code's status line receives the plan usage; scripts/claude-statusline.sh forwards it here.
  const window = z.object({ used_percentage: z.number().min(0).max(100), resets_at: z.number().int().positive().optional() });
  app.post('/api/usage/claude', async (req) => {
    const body = z.object({ five_hour: window.optional(), seven_day: window.optional() }).parse(req.body);
    const now = ctx.clock.now();
    for (const [name, w] of Object.entries(body)) {
      if (w) await recordClaudeUsage(ctx.pool, { window: name, used: w.used_percentage, resetsAt: w.resets_at ? new Date(w.resets_at > 1e12 ? w.resets_at : w.resets_at * 1000) : null, at: now, source: 'statusline' });
    }
    return { ok: true };
  });
  app.get('/api/artifacts', async (req) => listArtifacts(ctx.pool, (req.query as { job_id?: string }).job_id));
  app.get('/api/feed', async () => feed(ctx));
  // The room's Overview tab: this initiative's jobs, agents and activity only. Client session route (never in OPEN_API_ROUTES).
  app.get('/api/initiatives/:key/overview', async (req) => initiativeOverview(ctx, keyParam(req)));
  // The PR queue card (src/pr-queue.ts): its rows, and a sync that asks the runner for each open PR (at most once a minute).
  app.get('/api/initiatives/:key/pr-queue', async (req) => prQueueOf(ctx, keyParam(req)));
  app.post('/api/initiatives/:key/pr-queue/sync', async (req) => requestPrQueueSync(ctx, keyParam(req)));
  app.get('/api/map', async () => mapExtras(ctx, opts.transcriptDirs ?? {}));
  app.get('/api/queue', async () => clientQueue(ctx));
  app.get('/api/inbox', async (req) => clientInbox(ctx, (req.query as { read?: string }).read === '1'));
  app.post('/api/inbox/seen', async (req) => markInboxSeen(ctx, z.object({ ids: z.array(z.number().int()).optional() }).parse(req.body ?? {}).ids));
  app.get('/api/finished', async () => clientFinished(ctx));
  app.post('/api/finished/seen', async (req) => markFinishedSeen(ctx, z.object({ ids: z.array(z.string().max(40)).max(100).optional() }).parse(req.body ?? {}).ids));
  // A reap_session launch is cleanup, not resume progress: ResumeSection would otherwise show a queued stop as a
  // resume in progress and disable the button (Copilot review on PR 37, 2026-10-19). A gate_check launch is not an agent
  // resume either (Copilot review on PR 75), and neither is a quote check. All are excluded before recentLaunches' own LIMIT, not by filtering its
  // result, so they cannot push a real resume/switch result out of what is returned.
  app.get('/api/resume', async () => ({ agents: await resumeList(ctx), launches: await recentLaunches(ctx, ['reap_session', 'gate_check', 'quote_check']) }));
  app.post('/api/agents/:id/resume', async (req) => requestResume(ctx, (req.params as { id: string }).id));
  app.post('/api/agents/:id/dismiss-resume', async (req) => dismissResume(ctx, (req.params as { id: string }).id));
  // The host runner authenticates with ORCH_RUNNER_KEY (checked in the onRequest hook above, for every /api/runner/ route).
  // It is not the enrollment key that agents hold: the runner is the only caller that starts processes on the machine.
  app.post('/api/runner/next', async (req) => {
    return { launch: await nextLaunch(ctx) };
  });
  // The runner reports which agent CLIs it found on the machine: a version, or null when one is missing.
  app.post('/api/runner/runtimes', async (req) => {
    // A model id ends up in commands the runner builds, so it must be a plain identifier.
    const model = z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/), label: z.string().max(100), efforts: z.array(z.string().regex(/^[a-z]{1,20}$/)).min(1).max(10) });
    const cli = z.object({ version: z.string().max(100), models: z.array(model).max(60) }).nullable();
    const body = z.object({ 'claude-code': cli, codex: cli, fireworks: cli.optional() }).parse(req.body);
    await recordHostRuntimes(ctx, body);
    return { ok: true };
  });
  app.post('/api/runner/disk', async (req) => {
    const bytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
    await recordHostDisk(ctx, z.object({ free_bytes: bytes, total_bytes: bytes }).parse(req.body));
    return { ok: true };
  });
  // The Claude Code sessions `claude agents --json` lists as busy (only sessionId, status, state). Presence only: no event.
  app.post('/api/runner/busy-sessions', { bodyLimit: BUSY_BODY_LIMIT }, async (req) => {
    const r = await recordBusySessions(ctx, busyReportSchema.parse(req.body));
    return { ok: true, updated: r.updated };
  });
  app.post('/api/runner/:id/done', async (req) => {
    const body = z.object({ result: z.string().max(4000) }).parse(req.body);
    const id = (req.params as { id: string }).id;
    await finishLaunch(ctx, id, body.result);
    // A research run that did not start has no process that will exit, so its run is closed here and its items go back to the inbox.
    if (body.result.startsWith('failed:')) await closeRunOfLaunch(ctx, id, 'failed', body.result);
    return { ok: true };
  });
  // The runner reports when a research run's process exits; a run that never called end_run is closed and its items return to the inbox.
  // A Claude run also sends what it used and the plan windows it saw last, with when it saw them (scripts/claude-stream.ts).
  // Those are parsed and stored on their own, so a bad value or a failed write loses only the numbers, never the exit. The
  // tail can quote what the run read, so credential-like strings are redacted before it is stored as the run's result.
  app.post('/api/runner/:id/exited', async (req) => {
    const id = (req.params as { id: string }).id;
    const body = z.object({ code: z.number().int().nullable(), tail: z.string().max(4000) }).parse(req.body);
    const usage = runExitUsage.safeParse(req.body);
    const windows = runExitWindows.safeParse(req.body);
    const now = ctx.clock.now().getTime();
    try {
      if (windows.success && windows.data.windows_at > now - RUN_READING_MAX_AGE_MS) {
        const at = new Date(Math.min(windows.data.windows_at, now));
        for (const w of windows.data.windows) {
          await recordClaudeUsage(ctx.pool, { window: w.window, used: w.used, resetsAt: w.resets_at ? new Date(w.resets_at * 1000) : null, at, source: 'research' });
        }
      }
      await recordRunExit(ctx, id, usage.success ? usage.data.usage : null);
    } catch (e) {
      console.error('could not store a research run exit report', e);
    }
    await closeRunOfLaunch(ctx, id, body.code === 0 ? 'ended' : 'failed', redactSecrets(`exit ${body.code}\n${body.tail}`));
    return { ok: true };
  });
  // A code reviewer's process ended: the runner posts what it printed. It is untrusted model output; src/code-review.ts
  // parses it and never executes or follows it. stdout is capped by the runner and here (Fastify's body limit is 1 MB).
  // `ranges` (the lines the diff changed) is checked by parseRanges, not here: a bad value is dropped and never fails the review.
  app.post('/api/runner/:id/review-output', async (req) => {
    const body = z.object({ code: z.number().int().nullable(), stdout: z.string().max(600_000), stderr: z.string().max(8000), secs: z.number().min(0).max(1e6), ranges: z.unknown().optional(), rules: z.unknown().optional(), changed_paths: z.unknown().optional() }).parse(req.body);
    await recordReviewOutput(ctx, (req.params as { id: string }).id, body);
    return { ok: true };
  });
  // The runner's merged check finished: its JSON is read in src/initiative-jobs.ts, and only a merged PR marks the gate.
  app.post('/api/runner/:id/gate-output', async (req) => {
    // A deployed check posts a run view with its jobs and steps, so the limit is the runner's DEPLOYED_OUT_MAX (scripts/runner.ts).
    const body = z.object({ code: z.number().int().nullable(), stdout: z.string().max(200_000), stderr: z.string().max(8000) }).parse(req.body);
    return recordGateOutput(ctx, (req.params as { id: string }).id, body);
  });
  // The merged PR's body, read by the runner with the fixed gh argv of prBodyArgs (src/architect-wake.ts).
  // The runner keeps up to 1,000,000 characters of gh's answer. JSON writes a control character as six bytes, so the body can reach
  // 6 MB: the route has a larger limit than the global 1,000,000 bytes (as quote-output does).
  // One open PR of an initiative's queue, read with prQueueArgs (src/pr-queue.ts): the same limits as pr-output.
  app.post('/api/runner/:id/pr-queue-output', { bodyLimit: 8_000_000 }, async (req) => {
    const out = z.object({ code: z.number().int().nullable(), stdout: z.string().max(1_000_000), stderr: z.string().max(8000) });
    // The review threads come from a second read; a runner that sends none leaves the count as it was.
    const body = out.extend({ threads: out.optional() }).parse(req.body);
    return recordPrQueueOutput(ctx, (req.params as { id: string }).id, body);
  });
  app.post('/api/runner/:id/pr-output', { bodyLimit: 8_000_000 }, async (req) => {
    const body = z.object({ code: z.number().int().nullable(), stdout: z.string().max(1_000_000), stderr: z.string().max(8000) }).parse(req.body);
    return recordPrOutput(ctx, (req.params as { id: string }).id, body);
  });
  // The Client's Accept (an escalation: posted as the Client's answer, blocker resolved) and Reopen (a delegated answer
  // becomes an escalation, until Staff's next message on the thread). Client routes, so no OPEN_API_ROUTES entry.
  app.get('/api/initiatives/:key/answers', async (req) => answersOfInitiative(ctx, (await initiativeByKey(ctx.pool, (req.params as { key: string }).key)).id));
  // What waits for the Client in each initiative: the Inbox's Initiatives section, or with ?key= the room's strip.
  // Each initiative with its progress, for Home and the Initiatives page.
  app.get('/api/initiative-summary', async (req) => initiativeSummaries(ctx, includeCancelled(req)));
  app.get('/api/initiative-inbox', async (req) => initiativeInbox(ctx, z.object({ key: z.string().max(64).optional() }).parse(req.query).key));
  app.post('/api/architect-answers/:id/accept', async (req) => acceptEscalation(ctx, (req.params as { id: string }).id));
  app.post('/api/architect-answers/:id/reopen', async (req) => reopenAnswer(ctx, (req.params as { id: string }).id));
  // Auto mode (src/architect-auto.ts): only the Client switches it, and only the Client undoes or approves an auto decision.
  // Client-session routes, so no OPEN_API_ROUTES entry, and the Architect's token cannot reach them.
  app.get('/api/initiatives/:key/auto-mode', async (req) => {
    const i = await initiativeByKey(ctx.pool, (req.params as { key: string }).key);
    return { ...(await autoModeOf(ctx.pool, ctx, i.id)), decisions: await autoDecisionsOf(ctx, i.id) };
  });
  app.post('/api/initiatives/:key/auto-mode', async (req) => setAutoMode(ctx, (req.params as { key: string }).key, z.object({ on: z.boolean() }).parse(req.body).on));
  app.post('/api/architect-answers/:id/undo', async (req) => undoDecision(ctx, (req.params as { id: string }).id));
  app.post('/api/architect-answers/:id/approve', async (req) => approveAnswer(ctx, (req.params as { id: string }).id));
  // The runner's `git show` of a cited line finished: the answer is posted only when the quote is on that line (src/architect-answers.ts).
  app.post('/api/runner/:id/quote-output', { bodyLimit: 2_000_000 }, async (req) => {
    const body = z.object({ code: z.number().int().nullable(), stdout: z.string().max(600_000), stderr: z.string().max(8000) }).parse(req.body);
    return recordQuoteOutput(ctx, (req.params as { id: string }).id, body);
  });
  // The Operator: a Claude Code chat the Client has in the dashboard. The runner owns the process; see src/chat.ts.
  // The Operator's text is strict: a field it does not know (images, for one) is refused, not dropped.
  const chatText = z.object({ text: z.string().max(MAX_CHAT_TEXT * 2) }).strict();
  // Images are base64 here and are checked before decoding (decodeImages, src/chat-images.ts). Only this route takes them.
  const architectText = z.object({
    text: z.string().max(MAX_CHAT_TEXT * 2),
    refs: z.array(RefSchema).max(MAX_REFS).optional(),
    images: z.array(z.object({ data: z.string().max(MAX_IMAGE_B64) })).max(MAX_IMAGES).optional(),
  });
  app.get('/api/chats', async () => listChats(ctx));
  app.post('/api/chats', async (req) => createChat(ctx, chatText.parse(req.body)));
  // A chat's routes, once per kind: `/api/chats` for the Operator, `/api/architect-chats` for an initiative's Architect.
  // Each prefix serves only chats of its kind (assertChatKind), so the Operator page never reads or writes an Architect chat.
  for (const [base, kind] of [['/api/chats', 'operator'], ['/api/architect-chats', 'architect']] as const) {
    app.get(`${base}/:id`, async (req) => {
      const id = (req.params as { id: string }).id;
      await assertChatKind(ctx, id, kind);
      await expireHostActions(ctx, id);
      return getChat(ctx, id, kind);
    });
    // The Client's click on a request card: confirm runs it, deny drops it.
    app.post(`${base}/:id/actions/:actionId`, async (req) => {
      const p = req.params as { id: string; actionId: string };
      const decision = z.object({ decision: z.enum(['confirm', 'deny']) }).parse(req.body).decision;
      await assertChatKind(ctx, p.id, kind);
      return decideAction(ctx, p.id, p.actionId, decision);
    });
    // The Architect's composer may send quote chips (phase 5): the server reads each quote from the stored version.
    // Only the Architect's route has the larger body limit (four images as base64); the Operator's keeps the global 1 MB.
    app.post(`${base}/:id/messages`, kind === 'architect' ? { bodyLimit: ARCHITECT_BODY_LIMIT } : {}, async (req) => {
      const id = (req.params as { id: string }).id;
      if (kind === 'architect') {
        const body = architectText.parse(req.body);
        return architectMessage(ctx, id, { text: body.text, refs: body.refs, images: decodeImages(body.images) });
      }
      return sendChatMessage(ctx, id, chatText.parse(req.body), kind);
    });
    app.post(`${base}/:id/stop`, async (req) => stopChat(ctx, (req.params as { id: string }).id, kind));
    app.get(`${base}/:id/stream`, async (req, reply) => {
      const id = (req.params as { id: string }).id;
      await getChat(ctx, id, kind);
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, streamHead);
      const send = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
      const sub = subscribe(id, send);
      send({ type: 'hello', partial: sub.partial });
      keepStreamAlive(req, res, () => sub.unsubscribe());
    });
  }
  // One image of an Architect chat, for the chat log. The Client session guards it (no OPEN_API_ROUTES entry). The type is the
  // stored one (from the bytes at upload), with nosniff, so a browser draws it as an image and never as a page.
  app.get('/api/architect-chats/:id/images/:imageId', async (req, reply) => {
    const p = req.params as { id: string; imageId: string };
    const image = await architectImage(ctx.pool, p.id, p.imageId);
    reply.header('content-type', image.media_type);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-disposition', 'inline');
    reply.header('cache-control', 'private, max-age=3600');
    return reply.send(image.bytes);
  });
  // The runner takes the Client's messages one at a time and reports what its Claude process says.
  app.post('/api/runner/chat/hello', async (req) => {
    await resetChatStates(ctx);
    return { ok: true };
  });
  app.post('/api/runner/chat/next', async (req, reply) => {
    // A runner that hangs up (it was restarted) must not take a message that nobody will receive.
    const gone = new AbortController();
    reply.raw.on('close', () => gone.abort());
    return { command: await nextCommand(ctx, 20_000, gone.signal) };
  });
  // A fresh token for the process the runner is about to start for this chat. Only its hash is stored; this response is the one time the plain value leaves the server.
  app.post('/api/runner/chat/:id/token', async (req) => ({ token: await issueChatToken(ctx, (req.params as { id: string }).id) }));
  // The process that held the token has ended. Only a token that is still the current one is cleared.
  app.post('/api/runner/chat/:id/token/revoke', async (req) => {
    await revokeChatToken(ctx, (req.params as { id: string }).id, z.object({ token: z.string().min(1).max(200) }).parse(req.body).token);
    return { ok: true };
  });
  app.post('/api/runner/chat/:id/events', async (req) => {
    const body = z
      .object({
        events: z
          .array(
            z.discriminatedUnion('type', [
              z.object({ type: z.literal('session'), session_id: z.string().max(40) }),
              z.object({ type: z.literal('delta'), text: z.string().max(20_000) }),
              z.object({ type: z.literal('message'), role: z.enum(['operator', 'tool', 'system']), text: z.string().max(100_000) }),
              z.object({ type: z.literal('state'), state: z.enum(['idle', 'working', 'stopped']) }),
              z.object({ type: z.literal('usage'), windows: z.array(z.object({ window: z.string().max(20), used: z.number(), resets_at: z.number().nullable() })).max(4) }),
              z.object({ type: z.literal('action_result'), action_id: z.string().max(40), ok: z.boolean(), text: z.string().max(2000) }),
              z.object({ type: z.literal('replies_clear') }),
              z.object({ type: z.literal('compacted') }),
            ]),
          )
          .max(200),
      })
      .parse(req.body);
    const chatId = (req.params as { id: string }).id;
    await ingestChatEvents(ctx, chatId, body.events.filter((e) => e.type !== 'action_result') as Parameters<typeof ingestChatEvents>[2]);
    for (const e of body.events) if (e.type === 'action_result') await finishHostAction(ctx, e.action_id, e.ok, e.text);
    return { ok: true };
  });
  // The Operator's own tools. The token belongs to one chat, so only that chat's process can call them.
  const operatorMcp = async (req: FastifyRequest, reply: FastifyReply) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const chat = token ? await chatByToken(ctx, token) : undefined;
    if (!chat) return reply.code(401).send({ error: 'unauthorized', message: 'The Operator tools need the token of a chat.' });
    const server = buildOperatorServer(ctx, chat.id as string);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };
  app.post('/operator/mcp', operatorMcp);
  app.get('/operator/mcp', operatorMcp);
  app.delete('/operator/mcp', operatorMcp);
  // An Architect's tools: only with the token of an Architect chat, and only for that chat's initiative (src/architect.ts).
  const architectMcp = async (req: FastifyRequest, reply: FastifyReply) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const chat = token ? await chatByToken(ctx, token, 'architect') : undefined;
    if (!chat?.initiative_id) return reply.code(401).send({ error: 'unauthorized', message: 'The Architect tools need the token of an Architect chat.' });
    const server = buildArchitectServer(ctx, chat.id as string, chat.initiative_id as string);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };
  app.post('/architect/mcp', architectMcp);
  app.get('/architect/mcp', architectMcp);
  app.delete('/architect/mcp', architectMcp);
  // Initiatives (docs/plans/initiative-room.md): the Client imports a design and reads the room. Changes to a design come
  // only from a revision the Client confirms in the Architect's chat.
  const keyParam = (req: FastifyRequest) => (req.params as { key: string }).key;
  app.get('/api/initiatives', async (req) => listInitiatives(ctx, includeCancelled(req)));
  // Cancel a project and restore it (src/initiative-cancel.ts, D13). Client-session routes: not in OPEN_API_ROUTES or
  // PUBLIC_OPEN_ROUTES, and no MCP, Architect or Operator tool reaches them.
  app.get('/api/initiatives/:key/cancel-preview', async (req) => cancelPreview(ctx, keyParam(req)));
  app.post('/api/initiatives/:key/cancel', async (req) => {
    const b = z.object({ reason: z.string().max(MAX_CANCEL_REASON).nullish(), jobs: z.array(z.string().max(64)).max(MAX_LISTED), starts: z.array(z.string().max(64)).max(MAX_LISTED) }).strict().parse(req.body ?? {});
    return cancelInitiative(ctx, keyParam(req), b.reason, { jobs: b.jobs, starts: b.starts });
  });
  app.post('/api/initiatives/:key/restore', async (req) => restoreInitiative(ctx, keyParam(req)));
  app.post('/api/initiatives', { bodyLimit: 5_000_000 }, async (req) => importInitiative(ctx, req.body));
  // New initiative from the New job form (C-create): the server makes the key and version 1. A Client-session route (not in
  // OPEN_API_ROUTES), so an agent or the runner cannot call it.
  app.post('/api/initiatives/new', async (req) => createInitiative(ctx, req.body));
  // Retry of the Architect's first message; refused when the chat has any message. Client session only.
  app.post('/api/initiatives/:key/draft', async (req) => requestDraft(ctx, keyParam(req)));
  // One repository's GitHub slug (null or "" clears it). A setting, not a design version. Client session only.
  app.put('/api/initiatives/:key/repos/:slug/github', async (req) =>
    setRepoGithub(ctx, keyParam(req), (req.params as { slug: string }).slug, z.object({ github: z.string().max(200).nullable() }).strict().parse(req.body).github),
  );
  // The settings of a started project (card project-settings, D14): title, limit and repositories. Each writes one settings log row
  // and no design version. Client-session routes only: not in OPEN_API_ROUTES or PUBLIC_OPEN_ROUTES, and no agent tool reaches them.
  const slugParam = (req: FastifyRequest) => (req.params as { slug: string }).slug;
  app.put('/api/initiatives/:key/title', async (req) => setTitle(ctx, keyParam(req), z.object({ title: z.string().max(1000) }).strict().parse(req.body).title));
  app.put('/api/initiatives/:key/cap', async (req) => setCap(ctx, keyParam(req), z.object({ cap: z.number() }).strict().parse(req.body).cap));
  app.put('/api/initiatives/:key/repos/:slug/base', async (req) => setRepoBase(ctx, keyParam(req), slugParam(req), z.object({ base: z.string().max(200) }).strict().parse(req.body).base));
  app.put('/api/initiatives/:key/repos/:slug/deploy', async (req) => setRepoDeploy(ctx, keyParam(req), slugParam(req), z.object({ deploy: z.unknown().refine((v) => v !== undefined, 'Give the deploy settings, or null to clear them.') }).strict().parse(req.body).deploy));
  app.post('/api/initiatives/:key/repos', async (req) => addRepo(ctx, keyParam(req), req.body));
  app.delete('/api/initiatives/:key/repos/:slug', async (req) => removeRepo(ctx, keyParam(req), slugParam(req)));
  // The initiative's Figma link: set, changed or cleared (null or "") by the Client. A setting, not a design version.
  app.put('/api/initiatives/:key/figma', async (req) => setFigma(ctx, keyParam(req), z.object({ url: z.string().max(2000).nullable() }).strict().parse(req.body).url));
  app.get('/api/initiatives/:key', async (req) => {
    const v = (req.query as { version?: string }).version;
    return getInitiative(ctx, keyParam(req), v ? z.coerce.number().int().min(1).parse(v) : undefined);
  });
  app.get('/api/initiatives/:key/versions/:version/diff', async (req) => versionDiff(ctx, keyParam(req), z.coerce.number().int().min(1).parse((req.params as { version: string }).version)));
  app.get('/api/initiatives/:key/revisions/:id', async (req) => revisionView(ctx, keyParam(req), (req.params as { id: string }).id));
  // Download as markdown (phase 5): a Client session route like every /api/ route, so the Architect cannot fetch it.
  app.get('/api/initiatives/:key/versions/:version/markdown', async (req, reply) => {
    const file = await versionMarkdown(ctx, keyParam(req), z.coerce.number().int().min(1).parse((req.params as { version: string }).version));
    reply.header('content-type', 'text/markdown; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="${file.filename}"`);
    return file.body;
  });
  // Job cards (phase 2): the Plan tab, the Start of a ready card (its preview shows the prompt Start sends), and a manual
  // mark of a gate with a reason. The gate key contains colons, so the client encodes it in the path.
  const cardParam = (req: FastifyRequest) => (req.params as { card: string }).card;
  const gateParam = (req: FastifyRequest) => (req.params as { gate: string }).gate;
  app.get('/api/initiatives/:key/jobs', async (req) => cardJobs(ctx, keyParam(req)));
  app.get('/api/initiatives/:key/cards/:card/start', async (req) => previewStart(ctx, keyParam(req), cardParam(req)));
  app.post('/api/initiatives/:key/cards/:card/start', async (req) =>
    {
      const b = z.object({ started_from_version: z.number().int().positive(), base: z.string().max(300).optional() }).parse(req.body);
      return startCard(ctx, keyParam(req), cardParam(req), b.started_from_version, b.base);
    },
  );
  // The Client logs a dismiss of a card's change since its start. A Client route: the Architect cannot dismiss (the session guard).
  app.post('/api/initiatives/:key/cards/:card/dismiss-change', async (req) =>
    dismissCardChange(ctx, keyParam(req), cardParam(req), z.object({ reason: z.string().min(1).max(500) }).parse(req.body).reason),
  );
  // The Client keeps a met gate met through a pending revision that changes its text (the met-gate rule, phase 4).
  app.post('/api/initiatives/:key/revisions/:rev/keep-met', async (req) => {
    const body = z.object({ card_key: z.string().min(1).max(64), gate_key: z.string().min(1).max(160), reason: z.string().min(1).max(500) }).parse(req.body);
    return keepGateMet(ctx, keyParam(req), (req.params as { rev: string }).rev, body.card_key, body.gate_key, body.reason);
  });
  app.post('/api/initiatives/:key/milestones/:ref/start', async (req) => startMilestone(ctx, keyParam(req), (req.params as { ref: string }).ref));
  // Research linked to the initiative (phase 5): the Research tab lists and links reports. Client-session routes (no OPEN_API_ROUTES entry).
  app.get('/api/initiatives/:key/reports', async (req) => reportsOfInitiative(ctx, keyParam(req)));
  app.post('/api/initiatives/:key/reports', async (req) => linkReport(ctx, keyParam(req), z.object({ job_id: z.string().min(1).max(64) }).parse(req.body).job_id));
  app.delete('/api/initiatives/:key/reports/:job', async (req) => unlinkReport(ctx, keyParam(req), (req.params as { job: string }).job));
  app.post('/api/initiatives/:key/cards/:card/gates/:gate/mark', async (req) => markGate(ctx, keyParam(req), cardParam(req), gateParam(req), z.object({ reason: z.string().max(1000) }).parse(req.body).reason));
  // The Client answers an open decision with a click (D9). A Client-session route; no agent tool makes this write.
  app.post('/api/initiatives/:key/open/:id/answer', async (req) => {
    const body = z
      .object({
        version: z.number().int().positive(),
        answer: z.union([z.object({ choice: z.number().int().min(1).max(6) }).strict(), z.object({ rec: z.literal(true) }).strict(), z.object({ text: z.string().max(2000) }).strict()]),
      })
      .strict()
      .parse(req.body);
    return answerOpenBlock(ctx, keyParam(req), (req.params as { id: string }).id, body);
  });
  // Start a job from the dashboard. The server checks the shape of every field; the runner checks the directory exists.
  const jobRequestBody = z.object({
    mode: z.enum(['link', 'prompt']),
    url: z.string().max(MAX_URL + 100).nullish(),
    prompt: z.string().max(MAX_PROMPT + 1000).nullish(),
    repo_path: z.string().max(MAX_PATH + 100),
    base_branch: z.string().max(300).nullish(),
    kind: z.enum(JOB_KINDS).nullish(),
    options: z.object({ sources: z.enum(RESEARCH_SOURCES).nullish(), depth: z.enum(RESEARCH_DEPTHS).nullish() }).nullish(),
  });
  app.get('/api/job-requests', async () => listJobRequests(ctx));
  app.post('/api/job-requests', async (req) => {
    const b = jobRequestBody.parse(req.body);
    return createJobRequest(ctx, { mode: b.mode, url: b.url, prompt: b.prompt, repoPath: b.repo_path, baseBranch: b.base_branch, kind: b.kind, options: b.options });
  });
  app.post('/api/job-requests/:id/retry', async (req) => retryJobRequest(ctx, (req.params as { id: string }).id));
  app.post('/api/job-requests/:id/dismiss', async (req) => dismissJobRequest(ctx, (req.params as { id: string }).id));
  app.post('/api/job-requests/:id/cancel', async (req) => cancelJobRequest(ctx, (req.params as { id: string }).id));
  app.get('/api/research', async () => researchOverview(ctx));
  const personaBody = z.object({ nickname: z.string().min(1).max(100), focus: z.string().min(1).max(PERSONA_FOCUS_MAX, `must be at most ${PERSONA_FOCUS_MAX} characters`), repo_path: z.string().min(1).max(500), runtime: z.enum(['claude-code', 'codex']).optional(), model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/), effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']), kinds: z.array(z.enum(PERSONA_KINDS)).max(PERSONA_KINDS.length).nullish() });
  app.post('/api/research/personas', async (req) => createPersona(ctx, personaBody.parse(req.body)));
  app.put('/api/research/personas/:id', async (req) => updatePersona(ctx, (req.params as { id: string }).id, personaBody.partial().omit({ nickname: true }).extend({ enabled: z.boolean().optional() }).parse(req.body)));
  app.delete('/api/research/personas/:id', async (req) => deletePersona(ctx, (req.params as { id: string }).id));
  // The dashboard pages through the board: the threads of one page, newest message first, and the total.
  const boardQuery = z.object({ job_id: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(25), offset: z.coerce.number().int().min(0).default(0) });
  app.get('/api/board', async (req) => {
    const q = boardQuery.parse(req.query);
    const [threads, total] = await Promise.all([listBoard(ctx.pool, { jobId: q.job_id, limit: q.limit, offset: q.offset }), countBoard(ctx.pool, { jobId: q.job_id })]);
    return { threads, total, offset: q.offset, limit: q.limit };
  });
  // The limit goes into the SQL text, so it must be a plain integer: 1 to 500, default 100. Anything else is a 400, like the board.
  const eventsQuery = z.object({ job_id: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) });
  app.get('/api/events', async (req) => {
    const q = eventsQuery.parse(req.query);
    const rows = await query(
      ctx.pool,
      `SELECT * FROM events ${q.job_id ? 'WHERE job_id = ? OR job_id IN (SELECT id FROM jobs WHERE parent_job_id = ?)' : ''} ORDER BY id DESC LIMIT ${q.limit}`,
      q.job_id ? [q.job_id, q.job_id] : [],
    );
    return rows.map(toEventRow);
  });

  const controlBody = z.object({ action: z.enum(['pause', 'resume', 'cancel']), reason: z.string().nullish() });
  app.post('/api/jobs/:id/control', async (req) => {
    const body = controlBody.parse(req.body);
    return setControl(ctx, (req.params as { id: string }).id, body.action, body.reason ?? null);
  });
  // Refinement of a job that started from a prompt: the Client answers or edits, and only the Client approves.
  // Approve may carry a last answer or edits, which Staff reads while planning instead of refining again.
  const refineBody = z.object({ message: z.string().max(MAX_REFINE_TEXT + 100).optional(), plan: z.string().max(MAX_REFINE_TEXT + 100).optional(), acceptance_criteria: z.string().max(MAX_REFINE_TEXT + 100).optional() });
  app.post('/api/jobs/:id/refine', async (req) => {
    const b = refineBody.parse(req.body);
    return clientRefine(ctx, (req.params as { id: string }).id, { message: b.message, plan: b.plan, acceptanceCriteria: b.acceptance_criteria });
  });
  // A research job's report: the versions, one version with its text, the Client's request for more, and the request to publish one.
  app.get('/api/jobs/:id/reports', async (req) => {
    const id = (req.params as { id: string }).id;
    if (!(await queryOne(ctx.pool, `SELECT id FROM jobs WHERE id = ?`, [id]))) throw notFound(`Job ${id}`);
    return listReports(ctx.pool, id);
  });
  app.get('/api/jobs/:id/reports/:version', async (req) => {
    const p = z.object({ id: z.string().max(40), version: z.coerce.number().int().min(1).max(1_000_000) }).parse(req.params);
    return reportVersion(ctx.pool, p.id, p.version);
  });
  app.post('/api/jobs/:id/report-feedback', async (req) => {
    const b = z.object({ message: z.string().max(MAX_FEEDBACK_CHARS + 100) }).parse(req.body);
    return reportFeedback(ctx, (req.params as { id: string }).id, b.message);
  });
  app.post('/api/jobs/:id/report-publish', async (req) => {
    const b = z.object({ version: z.number().int().min(1) }).parse(req.body);
    return requestPublish(ctx, (req.params as { id: string }).id, b.version);
  });
  app.post('/api/jobs/:id/implement', async (req) => {
    const b = z.object({ version: z.number().int().min(1).nullish(), note: z.string().max(MAX_PROMPT).nullish() }).parse(req.body ?? {});
    return createImplementRequest(ctx, (req.params as { id: string }).id, { version: b.version, note: b.note });
  });
  // Start an initiative from a version of the report: create, link the report and close the research job, then the Architect's first message.
  app.post('/api/jobs/:id/initiative', async (req) => createInitiativeFromReport(ctx, (req.params as { id: string }).id, req.body));
  app.post('/api/jobs/:id/split/approve', async (req) => {
    const b = z.object({ version: z.number().int().min(1) }).parse(req.body);
    return approveSplit(ctx, (req.params as { id: string }).id, b.version);
  });
  app.post('/api/jobs/:id/split/return', async (req) => {
    const b = z.object({ version: z.number().int().min(1), note: z.string().max(MAX_SPLIT_NOTE_CHARS + 100) }).parse(req.body);
    return returnSplit(ctx, (req.params as { id: string }).id, b.version, b.note);
  });
  app.post('/api/jobs/:id/approve', async (req) => {
    const b = refineBody.parse(req.body ?? {});
    return approveRefinement(ctx, (req.params as { id: string }).id, { message: b.message, plan: b.plan, acceptanceCriteria: b.acceptance_criteria });
  });
  app.post('/api/jobs/:id/reopen', async (req) => {
    const body = z.object({ reason: z.string().min(1) }).parse(req.body);
    return reopenForDelivery(ctx, (req.params as { id: string }).id, body.reason);
  });
  app.post('/api/jobs/:id/mark-done', async (req) => {
    const body = z.object({ reason: z.string().min(1) }).parse(req.body);
    return markDone(ctx, (req.params as { id: string }).id, body.reason);
  });
  app.post('/api/jobs/:id/new-staff', async (req) => startStaffForJob(ctx, (req.params as { id: string }).id));
  app.post('/api/jobs/:id/replace-staff', async (req) => replaceStaffForJob(ctx, (req.params as { id: string }).id));
  app.post('/api/jobs/:id/staff', async (req) => {
    const body = z.object({ staff_agent_id: z.string() }).parse(req.body);
    return reassignStaff(ctx, (req.params as { id: string }).id, body.staff_agent_id);
  });

  const messageBody = z.object({
    job_id: z.string().optional(),
    thread_id: z.string().optional(),
    type: z.enum(['discussion', 'reply', 'proposal']).default('discussion'),
    stance: z.enum(STANCES).default('inform'),
    reason: z.string().optional(),
    body: z.string().default(''),
    in_reply_to: z.number().int().optional(),
    mentions: z.array(z.string()).optional(),
    request_id: z.string().optional(),
  });
  app.post('/api/messages', async (req) => {
    const b = messageBody.parse(req.body);
    // Asking agents for their view needs no text of its own.
    const asks = b.mentions?.some((t) => t !== CLIENT_TAG) ?? false;
    const body = !b.body.trim() && asks ? VIEW_REQUEST_BODY : b.body;
    return postMessage(ctx, { kind: 'client' }, { jobId: b.job_id, threadId: b.thread_id, type: b.type, stance: b.stance, reason: b.reason, body, inReplyTo: b.in_reply_to, mentions: b.mentions, requestId: b.request_id });
  });

  const questionBody = z.object({
    job_id: z.string(),
    title: z.string().min(1),
    summary: z.string().optional(),
    question: z.string().min(1),
    why_it_matters: z.string().optional(),
    waiting_work: z.string().optional(),
    options: z.string().optional(),
    window_sec: z.number().int().optional(),
    requires_staff_decision: z.boolean().default(false),
    request_id: z.string().optional(),
  });
  app.post('/api/questions', async (req) => {
    const b = questionBody.parse(req.body);
    return askQuestion(ctx, { kind: 'client' }, { jobId: b.job_id, title: b.title, summary: b.summary, question: b.question, whyItMatters: b.why_it_matters, waitingWork: b.waiting_work, options: b.options, windowSec: b.window_sec, requiresStaffDecision: b.requires_staff_decision, requestId: b.request_id });
  });

  const decisionBody = z.object({ thread_id: z.string(), body: z.string().min(1), rationale: z.string().min(1), considered_message_ids: z.array(z.number().int()).default([]), supersedes_decision_id: z.string().optional() });
  app.post('/api/decisions', async (req) => {
    const b = decisionBody.parse(req.body);
    return recordDecision(ctx, { kind: 'client' }, { threadId: b.thread_id, body: b.body, rationale: b.rationale, consideredMessageIds: b.considered_message_ids, supersedesDecisionId: b.supersedes_decision_id });
  });

  app.post('/api/blockers/:id/resolve', async (req) => {
    const b = z.object({ resolution: z.string().min(1) }).parse(req.body);
    return resolveBlocker(ctx, { kind: 'client' }, { blockerId: (req.params as { id: string }).id, resolution: b.resolution });
  });

  app.post('/api/blockers/:id/dismiss', async (req) => {
    const b = z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {});
    return dismissBlocker(ctx, (req.params as { id: string }).id, b.note);
  });

  // Server-sent events: tells the dashboard what changed. The database stays the record.
  app.get('/api/stream', async (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, streamHead);
    let cursor = Number(req.headers['last-event-id'] ?? 0) || (await latestEventId(ctx.pool));
    let busy = false;
    const push = async () => {
      if (busy) return;
      busy = true;
      try {
        const rows = await query(ctx.pool, `SELECT id, type, job_id, thread_id FROM events WHERE id > ? ORDER BY id LIMIT 500`, [cursor]);
        for (const r of rows) {
          cursor = Number(r.id);
          res.write(`id: ${cursor}\ndata: ${JSON.stringify({ id: cursor, type: r.type, job_id: r.job_id, thread_id: r.thread_id })}\n\n`);
        }
      } catch (error) {
        console.error('sse push failed', error);
      } finally {
        busy = false;
      }
    };
    const onChange = () => void push();
    // A presence change has no event row (src/busy-sessions.ts): a message without an id, so the cursor stays put.
    const onPresence = () => void res.write(`data: ${JSON.stringify({ type: 'presence' })}\n\n`);
    ctx.bus.on('change', onChange);
    ctx.bus.on('presence', onPresence);
    res.write('retry: 2000\n\n');
    keepStreamAlive(req, res, () => {
      ctx.bus.off('change', onChange);
      ctx.bus.off('presence', onPresence);
    });
  });

  // Static dashboard. Unknown paths fall back to index.html for client-side routing.
  app.get('/*', async (req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'not_found', message: 'Unknown API path' });
    const index = join(opts.webDir, 'index.html');
    if (!existsSync(index)) return reply.type('text/plain').send('Dashboard not built. Run: pnpm build:web');
    const rel = normalize(decodeURIComponent((req.params as { '*': string })['*'] || 'index.html')).replace(/^(\.\.[/\\])+/, '');
    const file = join(opts.webDir, rel);
    const target = file.startsWith(opts.webDir) && existsSync(file) && statSync(file).isFile() ? file : index;
    return reply.type(MIME[extname(target)] ?? 'application/octet-stream').send(readFileSync(target));
  });

  return app;
}
