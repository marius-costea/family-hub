# Family Hub MCP gateway

Status: **implemented in PR #33**. This document describes the shipped interface and its security boundaries. Operational setup, credential management and exact tool behavior are documented in [mcp-operations.md](mcp-operations.md).

## Purpose and trust boundary

Family Hub exposes a narrow Model Context Protocol (MCP) interface for selected family data, dashboard organization and explicitly approved device control. The MCP endpoint is a client-facing boundary; it is not a Home Assistant API proxy.

```
AI client
   | HTTPS + dedicated bearer credential
   v
Family Hub MCP endpoint (/mcp)
   | credential, scope, schema and rate-limit checks
   v
Purpose-built Family Hub services and projections
   | existing backend-owned HA connection
   v
Home Assistant
```

The Home Assistant token remains server-side. MCP clients do not inherit Home Assistant Ingress identity, kiosk pairing, browser PIN sessions or administrator sessions. MCP is disabled by default and uses the existing HTTP listener; it opens no additional port.

## Transport and credentials

- Official MCP TypeScript SDK with stateless Streamable HTTP at `/mcp`.
- Dedicated, high-entropy bearer credential per client; only a SHA-256 token hash is stored.
- Raw token is returned once at creation. Credentials have explicit scopes, expiry and immediate revocation.
- Every HTTP request is authenticated independently. The endpoint accepts POST only, one JSON-RPC message per request; batches and long-lived sessions are not supported.
- Direct clients require HTTPS. The trusted Home Assistant Ingress path is accepted but still requires the MCP bearer token. Forwarded headers are trusted only from explicitly configured proxies.
- An Origin, when supplied, must match the request host and effective HTTPS scheme. No permissive CORS is enabled.
- Request bodies are capped at 64 KiB; the endpoint applies a per-credential request limit and narrower tool-specific write/control limits.

See [mcp-operations.md](mcp-operations.md) for deployment configuration, API examples and lifecycle instructions.

## Authorization model

Authorization is layered. All applicable checks are repeated server-side for each tool invocation:

1. Valid, unexpired, non-revoked client credential.
2. Required scope granted to that credential.
3. Deployment-level allowlist/feature configuration where applicable.
4. Current Family Hub binding or resource ownership validation.
5. For device control, a separate per-binding approval and domain-matched safety classification.

A Family Hub administrator-created device binding is the read authorization boundary for eligible device projections. It does not grant control. Control additionally requires the `devices:control` scope, the configured `MCP_DEVICE_CONTROL_ALLOWED_DOMAINS` domain and an individually approved, correctly classified binding. Control is disabled by default.

## Implemented tool contract

| Tool | Scope | Shipped behavior |
| --- | --- | --- |
| `get_family_agenda` | `agenda:read` | Bounded upcoming agenda (14 days), event title/times and credential-bound opaque references. |
| `create_calendar_event` | `agenda:write` | Creates one family-wide event with title and times; no member routing, description, location or attendees. |
| `update_calendar_event` | `agenda:write` | Updates title/time for a referenced upcoming event; internal member tags are preserved server-side. No deletion. |
| `get_todo_overview` | `lists:read` | Counts only; no item text, due dates or UIDs. |
| `add_shopping_item`, `add_family_note` | `lists:write` | Adds one validated item to the administrator-selected list. No readback, edit, delete, arbitrary list selection or bulk operations. |
| `get_dashboard_structure` | `dashboard:read` | Safe layout summary and opaque references for eligible existing bindings/groups. |
| `propose_dashboard_changes`, `get_dashboard_change`, `apply_dashboard_changes` | `dashboard:write` | Proposes layout-only edits to existing groups/widgets. Family Hub Admin approval is required; proposals expire after 15 minutes and apply once. |
| `get_device_states` | `devices:read` | Normalized current state for administrator-bound entities in the configured read allowlist. |
| `get_system_health` | `home:read` | Coarse Family Hub and Home Assistant connection status. |
| `set_light_state`, `set_switch_state`, `set_climate_target`, `set_vacuum_state`, `set_media_player_state` | `devices:control` | Fixed purpose-built actions only, subject to all device-control checks below. |

The exact input/output behavior and limits are maintained in [mcp-operations.md](mcp-operations.md). No generic HA service call, arbitrary entity target, raw entity ID, raw attribute payload or history endpoint is exposed.

## Dashboard mutation boundary

Dashboard tools can change only existing presentation properties: group names/styles, binding labels/sizes/visibility and complete group/widget ordering. They cannot add or rebind entities, change entity IDs, widget actions, data sources, page creation/deletion or page order. Proposals expire after 15 minutes, require explicit approval in the Family Hub Admin UI and can be applied once. Hiding a widget/group changes wall and kiosk visibility only; it does not revoke the underlying binding or a separate device-control approval. Hidden items can be restored in Admin.

## Device read and control safety

- Read projections are limited to administrator-created Family Hub bindings and configured eligible domains. Only normalized state fields are returned. Temperature/humidity sensors expose current value and unit only; media players expose playback state only.
- The device-control domain allowlist is empty by default. Supported classes must match the Home Assistant domain: `lighting` for `light`, `verified_safe_switch` for `switch`, and `climate`, `vacuum` or `media_player` for their corresponding domains.
- Every binding starts as `unclassified`; `unclassified` and `safety_critical` cannot be controlled. The migration revokes all existing approvals and resets classifications, requiring explicit reclassification and reapproval.
- A generic relay may be classified `verified_safe_switch` only after an administrator physically verifies that it does not operate a pump, valve, irrigation, water shutoff, access-control, alarm or other safety-critical load. Changing classification revokes its approval.
- Known hazardous Home Assistant `device_class` metadata is hard-denied. Name matching is defense-in-depth only and is not the authorization boundary.
- Climate control requires an administrator-set baseline. The default maximum offset is ±3 °C; it may be lowered but cannot exceed the server-enforced ±4 °C ceiling. Requests must also fit the entity's supported range. No baseline means no control.
- There is no MCP access to locks, alarms, garage/door access, cameras, surveillance, valves, pumps, irrigation, presence/location tracking, energy/power sensors, arbitrary scripts/automations, generic HA services or media content/metadata.

## Privacy, audit and recovery

Tool outputs are purpose-built and bounded. Calendar descriptions, locations and attendees; To-do item text; camera data; raw HA attributes; recorder/history; and household-sensitive diagnostics are not exposed. Audit records contain credential ID, tool name, scope, timestamp and success/error only—not arguments, results, entity IDs or household text. Audit history is bounded.

MCP credentials and audit data are not included in backups. Restoring a Family Hub backup revokes all MCP credentials; device-control approvals and pending dashboard proposals are also cleared. Re-provision clients and reapprove device control after restore as required.

## Verification and release

The implementation is covered by backend tests, web checks, Playwright end-to-end tests and the Docker build in CI. The PR received an independent security review before merge. The separate Home Assistant add-on configuration is maintained in the `family-hub-addon` repository and must be released there independently; a GitHub pull request cannot span repositories.
