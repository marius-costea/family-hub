<script lang="ts">
  import { dialog } from '../lib/dialog';
  import { untrack } from 'svelte';
  import { api } from '../lib/api';
  import { t } from '../lib/i18n.svelte';
  import { app, moduleOn, endKioskSession, loadWeather, loginWithPin, refreshBootstrap, setAdminSession, type Settings } from '../lib/store.svelte';
  import PlansAdmin from './PlansAdmin.svelte';
  import AgendaAdmin from './AgendaAdmin.svelte';
  import FamilyAdmin from './FamilyAdmin.svelte';
  import InsightsAdmin from './InsightsAdmin.svelte';
  import PinPad from './PinPad.svelte';
  import BackupAdmin from './BackupAdmin.svelte';
  import RadioAdmin from './RadioAdmin.svelte';
  import HomeAdmin from './HomeAdmin.svelte';
  import AdventAdmin from './AdventAdmin.svelte';
  import Select from './Select.svelte';
  import ScreensAdmin from './ScreensAdmin.svelte';
  import McpAdmin from './McpAdmin.svelte';
  import { ZONES2, zoneCity } from '../lib/zones';

  let { onclose }: { onclose: () => void } = $props();

  type Mode = 'login' | 'create' | 'confirm' | 'settings' | 'change';
  let mode = $state<Mode>('login');
  let firstPin = '';
  let origin: Mode = 'create';
  let error = $state('');
  let busy = $state(false);
  let entities = $state<Array<{ entity_id: string; name: string }>>([]);
  let tab = $state<'general' | 'devices' | 'family' | 'agenda' | 'insights' | 'home' | 'advent' | 'mcp'>('general');
  // A module turned off while its tab is open: back to General.
  $effect(() => {
    if (tab === 'advent' && !moduleOn('advent')) tab = 'general';
  });
  const ZONES = ['Europe/Bucharest', 'Europe/Sofia', 'Europe/Budapest', 'Europe/London', 'UTC'];
  const PALETTES = ['light', 'night', 'warm', 'contrast'] as const;
  // Keys must match server ACCENTS and tokens.css [data-accent].
  const ACCENTS = ['amber', 'orange', 'coral', 'pink', 'violet', 'blue', 'teal', 'green'] as const;
  /** Night windows offered (plus the stored one when it is another). */
  const NIGHTS = (st: Settings): string[] => {
    const list = ['21:00-07:00', '22:00-06:30', '22:00-07:00', '23:00-06:30', '23:00-07:00', '00:00-07:00'];
    const cur = `${st.night_start}-${st.night_end}`;
    return list.includes(cur) ? list : [cur, ...list];
  };

  $effect(() => {
    // Pick the screen from the current auth state whenever the sheet (re)opens or the session ends.
    // Only app.admin / app.pinSet are dependencies; mode and the notice are read untracked.
    const next: Mode = app.admin ? 'settings' : app.pinSet ? 'login' : 'create';
    untrack(() => {
      if (next === 'login' && app.adminNotice) {
        error = t(app.adminNotice);
        app.adminNotice = '';
      }
      // Do not interrupt a PIN change in progress unless the session really ended.
      if (next !== 'settings' || (mode !== 'change' && mode !== 'confirm')) mode = next;
    });
  });

  // SECURITY: on the kiosk, closing the sheet ends the admin session, so the next person at the
  // wall cannot reopen Admin without the PIN. Ingress (HA admins) has no session to end.
  function close(): void {
    endKioskSession();
    onclose();
  }

  // Photo frame albums: first-level folders of the photos folder, admin only.
  let albums = $state<Array<{ name: string; count: number }>>([]);
  $effect(() => {
    if (mode === 'settings' && app.settings.frame_enabled) {
      api<{ albums: typeof albums }>('/admin/frame/albums').then((r) => (albums = r.albums)).catch(() => (albums = []));
    }
  });
  function toggleAlbum(name: string): void {
    const cur = app.settings.frame_albums ?? [];
    const next = cur.includes(name) ? cur.filter((x) => x !== name) : [...cur, name];
    void save({ frame_albums: next.length ? next : null });
  }

  $effect(() => {
    if (mode === 'settings' && app.haConnected) {
      api<{ entities: typeof entities }>('/admin/ha-entities?domain=weather')
        .then((r) => (entities = r.entities))
        .catch(() => (entities = []));
    }
  });

  async function login(pin: string): Promise<void> {
    busy = true;
    error = '';
    const err = await loginWithPin(pin);
    busy = false;
    if (err) error = (err.key ? t(err.key, err.params) : '');
    else mode = 'settings';
  }

  function firstEntry(pin: string): void {
    firstPin = pin;
    origin = mode;
    error = '';
    mode = 'confirm';
  }

  async function confirmEntry(pin: string): Promise<void> {
    if (pin !== firstPin) {
      error = t('admin.pinMismatch');
      mode = origin;
      return;
    }
    busy = true;
    try {
      await api('/admin/pin', { method: 'POST', body: { pin } });
      error = '';
      // The server ends every PIN session when the PIN changes: on the kiosk, log in again.
      if (app.actor !== 'ingress') setAdminSession(null, 'admin.pinChanged');
      await refreshBootstrap();
      mode = app.admin ? 'settings' : 'login';
    } catch {
      error = t('admin.saveError');
    } finally {
      busy = false;
    }
  }

  async function save(patch: Partial<Settings>): Promise<void> {
    try {
      app.settings = await api<Settings>('/settings', { method: 'PUT', body: patch });
      if ('weather_entity' in patch) await loadWeather();
    } catch {
      error = t('admin.saveError');
    }
  }

  async function logout(): Promise<void> {
    try {
      await api('/admin/logout', { method: 'POST', body: {} });
    } catch {
      /* session may already be gone */
    }
    setAdminSession(null);
    onclose();
  }
</script>

<div class="scrim" role="presentation" onclick={close}></div>
<div class="sheet" role="dialog" aria-modal="true" use:dialog={close} aria-label={t('admin.title')}>
  <button type="button" class="close" onclick={close} aria-label={t('admin.close')}>✕</button>

  {#if mode === 'login'}
    <PinPad title={t('admin.enterPin')} {error} {busy} onsubmit={login} />
  {:else if mode === 'create' && app.actor !== 'ingress'}
    <p class="note">{t('admin.needHaAdmin')}</p>
  {:else if mode === 'create' || mode === 'change'}
    <PinPad title={t('admin.createPin')} min={6} {error} {busy} onsubmit={firstEntry} />
  {:else if mode === 'confirm'}
    <PinPad title={t('admin.confirmPin')} min={6} {error} {busy} onsubmit={confirmEntry} />
  {:else}
    <!-- Title and tabs stay on top while the tab scrolls (General is long). -->
    <div class="head">
    <h2>{t('admin.title')}</h2>
    <label class="mobile-tabs">
      <span class="sr-only">{t('admin.section')}</span>
      <select aria-label={t('admin.section')} bind:value={tab}>
        <option value="general">{t('admin.tabGeneral')}</option>
        {#if moduleOn('family')}<option value="family">{t('admin.tabFamily')}</option>{/if}
        {#if moduleOn('agenda')}<option value="agenda">{t('admin.tabAgenda')}</option>{/if}
        <option value="insights">{t('admin.tabInsights')}</option>
        <option value="devices">{t('admin.tabDevices')}</option>
        <option value="home">{t('admin.tabHome')}</option>
        {#if moduleOn('advent')}<option value="advent">{t('admin.tabAdvent')}</option>{/if}
        <option value="mcp">{t('admin.tabMcp')}</option>
      </select>
    </label>
    <div class="tabs" role="tablist">
      <button type="button" role="tab" aria-selected={tab === 'general'} class:on={tab === 'general'} onclick={() => (tab = 'general')}>{t('admin.tabGeneral')}</button>
      <!-- A module turned off (Admin → General → Module) has no tab. -->
      {#if moduleOn('family')}<button type="button" role="tab" aria-selected={tab === 'family'} class:on={tab === 'family'} onclick={() => (tab = 'family')}>{t('admin.tabFamily')}</button>{/if}
      {#if moduleOn('agenda')}<button type="button" role="tab" aria-selected={tab === 'agenda'} class:on={tab === 'agenda'} onclick={() => (tab = 'agenda')}>{t('admin.tabAgenda')}</button>{/if}
      <button type="button" role="tab" aria-selected={tab === 'insights'} class:on={tab === 'insights'} onclick={() => (tab = 'insights')}>{t('admin.tabInsights')}</button>
      <button type="button" role="tab" aria-selected={tab === 'devices'} class:on={tab === 'devices'} onclick={() => (tab = 'devices')}>{t('admin.tabDevices')}</button>
      <button type="button" role="tab" aria-selected={tab === 'home'} class:on={tab === 'home'} onclick={() => (tab = 'home')}>{t('admin.tabHome')}</button>
      {#if moduleOn('advent')}<button type="button" role="tab" aria-selected={tab === 'advent'} class:on={tab === 'advent'} onclick={() => (tab = 'advent')}>{t('admin.tabAdvent')}</button>{/if}
      <button type="button" role="tab" aria-selected={tab === 'mcp'} class:on={tab === 'mcp'} onclick={() => (tab = 'mcp')}>{t('admin.tabMcp')}</button>
    </div>
    </div>
    <p class="status">{t('status.ha')}: <strong class:okc={app.haConnected}>{t(`status.${!app.haConfigured ? 'notConfigured' : app.haConnected ? 'connected' : 'disconnected'}`)}</strong></p>

    {#if tab === 'family'}
      <FamilyAdmin />
    {:else if tab === 'agenda'}
      <AgendaAdmin />
    {:else if tab === 'insights'}
      <InsightsAdmin />
    {:else if tab === 'home'}
      <HomeAdmin />
    {:else if tab === 'advent'}
      <AdventAdmin />
    {:else if tab === 'devices'}
      <!-- Device widgets and their items are made on the screen (edit mode); here only the floor plan import. -->
      <PlansAdmin />
    {:else if tab === 'mcp'}
      <McpAdmin />
    {:else}
    <!-- General: one row per setting, label left, control right; dropdowns for long lists,
         switches for on/off. Widgets are chosen on the screen (pencil -> arrange -> "+"), not here. -->
    {#snippet sw(on: boolean, label: string, set: (v: boolean) => void)}
      <button type="button" class="sw" class:on role="switch" aria-checked={on} aria-label={label} onclick={() => set(!on)}><span></span></button>
    {/snippet}
    <details class="sec" open>
      <summary>{t('admin.secLook')}</summary>
      <div class="srow">
        <span class="lbl">{t('admin.language')}</span>
        <div class="seg">
          <!-- Language names stay in their own language on purpose (so they are findable in any UI language). -->
          <button type="button" class:on={app.settings.language === 'ro'} onclick={() => save({ language: 'ro' })}>Română</button>
          <button type="button" class:on={app.settings.language === 'en'} onclick={() => save({ language: 'en' })}>English</button>
        </div>
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.hourCycle')}</span>
        <div class="seg">
          <button type="button" class:on={app.settings.hour_cycle !== 'h12'} onclick={() => save({ hour_cycle: 'h23' })}>{t('admin.hour24')}</button>
          <button type="button" class:on={app.settings.hour_cycle === 'h12'} onclick={() => save({ hour_cycle: 'h12' })}>{t('admin.hour12')}</button>
        </div>
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.palette')}</span>
        <Select label={t('admin.palette')} value={app.settings.palette} onchange={(v) => save({ palette: v as Settings['palette'] })}
          options={PALETTES.map((p) => ({ value: p, label: t(`admin.palette${p[0]!.toUpperCase()}${p.slice(1)}`) }))} />
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.accent')}</span>
        <div class="swatches" role="radiogroup" aria-label={t('admin.accent')}>
          {#each ACCENTS as a (a)}
            <button type="button" class="swatch" class:on={app.settings.accent === a} role="radio" aria-checked={app.settings.accent === a}
              aria-label={t(`admin.accent.${a}`)} title={t(`admin.accent.${a}`)} data-accent={a} onclick={() => save({ accent: a })}></button>
          {/each}
        </div>
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.timeZone')}</span>
        <Select label={t('admin.timeZone')} value={app.settings.time_zone} onchange={(v) => save({ time_zone: v })}
          options={(ZONES.includes(app.settings.time_zone) ? ZONES : [app.settings.time_zone, ...ZONES]).map((z) => ({ value: z, label: z.replace('Europe/', '') }))} />
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.autoNight')}<small>{t('admin.autoNightHint', { from: app.settings.night_start, to: app.settings.night_end })}</small></span>
        {@render sw(app.settings.auto_night, t('admin.autoNight'), (v) => save({ auto_night: v }))}
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.zone2')}<small>{t('admin.zone2Hint')}</small></span>
        <Select label={t('admin.zone2')} value={app.settings.clock_zone2 ?? ''} onchange={(v) => save({ clock_zone2: v || null })}
          options={[{ value: '', label: t('admin.zone2None') }, ...(app.settings.clock_zone2 && !ZONES2.includes(app.settings.clock_zone2) ? [app.settings.clock_zone2] : []).concat(ZONES2).map((z) => ({ value: z, label: zoneCity(z), sub: z }))]} />
      </div>
    </details>

    <!-- Modules: each one on / off; off = its page, widgets, tab and actions are hidden, data kept.
         At least one page module stays on (the server refuses the last one: no_page_module). -->
    <details class="sec">
      <summary>{t('modules.title')}</summary>
      <p class="fh-note">{t('modules.hint')}</p>
      {#each ['family', 'agenda', 'notes', 'home', 'advent', 'nvr'] as const as m (m)}
        {@const lastPage = m !== 'nvr' && ['family', 'agenda', 'notes', 'home', 'advent'].filter((k) => moduleOn(k as 'family')).length === 1 && moduleOn(m)}
        <div class="srow">
          <span class="lbl">{t(`modules.${m}`)}{#if lastPage}<small>{t('modules.last')}</small>{/if}</span>
          <button type="button" class="sw" class:on={moduleOn(m)} role="switch" aria-checked={moduleOn(m)} aria-label={t(`modules.${m}`)} disabled={lastPage}
            onclick={() => save({ modules: { [m]: !moduleOn(m) } as Settings['modules'] })}><span></span></button>
        </div>
      {/each}
      <div class="srow">
        <span class="lbl">{t('frame.title')}<small>{t('frame.hint')}</small></span>
        {@render sw(app.settings.frame_enabled, t('frame.title'), (v) => save({ frame_enabled: v }))}
      </div>
    </details>

    <details class="sec">
      <summary>{t('admin.secScreen')}</summary>
      <div class="srow">
        <span class="lbl">{t('quote.title')}<small>{t('quote.hint')}</small></span>
        {@render sw(app.settings.quote_enabled, t('quote.title'), (v) => save({ quote_enabled: v }))}
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.homeReturn')}<small>{t('admin.homeReturnHint')}</small></span>
        <Select label={t('admin.homeReturn')} value={String(app.settings.home_return_minutes)} onchange={(v) => save({ home_return_minutes: Number(v) })}
          options={[0, 2, 5, 10, 15, 30, 60].map((m) => ({ value: String(m), label: m ? `${m} min` : t('admin.mqttOff') }))} />
      </div>
      <div class="srow">
        <span class="lbl">{t('morning.setting')}<small>{t('morning.settingHint')}</small></span>
        {@render sw(app.settings.good_morning, t('morning.setting'), (v) => save({ good_morning: v }))}
      </div>
      <!-- The photo frame is switched on / off under Module; its settings stay here. -->
      {#if app.settings.frame_enabled}
        <div class="srow sub">
          <span class="lbl">{t('frame.after')}</span>
          <Select label={t('frame.after')} value={String(app.settings.frame_idle_minutes)} onchange={(v) => save({ frame_idle_minutes: Number(v) })}
            options={[1, 2, 5, 10, 15, 30, 60].map((m) => ({ value: String(m), label: `${m} min` }))} />
        </div>
        <div class="srow sub">
          <span class="lbl">{t('frame.every')}</span>
          <Select label={t('frame.every')} value={String(app.settings.frame_interval_s)} onchange={(v) => save({ frame_interval_s: Number(v) })}
            options={[10, 15, 30, 60, 120, 300].map((sec) => ({ value: String(sec), label: sec < 60 ? `${sec} s` : `${sec / 60} min` }))} />
        </div>
        <div class="srow sub">
          <span class="lbl">{t('frame.night')}</span>
          <Select label={t('frame.night')} value={app.settings.night_dim ? `${app.settings.night_start}-${app.settings.night_end}` : 'off'}
            onchange={(v) => save(v === 'off' ? { night_dim: false } : { night_dim: true, night_start: v.slice(0, 5), night_end: v.slice(6) })}
            options={[{ value: 'off', label: t('admin.mqttOff') }, ...NIGHTS(app.settings).map((w) => ({ value: w, label: w.replace('-', '–') }))]} />
        </div>
        <div class="srow sub">
          <span class="lbl">{t('frame.onThisDay')}<small>{t('frame.onThisDayHint')}</small></span>
          {@render sw(app.settings.frame_on_this_day, t('frame.onThisDay'), (v) => save({ frame_on_this_day: v }))}
        </div>
        <div class="srow sub col">
          <span class="lbl">{t('frame.albums')}<small>{t('frame.albumsHint')}</small></span>
          {#if albums.length}
            <div class="fh-picks" role="group" aria-label={t('frame.albums')}>
              <button type="button" class="fh-btn" class:on={!app.settings.frame_albums} aria-pressed={!app.settings.frame_albums} onclick={() => save({ frame_albums: null })}>{t('frame.albumsAll')}</button>
              {#each albums as a (a.name)}
                {@const on = !!app.settings.frame_albums?.includes(a.name)}
                <button type="button" class="fh-btn" class:on aria-pressed={on} onclick={() => toggleAlbum(a.name)}>{a.name} <small>{a.count}</small></button>
              {/each}
            </div>
          {:else}
            <p class="hint">{t('frame.albumsNone')}</p>
          {/if}
        </div>
      {/if}
      <p class="hint">{t('widgets.whereHint')}</p>
    </details>

    <details class="sec">
      <summary>{t('admin.secHa')}</summary>
      <div class="srow">
        <span class="lbl">{t('admin.weatherEntity')}</span>
        <Select label={t('admin.weatherEntity')} value={app.settings.weather_entity} onchange={(v) => save({ weather_entity: v })}
          options={entities.map((e) => ({ value: e.entity_id, label: e.name, sub: entities.filter((x) => x.name === e.name).length > 1 ? e.entity_id : undefined }))} />
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.mqtt')}<small>{t('admin.mqttHint')}</small></span>
        {@render sw(app.settings.mqtt_enabled, t('admin.mqtt'), (v) => save({ mqtt_enabled: v }))}
      </div>
      <RadioAdmin />
    </details>

    <details class="sec">
      <summary>{t('screens.title')}</summary>
      <ScreensAdmin />
    </details>

    <details class="sec">
      <summary>{t('backup.title')}</summary>
      <BackupAdmin heading={false} />
    </details>

    {/if}

    {#if error}<p class="err" role="alert">{error}</p>{/if}
    <div class="foot">
      <button type="button" class="plain" onclick={() => { error = ''; mode = 'change'; }}>{t('admin.changePin')}</button>
      {#if app.actor !== 'ingress'}<button type="button" class="plain" onclick={logout}>{t('admin.logout')}</button>{/if}
    </div>
  {/if}
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    background: var(--scrim);
  }
  .sheet {
    position: fixed;
    /* Centered with margin:auto, not translate(-50%): a fractional translate blurs text in Chromium. */
    inset: 0;
    /* Anchored near the top (not vertically centered): switching tabs must not move the title. */
    margin: 2.5rem auto auto;
    height: fit-content;
    width: 56rem;
    max-height: calc(100vh - 5rem);
    overflow-y: auto;
    padding: 2.6rem 2.8rem;
    border-radius: var(--r-lg);
    background: var(--paper);
    box-shadow: var(--shadow);
  }
  /* Sticky title + tabs (the sheet's own padding is pulled back so the band covers it). */
  .head {
    position: sticky;
    top: -2.6rem;
    z-index: 1;
    margin: -2.6rem -2.8rem 0;
    padding: 2.6rem 2.8rem 0.2rem;
    background: var(--paper);
  }
  .close {
    z-index: 2;
  }
  /* General: collapsible sections, one big tappable row each (no hover-only affordance). */
  .sec {
    border-top: 0.12rem solid var(--rule);
  }
  .sec:last-of-type {
    border-bottom: 0.12rem solid var(--rule);
    margin-bottom: 1.2rem;
  }
  .sec > summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: var(--tap-lg);
    cursor: pointer;
    list-style: none;
    font-size: var(--fs-md);
    font-weight: 700;
  }
  .sec > summary::-webkit-details-marker {
    display: none;
  }
  .sec > summary::after {
    content: '+';
    font-size: var(--fs-lg);
    font-weight: 400;
    color: var(--ink-soft);
  }
  .sec[open] > summary::after {
    content: '–';
  }
  .sec[open] {
    padding-bottom: 0.6rem;
  }
  .close {
    position: absolute;
    top: 1rem;
    right: 1rem;
    width: var(--tap);
    height: var(--tap);
    border: 0;
    border-radius: 50%;
    background: transparent;
    font-size: var(--fs-md);
  }
  h2 {
    margin: 0 0 1.4rem;
    font-family: var(--font-serif);
    font-style: italic;
    font-weight: 400;
    font-size: var(--fs-xl); /* one sheet-title size everywhere */
    line-height: 1.1;
  }
  .mobile-tabs {
    display: none;
  }
  .mobile-tabs select {
    width: 100%;
    min-height: var(--tap);
    padding: 0 1rem;
    border: 0.12rem solid var(--rule);
    border-radius: var(--r-sm);
    background: var(--paper);
    color: var(--ink);
    font: inherit;
    font-weight: 700;
  }
  .tabs {
    display: flex;
    gap: 0.6rem;
    margin-bottom: 0.8rem;
  }
  .tabs button {
    flex: 1;
    min-height: var(--tap);
    border: 0.12rem solid var(--rule);
    border-radius: var(--r-sm);
    background: transparent;
    font-weight: 700;
    font-size: var(--fs-sm);
  }
  .tabs button.on {
    border-color: var(--ink);
    background: var(--ink);
    color: var(--paper);
  }
  .status {
    margin: 0 0 1.2rem;
    color: var(--ink-soft);
    font-size: var(--fs-xs);
  }
  .okc {
    color: var(--ok);
  }
  /* One setting per row: label (with an optional hint under it) left, the control right. */
  .srow {
    min-height: var(--tap-lg);
    padding: 0.6rem 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1.2rem;
    border-bottom: 0.1rem solid var(--rule);
  }
  .srow:last-of-type {
    border-bottom: 0;
  }
  .srow.sub {
    padding-left: 1.6rem;
  }
  .srow.col {
    flex-direction: column;
    align-items: stretch;
  }
  .lbl {
    min-width: 0;
    font-size: var(--fs-sm);
    font-weight: 600;
  }
  .lbl small {
    display: block;
    margin-top: 0.2rem;
    color: var(--ink-soft);
    font-size: var(--fs-xs);
    font-weight: 400;
  }
  .seg {
    flex: none;
    display: flex;
    padding: 0.3rem;
    gap: 0.3rem;
    border-radius: var(--r-sm);
    background: color-mix(in srgb, var(--ink) 7%, transparent);
  }
  .seg button {
    min-width: 7rem;
    min-height: var(--tap);
    padding: 0 1rem;
    border: 0;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--ink);
    font-size: var(--fs-sm);
    font-weight: 600;
  }
  .seg button.on {
    background: var(--paper);
    box-shadow: var(--shadow-sm);
  }
  /* On / off switch: a 6 x 3.4 rem track (whole row height is the target). */
  .sw {
    flex: none;
    position: relative;
    width: 6rem;
    height: var(--tap);
    padding: 0;
    border: 0;
    border-radius: var(--r-md);
    background: color-mix(in srgb, var(--ink) 18%, transparent);
  }
  .sw span {
    position: absolute;
    top: 0.3rem;
    left: 0.3rem;
    width: var(--tap-sm);
    height: var(--tap-sm);
    border-radius: 50%;
    background: var(--paper);
    box-shadow: var(--shadow-sm);
    transition: left 0.15s;
  }
  .sw:disabled {
    opacity: 0.5;
  }
  .sw.on {
    background: var(--ink);
  }
  .sw.on span {
    left: 2.9rem;
  }
  @media (prefers-reduced-motion: reduce) {
    .sw span {
      transition: none;
    }
  }
  .swatches {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.5rem;
  }
  /* The swatch shows the accent's own colour (data-accent sets --lit on the button itself). */
  .swatch {
    width: var(--tap);
    height: var(--tap);
    padding: 0;
    border: 0.12rem solid var(--rule);
    border-radius: 50%;
    background: var(--lit);
  }
  .swatch.on {
    box-shadow: 0 0 0 0.2rem var(--paper), 0 0 0 0.38rem var(--ink);
  }
  .hint {
    margin: 0.8rem 0 0;
    color: var(--ink-soft);
    font-size: var(--fs-xs);
  }
  .foot {
    display: flex;
    justify-content: space-between;
    margin-top: 1rem;
  }
  .plain {
    min-height: var(--tap);
    padding: 0 0.4rem;
    border: 0;
    background: transparent;
    font-size: var(--fs-sm);
    text-decoration: underline;
  }
  .note {
    margin: 2rem 0;
    font-family: var(--font-serif);
    font-style: italic;
    font-size: var(--fs-lg);
    line-height: 1.25;
  }
  .err {
    color: var(--danger);
    font-weight: 600;
  }
  @media (max-width: 767px), (pointer: coarse) and (max-height: 500px) {
    .tabs {
      display: none;
    }
    .mobile-tabs {
      display: block;
      margin-bottom: 0.8rem;
    }
  }
</style>
