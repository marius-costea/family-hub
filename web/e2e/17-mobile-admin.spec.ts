import { expect, test } from '@playwright/test';
import { closeSheet, isKiosk } from './helpers';

test('admin sections use a dropdown on mobile and tabs on desktop', async ({ page }, info) => {
  test.skip(isKiosk(info), 'mobile Admin is opened from the Ingress navigation bar');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('./');
  await page.locator('nav.pages button.nav-admin.first').click();
  await expect(page.getByRole('dialog')).toBeVisible();

  const dialog = page.getByRole('dialog');
  const section = dialog.getByLabel('Secțiune de administrare');
  await expect(section).toBeVisible();
  await expect(dialog.locator('.tabs')).toBeHidden();
  await section.selectOption('home');
  await expect(section).toHaveValue('home');
  await expect(dialog.locator('.tabs [role="tab"][aria-selected="true"]')).toHaveText('Casă');

  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(dialog.locator('.tabs')).toBeVisible();
  await expect(section).toBeHidden();
  await expect(dialog.getByRole('tab', { name: 'Casă' })).toHaveAttribute('aria-selected', 'true');
  await closeSheet(page);
});

test('screen settings reload button reloads the dashboard', async ({ page }, info) => {
  test.skip(isKiosk(info), 'Ingress opens Settings without a PIN');
  await page.goto('./');
  await page.locator('.tools button').first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('details summary', { hasText: 'Pe ecran' }).click();
  const reloaded = page.waitForNavigation({ waitUntil: 'domcontentloaded' });
  await dialog.getByRole('button', { name: 'Reîncarcă' }).click();
  await reloaded;
  await expect(page.locator('main.stage')).toBeVisible();
});
