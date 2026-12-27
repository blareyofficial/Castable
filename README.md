# CASTABLE

Castable is a browser-tab live broadcasting app for Cloudflare Pages and a separate Cloudflare Worker.

The Pages frontend is plain HTML/CSS/JavaScript. It does not use Pages Functions. The backend entry point is the project-root `worker.js`, with a Durable Object coordinating stream lifecycle and WebRTC signalling.

## Features

- Browser-tab capture with `getDisplayMedia()`
- Cryptographically random stream IDs and caster bearer tokens
- Shareable viewer URLs
- WebSocket WebRTC signalling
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

The local Wrangler origin allowlist in `wrangler.toml` includes both local Pages origins. WebSocket upgrades and API requests require an allowed exact Origin. Non-browser/worker requests are accepted.

## Deploy the Worker

Set `ALLOWED_ORIGINS` in `wrangler.toml` to the exact production Pages origin (comma-separated origins are supported):

```toml
[vars]
ALLOWED_ORIGINS = "https://your-project.pages.dev"
```

Deploy:

```bash
npx wrangler deploy
```

Wrangler's Durable Object binding and migration are configured in `wrangler.toml`. The deployed Worker URL can be found in the Wrangler output or Cloudflare dashboard.

## Deploy the Pages frontend

Deploy `Castable` as a plain Pages project:

- Build command: none
- Build output directory: `/` (or upload this repository's frontend files)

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
- `POST /api/streams/:id/end` requires `Authorization: Bearer <caster token>`
- `GET /api/streams/:id/ws?role=caster&token=<caster token>` is the caster WebSocket
- `GET /api/streams/:id/ws?role=viewer` is the viewer WebSocket

Browser requests are CORS-controlled. Caster tokens are not returned by public status endpoints and must be kept private.

## WebRTC signalling

The caster and viewers connect over WebSockets to a stream-specific Durable Object. A viewer creates an offer and sends it to the DO; the DO routes it to the caster. The caster creates an answer for that viewer and sends it back through the DO, with ICE candidates routed in the same way. The caster maintains one peer connection per viewer.

The viewer peer connection is receive-only: no remote media or data-channel controls are exposed.

## Scaling limitations

WebRTC is peer-to-peer. Every viewer receives media directly from the caster, so caster upload bandwidth and CPU scale with the number and quality of viewer connections. This implementation has no SFU, TURN fallback, transcoding, bandwidth adaptation, or regional media infrastructure. Large or unreliable networks may require a TURN/SFU service and additional product infrastructure. Viewer counts are current DO WebSocket sessions and are not durable analytics.

## Browser requirements

`getDisplayMedia()` support and a secure context (HTTPS or localhost) are required. The caster may need to choose “Share tab” and enable tab audio in the browser capture picker. WebRTC STUN is used for basic connectivity; corporate firewalls/NATs may require TURN.
