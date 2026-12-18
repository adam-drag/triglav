import { describe, expect, it } from 'vitest';
import { codexRoleArgs } from '../src/codex-args.ts';
import { checkLaunchId, codexStaffStartArgs, codexStaffStartPrompt, documentMcpConfig, EFFORT, runCodexStaffStart, startFailureHint, MODEL, REQUEST_ID, runStaffStart, staffStartArgs, staffStartEnv, staffStartPrompt } from '../scripts/staff-start.ts';
import { claudeStaffArgs, documentStaffStartPrompt } from '../src/claude-args.ts';
import { REQUEST_ID as SERVER_REQUEST_ID } from '../src/job-requests.ts';
import { STAFF_CLAUDE_SETTINGS } from '../src/staff-settings.ts';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ID = 'req_0123456789abcdef';
const SETTINGS = '{"autoCompactWindow":150000}';

describe('start failures the Client can act on', () => {
  const fake = (name: string, body: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'triglav-fail-'));
    const bin = join(dir, name);
    writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    chmodSync(bin, 0o755);
    return { dir, bin };
  };
  const req = { request_id: ID, model: 'm1', effort: 'low' };

  it('says which folder Claude Code does not trust and what to run, before the raw error', async () => {
    const { dir, bin } = fake('claude', 'echo "Workspace not trusted. Run claude in /x once and accept the trust prompt, then retry." >&2\nexit 1');
    const err = await runStaffStart(req, dir, SETTINGS, { bin }).catch((e) => e as Error);
    const [first, ...rest] = (err as Error).message.split('\n');
    expect(first).toBe(`Claude Code does not trust ${dir} yet. Run "cd ${dir} && claude" once, accept the trust prompt, then retry.`);
    expect(rest.join('\n')).toContain('Workspace not trusted');
  });

  it('says when the command is missing, and leaves an unknown failure as it came', async () => {
    const missing = await runStaffStart(req, tmpdir(), SETTINGS, { bin: '/no/such/dir/claude' }).catch((e) => e as Error);
    expect((missing as Error).message.split('\n')[0]).toMatch(/^The command "claude" was not found on the runner's PATH/);
    const { dir, bin } = fake('claude', 'echo "something else broke" >&2\nexit 3');
    const other = await runStaffStart(req, dir, SETTINGS, { bin }).catch((e) => e as Error);
    expect((other as Error).message).toMatch(/^Command failed/);
    expect(startFailureHint({ text: 'x' }, 'claude', '/d')).toBeNull();
    expect(startFailureHint({ text: 'Workspace not trusted' }, 'codex', '/d')).toBe('Codex does not trust /d yet. Run "cd /d && codex" once, accept the trust prompt, then retry.');
  });

  it('explains a Codex that cannot start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'triglav-staff-'));
    const err = await runCodexStaffStart(req, dir, join(dir, 'logs'), { bin: join(dir, 'no-such-codex') }).catch((e) => e as Error);
    expect((err as Error).message.split('\n')[0]).toMatch(/^The command "codex" was not found/);
  });
});

describe('codex staff start', () => {
  it('builds the whole command from the request id, model and effort, like the Models page launch command', () => {
    expect(codexStaffStartArgs({ request_id: ID, model: 'gpt-6.1-sol', effort: 'ultra' })).toEqual([
      'exec', '--skip-git-repo-check', ...codexRoleArgs('staff'), '-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort="ultra"',
      codexStaffStartPrompt(ID),
    ]);
  });

  it('refuses a request id, model or effort that does not match', () => {
    const ok = { request_id: ID, model: 'gpt-6.1-sol', effort: 'high' };
    expect(() => codexStaffStartArgs({ ...ok, request_id: `${ID}; rm -rf /` })).toThrow(/job request id/);
    for (const model of [undefined, '', '--dangerously-bypass-approvals-and-sandbox', 'a b', 'a;b']) expect(() => codexStaffStartArgs({ ...ok, model }), String(model)).toThrow(/model/);
    for (const effort of [undefined, '', '--x', 'High', 'high"', 'a b']) expect(() => codexStaffStartArgs({ ...ok, effort }), String(effort)).toThrow(/effort/);
  });

  it('starts the binary detached in the directory, with a log file, and without the orchestrator secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'triglav-staff-'));
    const fake = join(dir, 'codex');
    writeFileSync(fake, '#!/bin/sh\necho "args: $@"\necho "cwd: $(pwd)"\necho "orch: ${ORCH_ENROLLMENT_KEY:-none}"\n');
    chmodSync(fake, 0o755);
    const out = await runCodexStaffStart({ request_id: ID, model: 'm1', effort: 'low' }, dir, join(dir, 'logs'), { bin: fake, env: { PATH: '/usr/bin:/bin', ORCH_ENROLLMENT_KEY: 'secret' } });
    expect(out).toMatch(/^started codex staff pid \d+, log /);
    const log = join(dir, 'logs', `codex-staff-${ID}.log`);
    for (let i = 0; i < 50 && !existsSync(log); i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200));
    const text = readFileSync(log, 'utf8');
    expect(text).toContain(`Start job request ${ID}.`);
    expect(text).toContain(`cwd: ${realpathSync(dir)}`);
    expect(text).toContain('orch: none');
  });
});

describe('staff-start argv', () => {
  it('builds the whole command from the request id, model and effort', () => {
    expect(staffStartArgs({ request_id: ID, model: 'claude-opus-5-5', effort: 'high' }, SETTINGS)).toEqual([
      '--bg', '-n', `staff-${ID}`, '--settings', SETTINGS, '--model', 'claude-opus-5-5', '--effort', 'high',
      staffStartPrompt(ID),
    ]);
    expect(staffStartPrompt(ID)).toContain(ID);
  });

  it('waits in Bash for the MCP servers, then calls the full tool name (the --bg start races the MCP connect)', () => {
    const p = staffStartPrompt(ID);
    expect(p).toContain('mcp__orchestrator__get_guide');
    expect(p).toMatch(/^The MCP servers connect a few seconds after this turn starts\. First run this Bash command/);
    expect(p).toContain('timeout 20 tail -f /dev/null; true');
    expect(p).toMatch(/run it again, up to 3 times/);
    expect(p).toMatch(/Never end your first turn without calling it/);
    expect(p.indexOf('timeout 20')).toBeLessThan(p.indexOf('Then call mcp__orchestrator__get_guide'));
    // Fixed text: only the request id varies.
    expect(staffStartPrompt('req_ffffffffffffffff').replace('req_ffffffffffffffff', ID)).toBe(p);
  });

  it('keeps the Codex prompt as it was, since Codex names MCP tools differently', () => {
    expect(codexStaffStartPrompt(ID)).toBe(`Call get_guide with role staff and follow it. Start job request ${ID}.`);
    expect(codexStaffStartArgs({ request_id: ID, model: 'm1', effort: 'low' }).at(-1)).toBe(codexStaffStartPrompt(ID));
  });

  it('refuses a request id, model or effort that does not match', () => {
    const ok = { request_id: ID, model: 'claude-opus-5-5', effort: 'high' };
    for (const request_id of [undefined, null, '', 'req_', 'req_0123456789ABCDEF', 'req_0123456789abcdef0', `${ID}; rm -rf /`, `${ID}\n`, 'https://evil.example/x']) {
      expect(() => staffStartArgs({ ...ok, request_id }, SETTINGS), String(request_id)).toThrow(/job request id/);
    }
    for (const model of [undefined, null, '', '--dangerously-skip-permissions', '-x', 'a b', 'a;b', 'm'.repeat(101)]) {
      expect(() => staffStartArgs({ ...ok, model }, SETTINGS), String(model)).toThrow(/model/);
    }
    for (const effort of [undefined, null, '', '--x', 'ultra', 'High', 'high ']) {
      expect(() => staffStartArgs({ ...ok, effort }, SETTINGS), String(effort)).toThrow(/effort/);
    }
  });

  it('has no place for Client text: the only free field is the id, which is hex', () => {
    const args = staffStartArgs({ request_id: ID, model: 'm1', effort: 'low' }, SETTINGS);
    expect(args.join(' ')).not.toMatch(/https?:/);
    expect(REQUEST_ID.source).toBe(SERVER_REQUEST_ID.source);
    expect(MODEL.test('-x')).toBe(false);
    expect(EFFORT.test('max')).toBe(true);
  });

  it('has one definition of the Staff settings, imported by the server, the runner and the dashboard', () => {
    const text = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
    expect(JSON.parse(STAFF_CLAUDE_SETTINGS)).toEqual({ autoCompactWindow: 150000 });
    expect(text('../src/staff-settings.ts')).not.toMatch(/^\s*import\b|process\.env/m);
    const rel = { '../src/telemetry.ts': './staff-settings.ts', '../scripts/runner.ts': '../src/staff-settings.ts', '../web/src/App.tsx': '../../src/staff-settings.ts' };
    for (const [file, from] of Object.entries(rel)) {
      const src = text(file);
      expect(src, file).toContain(`import { STAFF_CLAUDE_SETTINGS } from '${from}';`);
      // No second definition, and no copy of the value, anywhere but the module.
      expect(src, file).not.toMatch(/(?:const|let|var) STAFF_CLAUDE_SETTINGS\b|autoCompactWindow/);
    }
    // The dashboard build stage has only the files the Dockerfile copies.
    expect(text('../Dockerfile')).toContain('COPY src/staff-settings.ts ./src/staff-settings.ts');
  });

  it('drops the orchestrator settings and secrets from the new session environment', () => {
    const env = staffStartEnv({ PATH: '/bin', HOME: '/h', ORCH_ENROLLMENT_KEY: 'k', ORCH_URL: 'u', MYSQL_ROOT_PASSWORD: 'p', DATABASE_URL: 'd', LINEAR_API_KEY: 'l', FIGMA_TOKEN: 'f', JIRA_SITE: 'https://x.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 'j', FIREWORKS_API_KEY: 'fw', ANTHROPIC_API_KEY: 'a' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'a' });
  });

  it('runs the binary with the args, the directory and the cleaned environment, and returns the first output line', async () => {
    const out = await runStaffStart({ request_id: ID, model: 'm1', effort: 'low' }, '/tmp', SETTINGS, { bin: '/bin/echo', env: { PATH: '/bin', ORCH_X: '1' } });
    expect(out).toBe(`--bg -n staff-${ID} --settings ${SETTINGS} --model m1 --effort low ${staffStartPrompt(ID)}`);
    await expect(runStaffStart({ request_id: ID, model: 'm1', effort: 'low' }, '/tmp', SETTINGS, { bin: '/bin/false' })).rejects.toThrow();
    await expect(runStaffStart({ request_id: 'bad', model: 'm1', effort: 'low' }, '/tmp', SETTINGS, { bin: '/bin/echo' })).rejects.toThrow(/job request id/);
  });

  it('accepts only launch ids the server makes, before one reaches a log name or a URL', () => {
    expect(checkLaunchId('lch_0123456789abcdef')).toBe('lch_0123456789abcdef');
    for (const bad of [undefined, null, 5, '', 'lch_', 'lch_0123456789ABCDEF', '../lch_0123456789abcdef', 'lch_0123456789abcdef/../x', 'lch_0123456789abcdef\n', 'req_0123456789abcdef']) {
      expect(() => checkLaunchId(bad), String(bad)).toThrow(/launch id/);
    }
  });
});

describe('the Staff of a research job', () => {
  const doc = { mcpConfig: '/tmp/triglav-run-x/staff-mcp.json', reportsDir: '/home/u/.local/state/triglav/reports/' + ID, repoDir: '/home/u/repo', settings: '{"autoCompactWindow":150000,"hooks":{}}' };

  it('starts read-only, with the document prompt after --, which the variadic flags cannot swallow', () => {
    const args = staffStartArgs({ request_id: ID, model: 'm1', effort: 'low', access: 'document', web: true }, SETTINGS, doc);
    // The document settings replace the Staff settings (they carry the Stop hook); there is one --settings.
    expect(args).toEqual([
      '--bg', '-n', `staff-${ID}`, '--settings', doc.settings, '--model', 'm1', '--effort', 'low',
      ...claudeStaffArgs('document', { ...doc, web: true }),
      '--', documentStaffStartPrompt(ID, doc.reportsDir),
    ]);
    expect(args.filter((a) => a === '--settings')).toHaveLength(1);
    expect(args.join(' ')).not.toContain('timeout 20 tail');
  });

  it('refuses a document start without its paths, and an unknown access', () => {
    expect(() => staffStartArgs({ request_id: ID, model: 'm1', effort: 'low', access: 'document' }, SETTINGS)).toThrow(/MCP config/);
    expect(() => staffStartArgs({ request_id: ID, model: 'm1', effort: 'low', access: 'root' }, SETTINGS)).toThrow(/no Claude Staff access/);
    expect(staffStartArgs({ request_id: ID, model: 'm1', effort: 'low', access: 'full' }, SETTINGS)).toEqual(staffStartArgs({ request_id: ID, model: 'm1', effort: 'low' }, SETTINGS));
  });

  it('never starts one on Codex', () => {
    expect(() => codexStaffStartArgs({ request_id: ID, model: 'gpt-6.1-sol', effort: 'high', access: 'document' })).toThrow(/Claude Code Staff/);
  });

  it('connects to the orchestrator only, with the long MCP timeout Staff waits need', () => {
    expect(JSON.parse(documentMcpConfig({ mcpUrl: 'http://127.0.0.1:7400/mcp', key: 'k' }))).toEqual({
      mcpServers: { orchestrator: { type: 'http', url: 'http://127.0.0.1:7400/mcp', headers: { Authorization: 'Bearer k' }, timeout: 3_500_000 } },
    });
  });
});
