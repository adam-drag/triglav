import { randomBytes } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import mysql from 'mysql2/promise';
import { hashPassword } from '../src/client-auth.ts';
import { createCtx, type Ctx } from '../src/context.ts';
import { createPool, exec, migrate } from '../src/db.ts';
import { newId, type Clock } from '../src/lib.ts';
import type { LinearSource, LinearTree } from '../src/linear.ts';
import type { FigmaMeta, FigmaNode, FigmaSource } from '../src/figma.ts';
import { AppError } from '../src/lib.ts';

export const TEST_DB_URL = process.env.ORCH_TEST_DATABASE_URL;

export class FakeClock implements Clock {
  private t: number;
  constructor(iso = '2026-10-07T10:00:00.000Z') {
    this.t = Date.parse(iso);
  }
  now() {
    return new Date(this.t);
  }
  set(iso: string) {
    this.t = Date.parse(iso);
  }
  advance(seconds: number) {
    this.t += seconds * 1000;
  }
}

export class FakeLinear implements LinearSource {
  trees = new Map<string, LinearTree>();
  down = false;
  add(tree: LinearTree) {
    this.trees.set(tree.identifier, tree);
    this.trees.set(tree.id, tree);
  }
  async fetchTree(id: string): Promise<LinearTree> {
    if (this.down) throw Object.assign(new Error('Linear down'), { code: 'linear_unavailable' });
    const tree = this.trees.get(id);
    if (!tree) throw new Error(`no issue ${id}`);
    return structuredClone(tree);
  }
}

/** A Figma file in memory: its name and last change, its pages, and its nodes. `error` makes the next call fail. */
export class FakeFigma implements FigmaSource {
  meta: FigmaMeta = { name: 'Manufacturing', lastModified: '2026-12-01T10:00:00.000Z' };
  error: Error | null = null;
  calls = 0;
  doc: FigmaNode = { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', name: 'Cover', type: 'CANVAS', children: [{ id: '2:2', name: 'Home', type: 'FRAME' }] }] };
  nodes: Record<string, FigmaNode> = {};
  async fileMeta(): Promise<FigmaMeta> {
    this.calls++;
    if (this.error) throw this.error;
    return this.meta;
  }
  async overview(): Promise<FigmaNode> {
    if (this.error) throw this.error;
    return this.doc;
  }
  async node(_key: string, id: string): Promise<FigmaNode> {
    if (this.error) throw this.error;
    const n = this.nodes[id];
    if (!n) throw new AppError('not_found', 'Figma has no node with that id in this file.', 404);
    return n;
  }
}

export function issue(identifier: string, title: string, extra: Partial<LinearTree> = {}) {
  return { id: `uuid-${identifier}`, identifier, title, description: `${title} description`, url: `https://linear.app/t/issue/${identifier}`, state: 'Todo', updatedAt: '2026-10-07T09:00:00.000Z', ...extra };
}

/** A fresh database per test file, dropped at the end. */
export async function createTestCtx(linear: LinearSource | null = new FakeLinear(), figma: FigmaSource | null = null) {
  if (!TEST_DB_URL) throw new Error('ORCH_TEST_DATABASE_URL is not set');
  const name = `orch_t_${randomBytes(4).toString('hex')}`;
  const admin = await mysql.createConnection({ uri: TEST_DB_URL });
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(TEST_DB_URL);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString());
  await migrate(pool);
  const clock = new FakeClock();
  const ctx: Ctx = createCtx({ pool, clock, linear, figma, baseUrl: 'http://localhost:7400' });
  return {
    ctx,
    clock,
    linear: linear as FakeLinear,
    figma: figma as FakeFigma | null,
    async close() {
      await pool.end();
      const a = await mysql.createConnection({ uri: TEST_DB_URL });
      await a.query(`DROP DATABASE ${name}`);
      await a.end();
    },
  };
}

export const TEST_ENROLLMENT_KEY = 'test-enrollment-key-0123456789abcdef';
export const TEST_RUNNER_KEY = 'test-runner-key-fedcba9876543210ff';
export const TEST_PASSWORD = 'test-dashboard-password';
let passwordHash: Promise<string> | undefined;
/** The scrypt hash of TEST_PASSWORD, made once per test file. */
export const testPasswordHash = () => (passwordHash ??= hashPassword(TEST_PASSWORD));

/** The options buildServer needs for the three credentials. */
export async function testServerKeys() {
  return { enrollmentKey: TEST_ENROLLMENT_KEY, runnerKey: TEST_RUNNER_KEY, passwordHash: await testPasswordHash() };
}

/** Logs in through the login route and returns the session cookie, as the browser would send it. */
export async function loginCookie(app: FastifyInstance, password = TEST_PASSWORD): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { password } });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  return String(res.headers['set-cookie']).split(';')[0]!;
}

/** `app.inject` with a session cookie, for the Client's calls. */
export const asClient = (app: FastifyInstance, cookie: string) => ({
  inject: (o: InjectOptions) => app.inject({ ...o, headers: { cookie, ...(o.headers as Record<string, string> | undefined) } } as InjectOptions),
});

/** The head sha the gate helpers use unless a test names one. */
export const GATE_HEAD = 'f'.repeat(40);

/** Records a finished local code review with the verdict ok on `headSha`, so the review gate passes there. Returns the sha. */
export async function passGate(ctx: Ctx, jobId: string, requestedBy: string, headSha = GATE_HEAD, baseSha = '0'.repeat(40)): Promise<string> {
  await exec(
    ctx.pool,
    `INSERT INTO code_reviews (id, job_id, requested_by, worktree, base_sha, head_sha, round_no, status, verdict, created_at, finished_at) VALUES (?, ?, ?, '/wt', ?, ?, 1, 'done', 'ok', ?, ?)`,
    [newId('crv'), jobId, requestedBy, baseSha, headSha, ctx.clock.now(), ctx.clock.now()],
  );
  return headSha;
}
