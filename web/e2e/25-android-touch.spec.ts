import { expect, test, type Locator, type Page } from '@playwright/test';
import { call, isKiosk } from './helpers';

// Galaxy S26 Ultra in Chrome, where the scroll freezes were reported. The touches go through the browser's own input
// pipeline (DevTools protocol), so it scrolls and cancels them as on a phone. This is Chromium emulation: it does not
// reproduce One UI system gestures or the Home Assistant Companion WebView.
test.use({
  viewport: { width: 412, height: 891 },
  deviceScaleFactor: 3.5,
  isMobile: true,
  hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
});

const current = (page: Page) => page.locator('nav.pages button.tabbtn[aria-current="page"]');
const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

/** One finger dragged across the screen in steps (synthesizeScrollGesture does not scroll in headless Chromium). */
async function finger(page: Page, x: number, y: number, dx: number, dy: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= 12; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + (dx * i) / 12, y: y + (dy * i) / 12 }] });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/** Stops any momentum scrolling and goes to the top, where the added padding is all there is under the finger. */
async function bareTop(page: Page): Promise<void> {
  await expect.poll(async () => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150); // a glide still going would move the page again
    return scrollY(page);
  }).toBe(0);
  expect(await page.evaluate(() => [70, 340].every((x) => document.elementFromPoint(x, 450)?.matches('main.stage')))).toBe(true);
}

/** Scroll the element to the middle of the screen and return a point on it. */
async function middleOf(element: Locator): Promise<{ x: number; y: number }> {
  await element.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const box = (await element.boundingBox())!;
  return { x: Math.round(box.x + box.width / 2), y: Math.round(Math.min(Math.max(box.y + box.height / 2, 200), 650)) };
}

test('S26 Ultra: the page scrolls from the floor plan and the device widget, and sideways swipes change page', async ({ page, request }, info) => {
  test.skip(isKiosk(info), 'phone layout through Ingress');
  const sources = (await (await request.get('./api/admin/plans/sources')).json()) as { dashboards: Array<{ url_path: string; title: string }> };
  const hub = sources.dashboards.find((source) => source.title === 'GoogleHub')!;
  let planId: number | null = null;
  let groupId: number | null = null;
  try {
    const plan = await call(request, 'POST', '/admin/plans/import', { dashboard: hub.url_path, card: 0, name: 'Android parter' });
    expect(plan.status()).toBe(201);
    planId = ((await plan.json()) as { id: number }).id;
    const group = await call(request, 'POST', '/admin/groups', { name: 'Widget Android', style: 'tiles' });
    expect(group.status()).toBe(201);
    groupId = ((await group.json()) as { id: number }).id;
    expect([201, 409]).toContain((await call(request, 'POST', '/admin/bindings', { entity_id: 'light.living', group: groupId })).status());
    const settings = await call(request, 'PUT', '/settings', { modules: { family: true, agenda: true, notes: true, home: true }, layout: null });
    expect(settings.status()).toBe(200);

    await page.goto('./');
    await page.locator('nav.pages').getByRole('button', { name: /Casă/ }).tap();
    await expect(current(page)).toHaveAttribute('aria-label', /Casă/);
    const home = (await current(page).getAttribute('aria-label'))!;
    // Room to scroll on both sides, so no drag reaches a page boundary.
    await page.addStyleTag({ content: 'main.stage { padding-block: 100vh !important; }' });

    for (const block of [`plan:${planId}`, `group:${groupId}`]) {
      const at = await middleOf(page.locator(`[data-block="${block}"]`));
      const before = await scrollY(page);
      await finger(page, at.x, at.y, 0, -150);
      await expect.poll(() => scrollY(page), { message: `scroll from ${block}` }).toBeGreaterThan(before + 50);
      await expect(current(page)).toHaveAttribute('aria-label', home);
    }

    // Home is the last page: back to the previous one first. The swipes start on the bare padding at the top of the
    // page: where the glide above stops differs from run to run, and a widget under the finger (a slider) keeps the
    // gesture for itself.
    await bareTop(page);
    await finger(page, 70, 450, 220, 0);
    await expect(current(page)).not.toHaveAttribute('aria-label', home);
    await page.waitForTimeout(500);
    await bareTop(page);
    await finger(page, 340, 450, -220, 0);
    await expect(current(page)).toHaveAttribute('aria-label', home);
  } finally {
    if (planId !== null) await call(request, 'DELETE', `/admin/plans/${planId}`);
    if (groupId !== null) await call(request, 'DELETE', `/admin/groups/${groupId}`);
  }
});

test('S26 Ultra: vertical swipes at the bottom or top of a page do not switch pages', async ({ page }, info) => {
  test.skip(isKiosk(info), 'phone layout through Ingress');
  await page.goto('./');
  await expect(current(page)).toBeVisible();
  const first = (await current(page).getAttribute('aria-label'))!;
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await finger(page, 200, 600, 0, -250);
  await page.waitForTimeout(300);
  await expect(current(page)).toHaveAttribute('aria-label', first);

  const tabs = page.locator('nav.pages button.tabbtn');
  await tabs.nth(1).tap();
  await expect(current(page)).not.toHaveAttribute('aria-label', first);
  const second = (await current(page).getAttribute('aria-label'))!;
  await page.evaluate(() => window.scrollTo(0, 0));
  await finger(page, 200, 300, 0, 250);
  await page.waitForTimeout(300);
  await expect(current(page)).toHaveAttribute('aria-label', second);
});
