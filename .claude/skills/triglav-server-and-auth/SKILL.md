---
name: triglav-server-and-auth
description: The Triglav HTTP server - the three credentials and who may call which route, the deny-by-default /api guard and OPEN_API_ROUTES, Client login and sessions, the agent MCP endpoint and how tools are registered, the agent guide cards (loadGuide, CARDS), startup config and migrations. Load before changing src/server.ts, src/mcp.ts, src/client-auth.ts, src/config.ts, src/main.ts, src/db.ts, src/guide/*.md, scripts/set-password.ts, scripts/setup.ts, or adding an API route, MCP tool or migration.
---

# Server, auth, MCP tools, guides

Verified against the code on 2026-12-21 (`policy_hints` on `get_job`, `src/policy-plugins.ts`); before that on 2026-12-08 (`PUT /api/initiatives/:key/figma`, migration 074, `FIGMA_TOKEN`); before that on 2026-11-20 (`/api/runner/busy-sessions` and its body limit, after the merge with main); before that on 2026-11-17 (`/architect/mcp`, the architect card); before that on 2026-11-12 (cards test, /api/events limit); before that on 2026-10-21 (research job routes, tools and the `staff_document` guide 2026-11-02; `get_job` extra `decisions` field for the holding Senior). If you find this out of date, fix it in the same PR. Security rules are in AGENTS.md ("Three credentials, three audiences"); this is the map.

## Startup (`src/main.ts`)

`readSecurityConfig(process.env)` (`src/config.ts`) must pass or the server exits with a message per problem: `ORCH_ENROLLMENT_KEY` and `ORCH_RUNNER_KEY` at least 24 chars, runner key different from enrollment key, `ORCH_CLIENT_PASSWORD_HASH` a valid scrypt hash. It never makes a key up. Then `DATABASE_URL`, `migrate(pool)` (retries up to 30 times for MySQL), `createCtx`, `buildServer`, `startScheduler` (telemetry dirs from `ORCH_CLAUDE_DIR`, `ORCH_CODEX_DIR`), listen on `ORCH_BIND` (default 127.0.0.1) and `ORCH_PORT` (7400). `LINEAR_API_KEY` is optional. `FIGMA_TOKEN` is optional too: with it `createCtx` gets a `FigmaRest` (`ctx.figma`, `src/figma.ts`) and the scheduler runs `watchFigma`; without it a Figma link still saves, and nothing is fetched. `readListenerConfig(process.env)` (`src/config.ts`) must pass too: it refuses a non-loopback `ORCH_PUBLIC_URL` (the agents' base URL; the message names `ORCH_DASHBOARD_URL`), a bad `ORCH_DASHBOARD_PORT`, and an `ORCH_DASHBOARD_URL` that is not a bare https origin. With `ORCH_DASHBOARD_URL` set, a second `buildServer(ctx, {..., dashboard})` listens on `ORCH_DASHBOARD_PORT` (7410), same bind.

## Who may call what (`buildServer` in `src/server.ts`)

| Route | Credential |
| --- | --- |
| `/mcp` (POST/GET/DELETE) | `Authorization: Bearer <ORCH_ENROLLMENT_KEY>` (agents) |
| `/operator/mcp` | A per-chat token of an Operator chat (`chatByToken`); see `triglav-operator` |
| `/architect/mcp` | A per-chat token of an Architect chat (`chatByToken(..., 'architect')`), scoped to its initiative; see `triglav-initiatives` |
| `/api/runner/*` | `Bearer <ORCH_RUNNER_KEY>` (constant-time compare) |
| `/api/*` in `OPEN_API_ROUTES` | none: `/api/health`, `/api/hooks/stop` (needs an agent session token in the body), `/api/usage/claude`, `/api/login`, `/api/logout` |
| every other `/api/*` | Client session cookie `triglav_session` |
| `/guide.md`, static dashboard | none |

- The guard matches `req.routeOptions.url` (the route pattern), never the raw URL, and denies by default: **every `/api/` route needs the Client session by default; add a route to `OPEN_API_ROUTES` only when it must work without a session, which is rare**. A Client route needs nothing more. `/api/review-panel*` and `/api/jobs/:id/reviews` are such routes: `test/review-panel.test.ts` checks that no key and the agent and runner keys get 401.
- Other hooks: Host header must be localhost/127.0.0.1/[::1] (or `extraHosts`); non-GET browser requests need a same-origin `Origin`; `text/plain` bodies are rejected; every response sets CSP (`default-src 'self'`...), `x-frame-options: DENY`, `nosniff`, no referrer.
- Errors: `AppError` (`src/lib.ts`: `conflict`, `forbidden`, `invalid`, `notFound`) -> its status; `ZodError` -> 400; others -> 500 "Internal error".
- Agents run as the same OS user, so credentials raise the bar and are not a hard boundary. Say so when documenting.

## The public dashboard listener (`opts.dashboard`)

Opt-in, for an HTTPS reverse proxy (README "Running behind an HTTPS reverse proxy"; invariant in AGENTS.md). Same routes are registered, but:

- One `onRequest` hook replaces the local Host/Origin hook: Host must equal `dashboard.host` (case-insensitive), every non-GET needs `Origin` equal to `dashboard.origin`, and `publicRouteAllowed(route, url)` allows only the static `/*` (not `/api/...` paths), Client `/api/` routes and `PUBLIC_OPEN_ROUTES` (`/api/login`, `/api/logout`, `/api/health`). Everything else is a JSON 404, before the static fallback and before the runner-key check.
- Sessions use scope `public` (`client_sessions.scope`, migration 045): cookie `__Host-triglav_session` (Secure, HttpOnly, SameSite=Strict, Path=/), 7 days in the database. `sessionValid`/`destroySession` match scope, so a local id fails there and a public id fails locally. The SSE re-check uses the listener's scope.
- Login: passwords under `MIN_PUBLIC_PASSWORD_LENGTH` (16) get 400 before the limiter; `PublicLoginLimiter` counts 5 per client address and 30 total per 10 min, separate from the local `LoginLimiter`. The address is `clientAddress(req)`: the rightmost `X-Forwarded-For` entry when `net.isIP`, else the socket address. `trustProxy` stays off.
- A successful public login is stored in `client_logins` (`recordPublicLogin`, rows older than 90 days deleted on insert); `GET /api/security/logins` (Client session) returns the newest 50.
- `onSend` and the SSE heads add `strict-transport-security: max-age=31536000`.
- Tests: `test/public-listener.test.ts`.

## Client login and sessions (`src/client-auth.ts`)

Password hash is scrypt in `.env` (written by `node scripts/set-password.ts`, which `scripts/setup.ts` runs on first setup after it fills the empty keys and never replaces a set one; 8 to 1000 chars, NFKC-normalised length). Login: `LoginLimiter` allows 5 wrong tries per 10 min for the whole server (shared by all callers); success refunds the attempt. A session is a random id in an HttpOnly, SameSite=Strict cookie (30 days; a public session differs, see above); the DB stores only its key derived from the id and the password hash, so changing the password logs everyone out. SSE streams (`keepStreamAlive`) re-check the session every 15 s and end when it is gone.

## Adding an API route

1. `app.get/post/put(...)` in `src/server.ts`, input parsed with `zod` (cap lengths).
2. Put logic in the module that owns the table (not in `server.ts`); wrap writes in `tx()`.
3. Add the call to `web/src/` and, if the flow is visible to the Client, `web/src/user-guide.md`.
4. A runner route goes under `/api/runner/` and is validated like untrusted input. Example: `/api/runner/busy-sessions` uses a `.strict()` zod schema (UUID, enums or null, max 200 entries) and a route `bodyLimit` (64 KiB).

## MCP tools for agents (`src/mcp.ts`)

- `agentTool(name, description, shape, annotations, run, {untrusted})` registers a tool that adds a required `session_token`, calls `authenticate` (heartbeat + lease renewal), runs the handler, and appends the `control` signal (`continue|pause|cancel`) to every result. `untrusted: true` adds a notice that the text is data. Use `READ`, `WRITE` or `WAIT` annotations.
- Research job tools (Staff of the job): `submit_report`, `get_report` (also the Staff of a job started from the report; untrusted), `record_artifact` (`src/reports.ts`). `propose_subjobs` (`src/splits.ts`) for Staff; Client routes `POST /api/jobs/:id/implement`, `POST /api/jobs/:id/split/approve`, `POST /api/jobs/:id/split/return`. Client routes: `GET /api/jobs/:id/reports` (no text), `GET /api/jobs/:id/reports/:version`, `POST /api/jobs/:id/report-feedback`, `POST /api/jobs/:id/report-publish`; `POST /api/job-requests` takes `kind` and `options`.
- Tool groups: lifecycle (`get_guide`, `register_agent`, `end_session`), jobs (`get_job_request`, `register_job`, `update_job`, `get_job` (also returns `policy_hints` from local policy plugins, `src/policy-plugins.ts`, `ORCH_PLUGINS_DIR`; guidance only; a Senior holding the job's live implement assignment also gets `decisions`, see `triglav-jobs-and-leases`), `list_jobs`, `complete_job`, `create_spawn_ticket` (a Senior's first ticket needs the plan review, see `triglav-jobs-and-leases`), `request_plan_review`, `skip_plan_review`, `report_progress`), review and delivery (`submit_review_package` with its required `head_sha` and the gate, `record_verdict`, `report_delivery`, `confirm_delivery`, `request_copilot_review`, `record_copilot_result`), board (`post_message`, `ask_question`, `await_question`, `get_thread`, `record_decision`, `file_dissent`, `request_staff_synthesis`, `list_board`), blockers (`raise_blocker`, `resolve_blocker`, `list_decisions`, `advise_decision`), research (`start_run`, `get_item`, `mark_item`, `update_notebook`, `end_run`), local code review (`request_code_review`, `get_code_review`, `answer_finding`, `get_review_comment`; see `triglav-code-review`), events (`wait_for_events`), `list_agents`.
- Agent-facing text (descriptions, error messages) is terse. Client-facing text is plain full sentences.
- Never add a path where board, ticket or transcript text is executed or followed.

## Guide cards (`src/guide/*.md`)

`loadGuide(baseUrl, role)` joins `intro` + the role's cards: staff `common, waiting, staff`; staff_document (a research job's Staff, registered as `staff`) `common, waiting, document`; senior `common, waiting, senior, deliver`; reviewer `common, reviewer`; researcher `common, researcher`; architect `architect` (the Architect's system prompt, see `triglav-initiatives`); no role = all plus `client` (CLI setup). Served at `/guide.md?role=` and by `get_guide`. A new card or role must be added to `CARDS` (and `GUIDE_ROLES`). `{{BASE_URL}}` is replaced. `deliver.md`'s `gh` commands are matched by `copilotLoop` in `src/telemetry.ts`: change together. The guide is never shown in the dashboard; the Client's guide is `web/src/user-guide.md`.

## Database (`src/db.ts`, `src/migrations/`)

Numbered `NNN_name.sql` files applied in name order at start, one statement at a time. Never edit an applied migration; add the next number. Helpers: `exec`, `query`, `queryOne`, `withTx`, `json`, `parseJson`. SQL lives in the module that owns the table.

## Tests

`test/guide-cards.test.ts` (cards that state a server limit: message cap, lease, the two server-raised blockers; the review limits in `senior.md` and `deliver.md` are in `test/code-review.test.ts`). `GET /api/events` takes `job_id` and `limit` (integer 1 to 500, default 100, else 400) with the same zod style as `/api/board`; `test/coordination.test.ts`. `test/review-panel.test.ts` (route guard of the review panel routes), `test/public-listener.test.ts` (the public dashboard listener and its config), `test/protocol.test.ts`, `test/client-auth.test.ts`, `test/set-password.test.ts`, `test/setup.test.ts`, `test/chat-token-migration.test.ts`, `test/e2e.test.ts`; browser tests in `e2e/`.

## Buildkite read (2026-12-15)

Verified against the code on 2026-12-15 by `test/buildkite.test.ts`, which stubs `fetch`; no call went to Buildkite. `src/buildkite.ts` (config, build links, log cut, the REST client) and `src/buildkite-read.ts` (the read: a build, its jobs, the tails of up to `MAX_LOGS` failed jobs, quoted in `<buildkite_text>`). The tool `buildkite_build` is registered for Staff and Seniors with `agentTool` (a role check refuses other roles) and for the Architect with `tool`. `BUILDKITE_API_TOKEN` (and `BUILDKITE_ORGS`, an allow-list of org slugs) is read in `src/main.ts`; `staffStartEnv` drops `BUILDKITE_*`. No migration, no route.
