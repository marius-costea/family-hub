# MCP operations

MCP is opt-in and disabled unless `MCP_ENABLED=true` (standalone) or `mcp_enabled: true` (add-on options). Enabling it does not create credentials or grant Home Assistant access to a client. Each client requires its own bearer credential and explicit scopes.

## Create and revoke a client credential

Use the existing Family Hub administrator session or authenticated Home Assistant Ingress. Mutating requests must include `X-FH: 1`.

Create a credential (the raw token is returned once only):

```http
POST /api/admin/mcp/credentials
Content-Type: application/json
X-FH: 1

{
  "name": "ChatGPT",
  "scopes": ["agenda:read", "lists:read", "dashboard:read", "home:read", "devices:read"]
}
```

The optional `expires_at` field is an ISO-8601 timestamp. If omitted, credentials expire after 90 days; the maximum lifetime is 365 days, and no more than 50 active credentials can exist at once. Store the returned `token` in the AI client's secret field. It cannot be retrieved again.

- `GET /api/admin/mcp/credentials` lists names, scopes, creation/expiry, revocation and last-use metadata. It never returns token material.
- `DELETE /api/admin/mcp/credentials/{id}` revokes one credential immediately.
- Each AI client should have its own credential. Do not share tokens between clients.
- Restoring a Family Hub backup revokes all MCP credentials.

## Connect

The Streamable HTTP endpoint is `/mcp`. Send the credential as `Authorization: Bearer fh_mcp_...`. Every HTTP request is authenticated independently; the transport is stateless and has no long-lived MCP session. Only POST is accepted, one message per request (no JSON-RPC batches).

Direct clients must use HTTPS. HA Ingress is accepted as a trusted local TLS-terminating hop, but still requires the MCP bearer token. A reverse proxy must be explicitly trusted through `TRUST_PROXY` / `trusted_proxies`; forwarded headers from any other peer are ignored. When an `Origin` header is present, it must match the request host and effective HTTPS scheme. No CORS access is enabled.

## Tools and scopes

- `get_family_agenda` (`agenda:read`): next 14 days; event title, times and credential-bound opaque event references only.
- `create_calendar_event` (`agenda:write`): creates one family-wide event in the linked shared calendar. Only title and times are accepted; no member routing, description, location or attendees.
- `update_calendar_event` (`agenda:write`): updates the title/time of a referenced event in the upcoming 14-day window. Existing internal member tags are preserved server-side; descriptions, locations and attendees are not exposed or accepted. Deletion is not available.
- `get_todo_overview` (`lists:read`): list counts only. No item text, due dates or UIDs.
- `add_shopping_item` and `add_family_note` (`lists:write`): each adds one validated item (1–120 characters) to the administrator-selected shopping or notes list, with a shared 10-write-per-minute per-token limit and a 200-item per-list cap. They return only an added flag and list category; they cannot read, edit, delete, choose another list or perform bulk operations. Item text is not included in audit records.
- `get_dashboard_structure` (`dashboard:read`): layout summary and opaque references for existing eligible bindings/groups; no HA entity IDs, raw attributes or state history.
- `propose_dashboard_changes`, `get_dashboard_change`, `apply_dashboard_changes` (`dashboard:write`): propose changes only to labels, sizes, visibility and order of existing approved bindings/groups, plus group names/styles. Each proposal expires after 15 minutes. The Family Hub Admin UI must approve it before the MCP client can apply it once. Entity bindings, entity IDs, widget actions, data sources and membership cannot be changed. Hiding a group/widget affects wall rendering and kiosk control visibility only; it does not revoke the underlying Family Hub binding or a separately approved MCP device-control grant. Reordering requires the complete ordered set of refs for that group collection or widget page; partial reorder proposals are rejected. A proposal holds at most 150 changes. Anything hidden this way is listed in Admin under the MCP section ("Hidden items"), where it can be shown again.
- `get_device_states` (`devices:read`): normalized current state of administrator-approved bindings in the configured read allowlist. Media players expose playback state only. Temperature/humidity sensors expose current value and unit without room labels.
- `get_system_health` (`home:read`): coarse Family Hub and Home Assistant connection status.
- `set_light_state`, `set_switch_state`, `set_climate_target`, `set_vacuum_state`, `set_media_player_state` (`devices:control`): fixed purpose-built actions only. The client must have the scope, the domain must be enabled in `MCP_DEVICE_CONTROL_ALLOWED_DOMAINS`, and the exact Family Hub binding must have a domain-matched safety classification plus individual Admin approval. No generic HA service call, volume/media selection, mode/preset/fan/swing control, or arbitrary target is accepted.

### Device-control safety

- `MCP_DEVICE_CONTROL_ALLOWED_DOMAINS` defaults to an empty list. Enabling a domain does not approve any entity.
- Only existing Family Hub bindings can be approved. Name matching (entity ID, label, friendly name) and HA `device_class` checks are defense-in-depth; neither is the primary authorization boundary. Every binding has a separate `safety_class`, independent of its mutable entity ID and display label. New bindings default to `unclassified`, which cannot be approved. `safety_critical` is also permanently non-controllable. The allowed classes must match the HA domain: `lighting` for `light`, `verified_safe_switch` for `switch`, and `climate`, `vacuum`, or `media_player` for their corresponding domains. A generic switch/relay stays blocked until an administrator has physically verified that it does not operate a pump, valve, irrigation, water shutoff, access-control, alarm or other safety-critical load, then explicitly selects `verified_safe_switch`. Renaming the entity or its label does not change this classification. The migration revokes all existing device-control approvals; reclassify and re-approve each desired binding in Admin. Device actions are limited to 8 per minute per client, list and calendar writes together to 10, and a client can have 10 dashboard proposals open at once.
- Climate control requires an administrator-set baseline for each binding. The default maximum offset is ±3 °C; the Admin UI may lower it but never raise it above the hard ceiling of ±4 °C. Every request is checked against the baseline, the offset and the entity's supported temperature range. Without a baseline, control is denied.
- Control actions have an additional per-token rate limit and are audited without arguments or household text.

No tool exposes raw HA entity IDs to the AI client, raw attributes, recorder/history, cameras, security devices, presence, arbitrary HA services, existing To-do item text, calendar descriptions/locations/attendees, or media content.

## Configuration

- `MCP_ENABLED`: false unless explicitly enabled.
- `MCP_DASHBOARD_ALLOWED_DOMAINS`: defaults to `light,switch,climate,vacuum,media_player`. Temperature and humidity sensors are separately restricted by device class and supported unit.
- `MCP_DEVICE_CONTROL_ALLOWED_DOMAINS`: empty by default; only the supported purpose-built control tools use it.
- `TRUST_PROXY` / add-on `trusted_proxies`: explicit proxy IP allowlist. Never trust arbitrary forwarded headers.

The endpoint enforces a 64 KiB request-body cap and 60 requests per credential per minute. MCP requests do not inherit kiosk pairing or admin sessions. Tool calls write a bounded audit record (last 5,000 calls): credential ID, tool name, scope, timestamp and success/error only. Arguments, results, entity IDs and household text are never written to the audit table.
