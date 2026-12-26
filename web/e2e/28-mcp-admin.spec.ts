import { expect, test } from '@playwright/test';
import { isKiosk } from './helpers';

test('MCP credentials can be created, shown once, listed and revoked from Admin', async ({ page }, info) => {
  test.skip(isKiosk(info), 'MCP credential management is available in the Admin UI');
  let stored: Array<Record<string, unknown>> = [];
  let createdBody: Record<string, unknown> | null = null;

  await page.route('**/api/admin/mcp/credentials', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { credentials: stored } });
      return;
    }
    if (route.request().method() === 'POST') {
      createdBody = route.request().postDataJSON() as Record<string, unknown>;
      const item = {
        id: '00000000-0000-4000-8000-000000000001',
        name: createdBody.name,
        scopes: createdBody.scopes,
        created_at: '2026-12-26T12:00:00.000Z',
        expires_at: createdBody.expires_at,
        revoked_at: null,
        last_used_at: null,
        token: 'fh_mcp_' + 'a'.repeat(43),
      };
      stored = [{ id: item.id, name: item.name, scopes: item.scopes, created_at: item.created_at, expires_at: item.expires_at, revoked_at: null, last_used_at: null }];
      await route.fulfill({ status: 201, json: item });
      return;
    }
    await route.fallback();
  });
  await page.route('**/api/admin/mcp/credentials/*', async (route) => {
    if (route.request().method() === 'DELETE') {
      stored = stored.map((item) => ({ ...item, revoked_at: '2026-12-26T12:01:00.000Z' }));
      await route.fulfill({ json: { ok: true } });
      return;
    }
    await route.fallback();
  });

  let hidden = [{ kind: 'binding', id: 7, name: 'Lampă birou' }];
  await page.route('**/api/admin/mcp/hidden', (route) => route.fulfill({ json: { items: hidden } }));
  await page.route('**/api/admin/mcp/hidden/binding/7', (route) => {
    hidden = [];
    return route.fulfill({ json: { ok: true } });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('./');
  await page.locator('nav.pages button.nav-admin.first').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Secțiune de administrare').selectOption('mcp');

  await expect(dialog.getByRole('heading', { name: 'Clienți AI (MCP)' })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Elemente ascunse' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Arată', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Elemente ascunse' })).toHaveCount(0);
  await dialog.getByLabel('Numele clientului').fill('ChatGPT');
  await expect(dialog.locator('fieldset input[type="checkbox"]:checked')).toHaveCount(0);
  await dialog.locator('fieldset input[type="checkbox"]').first().check();
  await dialog.locator('fieldset input[type="checkbox"]').nth(3).check();
  await dialog.getByRole('button', { name: 'Creează token' }).click();

  await expect(dialog.getByRole('heading', { name: 'Token nou – copiază-l acum' })).toBeVisible();
  await expect(dialog.locator('#mcp-token')).toHaveValue('fh_mcp_' + 'a'.repeat(43));
  expect(createdBody).toMatchObject({ name: 'ChatGPT', scopes: ['agenda:read', 'lists:write'] });
  await expect(dialog.getByText('ChatGPT', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Am salvat tokenul' }).click();
  await expect(dialog.locator('#mcp-token')).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Revocă' }).click();
  await dialog.getByRole('button', { name: 'Confirmă revocarea' }).click();
  await expect(dialog.getByText('Revocat', { exact: true })).toBeVisible();
});
