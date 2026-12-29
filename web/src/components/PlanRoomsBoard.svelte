<script lang="ts">
  // Alternate face of a floor plan: controllable devices grouped by room as large touch-friendly tiles.
  import { mdiFloorPlan } from '@mdi/js';
  import { control, dash, type DashBinding, type Kind, type Plan, type PlanItem, type PlanRoom } from '../lib/dashboard.svelte';
  import { entityText } from '../lib/entity-text';
  import { t } from '../lib/i18n.svelte';
  import { titleOf } from '../lib/titles.svelte';
  import ClimateCard from './ClimateCard.svelte';
  import DeviceTile from './DeviceTile.svelte';
  import MdiIcon from './MdiIcon.svelte';
  import RichTile from './RichTile.svelte';

  let { plan, ondim, onflip }: { plan: Plan; ondim: (entityId: string) => void; onflip: () => void } = $props();

  const RICH = ['media_player', 'vacuum', 'camera', 'fan', 'valve'];
  const DOMAIN_ORDER: Record<string, number> = {
    light: 0,
    switch: 1,
    climate: 2,
    media_player: 3,
    vacuum: 4,
    scene: 5,
    script: 6,
  };

  interface RoomGroup {
    id: number;
    name: string;
    temp_entity: string | null;
    hum_entity: string | null;
    items: DashBinding[];
  }

  const normalize = (s: string): string =>
    s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

  const capitalize = (s: string): string =>
    s ? s.charAt(0).toLocaleUpperCase() + s.slice(1) : s;

  /** Removes redundant room prefixes from labels inside a room card. */
  function cleanItemLabel(rawName: string, roomName: string): string {
    const raw = rawName.trim();
    const normRoom = normalize(roomName);
    const words = normRoom.split(/\s+/).filter(Boolean);
    const abbr = words.map((w) => w[0]).join('');

    const dotIdx = raw.indexOf('·');
    if (dotIdx > 0) {
      const prefix = normalize(raw.slice(0, dotIdx));
      const rest = raw.slice(dotIdx + 1).trim();
      const matches =
        prefix === normRoom ||
        normRoom.startsWith(prefix) ||
        words.includes(prefix) ||
        (abbr.length >= 2 && prefix === abbr);
      if (matches && rest) return capitalize(rest);
    }

    const normRaw = normalize(raw);
    if (normRaw.startsWith(normRoom + ' ')) {
      const tail = raw.slice(roomName.length).trim();
      if (tail && !/^\d+$/.test(tail)) return capitalize(tail);
    }
    return raw;
  }

  function matchRoom(item: PlanItem, rooms: readonly PlanRoom[]): PlanRoom | null {
    let best: PlanRoom | null = null;
    let bestArea = Infinity;
    for (const r of rooms) {
      if (item.x >= r.x && item.x <= r.x + r.w && item.y >= r.y && item.y <= r.y + r.h) {
        const area = r.w * r.h;
        if (area < bestArea) {
          best = r;
          bestArea = area;
        }
      }
    }
    return best;
  }

  const pt = $derived(titleOf(`plan:${plan.id}`));
  const planTitle = $derived(pt.name ?? plan.name);

  const roomGroups = $derived.by((): RoomGroup[] => {
    const rooms = plan.rooms ?? [];
    const seen = new Set<string>();
    const byRoom = new Map<number, Array<{ item: PlanItem; order: number }>>();

    plan.items.forEach((item, idx) => {
      if (item.tap === 'none' || seen.has(item.entity_id)) return;
      seen.add(item.entity_id);
      const room = matchRoom(item, rooms);
      const rid = room ? room.id : -1;
      const bucket = byRoom.get(rid) ?? [];
      bucket.push({ item, order: idx });
      byRoom.set(rid, bucket);
    });

    const makeBinding = (item: PlanItem, roomName: string, sortOrder: number): DashBinding => {
      const existing = dash.bindings.find((b) => b.entity_id === item.entity_id);
      const ent = dash.entities[item.entity_id];
      const domain = item.entity_id.split('.')[0] as Kind;
      const rawName = existing?.label ?? ent?.name ?? item.entity_id;
      return {
        id: -(item.id + 1),
        entity_id: item.entity_id,
        label: cleanItemLabel(rawName, roomName),
        kind: existing?.kind ?? ent?.kind ?? domain,
        icon: item.icon ?? existing?.icon ?? null,
        show_name: true,
        size: null,
        group_id: existing?.group_id ?? -1,
        display: null,
        period: null,
        presets: existing?.presets ?? null,
        links: existing?.links ?? null,
        sort_order: sortOrder,
      };
    };

    const groups: RoomGroup[] = [];
    for (const r of rooms) {
      const entries = byRoom.get(r.id);
      if (!entries?.length) continue;
      entries.sort((a, b) => {
        const da = DOMAIN_ORDER[a.item.entity_id.split('.')[0] ?? ''] ?? 9;
        const db = DOMAIN_ORDER[b.item.entity_id.split('.')[0] ?? ''] ?? 9;
        return da - db || a.order - b.order;
      });
      groups.push({
        id: r.id,
        name: r.name,
        temp_entity: r.temp_entity,
        hum_entity: r.hum_entity,
        items: entries.map((e, i) => makeBinding(e.item, r.name, i)),
      });
    }

    const exterior = byRoom.get(-1);
    if (exterior?.length) {
      const extName = t('plans.exterior');
      exterior.sort((a, b) => {
        const da = DOMAIN_ORDER[a.item.entity_id.split('.')[0] ?? ''] ?? 9;
        const db = DOMAIN_ORDER[b.item.entity_id.split('.')[0] ?? ''] ?? 9;
        return da - db || a.order - b.order;
      });
      groups.push({
        id: -1,
        name: extName,
        temp_entity: null,
        hum_entity: null,
        items: exterior.map((e, i) => makeBinding(e.item, extName, i)),
      });
    }

    return groups;
  });

  const floorLights = $derived([
    ...new Set(
      plan.items
        .filter((i) => i.tap !== 'none' && i.entity_id.startsWith('light.'))
        .map((i) => i.entity_id),
    ),
  ]);
  const litFloorLights = $derived(floorLights.filter((id) => dash.entities[id]?.state === 'on'));

  function turnOffFloorLights(): void {
    for (const id of litFloorLights) {
      void control('light.turn_off', id, {}, (v) => (v.state = 'off'));
    }
  }

  function roomValues(g: RoomGroup): string {
    return [g.temp_entity, g.hum_entity]
      .map((id) => (id ? dash.entities[id] : undefined))
      .filter((e) => e && e.state !== 'unavailable' && e.state !== 'unknown')
      .map((e) => entityText(e))
      .join(' · ');
  }

  function roomLightsOf(g: RoomGroup): string[] {
    return g.items.filter((b) => b.kind === 'light').map((b) => b.entity_id);
  }

  function toggleRoomLights(ids: string[], anyOn: boolean): void {
    const service = anyOn ? 'light.turn_off' : 'light.turn_on';
    const target = anyOn ? 'off' : 'on';
    for (const id of ids) {
      const e = dash.entities[id];
      if (!e || e.state === 'unavailable' || e.state === target) continue;
      void control(service, id, {}, (v) => (v.state = target));
    }
  }
</script>

<section class="rooms-view" aria-label={planTitle}>
  <header class="rooms-header">
    <h2 class="block-title">{planTitle}</h2>
    <div class="header-actions">
      {#if litFloorLights.length > 0}
        <button type="button" class="floor-off" onclick={turnOffFloorLights}>
          <MdiIcon icon="mdi:lightbulb-group" size="1.8rem" />
          <span>{t('plans.allOffCount', { n: litFloorLights.length })}</span>
        </button>
      {/if}
      <button type="button" class="flipback" onclick={onflip} aria-label={t('plans.showPlan', { name: planTitle })}>
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d={mdiFloorPlan} fill="currentColor" /></svg>
        <span>{t('plans.backToPlan')}</span>
      </button>
    </div>
  </header>

  <div class="rooms-scroll" data-rooms-scroll>
    <div class="rooms-grid">
      {#each roomGroups as g (g.id)}
        {@const vals = roomValues(g)}
        {@const lights = roomLightsOf(g)}
        {@const anyRoomOn = lights.some((id) => dash.entities[id]?.state === 'on')}
        <article class="room-card" class:span2={g.items.length >= 2}>
          <div class="room-head">
            <h3 class="room-title">{g.name}</h3>
            {#if vals}<span class="room-vals">{vals}</span>{/if}
            {#if lights.length >= 2}
              <button
                type="button"
                class="room-all"
                class:on={anyRoomOn}
                aria-pressed={anyRoomOn}
                aria-label={`${g.name}: ${anyRoomOn ? t('groups.allOff') : t('groups.allOn')}`}
                onclick={() => toggleRoomLights(lights, anyRoomOn)}
              >
                <MdiIcon icon="mdi:lightbulb-group" size="1.7rem" />
              </button>
            {/if}
          </div>
          <div class="room-tiles">
            {#each g.items as b (b.entity_id)}
              <div class="tile-slot">
                {#if b.kind === 'climate'}
                  <ClimateCard binding={b} />
                {:else if RICH.includes(b.kind ?? '')}
                  <RichTile binding={b} />
                {:else}
                  <DeviceTile binding={b} {ondim} />
                {/if}
              </div>
            {/each}
          </div>
        </article>
      {/each}
    </div>
  </div>
</section>

<style>
  .rooms-view {
    height: 100%;
    min-height: 0;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    gap: 0.8rem;
  }
  .rooms-header {
    display: flex;
    align-items: center;
    gap: 0.8rem;
    min-height: var(--tap);
  }
  .rooms-header h2 {
    flex: 1;
  }
  .header-actions {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    flex: none;
  }
  .floor-off,
  .flipback {
    min-height: max(var(--tap), 44px);
    min-width: max(var(--tap), 44px);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 0 1.2rem;
    border-radius: var(--r-lg);
    font: inherit;
    font-size: var(--fs-sm);
    font-weight: 700;
    white-space: nowrap;
  }
  .floor-off {
    border: 0.12rem solid var(--lit);
    background: var(--lit);
    color: var(--on-lit);
  }
  .flipback {
    border: 0.12rem solid var(--rule);
    background: var(--paper);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }
  .rooms-scroll {
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding-bottom: 0.4rem;
  }
  .rooms-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(16.5rem, 1fr));
    grid-auto-flow: dense;
    gap: 0.9rem;
    align-content: start;
  }
  .room-card {
    background: color-mix(in srgb, var(--card) 45%, var(--paper));
    border: 0.12rem solid var(--rule);
    border-radius: var(--r-md);
    padding: 0.85rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
  }
  .room-card.span2 {
    grid-column: span 2;
  }
  .room-head {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-height: 2.4rem;
  }
  .room-title {
    margin: 0;
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-md);
    font-weight: 700;
    line-height: 1.2;
  }
  .room-vals {
    font-family: var(--font-display);
    font-weight: 600;
    font-size: var(--fs-sm);
    color: var(--ink-soft);
    white-space: nowrap;
  }
  .room-all {
    flex: none;
    width: max(var(--tap-sm), 44px);
    height: max(var(--tap-sm), 44px);
    display: grid;
    place-items: center;
    padding: 0;
    border: 0.12rem solid var(--rule);
    border-radius: 50%;
    background: var(--paper);
    color: var(--ink);
  }
  .room-all.on {
    border-color: var(--lit);
    background: var(--lit);
    color: var(--on-lit);
  }
  .room-tiles {
    display: grid;
    gap: 0.75rem;
    grid-template-columns: minmax(0, 1fr);
  }
  .room-card.span2 .room-tiles {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .tile-slot {
    container-type: size;
    height: 6.4rem;
    min-width: 0;
  }

  @media (max-width: 1100px) {
    .room-card.span2 {
      grid-column: span 1;
    }
    .room-card.span2 .room-tiles {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (max-width: 767px), (pointer: coarse) and (max-height: 500px) {
    .rooms-view {
      display: flex;
      flex-direction: column;
      height: auto;
    }
    .rooms-scroll {
      overflow: visible;
    }
    .rooms-grid {
      grid-template-columns: minmax(0, 1fr);
    }
    .room-card.span2 {
      grid-column: span 1;
    }
    .room-card.span2 .room-tiles {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
