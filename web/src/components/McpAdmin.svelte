<script lang="ts">
  import { api, ApiError } from '../lib/api';
  import { formatDateTimeShort, t } from '../lib/i18n.svelte';

  type Scope = 'agenda:read' | 'agenda:write' | 'lists:read' | 'lists:write' | 'dashboard:read' | 'dashboard:write' | 'home:read' | 'devices:read' | 'devices:control';
  interface Credential {
    id: string;
    name: string;
    scopes: Scope[];
    created_at: string;
    expires_at: string | null;
    revoked_at: string | null;
    last_used_at: string | null;
  }
  interface CreatedCredential extends Credential {
    token: string;
  }

  const scopeOptions: Array<{ value: Scope; label: string; detail: string }> = [
    { value: 'agenda:read', label: 'mcp.scopeAgenda', detail: 'mcp.scopeAgendaHint' },
    { value: 'agenda:write', label: 'mcp.scopeAgendaWrite', detail: 'mcp.scopeAgendaWriteHint' },
    { value: 'lists:read', label: 'mcp.scopeLists', detail: 'mcp.scopeListsHint' },
    { value: 'lists:write', label: 'mcp.scopeListsWrite', detail: 'mcp.scopeListsWriteHint' },
    { value: 'dashboard:read', label: 'mcp.scopeDashboard', detail: 'mcp.scopeDashboardHint' },
    { value: 'dashboard:write', label: 'mcp.scopeDashboardWrite', detail: 'mcp.scopeDashboardWriteHint' },
    { value: 'home:read', label: 'mcp.scopeHome', detail: 'mcp.scopeHomeHint' },
    { value: 'devices:read', label: 'mcp.scopeDevices', detail: 'mcp.scopeDevicesHint' },
    { value: 'devices:control', label: 'mcp.scopeDevicesControl', detail: 'mcp.scopeDevicesControlHint' },
  ];
  const expiryOptions = [30, 90, 180, 365].map((days) => ({ value: String(days), label: t('mcp.days', { days }) }));

  interface DeviceBinding { id: number; entity_id: string; domain: string; label: string | null; approved: boolean; safety_class: 'unclassified' | 'lighting' | 'verified_safe_switch' | 'climate' | 'vacuum' | 'media_player' | 'safety_critical'; climate_baseline: number | null; max_offset: number }
  interface DashboardProposal { id: string; credential_id: string; status: string; created_at: string; expires_at: string; changes: Array<Record<string, unknown>> }
  let credentials = $state<Credential[]>([]);
  let deviceBindings = $state<DeviceBinding[]>([]);
  let proposals = $state<DashboardProposal[]>([]);
  interface HiddenItem { kind: 'group' | 'binding'; id: number; name: string | null }
  let hiddenItems = $state<HiddenItem[]>([]);
  let name = $state('');
  let scopes = $state<Scope[]>([]);
  let expiryDays = $state('90');
  let loading = $state(false);
  let saving = $state(false);
  let error = $state('');
  let notice = $state('');
  let token = $state('');
  let armedId = $state<string | null>(null);
  let copying = $state(false);

  async function load(): Promise<void> {
    loading = true;
    error = '';
    try {
      const [credentialData, deviceData, proposalData, hiddenData] = await Promise.all([
        api<{ credentials: Credential[] }>('/admin/mcp/credentials'),
        api<{ bindings: DeviceBinding[] }>('/admin/mcp/device-bindings'),
        api<{ proposals: DashboardProposal[] }>('/admin/mcp/dashboard-proposals'),
        api<{ items: HiddenItem[] }>('/admin/mcp/hidden'),
      ]);
      credentials = credentialData.credentials;
      deviceBindings = deviceData.bindings;
      proposals = proposalData.proposals;
      hiddenItems = hiddenData.items;
    } catch {
      error = t('mcp.loadError');
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void load();
  });

  function toggleScope(scope: Scope, checked: boolean): void {
    scopes = checked
      ? [...scopes, scope]
      : scopes.filter((item) => item !== scope);
  }

  async function create(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    error = notice = '';
    if (!name.trim() || scopes.length === 0) return;
    saving = true;
    try {
      const expiresAt = new Date(Date.now() + Number(expiryDays) * 24 * 60 * 60 * 1000).toISOString();
      const created = await api<CreatedCredential>('/admin/mcp/credentials', {
        method: 'POST',
        body: { name: name.trim(), scopes, expires_at: expiresAt },
      });
      token = created.token;
      name = '';
      scopes = [];
      notice = t('mcp.created');
      await load();
    } catch (err) {
      error = err instanceof ApiError && err.message === 'credential_limit'
        ? t('mcp.limit')
        : t('mcp.createError');
    } finally {
      saving = false;
    }
  }

  async function revoke(credential: Credential): Promise<void> {
    if (armedId !== credential.id) {
      armedId = credential.id;
      return;
    }
    armedId = null;
    error = notice = '';
    try {
      await api(`/admin/mcp/credentials/${credential.id}`, { method: 'DELETE' });
      notice = t('mcp.revokedDone');
      await load();
    } catch {
      error = t('mcp.revokeError');
    }
  }

  function safetyClassForDomain(domain: string): DeviceBinding['safety_class'] | null {
    if (domain === 'light') return 'lighting';
    if (domain === 'switch') return 'verified_safe_switch';
    if (domain === 'climate') return 'climate';
    if (domain === 'vacuum') return 'vacuum';
    if (domain === 'media_player') return 'media_player';
    return null;
  }

  function canApprove(binding: DeviceBinding): boolean {
    return safetyClassForDomain(binding.domain) === binding.safety_class;
  }

  async function updateDevice(binding: DeviceBinding, patch: Partial<Pick<DeviceBinding, 'approved' | 'safety_class' | 'climate_baseline' | 'max_offset'>>): Promise<void> {
    error = '';
    try {
      await api(`/admin/mcp/device-bindings/${binding.id}`, {
        method: 'PUT',
        body: { approved: patch.approved ?? binding.approved, safety_class: patch.safety_class ?? binding.safety_class, climate_baseline: patch.climate_baseline ?? binding.climate_baseline, max_offset: patch.max_offset ?? binding.max_offset },
      });
      await load();
    } catch {
      error = t('mcp.deviceSaveError');
    }
  }

  async function decideProposal(proposal: DashboardProposal, decision: 'approve' | 'reject'): Promise<void> {
    error = notice = '';
    try {
      await api(`/admin/mcp/dashboard-proposals/${proposal.id}/${decision}`, { method: 'POST', body: {} });
      notice = t(decision === 'approve' ? 'mcp.proposalApproved' : 'mcp.proposalRejected');
      await load();
    } catch {
      error = t('mcp.proposalError');
    }
  }

  async function showHidden(item: HiddenItem): Promise<void> {
    error = notice = '';
    try {
      await api(`/admin/mcp/hidden/${item.kind}/${item.id}`, { method: 'DELETE' });
      notice = t('mcp.shown');
      await load();
    } catch {
      error = t('mcp.showError');
    }
  }

  function proposalChangeText(change: Record<string, unknown>): string {
    const visibility = (value: unknown) => value === true ? t('mcp.hidden') : t('mcp.visible');
    if (change.type === 'group') {
      return `${t('mcp.group')}: ${String(change.current_name ?? '—')} → ${String(change.name ?? '—')} · ${t('mcp.style')}: ${String(change.current_style ?? '—')} → ${String(change.style ?? '—')} · ${t('mcp.visibility')}: ${visibility(change.current_hidden)} → ${visibility(change.hidden)} · ${t('mcp.order')}: ${String(change.current_order ?? '—')} → ${String(change.order ?? '—')}`;
    }
    if (change.type === 'binding') {
      return `${t('mcp.widget')}: ${String(change.entity ?? '—')} · ${t('mcp.label')}: ${String(change.current_label ?? '—')} → ${String(change.label ?? '—')} · ${t('mcp.size')}: ${String(change.current_size ?? 'auto')} → ${String(change.size ?? 'auto')} · ${t('mcp.visibility')}: ${visibility(change.current_hidden)} → ${visibility(change.hidden)} · ${t('mcp.order')}: ${String(change.current_order ?? '—')} → ${String(change.order ?? '—')}`;
    }
    return t('mcp.staleProposal');
  }

  async function copyToken(): Promise<void> {
    try {
      await navigator.clipboard.writeText(token);
      copying = true;
    } catch {
      error = t('mcp.copyError');
    }
  }

  function status(credential: Credential): string {
    if (credential.revoked_at) return t('mcp.revoked');
    if (credential.expires_at && Date.parse(credential.expires_at) <= Date.now()) return t('mcp.expired');
    return t('mcp.active');
  }
</script>

<section class="mcp-admin" aria-labelledby="mcp-heading">
  <h3 id="mcp-heading">{t('mcp.title')}</h3>
  <p class="fh-note">{t('mcp.hint')}</p>
  <p class="fh-note">{t('mcp.disabledHint')}</p>

  {#if token}
    <section class="token-panel" aria-labelledby="mcp-token-heading">
      <h4 id="mcp-token-heading">{t('mcp.tokenTitle')}</h4>
      <p class="fh-note">{t('mcp.tokenHint')}</p>
      <label class="fh-label" for="mcp-token">{t('mcp.tokenLabel')}</label>
      <input id="mcp-token" class="fh-input token" readonly value={token} onfocus={(event) => event.currentTarget.select()} />
      <div class="fh-row token-actions">
        <button type="button" class="fh-btn primary" onclick={copyToken}>{t('mcp.copy')}</button>
        <button type="button" class="fh-btn" onclick={() => { token = ''; copying = false; }}>{t('mcp.closeToken')}</button>
        {#if copying}<span class="fh-note" role="status">{t('mcp.copied')}</span>{/if}
      </div>
    </section>
  {/if}

  <form class="create-form" onsubmit={create}>
    <h4>{t('mcp.createTitle')}</h4>
    <label class="fh-label" for="mcp-name">{t('mcp.clientName')}</label>
    <input id="mcp-name" class="fh-input" bind:value={name} maxlength="48" autocomplete="off" placeholder={t('mcp.clientPlaceholder')} required />
    <label class="fh-label" for="mcp-expiry">{t('mcp.expiry')}</label>
    <select id="mcp-expiry" class="fh-input expiry" bind:value={expiryDays}>
      {#each expiryOptions as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
    </select>
    <fieldset>
      <legend>{t('mcp.scopes')}</legend>
      {#each scopeOptions as scope (scope.value)}
        <label class="scope-option">
          <input type="checkbox" checked={scopes.includes(scope.value)} onchange={(event) => toggleScope(scope.value, event.currentTarget.checked)} />
          <span><strong>{t(scope.label)}</strong><small>{t(scope.detail)}</small></span>
        </label>
      {/each}
    </fieldset>
    <button type="submit" class="fh-btn primary" disabled={saving || !name.trim() || scopes.length === 0}>
      {saving ? t('mcp.creating') : t('mcp.create')}
    </button>
  </form>

  {#if notice}<p class="fh-note" role="status">{notice}</p>{/if}
  {#if error}<p class="fh-err" role="alert">{error}</p>{/if}

  <div class="credentials-head">
    <h4>{t('mcp.credentials')}</h4>
    <button type="button" class="fh-btn" onclick={load} disabled={loading}>{loading ? t('mcp.loading') : t('mcp.refresh')}</button>
  </div>
  {#if loading && credentials.length === 0}
    <p class="fh-note">{t('mcp.loading')}</p>
  {:else if credentials.length === 0}
    <p class="fh-note">{t('mcp.empty')}</p>
  {:else}
    <ul class="fh-list">
      {#each credentials as credential (credential.id)}
        <li class="credential">
          <div class="credential-main">
            <strong>{credential.name}</strong>
            <span class="credential-status">{status(credential)}</span>
            <small>{t('mcp.createdAt', { date: formatDateTimeShort(credential.created_at) })}</small>
            <small>{t('mcp.expiresAt', { date: credential.expires_at ? formatDateTimeShort(credential.expires_at) : t('mcp.never') })}</small>
            <small>{t('mcp.lastUsed', { date: credential.last_used_at ? formatDateTimeShort(credential.last_used_at) : t('mcp.never') })}</small>
            <small>{credential.scopes.map((scope) => t(scopeOptions.find((option) => option.value === scope)?.label ?? scope)).join(' · ')}</small>
          </div>
          {#if !credential.revoked_at && status(credential) === t('mcp.active')}
            <button type="button" class="fh-btn danger" class:armed={armedId === credential.id} onclick={() => revoke(credential)}>
              {t(armedId === credential.id ? 'mcp.confirmRevoke' : 'mcp.revoke')}
            </button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  <section class="admin-subsection" aria-labelledby="mcp-device-heading">
    <h4 id="mcp-device-heading">{t('mcp.deviceApprovals')}</h4>
    <p class="fh-note">{t('mcp.deviceApprovalsHint')}</p>
    {#if deviceBindings.length === 0}
      <p class="fh-note">{t('mcp.noEligibleDevices')}</p>
    {:else}
      <ul class="fh-list">
        {#each deviceBindings as binding (binding.id)}
          <li class="device-binding">
            <div class="credential-main">
              <strong>{binding.label || binding.entity_id}</strong>
              <small>{binding.domain}</small>
              <label class="fh-label">{t('mcp.safetyClass')}
                <select class="fh-input compact" value={binding.safety_class} onchange={(event) => updateDevice(binding, { safety_class: event.currentTarget.value as DeviceBinding['safety_class'], approved: false })}>
                  <option value="unclassified">{t('mcp.safetyUnclassified')}</option>
                  {#if binding.domain === 'light'}<option value="lighting">{t('mcp.safetyLighting')}</option>{/if}
                  {#if binding.domain === 'switch'}<option value="verified_safe_switch">{t('mcp.safetyVerifiedSwitch')}</option>{/if}
                  {#if binding.domain === 'climate'}<option value="climate">{t('mcp.safetyClimate')}</option>{/if}
                  {#if binding.domain === 'vacuum'}<option value="vacuum">{t('mcp.safetyVacuum')}</option>{/if}
                  {#if binding.domain === 'media_player'}<option value="media_player">{t('mcp.safetyMediaPlayer')}</option>{/if}
                  <option value="safety_critical">{t('mcp.safetyCritical')}</option>
                </select>
              </label>
              {#if binding.domain === 'switch'}<small>{t('mcp.switchSafetyWarning')}</small>{/if}
              {#if binding.domain === 'climate'}
                <label class="fh-label">{t('mcp.climateBaseline')}
                  <input class="fh-input compact" type="number" min="5" max="35" step="0.5" value={binding.climate_baseline ?? ''} onchange={(event) => updateDevice(binding, { climate_baseline: event.currentTarget.value === '' ? null : Number(event.currentTarget.value) })} />
                </label>
                <label class="fh-label">{t('mcp.climateOffset')}
                  <input class="fh-input compact" type="number" min="0" max="4" step="0.5" value={binding.max_offset} onchange={(event) => updateDevice(binding, { max_offset: Number(event.currentTarget.value) })} />
                </label>
              {/if}
            </div>
            <label class="scope-option">
              <input type="checkbox" checked={binding.approved} disabled={!canApprove(binding)} onchange={(event) => updateDevice(binding, { approved: event.currentTarget.checked })} />
              <span><strong>{t('mcp.allowControl')}</strong></span>
            </label>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section class="admin-subsection" aria-labelledby="mcp-proposals-heading">
    <div class="credentials-head">
      <h4 id="mcp-proposals-heading">{t('mcp.dashboardProposals')}</h4>
      <button type="button" class="fh-btn" onclick={load} disabled={loading}>{t('mcp.refresh')}</button>
    </div>
    <p class="fh-note">{t('mcp.dashboardProposalsHint')}</p>
    {#if proposals.length === 0}
      <p class="fh-note">{t('mcp.noProposals')}</p>
    {:else}
      <ul class="fh-list">
        {#each proposals as proposal (proposal.id)}
          <li class="credential">
            <div class="credential-main">
              <strong>{t('mcp.proposalStatus', { status: proposal.status })}</strong>
              <small>{t('mcp.proposalExpires', { date: formatDateTimeShort(proposal.expires_at) })}</small>
              {#each proposal.changes as change, i (i)}
                <small>{proposalChangeText(change)}</small>
              {/each}
            </div>
            {#if proposal.status === 'pending'}
              <div class="token-actions">
                <button type="button" class="fh-btn primary" onclick={() => decideProposal(proposal, 'approve')}>{t('mcp.approve')}</button>
                <button type="button" class="fh-btn danger" onclick={() => decideProposal(proposal, 'reject')}>{t('mcp.reject')}</button>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  {#if hiddenItems.length > 0}
    <section class="admin-subsection" aria-labelledby="mcp-hidden-heading">
      <h4 id="mcp-hidden-heading">{t('mcp.hiddenTitle')}</h4>
      <ul class="fh-list">
        {#each hiddenItems as item (`${item.kind}-${item.id}`)}
          <li class="credential">
            <div class="credential-main">
              <strong>{item.name ?? t('mcp.group')}</strong>
              <small>{t(item.kind === 'group' ? 'mcp.group' : 'mcp.widget')}</small>
            </div>
            <button type="button" class="fh-btn" onclick={() => showHidden(item)}>{t('mcp.show')}</button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</section>

<style>
  .mcp-admin h3,
  .mcp-admin h4 {
    margin: 0.8rem 0;
    font-size: var(--fs-md);
  }
  .mcp-admin h4 {
    font-size: var(--fs-sm);
  }
  .create-form,
  .token-panel,
  .admin-subsection {
    margin: 1rem 0;
    padding: 1rem;
    border: 0.12rem solid var(--rule);
    border-radius: var(--r-md);
  }
  .create-form .fh-input,
  .token-panel .fh-input {
    width: 100%;
    min-height: var(--tap);
  }
  .create-form .expiry {
    max-width: 12rem;
  }
  fieldset {
    margin: 1rem 0;
    padding: 0.8rem;
    border: 0.12rem solid var(--rule);
    border-radius: var(--r-sm);
  }
  legend {
    padding: 0 0.4rem;
    font-size: var(--fs-sm);
    font-weight: 700;
  }
  .scope-option {
    display: flex;
    align-items: flex-start;
    gap: 0.8rem;
    min-height: var(--tap-lg);
    padding: 0.55rem 0;
    cursor: pointer;
  }
  .scope-option input {
    flex: none;
    width: 1.4rem;
    height: 1.4rem;
    margin-top: 0.2rem;
    accent-color: var(--ink);
  }
  .scope-option span {
    display: block;
    min-width: 0;
  }
  .scope-option small,
  .credential-main small {
    display: block;
    margin-top: 0.2rem;
    color: var(--ink-soft);
    font-size: var(--fs-xs);
  }
  .credentials-head,
  .credential,
  .token-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.8rem;
  }
  .credential {
    flex-wrap: wrap;
    padding: 0.8rem 0;
    border-bottom: 0.1rem solid var(--rule);
  }
  .credential-main {
    flex: 1 1 16rem;
    min-width: 0;
  }
  .credential-status {
    display: inline-block;
    margin-left: 0.6rem;
    color: var(--ink-soft);
    font-size: var(--fs-xs);
  }
  .device-binding { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0.8rem 0; border-bottom: 0.1rem solid var(--rule); }
  .compact { max-width: 7rem; min-height: var(--tap); margin-top: 0.25rem; }
  .admin-subsection { margin: 1.2rem 0; padding: 1rem; border: 0.12rem solid var(--rule); border-radius: var(--r-md); }
  .token {
    font-family: monospace !important;
    overflow-wrap: anywhere;
  }
  @media (max-width: 600px) {
    .credentials-head,
    .credential {
      align-items: flex-start;
    }
    .token-actions {
      justify-content: flex-start;
    }
  }
</style>
