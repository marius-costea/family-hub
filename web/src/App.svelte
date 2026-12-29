<script lang="ts">
  import AdminSheet from './components/AdminSheet.svelte';
  import Pairing from './components/Pairing.svelte';
  import AlertsBar from './components/AlertsBar.svelte';
  import ClockBlock from './components/ClockBlock.svelte';
  import EditPinSheet from './components/EditPinSheet.svelte';
  import CountdownSheet from './components/CountdownSheet.svelte';
  import EventSheet from './components/EventSheet.svelte';
  import DimmerSheet from './components/DimmerSheet.svelte';
  import Celebration from './components/Celebration.svelte';
  import Keyboard from './components/Keyboard.svelte';
  import DeviceSheetHost from './components/DeviceSheetHost.svelte';
  import EntityHistorySheet from './components/EntityHistorySheet.svelte';
  import { closeHistory, moreInfo } from './lib/moreinfo.svelte';
  import { devSheet } from './lib/devicesheet.svelte';
  import { homeData } from './lib/home.svelte';
  import HomeExtras from './components/HomeExtras.svelte';
  import TitleButton from './components/TitleButton.svelte';
  import { titleEditable } from './lib/titles.svelte';
  import PhotoFrame from './components/PhotoFrame.svelte';
  import { applyAccent } from './lib/accent';
  import NvrView from './components/NvrView.svelte';
  import ParentSheet from './components/ParentSheet.svelte';
  import WeatherCard from './components/WeatherCard.svelte';
  import QuoteCard from './components/QuoteCard.svelte';
  import GridStage from './components/GridStage.svelte';
  import Titled from './components/Titled.svelte';
  import AgendaBoard from './components/AgendaBoard.svelte';
  import FamilyBoard from './components/FamilyBoard.svelte';
  import Home from './components/Home.svelte';
  import AdventBoard from './components/AdventBoard.svelte';
  import PhotoWidget from './components/PhotoWidget.svelte';
  import NotesBoard from './components/NotesBoard.svelte';
  import AddWidgetSheet from './components/AddWidgetSheet.svelte';
  import PageSheet from './components/PageSheet.svelte';
  import GoodMorning from './components/GoodMorning.svelte';
  import { dayOf, inNight } from './lib/night';
  import { kitchen, silence } from './lib/timer.svelte';
  import { allPages, pageIconPath, type PageDef } from './lib/pages.svelte';
  import { mdiClose } from '@mdi/js';
  import { full, HOLD_IGNORE, setFull } from './lib/fullscreen.svelte';
  import { longpress } from './lib/longpress';
  import { COLS, ROWS } from './lib/layout.svelte';
  import { mdiCogOutline, mdiDragVertical, mdiPencilOutline, mdiPlus, mdiImageMultipleOutline, mdiCctv, mdiViewDashboardEditOutline, mdiViewGridPlusOutline, mdiArrowExpandAll } from '@mdi/js';
  import { blocksOf, setWidget, widgetName } from './lib/widgets.svelte';
  import { arrange, fill, globalBlocks, isGlobal, reorderSubset, saveLayout, withPlaced, type Placed } from './lib/layout.svelte';
  import { ag } from './lib/agenda.svelte';
  import { ins } from './lib/insights.svelte';
  import { api } from './lib/api';
  import { ordered, sortable } from './lib/sortable';
  import { flipPlan, planSide, resetPlanFlips } from './lib/planflip.svelte';
  import { swipe } from './lib/swipe';
  import { t, tn } from './lib/i18n.svelte';
  import { tick } from 'svelte';
  import type { AgendaEvent, Countdown } from './lib/agenda.svelte';
  import { dash, showToast } from './lib/dashboard.svelte';
  import { app, nvrReady, start, stopEditing } from './lib/store.svelte';
  import type { ParentWant } from './widgets/registry';

  let adminOpen = $state(false);
  let dimId = $state<string | null>(null);
  let parent = $state<ParentWant | null>(null);
  let chosen = $state<string | null>(null);
  // undefined = closed, null = new event, otherwise the tapped event.
  let evt = $state<AgendaEvent | null | undefined>(undefined);
  let cd = $state<Countdown | null | undefined>(undefined);
  let editPin = $state(false);
  // What to open once the PIN turned edit mode on (the "+" buttons on the Agenda page).
  let afterPin: (() => void) | null = null;

  // Ambient photo frame on the wall screen only (never on Ingress / phones), after N idle minutes
  // and never over an open sheet.
  let lastTouch = $state(Date.now());
  let framing = $state(false);
  // NVR view: the camera grid; the photo frame never starts over it.
  let nvrOpen = $state(false);
  // Opened by a physical button (e.g. the doorbell): which camera alone (null = the grid), a counter so a
  // second press while open jumps again, and a short idle close.
  let nvrCall = $state<{ camera: string | null; seq: number; button: boolean }>({ camera: null, seq: 0, button: false });
  // The first touch after the night window (on the wall, before noon, once a day) shows "good morning".
  let morning = $state(false);
  let morningDay = '';
  const touched = (): void => {
    const prev = new Date(lastTouch);
    lastTouch = Date.now();
    const now = new Date(lastTouch);
    if (app.actor !== 'direct' || !app.settings.good_morning || app.editing || morning) return;
    const today = dayOf(now);
    const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: app.settings.time_zone }).format(now)); // machine value
    if (morningDay === today || inNight(now) || hour >= 12) return;
    if (inNight(prev) || dayOf(prev) !== today) {
      morningDay = today;
      morning = true;
      framing = false;
      swallowUntil = Date.now() + 700;
    }
  };
  function closeMorning(): void {
    morning = false;
    swallowUntil = Date.now() + 700;
  }
  $effect(() => {
    const busy = adminOpen || dimId !== null || parent !== null || evt !== undefined || cd !== undefined || editPin || app.pinAction !== null || app.editing || devSheet.id !== null || nvrOpen;
    const due = app.now.getTime() - lastTouch >= app.settings.frame_idle_minutes * 60_000;
    if (app.actor === 'direct' && app.settings.frame_enabled && !busy && due) framing = true;
  });
  // The touch that wakes the wall must not also press the tile under the finger.
  let swallowUntil = 0;
  function closeFrame(): void {
    framing = false;
    touched();
    swallowUntil = Date.now() + 700;
  }
  function swallow(e: MouseEvent): void {
    if (Date.now() < swallowUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  // Built-in pages with content (a custom page is always shown); if none has any, the first one (its empty state guides setup).
  const every = $derived(allPages());
  const available = $derived(every.filter((p) => !p.builtin || p.builtin.hasContent()));
  // Tab order: the family's choice (pages_order, edit mode), the rest in the built-in order, then new pages.
  let tabOrder = $state<string[] | null>(null);
  const allIds = $derived(every.map((p) => p.id));
  const pages = $derived(ordered(available.length ? available : every.slice(0, 1), tabOrder ?? reorderSubset(allIds, app.settings.pages_order.filter((p) => allIds.includes(p)))));
  async function saveTabs(ids: string[]): Promise<void> {
    try {
      // Pages hidden right now (nothing to show) keep their place after the visible ones.
      const full = reorderSubset(allIds, ids);
      app.settings.pages_order = full;
      await api('/settings', { method: 'PUT', body: { pages_order: full } });
    } catch {
      showToast('admin.saveError');
    } finally {
      tabOrder = null;
    }
  }
  const current = $derived(pages.find((w) => w.id === chosen) ?? pages[0]!);
  $effect(() => {
    app.page = current.id;
  });
  // Pages (edit mode): the active tab opens its editor (name, icon, delete); "+" makes a new one. undefined = closed.
  let pageEdit = $state<string | null | undefined>(undefined);
  function tabClick(w: PageDef): void {
    if (app.editing && w.id === current.id) pageEdit = w.id;
    else chosen = w.id;
  }
  function pageCreated(id: string): void {
    // Straight to the new page, arranging, with the widget list open.
    chosen = id;
    app.arranging = true;
    adding = true;
  }
  // Physical buttons: photo frame now, or the next page (wraps around).
  let seenSeq = 0;
  $effect(() => {
    if (homeData.wallSeq === seenSeq) return;
    seenSeq = homeData.wallSeq;
    if (homeData.wallAction === 'frame' && app.settings.frame_enabled) framing = true;
    else if (homeData.wallAction === 'nvr' && nvrReady() && !app.editing) {
      framing = false;
      nvrCall = { camera: homeData.wallCamera, seq: nvrCall.seq + 1, button: true };
      nvrOpen = true;
    }
    else if (homeData.wallAction === 'next_page') {
      framing = false;
      chosen = pages[(pages.findIndex((w) => w.id === current.id) + 1) % pages.length]!.id;
      touched();
    }
  });
  // A camera brought up by its sensor shows over the photo frame.
  $effect(() => {
    if (devSheet.alert && devSheet.id) framing = false;
  });
  // Horizontal swipe changes tabs at any point; vertical navigation waits for the page scroll boundary.
  let pageMotion = $state<'' | 'next' | 'previous' | 'swipe-next' | 'swipe-previous'>('');
  let verticalSwitchAt = 0;
  let motionSeq = 0;
  let motionTimer: ReturnType<typeof setTimeout> | undefined;
  function swipePage(dir: -1 | 1): void {
    const next = pages[pages.findIndex((w) => w.id === current.id) + dir];
    if (!next) return;
    chosen = next.id;
    swallowUntil = Date.now() + 250; // the release must not also press what is under it
    if (!wide) {
      const seq = ++motionSeq;
      void finishHorizontalTransition(dir, seq);
    }
  }
  async function finishHorizontalTransition(dir: -1 | 1, seq: number): Promise<void> {
    await tick();
    window.scrollTo(0, 0);
    pageMotion = dir > 0 ? 'swipe-next' : 'swipe-previous';
    clearTimeout(motionTimer);
    motionTimer = setTimeout(() => {
      if (seq === motionSeq) pageMotion = '';
    }, 240);
  }
  function verticalPlanFlip(dir: -1 | 1, target: Element): boolean {
    if (app.editing || app.arranging || adminOpen || dimId !== null || parent !== null || evt !== undefined || cd !== undefined || editPin || devSheet.id !== null || nvrOpen || framing || morning) {
      return false;
    }
    const blockAttr = target.closest('[data-block^="plan:"]')?.getAttribute('data-block');
    const pid = blockAttr ? Number(blockAttr.slice(5)) : soloPlanId;
    if (pid === null || (!wide && pageIds.length > 1)) return false;
    const plan = dash.plans.find((p) => p.id === pid);
    if (!plan || !plan.items.some((i) => i.tap !== 'none')) return false;
    const next = planSide(pid) === 'plan' ? 'rooms' : 'plan';
    if (!flipPlan(pid, next, dir)) return false;
    swallowUntil = Date.now() + 250;
    if (!wide) window.scrollTo(0, 0);
    return true;
  }
  function handleVertical(dir: -1 | 1, target: Element): boolean {
    if (verticalPlanFlip(dir, target)) return true;
    return verticalNavEnabled ? scrollPage(dir) : false;
  }
  function scrollPage(dir: -1 | 1): boolean {
    const now = Date.now();
    if (wide || app.arranging || now - verticalSwitchAt < 450) return false;
    if (adminOpen || dimId !== null || parent !== null || evt !== undefined || cd !== undefined || editPin || devSheet.id !== null || nvrOpen || framing || morning) return false;
    const index = pages.findIndex((w) => w.id === current.id);
    const next = pages[index + dir];
    // On the first phone page, pull-to-refresh is the only vertical action available at the top.
    // Global overscroll containment disables Safari/HA's native refresh, so perform it here.
    if (!next && dir === -1 && index === 0 && !app.editing) {
      window.location.reload();
      return true;
    }
    if (!next) return false;
    verticalSwitchAt = now;
    chosen = next.id;
    const seq = ++motionSeq;
    void finishVerticalTransition(dir, seq);
    return true;
  }
  async function finishVerticalTransition(dir: -1 | 1, seq: number): Promise<void> {
    await tick();
    const root = document.scrollingElement ?? document.documentElement;
    const max = Math.max(root.scrollHeight, document.body.scrollHeight) - window.innerHeight;
    window.scrollTo(0, dir > 0 ? 0 : Math.max(0, max));
    pageMotion = dir > 0 ? 'next' : 'previous';
    clearTimeout(motionTimer);
    motionTimer = setTimeout(() => {
      if (seq === motionSeq) pageMotion = '';
    }, 320);
  }
  function addWidgetsHere(): void {
    withEdit(() => {
      app.arranging = true;
      adding = true;
    });
  }
  const props = {
    ondim: (id: string) => (dimId = id),
    onadmin: () => (adminOpen = true),
    onparent: (w: ParentWant) => (parent = w),
    // Creating needs edit mode (PIN on the wall); opening an existing event is for everyone.
    onevent: (e: AgendaEvent | null) => (e ? (evt = e) : withEdit(() => (evt = null))),
    oncountdown: (c: Countdown | null) => withEdit(() => (cd = c)),
  };

  // SECURITY: only a UI shortcut; every write still needs the admin session on the server.
  function withEdit(open: () => void): void {
    if (app.editing) open();
    else if (app.admin) {
      app.editing = true;
      open();
    } else {
      afterPin = open;
      editPin = true;
    }
  }
  function pinClosed(): void {
    editPin = false;
    const next = afterPin;
    afterPin = null;
    if (app.editing && next) next();
  }

  $effect(() => {
    // Automatic night palette between night_start and night_end (the chosen one the rest of the day).
    document.documentElement.dataset.palette = app.settings.auto_night && inNight(app.now) ? 'night' : app.settings.palette;
    applyAccent(document.documentElement, app.settings.accent ?? 'amber');
    document.documentElement.dataset.embedded = String(window.self !== window.top);
    document.documentElement.lang = app.settings.language;
  });

  // SECURITY: edit mode on the wall ends after 5 idle minutes, like the server-side PIN session, so a
  // parent who walks away does not leave delete buttons on screen.
  $effect(() => {
    if (app.editing && app.actor === 'direct' && app.now.getTime() - lastTouch >= 5 * 60_000) stopEditing();
  });

  // The wall goes back to the first page after N idle minutes (not while editing or with a sheet open).
  $effect(() => {
    const n = app.settings.home_return_minutes;
    if (!n || app.actor !== 'direct' || app.editing || adminOpen) return;
    if (current.id !== pages[0]?.id && app.now.getTime() - lastTouch >= n * 60_000) chosen = null;
  });

  // Dashboard edit mode: Ingress is already admin; the wall asks for the parent PIN.
  function toggleEdit(): void {
    if (app.editing) stopEditing();
    else if (app.admin) app.editing = true;
    else {
      afterPin = null;
      editPin = true;
    }
  }

  void start();
  // An empty block's "Add" button (EmptyState): the same as the pencil.
  $effect(() => {
    if (!app.wantEdit) return;
    app.wantEdit = false;
    if (!app.editing) toggleEdit();
  });

  // ---- free grid (edit mode): global blocks keep their place on every page.
  // Widgets: blocks can be turned off (neighbours take the room) or added from other pages.
  const globals = $derived(globalBlocks(app.settings.layout, app.settings.quote_enabled));
  // On phones, keep the persistent dashboard widgets on the first tab only. The page navigation
  // and its controls stay available on every tab so users can still switch pages and edit them.
  // Phone = narrow, or a touch screen too short for the wall grid (a phone held sideways). Same as the CSS.
  const PHONE = '(max-width: 767px), (pointer: coarse) and (max-height: 500px)';
  let wide = $state(typeof window !== 'undefined' && !window.matchMedia(PHONE).matches);
  const verticalNavEnabled = $derived(
    !wide && !app.arranging && !adminOpen && dimId === null && parent === null && evt === undefined && cd === undefined &&
    !editPin && devSheet.id === null && !nvrOpen && !framing && !morning,
  );
  $effect(() => {
    const q = window.matchMedia(PHONE);
    const on = (): void => void (wide = !q.matches);
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  });
  // Phones: many tabs scroll sideways, so the current one is brought into view.
  $effect(() => {
    const id = current.id;
    void pages.length;
    if (wide || !app.ready) return;
    void tick().then(() => document.querySelector(`nav.pages [data-sort-id="${CSS.escape(id)}"]`)?.scrollIntoView({ inline: 'nearest', block: 'nearest' }));
  });
  const pageGlobals = $derived(
    wide || current.id === pages[0]?.id ? globals : globals.filter((id) => id === 'nav' || id === 'tools'),
  );
  // An empty page (a new one) shows a hint block in the page area; it has no handles and is never stored.
  const EMPTY = 'page.empty';
  const pageIds = $derived(blocksOf(current.id));
  const hasPlanOnPage = $derived(pageIds.some((id) => id.startsWith('plan:')));
  const soloPlanId = $derived(pageIds.length === 1 && pageIds[0]!.startsWith('plan:') ? Number(pageIds[0]!.slice(5)) : null);
  let lastPageId = '';
  let wasEditing = false;
  $effect(() => {
    const id = current.id;
    const ed = app.editing;
    if ((lastPageId && lastPageId !== id) || (!wasEditing && ed)) resetPlanFlips();
    lastPageId = id;
    wasEditing = ed;
  });
  const stored = $derived(arrange(app.settings.layout, current.id, pageIds.length ? pageIds : [EMPTY], pageGlobals));
  // A global block with nothing to show (no alerts, no thought today) gives its room to the other
  // global blocks while it is empty, like a hidden one; only on screen, never stored. While arranging it stays, so it
  // can still be moved.
  const empties = $derived(app.arranging ? [] : pageGlobals.filter((id) => (id === 'alerts' && !ins.alerts.length && !ins.closed.length) || (id === 'quote' && !ag.quote)));
  const placed = $derived.by(() => {
    if (!empties.length) return stored;
    const freed = empties.map((id) => stored.get(id)).filter((r) => !!r);
    const rest: Placed = new Map([...stored].filter(([k]) => !empties.includes(k)));
    return fill(rest, freed, (k) => !isGlobal(k) || k === 'nav' || k === 'tools');
  });
  // Full screen: only on the big screen (phones already show one column) and never while editing.
  const fsOn = $derived(full.on && wide && !app.editing);
  // The page's own blocks, their bounding box stretched over the whole screen (same proportions inside it).
  const fsGrid = $derived.by(() => {
    const own = [...placed].filter(([id]) => !isGlobal(id));
    if (!own.length) return { placed, cols: COLS, rows: ROWS };
    const x0 = Math.min(...own.map(([, r]) => r[0])), y0 = Math.min(...own.map(([, r]) => r[1]));
    const x1 = Math.max(...own.map(([, r]) => r[0] + r[2])), y1 = Math.max(...own.map(([, r]) => r[1] + r[3]));
    const map: Placed = new Map(own.map(([id, r]) => [id, [r[0] - x0, r[1] - y0, r[2], r[3]]]));
    return { placed: map, cols: x1 - x0, rows: y1 - y0 };
  });
  // Cell pitch in full screen vs. the normal 48-column grid (same padding and gap as GridStage: 1.8rem each side, 0.6rem).
  let vw = $state(typeof window !== 'undefined' ? window.innerWidth : 1920);
  $effect(() => {
    const on = (): void => void (vw = window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  });
  $effect(() => {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const pitch = (n: number): number => (vw - 3.6 * rem - (n - 1) * 0.6 * rem) / n + 0.6 * rem;
    full.k = fsOn && fsGrid.cols > 0 ? Math.max(1, pitch(fsGrid.cols) / pitch(COLS)) : 1;
  });
  const toggleFull = (): void => setFull(!full.on);
  // Hold on an empty part of the page (not on anything with its own tap or hold) = full screen on / off.
  const pageHold = $derived(app.editing || !wide ? null : { fn: toggleFull, ignore: HOLD_IGNORE });

  // Arrange mode is a second step after the pencil: only then blocks move, resize and hide.
  const canHide = (id: string): boolean => id !== 'nav' && id !== 'tools' && id !== EMPTY;
  const hide = (id: string): Promise<void> => setWidget(current.id, id, false);
  let adding = $state(false);
  function toggleArrange(): void {
    app.arranging = !app.arranging;
    if (!app.arranging) adding = false;
  }
  async function commit(next: Placed): Promise<void> {
    const kept: Placed = new Map([...next].filter(([id]) => id !== EMPTY));
    if (!(await saveLayout(withPlaced(app.settings.layout, current.id, kept)))) showToast('admin.saveError');
  }
  const blockName = (id: string): string => (id === EMPTY ? current.title : widgetName(id));
  // "Fill space": the page's own blocks grow over the empty cells next to them (one row / column
  // at a time, the same `fill` as a hidden widget's room). Global blocks keep their place (they are on every page).
  async function fillSpace(): Promise<void> {
    const next = fill(stored, [[0, 0, COLS, ROWS]], (k) => isGlobal(k) || k === EMPTY);
    await commit(next);
  }

  // Shown after 5 s so a quick reconnect does not flash it. Backend link first: without it nothing is live.
  let offline = $state('');
  $effect(() => {
    const key = !app.serverConnected ? 'status.serverOffline' : app.haConfigured && !app.haConnected ? 'status.haOffline' : '';
    if (!key) {
      offline = '';
      return;
    }
    const id = setTimeout(() => (offline = key), 5000);
    return () => clearTimeout(id);
  });
</script>

<svelte:window onpointerdown={touched} onkeydown={touched} onclickcapture={swallow} />

{#snippet block(id: string)}
  <!-- Global widgets: the same widget pencil as every other widget, in their corner (edit mode, not arranging). -->
  {#if id === 'clock'}<div class="wbox"><ClockBlock />{#if titleEditable()}<TitleButton {id} float />{/if}</div>
  {:else if id === 'weather'}<div class="wbox"><WeatherCard />{#if titleEditable()}<TitleButton {id} float />{/if}</div>
  {:else if id === 'quote'}<div class="wbox"><QuoteCard />{#if titleEditable()}<TitleButton {id} float corner="br" />{/if}</div>
  {:else if id === 'alerts'}<div class="wbox"><AlertsBar />{#if titleEditable()}<TitleButton {id} float />{/if}</div>
  {:else if id === 'nav'}
    {#if pages.length > 1 || app.actor === 'ingress' || app.editing}
      <!-- One paper bar; the current page is the ink pill. Edit mode: a grip to reorder, the current tab opens its editor
           (pencil), "+" adds a page. -->
      <nav class="pages" style:--acts={2 + (app.editing ? Number(app.arranging) : Number(nvrReady()))} class:single={pages.length < 2 && !app.editing} aria-label={t('widget.pages')}
        use:sortable={{ enabled: app.editing, ids: pages.map((w) => w.id), onchange: (ids) => (tabOrder = ids), ondrop: saveTabs }}>
        {#each pages as w (w.id)}
          {@const on = w.id === current.id}
          <span class="tab" class:on data-sort-id={w.id}>
            {#if app.editing && pages.length > 1}
              <button type="button" class="grip" data-sort-handle aria-label={t('edit.drag', { name: w.title })}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d={mdiDragVertical} fill="currentColor" /></svg>
              </button>
            {/if}
            <button type="button" class="tabbtn" aria-current={on ? 'page' : undefined} onclick={() => tabClick(w)}
              use:longpress={app.editing || !wide ? null : () => ((chosen = w.id), setFull(true))}
              aria-label={app.editing && on ? t('pages.renameTab', { name: w.title }) : w.title}>
              <svg class="pi" viewBox="0 0 24 24" aria-hidden="true"><path d={pageIconPath(w.id)} fill="currentColor" /></svg>
              <span class="label">{w.title}</span>
              {#if app.editing && on}<svg class="ren" viewBox="0 0 24 24" aria-hidden="true"><path d={mdiPencilOutline} fill="currentColor" /></svg>{/if}
            </button>
          </span>
        {/each}
        {#if app.editing}
          <button type="button" class="addpage" onclick={() => (pageEdit = null)} aria-label={t('pages.new')}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d={mdiPlus} fill="currentColor" /></svg>
            <span class="label">{t('pages.add')}</span>
          </button>
        {/if}
        <!-- Phones: the page tabs swipe sideways; these actions stay pinned on the right (--k = slots from the edge). -->
        {#if nvrReady() && !app.editing}
          <button type="button" class="nav-admin first nav-nvr" style:--k={2} onclick={() => ((nvrCall = { camera: null, seq: nvrCall.seq + 1, button: false }), (nvrOpen = true))} aria-label={t('nvr.open')}>
            <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d={mdiCctv} fill="currentColor" /></svg>
          </button>
        {/if}
        {#if app.editing}
          <button type="button" class="nav-admin first" style:--k={app.arranging ? 2 : 1} class:arranging={app.arranging} aria-pressed={app.arranging} onclick={toggleArrange}
            aria-label={t('layout.arrange')}>
            <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d={mdiViewDashboardEditOutline} fill="currentColor" /></svg>
          </button>
        {:else}
          <button type="button" class="nav-admin first" style:--k={1} onclick={() => (adminOpen = true)} aria-label={t('nav.admin')}>
            <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d={mdiCogOutline} fill="currentColor" /></svg> <span class="label">{t('nav.admin')}</span>
          </button>
        {/if}
        <button type="button" class="nav-admin nav-edit" style:--k={app.editing && app.arranging ? 1 : 0} class:editing={app.editing} aria-pressed={app.editing} onclick={toggleEdit}
          aria-label={app.editing ? t('edit.done') : t('edit.start')}>
          <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z" />
            <path d="M13.5 6.5l4 4" />
          </svg>
        </button>
        {#if app.editing && app.arranging}
          <button type="button" class="nav-admin" style:--k={0} onclick={() => (adding = true)} aria-label={t('widgets.title')}>
            <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d={mdiViewGridPlusOutline} fill="currentColor" /></svg>
          </button>
        {/if}
      </nav>
    {/if}
  {:else if id === 'tools'}
    <div class="tools">
      <!-- In edit mode the settings button gives its place to "arrange" (no reason to open the settings while editing);
           the pencil ("done") stays next to it. -->
      {#if app.editing}
        <div class="tcell">
          <button type="button" class="tool" class:arranging={app.arranging} aria-pressed={app.arranging} onclick={toggleArrange}
            aria-label={t('layout.arrange')} title={t('layout.arrange')}>
            <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d={mdiViewDashboardEditOutline} fill="currentColor" /></svg>
          </button>
          <span class="tlabel" aria-hidden="true">{t('tools.arrange')}</span>
        </div>
      {:else}
        <div class="tcell">
          <button type="button" class="tool" onclick={() => (adminOpen = true)} aria-label={t('admin.open')}>
            <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="5" y="11" width="14" height="9" rx="2" />
              <path d="M8 11V8a4 4 0 0 1 8 0v3" />
            </svg>
          </button>
        </div>
      {/if}
      <!-- Edit mode: same colour as the lock when off, red (--danger) while editing is allowed. -->
      <div class="tcell">
        <button type="button" class="tool pen" class:editing={app.editing} aria-pressed={app.editing} onclick={toggleEdit}
          aria-label={app.editing ? t('edit.done') : t('edit.start')} title={app.editing ? t('edit.done') : t('edit.start')}>
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z" />
            <path d="M13.5 6.5l4 4" />
          </svg>
        </button>
        {#if app.editing}<span class="tlabel" aria-hidden="true">{t('edit.done')}</span>{/if}
      </div>
      <!-- Photo frame now: after the pencil (settings, edit, frame); any touch closes it again. Not in edit mode
           (the frame never shows while editing). -->
      {#if app.settings.frame_enabled && !app.editing}
        <div class="tcell">
          <button type="button" class="tool" onclick={() => (framing = true)} aria-label={t('frame.start')} title={t('frame.start')}>
            <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d={mdiImageMultipleOutline} fill="currentColor" /></svg>
          </button>
        </div>
      {/if}
      <!-- NVR: right after the photo frame; only when cameras are chosen, not in edit mode. -->
      {#if nvrReady() && !app.editing}
        <div class="tcell">
          <button type="button" class="tool" onclick={() => ((nvrCall = { camera: null, seq: nvrCall.seq + 1, button: false }), (nvrOpen = true))} aria-label={t('nvr.open')} title={t('nvr.open')}>
            <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d={mdiCctv} fill="currentColor" /></svg>
          </button>
        </div>
      {/if}
      {#if app.editing && app.arranging}
        <div class="tcell">
          <button type="button" class="tool" onclick={() => (adding = true)} aria-label={t('widgets.title')} title={t('widgets.title')}>
            <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d={mdiViewGridPlusOutline} fill="currentColor" /></svg>
          </button>
          {#if app.editing}<span class="tlabel" aria-hidden="true">{t('widgets.title')}</span>{/if}
        </div>
        <div class="tcell">
          <button type="button" class="tool" onclick={fillSpace} aria-label={t('layout.fillSpace')} title={t('layout.fillSpaceHint')}>
            <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d={mdiArrowExpandAll} fill="currentColor" /></svg>
          </button>
          <span class="tlabel" aria-hidden="true">{t('layout.fillShort')}</span>
        </div>
      {/if}
      <!-- Lost link: icon + words (never colour alone), so stale values are not mistaken for live ones. -->
      {#if offline}
        <p class="offline" role="status">
          <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M2 8.5a15 15 0 0 1 20 0" />
            <path d="M5.5 12a10 10 0 0 1 13 0" />
            <path d="M9 15.5a5 5 0 0 1 6 0" />
            <path d="M3 3l18 18" />
          </svg>
          <span>{t(offline)}</span>
        </p>
      {/if}
    </div>
  {:else if id === EMPTY}
    <div class="emptypage">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d={pageIconPath(current.id)} fill="currentColor" /></svg>
      <h2>{t('pages.empty', { name: current.title })}</h2>
      <p>{t('pages.emptyHint')}</p>
      <button type="button" class="fh-btn primary" onclick={addWidgetsHere}>{t('pages.addWidgets')}</button>
    </div>
  {:else if id.startsWith('home.')}<HomeExtras part={id.slice(5)} />
  {:else if id === 'family.members'}<Titled {id}><FamilyBoard {...props} part="members" /></Titled>
  {:else if id.startsWith('family.')}<FamilyBoard {...props} part={id.slice(7)} />
  {:else if id.startsWith('agenda.')}<Titled {id}><AgendaBoard {...props} part={id.slice(7)} /></Titled>
  {:else if id.startsWith('notes.')}<NotesBoard part={id.slice(6)} />
  {:else if id.startsWith('advent.')}<Titled {id}><AdventBoard part={id.slice(7)} /></Titled>
  {:else if id === 'photo'}<Titled {id}><PhotoWidget /></Titled>
  {:else if id.startsWith('plan:')}<Home {...props} part="plan" planId={Number(id.slice(5))} />
  {:else if id.startsWith('group:')}<Home {...props} part="group" groupId={Number(id.slice(6))} />
  {/if}
{/snippet}

{#if app.unpaired}
  <Pairing />
{:else if app.ready}
  <main class="stage" class:full={fsOn} class:mobile-next={pageMotion === 'next'} class:mobile-previous={pageMotion === 'previous'}
    class:mobile-swipe-next={pageMotion === 'swipe-next'} class:mobile-swipe-previous={pageMotion === 'swipe-previous'}
    use:swipe={{ enabled: !app.arranging && (pages.length > 1 || hasPlanOnPage), onswipe: swipePage, onvertical: hasPlanOnPage || verticalNavEnabled ? handleVertical : undefined }} use:longpress={pageHold}>
    <!-- One level-1 heading per screen: the page name (visually hidden; the tabs show it). -->
    <h1 class="sr-only">{current.title}</h1>
    {#if fsOn}
      <GridStage placed={fsGrid.placed} cols={fsGrid.cols} rows={fsGrid.rows} editing={false} names={blockName} cell={block} oncommit={commit}
        locked={(id) => id === EMPTY} />
    {:else}
      <GridStage {placed} editing={app.editing && app.arranging} names={blockName} cell={block} oncommit={commit} {canHide} onhide={hide}
        locked={(id) => id === EMPTY} />
    {/if}
  </main>
  {#if fsOn}
    <!-- Full screen: the way back (an X bottom right, like the NVR view's close), the pages (dots, also a tap path to each page) and active alerts. -->
    <button type="button" class="fsexit" onclick={() => setFull(false)} aria-label={t('full.exit')} title={t('full.exit')}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d={mdiClose} fill="currentColor" /></svg>
    </button>
    {#if pages.length > 1}
      <nav class="fsdots" aria-label={t('widget.pages')}>
        {#each pages as w (w.id)}
          <button type="button" class:on={w.id === current.id} aria-current={w.id === current.id ? 'page' : undefined} aria-label={w.title} onclick={() => (chosen = w.id)}><span></span></button>
        {/each}
      </nav>
    {/if}
    {#if ins.alerts.length}<div class="fsalerts"><AlertsBar /></div>{/if}
  {/if}
  {#if adminOpen}<AdminSheet onclose={() => (adminOpen = false)} />{/if}
  {#if dimId}<DimmerSheet entityId={dimId} onclose={() => (dimId = null)} />{/if}
  {#if parent}<ParentSheet want={parent} onclose={() => (parent = null)} />{/if}
  {#if evt !== undefined}<EventSheet event={evt} onclose={() => (evt = undefined)} />{/if}
  {#if cd !== undefined}<CountdownSheet item={cd} onclose={() => (cd = undefined)} />{/if}
  {#if editPin}<EditPinSheet onclose={pinClosed} />{/if}
  {#if adding && app.editing}<AddWidgetSheet page={current.id} onclose={() => (adding = false)} />{/if}
  {#if pageEdit !== undefined && app.editing}<PageSheet id={pageEdit} onclose={() => (pageEdit = undefined)} oncreated={pageCreated} />{/if}
  <Celebration />
  {#if framing}<PhotoFrame onclose={closeFrame} />{/if}
  {#if nvrOpen}<NvrView onclose={() => (nvrOpen = false)} call={nvrCall} />{/if}
  {#if morning}<GoodMorning onclose={closeMorning} />{/if}
  {#if kitchen.ringing}
    <div class="ring" role="alertdialog" aria-modal="true" aria-label={tn('clock.timerDone', kitchen.minutes)}>
      <p>⏰ {tn('clock.timerDone', kitchen.minutes)}</p>
      <button type="button" class="fh-btn primary" onclick={silence}>{t('alerts.ok')}</button>
    </div>
  {/if}
  <DeviceSheetHost />
  {#if app.pinAction}
    <EditPinSheet title={t('family.parentPin')} label={t('family.parentPin')} onok={app.pinAction} onclose={() => (app.pinAction = null)} />
  {/if}
  {#if moreInfo.id}{#key moreInfo.id}<EntityHistorySheet entityId={moreInfo.id} onclose={closeHistory} />{/key}{/if}
  {#if app.actor === 'direct'}<Keyboard />{/if}
  {#if dash.toast}<div class="toast" role="status">{t(dash.toast)}</div>{/if}
{/if}

<style>
  /* A global widget with its pencil in the corner. */
  .wbox {
    position: relative;
    height: 100%;
    min-height: 0;
  }
  /* Kitchen timer done: above everything except the keyboard, centered without translate. */
  .ring {
    position: fixed;
    inset: 0;
    z-index: var(--z-ring);
    margin: auto;
    width: fit-content;
    height: fit-content;
    display: flex;
    align-items: center;
    gap: 2rem;
    padding: 2rem 2.6rem;
    border-radius: var(--r-md);
    background: var(--hero);
    color: var(--on-hero);
    box-shadow: var(--shadow);
    font-size: var(--fs-xl);
    font-weight: 700;
  }
  .ring p {
    margin: 0;
  }
  .ring .fh-btn {
    background: var(--on-hero);
    color: var(--hero);
    border-color: var(--on-hero);
    min-height: var(--tap-lg);
    min-width: 8rem;
    font-size: var(--fs-lg);
  }
  .stage {
    min-height: 100vh;
  }
  /* Full screen: a strip at the bottom for the X and the page dots (nothing of the page lies under them). */
  .stage.full :global(.grid) {
    padding-bottom: calc(var(--tap) + 1.2rem);
  }
  /* Bottom right, the same round outlined X as the NVR view's close (its bar is at the bottom too). */
  .fsexit {
    position: fixed;
    bottom: 0.6rem;
    right: 1.8rem;
    z-index: var(--z-nav);
    width: var(--tap);
    height: var(--tap);
    display: grid;
    place-items: center;
    padding: 0.8rem;
    border: 0.12rem solid color-mix(in srgb, var(--ink) 35%, transparent);
    border-radius: 50%;
    background: transparent;
    color: var(--ink);
  }
  .fsexit svg {
    width: 100%;
    height: 100%;
  }
  .fsdots {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: var(--z-nav);
    display: flex;
    justify-content: center;
    pointer-events: none;
  }
  .fsdots button {
    width: var(--tap);
    height: calc(var(--tap) + 1.2rem);
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    background: none;
    pointer-events: auto;
  }
  .fsdots span {
    width: 1rem;
    height: 1rem;
    border-radius: 50%;
    background: color-mix(in srgb, var(--ink) 25%, transparent);
  }
  .fsdots .on span {
    width: 2.4rem;
    border-radius: var(--r-sm);
    background: var(--ink);
  }
  .fsalerts {
    position: fixed;
    left: 50%;
    bottom: calc(var(--tap) + 1.6rem);
    z-index: var(--z-nav);
    width: 44rem;
    margin-left: -22rem; /* whole rem: no fractional translate (blurry text) */
    max-height: 12rem;
    overflow: auto;
  }
  /* Page tabs: one paper bar, monochrome icons, the current page is the ink pill.
     Fills the nav block's height (one grid row ~3.7rem) up to 5rem; many pages swipe sideways. */
  .pages {
    height: 100%;
    max-height: 5rem;
    width: fit-content;
    max-width: 100%;
    display: flex;
    align-items: stretch;
    gap: 0.3rem;
    padding: 0.3rem;
    border-radius: var(--r-lg);
    background: var(--paper);
    box-shadow: var(--shadow-sm);
    overflow-x: auto;
  }
  .tab {
    flex: none;
    display: flex;
    align-items: stretch;
    border-radius: var(--r-lg);
    color: var(--ink-soft);
  }
  .tab.on {
    background: var(--ink);
    color: var(--paper);
  }
  .tabbtn,
  .addpage {
    min-height: var(--tap-sm);
    display: inline-flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0 1.3rem;
    border: 0;
    border-radius: var(--r-lg);
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: var(--fs-sm);
    font-weight: 700;
    white-space: nowrap;
  }
  .tab:not(.on) .tabbtn {
    color: var(--ink);
  }
  .tabbtn svg,
  .addpage svg {
    width: 1.6rem;
    height: 1.6rem;
    flex: none;
  }
  .tab:not(.on) .pi {
    color: var(--ink-soft);
  }
  .tabbtn .ren {
    width: 1.3rem;
    height: 1.3rem;
    opacity: 0.8;
  }
  /* Edit mode: a slim grip inside the pill (2.8rem wide = 45 px) instead of a separate box. */
  .grip {
    width: var(--tap-sm);
    margin-right: -0.9rem;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 2.2rem 0 0 2.2rem;
    background: transparent;
    color: inherit;
    opacity: 0.7;
    touch-action: none;
    cursor: grab;
  }
  .grip svg {
    width: 1.5rem;
    height: 1.5rem;
  }
  .addpage {
    flex: none;
    border: 0.12rem dashed var(--rule);
    color: var(--ink);
  }
  .nav-admin {
    display: none;
  }
  /* A new, empty page: what to do next, in the middle of its area. */
  .emptypage {
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.8rem;
    text-align: center;
    color: var(--ink-soft);
  }
  .emptypage svg {
    width: 5rem;
    height: 5rem;
  }
  .emptypage h2 {
    margin: 0;
    color: var(--ink);
    font-family: var(--font-serif);
    font-style: italic;
    font-weight: 400;
    font-size: var(--fs-xl);
  }
  .emptypage p {
    margin: 0 0 0.6rem;
    max-width: 36rem;
    font-size: var(--fs-sm);
  }
  .pages.single .tab {
    display: none;
  }
  @media (min-width: 768px) and (min-height: 501px), (min-width: 768px) and (pointer: fine) {
    .pages.single {
      display: none;
    }
  }

  /* Phones through Ingress (< 768 px): blocks one under the other (GridStage), bottom navigation. */
  @media (max-width: 767px), (pointer: coarse) and (max-height: 500px) {
    .stage.mobile-next :global(.blk:not([data-block='nav'], [data-block='tools'])) {
      animation: section-next 260ms ease-out both;
    }
    .stage.mobile-previous :global(.blk:not([data-block='nav'], [data-block='tools'])) {
      animation: section-previous 260ms ease-out both;
    }
    @keyframes section-next {
      from { opacity: 0.55; transform: translateY(1.2rem); }
      to { opacity: 1; transform: translateY(0); }
    }
    @keyframes section-previous {
      from { opacity: 0.55; transform: translateY(-1.2rem); }
      to { opacity: 1; transform: translateY(0); }
    }
    .stage {
      touch-action: pan-y pinch-zoom;
    }
    .stage.mobile-swipe-next :global(.blk:not([data-block='nav'], [data-block='tools'])) {
      animation: section-swipe-next 200ms ease-out both;
    }
    .stage.mobile-swipe-previous :global(.blk:not([data-block='nav'], [data-block='tools'])) {
      animation: section-swipe-previous 200ms ease-out both;
    }
    @keyframes section-swipe-next {
      from { opacity: 0.65; transform: translateX(1.6rem); }
      to { opacity: 1; transform: translateX(0); }
    }
    @keyframes section-swipe-previous {
      from { opacity: 0.65; transform: translateX(-1.6rem); }
      to { opacity: 1; transform: translateX(0); }
    }
    .tools .tcell {
      display: none;
    }
    .pages {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: var(--z-nav);
      width: auto;
      height: auto;
      max-height: none;
      justify-content: space-around;
      gap: 0.2rem;
      padding: 0.5rem max(0.4rem, env(safe-area-inset-right)) calc(0.5rem + env(safe-area-inset-bottom)) max(0.4rem, env(safe-area-inset-left));
      border-radius: 0;
      box-shadow: var(--shadow);
      touch-action: pan-x pinch-zoom;
    }
    /* Phone navigation uses icons only; each tab keeps its title as an accessible name. */
    .pages {
      overflow-x: auto;
      scroll-padding-right: calc(var(--acts, 2) * (var(--tap) + var(--sp-1)));
      justify-content: flex-start;
      gap: var(--sp-1);
    }
    /* Home Assistant owns the device safe area outside its Ingress iframe. */
    :global(html[data-embedded='true']) .pages {
      padding-bottom: 0.5rem;
    }
    .tab {
      flex: 1 1 var(--tap-sm);
      min-width: var(--tap-sm);
      max-width: 6rem;
      border-radius: var(--r-sm);
    }
    .tabbtn,
    .addpage,
    .pages .nav-admin {
      flex: 1;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.1rem;
      width: 100%;
      min-width: var(--tap-sm);
      min-height: var(--tap-md);
      padding: 0.2rem 0.4rem;
      border: 0;
      border-radius: var(--r-sm);
      background: transparent;
      color: var(--ink);
      font: inherit;
      font-size: var(--fs-xs);
      font-weight: 700;
    }
    .tabbtn .label,
    .addpage .label,
    .nav-admin .label {
      display: none;
    }
    /* The current page keeps the pill's paper-on-ink text (works in every palette). */
    .tab.on .tabbtn {
      color: var(--paper);
    }
    .label {
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tabbtn .ren,
    .grip {
      display: none;
    }
    .nav-admin {
      display: flex;
    }
    .pages .nav-admin {
      position: sticky;
      right: calc(var(--k, 0) * (var(--tap) + var(--sp-1)));
      flex: 0 0 var(--tap);
      z-index: 1;
      background: var(--paper);
    }
    /* (after the shared button rule above so these win) */
    .pages .nav-admin.first {
      margin-left: auto;
    }
    .pages .nav-nvr + .nav-admin.first {
      margin-left: 0;
    }
  }
  /* Centered with margin auto, never translate(-50%): half-pixel text is blurry. */
  .toast {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 2rem;
    z-index: var(--z-toast);
    width: fit-content;
    margin: 0 auto;
    padding: 1rem 1.8rem;
    border-radius: var(--r-md);
    background: var(--ink);
    color: var(--paper);
    font-weight: 600;
    font-size: var(--fs-sm);
  }
  .tools {
    /* min-height (not height): content that does not fit grows downwards, where the block's fit (lib/fit.ts) sees it;
       aligned to the bottom it would overflow upwards, unseen, and cut the buttons. */
    min-height: 100%;
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    align-content: flex-end;
    gap: 0.6rem;
  }
  .offline {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0 0 0 0.4rem;
    color: var(--danger);
    font-size: var(--fs-sm);
    font-weight: 700;
  }
  /* Edit mode: a short word under every tool so the icons are learnable; the full text stays
     in the aria-label (the word is aria-hidden). */
  .tcell {
    width: var(--tap-lg);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.25rem;
  }
  .tlabel {
    max-width: 6rem;
    font-size: var(--fs-xs);
    font-weight: 600;
    line-height: 1;
    color: var(--ink-soft);
    white-space: nowrap;
  }
  /* Settings and edit: a visible round button (paper on the wall) so they can be found from across the room. */
  .tool {
    width: var(--tap-lg);
    height: var(--tap-lg);
    display: grid;
    place-items: center;
    border: 0.12rem solid var(--rule);
    border-radius: 50%;
    background: var(--paper);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }
  .tool.editing {
    border-color: var(--danger);
    background: var(--danger);
    color: var(--paper);
  }
  .nav-edit.editing {
    color: var(--danger);
  }
  /* Arrange on: ink filled (red belongs to edit mode itself). */
  .tool.arranging {
    border-color: var(--ink);
    background: var(--ink);
    color: var(--paper);
  }
  .nav-admin.arranging {
    color: var(--ink);
    background: var(--wall);
  }
</style>
