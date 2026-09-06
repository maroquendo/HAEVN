import { expect, test, type Page } from '@playwright/test';
import type { MediaDownloadResponse, MediaUrlResponse } from '../../services/mediaApi';

const mediaFixture = {
  success: true,
  mediaReference: 'fixture-family/fixture-video.mp4',
  videoUrl: '/fixture-video.mp4',
  videoUrlExpiresAt: '2099-01-01T00:00:00Z',
  storage: 'local',
  fileSize: 1024,
  contentGeneration: 0,
} satisfies MediaUrlResponse;

const downloadFixture = {
  ...mediaFixture,
  videoId: 'dQw4w9WgXcQ',
  filename: 'fixture-video.mp4',
  localVideoUrl: '/fixture-video.mp4',
  familyId: 'fixture-family',
  duration: 4,
  cached: false,
} satisfies MediaDownloadResponse;

test.beforeEach(async ({ page }) => {
  // No fixture may send requests to a live Firebase project or paid provider.
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const response = url.pathname === '/api/haevn/download'
      ? downloadFixture
      : url.pathname === '/api/haevn/media-url'
        ? mediaFixture
      : url.pathname.includes('/extract')
        ? { success: true, videoId: 'dQw4w9WgXcQ', title: 'A New Planet Lesson', description: 'A lesson about planets.', duration: 4, thumbnailUrl: '/apple-touch-icon.png' }
        : { summary: 'A lesson about planets.', description: 'A lesson about planets.', answer: 'Planets orbit the Sun.', recommendations: [] };
    return route.fulfill({ json: response });
  });
});

const openTree = async (page: Page) => {
  await expect(page.getByRole('button', { name: 'Add Video', exact: true })).toBeVisible();
  const desktopButton = page.getByTitle('View Family Tree');
  if (await desktopButton.isVisible()) await desktopButton.click();
  else { await page.getByRole('button', { name: 'Open user menu' }).click(); await page.getByTitle('Family Tree', { exact: true }).click(); }
  await expect(page.getByRole('dialog', { name: 'Family tree', exact: true })).toBeVisible();
};

test('full app starts signed out and parent/child/registration controls remain reachable', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByText('Parent Access', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Create a new account' }).click();
  await expect(page.getByRole('heading', { name: 'Create Account' })).toBeVisible();
  await page.getByRole('button', { name: 'Already have an account? Sign in' }).click();
  await page.getByRole('button', { name: 'Child', exact: true }).click();
  await page.getByPlaceholder('e.g. Annabella').fill('Jamie');
  for (let count = 1; count <= 4; count++) {
    await page.getByRole('button', { name: '9', exact: true }).tap();
    await expect(page.getByRole('status', { name: 'PIN length' })).toHaveText(`${count} of 6 digits entered`);
  }
  await page.getByRole('button', { name: 'Unlock My Account' }).click();
  await expect(page.getByText('Could not find a match for this name and PIN. (4 tries left)', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Switch to Parent Login' }).click();
  await expect(page.getByText('Parent Access', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Child', exact: true }).click();
  await page.getByPlaceholder('e.g. Annabella').fill('Jamie');
  await page.getByLabel('Child PIN', { exact: true }).fill('123456');
  await page.getByRole('button', { name: 'Unlock My Account' }).click();
  await expect(page.getByText('Our Science Lesson', { exact: true })).toBeVisible();
  await expect(page.getByText('Robin Only Lesson', { exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test('parent can navigate every view and share only to selected children', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?role=parent');
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  for (const name of ['History', 'Subscriptions', 'Wishlist', 'Family', 'Settings', 'Home']) {
    await navigation.getByRole('button', { name, exact: true }).click();
    await expect(navigation.getByRole('button', { name, exact: true })).toHaveAttribute('aria-current', 'page');
  }
  await page.getByRole('button', { name: 'Add Video', exact: true }).click();
  await page.getByPlaceholder(/Paste/).fill('https://youtu.be/dQw4w9WgXcQ');
  await expect(page.getByPlaceholder('Video Title')).toHaveValue('A New Planet Lesson');
  await page.getByRole('button', { name: 'Send to Jamie' }).click();
  await page.getByRole('button', { name: 'Send to Robin' }).click();
  await page.getByTitle('Generate AI summary and share video').click();
  await expect(page.getByRole('alert')).toContainText('select at least one recipient');
  await page.getByRole('button', { name: 'Send to Jamie' }).click();
  await page.getByTitle('Generate AI summary and share video').click();
  await expect(page.getByRole('heading', { name: 'Share a New Video' })).toBeHidden();
  await expect(page.getByText('A New Planet Lesson', { exact: true })).toBeVisible();
  const playbackAuthorization = page.waitForRequest(request => new URL(request.url()).pathname === '/api/haevn/media-url');
  await page.getByText('A New Planet Lesson', { exact: true }).click();
  expect((await playbackAuthorization).postDataJSON()).toMatchObject({
    media_reference: mediaFixture.mediaReference,
    contentGeneration: 0,
  });
  await expect(page.getByLabel('Clean Video Player')).toBeVisible();
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test('tree connections survive save and reopen and selecting a member opens management', async ({ page }) => {
  await page.goto('/?role=parent');
  await openTree(page);
  await page.getByRole('button', { name: 'Edit Tree' }).click();
  await page.getByLabel('Connect from Pat Guest', { exact: true }).tap();
  await page.getByLabel('Connect to Jamie', { exact: true }).tap();
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);
  await page.getByRole('button', { name: 'Save Layout' }).click();
  await expect(page.getByRole('button', { name: 'Edit Tree' })).toBeVisible();
  await page.getByRole('button', { name: 'Close family tree' }).click();
  await openTree(page);
  await expect(page.locator('.react-flow__node-familyMember')).toHaveCount(4);
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);
  await page.locator('.react-flow__node').filter({ hasText: 'Jamie' }).tap();
  await expect(page.getByRole('dialog', { name: 'Jamie', exact: true })).toBeVisible();
});

test('child sees assigned videos and no family comments or administrative controls', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?role=child');
  await expect(page.getByText('Our Science Lesson', { exact: true })).toBeVisible();
  await expect(page.getByText('Robin Only Lesson', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add Video', exact: true })).toHaveCount(0);
  await expect(page.getByRole('navigation').getByRole('button', { name: 'Family', exact: true })).toHaveCount(0);
  const playbackAuthorization = page.waitForRequest(request => new URL(request.url()).pathname === '/api/haevn/media-url');
  await page.getByText('Our Science Lesson', { exact: true }).click();
  const request = await playbackAuthorization;
  expect(request.postDataJSON()).toEqual({
    media_reference: mediaFixture.mediaReference,
    video_id: 'share-lesson',
    contentGeneration: 0,
  });
  expect(request.headers().authorization).toBe('Bearer fixture-token');
  await expect(page.getByLabel('Clean Video Player')).toBeVisible();
  await expect(page.getByRole('button', { name: /^(Play|Pause)$/ })).toBeVisible();
  expect(await page.getByLabel('Clean Video Player').evaluate((video: HTMLVideoElement) => video.playsInline)).toBe(true);
  // Autoplay is browser-dependent. Establish a paused, loaded fixture before
  // exercising the actual user controls, without racing initial autoplay.
  await expect.poll(() => page.getByLabel('Clean Video Player').evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThanOrEqual(2);
  const startedAt = await page.getByLabel('Clean Video Player').evaluate((video: HTMLVideoElement) => { video.pause(); return video.currentTime; });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(() => page.getByLabel('Clean Video Player').evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(startedAt + 0.1);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect.poll(() => page.getByLabel('Clean Video Player').evaluate((video: HTMLVideoElement) => video.paused)).toBe(true);
  await expect(page.getByRole('button', { name: 'Family Notes', exact: true })).toHaveCount(0);
  await expect(page.getByText('Private adult note', { exact: true })).toHaveCount(0);
  await expect(page.locator('iframe')).toHaveCount(0);
  await page.getByPlaceholder('Ask Sparky about this video...').fill('How do planets move?');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('Planets orbit the Sun.', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('parent preview requires a valid parent PIN to return to adult controls', async ({ page }) => {
  await page.goto('/?role=parent');
  await expect(page.getByRole('button', { name: 'Add Video', exact: true })).toBeVisible();
  const previewButton = page.getByTitle('Preview the app as your child sees it');
  if (await previewButton.isVisible()) await previewButton.click();
  else {
    await page.getByRole('button', { name: 'Open user menu' }).click();
    await page.getByTitle('Preview as child', { exact: true }).click();
  }
  await expect(page.getByRole('button', { name: 'Add Video', exact: true })).toHaveCount(0);
  await expect(page.getByText('Robin Only Lesson', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Open user menu' }).click();
  await page.getByTitle('Verify the parent PIN to leave child preview').click();
  await page.getByLabel('Parent PIN', { exact: true }).fill('1111');
  await page.getByRole('button', { name: 'Unlock Parent View' }).click();
  await expect(page.getByRole('alert')).toContainText('Incorrect PIN');
  await expect(page.getByRole('button', { name: 'Add Video', exact: true })).toHaveCount(0);
  await page.getByLabel('Parent PIN', { exact: true }).fill('4321');
  await page.getByRole('button', { name: 'Unlock Parent View' }).click();
  await expect(page.getByRole('button', { name: 'Add Video', exact: true })).toBeVisible();
});
