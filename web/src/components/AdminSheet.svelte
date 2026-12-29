<script lang="ts">
  import { dash, displayName } from '../lib/dashboard.svelte';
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
  import HaHead from './HaHead.svelte';
  import P from './P.svelte';
  import { mdiInformationOutline, mdiShieldLockOutline } from '@mdi/js';
  import { ZONES2, zoneCity } from '../lib/zones';

  let { onclose }: { onclose: () => void } = $props();

  type Mode = 'login' | 'create' | 'confirm' | 'settings' | 'change';
  let mode = $state<Mode>('login');
  let firstPin = '';
  let origin: Mode = 'create';
  let error = $state('');
  let busy = $state(false);
  let entities = $state<Array<{ entity_id: string; name: string }>>([]);
  type Tab = 'screen' | 'family' | 'home' | 'system';
  let tab = $state<Tab>('screen');
  // What a screen may not change (server: requireFullAdmin) is not shown on it.
  const full = $derived(app.full);
  const tabs = $derived<Array<[Tab, string]>>([
    ['screen', t('admin.tabScreen')],
    ...(moduleOn('family') || moduleOn('advent') || (full && moduleOn('agenda')) ? [['family', t(moduleOn('family') ? 'admin.tabFamily' : full && moduleOn('agenda') ? 'admin.tabAgenda' : 'admin.tabAdvent')] as [Tab, string]] : []),
    ['home', t('admin.tabHome')],
    ...(full ? [['system', t('admin.tabSystem')] as [Tab, string]] : []),
  ]);
  // A module turned off while its tab is open: back to the first one.
  $effect(() => {
    if (!tabs.some(([id]) => id === tab)) tab = 'screen';
  });
  /** Explanations under the settings: hidden until asked for. */
  let help = $state(false);
  const MODULES = ['family', 'agenda', 'notes', 'home', 'advent', 'nvr'] as const;
  const ZONES = ['Europe/Bucharest', 'Europe/Sofia', 'Europe/Budapest', 'Europe/London', 'UTC'];
  const PALETTES = ['light', 'night', 'warm', 'contrast'] as const;
  import { OFFERED_ACCENTS, pickedColor } from '../lib/accent';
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
  // What the frame shows: built-in items, then values already on the dashboard (never a new entity).
  const FRAME_BUILTIN = ['weather', 'event', 'shopping', 'pinned', 'advent', 'charts'];
  const FRAME_KINDS = ['sensor', 'binary_sensor', 'climate', 'light', 'switch', 'vacuum', 'media_player', 'fan', 'valve'];
  const frameValues = $derived(
    [...new Map(dash.bindings.filter((b) => FRAME_KINDS.includes(b.entity_id.split('.')[0] ?? '')).map((b) => [b.entity_id, b])).values()],
  );
  function toggleFrameItem(item: string): void {
    const cur = app.settings.frame_items.filter((x) => !x.startsWith('b:') || dash.bindings.some((b) => `b:${b.id}` === x));
    void save({ frame_items: cur.includes(item) ? cur.filter((x) => x !== item) : [...cur, item] });
  }
  const frameFull = $derived(app.settings.frame_items.filter((x) => x.startsWith('b:')).length >= 6);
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

  function reloadScreen(): void {
    endKioskSession();
    window.location.reload();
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
<div class="sheet admin-sheet" class:show-help={help} role="dialog" aria-modal="true" use:dialog={close} aria-label={t('admin.title')}>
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
    <div class="title">
      <h2>{t('admin.title')}</h2>
      <span class="badge">{#if full}<P d={mdiShieldLockOutline} size="1.4rem" />{/if}{full ? t('admin.badgeFull') : t('admin.badgeScreen')}</span>
      <button type="button" class="info" class:on={help} aria-pressed={help} aria-label={t('admin.help')} title={t('admin.help')} onclick={() => (help = !help)}><P d={mdiInformationOutline} size="2rem" /></button>
    </div>
    <label class="mobile-tabs">
      <span class="sr-only">{t('admin.section')}</span>
      <select aria-label={t('admin.section')} bind:value={tab}>
        {#each tabs as [id, label] (id)}<option value={id}>{id === 'system' ? `🛡 ${label}` : label}</option>{/each}
      </select>
    </label>
    <div class="tabs" role="tablist">
      {#each tabs as [id, label] (id)}
        <button type="button" role="tab" class:ha-tab={id === 'system'} aria-selected={tab === id} class:on={tab === id} onclick={() => (tab = id)}>{#if id === 'system'}<P d={mdiShieldLockOutline} size="1.6rem" />{/if}{label}</button>
      {/each}
    </div>
    </div>
    {#if !app.haConnected}
      <p class="status">{t('status.ha')}: <strong>{t(`status.${app.haConfigured ? 'disconnected' : 'notConfigured'}`)}</strong></p>
    {/if}

    {#snippet sw(on: boolean, label: string, set: (v: boolean) => void)}
      <button type="button" class="sw" class:on role="switch" aria-checked={on} aria-label={label} onclick={() => set(!on)}><span></span></button>
    {/snippet}
    <!-- One section open at a time (details name, one per tab: a shared name would let the outgoing tab's open section
         close the incoming one while both are in the document); the Home Assistant only ones come last, marked. -->
    {#if tab === 'family'}
      {#if moduleOn('family')}
        <details class="sec" name="adm-family" open>
          <summary>{t('admin.secFamily')}</summary>
          <FamilyAdmin />
        </details>
      {/if}
      {#if moduleOn('advent')}
        <details class="sec" name="adm-family" open={!moduleOn('family')}>
          <summary>{t('admin.tabAdvent')}</summary>
          <AdventAdmin />
        </details>
      {/if}
      {#if full && moduleOn('agenda')}
        <HaHead />
        <details class="sec ha" name="adm-family" open={!moduleOn('family') && !moduleOn('advent')}>
          <summary>{t('agendaAdmin.calendars')}</summary>
          <AgendaAdmin />
        </details>
      {/if}
    {:else if tab === 'home'}
      <HomeAdmin />
      {#if full}
        <details class="sec ha" name="adm-home">
          <summary>{t('admin.tabDevices')}</summary>
          <!-- Device widgets and their items are made on the screen (edit mode); here only the floor plan import. -->
          <PlansAdmin />
        </details>
        <details class="sec ha" name="adm-home">
          <summary>{t('admin.tabInsights')}</summary>
          <InsightsAdmin />
        </details>
      {/if}
    {:else if tab === 'system'}
      <HaHead />
      <details class="sec ha" name="adm-system" open>
        <summary>{t('modules.title')} <span class="sum">{MODULES.filter((m) => moduleOn(m)).length}/{MODULES.length}</span></summary>
        <p class="fh-note help">{t('modules.hint')}</p>
        <div class="cols">
      {#each ['family', 'agenda', 'notes', 'home', 'advent', 'nvr'] as const as m (m)}
        {@const lastPage = m !== 'nvr' && ['family', 'agenda', 'notes', 'home', 'advent'].filter((k) => moduleOn(k as 'family')).length === 1 && moduleOn(m)}
        <div class="srow">
          <span class="lbl">{t(`modules.${m}`)}{#if lastPage}<small>{t('modules.last')}</small>{/if}</span>
          <button type="button" class="sw" class:on={moduleOn(m)} role="switch" aria-checked={moduleOn(m)} aria-label={t(`modules.${m}`)} disabled={lastPage}
            onclick={() => save({ modules: { [m]: !moduleOn(m) } as Settings['modules'] })}><span></span></button>
        </div>
      {/each}
        </div>
      </details>
      <details class="sec ha" name="adm-system">
        <summary>{t('admin.secHa')}</summary>
        <div class="cols">
      <div class="srow">
        <span class="lbl">{t('admin.weatherEntity')}</span>
        <Select label={t('admin.weatherEntity')} value={app.settings.weather_entity} onchange={(v) => save({ weather_entity: v })}
          options={entities.map((e) => ({ value: e.entity_id, label: e.name, sub: entities.filter((x) => x.name === e.name).length > 1 ? e.entity_id : undefined }))} />
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.mqtt')}<small class="help">{t('admin.mqttHint')}</small></span>
        {@render sw(app.settings.mqtt_enabled, t('admin.mqtt'), (v) => save({ mqtt_enabled: v }))}
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.timeZone')}</span>
        <Select label={t('admin.timeZone')} value={app.settings.time_zone} onchange={(v) => save({ time_zone: v })}
          options={(ZONES.includes(app.settings.time_zone) ? ZONES : [app.settings.time_zone, ...ZONES]).map((z) => ({ value: z, label: z.replace('Europe/', '') }))} />
      </div>
        </div>
        <RadioAdmin />
      </details>
      <details class="sec ha" name="adm-system">
        <summary>{t('screens.title')}</summary>
        <ScreensAdmin />
      </details>
      <details class="sec ha" name="adm-system">
        <summary>{t('backup.title')}</summary>
        <BackupAdmin heading={false} />
      </details>
      <details class="sec ha" name="adm-system">
        <summary>{t('admin.tabMcp')}</summary>
        <McpAdmin />
      </details>
    {:else}
      <!-- Screen: one row per setting, label left, control right; dropdowns for long lists, switches for on/off.
           Widgets are chosen on the screen (pencil -> arrange -> "+"), not here. -->
      <details class="sec" name="adm-screen" open>
        <summary>{t('admin.secLook')} <span class="sum">{app.settings.language === 'ro' ? 'Română' : 'English'}</span></summary>
        <div class="cols">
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
          {#each OFFERED_ACCENTS as a (a)}
            <button type="button" class="swatch" class:on={app.settings.accent === a} role="radio" aria-checked={app.settings.accent === a}
              aria-label={t(`admin.accent.${a}`)} title={t(`admin.accent.${a}`)} data-accent={a} onclick={() => save({ accent: a })}></button>
          {/each}
          <!-- Any other colour: the device's own colour picker. -->
          <input type="color" class="swatch custom" class:on={pickedColor(app.settings.accent) !== null}
            value={pickedColor(app.settings.accent) ?? '#8844cc'}
            aria-label={t('admin.accentCustom')} title={t('admin.accentCustom')} onchange={(e) => save({ accent: e.currentTarget.value })} />
        </div>
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.autoNight')}<small class="help">{t('admin.autoNightHint', { from: app.settings.night_start, to: app.settings.night_end })}</small></span>
        {@render sw(app.settings.auto_night, t('admin.autoNight'), (v) => save({ auto_night: v }))}
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.zone2')}<small class="help">{t('admin.zone2Hint')}</small></span>
        <Select label={t('admin.zone2')} value={app.settings.clock_zone2 ?? ''} onchange={(v) => save({ clock_zone2: v || null })}
          options={[{ value: '', label: t('admin.zone2None') }, ...(app.settings.clock_zone2 && !ZONES2.includes(app.settings.clock_zone2) ? [app.settings.clock_zone2] : []).concat(ZONES2).map((z) => ({ value: z, label: zoneCity(z), sub: z }))]} />
      </div>
        </div>
      </details>
      <details class="sec" name="adm-screen">
        <summary>{t('admin.secScreen')}</summary>
        <div class="cols">
      <div class="srow">
        <span class="lbl">{t('quote.title')}<small class="help">{t('quote.hint')}</small></span>
        {@render sw(app.settings.quote_enabled, t('quote.title'), (v) => save({ quote_enabled: v }))}
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.homeReturn')}<small class="help">{t('admin.homeReturnHint')}</small></span>
        <Select label={t('admin.homeReturn')} value={String(app.settings.home_return_minutes)} onchange={(v) => save({ home_return_minutes: Number(v) })}
          options={[0, 2, 5, 10, 15, 30, 60].map((m) => ({ value: String(m), label: m ? `${m} min` : t('admin.mqttOff') }))} />
      </div>
      <div class="srow">
        <span class="lbl">{t('morning.setting')}<small class="help">{t('morning.settingHint')}</small></span>
        {@render sw(app.settings.good_morning, t('morning.setting'), (v) => save({ good_morning: v }))}
      </div>
      <div class="srow">
        <span class="lbl">{t('admin.reload')}<small class="help">{t('admin.reloadHint')}</small></span>
        <button type="button" class="fh-btn" onclick={reloadScreen}>{t('admin.reloadAction')}</button>
      </div>
        </div>
        <p class="hint help">{t('widgets.whereHint')}</p>
      </details>
      <details class="sec" name="adm-screen">
        <summary>{t('frame.title')} <span class="sum">{app.settings.frame_enabled ? t('admin.sumFrame', { m: app.settings.frame_idle_minutes }) : t('admin.mqttOff')}</span></summary>
        <div class="cols">
          <div class="srow wide">
            <span class="lbl">{t('frame.title')}<small class="help">{t('frame.hint')}</small></span>
            {@render sw(app.settings.frame_enabled, t('frame.title'), (v) => save({ frame_enabled: v }))}
          </div>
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
          <span class="lbl">{t('frame.onThisDay')}<small class="help">{t('frame.onThisDayHint')}</small></span>
          {@render sw(app.settings.frame_on_this_day, t('frame.onThisDay'), (v) => save({ frame_on_this_day: v }))}
        </div>
        <div class="srow sub col wide">
          <span class="lbl">{t('frame.items')}<small class="help">{t('frame.itemsHint')}</small></span>
          <div class="fh-picks" role="group" aria-label={t('frame.items')}>
            {#each FRAME_BUILTIN as item (item)}
              {@const on = app.settings.frame_items.includes(item)}
              <button type="button" class="fh-btn" class:on aria-pressed={on} onclick={() => toggleFrameItem(item)}>{t(`frame.item.${item}`)}</button>
            {/each}
            {#each frameValues as b (b.id)}
              {@const on = app.settings.frame_items.includes(`b:${b.id}`)}
              <button type="button" class="fh-btn" class:on aria-pressed={on} disabled={!on && frameFull} onclick={() => toggleFrameItem(`b:${b.id}`)}>{displayName(b)}</button>
            {/each}
          </div>
        </div>
        <div class="srow sub col wide">
          <span class="lbl">{t('frame.albums')}<small class="help">{t('frame.albumsHint')}</small></span>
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
        </div>
      </details>
    {/if}

    {#if error}<p class="err" role="alert">{error}</p>{/if}
    <div class="foot">
      <button type="button" class="plain" onclick={() => { error = ''; mode = 'change'; }}>{t('admin.changePin')}</button>
      {#if !full}<span class="more">{t('admin.moreInHa')}</span>{/if}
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
  .title {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 1rem;
    margin-bottom: 1rem;
    padding-right: var(--tap); /* room for the close button */
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.2rem 0.8rem;
    border: 0.12rem solid var(--rule);
    border-radius: var(--r-md);
    color: var(--ink-soft);
    font-size: var(--fs-xs);
    font-weight: 700;
  }
  .info {
    margin-left: auto;
    display: grid;
    place-items: center;
    width: var(--tap);
    height: var(--tap);
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--ink);
  }
  .info.on {
    background: var(--ink);
    color: var(--paper);
  }
  .tabs button.ha-tab {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    margin-left: 1rem;
    border-color: var(--lit);
    border-width: 0.2rem;
  }
  .more {
    align-self: center;
    color: var(--ink-soft);
    font-size: var(--fs-xs);
  }
  h2 {
    margin: 0;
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
  /* Not chosen yet: a colour wheel; chosen: the colour itself. */
  .swatch.custom {
    overflow: hidden;
    cursor: pointer;
    background: conic-gradient(#ef5b4c, #f2b400, #4cbf55, #19b3a6, #3d8bfd, #7b5cf0, #ec5f9e, #ef5b4c);
  }
  .swatch.custom::-webkit-color-swatch-wrapper {
    padding: 0;
  }
  .swatch.custom::-webkit-color-swatch {
    border: 0;
    opacity: 0;
  }
  .swatch.custom::-moz-color-swatch {
    border: 0;
    opacity: 0;
  }
  .swatch.custom.on::-webkit-color-swatch {
    opacity: 1;
  }
  .swatch.custom.on::-moz-color-swatch {
    opacity: 1;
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
  @media (min-width: 1100px) {
    .sheet {
      width: min(80rem, calc(100vw - 4rem));
    }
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
