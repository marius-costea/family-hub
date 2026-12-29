// Clock/language/palette, first PIN on ingress, PIN on the wall.
import { expect, test } from '@playwright/test';
import { randomInt } from 'node:crypto';
import { fakeHa } from './fake';
import { adminTab, call, closeSheet, ensureKioskPin, isKiosk, openAdmin, setSettings, shot, typePin } from './helpers';

test('clock: RO 24h, EN 12h with AM/PM, night palette applies', async ({ page, request }, info) => {
  test.skip(isKiosk(info), 'settings are changed from ingress');
  await setSettings(request, { language: 'ro', hour_cycle: 'h23', palette: 'light' });
  await page.goto('./');
  const digits = page.locator('.clock .digits');
  await expect(digits).toHaveText(/^([01]?\d|2[0-3]):[0-5]\d$/);
  await expect(page.locator('.clock .period')).toHaveCount(0);
  await expect(page.locator('.clock .weekday')).toHaveText(/^(luni|marți|miercuri|joi|vineri|sâmbătă|duminică)$/i);
  await shot(page, info, '01-clock-ro');

  await setSettings(request, { language: 'en', hour_cycle: 'h12' });
  await expect(page.locator('.clock .period')).toHaveText(/^(AM|PM)$/);
  await expect(digits).toHaveText(/^(1[0-2]|[1-9]):[0-5]\d$/);
  await expect(page.locator('.clock .weekday')).toHaveText(/day$/i);
  await shot(page, info, '01-clock-en');

  const wallLight = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await setSettings(request, { palette: 'night' });
  await expect(page.locator('html')).toHaveAttribute('data-palette', 'night');
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).not.toBe(wallLight);
  await shot(page, info, '01-palette-night');
  // Accent: the highlight colour of "on" devices follows the setting.
  await setSettings(request, { accent: 'teal' });
  await expect(page.locator('html')).toHaveAttribute('data-accent', 'teal');
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--lit').trim())).toBe('#19b3a6');
  await setSettings(request, { language: 'ro', hour_cycle: 'h23', palette: 'light', accent: 'amber' });
});

test('ingress: first PIN, mismatch refused, admin opens without PIN', async ({ page, request }, info) => {
  test.skip(isKiosk(info), 'only ingress can create the first PIN');
  await page.goto('./');
  await openAdmin(page, info);
  // SECURITY: random per run, never a fixed PIN in the repo.
  const pin = String(randomInt(100000, 1000000));
  const other = String((Number(pin) + 1) % 1000000).padStart(6, '0');
  await page.getByRole('button', { name: 'Schimbă PIN-ul' }).click();
  await typePin(page, pin);
  await expect(page.getByText('Repetă PIN-ul')).toBeVisible();
  await typePin(page, other);
  await expect(page.getByRole('alert')).toHaveText('PIN-urile nu coincid.');
  await shot(page, info, '02-pin-mismatch');
  await typePin(page, pin);
  await typePin(page, pin);
  await expect(page.getByRole('tablist')).toBeVisible();
  expect((await (await request.get('./api/bootstrap')).json()).pinSet).toBe(true);
  await closeSheet(page);
  await openAdmin(page, info); // ingress: no PIN asked even now that one exists
  await adminTab(page, /^Ecran$/);
});

test('kiosk: no PIN yet -> note; with a PIN, a wrong PIN is refused and the right one opens admin', async ({ page }, info) => {
  test.skip(!isKiosk(info), 'wall only');
  await page.goto('./');
  await page.locator('.tools button').first().click();
  await expect(page.getByText(/se creează o singură dată/)).toBeVisible();
  await expect(page.getByRole('button', { name: '1', exact: true })).toHaveCount(0);
  await shot(page, info, '03-no-pin-note');
  await closeSheet(page);

  const pin = ensureKioskPin();
  await page.reload();
  await page.locator('.tools button').first().click();
  await expect(page.getByText('Introdu PIN-ul de părinte')).toBeVisible();
  const dialog = page.getByRole('dialog');
  const dots = page.locator('.pad .dots span');
  await expect(dots).toHaveCount(0);
  await dialog.getByRole('button', { name: '1', exact: true }).click();
  await dialog.getByRole('button', { name: '2', exact: true }).click();
  await expect(dots).toHaveCount(2);
  await dialog.getByRole('button', { name: 'Șterge' }).click();
  await expect(dots).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Șterge' }).click();
  await expect(dots).toHaveCount(0);
  await typePin(page, String((Number(pin) + 1) % 1000000).padStart(6, '0'));
  await expect(page.getByRole('alert')).toHaveText('PIN greșit.');
  await shot(page, info, '03-wrong-pin');
  await typePin(page, pin);
  await expect(page.getByRole('tablist')).toBeVisible();
  await closeSheet(page);
  // Closing the sheet ends the wall session: the next admin action needs the PIN again.
  expect((await call(page.request, 'PUT', '/settings', { palette: 'light' })).status()).toBe(401);
});

test('PIN for both settings and edit on the wall (none on Ingress); in edit mode "arrange" takes the settings place', async ({ page }, info) => {
  const pin = isKiosk(info) ? ensureKioskPin() : '';
  await page.goto('./');
  const tools = page.locator('.tools');
  const settings = tools.getByRole('button', { name: 'Administrare' });
  const pencil = tools.getByRole('button', { name: 'Editează' });
  const pinPrompt = page.getByText('Introdu PIN-ul de părinte');
  // settings: the wall asks the PIN, Ingress opens directly
  await settings.click();
  if (isKiosk(info)) {
    await expect(pinPrompt).toBeVisible();
    await closeSheet(page);
    await expect(page.getByRole('tablist')).toHaveCount(0);
  } else {
    await expect(page.getByRole('tablist')).toBeVisible();
    await closeSheet(page);
  }
  // the pencil: the wall asks the PIN too (a wrong one does not start editing)
  await pencil.click();
  if (isKiosk(info)) {
    await expect(page.getByText('PIN părinte pentru editare')).toBeVisible();
    await typePin(page, String((Number(pin) + 1) % 1000000).padStart(6, '0'));
    await expect(page.getByRole('alert')).toHaveText('PIN greșit.');
    await typePin(page, pin);
  }
  const done = tools.getByRole('button', { name: 'Gata' });
  await expect(done).toBeVisible();
  // edit mode: no settings button; "arrange" is first, in its place, then "Done"
  await expect(settings).toHaveCount(0);
  const labels = await tools.locator('button').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label')));
  expect(labels.slice(0, 2)).toEqual(['Aranjează zonele (mută, redimensionează, ascunde)', 'Gata']);
  await shot(page, info, '03-edit-tools');
  await done.click();
  await expect(settings).toBeVisible();
  // ending edit mode ends the wall session
  if (isKiosk(info)) expect((await call(page.request, 'PUT', '/settings', { palette: 'light' })).status()).toBe(401);
});

test('thought of the day: one item of the HA quotes list, under the weather, can be turned off', async ({ page, request }, info) => {
  test.skip(isKiosk(info), 'settings are changed from ingress');
  test.setTimeout(60_000);
  // The backend creates the list and fills it with the fixed texts (server/quotes.ts) on its first start.
  await expect.poll(async () => (await fakeHa.todos(request))['todo.gandul_zilei']?.length ?? 0, { timeout: 30_000 }).toBeGreaterThanOrEqual(60);
  await setSettings(request, { language: 'ro', quote_enabled: true });
  await page.goto('./');
  const quote = page.locator('[data-block="quote"] .quote');
  await expect(quote.locator('figcaption')).toHaveText(/Gândul zilei/i);
  const text = (await quote.locator('blockquote').innerText()).trim();
  const list = (await fakeHa.todos(request))['todo.gandul_zilei']!.map((i) => i.summary);
  expect(list).toContain(text.replace(/^[“"]|[”"]$/g, ''));
  const w = (await page.locator('[data-block="weather"] .weather').boundingBox())!;
  const q = (await quote.boundingBox())!;
  expect(q.y).toBeGreaterThan(w.y + w.height - 1); // right under the weather card
  await shot(page, info, '01-quote-ro');
  await setSettings(request, { language: 'en' });
  await expect(quote.locator('figcaption')).toHaveText(/Thought of the day/i); // the text itself is what HA holds
  await setSettings(request, { quote_enabled: false });
  await expect(quote).toHaveCount(0);
  await setSettings(request, { language: 'ro', quote_enabled: true });
});
