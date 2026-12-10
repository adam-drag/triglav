import { BASE, clientFetch, expect, test } from './fixtures.ts';
import { card } from './initiative-runner.ts';

// Edit a started project from its room: title, limit and repositories (card project-settings, D14).
async function seed(): Promise<string> {
  const key = `settings-${Date.now().toString(36)}`;
  const doc = { format: 1, title: 'Settings e2e', blocks: [{ kind: 'wave', id: 'W-1', title: 'Wave one', when: 'Now', jobs: ['a'] }, card('a', 'PDF endpoint', [])] };
  const body = {
    key,
    title: `Settings ${key}`,
    repos: [
      { slug: 'app', path: `/home/e2e/${key}/app`, base: 'main', github: 'owner/app' },
      { slug: 'spare', path: `/home/e2e/${key}/spare`, base: 'main' },
    ],
    source: 'e2e',
    doc,
  };
  const res = await clientFetch(`${BASE}/api/initiatives`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(res.status, await res.clone().text()).toBe(200);
  return key;
}

test('the Settings panel edits the title, limit and repositories, logs each change in History, and is gone in a cancelled room', async ({ page, consoleErrors }) => {
  const key = await seed();
  await page.goto(`/#/initiatives/${key}`);
  await page.getByTestId('settings-open').click();

  // Title: the room header changes at once, and the key stays.
  await page.getByTestId('setting-title-input').fill('A new project title');
  await page.getByTestId('setting-title-save').click();
  await expect(page.getByTestId('setting-title-saved')).toHaveText('Saved.');
  await expect(page.locator('.room-head h2')).toHaveText('A new project title');
  await expect(page).toHaveURL(new RegExp(`#/initiatives/${key}$`));

  // Limit: a value outside 1 to 10 is refused with a plain reason, a good one is saved.
  await page.getByTestId('setting-cap-input').fill('11');
  await page.getByTestId('setting-cap-save').click();
  await expect(page.getByTestId('setting-cap-error')).toHaveText('The limit must be a whole number from 1 to 10.');
  expect(consoleErrors.splice(0).every((e) => /status of 400/.test(e))).toBe(true);
  await page.getByTestId('setting-cap-input').fill('5');
  await page.getByTestId('setting-cap-save').click();
  await expect(page.getByTestId('setting-cap-saved')).toBeVisible();

  // A repository: base, deploy settings and the note about the Architect's next start.
  await expect(page.getByTestId('settings-repo-note')).toContainText('from its next start');
  const app = page.locator('[data-testid="repo-settings"][data-slug="app"]');
  await app.getByTestId('repo-base-input').fill('develop');
  await app.getByTestId('repo-base-save').click();
  await expect(app.getByTestId('repo-base-saved')).toContainText('The Architect uses a change of repositories from its next start.');
  await app.getByTestId('repo-deploy-workflow').fill('not a workflow');
  await app.getByTestId('repo-deploy-save').click();
  await expect(app.getByTestId('repo-deploy-error')).toHaveText('The workflow must be a workflow file name such as deploy.yml.');
  expect(consoleErrors.splice(0).every((e) => /status of 400/.test(e))).toBe(true);
  await app.getByTestId('repo-deploy-workflow').fill('deploy.yml');
  await app.getByTestId('repo-deploy-job').fill('ship');
  await app.getByTestId('repo-deploy-save').click();
  await expect(app.getByTestId('repo-deploy-saved')).toBeVisible();

  // Add a repository (the path is checked by the server), then remove another one.
  await page.getByTestId('repo-add-path').fill('relative/path');
  await page.getByTestId('repo-add-save').click();
  await expect(page.getByTestId('repo-add-error')).toContainText('absolute');
  expect(consoleErrors.splice(0).every((e) => /status of 400/.test(e))).toBe(true);
  await page.getByTestId('repo-add-path').fill(`/home/e2e/${key}/billing`);
  await page.getByTestId('repo-add-save').click();
  await expect(page.locator('[data-testid="repo-settings"][data-slug="billing"]')).toBeVisible();
  await page.locator('[data-testid="repo-settings"][data-slug="spare"]').getByTestId('repo-remove').click();
  await page.getByTestId('repo-remove-confirm-save').click();
  await expect(page.locator('[data-testid="repo-settings"][data-slug="spare"]')).toHaveCount(0);

  // Removing the repository the card names is refused with the reason.
  await app.getByTestId('repo-remove').click();
  await page.getByTestId('repo-remove-confirm-save').click();
  await expect(page.getByTestId('repo-remove-confirm-error')).toContainText('card a of the current design names it');
  expect(consoleErrors.splice(0).every((e) => /status of 409/.test(e))).toBe(true);

  // History lists each change beside the versions, and no version was added.
  await page.getByTestId('tab-history').click();
  await expect(page.getByTestId('history-setting')).toHaveCount(6);
  await expect(page.getByTestId('history-setting').filter({ hasText: 'base branch changed from main to develop' })).toHaveCount(1);
  await expect(page.getByTestId('history-row')).toHaveCount(1);

  // The Initiatives list shows the new title without a reload.
  await page.goto('/#/initiatives');
  await expect(page.locator(`[data-testid="initiative-card"][data-key="${key}"]`)).toContainText('A new project title');

  // A cancelled room has no Settings panel, and its routes are refused.
  await page.goto(`/#/initiatives/${key}`);
  await page.getByTestId('cancel-project').click();
  await page.getByTestId('cancel-confirm-button').click();
  await expect(page.getByTestId('cancelled-banner')).toBeVisible();
  await expect(page.getByTestId('settings-open')).toHaveCount(0);
  const refused = await clientFetch(`${BASE}/api/initiatives/${key}/cap`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cap: 2 }) });
  expect(refused.status).toBe(409);
  expect((await refused.json()).message).toContain('is cancelled');
});
