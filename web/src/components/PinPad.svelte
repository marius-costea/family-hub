<script lang="ts">
  import { t } from '../lib/i18n.svelte';
  import { app } from '../lib/store.svelte';
  let {
    title,
    error = '',
    busy = false,
    min = 4,
    onsubmit,
  }: { title: string; error?: string; busy?: boolean; min?: number; onsubmit: (pin: string) => void } = $props();

  let pin = $state('');
  const MAX = 8;

  // Lockout countdown (display only: the server refuses logins until the lock ends whatever we show).
  let tick = $state(Date.now());
  $effect(() => {
    if (app.pinLockedUntil <= Date.now()) return;
    const id = setInterval(() => (tick = Date.now()), 1000);
    return () => clearInterval(id);
  });
  const left = $derived(Math.max(0, Math.ceil((app.pinLockedUntil - tick) / 1000)));
  const locked = $derived(left > 0);
  // m:ss (h:mm:ss for long locks) is digits and colons only, the same in every supported language.
  const two = (n: number): string => String(n).padStart(2, '0');
  const countdown = $derived(left < 3600 ? `${Math.floor(left / 60)}:${two(left % 60)}` : `${Math.floor(left / 3600)}:${two(Math.floor(left / 60) % 60)}:${two(left % 60)}`);
  $effect(() => {
    if (locked) pin = '';
  });

  function press(d: string): void {
    if (pin.length < MAX) pin += d;
  }
  function submit(): void {
    if (pin.length >= min && !busy && !locked) {
      const p = pin;
      pin = '';
      onsubmit(p);
    }
  }
</script>

<div class="pad">
  <p class="title">{title}</p>
  <div class="dots" aria-hidden="true">
    {#each Array.from({ length: pin.length }) as _, i (i)}
      <span class="on"></span>
    {/each}
  </div>
  <p class="error" role="alert">{locked ? t('pad.locked', { time: countdown }) : error}</p>
  <div class="keys">
    {#each ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as d}
      <button type="button" disabled={locked} onclick={() => press(d)}>{d}</button>
    {/each}
    <button type="button" class="aux" disabled={locked} onclick={() => (pin = pin.slice(0, -1))} aria-label={t('pad.delete')}>⌫</button>
    <button type="button" disabled={locked} onclick={() => press('0')}>0</button>
    <button type="button" class="ok" disabled={pin.length < min || busy || locked} onclick={submit}>{t('pad.ok')}</button>
  </div>
</div>

<style>
  .pad {
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .title {
    margin: 0 0 1rem;
    font-family: var(--font-serif);
    font-style: italic;
    font-size: var(--fs-xl);
    text-align: center;
  }
  .dots {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.9rem;
    height: 1.4rem;
  }
  .dots span {
    width: 1.2rem;
    height: 1.2rem;
    border-radius: 50%;
    border: 0.15rem solid var(--ink);
  }
  .dots span.on {
    background: var(--ink);
  }
  .error {
    min-height: 1.6rem;
    margin: 0.8rem 0;
    color: var(--danger);
    font-weight: 600;
  }
  .keys {
    display: grid;
    grid-template-columns: repeat(3, 6rem);
    gap: 0.8rem;
  }
  button {
    height: var(--tap-md);
    border: 0.12rem solid var(--ink);
    border-radius: var(--r-sm);
    background: transparent;
    font-family: var(--font-display);
    font-weight: 700;
    font-size: var(--fs-lg);
  }
  button:active {
    background: var(--ink);
    color: var(--paper);
  }
  .ok {
    background: var(--ink);
    color: var(--paper);
  }
  .ok:disabled,
  .keys button:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .aux {
    font-size: var(--fs-lg);
  }
</style>
