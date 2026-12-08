import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BASE, clientFetch, expect, openLive, RUNNER_KEY, test } from './fixtures.ts';

// The chat log follows a streaming reply only while the Client is at the bottom (the Operator chat; the Architect pane shares ChatLog).
test('the chat follows a streaming reply at the bottom, lets the Client read older text, and offers a way back', async ({ page, consoleErrors: _ }) => {
  const log = join(mkdtempSync(join(tmpdir(), 'chat-scroll-e2e-')), 'stub.log');
  const runner = spawn('node', ['scripts/runner.ts'], {
    env: { ...process.env, ORCH_URL: BASE, ORCH_RUNNER_KEY: RUNNER_KEY, ORCH_CLAUDE_BIN: resolve('e2e/stub-claude.mjs'), ORCH_RUNNER_CHAT_ONLY: '1', STUB_LOG: log },
    stdio: 'ignore',
  });
  try {
    await page.setViewportSize({ width: 1280, height: 700 });
    await openLive(page, 'operator');
    const chatLog = page.getByTestId('chat-log');
    const jump = page.getByTestId('chat-jump-latest');
    const atEnd = () => chatLog.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 40);
    const message = page.getByLabel('Message');

    await message.fill('marathon one');
    await page.getByTestId('chat-send').click();
    // At the bottom, the log follows the text as it grows, and no button shows.
    await expect(page.getByTestId('chat-partial')).toContainText('word40');
    await expect.poll(() => chatLog.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    expect(await atEnd()).toBe(true);
    await expect(page.getByTestId('chat-partial')).toContainText('word90');
    expect(await atEnd()).toBe(true);
    await expect(jump).toHaveCount(0);

    // Wait until there is enough text to scroll up from, so that the top is not within 40 px of the end.
    await expect.poll(() => chatLog.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(150);
    // Scrolling up keeps the place while text keeps arriving, and the button shows.
    await chatLog.evaluate((el) => (el.scrollTop = 0));
    await expect(page.getByTestId('chat-partial')).toContainText('word170');
    await expect(jump).toBeVisible();
    await expect(jump).toHaveText('Jump to latest');
    expect(await chatLog.evaluate((el) => el.scrollTop)).toBe(0);
    // The page itself never scrolls.
    expect(await page.evaluate(() => scrollY)).toBe(0);

    // The button goes back to the end and hides; the log follows again.
    await jump.click();
    await expect.poll(atEnd).toBe(true);
    await expect(jump).toHaveCount(0);
    // Shrinking the window while at the end is not scrolling away: the log keeps following and no button shows.
    await page.setViewportSize({ width: 1280, height: 560 });
    await expect(page.getByTestId('chat-partial')).toContainText('word240');
    await expect.poll(atEnd).toBe(true);
    await expect(jump).toHaveCount(0);
    // The text reflows to more lines in a narrow window and back to fewer in a wide one: the browser moves the position when the
    // content gets shorter, and that is not the Client scrolling away.
    await page.setViewportSize({ width: 500, height: 560 });
    await page.setViewportSize({ width: 1280, height: 560 });
    await expect.poll(atEnd).toBe(true);
    await expect(jump).toHaveCount(0);
    await expect(page.getByTestId('chat-operator')).toContainText('word299');

    // After reading older text, the Client's own message comes into view.
    await chatLog.evaluate((el) => (el.scrollTop = 0));
    await message.fill('hello after reading');
    await message.press('Enter');
    await expect(page.getByTestId('chat-client').last()).toHaveText('hello after reading');
    await expect.poll(atEnd).toBe(true);
    await expect(page.getByTestId('chat-client').last()).toBeInViewport();
    await expect(jump).toHaveCount(0);
  } finally {
    // Wait for the runner to end, so it cannot also serve the next spec's chat.
    const ended = new Promise((done) => runner.once('exit', done));
    runner.kill();
    await ended;
  }
});

// An Architect chat can fill with its own text before the Client has written: the Client's first message must still reach the end.
test('the Client\'s first message in an Architect chat that had none comes into view', async ({ page, consoleErrors: _ }) => {
  const key = `chat-scroll-${Date.now().toString(36)}`;
  const body = {
    key,
    title: `Chat scroll ${key}`,
    repos: [{ slug: 'app', path: `/nonexistent-e2e/${key}`, base: 'main', github: 'owner/app' }],
    source: 'e2e',
    doc: { format: 1, title: 'Chat scroll', blocks: [{ kind: 'decision', id: 'D1', title: 'App host', body: 'Links use the app host.' }] },
  };
  expect((await clientFetch(`${BASE}/api/initiatives`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status).toBe(200);
  const chatId = String((await (await clientFetch(`${BASE}/api/initiatives/${key}`)).json()).initiative.chat_id);
  const events = Array.from({ length: 30 }, (_, i) => ({ type: 'message', role: 'operator', text: `Notice ${i}: ${'a line of Architect text. '.repeat(8)}` }));
  const res = await fetch(`${BASE}/api/runner/chat/${chatId}/events`, { method: 'POST', headers: { authorization: `Bearer ${RUNNER_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ events }) });
  expect(res.ok).toBe(true);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/initiatives/${key}`);
  await page.getByTestId('tab-design').click();
  const pane = page.getByTestId('architect-pane');
  await expect(pane).toBeVisible();
  const chatLog = pane.getByTestId('chat-log');
  const atEnd = () => chatLog.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  await expect(pane.getByTestId('chat-operator')).toHaveCount(30);
  await expect(pane.getByTestId('chat-client')).toHaveCount(0);
  await expect.poll(atEnd).toBe(true);

  await chatLog.evaluate((el) => (el.scrollTop = 0));
  await pane.getByLabel('Message').fill('My first message');
  await pane.getByTestId('chat-send').click();
  await expect(pane.getByTestId('chat-client')).toHaveText('My first message');
  await expect.poll(atEnd).toBe(true);
  await expect(pane.getByTestId('chat-client')).toBeInViewport();
  await expect(pane.getByTestId('chat-jump-latest')).toHaveCount(0);
  // The Client's message and the project's own start are queued for the runner. Take them here, so that no runner of a later spec starts a process for this chat.
  for (let i = 0; i < 50; i++) {
    const next = await fetch(`${BASE}/api/runner/chat/next`, { method: 'POST', headers: { authorization: `Bearer ${RUNNER_KEY}`, 'content-type': 'application/json' }, body: '{}' });
    const { command } = (await next.json()) as { command?: { chat_id?: string; kind?: string } | null };
    if (!command) break;
  }
});
