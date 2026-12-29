<script lang="ts">
  // Home page blocks (free grid): one instance per block, chosen by `part`.
  //  group = one device widget (`groupId`, GroupBlock: devices, scenes, thermostats, values, charts)
  //  plan  = one floor plan (`planId`)
  import { openDevice, SHEET_KINDS } from '../lib/devicesheet.svelte';
  import { dash, tapToggle, type Plan, type PlanItem } from '../lib/dashboard.svelte';
  import { flipPlan, planFlips, planSide } from '../lib/planflip.svelte';
  import { app } from '../lib/store.svelte';
  import ClimateSheet from './ClimateSheet.svelte';
  import GroupBlock from './GroupBlock.svelte';
  import PlanItemSheet from './PlanItemSheet.svelte';
  import PlanRoomsBoard from './PlanRoomsBoard.svelte';
  import PlanView from './PlanView.svelte';
  import PlanFull from './PlanFull.svelte';

  let {
    ondim,
    part = 'group',
    planId = null,
    groupId = null,
  }: { ondim: (entityId: string) => void; onadmin?: () => void; part?: string; planId?: number | null; groupId?: number | null } = $props();

  const plan = $derived(dash.plans.find((p) => p.id === planId) ?? null);
  const group = $derived(dash.groups.find((g) => g.id === groupId) ?? null);
  const canFlip = $derived(!!plan && plan.items.some((i) => i.tap !== 'none'));
  const side = $derived(plan && canFlip && !app.editing ? planSide(plan.id) : 'plan');
  const flipState = $derived(plan ? planFlips[plan.id] : undefined);

  let flipAnim = $state<'' | 'flip-down' | 'flip-up'>('');
  let lastSeq = 0;
  let animTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const seq = flipState?.seq ?? 0;
    const dir = flipState?.dir ?? 1;
    if (!seq || seq === lastSeq) return;
    lastSeq = seq;
    flipAnim = dir > 0 ? 'flip-down' : 'flip-up';
    clearTimeout(animTimer);
    animTimer = setTimeout(() => {
      flipAnim = '';
    }, 260);
    return () => clearTimeout(animTimer);
  });

  let climateId = $state<string | null>(null);
  let fullPlan = $state<number | null>(null);
  let editItem = $state<{ plan: Plan; item: PlanItem | null } | null>(null);
  /** HA "more info": dimmer for dimmable lights, thermostat sheet for climate, otherwise a toggle. */
  function more(id: string): void {
    const e = dash.entities[id];
    if (e?.kind === 'light' && e.dimmable) ondim(id);
    else if (e?.kind === 'climate') climateId = id;
    else if (SHEET_KINDS.includes(dash.entities[id]?.kind ?? '')) openDevice(id);
    else tapToggle(id);
  }
</script>

{#if part === 'group' && group}
  <GroupBlock {group} {ondim} />
{:else if part === 'plan' && plan}
  <div class="planbox" class:flip-down={flipAnim === 'flip-down'} class:flip-up={flipAnim === 'flip-up'}>
    {#if side === 'rooms'}
      <PlanRoomsBoard {plan} {ondim} onflip={() => flipPlan(plan.id, 'plan', -1)} />
    {:else}
      <PlanView
        {plan}
        onmore={more}
        onitem={(p, item) => (editItem = { plan: p, item })}
        onexpand={() => (fullPlan = plan.id)}
        onflip={canFlip ? () => flipPlan(plan.id, 'rooms', 1) : undefined}
      />
    {/if}
  </div>
{/if}
{#if fullPlan !== null}<PlanFull planId={fullPlan} onclose={() => (fullPlan = null)} onmore={more} />{/if}
{#if climateId}<ClimateSheet entityId={climateId} onclose={() => (climateId = null)} />{/if}
{#if editItem}<PlanItemSheet plan={editItem.plan} item={editItem.item} onclose={() => (editItem = null)} />{/if}

<style>
  .planbox {
    height: 100%;
    min-height: 0;
  }
  .planbox.flip-down {
    animation: plan-flip-next 240ms ease-out;
  }
  .planbox.flip-up {
    animation: plan-flip-prev 240ms ease-out;
  }
  @keyframes plan-flip-next {
    from {
      opacity: 0.3;
      transform: perspective(70rem) rotateX(52deg) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  @keyframes plan-flip-prev {
    from {
      opacity: 0.3;
      transform: perspective(70rem) rotateX(-52deg) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .planbox.flip-down,
    .planbox.flip-up {
      animation: none;
    }
  }
  /* Phones (< 768 px, Ingress): blocks follow each other (GridStage); a plan needs a height of its own. */
  @media (max-width: 767px), (pointer: coarse) and (max-height: 500px) {
    .planbox {
      height: auto;
    }
  }
</style>
