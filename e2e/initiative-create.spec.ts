import { expect, openLive, test } from './fixtures.ts';

// New job, the third choice: the Client creates two initiatives from one title and one repository. The server makes a key for
// each, so both rooms open at version 1 with their own addresses. ORCH_HOST_HOME is /home/e2e on the e2e stack, so the path is
// inside it. Nothing checks the directory at creation: the runner only reads it when an Architect starts.
test('New job creates two initiatives from the same title and repository, and both rooms open at version 1', async ({ page, consoleErrors: _ }) => {
  const keys: string[] = [];
  for (let i = 0; i < 2; i++) {
    await openLive(page, 'new');
    await page.getByTestId('kind-initiative').click();
    await expect(page.getByTestId('new-initiative-form')).toBeVisible();
    await page.getByTestId('initiative-title').fill('Create flow');
    await page.getByTestId('initiative-repo-path').fill('/home/e2e/create-flow/app');
    await page.getByTestId('initiative-repo-base').fill('main');
    await page.getByTestId('initiative-prompt').fill('Plan the create flow. Keep it small.');
    await page.getByTestId('initiative-submit').click();
    await page.waitForURL(/#\/initiatives\/create-flow-[0-9a-f]{6}$/);
    keys.push(page.url().split('#/initiatives/')[1]!);
    await expect(page.getByTestId('room-version')).toHaveValue('1');
  }
  expect(keys[0]).not.toBe(keys[1]);

  // Both rooms open on their own addresses, at version 1, and History names the trigger as Created.
  for (const key of keys) {
    await page.goto(`/#/initiatives/${key}`);
    await page.getByTestId('tab-design').click();
    await expect(page.getByTestId('room-version')).toHaveValue('1');
    await page.getByTestId('tab-history').click();
    await expect(page.getByTestId('history-trigger').first()).toHaveText('Created');
    await page.getByTestId('tab-design').click();
  }
});

// The draft of the New initiative form lives in the page, so switching to another kind and back keeps what the Client typed.
test('a New initiative draft is kept when the Client switches to another kind and back', async ({ page, consoleErrors: _ }) => {
  await openLive(page, 'new');
  await page.getByTestId('kind-initiative').click();
  await page.getByTestId('initiative-title').fill('Kept draft');
  await page.getByTestId('initiative-repo-path').fill('/home/e2e/kept-draft/app');
  await page.getByTestId('initiative-prompt').fill('Keep this text.');
  await page.getByTestId('kind-implement').click();
  await expect(page.getByTestId('new-initiative-form')).toHaveCount(0);
  await page.getByTestId('kind-initiative').click();
  await expect(page.getByTestId('initiative-title')).toHaveValue('Kept draft');
  await expect(page.getByTestId('initiative-repo-path')).toHaveValue('/home/e2e/kept-draft/app');
  await expect(page.getByTestId('initiative-prompt')).toHaveValue('Keep this text.');
});

// A new project asks its Architect to draft the design: the request is the first message of the chat, and the room says the
// Architect is drafting. The GitHub repository is set at creation and can be changed in the Settings panel.
test('a new project shows the first message to the Architect, and its GitHub repository can be changed in the room', async ({ page, consoleErrors }) => {
  // The Architect pane is folded to its rail: the drafting note must still be seen.
  await page.addInitScript(() => localStorage.setItem('triglav.architect-width', 'rail'));
  await openLive(page, 'new');
  await page.getByTestId('kind-initiative').click();
  await page.getByTestId('initiative-title').fill('First message');
  await page.getByTestId('initiative-repo-path').fill('/home/e2e/first-message/app');
  await page.getByTestId('initiative-repo-github').fill('acme/app');
  await page.getByTestId('initiative-prompt').fill('Plan the first message flow.');
  await page.getByTestId('initiative-submit').click();
  await page.waitForURL(/#\/initiatives\/first-message-[0-9a-f]{6}$/);
  await expect(page.getByTestId('draft-working')).toHaveText('The Architect is drafting the design. Its proposal will come here as a change for you to Confirm.');
  await expect(page.getByTestId('draft-retry-note')).toHaveCount(0);

  await page.getByTestId('architect-open').click();
  await expect(page.getByTestId('chat-client').first()).toContainText('Draft the design of this initiative from T-brief.');
  await page.getByTestId('settings-open').click();
  await expect(page.getByTestId('repo-settings-github')).toHaveValue('acme/app');
  await page.getByTestId('repo-settings-github').fill('acme/other');
  await page.getByTestId('repo-settings-save').click();
  await expect(page.getByTestId('repo-settings-saved')).toHaveText('Saved. The Architect uses a change of repositories from its next start. If it is running now, your next message restarts it.');
  // A bad value is refused by the server with a plain message that does not repeat it.
  await page.getByTestId('repo-settings-github').fill('not a slug');
  await page.getByTestId('repo-settings-save').click();
  await expect(page.getByTestId('repo-settings-error')).toHaveText('Repository app: The GitHub repository must be owner/name, for example acme/app.');
  expect(consoleErrors.splice(0).every((e) => /status of 400/.test(e))).toBe(true);
  // Clearing it is allowed, and a reload shows what was stored.
  await page.getByTestId('repo-settings-github').fill('');
  await page.getByTestId('repo-settings-save').click();
  await expect(page.getByTestId('repo-settings-saved')).toBeVisible();
  await page.reload();
  await page.getByTestId('settings-open').click();
  await expect(page.getByTestId('repo-settings-github')).toHaveValue('');
});

test('New project refuses a bad GitHub repository and names the repository, not the value', async ({ page, consoleErrors }) => {
  await openLive(page, 'new');
  await page.getByTestId('kind-initiative').click();
  await page.getByTestId('initiative-title').fill('Bad slug');
  await page.getByTestId('initiative-repo-path').fill('/home/e2e/bad-slug/app');
  await page.getByTestId('initiative-repo-github').fill('o/..');
  await page.getByTestId('initiative-prompt').fill('Plan it.');
  await page.getByTestId('initiative-submit').click();
  await expect(page.getByTestId('initiative-error')).toHaveText('Repository 1: The GitHub repository must be owner/name, for example acme/app.');
  expect(consoleErrors.splice(0).every((e) => /status of 400/.test(e))).toBe(true);
});
