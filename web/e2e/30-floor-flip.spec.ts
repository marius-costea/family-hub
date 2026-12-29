// Floor 0/1 page icons and vertical-swipe flip between floor plan and room-grouped tiles.
import { expect, test, type APIRequestContext, type Page, type TestInfo } from '@playwright/test';
import { fakeHa } from './fake';
import { call, clipped, ensureKioskPin, isKiosk, smallTargets } from './helpers';

async function token(request: APIRequestContext, info: TestInfo): Promise<string | undefined> {
  if (!isKiosk(info)) return undefined;
  const r = await call(request, 'POST', '/admin/login', { pin: ensureKioskPin() });
  return ((await r.json()) as { token: string }).token;
}

async function touchVertical(page: Page, x: number, y0: number, dy: number): Promise<void> {
  await page.evaluate(({ x, y0, dy }) => {
    const target = document.elementFromPoint(x, y0) ?? document.querySelector('main.stage')!;
    const makeTouch = (y: number) => new Touch({ identifier: 1, target, clientX: x, clientY: y });
    target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [makeTouch(y0)], changedTouches: [makeTouch(y0)] }));
    for (let i = 1; i <= 4; i++) {
      const my = y0 + (dy * i) / 4;
      target.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [makeTouch(my)], changedTouches: [makeTouch(my)] }));
    }
    const endTouch = makeTouch(y0 + dy);
    target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [endTouch] }));
  }, { x, y0, dy });
}

test('floor 0/1 icons and vertical swipe flips floor plan to room tiles and back', async ({ page, request }, info) => {
  const tk = await token(request, info);
  const sources = (await (await request.get('./api/admin/plans/sources', {
    headers: tk ? { 'x-admin-token': tk } : undefined,
  })).json()) as { dashboards: Array<{ url_path: string | null; title: string }> };
  const hub = sources.dashboards.find((d) => d.title === 'GoogleHub')!;
  expect(hub).toBeTruthy();

  let p1Id: number | null = null;
  let p2Id: number | null = null;
  const prevSettings = ((await (await request.get('./api/bootstrap')).json()) as { settings: Record<string, unknown> }).settings;

  try {
    const r1 = await call(request, 'POST', '/admin/plans/import', { dashboard: hub.url_path, card: 0, name: 'Parter' }, tk);
    expect(r1.status(), await r1.text()).toBe(201);
    p1Id = ((await r1.json()) as { id: number }).id;

    const r2 = await call(request, 'POST', '/admin/plans/import', { dashboard: hub.url_path, card: 1, name: 'Etaj' }, tk);
    expect(r2.status(), await r2.text()).toBe(201);
    p2Id = ((await r2.json()) as { id: number }).id;

    // Add a room covering light.living (x: 81%, y: 56%) and media_player.tv (x: 84%, y: 30.5%).
    const roomRes = await call(request, 'POST', `/admin/plans/${p1Id}/rooms`, {
      name: 'Living',
      x: 65,
      y: 20,
      w: 30,
      h: 50,
      temp_entity: 'sensor.living_temperature',
      hum_entity: null,
    }, tk);
    expect(roomRes.status(), await roomRes.text()).toBe(201);

    // Hide any plans/groups created by earlier specs so Parter contains only our test plan.
    const dashData = (await (await request.get('./api/dashboard')).json()) as {
      groups: Array<{ id: number }>;
      plans: Array<{ id: number }>;
    };
    const offHome = [
      ...dashData.plans.filter((p) => p.id !== p1Id).map((p) => `plan:${p.id}`),
      ...dashData.groups.map((g) => `group:${g.id}`),
    ];

    const setRes = await call(request, 'PUT', '/settings', {
      page_info: [
        { id: 'home', name: 'Parter', icon: 'home-floor-0' },
        { id: 'p9', name: 'Etaj', icon: 'home-floor-1' },
      ],
      pages_order: ['home', 'p9'],
      layout: {
        global: {
          clock: [0, 0, 12, 4],
          weather: [0, 4, 12, 10],
          quote: [0, 14, 12, 8],
          alerts: [0, 22, 12, 4],
          nav: [12, 0, 36, 2],
          tools: [0, 26, 12, 4],
        },
        pages: {
          home: { [`plan:${p1Id}`]: [12, 2, 36, 28] },
          p9: { [`plan:${p2Id}`]: [12, 2, 36, 28] },
        },
        off: {
          home: offHome,
        },
        add: {
          p9: [`plan:${p2Id}`],
        },
      },
    }, tk);
    expect(setRes.status(), await setRes.text()).toBe(200);

    await page.goto('./');
    const parterTab = page.locator('nav.pages .tabbtn').filter({ hasText: 'Parter' });
    const etajTab = page.locator('nav.pages .tabbtn').filter({ hasText: 'Etaj' });
    await expect(parterTab).toBeVisible();
    await expect(etajTab).toBeVisible();
    // Both floor icons render an SVG path.
    await expect(parterTab.locator('svg.pi path')).toHaveAttribute('d', /^M/);
    await expect(etajTab.locator('svg.pi path')).toHaveAttribute('d', /^M/);

    await parterTab.click();
    await expect(page.locator('figure.cell')).toBeVisible();
    expect(await clipped(page), 'clipped content on floor plan').toEqual([]);
    expect(await smallTargets(page), 'touch targets < 44px on floor plan').toEqual([]);

    // Vertical swipe down flips from the graphic plan to the room tiles board.
    const box = (await page.locator(`[data-block="plan:${p1Id}"]`).boundingBox())!;
    await touchVertical(page, box.x + box.width * 0.5, box.y + box.height * 0.5, 160);
    const roomsView = page.locator('.rooms-view');
    await expect(roomsView).toBeVisible();
    await expect(roomsView.locator('.room-card').filter({ hasText: 'Living' })).toBeVisible();
    // Items outside rooms go into the trailing Exterior group.
    await expect(roomsView.locator('.room-card').filter({ hasText: 'Exterior' })).toBeVisible();
    expect(await clipped(page), 'clipped content on rooms view').toEqual([]);
    expect(await smallTargets(page), 'touch targets < 44px on rooms view').toEqual([]);

    // Tap the Living light tile and confirm HA received light.toggle.
    await fakeHa.reset(request);
    await fakeHa.setState(request, 'light.living', 'off', { friendly_name: 'Living' });
    await roomsView.locator('.room-card').filter({ hasText: 'Living' }).getByRole('button', { name: /Living/ }).first().click();
    await expect.poll(async () => (await fakeHa.calls(request)).some((c) => c.domain === 'light' && c.service === 'toggle')).toBe(true);

    // Wait past the flip cooldown, then swipe vertically back to the graphic floor plan.
    await page.waitForTimeout(360);
    await touchVertical(page, box.x + box.width * 0.5, box.y + box.height * 0.5, -160);
    await expect(page.locator('figure.cell')).toBeVisible();

    // Also verify the explicit flip button and the Plan button work.
    await page.waitForTimeout(360);
    await page.locator('figure.cell').getByRole('button', { name: /Întrerupătoare pe camere/ }).click();
    await expect(roomsView).toBeVisible();
    await page.waitForTimeout(360);
    await roomsView.getByRole('button', { name: /Înapoi la planul grafic/ }).click();
    await expect(page.locator('figure.cell')).toBeVisible();
  } finally {
    await call(request, 'PUT', '/settings', {
      page_info: prevSettings.page_info ?? [],
      pages_order: prevSettings.pages_order ?? [],
      layout: prevSettings.layout ?? null,
    }, tk);
    if (p1Id !== null) await call(request, 'DELETE', `/admin/plans/${p1Id}`, undefined, tk);
    if (p2Id !== null) await call(request, 'DELETE', `/admin/plans/${p2Id}`, undefined, tk);
    if (tk) await call(request, 'POST', '/admin/logout', {}, tk);
  }
});
