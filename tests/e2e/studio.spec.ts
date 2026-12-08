import { expect, test, type Page } from '@playwright/test';

const ADMIN = { name: 'E2E Admin', email: 'e2e-admin@studio.test', password: 'E2E-Password-123456' };

async function signIn(page: Page) {
  await page.goto('/login');
  const setup = page.locator('#name');
  if (await setup.isVisible({ timeout: 5_000 }).catch(() => false)) await setup.fill(ADMIN.name);
  await page.fill('#email', ADMIN.email);
  await page.fill('#password', ADMIN.password);
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
}

test.describe.configure({ mode: 'serial' });

test('first-run setup creates the admin and shows demo mode', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page);
  await expect(page.getByRole('link', { name: 'DEMO MODE' })).toBeVisible();
  await page.goto('/workflows');
  await expect(page.getByText('Demo: AI Video to YouTube (every 6 hours)')).toBeVisible();
  expect(errors).toEqual([]);
});

test('builder: edit, execute the demo workflow and watch every node succeed', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page);
  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);
  await expect(page.locator('[data-testid=node-prompt]')).toBeVisible();

  // Selecting a node opens its configuration panel.
  await page.locator('[data-testid=node-prompt]').click();
  await expect(page.getByLabel(/Duration \(seconds\)/)).toBeVisible();
  await page.getByLabel(/Duration \(seconds\)/).fill('10');

  // Execute (saves first) and follow the live statuses.
  await page.locator('[data-testid=execute-workflow]').click();
  await expect(page.locator('[data-testid=node-schedule]')).toHaveAttribute('data-status', 'SUCCESS', { timeout: 30_000 });
  await expect(page.locator('[data-testid=node-published]')).toHaveAttribute('data-status', 'SUCCESS', { timeout: 200_000 });
  for (const id of ['prompt', 'gemini', 'video', 'voiceover', 'subtitles', 'music', 'render', 'thumbnail', 'approval', 'youtube']) {
    await expect(page.locator(`[data-testid=node-${id}]`)).toHaveAttribute('data-status', 'SUCCESS');
  }
  // Completed nodes show their execution time; the run summary shows the total.
  await expect(page.locator('[data-testid=node-render]')).toContainText(/Succeeded\s*[\d.]+\s?(ms|s|m)/);
  await expect(page.getByTestId('run-status')).toContainText(/Succeeded in/);
  expect(errors).toEqual([]);
});

test('builder: add, connect, run and delete nodes in a new workflow', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page);
  await page.goto('/workflows');
  await page.getByRole('button', { name: 'New workflow' }).first().click();
  await page.fill('#wf-name', 'E2E blank workflow');
  await page.selectOption('#wf-template', 'blank');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.waitForURL(/\/workflows\/[^/]+$/);

  const nodes = page.locator('[data-testid^="node-"][data-status]');
  await expect(nodes).toHaveCount(1);
  const trigger = page.locator('[data-testid=node-manual]');
  await expect(trigger).toBeVisible();

  // Add a node from the palette.
  await page.getByRole('button', { name: /Set Variables/ }).click();
  await expect(nodes).toHaveCount(2);
  const ids = await nodes.evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
  const addedId = ids.find((id) => id !== 'node-manual')!;
  expect(addedId).toBeTruthy();
  const target = page.locator(`[data-testid="${addedId}"]`);
  // Move it away from the trigger so both handles are reachable.
  const tb = (await trigger.boundingBox())!;
  const nb = (await target.boundingBox())!;
  await page.mouse.move(nb.x + nb.width / 2, nb.y + 10);
  await page.mouse.down();
  await page.mouse.move(tb.x + tb.width + 200, tb.y + 10, { steps: 8 });
  await page.mouse.up();

  // Connect trigger output → new node input by dragging between handles.
  const from = (await trigger.locator('.react-flow__handle.source').boundingBox())!;
  const to = (await target.locator('.react-flow__handle.target').boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);

  // Running proves the connection was saved and is executable.
  await page.locator('[data-testid=execute-workflow]').click();
  await expect(target).toHaveAttribute('data-status', 'SUCCESS', { timeout: 60_000 });

  // A connection can be removed from its own delete button (shown when the edge is selected).
  await page.locator('.react-flow__edge').first().click({ force: true });
  await page.getByRole('button', { name: 'Delete connection' }).click();
  await expect(page.locator('.react-flow__edge')).toHaveCount(0);
  await page.keyboard.press('Control+z');
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);

  // Delete the node with the keyboard; its edge goes with it.
  await target.click();
  await page.keyboard.press('Delete');
  await expect(nodes).toHaveCount(1);
  await expect(page.locator('.react-flow__edge')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('builder: zoom, fit, minimap and full-screen controls', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page);
  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);
  await expect(page.locator('[data-testid=node-prompt]')).toBeVisible();

  const zoom = page.getByTestId('zoom-level');
  const before = await zoom.innerText();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(zoom).not.toHaveText(before);
  await zoom.click(); // reset to 100%
  await expect(zoom).toHaveText('100%');
  await page.getByRole('button', { name: 'Fit to view' }).click();
  await expect(zoom).not.toHaveText('100%');

  await expect(page.locator('.react-flow__minimap')).toBeVisible();
  await page.getByRole('button', { name: 'Hide minimap' }).click();
  await expect(page.locator('.react-flow__minimap')).toHaveCount(0);
  await page.getByRole('button', { name: 'Show minimap' }).click();
  await expect(page.locator('.react-flow__minimap')).toBeVisible();

  await page.getByRole('button', { name: 'Full-screen canvas' }).click();
  await expect(page.locator('[data-fullscreen]')).toBeVisible();
  // The canvas covers the whole window (the app sidebar and header are behind it).
  const box = (await page.locator('[data-fullscreen]').boundingBox())!;
  const vp = page.viewportSize()!;
  expect([box.x, box.y, Math.round(box.width), Math.round(box.height)]).toEqual([0, 0, vp.width, vp.height]);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-fullscreen]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('the generated video is listed and its upload is clearly simulated', async ({ page }) => {
  await signIn(page);
  await page.goto('/executions');
  await expect(page.getByText('Success', { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await page.goto('/videos');
  const card = page.locator('a[href^="/videos/"]').first();
  await expect(card).toBeVisible();
  await card.click();
  await page.waitForURL(/\/videos\/[^/]+$/);
  await expect(page.locator('video')).toBeVisible();
  await expect(page.getByText(/simulated/i).first()).toBeVisible();
  // No real YouTube watch link is ever shown for a demo upload.
  await expect(page.locator('a[href*="youtube.com/watch"]')).toHaveCount(0);
});

test('builder: live run shows animated edges and an approval-required node', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page);
  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);

  // Turn on manual approval for this run.
  await page.locator('[data-testid=node-approval]').click();
  await page.getByLabel('Require manual approval').click();
  await expect(page.getByLabel('Require manual approval')).toHaveAttribute('data-state', 'checked');

  await page.locator('[data-testid=execute-workflow]').click();
  // While data flows, the connection into the running node is animated and later nodes are pending.
  await expect(page.locator('.studio-edge--active').first()).toBeAttached({ timeout: 60_000 });
  await expect(page.locator('[data-testid=node-published]')).toContainText('Pending');

  // The approval node asks for a decision, and the run summary links to the review page.
  const approval = page.locator('[data-testid=node-approval]');
  await expect(approval).toHaveAttribute('data-status', 'WAITING', { timeout: 200_000 });
  await expect(approval).toContainText('Approval required');
  await expect(approval.getByRole('link', { name: 'Review' })).toHaveAttribute('href', /\/executions\//);
  await expect(page.getByTestId('run-status')).toContainText('Waiting for your approval');

  // Stop the run instead of publishing.
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByTestId('run-status')).toContainText('Cancelled', { timeout: 30_000 });
  expect(errors).toEqual([]);
});
