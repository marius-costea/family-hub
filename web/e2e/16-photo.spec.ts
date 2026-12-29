// Photo frame as a widget: a free block ("photo") that any page can add, sized like any other
// widget, with a discreet physical-frame border chosen in its pencil; a tap opens the full photo frame.
import { expect, test, type APIRequestContext, type TestInfo } from '@playwright/test';
import { call, closeSheet, ensureKioskPin, isKiosk, shot, typePin } from './helpers';

async function put(request: APIRequestContext, info: TestInfo, body: unknown): Promise<void> {
  let tk: string | undefined;
  if (isKiosk(info)) tk = ((await (await call(request, 'POST', '/admin/login', { pin: ensureKioskPin() })).json()) as { token: string }).token;
  try {
    const r = await call(request, 'PUT', '/settings', body, tk);
    expect(r.ok(), await r.text()).toBeTruthy();
  } finally {
    if (tk) await call(request, 'POST', '/admin/logout', {}, tk);
  }
}

test('photo widget: added on a page, shows photos, border from its pencil, a tap opens the frame', async ({ page, request }, info) => {
  await put(request, info, { frame_enabled: true, layout: { global: {}, pages: { agenda: { photo: [36, 2, 12, 12] } }, add: { agenda: ['photo'] } } });
  try {
    await page.goto('./');
    await page.locator('nav.pages button').filter({ hasText: 'Agendă' }).click();
    const w = page.locator('[data-block="photo"] .pw');
    await expect(w).toHaveClass(/b-white/);
    await expect(page.locator('[data-block="photo"] img.on')).toHaveCount(1);
    await expect.poll(() => page.locator('[data-block="photo"] img.on').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
    await shot(page, info, '95-photo-widget');

    if (isKiosk(info)) {
      // the wall: a tap = the full photo frame, swiping left/right changes photos without opening/closing the band,
      // a tap shows the band (previous/next/back), and a tap on back closes the frame
      await w.click();
      const frame = page.locator('.frame');
      await expect(frame).toBeVisible();
      const currentSrc = () => frame.locator('img.show').getAttribute('src');
      await expect.poll(currentSrc).toBeTruthy();
      const firstSrc = (await currentSrc())!;

      const swipeFrame = async (dx: number) => {
        await frame.evaluate((node, dx) => {
          const at = (x: number) => new Touch({ identifier: 1, target: node, clientX: x, clientY: 360 });
          const x0 = 960;
          node.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [at(x0)], changedTouches: [at(x0)] }));
          node.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [at(x0 + dx)], changedTouches: [at(x0 + dx)] }));
          node.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [at(x0 + dx)] }));
        }, dx);
      };

      // Swipe left -> next photo, band stays hidden
      await swipeFrame(-300);
      await expect.poll(currentSrc).not.toBe(firstSrc);
      const secondSrc = (await currentSrc())!;
      await expect(frame.locator('.band')).toHaveCount(0);

      // Swipe right -> previous photo (back to first), band stays hidden
      await swipeFrame(300);
      await expect.poll(currentSrc).toBe(firstSrc);
      await expect(frame.locator('.band')).toHaveCount(0);

      // Swipe left again -> steps forward to the same second photo from history
      await swipeFrame(-300);
      await expect.poll(currentSrc).toBe(secondSrc);

      // Wait out the post-swipe tap swallow, then tap to show the band and test Previous button + Back
      await page.waitForTimeout(300);
      await frame.click({ position: { x: 960, y: 300 } }); // first touch: the band
      const prevBtn = frame.getByRole('button', { name: 'Poza anterioară' });
      await expect(prevBtn).toBeEnabled();
      await prevBtn.click();
      await expect.poll(currentSrc).toBe(firstSrc);
      await expect(prevBtn).toBeDisabled();
      await frame.getByRole('button', { name: 'Înapoi la panou' }).click();
      await expect(frame).toHaveCount(0);
      await page.waitForTimeout(800); // the touch that closes the frame swallows taps for 0.7 s (by design)
    }

    // edit mode: the widget pencil chooses the border; the "+" sheet offers it on this page
    await page.locator('.tools button.pen').click();
    if (isKiosk(info)) await typePin(page, ensureKioskPin());
    await page.locator('[data-block="photo"]').getByRole('button', { name: /Editează widget-ul/ }).click();
    const sheet = page.getByRole('dialog', { name: /Editează widget-ul/ });
    await sheet.getByRole('radio', { name: 'Lemn' }).click();
    await expect(sheet.getByRole('radio', { name: 'Lemn' })).toHaveAttribute('aria-checked', 'true');
    await sheet.getByRole('button', { name: 'Întreagă' }).click();
    await closeSheet(page);
    await expect(w).toHaveClass(/b-wood/);
    await expect(w).toHaveClass(/contain/);
    await page.getByRole('button', { name: /Aranjează zonele/ }).first().click();
    await page.getByRole('button', { name: 'Widgeturi' }).click();
    const list = page.getByRole('dialog', { name: 'Widgeturi' });
    await expect(list.getByRole('switch', { name: 'Ramă foto' })).toHaveAttribute('aria-checked', 'true');
    await closeSheet(page);
    await shot(page, info, '95-photo-widget-wood');
  } finally {
    await put(request, info, { layout: null, photo_widget: { border: 'white', interval_s: 30, fit: 'cover' } });
  }
});
