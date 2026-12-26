# Family Hub architecture

Reference for contributors: how the pieces fit, the security invariants every change must keep, the HTTP API and the
database. User documentation is in the add-on repository (`DOCS.md`).

## Overview

```
Dockerfile, docker-compose.yml   one image for the Home Assistant add-on and for standalone Docker
server/                          backend: Node.js 26 LTS built-ins (+ sharp for photo frame; MCP SDK for MCP)
  main.ts                        wiring + graceful shutdown
  config.ts                      environment + /data/options.json -> Config (never logs the token)
  http.ts, http-util.ts          router, SSE hub, static files, security headers, CSRF + Host guard
  db.ts                          node:sqlite, WAL, expand-only migrations
  settings.ts                    public settings + secrets (`secret:*` keys), validation
  pin.ts                         scrypt PIN hash, PIN lockouts, admin sessions (memory)
  dashboard.ts                   EntityView: the only entity shape a browser may see
  ha/                            Home Assistant WebSocket client, service allowlist, calendar, To-do, registry metadata
  mcp/                           stateless Streamable HTTP endpoint, credentials, scoped tools, policy and admin routes
  mqtt/                          minimal MQTT 3.1.1 publisher for Home Assistant discovery
  *-routes.ts                    HTTP routes per domain (family, agenda, insights, frame, plans, home, media, advent)
dev/                             fake Home Assistant (WebSocket + REST), fake MQTT broker, test photo generator
test/                            backend tests (node:test)
web/                             Svelte 5 + Vite SPA, relative URLs (works under Home Assistant Ingress)
  src/components/                UI components
  src/lib/                       stores, API client, i18n, layout engine, gestures
  src/locales/                   ro.json, en.json (flat keys, identical key sets)
  src/styles/                    tokens.css (palettes and design tokens), base.css, forms.css
  e2e/                           Playwright end-to-end tests against the fake Home Assistant
tools/                           ha-probe.mjs (read-only check of a real HA), ui-perf.mjs (speed budget)
docs/ui-components.md            design tokens and UI primitives
docs/mcp-design.md                shipped MCP trust boundary, tool contract and security model
docs/mcp-operations.md            MCP deployment, credentials and operational instructions
```

Key design choices:

- **The browser never talks to Home Assistant.** The backend holds the single HA connection and token and pushes a
  filtered view to browsers over Server-Sent Events.
- **HA connection:** inside the add-on `ws://supervisor/core/websocket` with `SUPERVISOR_TOKEN`; standalone `HA_URL` +
  `HA_TOKEN` (long-lived access token).
- **Backend without npm dependencies** except `sharp` for the photo frame and the pinned official MCP SDK for the
  MCP transport. TypeScript runs through Node type stripping: no enums, no namespaces, no constructor parameter
  properties, `import type` for types, `.ts` extensions in imports.
- **All frontend URLs are relative** (`./api/...`, Vite `base: './'`) because Ingress serves the app under
  `/api/hassio_ingress/<token>/`.
- **Appearance = style (code) + palette (data):** palettes are CSS-variable sets in `tokens.css`. The layout is designed
  at 1920x1200 where `1rem = 16px`; the root font size scales with the viewport (phones: `1rem = 12.5px`).
- **Layout:** a free 48 x 30 grid. Global blocks (clock, weather, thought of the day, alerts, tabs, tools) keep one place
  on every page; page blocks belong to a page and can be shown on other pages too (`layout.add`) or hidden
  (`layout.off`). Stored as the `layout` setting, validated in `server/layout.ts`, resolved in `web/src/lib/layout.svelte.ts`.

## Security model

These invariants are protected by tests (`test/security.test.ts`, MCP policy/integration tests and the domain tests). Keep them.

## MCP gateway

The implemented AI-facing MCP boundary, tool contract, authorization layers and threat model are documented in
[docs/mcp-design.md](docs/mcp-design.md). Deployment, client credentials, scopes, revocation and operational limits are in
[docs/mcp-operations.md](docs/mcp-operations.md). MCP is opt-in and disabled by default.
