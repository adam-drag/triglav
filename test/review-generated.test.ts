import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GENERATED_PATHSPEC } from '../src/generated-paths.ts';
import { MAX_DIFF_CHARS, worktreeDiff } from '../scripts/code-review-run.ts';

// Generated gettext catalogs (*.po) are left out of the reviewed diff, so a PR that changes them is not refused for size
// and no seat reads them (src/generated-paths.ts).
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } as NodeJS.ProcessEnv;
const po = (lines: number, tag: string) => Array.from({ length: lines }, (_, i) => `msgid "${tag}.${i}"\nmsgstr "text ${i}"\n`).join('\n');

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'generated-repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'apps/web/src/locales/en-US'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), 'one\ntwo\nthree\n');
  writeFileSync(join(dir, 'apps/web/src/locales/en-US/messages.po'), po(10, 'old'));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

describe('generated .po files in the reviewed diff', () => {
  it('excludes .po files from the diff and from its changed ranges', async () => {
    const dir = repo();
    const base = git(dir, 'rev-parse', 'HEAD');
    writeFileSync(join(dir, 'src', 'a.ts'), 'one\nTWO\nthree\n');
    writeFileSync(join(dir, 'apps/web/src/locales/en-US/messages.po'), po(5000, 'new'));
    writeFileSync(join(dir, 'apps/web/src/locales/nl-NL.po'), po(5000, 'nl'));
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'change');
    const head = git(dir, 'rev-parse', 'HEAD');
    const d = await worktreeDiff({ cwd: dir, base, head, env });
    expect(d.diff).toContain('diff --git a/src/a.ts b/src/a.ts');
    expect(d.diff).not.toContain('.po');
    expect(d.ranges).toEqual([{ file: 'src/a.ts', ranges: [[2, 2]] }]);
  });

  it('does not refuse a change whose only big part is a .po file', async () => {
    const dir = repo();
    const base = git(dir, 'rev-parse', 'HEAD');
    writeFileSync(join(dir, 'apps/web/src/locales/en-US/messages.po'), po(Math.ceil(MAX_DIFF_CHARS / 20), 'huge'));
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'huge po');
    const head = git(dir, 'rev-parse', 'HEAD');
    await expect(worktreeDiff({ cwd: dir, base, head, env })).resolves.toMatchObject({ diff: '', ranges: [] });
  });

  it('pins the exclusion to *.po files', () => {
    expect(GENERATED_PATHSPEC).toEqual([':(exclude,glob)**/*.po']);
  });
});
