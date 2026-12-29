import { expect, test, type APIRequestContext, type TestInfo } from '@playwright/test';
import { call, ensureKioskPin, isKiosk } from './helpers';

async function put(request: APIRequestContext, info: TestInfo, body: Record<string, unknown>): Promise<void> {
  let tk: string | undefined;
  if (isKiosk(info)) tk = ((await (await call(request, 'POST', '/admin/login', { pin: ensureKioskPin() })).json()) as { token: string }).token;
  const response = await call(request, 'PUT', '/settings', body, tk);
  expect(response.ok(), await response.text()).toBeTruthy();
  if (tk) await call(request, 'POST', '/admin/logout', {}, tk);
}

test('mobile keeps persistent widgets on the first tab only', async ({ page, request }, info) => {
  await put(request, info, {
    modules: { family: true, agenda: true, notes: true, home: true, nvr: true },
    nvr_cameras: ['camera.gate'],
    quote_enabled: true,
    layout: { global: {}, pages: {} },
  });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('./');
    const tabs = page.locator('nav.pages .tabbtn');
    await expect.poll(() => tabs.count()).toBeGreaterThan(1); // the tabs appear after the settings load

    await tabs.nth(0).click();
    await expect(page.locator('[data-block="clock"]')).toHaveCount(1);
    await expect(page.locator('[data-block="weather"]')).toHaveCount(1);

    await tabs.nth(1).click();
    await expect(page.locator('[data-block="clock"]')).toHaveCount(0);
    await expect(page.locator('[data-block="weather"]')).toHaveCount(0);
    await expect(page.locator('nav.pages')).toBeVisible();

    // The full dashboard keeps its shared widgets on every page.
    await page.setViewportSize({ width: 1920, height: 1200 });
    await expect(page.locator('[data-block="clock"]')).toHaveCount(1);
    await expect(page.locator('[data-block="weather"]')).toHaveCount(1);
  } finally {
    await put(request, info, { modules: { family: true, agenda: true, notes: true, home: true, nvr: true }, nvr_cameras: [], quote_enabled: false, layout: null });
  }
});
