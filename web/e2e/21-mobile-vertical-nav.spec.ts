import { expect, test } from '@playwright/test';
import { call, isKiosk } from './helpers';

test('mobile vertical scroll stays on the current page past both edges', async ({ page, request }, info) => {
  test.skip(isKiosk(info), 'mobile layout through Ingress');
  const response = await call(request, 'PUT', '/settings', {
    modules: { family: true, agenda: true, notes: true, home: true, advent: true },
    quote_enabled: true,
    layout: null,
  });
  expect(response.status()).toBe(200);

  try {
    await page.setViewportSize({ width: 402, height: 874 });
    await page.goto('./');
    const tabs = page.locator('nav.pages button.tabbtn');
    expect(await tabs.count()).toBeGreaterThan(1);
    const current = page.locator('nav.pages button.tabbtn[aria-current="page"]');
    const firstIndex = await tabs.evaluateAll((items) => items.findIndex((item) => item.getAttribute('aria-current') === 'page'));
    expect(firstIndex).toBeGreaterThanOrEqual(0);

    // Make a tall page fixture so a normal scroll can stop in the middle or past either edge.
    await page.evaluate(() => {
      document.body.style.minHeight = '220vh';
      window.scrollTo(0, 0);
    });
    await page.mouse.wheel(0, 500);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect(current).toHaveAttribute('aria-current', 'page');

    await page.mouse.wheel(0, 100_000);
    await expect.poll(() => page.evaluate(() => {
      const root = document.scrollingElement ?? document.documentElement;
      return Math.max(root.scrollTop, document.body.scrollTop, window.scrollY) + window.innerHeight >= Math.max(root.scrollHeight, document.body.scrollHeight) - 2;
    })).toBe(true);

    // Extra wheel scroll past the bottom stays on the same page.
    await page.mouse.wheel(0, 240);
    await page.waitForTimeout(250);
    await expect(tabs.nth(firstIndex)).toHaveAttribute('aria-current', 'page');

    // Move to the second page, then scroll up past the top edge: still stays on the same page.
    await tabs.nth(firstIndex + 1).click();
    await expect(tabs.nth(firstIndex + 1)).toHaveAttribute('aria-current', 'page');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(250);
    await expect(tabs.nth(firstIndex + 1)).toHaveAttribute('aria-current', 'page');
  } finally {
    const cleanup = await call(request, 'PUT', '/settings', { modules: { family: true, agenda: true, notes: true, home: true, advent: false }, quote_enabled: false, layout: null });
    expect(cleanup.status()).toBe(200);
  }
});
