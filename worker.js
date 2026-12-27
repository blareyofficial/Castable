const STREAM_ID_BYTES = 12;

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

function randomStreamId() {
  const bytes = new Uint8Array(STREAM_ID_BYTES);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

function requestOriginAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;

  const configured = (env.ALLOWED_ORIGINS || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (configured.includes("*")) return true;
  if (configured.length) return configured.includes(origin);

  try {
    const url = new URL(origin);
    const requestUrl = new URL(request.url);
    if (origin === requestUrl.origin) return true;
    return url.hostname === "localhost" || url.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  if (!requestOriginAllowed(request, env)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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

    if (url.pathname === "/internal/status") {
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

    if (url.pathname.endsWith("/ws")) {
      return this.handleWebSocket(request, url);
    }

    return json({ error: "not found" }, 404);
  }

  viewerCount() {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.role === "viewer") count++;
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

  sendToRole(role, payload) {
    for (const session of this.sessions.values()) {
      if (session.role === role && session.socket.readyState === 1) {
        session.socket.send(JSON.stringify(payload));
      }
    }
  }

  sendToSession(id, payload) {
    const session = this.sessions.get(id);
    if (session?.socket.readyState === 1) session.socket.send(JSON.stringify(payload));
  }

  async handleWebSocket(request, url) {
    if (!this.meta?.active) return json({ error: "stream is not active" }, 404);
    if (request.headers.get("Upgrade") !== "websocket") return json({ error: "websocket upgrade required" }, 400);

    const role = url.searchParams.get("role");
    if (role !== "caster" && role !== "viewer") return json({ error: "invalid role" }, 400);
    if (role === "caster" && url.searchParams.get("token") !== this.meta.token) {
      return json({ error: "unauthorized" }, 401);
    }

    const pair = new WebSocketPair();
    const server = pair[1];
    const client = pair[0];
    const sessionId = role === "caster" ? "caster" : crypto.randomUUID();

    server.accept();
    this.sessions.set(sessionId, { role, socket: server });
    server.send(JSON.stringify({
      type: "welcome",
      role,
      sessionId: role === "viewer" ? sessionId : "caster",
      viewerCount: this.viewerCount(),
    }));

    server.addEventListener("message", (event) => this.handleMessage(sessionId, role, event));
    server.addEventListener("close", () => {
      this.sessions.delete(sessionId);
      this.broadcastViewerCount();
    });
    server.addEventListener("error", () => {
      this.sessions.delete(sessionId);
      this.broadcastViewerCount();
    });
    this.broadcastViewerCount();

    return new Response(null, { status: 101, webSocket: client });
  }

  handleMessage(sessionId, role, event) {
    if (typeof event.data !== "string" || event.data.length > 16384) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (!message || typeof message !== "object") return;

    if (role === "viewer") {
      if (message.type === "offer" && typeof message.sdp === "string") {
        this.sendToRole("caster", { type: "offer", from: sessionId, sdp: message.sdp });
        return;
      }
      if (message.type === "ice_candidate" && typeof message.candidate === "object") {
        this.sendToRole("caster", { type: "ice_candidate", from: sessionId, candidate: message.candidate });
        return;
      }
    }

    if (role === "caster") {
      if (message.type === "answer" && typeof message.to === "string" && typeof message.sdp === "string") {
        this.sendToSession(message.to, { type: "answer", sdp: message.sdp });
        return;
      }
      if (message.type === "ice_candidate" && typeof message.to === "string" && typeof message.candidate === "object") {
        this.sendToSession(message.to, { type: "ice_candidate", candidate: message.candidate });
        return;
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
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (!requestOriginAllowed(request, env)) {
      return json({ error: "origin not allowed" }, 403);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const withCors = (response) => {
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) headers.set(key, value);
      return new Response(response.body, { status: response.status, headers });
    };

    const streamMatch = url.pathname.match(/^\/api\/streams\/([^/]+)(\/(?:end|ws))?$/);

    if (url.pathname === "/api/streams" && request.method === "POST") {
      if (!request.headers.get("Content-Type")?.includes("application/json")) {
        return withCors(json({ error: "content-type must be application/json" }, 415));
      }
      const id = randomStreamId();
      const token = randomToken();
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
        return withCors(new Response(response.body, { status: response.status, headers: { "content-type": "application/json" } }));
      }

      if (action === "/end" && request.method === "POST") {
        const token = bearerToken(request);
        if (!token) return withCors(json({ error: "authorization required" }, 401));
        const response = await stub.fetch(new Request("http://do/internal/end", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        }));
        return withCors(new Response(response.body, { status: response.status, headers: { "content-type": "application/json" } }));
      }

      if (action === "/ws") {
        return stub.fetch(request);
      }
    }

    return withCors(json({ error: "not found" }, 404));
  },
};
