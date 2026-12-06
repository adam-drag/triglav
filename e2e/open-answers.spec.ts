import { BASE, clientFetch, expect, openCard, test } from './fixtures.ts';

// D3 and D9 of initiative triglav-improvements-d78adc on the :7401 stack: the Client answers two open decisions in a row
// from the room (a choice, then the recommendation), and the card gated on both turns from Locked to Ready.

const design = {
  format: 1,
  title: 'Open answers e2e',
  blocks: [
    { kind: 'wave', id: 'W-1', title: 'Wave one', when: 'Now', jobs: ['a'] },
    { kind: 'open', id: 'O-one', title: 'First question', body: 'Which host?', choices: ['The app host', '<img src=x onerror=alert(1)>'], rec: 'Use the app host.' },
    { kind: 'open', id: 'O-two', title: 'Second question', body: 'Which format?', choices: ['PDF'], rec: 'Use PDF.' },
    {
      kind: 'card', id: 'a', title: 'Gated card', repo: 'app', wave: 'W-1', deps: [], goal: 'Build it.', scope: ['One change'], out: [], accept: ['It works'],
      verify: ['Run the tests'], traps: [], safety: [], dod: [], gates: [{ kind: 'decision', ref: 'O-one' }, { kind: 'decision', ref: 'O-two' }],
    },
  ],
};

test('the Client answers two open decisions one after another and the gated card becomes Ready', async ({ page, consoleErrors: _ }) => {
  const key = `answers-e2e-${Date.now().toString(36)}`;
  const body = { key, title: `Answers e2e ${key}`, repos: [{ slug: 'app', path: `/nonexistent-e2e/${key}`, base: 'main', github: 'owner/app' }], source: 'e2e', doc: design };
  const res = await clientFetch(`${BASE}/api/initiatives`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(res.status, await res.clone().text()).toBe(200);

  await page.goto(`/#/initiatives/${key}`);
  await page.getByTestId('tab-plan').click();
  await expect((await openCard(page, 'Gated card')).getByTestId('job-state')).toHaveText('Locked');

  await page.getByTestId('tab-design').click();
  // Each undecided open block shows its buttons in its own row, without the walk and without opening the row.
  const rowO2 = page.locator('[data-testid="design-block"][data-id="O-two"]');
  await expect(rowO2.getByTestId('block-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(rowO2.getByTestId('answer-choice').first()).toBeVisible();
  await expect(rowO2.getByTestId('answer-rec')).toBeVisible();
  await page.getByTestId('answer-walk-open').click();
  const walk = page.getByTestId('answer-walk');
  await expect(walk.getByTestId('answer-walk-block')).toHaveAttribute('data-id', 'O-one');
  // The markup-like choice is text, not an element.
  await expect(walk.getByTestId('answer-choice').nth(1)).toHaveText('<img src=x onerror=alert(1)>');
  await expect(walk.locator('img')).toHaveCount(0);
  await walk.getByTestId('answer-choice').first().click();

  // The next undecided decision comes up without a reload.
  await expect(walk.getByTestId('answer-walk-block')).toHaveAttribute('data-id', 'O-two');
  await walk.getByTestId('answer-rec').click();
  await expect(walk.getByTestId('answer-walk-done')).toHaveText('Every open decision is answered.');

  const got = await (await clientFetch(`${BASE}/api/initiatives/${key}`)).json();
  expect(got.initiative.current_version).toBe(3);

  await page.getByTestId('tab-plan').click();
  await expect((await openCard(page, 'Gated card')).getByTestId('job-state')).toHaveText('Ready');
});
