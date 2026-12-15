import { describe, expect, it } from 'vitest';
import {
  areaOf,
  ciOf,
  jiraKeyOf,
  migrationsOf,
  overlapOf,
  parsePrQueueOutput,
  prQueueArgs,
  syncAllowed,
} from '../src/pr-queue-facts.ts';

const SHA = 'a'.repeat(40);
const base = { state: 'OPEN', isDraft: false, reviewDecision: null, headRefOid: SHA, mergedAt: null, title: 'Add table', files: [{ path: 'apps/api/x.go' }], statusCheckRollup: [] };
const run = (conclusion: string | null, status = 'COMPLETED', name = 'unit') => ({ __typename: 'CheckRun', name, status, conclusion });

describe('prQueueArgs', () => {
  it('builds the fixed gh pr view argv with the queue fields', () => {
    expect(prQueueArgs(1201, 'acme/app')).toEqual(['pr', 'view', '1201', '-R', 'acme/app', '--json', 'state,isDraft,reviewDecision,headRefOid,mergedAt,title,files,statusCheckRollup']);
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
