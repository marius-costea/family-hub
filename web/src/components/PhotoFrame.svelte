<script lang="ts">
  // Ambient mode: photos (rendered by the server), clock, date, alerts marked "show on frame" and what the
  // family chose to see beside the clock (`frame_items`). A touch shows a band for 3 s (back to the dashboard / previous / next photo);
  // a second touch outside it closes the frame. Swiping left / right steps to the next / previous photo.
  // Burn-in: the overlay shifts a few pixels every minute. Night window: dimmed.
  // COMPLIANCE: photos arrive as opaque ids (no file names); nothing is stored in the browser (history lives only in memory while open).
  import { onDestroy, onMount } from 'svelte';
  import { api } from '../lib/api';
  import { dash, displayName } from '../lib/dashboard.svelte';
  import { entityText } from '../lib/entity-text';
  import { ag } from '../lib/agenda.svelte';
  import { kitchen, left } from '../lib/timer.svelte';
  import { todayDoor } from '../lib/advent.svelte';
  import { clockParts, dateLabel, formatNumber, t, weekdayLabel } from '../lib/i18n.svelte';
  import { ins } from '../lib/insights.svelte';
  import { inNight } from '../lib/night';
  import { app, moduleOn } from '../lib/store.svelte';
  import { swipe } from '../lib/swipe';

  let { onclose }: { onclose: () => void } = $props();
  type Slide = { id: string; layout: string; years_ago?: number };
  type Shown = { url: string; yearsAgo: number | null };
  // Stay under the server's 12-slide cache so stepping back hits live rendered slides.
  const HISTORY_MAX = 8;

  let yearsAgo = $state<number | null>(null);
  let band = $state(false);
  let bandTimer: ReturnType<typeof setTimeout> | null = null;
  let swallowUntil = 0;
  let history: Shown[] = [];
  let historyIndex = $state(-1);
  const canPrev = $derived(historyIndex > 0);
  let seq = 0;

  function showBand(): void {
    band = true;
    if (bandTimer) clearTimeout(bandTimer);
    bandTimer = setTimeout(() => (band = false), 3000);
  }
  function tap(e: MouseEvent): void {
    if (Date.now() < swallowUntil) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if ((e.target as Element).closest('.band')) return;
    e.stopPropagation();
    if (band) onclose();
    else showBand();
  }
  function onSwipe(dir: -1 | 1): void {
    swallowUntil = Date.now() + 250;
    if (band) showBand();
    if (dir === 1) void nextPhoto();
    else void prevPhoto();
  }
  function schedule(): void {
    if (timer) clearTimeout(timer);
    if (alive) timer = setTimeout(() => void nextPhoto(), Math.max(10, app.settings.frame_interval_s) * 1000);
  }
  function preload(url: string): Promise<boolean> {
    return new Promise((done) => {
      const im = new Image();
      im.onload = () => done(true);
      im.onerror = () => done(false);
      im.src = url; // preload, then swap layers so the change is a crossfade
    });
  }
  function display(slide: Shown): void {
    const back = 1 - front;
    layers[back] = slide.url;
    front = back;
    yearsAgo = slide.yearsAgo;
  }
  function nextPhoto(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = null;
    if (historyIndex < history.length - 1) {
      const targetIndex = historyIndex + 1;
      const slide = history[targetIndex]!;
      const mine = ++seq;
      return preload(slide.url).then((ok) => {
        if (!alive || mine !== seq) return;
        if (!ok) {
          // Gone from the server's cache: forget the slides ahead, or the same one would be retried forever.
          history.length = targetIndex;
          return advance();
        }
        historyIndex = targetIndex;
        display(slide);
        schedule();
      });
    }
    return advance();
  }
  async function prevPhoto(): Promise<void> {
    if (historyIndex <= 0) return;
    if (timer) clearTimeout(timer);
    timer = null;
    const targetIndex = historyIndex - 1;
    const slide = history[targetIndex]!;
    const mine = ++seq;
    const ok = await preload(slide.url);
    if (!alive || mine !== seq) return;
    if (ok) {
      historyIndex = targetIndex;
      display(slide);
    } else {
      history.splice(0, historyIndex); // gone from the server's cache, and so is everything older
      historyIndex = 0;
    }
    schedule();
  }
  function nextFromBand(): void {
    showBand();
    void nextPhoto();
  }
  function prevFromBand(): void {
    showBand();
    void prevPhoto();
  }

  let layers = $state<[string | null, string | null]>([null, null]);
  let front = $state(0);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let alive = true;

  async function advance(): Promise<void> {
    const mine = ++seq;
    try {
      const r = await api<{ slide: Slide | null }>('/frame/next');
      if (r.slide && alive && mine === seq) {
        const shown: Shown = { url: `./api/frame/image/${r.slide.id}`, yearsAgo: r.slide.years_ago ?? null };
        const ok = await preload(shown.url);
        if (!alive || mine !== seq) return;
        if (ok) {
          history.push(shown);
          if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
          historyIndex = history.length - 1;
          display(shown);
        }
      }
    } catch {
      /* keep the current photo */
    }
    if (alive && mine === seq) schedule();
  }
  onMount(() => void advance());
  onDestroy(() => {
    alive = false;
    if (timer) clearTimeout(timer);
    if (bandTimer) clearTimeout(bandTimer);
  });

  const SHIFTS = [[0, 0], [8, 5], [-8, 5], [-8, -5], [8, -5]] as const;
  const shift = $derived(SHIFTS[app.now.getMinutes() % SHIFTS.length]!);
  const clock = $derived(clockParts(app.now));
  const night = $derived(app.settings.night_dim && inNight(app.now));
  // Modules turned off leave nothing on the frame either: charts = Home, notes and shopping = Notes, events = Agenda.
  const show = (item: string): boolean => app.settings.frame_items.includes(item);
  const tiles = $derived(show('charts') && moduleOn('home') ? ins.tiles.slice(0, 4) : []);
  const alerts = $derived(ins.alerts.filter((a) => a.show_on_frame).slice(0, 2));
  const pinned = $derived(show('pinned') && moduleOn('notes') ? (ag.agenda?.pinned ?? []).slice(0, 3) : []);
  const next = $derived.by(() => {
    const n = show('event') && moduleOn('agenda') ? ag.agenda?.next : null;
    if (!n) return null;
    if (n.kind === 'countdown') return n.countdown.title;
    const e = n.event;
    const when = new Date(e.all_day ? `${e.start}T12:00:00` : e.start);
    const time = e.all_day ? '' : ` ${clockParts(when).time}`;
    return `${weekdayLabel(when)}${time} · ${e.summary}`;
  });
  const shopping = $derived(show('shopping') && moduleOn('notes') ? ag.notes.filter((n) => n.kind === 'shopping' && !n.done).length : 0);
  const values = $derived(
    app.settings.frame_items.flatMap((item) => {
      const b = item.startsWith('b:') ? dash.bindings.find((x) => x.id === Number(item.slice(2))) : undefined;
      return b ? [{ id: b.id, name: displayName(b), value: entityText(dash.entities[b.entity_id]) }] : [];
    }),
  );
  const w = $derived(show('weather') && app.weather?.available ? app.weather : null);
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="frame" class:night onpointerdown={(e) => e.stopPropagation()} onclick={tap} onkeydown={(e) => e.key === 'Escape' && onclose()} use:swipe={{ enabled: true, onswipe: onSwipe }} role="presentation">
  {#each layers as src, i}
    {#if src}<img {src} alt="" class:show={i === front} />{/if}
  {/each}
  <div class="overlay" style:transform="translate({shift[0]}px, {shift[1]}px)">
    <div class="time">
      <strong>{clock.time}</strong>{#if clock.period}<span>{clock.period}</span>{/if}
      <p>{weekdayLabel(app.now)}, {dateLabel(app.now)}{#if w && w.temperature != null}<span class="temp">{formatNumber(w.temperature, 0)}°</span>{/if}</p>
    </div>
    <div class="side">
      <!-- Kitchen timer: small, so the time left can be read from across the room without waking the wall. -->
      {#if kitchen.endsAt}<p class="chip timer" role="timer" aria-label={t('clock.timerLeft', { t: left() })}>⏲ {left()}</p>{/if}
      {#each alerts as a (a.id)}<p class="chip alert">{a.severity === 'critical' ? '🛑' : a.severity === 'warning' ? '⚠️' : 'ℹ️'} {a.message}</p>{/each}
      {#each pinned as n, i (i)}<p class="chip pin">📌 {n.text}</p>{/each}
      {#if next}<p class="chip">📅 {next}</p>{/if}
      {#if shopping}<p class="chip">🛒 {t('frame.shopping', { n: shopping })}</p>{/if}
      {#if values.length}
        <p class="chip tiles">
          {#each values as v (v.id)}<span>{v.name} <b>{v.value}</b></span>{/each}
        </p>
      {/if}
      <!-- Advent: today's door is still closed somewhere. -->
      {#if show('advent') && todayDoor() !== null}<p class="chip">🎁 {t('advent.todayDoor', { n: todayDoor() ?? 0 })}</p>{/if}
      {#if tiles.length}
        <p class="chip tiles">
          {#each tiles as tl (tl.id)}<span>{tl.name} <b>{tl.value === null ? '–' : formatNumber(tl.value)}{tl.unit ? `\u00a0${tl.unit}` : ''}</b></span>{/each}
        </p>
      {/if}
    </div>
  </div>
  {#if yearsAgo}<p class="ago">{t(yearsAgo === 1 ? 'frame.yearAgo' : 'frame.yearsAgo', { n: yearsAgo })}</p>{/if}
  {#if night}<div class="dim" aria-hidden="true"></div>{/if}
  {#if band}
    <div class="band" role="toolbar" aria-label={t('frame.band')}>
      <button type="button" class="fh-btn primary" onclick={onclose}>{t('frame.back')}</button>
      <button type="button" class="fh-btn" disabled={!canPrev} onclick={prevFromBand}>{t('frame.prev')}</button>
      <button type="button" class="fh-btn" onclick={nextFromBand}>{t('frame.next')}</button>
    </div>
  {/if}
  <p class="sr">{t('frame.touch')}</p>
</div>

<style>
  .band {
    position: absolute;
    inset: 0 0 auto 0;
    z-index: 3;
    display: flex;
    justify-content: center;
    gap: 1.6rem;
    padding: 2rem;
    background: color-mix(in srgb, var(--hero) 75%, transparent);
    cursor: default;
  }
  .band .fh-btn {
    min-height: var(--tap-lg);
    padding: 0 2.4rem;
    font-size: var(--fs-md);
    background: transparent;
    border: 0.14rem solid var(--on-hero);
    color: var(--on-hero);
  }
  .band .fh-btn.primary {
    background: var(--on-hero);
    color: var(--hero);
  }
  .band .fh-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .ago {
    position: absolute;
    top: 2.4rem;
    left: 3rem;
    margin: 0;
    padding: 0.5rem 1.2rem;
    border-radius: var(--r-md);
    background: color-mix(in srgb, var(--hero) 60%, transparent);
    font-family: var(--font-serif);
    font-style: italic;
    font-size: var(--fs-xl);
  }
  .frame {
    position: fixed;
    inset: 0;
    z-index: var(--z-frame);
    background: var(--hero);
    color: var(--on-hero);
    overflow: hidden;
    cursor: none;
    touch-action: pan-y pinch-zoom;
  }
  img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: opacity 1.6s ease;
  }
  img.show {
    opacity: 1;
  }
  @media (prefers-reduced-motion: reduce) {
    img {
      transition: none;
    }
  }
  .overlay {
    position: absolute;
    inset: auto 3rem 2.6rem 3rem;
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 3rem;
    text-shadow: 0 0.1rem 0.8rem var(--frame-shadow);
  }
  .time strong {
    font-family: var(--font-display);
    font-size: 9rem;
    font-weight: 600;
    line-height: 0.9;
  }
  .time span {
    margin-left: 0.6rem;
    font-family: var(--font-display);
    font-size: var(--fs-xl);
  }
  .time p {
    margin: 0.4rem 0 0;
    font-family: var(--font-serif);
    font-style: italic;
    font-size: var(--fs-xl);
  }
  .side {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 0.6rem;
    max-width: 44rem;
    min-width: 0;
  }
  .chip {
    margin: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
    padding: 0.6rem 1.1rem;
    border-radius: var(--r-md);
    background: var(--frame-chip);
    font-size: var(--fs-md);
    font-weight: 600;
    text-shadow: none;
  }
  .chip.pin {
    white-space: pre-line;
  }
  .chip.timer {
    font-variant-numeric: tabular-nums;
  }
  .chip.alert {
    font-weight: 800;
  }
  .tiles {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.4rem 1.4rem;
  }
  /* A value never breaks from its unit ("21,4" / "°C"). */
  .tiles b {
    white-space: nowrap;
  }
  /* Spacing instead of a " · " separator: the italic serif pulls the dot into the last letter. */
  .temp {
    margin-left: 1.2rem;
  }
  /* Phone held upright: the clock and the chips stack, so a note has the whole width. */
  @media (max-aspect-ratio: 1/1) {
    .overlay {
      inset: auto 1.2rem calc(1.6rem + env(safe-area-inset-bottom)) 1.2rem;
      flex-direction: column;
      align-items: stretch;
      gap: 1.2rem;
      max-height: 70%;
      overflow: hidden;
    }
    .side {
      align-items: flex-start;
      max-width: 100%;
    }
    .tiles {
      justify-content: flex-start;
    }
    .time strong {
      font-size: 7rem;
    }
    .band {
      padding: calc(1.2rem + env(safe-area-inset-top)) 1.2rem 1.2rem;
      gap: 1rem;
    }
    .band .fh-btn {
      flex: 1;
      padding: 0 1rem;
    }
  }
  .dim {
    position: absolute;
    inset: 0;
    background: var(--frame-dim);
    pointer-events: none;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
</style>
