const STREAM_ID_BYTES = 12;
const CAST_TICKET_TTL_MS = 30_000;
const MAX_SIGNAL_MESSAGE_BYTES = 16_384;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBytesToken(size = 32) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

function randomStreamId() {
  return randomBytesToken(STREAM_ID_BYTES);
}

function requestOriginAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // Non-browser clients have no Origin header.

  const configured = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (configured.length) return configured.includes(origin);

  try {
    const parsedOrigin = new URL(origin);
    const requestOrigin = new URL(request.url).origin;
    return origin === requestOrigin ||
      parsedOrigin.hostname === "localhost" ||
      parsedOrigin.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin",
  };
}

function bearerToken(request) {
  const value = request.headers.get("Authorization") || "";
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}

export class StreamSession {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map();
    this.pendingToCaster = new Map();
    this.ready = this.state.blockConcurrencyWhile(async () => {
      this.meta = (await this.state.storage.get("meta")) || null;
    });
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);

    if (url.pathname === "/internal/init" && request.method === "POST") {
      const body = await request.json();
      if (!body.id || !body.token) return json({ error: "invalid initialization" }, 400);
      this.meta = { id: body.id, token: body.token, active: true, createdAt: Date.now() };
      await this.state.storage.put("meta", this.meta);
      return json({ ok: true });
    }

    if (url.pathname === "/internal/ticket" && request.method === "POST") {
      const token = bearerToken(request);
      if (!this.meta?.active || !token || token !== this.meta.token) {
        return json({ error: "unauthorized" }, 401);
      }
      const ticket = randomBytesToken(24);
      await this.state.storage.put(`caster-ticket:${ticket}`, {
        expiresAt: Date.now() + CAST_TICKET_TTL_MS,
      });
      return json({ ticket, expiresInMs: CAST_TICKET_TTL_MS });
    }

    if (url.pathname === "/internal/status" && request.method === "GET") {
      if (!this.meta?.active) return json({ active: false, exists: false }, 404);
      return json({
        id: this.meta.id,
        active: true,
        viewerCount: this.viewerCount(),
        createdAt: this.meta.createdAt,
      });
    }

    if (url.pathname === "/internal/end" && request.method === "POST") {
      const token = bearerToken(request);
      if (!this.meta?.active || token !== this.meta.token) return json({ error: "unauthorized" }, 401);
      await this.endStream();
      return json({ ok: true });
    }

    if (url.pathname.endsWith("/ws")) return this.handleWebSocket(request, url);
    return json({ error: "not found" }, 404);
  }

  viewerCount() {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.role === "viewer" && session.socket.readyState === 1) count++;
    }
    return count;
  }

  broadcastViewerCount() {
    const payload = JSON.stringify({ type: "viewer_count", count: this.viewerCount() });
    for (const session of this.sessions.values()) {
      if (session.socket.readyState === 1) {
        try { session.socket.send(payload); } catch {}
      }
    }
  }

  sendToSession(id, payload) {
    const session = this.sessions.get(id);
    if (session?.socket.readyState === 1) {
      try { session.socket.send(JSON.stringify(payload)); } catch {}
    }
  }

  sendToCasterOrQueue(viewerId, payload) {
    const caster = this.sessions.get("caster");
    if (caster?.socket.readyState === 1) {
      try {
        caster.socket.send(JSON.stringify({ ...payload, from: viewerId }));
        return;
      } catch {}
    }

    const queue = this.pendingToCaster.get(viewerId) || [];
    if (queue.length < 64) {
      queue.push(payload);
      this.pendingToCaster.set(viewerId, queue);
    }
  }

  flushPendingToCaster() {
    const caster = this.sessions.get("caster");
    if (!caster || caster.socket.readyState !== 1) return;
    for (const [viewerId, queue] of this.pendingToCaster) {
      for (const payload of queue) {
        try {
          caster.socket.send(JSON.stringify({ ...payload, from: viewerId }));
        } catch {
          return;
        }
      }
      this.pendingToCaster.delete(viewerId);
    }
  }

  async handleWebSocket(request, url) {
    if (!this.meta?.active) return json({ error: "stream is not active" }, 404);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "websocket upgrade required" }, 400);
    }

    const role = url.searchParams.get("role");
    if (role !== "caster" && role !== "viewer") return json({ error: "invalid role" }, 400);

    if (role === "caster") {
      const ticket = url.searchParams.get("ticket");
      if (!ticket) return json({ error: "caster ticket required" }, 401);
      const ticketKey = `caster-ticket:${ticket}`;
      const ticketData = await this.state.storage.get(ticketKey);
      await this.state.storage.delete(ticketKey); // One-time ticket, even if expired.
      if (!ticketData || ticketData.expiresAt < Date.now()) {
        return json({ error: "caster ticket expired or invalid" }, 401);
      }
    }

    const pair = new WebSocketPair();
    const server = pair[1];
    const client = pair[0];
    const sessionId = role === "caster" ? "caster" : crypto.randomUUID();

    if (role === "caster") {
      const previousCaster = this.sessions.get("caster");
      if (previousCaster) {
        try { previousCaster.socket.close(4001, "caster reconnected"); } catch {}
      }
    }

    server.accept();
    this.sessions.set(sessionId, { role, socket: server });
    server.send(JSON.stringify({
      type: "welcome",
      role,
      sessionId,
      viewerCount: this.viewerCount(),
    }));

    server.addEventListener("message", (event) => this.handleMessage(sessionId, role, event));
    server.addEventListener("close", () => this.removeSession(sessionId, server));
    server.addEventListener("error", () => this.removeSession(sessionId, server));

    if (role === "caster") this.flushPendingToCaster();
    this.broadcastViewerCount();
    return new Response(null, { status: 101, webSocket: client });
  }

  removeSession(sessionId, socket) {
    // An old socket closing must not delete a newer replacement socket.
    if (this.sessions.get(sessionId)?.socket !== socket) return;
    this.sessions.delete(sessionId);
    if (sessionId !== "caster") this.pendingToCaster.delete(sessionId);
    this.broadcastViewerCount();
  }

  handleMessage(sessionId, role, event) {
    if (typeof event.data !== "string" || event.data.length > MAX_SIGNAL_MESSAGE_BYTES) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (!message || typeof message !== "object") return;

    if (role === "viewer") {
      if (message.type === "offer" && typeof message.sdp === "string") {
        this.sendToCasterOrQueue(sessionId, { type: "offer", sdp: message.sdp });
      } else if (message.type === "ice_candidate" && message.candidate && typeof message.candidate === "object") {
        this.sendToCasterOrQueue(sessionId, { type: "ice_candidate", candidate: message.candidate });
      }
      return;
    }

    if (role === "caster") {
      if (message.type === "answer" && typeof message.to === "string" && typeof message.sdp === "string") {
        this.sendToSession(message.to, { type: "answer", sdp: message.sdp });
      } else if (message.type === "ice_candidate" && typeof message.to === "string" && message.candidate && typeof message.candidate === "object") {
        this.sendToSession(message.to, { type: "ice_candidate", candidate: message.candidate });
      }
    }
  }

  async endStream() {
    this.meta = { ...this.meta, active: false };
    await this.state.storage.put("meta", this.meta);
    for (const session of this.sessions.values()) {
      try { session.socket.send(JSON.stringify({ type: "stream_ended" })); } catch {}
      try { session.socket.close(1000, "stream ended"); } catch {}
    }
    this.sessions.clear();
    this.pendingToCaster.clear();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!requestOriginAllowed(request, env)) {
      return json({ error: "origin not allowed" }, 403);
    }

    const cors = corsHeaders(request);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const withCors = (response) => {
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) headers.set(key, value);
      return new Response(response.body, { status: response.status, headers });
    };

    const streamMatch = url.pathname.match(/^\/api\/streams\/([^/]+)(\/(?:end|ws|caster-ticket))?$/);

    if (url.pathname === "/api/streams" && request.method === "POST") {
      if (!request.headers.get("Content-Type")?.includes("application/json")) {
        return withCors(json({ error: "content-type must be application/json" }, 415));
      }
      const id = randomStreamId();
      const token = randomBytesToken();
      const stub = env.STREAM_SESSIONS.get(env.STREAM_SESSIONS.idFromName(id));
      const initResponse = await stub.fetch(new Request("http://do/internal/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, token }),
      }));
      if (!initResponse.ok) return withCors(json({ error: "could not create stream" }, 500));
      return withCors(json({
        id,
        token,
        websocketUrl: `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}/api/streams/${id}/ws`,
      }, 201));
    }

    if (url.pathname === "/api/streams" && request.method !== "POST") {
      return withCors(json({ error: "method not allowed" }, 405));
    }

    if (streamMatch) {
      const id = streamMatch[1];
      const action = streamMatch[2] || "";
      if (!/^[A-Za-z0-9_-]{16,24}$/.test(id)) return withCors(json({ error: "invalid stream id" }, 400));
      const stub = env.STREAM_SESSIONS.get(env.STREAM_SESSIONS.idFromName(id));

      if (!action && request.method === "GET") {
        const response = await stub.fetch(new Request("http://do/internal/status"));
        return withCors(new Response(response.body, {
          status: response.status,
          headers: { "content-type": "application/json" },
        }));
      }

      if (action === "/caster-ticket" && request.method === "POST") {
        const token = bearerToken(request);
        if (!token) return withCors(json({ error: "authorization required" }, 401));
        const response = await stub.fetch(new Request("http://do/internal/ticket", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        }));
        return withCors(new Response(response.body, {
          status: response.status,
          headers: { "content-type": "application/json" },
        }));
      }

      if (action === "/end" && request.method === "POST") {
        const token = bearerToken(request);
        if (!token) return withCors(json({ error: "authorization required" }, 401));
        const response = await stub.fetch(new Request("http://do/internal/end", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        }));
        return withCors(new Response(response.body, {
          status: response.status,
          headers: { "content-type": "application/json" },
        }));
      }

      if (action === "/ws" && request.method === "GET") return stub.fetch(request);
    }

    return withCors(json({ error: "not found" }, 404));
  },
};
