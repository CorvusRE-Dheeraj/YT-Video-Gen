import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

test('Pixabay: save a credential and select it as the Video Generation provider (no API calls)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const external: string[] = [];
  page.on('request', (r) => {
    if (/pixabay\.com/.test(r.url())) external.push(r.url());
  });
  await signIn(page);

  // Credential manager: the key is entered once and only a masked hint is shown afterwards.
  await page.goto('/credentials');
  await page.getByRole('button', { name: 'Add credential' }).first().click();
  await page.selectOption('#c-provider', 'pixabay');
  await page.fill('#c-name', 'E2E Pixabay');
  await page.fill('#c-apiKey', '12345678-abcdef0123456789abcdef01');
  await page.getByRole('button', { name: 'Save' }).click();
  const row = page.getByRole('row', { name: /E2E Pixabay/ });
  await expect(row).toContainText('Pixabay API');
  await expect(page.getByText('12345678-abcdef0123456789abcdef01')).toHaveCount(0);

  await page.goto('/integrations');
  await expect(page.getByRole('heading', { name: 'Pixabay stock media' })).toBeVisible();

  // Automated use stays off by default.
  await page.goto('/settings');
  await expect(page.getByText('Stock media usage policy')).toBeVisible();
  await expect(page.getByLabel('Allow Pixabay in scheduled and webhook runs')).toHaveAttribute('data-state', 'unchecked');

  // Builder: choosing Pixabay shows only Pixabay credentials, its options and the usage note.
  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);
  await page.locator('[data-testid=node-video]').click();
  await page.selectOption('#f-video-provider', 'pixabay_video');
  await expect(page.getByTestId('pixabay-usage-note')).toBeVisible();
  await expect(page.getByLabel('Pixabay video type')).toBeVisible();
  const cred = page.locator('#cred-video');
  await expect(cred.locator('option', { hasText: 'E2E Pixabay' })).toHaveCount(1);
  await expect(cred.locator('option')).toHaveCount(2); // "None" + the Pixabay credential
  const value = await cred.locator('option', { hasText: 'E2E Pixabay' }).getAttribute('value');
  await cred.selectOption(value!);
  await expect(cred).not.toHaveValue('');
  // Switching back to the demo renderer needs no credential.
  await page.selectOption('#f-video-provider', 'demo');
  await expect(page.getByText('The selected provider needs no credential.')).toBeVisible();
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test('Wikimedia Commons: select it as the Video Generation provider (no key, no external requests)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const external: string[] = [];
  page.on('request', (r) => {
    const host = new URL(r.url()).hostname;
    if (!['localhost', '127.0.0.1'].includes(host)) external.push(r.url());
  });
  await signIn(page);

  // Integrations: listed as free and keyless; the missing contact is explained.
  await page.goto('/integrations');
  const card = page.getByTestId('wikimedia-card');
  await expect(card.getByRole('heading', { name: 'Wikimedia Commons (Free Stock Media)' })).toBeVisible();
  await expect(card).toContainText('Contact not set');
  await expect(card).toContainText('WIKIMEDIA_CONTACT');

  // Builder: the provider is in the dropdown, needs no credential and shows its options and notes.
  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);
  await page.locator('[data-testid=node-video]').click();
  const provider = page.locator('#f-video-provider');
  await expect(provider.locator('option', { hasText: 'Wikimedia Commons (Free Stock Media)' })).toHaveCount(1);
  await page.selectOption('#f-video-provider', 'wikimedia');
  await expect(page.getByText('The selected provider needs no credential.')).toBeVisible();
  await expect(page.getByLabel('Use a licensed photo with zoom/pan when no video matches')).toBeVisible();
  // Busy-provider fallback: the user's own library by default, or nothing.
  const fallback = page.getByLabel('When Wikimedia Commons is busy or finds nothing');
  await expect(fallback).toBeVisible();
  await expect(fallback).toHaveValue('local_library');
  await expect(fallback.locator('option')).toHaveCount(2);
  const note = page.getByTestId('wikimedia-note');
  await expect(note).toContainText('If Commons is busy');
  await expect(note).toContainText('Only public domain, CC0 and CC BY files are accepted');
  await expect(note).toContainText('1920x1080 or 1080x1920');
  await expect(note.getByRole('alert')).toContainText('WIKIMEDIA_CONTACT');
  // Switching back leaves the saved workflow untouched.
  await page.selectOption('#f-video-provider', 'demo');
  await expect(page.getByTestId('wikimedia-note')).toHaveCount(0);
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test('Gemini: primary and free-tier fallback models, busy handling settings (no external requests)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const external: string[] = [];
  page.on('request', (r) => {
    const host = new URL(r.url()).hostname;
    if (!['localhost', '127.0.0.1'].includes(host)) external.push(r.url());
  });
  await signIn(page);
  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);
  await page.locator('[data-testid=node-gemini]').click();

  // Primary model: documented models, paid-only ones labelled as such.
  const primary = page.locator('#f-gemini-model');
  await expect(primary.locator('option', { hasText: 'Gemini 3.6 Flash (free tier)' })).toHaveCount(1);
  await expect(primary.locator('option', { hasText: 'Gemini 4 Carbon (strongest reasoning · paid only)' })).toHaveCount(1);

  // Fallbacks: only verified free-tier models can be chosen; the defaults are ticked in order.
  const fallbacks = page.getByTestId('gemini-fallback-models');
  await expect(fallbacks.locator('input[type=checkbox]')).toHaveCount(4);
  await expect(fallbacks).not.toContainText('gemini-4-carbon');
  await expect(fallbacks).not.toContainText('gemini-4-neon');
  await expect(fallbacks.getByRole('checkbox', { name: /gemini-3\.6-flash/ })).toBeChecked();
  await expect(fallbacks.getByRole('checkbox', { name: /gemini-4-hydrogen/ })).not.toBeChecked();

  const note = page.getByTestId('gemini-note');
  await expect(note).toContainText('Retrying Gemini');
  await expect(note).toContainText('Waiting for provider');
  await expect(note).toContainText('free of charge');

  // Advanced settings: retries, long wait, maximum waiting time and the daily limit.
  await page.getByRole('tab', { name: /Settings/ }).click();
  await expect(page.locator('#f-gemini-maxRetries')).toHaveValue('4');
  await expect(page.locator('#f-gemini-deferMinutes')).toHaveValue('15');
  await expect(page.locator('#f-gemini-maxWaitMinutes')).toHaveValue('60');
  await expect(page.getByLabel('Daily Gemini request limit')).toHaveValue('');
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test('Local Stock Media Library: upload a licensed photo, tag it and select it as the Video Generation provider', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const external: string[] = [];
  page.on('request', (r) => {
    const host = new URL(r.url()).hostname;
    if (!['localhost', '127.0.0.1'].includes(host)) external.push(r.url());
  });
  // A real 1280x720 PNG made with the bundled FFmpeg (the API probes uploads with FFprobe).
  const require = createRequire(import.meta.url);
  const ffmpegPath = require('ffmpeg-static') as string;
  const png = path.join(mkdtempSync(path.join(tmpdir(), 'studio-e2e-lib-')), 'sunrise.png');
  const r = spawnSync(ffmpegPath, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=1280x720',
    '-frames:v',
    '1',
    png,
  ]);
  expect(r.status).toBe(0);
  await signIn(page);

  // Builder: an empty library is reported in the node before anything is uploaded.
  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);
  await page.locator('[data-testid=node-video]').click();
  await page.selectOption('#f-video-provider', 'local_library');
  const panel = page.getByTestId('library-node-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('alert')).toContainText('No usable videos or photos');
  await expect(page.getByText('The selected provider needs no credential.')).toBeVisible();

  // Settings → Media library: upload with tags, category and licence.
  await page.goto('/settings?tab=media');
  const library = page.getByTestId('stock-library');
  await expect(library.getByText('No stock media uploaded yet.')).toBeVisible();
  await page.setInputFiles('#lib-file', png);
  await page.fill('#lib-title', 'Sunrise over hills');
  await page.fill('#lib-cat', 'nature');
  await page.fill('#lib-tags', 'sunrise, hills, morning, sky');
  const uploadBtn = library.getByRole('button', { name: /^Upload/ });
  await expect(uploadBtn).toBeDisabled(); // the licence is required
  await page.fill('#lib-lic', 'Own footage');
  await uploadBtn.click();
  const item = library.locator('[data-testid^=library-item-]');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('Sunrise over hills');
  await expect(item).toContainText('1280x720');
  await expect(item).toContainText('Licence: Own footage');
  await expect(item).toContainText('sunrise');
  await expect(page.getByTestId('library-summary')).toContainText('categories: nature');

  // Search filters the grid.
  await library.getByLabel('Search the library').fill('ocean');
  await expect(library.getByText('No items match the filters.')).toBeVisible();
  await library.getByLabel('Search the library').fill('hills');
  await expect(item).toHaveCount(1);

  // Back in the builder the node now reports the usable item (the workflow is not saved).
  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);
  await page.locator('[data-testid=node-video]').click();
  await page.selectOption('#f-video-provider', 'local_library');
  await expect(page.getByText('1 usable')).toBeVisible();
  await expect(page.getByTestId('library-node-panel').getByRole('alert')).toHaveCount(0);
  await page.selectOption('#f-video-provider', 'demo');

  // Clean up so later tests see the original state.
  await page.goto('/settings?tab=media');
  await library.getByRole('button', { name: 'Delete Sunrise over hills' }).click();
  await page.getByRole('button', { name: 'Remove' }).click();
  await expect(library.getByText('No stock media uploaded yet.')).toBeVisible();
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test('Piper TTS: test, preview, select in the Voiceover node, save, run and reload', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const external: string[] = [];
  page.on('request', (r) => {
    const host = new URL(r.url()).hostname;
    if (!['localhost', '127.0.0.1'].includes(host)) external.push(r.url());
  });
  await signIn(page);

  // Integrations: honest status until real audio was produced, then "Working".
  await page.goto('/integrations');
  const card = page.getByTestId('piper-card');
  await expect(card).toContainText('Installed · not tested');
  await expect(card).toContainText('API key required');
  await card.getByRole('button', { name: 'Test voice' }).click();
  await expect(card).toContainText('Working');
  await card.getByRole('button', { name: 'Manage voices' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('piper-installed-en_US-ljspeech-medium')).toContainText('Commercial use OK');
  await dialog.getByRole('button', { name: /Generate preview/ }).click();
  await expect(dialog.getByTestId('piper-preview-audio')).toBeVisible();
  await expect(dialog.getByTestId('piper-preview-meta')).toContainText('en_US-ljspeech-medium');
  await page.keyboard.press('Escape');

  // Builder: choose Piper, no credential, voice list, preview.
  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);
  await page.locator('[data-testid=node-prompt]').click();
  await page.getByLabel(/Duration \(seconds\)/).fill('10');
  await page.locator('[data-testid=node-voiceover]').click();
  await page.selectOption('#f-voiceover-provider', 'piper');
  await expect(page.getByText('The selected provider needs no credential.')).toBeVisible();
  await expect(page.locator('#f-voiceover-pitch')).toHaveCount(0); // unsupported by Piper
  await expect(page.locator('#f-voiceover-piperVoice option[value="en_US-ljspeech-medium"]')).toContainText('LJSpeech — English');
  await page.selectOption('#f-voiceover-piperVoice', 'en_US-ljspeech-medium');
  const panel = page.getByTestId('piper-node-panel');
  await panel.getByRole('button', { name: 'Preview voice' }).click();
  await panel.getByRole('button', { name: /Generate preview/ }).click();
  await expect(panel.getByTestId('piper-preview-audio')).toBeVisible();

  // Execute (saves first): the Voiceover node succeeds with local Piper audio and the video renders.
  await page.locator('[data-testid=execute-workflow]').click();
  await expect(page.locator('[data-testid=node-voiceover]')).toHaveAttribute('data-status', 'SUCCESS', { timeout: 120_000 });
  await expect(page.locator('[data-testid=node-render]')).toHaveAttribute('data-status', 'SUCCESS', { timeout: 200_000 });

  // Reload: the Piper selection was saved.
  await page.reload();
  await page.locator('[data-testid=node-voiceover]').click();
  await expect(page.locator('#f-voiceover-provider')).toHaveValue('piper');
  await expect(page.locator('#f-voiceover-piperVoice')).toHaveValue('en_US-ljspeech-medium');
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

function watchPage(page: Page) {
  const errors: string[] = [];
  const external: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    // The 401 of the session probe on the login page is expected.
    if (m.type() === 'error' && !/status of 401/.test(m.text())) errors.push(m.text());
  });
  page.on('request', (r) => {
    const host = new URL(r.url()).hostname;
    if (!['localhost', '127.0.0.1'].includes(host)) external.push(r.url());
  });
  return { errors, external };
}

test('studio navigation: grouped sidebar, light theme by default, every page loads', async ({ page }) => {
  const w = watchPage(page);
  await signIn(page);
  await expect(page.locator('html')).toHaveClass(/light/);
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const group of ['Studio', 'Advanced', 'Workspace']) await expect(nav.getByText(group, { exact: true })).toBeVisible();
  const pages: [string, string, RegExp][] = [
    ['Overview', '/', /Overview/],
    ['Create Video', '/create', /Create Video/],
    ['My Videos', '/videos', /My Videos/],
    ['Automation', '/automation', /Automation/],
    ['Executions', '/executions', /Executions/],
    ['Workflows', '/workflows', /Workflows/],
    ['Prompt Templates', '/prompts', /Prompt/],
    ['Media Library', '/media-library', /Media Library/],
    ['Integrations', '/integrations', /Integrations/],
    ['Credentials', '/credentials', /Credentials/],
    ['Analytics', '/analytics', /Analytics/],
    ['Settings', '/settings', /Settings/],
    ['Help', '/help', /Help/],
  ];
  for (const [label, href, heading] of pages) {
    await nav.getByRole('link', { name: label, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${href === '/' ? '/$' : href}`));
    await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(heading);
  }
  // Integrations: local components report backend-verified status.
  await page.goto('/integrations');
  await expect(page.getByTestId('ffmpeg-card')).toContainText('Working');
  await expect(page.getByTestId('library-card')).toContainText('Empty');
  expect(w.external).toEqual([]);
  expect(w.errors).toEqual([]);
});

test('Create Video: save a draft, generate it in demo mode and follow the live progress', async ({ page }) => {
  const w = watchPage(page);
  await signIn(page);
  await page.getByTestId('topbar-create-video').click();
  await page.waitForURL(/\/create$/);
  await expect(page.getByTestId('demo-banner')).toBeVisible();
  // Safe defaults.
  await expect(page.locator('#studio-privacy')).toHaveValue('private');
  await expect(page.getByTestId('toggle-approval').getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#studio-voice-engine')).toHaveValue('piper');
  // No Wikimedia contact and an empty library in this environment → the labelled demo renderer.
  await expect(page.locator('#studio-visual')).toHaveValue('demo');

  await page.fill('#studio-name', 'E2E studio video');
  await page.fill('#studio-topic', 'Three facts about honeybees');
  await page.getByRole('radio', { name: '15 s' }).click();
  await page.getByTestId('toggle-approval').getByRole('switch').click(); // run straight through to the simulated upload
  await page.getByTestId('save-draft').click();
  await expect(page.getByText('Draft saved')).toBeVisible();
  await expect(page).toHaveURL(/workflow=/);

  await page.getByTestId('generate-video').click();
  const progress = page.getByTestId('production-progress');
  await expect(progress).toBeVisible({ timeout: 15_000 });
  await expect(page).toHaveURL(/execution=/);
  await expect(progress.getByTestId('stage-list').locator('li')).toHaveCount(11);
  await expect(progress.getByTestId('stage-done')).toHaveAttribute('data-status', 'completed', { timeout: 200_000 });
  for (const id of ['prompt', 'script', 'media', 'voice', 'render', 'upload'])
    await expect(progress.getByTestId(`stage-${id}`)).toHaveAttribute('data-status', 'completed');
  await expect(progress.getByTestId('cancel-generation')).toHaveCount(0);
  // Simulated upload: labelled, and never a YouTube link.
  await expect(progress.getByTestId('progress-results')).toContainText('Simulated upload');
  await expect(progress.locator('a[href*="youtube.com"], a[href*="youtu.be"]')).toHaveCount(0);

  // My Videos: list view shows the new video without a YouTube link.
  await page.goto('/videos');
  await page.getByTestId('videos-view-list').click();
  const list = page.getByTestId('videos-list');
  await expect(list).toBeVisible();
  await expect(list.locator('a[href*="youtube.com"]')).toHaveCount(0);
  // Executions: the new columns are present.
  await page.goto('/executions');
  const header = page.locator('thead tr').first();
  await expect(header).toContainText('Failed step');
  await expect(header).toContainText('Retries');
  await expect(header).toContainText('Actions');
  expect(w.external).toEqual([]);
  expect(w.errors).toEqual([]);
});

test('Automation: save as automation (paused), activate, pause and edit with the simplified form', async ({ page }) => {
  const w = watchPage(page);
  await signIn(page);
  await page.goto('/create');
  await page.fill('#studio-name', 'E2E nightly video');
  await page.fill('#studio-topic', 'Space weather explained');
  await page.getByTestId('save-as-automation').click();
  await page.selectOption('#automation-preset', '1d');
  await page.getByTestId('confirm-save-automation').click();
  await page.waitForURL(/\/automation$/);

  const card = page.getByTestId('automation-card').filter({ hasText: 'E2E nightly video' });
  await expect(card).toContainText('Daily');
  await expect(card).toContainText('Paused'); // never activated automatically
  await card.getByTestId('automation-activate').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Activate' }).click();
  await expect(card).toContainText('Active');
  await card.getByTestId('automation-deactivate').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Pause' }).click();
  await expect(card).toContainText('Paused');

  // Edit opens the simplified form in automation mode with the saved schedule.
  await card.getByRole('button', { name: 'Edit' }).click();
  await page.waitForURL(/\/create\?workflow=.+mode=automation/);
  await expect(page.locator('#studio-name')).toHaveValue('E2E nightly video');
  await expect(page.locator('#studio-repeat')).toHaveValue('1d');
  await page.selectOption('#studio-repeat', '3h');
  await page.getByTestId('save-automation').click();
  await expect(page.getByText('Automation saved', { exact: true })).toBeVisible();
  await page.goto('/automation');
  await expect(page.getByTestId('automation-card').filter({ hasText: 'E2E nightly video' })).toContainText('Every 3 hours');
  expect(w.external).toEqual([]);
  expect(w.errors).toEqual([]);
});

test('Piper TTS: clear guidance when Piper is not installed', async ({ page }) => {
  await signIn(page);
  await page.route('**/api/integrations/piper/status', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({
      response: res,
      json: { ...body, state: 'not_installed', installed: false, voicesInstalled: 0, voiceIds: [], version: null },
    });
  });
  await page.route('**/api/integrations/piper/voices', (route) =>
    route.fulfill({ json: { defaultVoice: 'en_US-ljspeech-medium', installed: [], catalog: [] } }),
  );
  await page.goto('/integrations');
  const card = page.getByTestId('piper-card');
  await expect(card).toContainText('Not installed');
  await expect(card.getByRole('button', { name: 'Test voice' })).toBeDisabled();
  await card.getByRole('button', { name: 'Setup instructions' }).click();
  await expect(page.getByRole('dialog')).toContainText('npm run setup:piper');
  await page.keyboard.press('Escape');

  await page.goto('/workflows');
  await page.getByText('Demo: AI Video to YouTube (every 6 hours)').click();
  await page.waitForURL(/\/workflows\/[^/]+$/);
  await page.locator('[data-testid=node-voiceover]').click();
  await expect(page.locator('#f-voiceover-provider')).toHaveValue('piper'); // saved by the previous test
  const panel = page.getByTestId('piper-node-panel');
  await expect(panel.getByRole('alert')).toContainText('Piper is not installed on the server');
  await expect(panel.getByRole('alert')).toContainText('npm run setup:piper');
  await expect(panel.getByRole('button', { name: 'Preview voice' })).toHaveCount(0);
});
