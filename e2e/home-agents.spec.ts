import type { Page } from '@playwright/test';
import { expect, openLive, SimAgent, test } from './fixtures.ts';

// Home's Agents card: two lines per row, a work line cut with an ellipsis, no sideways scroll at any width.
// The e2e stack has no transcripts, so /api/map is stubbed with long `now` lines.
const SHOTS = 'e2e/screenshots/home-agents';
const LONG = 'Reading the very long file path src/some/deeply/nested/folder/with/a/really/long/name/that/keeps/going.ts to check the layout';

/** Ends each agent's session first, so it leaves Home's online list before the next test. */
async function leave(agents: SimAgent[]) {
  await Promise.all(agents.map((a) => a.call('end_session', {}).catch(() => {})));
  await Promise.all(agents.map((a) => a.close()));
}

async function register(count: number) {
  const tag = Math.random().toString(36).slice(2, 6);
  const list: SimAgent[] = [];
  for (let i = 0; i < count; i++) {
    const role = 'staff';
    list.push(await SimAgent.register({ role, nickname: `very-long-agent-nickname-${tag}-number-${i}-that-should-be-cut-off`, focus: 'e2e' }));
  }
  return list;
}

/** Agent 1 has only a progress note, agent 2 has neither, agent 3 waits, agent 4 is quiet, the rest have a long `now`. */
function mapBody(agents: SimAgent[]) {
  const at = new Date().toISOString();
  const now: Record<string, unknown> = {};
  const progress: Record<string, unknown> = {};
  agents.forEach((a, i) => {
    if (i === 3) now[a.id] = { at, doing: { text: 'Waiting for events', since: at, running: true }, recent: [] };
    else if (i === 4) now[a.id] = { at: new Date(Date.now() - 15 * 60_000).toISOString(), recent: [] };
    else if (i === 1) progress[a.id] = { note: `Progress note: ${LONG}`, at };
    else if (i !== 2) now[a.id] = { at, doing: { text: LONG, since: at, running: true }, recent: [] };
  });
  return { prs: [], copilot_waiting: [], now, progress };
}

for (const count of [1, 3, 6]) {
  for (const width of [375, 700, 1280]) {
    test(`agents card with ${count} agents at ${width}px`, async ({ page, consoleErrors: _ }) => {
      await page.setViewportSize({ width, height: 900 });
      const agents = await register(count);
      try {
        await page.route('**/api/map', (route) => route.fulfill({ json: mapBody(agents) }));
        await openLive(page, '');
        const rows = page.getByTestId('home-agent');
        await expect(rows.first()).toBeVisible();
        await expect(page.getByTestId('work-line').first()).not.toHaveText('Loading current work');
        for (let i = 0; i < count; i++) {
          const row = rows.filter({ has: page.locator(`a[href="#/agents/${agents[i]!.id}"]`) });
          const line = row.getByTestId('work-line');
          await expect(row.getByText('staff', { exact: true })).toBeVisible();
          const text = (await line.textContent())!;
          expect(await line.getAttribute('title')).toBe(text);
          if (i === 2) expect(text).toBe('Idle, no current work');
          else if (i === 3) expect(text).toContain('Waiting for events');
          else if (i === 4) expect(text).toMatch(/^Quiet for 1[45]m$/);
          else expect(text).toContain(i === 1 ? 'Progress note' : 'Reading the very long');
          if (i === 3) await expect(row.locator('.dot')).toHaveClass(/now-waiting/);
          if (i === 4) await expect(row.locator('.dot')).toHaveClass(/now-quiet/);
          if (i !== 2 && i !== 3 && i !== 4) expect(await line.evaluate((el) => el.scrollWidth > el.clientWidth), `line ${i} is cut`).toBe(true);
        }
        const sizes = await page.evaluate(() => ({ s: document.documentElement.scrollWidth, c: document.documentElement.clientWidth }));
        expect(sizes.s).toBe(sizes.c);
        const card = await page.getByTestId('home-agent').first().locator('xpath=ancestor::section').boundingBox();
        expect(card!.x + card!.width).toBeLessThanOrEqual(width);
        await page.getByTestId('home-agent').first().locator('xpath=ancestor::section').screenshot({ path: `${SHOTS}/agents-${count}-${width}.png` });
      } finally {
        await leave(agents);
      }
    });
  }
}

test('work line says it is loading, then that it is not available', async ({ page }) => {
  const [agent] = await register(1);
  try {
    await page.route('**/api/map', async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.fulfill({ status: 500, json: { error: 'down' } });
    });
    await openLive(page, '');
    const line = page.getByTestId('home-agent').first().getByTestId('work-line');
    await expect(line).toHaveText('Loading current work');
    await expect(line).toHaveText('Current work not available');
  } finally {
    await leave([agent!]);
  }
});

// Headless Chromium keeps every tab visible, so the test sets the visibility the page reads and fires the change itself.
async function setVisibility(page: Page, state: 'visible' | 'hidden') {
  await page.evaluate((s) => {
    (window as unknown as { __visibility: string }).__visibility = s;
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test('home fetches /api/map once per tick, not on events, and not while hidden', async ({ page, consoleErrors: _ }) => {
  const [agent] = await register(1);
  const extra: SimAgent[] = [];
  try {
    await page.addInitScript(() => {
      (window as unknown as { __visibility: string }).__visibility = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window as unknown as { __visibility: string }).__visibility });
    });
    const times: number[] = [];
    const calls = () => times.length;
    await page.route('**/api/map', (route) => {
      times.push(Date.now());
      return route.fulfill({ json: mapBody([agent!]) });
    });
    await openLive(page, '');
    await expect(page.getByTestId('work-line').first()).not.toHaveText('Loading current work');
    expect(calls()).toBe(1);
    // Registering agents raises stream events and changes Home's agent list at once; none of them may refetch the map.
    extra.push(...(await register(2)));
    for (const a of [agent!, ...extra]) await expect(page.locator(`a[href="#/agents/${a.id}"]`)).toBeVisible();
    expect(calls()).toBe(1);
    // Showing the tab again right away does not poll either.
    await setVisibility(page, 'hidden');
    await setVisibility(page, 'visible');
    expect(calls()).toBe(1);
    await expect.poll(calls, { timeout: 12_000 }).toBe(2);
    // Hidden over a period boundary: nothing is fetched while hidden, showing it just after the boundary fetches once,
    // and the next fetch is a full period after that one.
    await setVisibility(page, 'hidden');
    await page.waitForTimeout(10_500);
    expect(calls()).toBe(2);
    await setVisibility(page, 'visible');
    await expect.poll(calls).toBe(3);
    await page.waitForTimeout(6_000);
    expect(calls()).toBe(3);
    await expect.poll(calls, { timeout: 8_000 }).toBe(4);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!, `gap before fetch ${i + 1}`).toBeGreaterThanOrEqual(9_900);
  } finally {
    await leave([agent!, ...extra]);
  }
});

test('a researcher with no current work shows its run state', async ({ page }) => {
  const researcher = await SimAgent.register({ role: 'researcher', nickname: `research-${Math.random().toString(36).slice(2, 6)}`, focus: 'e2e' });
  try {
    await page.route('**/api/map', (route) => route.fulfill({ json: { prs: [], copilot_waiting: [], now: {}, progress: {} } }));
    await openLive(page, '');
    const row = page.getByTestId('home-agent').filter({ has: page.locator(`a[href="#/agents/${researcher.id}"]`) });
    await expect(row.getByTestId('work-line')).toHaveText('Research run in progress');
  } finally {
    await leave([researcher]);
  }
});
