import type { Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BASE, cleanup, clientFetch, expect, openLive, RUNNER_KEY, staffWithJob, test } from './fixtures.ts';

// The host runner, serving the Operator only, with a stub in place of `claude` (the suite cannot call the real model).
function startRunner(stubLog: string) {
  return spawn('node', ['scripts/runner.ts'], {
    env: { ...process.env, ORCH_URL: BASE, ORCH_RUNNER_KEY: RUNNER_KEY, ORCH_CLAUDE_BIN: resolve('e2e/stub-claude.mjs'), ORCH_RUNNER_CHAT_ONLY: '1', STUB_LOG: stubLog },
    stdio: 'ignore',
  });
}
const lines = (log: string) => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const launches = (log: string): { args: string[]; session: string; cwd: string; mcp: { mcpServers: Record<string, { url: string; headers: Record<string, string> }> }; mcpPath: string; mode: string }[] => lines(log).filter((l) => l.session);
/** The Operator's own tools, as its Claude process would reach them: the URL and token it was started with. */
async function operatorTools(launch: ReturnType<typeof launches>[number]) {
  const { url, headers } = launch.mcp.mcpServers.triglav!;
  const tools = new Client({ name: 'e2e', version: '0' });
  await tools.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return tools;
}
const controlOf = async (jobId: string) => ((await (await clientFetch(`${BASE}/api/jobs`)).json()) as { id: string; control: string }[]).find((j) => j.id === jobId)!.control;

test('the Operator streams a reply, keeps the conversation, stops, resumes, is safe to render, and reports plan usage', async ({ page, consoleErrors: _ }) => {
  const log = join(mkdtempSync(join(tmpdir(), 'operator-e2e-')), 'stub.log');
  const runner = startRunner(log);
  const reply = page.getByTestId('chat-operator');
  const message = page.getByLabel('Message');
  try {
    await openLive(page, 'operator');
    await message.fill('hello operator');
    await page.getByTestId('chat-send').click();
    await expect(page).toHaveURL(/#\/operator\/cht_[0-9a-f]{16}$/);
    const chatUrl = page.url();
    await expect(page.getByTestId('chat-client')).toHaveText('hello operator');
    await expect(reply).toContainText('You said: hello operator. This is turn 1 of this process.');

    // The next message goes to the same process, so it remembers.
    await message.fill('again');
    await message.press('Enter');
    await expect(reply.last()).toContainText('This is turn 2 of this process.');
    const [first] = launches(log);
    expect(launches(log)).toHaveLength(1);
    expect(first!.cwd).toBe(resolve('.'));
    expect(first!.args).toContain('--strict-mcp-config');
    // No Bash at all, and the host commands come from a stdio MCP server with fixed tools.
    expect(first!.args[first!.args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
    expect(first!.args[first!.args.indexOf('--allowedTools') + 1]).not.toMatch(/Bash/);
    expect(Object.keys(first!.mcp.mcpServers)).toEqual(['triglav', 'host']);
    // The chat token is in a private file, never in the arguments, and the file is gone when the process has ended.
    expect(first!.mode).toBe('600');
    expect(JSON.stringify(first!.args)).not.toContain('orch_chat_');
    expect(first!.args[first!.args.indexOf('--mcp-config') + 1]).toBe(first!.mcpPath);
    expect(first!.args[first!.args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(first!.args).not.toContain('--resume');

    // Reply text is data: markup in it is shown, not run, and a javascript: link is not a link.
    await message.fill('inject please');
    await message.press('Enter');
    await expect(reply.last()).toContainText('Look:');
    await expect(reply.last()).toContainText('<img src=x onerror=alert(1)>');
    await expect(reply.last().locator('strong')).toHaveText('bold');
    await expect(reply.last().locator('img')).toHaveCount(0);
    await expect(reply.last().locator('a')).toHaveCount(0);

    // The plan usage in the stream is an exact reading for the Home card.
    await openLive(page, '');
    await expect(page.getByTestId('home-usage')).toContainText('Session (5 hr) 50%');
    await expect(page.getByTestId('home-usage')).not.toContainText('*');

    // The Operator's own tools answer only with this chat's token.
    const { url } = first!.mcp.mcpServers.triglav!;
    expect((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    const tools = await operatorTools(first!);
    expect((await tools.listTools()).tools.map((t) => t.name)).toContain('overview');
    await tools.close();

    // Back in the chat the history is there, then a slow reply can be stopped.
    await page.goto(chatUrl);
    await expect(page.getByTestId('chat-client')).toHaveCount(3);
    await message.fill('slow please');
    await message.press('Enter');
    await expect(page.getByTestId('chat-partial')).toContainText('tick');
    await page.getByTestId('chat-stop').click();
    await expect(page.getByTestId('chat-stop')).toHaveCount(0);

    // The next message starts a new process that resumes the same conversation.
    await message.fill('after the stop');
    await message.press('Enter');
    await expect(reply.last()).toContainText('You said: after the stop. This is turn 1 of this process.');
    const all = launches(log);
    expect(all).toHaveLength(2);
    expect(all[1]!.args[all[1]!.args.indexOf('--resume') + 1]).toBe(first!.session);
    // The first process ended: its config file is gone, and its token was replaced by the new process's token.
    expect(existsSync(first!.mcpPath)).toBe(false);
    expect(all[1]!.mcp.mcpServers.triglav!.headers.Authorization).not.toBe(first!.mcp.mcpServers.triglav!.headers.Authorization);
    expect((await fetch(first!.mcp.mcpServers.triglav!.url, { method: 'POST', headers: { ...first!.mcp.mcpServers.triglav!.headers, 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
  } finally {
    runner.kill();
  }
});

test('the Operator asks for changes, and nothing changes until the Client confirms', async ({ page, consoleErrors: _, agents }) => {
  const log = join(mkdtempSync(join(tmpdir(), 'operator-e2e-')), 'stub.log');
  const runner = startRunner(log);
  const { staff, parentId, identifier } = await staffWithJob('asks');
  agents.push(staff);
  const reply = page.getByTestId('chat-operator');
  try {
    await openLive(page, 'operator');
    await page.getByLabel('Message').fill('please pause the job');
    await page.getByTestId('chat-send').click();
    await expect(reply).toContainText('This is turn 1 of this process.');
    const tools = await operatorTools(launches(log)[0]!);
    const card = page.getByTestId('chat-action').last();

    // A request puts a card in the chat. Its text comes from Triglav's data, and nothing has changed yet.
    await tools.callTool({ name: 'propose_pause_job', arguments: { job_id: parentId, reason: 'testing a denial' } });
    await expect(card).toHaveAttribute('data-state', 'pending');
    await expect(card).toContainText(`Pause ${identifier}`);
    await expect(card).toContainText('Its reason: testing a denial');
    expect(await controlOf(parentId)).toBe('continue');

    // Deny: still nothing changes, and the Operator is told.
    await card.getByTestId('action-deny').click();
    await expect(card).toHaveAttribute('data-state', 'denied');
    await expect(reply.last()).toContainText('The Client denied your request');
    expect(await controlOf(parentId)).toBe('continue');

    // Confirm: it happens, the card says so, and the Operator hears the result.
    await tools.callTool({ name: 'propose_pause_job', arguments: { job_id: parentId } });
    await expect(page.getByTestId('chat-action')).toHaveCount(2);
    await card.getByTestId('action-confirm').click();
    await expect(card).toHaveAttribute('data-state', 'done');
    await expect(card).toContainText('Paused');
    await expect(reply.last()).toContainText('The Client confirmed your request');
    expect(await controlOf(parentId)).toBe('pause');

    // Something that happens on this machine goes through the host runner, which stops a Claude session.
    await tools.callTool({ name: 'propose_stop_session', arguments: { session: 'c6a5f9cb' } });
    await expect(page.getByTestId('chat-action')).toHaveCount(3);
    await card.getByTestId('action-confirm').click();
    await expect(card).toHaveAttribute('data-state', 'done');
    await expect(card).toContainText('Stopped staff-stub');
    expect(lines(log).filter((l) => l.stop)).toEqual([{ stop: 'c6a5f9cb' }]);

    // A made-up session id is refused before any card exists.
    const bad: any = await tools.callTool({ name: 'propose_stop_session', arguments: { session: '--all' } });
    expect(bad.isError).toBe(true);
    await expect(page.getByTestId('chat-action')).toHaveCount(3);
    await tools.close();
  } finally {
    runner.kill();
    await cleanup(parentId);
  }
});

test('the Operator offers reply buttons, a notice leaves them, and a click sends the text as the Client', async ({ page, consoleErrors: _, agents }) => {
  const log = join(mkdtempSync(join(tmpdir(), 'operator-e2e-')), 'stub.log');
  const runner = startRunner(log);
  const { staff, parentId } = await staffWithJob('replies');
  agents.push(staff);
  try {
    await openLive(page, 'operator');
    await page.getByLabel('Message').fill('should I pause the job?');
    await page.getByTestId('chat-send').click();
    await expect(page.getByTestId('chat-operator')).toContainText('This is turn 1 of this process.');
    const tools = await operatorTools(launches(log)[0]!);
    const buttons = page.getByTestId('suggested-reply');

    // Offered after the turn: the buttons show as plain text, under the latest message.
    await tools.callTool({ name: 'suggest_replies', arguments: { replies: ['Pause it', '[Leave](http://x.example) it'] } });
    await expect(buttons).toHaveCount(2);
    await expect(buttons.nth(1)).toHaveText('[Leave](http://x.example) it');
    await expect(page.getByTestId('chat-log').locator('a[href="http://x.example"]')).toHaveCount(0);

    // A Triglav notice (the result of a confirmed card) leaves them.
    await tools.callTool({ name: 'propose_pause_job', arguments: { job_id: parentId } });
    await page.getByTestId('action-confirm').click();
    await expect(page.getByTestId('chat-action')).toHaveAttribute('data-state', 'done');
    await expect(page.getByTestId('chat-operator').last()).toContainText('This is turn');
    await expect(buttons).toHaveCount(2);

    // A click is the Client's message, and the buttons go.
    const posted = page.waitForRequest((r) => r.method() === 'POST' && /\/api\/chats\/[^/]+\/messages$/.test(r.url()));
    await buttons.first().click();
    expect((await posted).postDataJSON()).toEqual({ text: 'Pause it' });
    await expect(page.getByTestId('chat-client').last()).toHaveText('Pause it');
    await expect(buttons).toHaveCount(0);
    await tools.close();
  } finally {
    runner.kill();
    await cleanup(parentId);
  }
});

// Headless Chromium keeps every tab visible, so the test sets the visibility the page reads and fires the change itself.
async function setVisibility(page: Page, state: 'visible' | 'hidden') {
  await page.evaluate((s) => {
    (window as unknown as { __visibility: string }).__visibility = s;
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test('a hidden Operator tab holds no chat stream, and shows the reply it missed when it is shown again', async ({ page, consoleErrors: _ }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    (window as unknown as { __visibility: string }).__visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window as unknown as { __visibility: string }).__visibility });
  });
  // Open chat streams: a request starts one, and it ends when the page closes it.
  const chatStreams = { open: 0 };
  const isChatStream = (url: string) => /^\/api\/chats\/[^/]+\/stream$/.test(new URL(url).pathname);
  page.on('request', (r) => isChatStream(r.url()) && chatStreams.open++);
  const ended = (r: { url(): string }) => isChatStream(r.url()) && chatStreams.open--;
  page.on('requestfinished', ended);
  page.on('requestfailed', ended);
  const log = join(mkdtempSync(join(tmpdir(), 'operator-e2e-')), 'stub.log');
  const runner = startRunner(log);
  try {
    await openLive(page, 'operator');
    // "slow" makes the stub reply for about 30 seconds, so the tab is hidden while the chat is working.
    await page.getByLabel('Message').fill('slow reply for the hidden tab');
    await page.getByTestId('chat-send').click();
    await expect(page).toHaveURL(/#\/operator\/cht_[0-9a-f]{16}$/);
    const chatId = page.url().split('/').pop()!;
    await expect(page.getByText('Working...')).toBeVisible();
    await expect.poll(() => chatStreams.open).toBe(1);

    await setVisibility(page, 'hidden');
    await expect.poll(() => chatStreams.open).toBe(0);
    // The reply finishes while the tab is hidden.
    await expect
      .poll(async () => ((await (await clientFetch(`${BASE}/api/chats/${chatId}`)).json()) as { state: string }).state, { timeout: 90_000 })
      .toBe('idle');

    await setVisibility(page, 'visible');
    await expect.poll(() => chatStreams.open).toBe(1);
    await expect(page.getByTestId('chat-operator').last()).toContainText('tick tick');
    await expect(page.getByText('Working...')).toHaveCount(0);
  } finally {
    runner.kill();
  }
});
