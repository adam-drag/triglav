import { BASE, clientFetch, expect, SimAgent, test } from './fixtures.ts';
import { card, runnerCall, startCard } from './initiative-runner.ts';

// The room's Overview tab: the first and default tab, with this initiative's two running card jobs, at a phone and a desktop width.
const SHOTS = 'e2e/screenshots/room-overview';

async function seed(): Promise<string> {
  const key = `overview-${Date.now().toString(36)}`;
  const doc = {
    format: 1,
    title: 'Overview e2e',
    blocks: [{ kind: 'wave', id: 'W-1', title: 'Wave one', when: 'Now', jobs: ['a', 'b', 'c'] }, card('a', 'PDF endpoint', []), card('b', 'Export button', []), card('c', 'Docs', [], ['a'])],
  };
  const body = { key, title: `Overview ${key}`, repos: [{ slug: 'app', path: `/nonexistent-e2e/${key}`, base: 'main', github: 'owner/app' }], source: 'e2e', doc };
  const res = await clientFetch(`${BASE}/api/initiatives`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(res.status, await res.clone().text()).toBe(200);
  return key;
}

for (const width of [375, 1280]) {
  test(`the Overview tab opens first and shows two running jobs at ${width}px`, async ({ page, consoleErrors: _ }) => {
    await page.setViewportSize({ width, height: 900 });
    const key = await seed();
    const staff = await SimAgent.register({ role: 'staff', nickname: `overview-staff-${Date.now().toString(36)}`, runtime: 'claude-code' });
    try {
      let firstJobId = '';
      for (const cardKey of ['a', 'b']) {
        const start = await startCard(key, cardKey);
        await runnerCall(`/api/runner/${start.launch_id}/done`, { result: 'ok: started' });
        const job = await staff.call('register_job', { request_id: start.request_id, title: `Job for ${cardKey}` });
        if (!firstJobId) firstJobId = job.job_id;
      }
      // One event on a card job, so the Activity list is checked with a real row.
      await staff.call('raise_blocker', { job_id: firstJobId, kind: 'client_decision', requested_decision: 'Pick the file name.', unblock_condition: 'The Client picks the name.' });
      await page.goto(`/#/initiatives/${key}`);
      await expect(page.getByTestId('tab-overview')).toHaveAttribute('aria-current', 'page');
      await expect(page.getByTestId('tab-overview')).toBeVisible();
      await expect(page.getByTestId('room-overview')).toBeVisible();
      await expect(page.getByTestId('overview-job')).toHaveCount(2);
      await expect(page.getByTestId('tile-jobs-running')).toContainText('2');
      await expect(page.getByTestId('overview-agent').first()).toBeVisible();
      await expect(page.getByTestId('overview-agent-presence').first()).toHaveText(/\S/);
      await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible();
      await expect(page.getByTestId('feed')).toContainText('raised a client decision blocker');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `${SHOTS}/overview-${width}.png`, fullPage: true });
      // Deep links still open their tabs.
      await page.goto(`/#/initiatives/${key}/history`);
      await expect(page.getByTestId('tab-history')).toHaveAttribute('aria-current', 'page');
    } finally {
      await staff.call('end_session', {}).catch(() => {});
      await staff.close();
    }
  });
}
