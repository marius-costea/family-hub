<script lang="ts">
  import TitleButton from './TitleButton.svelte';
  import { titleEditable, titleOf } from '../lib/titles.svelte';
  // One floor plan with its devices and values placed like in HA's picture-elements card (x/y % of the
  // image, centered on the point). Edit mode: drag an item to move it, tap it to edit, "+" adds one.
  import { api } from '../lib/api';
  import { dash, isActive, loadDashboard, tapToggle, type Plan, type PlanItem, type PlanRoom } from '../lib/dashboard.svelte';
  import RoomLightsSheet from './RoomLightsSheet.svelte';
  import RoomSheet from './RoomSheet.svelte';
  import { entityText, hvacIcon } from '../lib/entity-text';
  import { t } from '../lib/i18n.svelte';
  import { app } from '../lib/store.svelte';
  import MdiIcon from './MdiIcon.svelte';
  import { longpress } from '../lib/longpress';
  import { SHEET_KINDS } from '../lib/devicesheet.svelte';
  import { hasHistory, holdFor, openHistory } from '../lib/moreinfo.svelte';
  import { mdiFullscreen, mdiViewGridOutline } from '@mdi/js';

  // full = shown inside PlanFull (whole screen): no title row, no expand button, no edit mode.
  let { plan, onmore, onitem, full = false, onexpand, onflip }: {
    plan: Plan; onmore: (entityId: string) => void; onitem: (plan: Plan, item: PlanItem | null) => void; full?: boolean; onexpand?: () => void; onflip?: () => void;
  } = $props();

  let ar = $state(4 / 3);
  let stage = $state<HTMLElement>();
  let drag = $state<{ id: number; x: number; y: number } | null>(null);

  const pos = (i: PlanItem): { x: number; y: number } => (drag?.id === i.id ? drag : i);
  const label = (i: PlanItem): string => {
    const e = dash.entities[i.entity_id];
    return `${e?.name ?? i.entity_id}: ${entityText(e, i.attribute)}`;
  };

  function tap(i: PlanItem): void {
    // No tap action (a value, a sensor): the tap shows its history, like a long press on any item.
    if (i.tap === 'none') return void (hasHistory(i.entity_id) && openHistory(i.entity_id));
    if (i.tap === 'toggle' && !tapToggle(i.entity_id)) return;
    if (i.tap === 'more') onmore(i.entity_id);
  }

  // Edit mode: pointer drag on the item itself (no separate handle: items are small and a tap without
  // movement still opens the editor).
  function down(ev: PointerEvent, i: PlanItem): void {
    if (!app.editing || ev.button > 0 || !stage) return;
    ev.preventDefault();
    const r = stage.getBoundingClientRect();
    const sx = ev.clientX;
    const sy = ev.clientY;
    let moved = false;
    const at = (e: PointerEvent) => ({
      x: Math.round(Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100)) * 100) / 100,
      y: Math.round(Math.min(100, Math.max(0, ((e.clientY - r.top) / r.height) * 100)) * 100) / 100,
    });
    const move = (e: PointerEvent): void => {
      if (e.pointerId !== ev.pointerId) return;
      if (!moved && Math.hypot(e.clientX - sx, e.clientY - sy) < 8) return;
      moved = true;
      drag = { id: i.id, ...at(e) };
    };
    const up = async (e: PointerEvent): Promise<void> => {
      if (e.pointerId !== ev.pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (!moved || e.type === 'pointercancel') {
        drag = null;
        if (!moved) onitem(plan, i);
        return;
      }
      const p = at(e);
      try {
        await api(`/admin/plans/${plan.id}/items/${i.id}`, { method: 'PATCH', body: p });
        i.x = p.x;
        i.y = p.y;
      } catch {
        await loadDashboard();
      } finally {
        drag = null;
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }
  // Rooms: temperature / humidity inside; a tap asks to turn off the lights placed inside the rectangle
  // (only plan icons with a tap action, i.e. what the wall may already switch one by one).
  let roomEdit = $state<PlanRoom | 'new' | null>(null);
  let roomAsk = $state<PlanRoom | null>(null);
  const inside = (r: PlanRoom, i: PlanItem): boolean => i.x >= r.x && i.x <= r.x + r.w && i.y >= r.y && i.y <= r.y + r.h;
  const roomLights = (r: PlanRoom): string[] => [
    ...new Set(plan.items.filter((i) => i.tap !== 'none' && i.entity_id.startsWith('light.') && inside(r, i)).map((i) => i.entity_id)),
  ];
  const roomValues = (r: PlanRoom): string => [r.temp_entity, r.hum_entity]
    .map((id) => (id ? dash.entities[id] : undefined))
    .filter((e) => e && e.state !== 'unavailable' && e.state !== 'unknown')
    .map((e) => entityText(e))
    .join(' · ');
  function roomTap(r: PlanRoom): void {
    if (app.editing && !full) roomEdit = r;
    else roomAsk = r;
  }
  // Motion / door / window sensors pulse while on (reduced motion: a steady ring instead).
  const PULSE = ['motion', 'occupancy', 'presence', 'door', 'window', 'opening', 'garage_door'];
  const pulses = (i: PlanItem): boolean => {
    const e = dash.entities[i.entity_id];
    if (e?.kind === 'vacuum') return e.state === 'cleaning' || e.state === 'returning'; // the robot is on its way
    return e?.kind === 'binary_sensor' && e.state === 'on' && PULSE.includes(e.device_class ?? '');
  };
  // Long press (as in HA): the history; on a robot vacuum or a player with a tap action, its
  // sheet (details, commands, map). Never only by long press: a vacuum's tap opens the same sheet.
  const holdItem = (i: PlanItem): (() => void) | null => {
    const kind = dash.entities[i.entity_id]?.kind ?? '';
    if (!app.editing && i.tap !== 'none' && SHEET_KINDS.includes(kind)) return () => onmore(i.entity_id);
    return holdFor(i.entity_id);
  };
  // Block title: the plan's name, another name chosen in edit mode, or hidden (setting block_titles).
  const pt = $derived(titleOf(`plan:${plan.id}`));
  // Icons and values follow the plan's size (a small plan block = small icons). Full size from a
  // 45rem-wide plan up; never below half (CSS zoom on each item, so it stays centred on its point).
  let stageW = $state(0);
  const rootPx = (): number => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const pz = $derived(stageW ? Math.max(0.5, Math.min(1, stageW / (45 * rootPx()))) : 1);
</script>

<!-- Each plan is its own block on the free grid (moved/resized by the grid handles, not here). -->
<figure class="cell" class:editing={app.editing && !full} class:full class:titled={!full && (pt.show || titleEditable())}>
  {#if !full && onflip && !app.editing}
    <button type="button" class="expand flip" class:beside={!!onexpand} onclick={onflip}
      aria-label={t('plans.showRooms', { name: pt.name ?? plan.name })} title={t('plans.showRooms', { name: pt.name ?? plan.name })}>
      <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d={mdiViewGridOutline} fill="currentColor" /></svg>
    </button>
  {/if}
  {#if !full && onexpand && !app.editing}
    <!-- One level on the whole screen (devices still work there). -->
    <button type="button" class="expand" onclick={onexpand} aria-label={t('plans.fullscreen', { name: pt.name ?? plan.name })} title={t('plans.fullscreen', { name: pt.name ?? plan.name })}>
      <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d={mdiFullscreen} fill="currentColor" /></svg>
    </button>
  {/if}
  {#if !full && (pt.show || titleEditable())}
    <figcaption class:has-one={!app.editing && (!!onflip !== !!onexpand)} class:has-two={!app.editing && !!onflip && !!onexpand}>
      <span class="block-title" class:name-off={!pt.show}>{pt.name ?? plan.name}</span>
      {#if titleEditable()}<TitleButton id={`plan:${plan.id}`} />{/if}
    </figcaption>
  {/if}
  <div class="box">
  <div class="stage" bind:this={stage} bind:clientWidth={stageW} style:--ar={ar}>
    <img
      src={plan.image}
      alt={t('plans.imageAlt', { name: plan.name })}
      draggable="false"
      onload={(e) => {
        const img = e.currentTarget as HTMLImageElement;
        if (img.naturalWidth && img.naturalHeight) ar = img.naturalWidth / img.naturalHeight;
      }}
    />
    {#each plan.rooms ?? [] as r (r.id)}
      {@const v = roomValues(r)}
      <button type="button" class="room" style:left="{r.x}%" style:top="{r.y}%" style:width="{r.w}%" style:height="{r.h}%"
        aria-label={app.editing && !full ? t('plans.editRoomNamed', { name: r.name }) : `${t('plans.roomLightsFor', { name: r.name })}${v ? `, ${v}` : ''}`}
        onclick={() => roomTap(r)} use:longpress={holdFor(r.temp_entity ?? r.hum_entity)}>
        <span class="rlabel" style:zoom={pz === 1 ? null : pz}><span class="rname">{r.name}</span>{#if v}<span class="rval">{v}</span>{/if}</span>
      </button>
    {/each}
    {#each plan.items as i (i.id)}
      {@const e = dash.entities[i.entity_id]}
      {@const p = pos(i)}
      <div class="anchor" style:left="{p.x}%" style:top="{p.y}%">
        {#if app.editing || i.tap !== 'none' || hasHistory(i.entity_id)}
          <button
            type="button"
            class="item {i.kind} {i.style}"
            class:on={i.kind === 'icon' && isActive(e)}
            class:na={!e || e.state === 'unavailable'}
            class:pulse={pulses(i)}
            class:dragging={drag?.id === i.id}
            style:rotate="{i.rotate}deg"
            style:zoom={pz === 1 ? null : pz}
            aria-label={label(i)}
            data-noswipe={app.editing ? '' : undefined}
            onpointerdown={(ev) => down(ev, i)}
            onclick={() => !app.editing && tap(i)}
            use:longpress={holdItem(i)}
          >
            {#if i.kind === 'icon'}<MdiIcon icon={i.icon} entity={e} entityId={i.entity_id} size="1.9rem" />{:else if hvacIcon(e, i.attribute)}<span class="hvac" class:idle={hvacIcon(e, i.attribute) === 'thermostat'}><MdiIcon icon={hvacIcon(e, i.attribute)} size="1.7rem" /></span>{:else}{entityText(e, i.attribute)}{/if}
          </button>
        {:else}
          <span class="item {i.kind} {i.style}" class:on={i.kind === 'icon' && isActive(e)} class:pulse={pulses(i)} style:rotate="{i.rotate}deg" style:zoom={pz === 1 ? null : pz} role="img" aria-label={label(i)}>
            {#if i.kind === 'icon'}<MdiIcon icon={i.icon} entity={e} entityId={i.entity_id} size="1.9rem" />{:else if hvacIcon(e, i.attribute)}<span class="hvac" class:idle={hvacIcon(e, i.attribute) === 'thermostat'}><MdiIcon icon={hvacIcon(e, i.attribute)} size="1.7rem" /></span>{:else}{entityText(e, i.attribute)}{/if}
          </span>
        {/if}
      </div>
    {/each}
  </div>
  </div>
  {#if app.editing && !full}
    <button type="button" class="add" onclick={() => onitem(plan, null)} aria-label={t('plans.addItem', { name: plan.name })}>
      <MdiIcon icon="mdi:plus" size="2rem" />
    </button>
    {#if (plan.rooms?.length ?? 0) < 20}
      <button type="button" class="add addroom" onclick={() => (roomEdit = 'new')} aria-label={t('plans.addRoomTo', { name: plan.name })} title={t('plans.addRoom')}>
        <MdiIcon icon="mdi:floor-plan" size="2rem" />
      </button>
    {/if}
  {/if}
  {#if roomEdit}<RoomSheet {plan} room={roomEdit === 'new' ? null : roomEdit} onclose={() => (roomEdit = null)} />{/if}
  {#if roomAsk}<RoomLightsSheet name={roomAsk.name} lights={roomLights(roomAsk)} onclose={() => (roomAsk = null)} />{/if}
</figure>

<style>
  .cell.full {
    grid-template-rows: minmax(0, 1fr);
  }
  .full .box {
    place-items: center;
  }
  .expand {
    position: absolute;
    top: 0;
    right: 0;
    z-index: 2;
    width: var(--tap);
    height: var(--tap);
    display: grid;
    place-items: center;
    padding: 0;
    border: 0.12rem solid var(--rule);
    border-radius: 50%;
    background: var(--paper);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }
  .expand.flip.beside {
    right: calc(var(--tap) + 0.6rem);
  }
  .cell {
    position: relative;
    height: 100%;
    margin: 0;
    min-width: 0;
    min-height: 0;
    display: grid;
    /* One row for the plan; a title row above it only when the title is shown (in an auto row the plan, a size
       container, would collapse to nothing). */
    grid-template-rows: minmax(0, 1fr);
    gap: 0.6rem;
  }
  .cell.titled {
    grid-template-rows: auto minmax(0, 1fr);
  }
  figcaption {
    min-height: var(--tap);
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }
  figcaption.has-one {
    padding-right: calc(var(--tap) + 0.6rem);
  }
  figcaption.has-two {
    padding-right: calc(2 * var(--tap) + 1rem);
  }
  .box {
    min-height: 0;
    display: grid;
    place-items: start center;
    container-type: size;
  }
  /* The image box keeps the plan's aspect ratio inside the cell, so x/y % land where HA puts them. */
  .stage {
    position: relative;
    aspect-ratio: var(--ar);
    width: min(100cqw, calc(100cqh * var(--ar)));
    border-radius: var(--r-md);
    background: var(--paper);
    touch-action: manipulation;
  }
  .editing .stage {
    outline: 0.15rem dashed var(--danger);
    outline-offset: 0.3rem;
  }
  img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border-radius: inherit;
    user-select: none;
  }
  /* Zero-size anchor on the point; the item is centered on it by flexbox (no fractional translate). */
  .anchor {
    position: absolute;
    width: 0;
    height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .item {
    flex: none;
    display: grid;
    place-items: center;
    border: 0;
    padding: 0;
    color: var(--ink);
    font: inherit;
    white-space: nowrap;
  }
  /* A plain label is text on the plan: no button background (it would hide what lies under it). */
  .item.label:not(.chip) {
    background: transparent;
  }
  .hvac {
    display: grid;
    padding: 0.25rem;
    border-radius: 50%;
    background: color-mix(in srgb, var(--paper) 80%, transparent); /* readable on any plan image, no filter */
    color: var(--danger);
  }
  .hvac.idle {
    color: var(--ink-soft);
  }
  .chip .hvac {
    padding: 0;
    background: none;
    color: inherit;
  }
  .item.icon {
    width: 2.9rem;
    height: 2.9rem;
    border-radius: 50%;
    background: color-mix(in srgb, var(--paper) 80%, transparent);
    box-shadow: var(--shadow-sm);
  }
  .item.icon.on {
    background: var(--lit);
    color: var(--on-lit);
  }
  .item.na {
    opacity: 0.5;
  }
  .item.label {
    min-width: 2.9rem;
    min-height: 2.9rem;
    font-family: var(--font-display);
    font-size: var(--fs-md);
    font-weight: 600;
    text-shadow: 0 0 0.3rem var(--paper), 0 0 0.15rem var(--paper);
  }
  .item.label.chip {
    min-height: 2.9rem; /* a tappable chip keeps the 44 px target */
    padding: 0 0.7rem;
    border-radius: var(--r-sm);
    background: var(--hero);
    color: var(--on-hero);
    text-shadow: none;
  }
  span.item.label.chip {
    min-width: 0;
    min-height: 2.2rem; /* display only: can be smaller */
  }
  span.item.label:not(.chip) {
    min-width: 0;
    min-height: 0;
  }
  .editing .item {
    outline: 0.12rem solid var(--danger);
    cursor: grab;
    touch-action: none;
  }
  .item.dragging {
    box-shadow: var(--shadow);
    z-index: 2;
  }
  .add {
    position: absolute;
    top: 0;
    right: 0;
    z-index: 1;
    width: var(--tap);
    height: var(--tap);
    display: grid;
    place-items: center;
    border: 0.12rem solid var(--rule);
    border-radius: 50%;
    background: var(--paper);
    color: var(--ink);
  }
  /* Rooms lie under the devices: a light inside stays tappable on its own. */
  .room {
    position: absolute;
    display: flex;
    align-items: flex-start;
    justify-content: flex-start;
    padding: 0.3rem;
    border: 0.12rem solid color-mix(in srgb, var(--ink) 25%, transparent);
    border-radius: var(--r-sm);
    background: color-mix(in srgb, var(--paper) 12%, transparent);
    color: var(--ink);
    font: inherit;
  }
  .editing .room {
    border-style: dashed;
    border-color: var(--danger);
  }
  .rlabel {
    display: flex;
    flex-wrap: wrap;
    gap: 0 0.5rem;
    max-width: 100%;
    padding: 0.1rem 0.5rem;
    border-radius: 0.5rem;
    background: color-mix(in srgb, var(--paper) 82%, transparent); /* readable on any plan image, no filter */
    font-size: var(--fs-sm);
    line-height: 1.3;
    text-align: left;
  }
  .rname {
    font-weight: 700;
  }
  .rval {
    font-family: var(--font-display);
    font-weight: 600;
  }
  .addroom {
    top: 4.4rem;
  }
  .item.pulse {
    background: var(--danger);
    color: var(--paper);
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--danger) 60%, transparent);
    animation: pulse 1.6s ease-out infinite;
  }
  @keyframes pulse {
    to {
      box-shadow: 0 0 0 1.2rem transparent;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .item.pulse {
      animation: none;
      box-shadow: 0 0 0 0.3rem color-mix(in srgb, var(--danger) 50%, transparent);
    }
  }
  /* On phones the image is in the flow and gives the plan its height. No grid rows and no aspect-ratio:
     iOS Safari can keep the landscape height after turning back to portrait, leaving large gaps. */
  @media (max-width: 767px), (pointer: coarse) and (max-height: 500px) {
    .cell:not(.full) {
      display: block;
      height: auto;
    }
    .cell:not(.full) figcaption {
      margin-bottom: 0.6rem;
    }
    .cell:not(.full) .box {
      display: block;
      container-type: normal;
    }
    .cell:not(.full) .stage {
      width: 100%;
      aspect-ratio: auto;
      touch-action: pan-y pinch-zoom;
    }
    .cell:not(.full) img {
      position: static;
      display: block;
      height: auto;
    }
  }
</style>
