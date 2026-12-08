import { BASE, clientFetch, expect, SimAgent, test } from './fixtures.ts';
import { card, runnerCall, startCard } from './initiative-runner.ts';

// Cancel a project from its room and restore it (card project-cancel, D13).
async function seed(): Promise<string> {
  const key = `cancel-${Date.now().toString(36)}`;
  const doc = { format: 1, title: 'Cancel e2e', blocks: [{ kind: 'wave', id: 'W-1', title: 'Wave one', when: 'Now', jobs: ['a', 'b'] }, card('a', 'PDF endpoint', []), card('b', 'Export button', [])] };
  const body = { key, title: `Cancel ${key}`, repos: [{ slug: 'app', path: `/nonexistent-e2e/${key}`, base: 'main', github: 'owner/app' }], source: 'e2e', doc };
  const res = await clientFetch(`${BASE}/api/initiatives`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(res.status, await res.clone().text()).toBe(200);
  return key;
}

test('cancel lists the open jobs, leaves the lists and makes the room read-only; restore brings it back', async ({ page, consoleErrors: _ }) => {
  const key = await seed();
  const staff = await SimAgent.register({ role: 'staff', nickname: `cancel-staff-${Date.now().toString(36)}`, runtime: 'claude-code' });
  try {
    const start = await startCard(key, 'a');
    await runnerCall(`/api/runner/${start.launch_id}/done`, { result: 'ok: started' });
    const job = await staff.call('register_job', { request_id: start.request_id, title: 'Job for a' });

    await page.goto(`/#/initiatives/${key}`);
    await page.getByTestId('cancel-project').click();
    await expect(page.getByTestId('cancel-job')).toHaveCount(1);
    await expect(page.getByTestId('cancel-confirm')).toContainText('Open pull requests stay open on GitHub. Close them there if you do not want them.');
    await page.getByTestId('cancel-reason').fill('Not needed');
    await page.getByTestId('cancel-confirm-button').click();

    await expect(page.getByTestId('cancelled-banner')).toContainText('This project is cancelled.');
    await expect(page.getByTestId('cancelled-reason')).toHaveText('Not needed');
    await expect(page.getByTestId('cancel-project')).toHaveCount(0);
    await expect(page.getByTestId('auto-switch')).toHaveCount(0);
    await expect(page.getByTestId('architect-readonly')).toBeVisible();
    await page.getByTestId('tab-plan').click();
    await expect(page.getByTestId('card-start')).toHaveCount(0);

    const jobRes = await (await clientFetch(`${BASE}/api/jobs/${job.job_id}`)).json();
    expect(jobRes.job.status).toBe('cancelled');

    // Not on the Projects page until the toggle is on.
    await page.goto('/#/initiatives');
    await expect(page.locator(`[data-testid="initiative-card"][data-key="${key}"]`)).toHaveCount(0);
    await page.getByTestId('show-cancelled').check();
    const row = page.locator(`[data-testid="initiative-card"][data-key="${key}"]`);
    await expect(row).toContainText('Cancelled');

    await row.click();
    await page.getByTestId('restore-project').click();
    await expect(page.getByTestId('cancelled-banner')).toHaveCount(0);
    await expect(page.getByTestId('cancel-project')).toBeVisible();
    await page.goto('/#/initiatives');
    await expect(page.locator(`[data-testid="initiative-card"][data-key="${key}"]`)).toHaveCount(1);
    // The cancelled job stays cancelled.
    expect((await (await clientFetch(`${BASE}/api/jobs/${job.job_id}`)).json()).job.status).toBe('cancelled');
  } finally {
    await staff.call('end_session', {}).catch(() => {});
    await staff.close();
  }
});
