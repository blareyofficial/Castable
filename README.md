# CASTABLE

Castable is a browser-tab live broadcasting app for Cloudflare Pages and a separate Cloudflare Worker.

The Pages frontend is plain HTML/CSS/JavaScript. It does not use Pages Functions. The backend entry point is the project-root `worker.js`, with a Durable Object coordinating stream lifecycle and WebRTC signalling.

## Features

- Browser-tab capture with `getDisplayMedia()`
- Cryptographically random stream IDs and caster bearer tokens
- Short-lived, one-use caster WebSocket tickets (the long-lived token is not put in the WebSocket URL)
- Shareable viewer URLs
- WebSocket WebRTC signalling
- Viewer offers and ICE candidates are queued briefly while the caster reconnects
- One WebRTC peer connection per viewer
- Caster-only stream ending
- Live viewer count
- Connection and capture error handling
- Automatic viewer socket reconnection attempts

No recordings or uploaded video are stored.

## Project layout

- `index.html`, `dashboard.html`, `viewer.html`, `styles.css`, `app.js`, `config.js`: Cloudflare Pages frontend
- `worker.js`: separate Cloudflare Worker module and Durable Object implementation
- `wrangler.toml`: Worker entry point, binding, migration, and origin configuration

## Local development

Requirements: a current Node.js release and Wrangler (`npm install -g wrangler`, or use `npx wrangler`).

1. Start the Worker:

   ```bash
   npx wrangler dev --local
   ```

   Wrangler will normally expose it at `http://localhost:8787`.

2. Serve the frontend files locally:

   ```bash
   python3 -m http.server 8788
   ```

3. Set `apiBaseUrl` in `config.js` to the Worker URL:

   ```js
   window.CASTABLE_CONFIG = {
     apiBaseUrl: "http://localhost:8787"
   };
   ```

4. Open `http://localhost:8788/dashboard.html`. Screen capture is allowed on localhost.

The local Wrangler origin allowlist in `wrangler.toml` includes both local Pages origins. Browser API requests and WebSocket upgrades are checked against the exact allowlist. Non-browser clients without an `Origin` header are accepted.

## Deploy the Worker

Set `ALLOWED_ORIGINS` in `wrangler.toml` to the exact production Pages origin (comma-separated origins are supported):

```toml
[vars]
ALLOWED_ORIGINS = "https://your-project.pages.dev"
```

Include any custom Pages domain that will serve the frontend. Do not use `*` for production.

Deploy:

```bash
npx wrangler deploy
```

Wrangler's Durable Object binding and migration are configured in `wrangler.toml`. The deployed Worker URL can be found in the Wrangler output or Cloudflare dashboard.

## Deploy the Pages frontend

Deploy this repository as a plain Pages project:

- Build command: none
- Build output directory: `.` when the repository root is the Pages project root (or select the directory containing the static frontend files for a direct upload).

Before deploying, set `apiBaseUrl` in `config.js` to the deployed Worker URL, for example:

```js
window.CASTABLE_CONFIG = {
  apiBaseUrl: "https://castable-worker.your-subdomain.workers.dev"
};
```

If using a Cloudflare Pages custom domain, add that exact origin to `ALLOWED_ORIGINS`, redeploy the Worker, and redeploy Pages if `config.js` changed.

The project can also be uploaded directly to Pages with [the Pages dashboard](https://dash.cloudflare.com/?to=/:account/pages).

## API

All routes are handled by the separate Worker:

- `POST /api/streams` creates a stream and returns `{ id, token, websocketUrl }`
- `GET /api/streams/:id` returns public stream status
- `POST /api/streams/:id/caster-ticket` exchanges the caster bearer token for a 30-second, one-use WebSocket ticket
- `POST /api/streams/:id/end` requires `Authorization: Bearer <caster token>`
- `GET /api/streams/:id/ws?role=caster&ticket=<one-use ticket>` is the caster WebSocket
- `GET /api/streams/:id/ws?role=viewer` is the viewer WebSocket

Browser requests are CORS-controlled. The long-lived caster token is sent in an Authorization header and is never exposed in public status responses or the WebSocket URL. The one-use ticket is short-lived and consumed at connection time.

## WebRTC signalling

The caster and viewers connect over WebSockets to a stream-specific Durable Object. A viewer creates an offer and sends it to the DO; the DO routes it to the caster. If the caster has not connected yet, the DO queues a bounded number of signalling messages per viewer and flushes them when the caster connects. The caster creates an answer for that viewer and sends it back through the DO, with ICE candidates routed in the same way.

Replacing a caster connection closes the previous caster socket. Its later close event cannot accidentally remove the replacement connection. Viewer peer connections are receive-only: no remote media or data-channel controls are exposed.

## Scaling and connectivity limitations

WebRTC is peer-to-peer. Every viewer receives media directly from the caster, so caster upload bandwidth and CPU scale with the number and quality of viewer connections. This implementation has no SFU, transcoding, bandwidth adaptation, or regional media infrastructure. Large audiences need an SFU/media relay architecture.

The default ICE configuration uses STUN only. Some restrictive NATs and firewalls require TURN. You can configure TURN servers in `config.js` using `CASTABLE_CONFIG.iceServers`; do not commit long-lived TURN credentials to a public repository. For production, issue short-lived TURN credentials from a trusted backend. Viewer counts are current Durable Object WebSocket sessions, not durable analytics.

## Browser requirements

`getDisplayMedia()` support and a secure context (HTTPS or localhost) are required. The caster must choose the browser tab in the capture picker and may enable tab audio there. Audio capture availability depends on the browser and selected surface.
