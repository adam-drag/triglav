import { describe, expect, it } from 'vitest';
import {
  areaOf,
  ciOf,
  dueInitiatives,
  isStale,
  jiraKeyOf,
  judgementErrors,
  JudgementItemSchema,
  migrationsOf,
  overlapOf,
  parsePrQueueOutput,
  prQueueArgs,
  isBotLogin,
  queueChanges,
  openHumanThreads,
  reviewOf,
  syncAllowed,
  threadsArgs,
  WAKE_WINDOW_MS,
} from '../src/pr-queue-facts.ts';

const SHA = 'a'.repeat(40);
const base = { state: 'OPEN', isDraft: false, reviews: [], headRefOid: SHA, mergedAt: null, title: 'Add table', files: [{ path: 'apps/api/x.go' }], statusCheckRollup: [] };
const run = (conclusion: string | null, status = 'COMPLETED', name = 'unit') => ({ __typename: 'CheckRun', name, status, conclusion });

describe('prQueueArgs', () => {
  it('builds the fixed gh pr view argv with the queue fields', () => {
    expect(prQueueArgs(1201, 'acme/app')).toEqual(['pr', 'view', '1201', '-R', 'acme/app', '--json', 'state,isDraft,reviews,headRefOid,mergedAt,title,files,statusCheckRollup']);
  });
  it('refuses a number that is not a positive integer and a slug that is not owner/name', () => {
    expect(() => prQueueArgs(0, 'acme/app')).toThrow();
    expect(() => prQueueArgs(1.5, 'acme/app')).toThrow();
    expect(() => prQueueArgs(12, '--help')).toThrow();
    expect(() => prQueueArgs(12, 'acme/app; rm')).toThrow();
  });
});

describe('parsePrQueueOutput', () => {
  it('reads a complete answer', () => {
    expect(parsePrQueueOutput(JSON.stringify(base))?.isDraft).toBe(false);
  });
  it('refuses text that is not JSON, a bad sha and an unknown state', () => {
    expect(parsePrQueueOutput('not json')).toBeNull();
    expect(parsePrQueueOutput(JSON.stringify({ ...base, headRefOid: 'xyz' }))).toBeNull();
    expect(parsePrQueueOutput(JSON.stringify({ ...base, state: 'DRAFT' }))).toBeNull();
  });
});

describe('ciOf', () => {
  it('is missing with no check at all, never pass', () => {
    expect(ciOf([])).toEqual({ ci: 'missing', failed: [] });
    expect(ciOf(null)).toEqual({ ci: 'missing', failed: [] });
  });
  it('passes when every check succeeded or was skipped', () => {
    expect(ciOf([run('SUCCESS'), run('SKIPPED', 'COMPLETED', 'lint')]).ci).toBe('pass');
  });
  it('fails and names the failing checks, even while another still runs', () => {
    expect(ciOf([run('FAILURE', 'COMPLETED', 'e2e'), run(null, 'IN_PROGRESS', 'lint')])).toEqual({ ci: 'fail', failed: ['e2e'] });
  });
  it('is pending while a check runs and nothing failed', () => {
    expect(ciOf([run('SUCCESS'), run(null, 'IN_PROGRESS', 'build')]).ci).toBe('pending');
  });
  it('reads commit statuses too', () => {
    expect(ciOf([{ context: 'ci/legacy', state: 'PENDING' }]).ci).toBe('pending');
    expect(ciOf([{ context: 'ci/legacy', state: 'ERROR' }])).toEqual({ ci: 'fail', failed: ['ci/legacy'] });
  });
});

describe('areaOf', () => {
  it('uses the default prefixes: api, go-store and migrations are backend; web and mobile are frontend', () => {
    expect(areaOf(['apps/api/a.go'])).toBe('backend');
    expect(areaOf(['packages/go-store/b.go'])).toBe('backend');
    expect(areaOf(['migrations/0412.sql'])).toBe('backend');
    expect(areaOf(['apps/web/c.tsx'])).toBe('frontend');
    expect(areaOf(['apps/mobile/d.tsx'])).toBe('frontend');
  });
  it('is both when the paths cross, and other when no path matches', () => {
    expect(areaOf(['apps/api/a.go', 'apps/web/c.tsx'])).toBe('both');
    expect(areaOf(['README.md'])).toBe('other');
  });
});

describe('migrationsOf and jiraKeyOf', () => {
  it('lists the migration files only', () => {
    expect(migrationsOf(['migrations/0412_a.sql', 'apps/api/x.go'])).toEqual(['migrations/0412_a.sql']);
  });
  it('reads the Jira key from the title', () => {
    expect(jiraKeyOf('CKO-214 Add payment table')).toBe('CKO-214');
    expect(jiraKeyOf('Add payment table')).toBeNull();
  });
});

describe('overlapOf', () => {
  it('flags two open PRs that change the same file, in both directions', () => {
    const m = overlapOf([
      { number: 1202, paths: ['internal/checkout/handler.go', 'a.go'] },
      { number: 1205, paths: ['internal/checkout/handler.go'] },
      { number: 1206, paths: ['b.md'] },
    ]);
    expect(m.get(1202)).toEqual([{ pr: 1205, paths: ['internal/checkout/handler.go'] }]);
    expect(m.get(1205)).toEqual([{ pr: 1202, paths: ['internal/checkout/handler.go'] }]);
    expect(m.has(1206)).toBe(false);
  });
});

describe('syncAllowed', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  it('allows the first sync and one a minute after the last', () => {
    expect(syncAllowed(null, now)).toBe(true);
    expect(syncAllowed(new Date(now.getTime() - 60_000), now)).toBe(true);
  });
  it('refuses a second sync within the minute', () => {
    expect(syncAllowed(new Date(now.getTime() - 59_999), now)).toBe(false);
  });
});

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const item = (over: Record<string, unknown> = {}) => ({
  pr: 1201, position: 1, risk: 'low', risk_note: 'Additive table.', client_calls: [], merge_condition: 'none', checked_at_sha: HEAD_A, ...over,
});

describe('update_pr_queue input', () => {
  const queue = [{ number: 1201, head: HEAD_A }, { number: 1202, head: HEAD_B }];
  it('accepts a judgement of an open read PR at its current head', () => {
    expect(judgementErrors([item()] as never, queue)).toEqual([]);
  });
  it('refuses a PR that is not an open read PR of the initiative', () => {
    expect(judgementErrors([item({ pr: 9999 })] as never, queue)[0]).toMatch(/not an open PR of this initiative/);
  });
  it('refuses a sha that is not the PR head now, and says which head it is', () => {
    const errs = judgementErrors([item({ pr: 1202, checked_at_sha: HEAD_A })] as never, queue);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/is at head bbbbbbb/);
  });
  it('refuses the same PR twice and the same position twice in one call', () => {
    expect(judgementErrors([item(), item()] as never, queue).length).toBeGreaterThanOrEqual(2);
    expect(judgementErrors([item({ pr: 1201, position: 2 }), item({ pr: 1202, position: 2, checked_at_sha: HEAD_B })] as never, queue).join(' ')).toMatch(/Position 2 is given twice/);
  });
  it('validates the shape: risk is low, medium or high, a sha is 40 hex digits, client calls are at most four', () => {
    expect(JudgementItemSchema.safeParse(item({ risk: 'critical' })).success).toBe(false);
    expect(JudgementItemSchema.safeParse(item({ checked_at_sha: 'abc' })).success).toBe(false);
    expect(JudgementItemSchema.safeParse(item({ client_calls: ['a', 'b', 'c', 'd', 'e'] })).success).toBe(false);
    expect(JudgementItemSchema.safeParse(item()).success).toBe(true);
  });
});

describe('stale judgement', () => {
  it('is stale once the head moved after it was written, and fresh while it did not', () => {
    expect(isStale(HEAD_A, HEAD_B)).toBe(true);
    expect(isStale(HEAD_A, HEAD_A)).toBe(false);
  });
  it('is not stale when the head is unknown (never invented)', () => {
    expect(isStale(HEAD_A, null)).toBe(false);
  });
});

describe('queueChanges (what can change an opinion)', () => {
  const next = (over: Record<string, unknown> = {}) => ({ number: 1202, state: 'OPEN', head: HEAD_A, ci: 'pass' as const, files: ['a.go'], ...over });
  const prev = (over: Record<string, unknown> = {}) => ({ state: 'OPEN', head: HEAD_A, ci: 'pass' as const, files: ['a.go'], ...over });
  it('a PR the queue has not seen before is a new change', () => {
    expect(queueChanges(null, next(), []).map((c) => c.kind)).toEqual(['new']);
  });
  it('a new head is a change', () => {
    expect(queueChanges(prev(), next({ head: HEAD_B }), []).map((c) => c.kind)).toEqual(['new_head']);
  });
  it('a merge is a change', () => {
    expect(queueChanges(prev(), next({ state: 'MERGED' }), []).map((c) => c.kind)).toEqual(['merged']);
  });
  it('CI going from pass to fail, and back, is a change', () => {
    expect(queueChanges(prev(), next({ ci: 'fail' }), []).map((c) => c.kind)).toEqual(['ci']);
    expect(queueChanges(prev({ ci: 'fail' }), next({ ci: 'pass' }), []).map((c) => c.kind)).toEqual(['ci']);
  });
  it('pending to pending, and pending to pass, is not a change', () => {
    expect(queueChanges(prev({ ci: 'pending' }), next({ ci: 'pending' }), [])).toEqual([]);
    expect(queueChanges(prev({ ci: 'pending' }), next({ ci: 'pass' }), [])).toEqual([]);
  });
  it('a new overlap is a change, an old overlap is not', () => {
    const others = [{ number: 1205, files: ['a.go'] }];
    expect(queueChanges(prev({ files: ['x.go'] }), next({ files: ['a.go'] }), others).map((c) => c.kind)).toEqual(['overlap']);
    expect(queueChanges(prev({ files: ['a.go'] }), next({ files: ['a.go', 'z.go'] }), others)).toEqual([]);
  });
  it('an unchanged PR is no change', () => {
    expect(queueChanges(prev(), next(), [])).toEqual([]);
  });
});

describe('the wake window', () => {
  const t0 = new Date('2026-12-15T10:00:00Z');
  it('ten changes in two minutes give one due initiative, once the window is over', () => {
    const events = Array.from({ length: 10 }, (_, i) => ({ initiative_id: 'ini_1', at: new Date(t0.getTime() + i * 10_000) }));
    const oldest = [{ initiative_id: 'ini_1', at: new Date(Math.min(...events.map((e) => e.at.getTime()))) }];
    expect(dueInitiatives(oldest, new Date(t0.getTime() + 60_000))).toEqual([]);
    expect(dueInitiatives(oldest, new Date(t0.getTime() + WAKE_WINDOW_MS))).toEqual(['ini_1']);
  });
  it('each initiative is due on its own window', () => {
    const oldest = [
      { initiative_id: 'a', at: t0 },
      { initiative_id: 'b', at: new Date(t0.getTime() + 200_000) },
    ];
    expect(dueInitiatives(oldest, new Date(t0.getTime() + 130_000))).toEqual(['a']);
  });
});

describe('approval counts only people', () => {
  const rv = (login: string | null, state: string, oid = HEAD_A, at = '2026-12-15T10:00:00Z') => ({
    author: login === null ? null : { login }, state, commit: { oid }, submittedAt: at,
  });
  it('a bot is not a person: Copilot and [bot] logins are recognised, a person is not', () => {
    expect(isBotLogin('copilot-pull-request-reviewer[bot]')).toBe(true);
    expect(isBotLogin('Copilot')).toBe(true);
    expect(isBotLogin('github-actions[bot]')).toBe(true);
    expect(isBotLogin('adam-drag')).toBe(false);
    expect(isBotLogin('cursor')).toBe(true);
    expect(isBotLogin('Cursor')).toBe(true);
    expect(isBotLogin('cursorfan')).toBe(false);
  });
  it('a bot approval alone is not approved', () => {
    expect(reviewOf([rv('copilot-pull-request-reviewer[bot]', 'APPROVED'), rv('Copilot', 'APPROVED')], HEAD_A)).toEqual({ state: 'none', approvers: [], changers: [] });
  });
  it('a plain-named bot approval (Cursor) alone is not approved', () => {
    expect(reviewOf([rv('cursor', 'APPROVED')], HEAD_A)).toEqual({ state: 'none', approvers: [], changers: [] });
  });
  it('a real person approving the current head is approved, and is named', () => {
    expect(reviewOf([rv('alice', 'APPROVED')], HEAD_A)).toEqual({ state: 'approved', approvers: ['alice'], changers: [] });
  });
  it('an approval on an older commit does not count', () => {
    expect(reviewOf([rv('alice', 'APPROVED', HEAD_B)], HEAD_A).state).toBe('none');
  });
  it('a later changes request from the same person replaces their approval', () => {
    const r = reviewOf([rv('alice', 'APPROVED', HEAD_A, '2026-12-15T10:00:00Z'), rv('alice', 'CHANGES_REQUESTED', HEAD_A, '2026-12-15T11:00:00Z')], HEAD_A);
    expect(r).toEqual({ state: 'changes_requested', approvers: [], changers: ['alice'] });
  });
  it('a comment does not change an approval, and a dismissed review clears it', () => {
    expect(reviewOf([rv('alice', 'APPROVED'), rv('alice', 'COMMENTED', HEAD_A, '2026-12-15T12:00:00Z')], HEAD_A).state).toBe('approved');
    expect(reviewOf([rv('alice', 'APPROVED'), rv('alice', 'DISMISSED', HEAD_A, '2026-12-15T12:00:00Z')], HEAD_A).state).toBe('none');
  });
  it('a changes request from a person blocks even with another person approving', () => {
    const r = reviewOf([rv('alice', 'APPROVED'), rv('bob', 'CHANGES_REQUESTED')], HEAD_A);
    expect(r).toEqual({ state: 'changes_requested', approvers: ['alice'], changers: ['bob'] });
  });
  it('a ghost reviewer (no author) counts for nothing', () => {
    expect(reviewOf([rv(null, 'APPROVED')], HEAD_A).state).toBe('none');
  });
});

describe('threadsArgs', () => {
  it('builds the fixed graphql read with the owner, name and number as variables', () => {
    const a = threadsArgs(1201, 'acme/app');
    expect(a.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(a).toEqual(expect.arrayContaining(['-f', 'owner=acme', 'name=app', '-F', 'number=1201']));
    expect(a.find((x) => x.startsWith('query='))).toMatch(/reviewThreads\(first: 100\).*isResolved/);
  });
  it('refuses a bad number or slug', () => {
    expect(() => threadsArgs(0, 'acme/app')).toThrow();
    expect(() => threadsArgs(3, 'acme')).toThrow();
  });
});

describe('openHumanThreads', () => {
  const thread = (login: string | null, isResolved = false) => ({ isResolved, comments: { nodes: [{ author: login === null ? null : { login } }] } });
  const out = (nodes: unknown[], totalCount = nodes.length) =>
    JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount, nodes } } } } });
  it('counts unresolved threads per person, most first', () => {
    const r = openHumanThreads(out([thread('bhargysh-sc'), thread('bhargysh-sc'), thread('bhargysh-sc'), thread('bhargysh-sc'), thread('alice')]));
    expect(r).toEqual({ by: [{ login: 'bhargysh-sc', count: 4 }, { login: 'alice', count: 1 }], truncated: false });
  });
  it('leaves out resolved threads, bot threads and threads without an author', () => {
    const r = openHumanThreads(out([thread('alice', true), thread('cursor'), thread('copilot-pull-request-reviewer[bot]'), thread(null), thread('bob')]));
    expect(r).toEqual({ by: [{ login: 'bob', count: 1 }], truncated: false });
  });
  it('is empty when every thread is resolved', () => {
    expect(openHumanThreads(out([thread('alice', true)]))).toEqual({ by: [], truncated: false });
  });
  it('says so when the PR has more threads than the read kept', () => {
    expect(openHumanThreads(out([thread('alice')], 150))?.truncated).toBe(true);
  });
  it('is null for output that is not the thread shape, or a PR that is not found', () => {
    expect(openHumanThreads('not json')).toBeNull();
    expect(openHumanThreads(JSON.stringify({ data: { repository: { pullRequest: null } } }))).toBeNull();
  });
});
