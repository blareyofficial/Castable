const configuredApi = (window.CASTABLE_CONFIG && window.CASTABLE_CONFIG.apiBaseUrl || "").replace(/\/$/, "");
const apiBase = configuredApi || window.location.origin;

function apiUrl(path) {
  return `${apiBase}${path}`;
}

function websocketUrl(path) {
  return apiUrl(path).replace(/^http/, "ws");
}

function setStatus(kind, text) {
  const dot = document.querySelector("#status-dot");
  const statusText = document.querySelector("#status-text");
  if (dot) dot.className = `status-dot ${kind || ""}`;
  if (statusText) statusText.textContent = text;
}

async function api(path, options = {}) {
  const response = await fetch(apiUrl(path), options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

const rtcConfig = {
  iceServers: window.CASTABLE_CONFIG?.iceServers || [
    { urls: "stun:stun.l.google.com:19302" },
  ],
};

function dashboard() {
  const startButton = document.querySelector("#start-button");
  const endButton = document.querySelector("#end-button");
  if (!startButton) return;

  let streamId = null;
  let casterToken = null;
  let mediaStream = null;
  let socket = null;
  let ending = false;
  const peerConnections = new Map();

  const errorElement = document.querySelector("#error");
  function showError(message) {
    if (errorElement) errorElement.textContent = message || "";
  }

  function createPeer(viewerId) {
    if (peerConnections.has(viewerId)) return peerConnections.get(viewerId);
    const pc = new RTCPeerConnection(rtcConfig);
    peerConnections.set(viewerId, pc);

    if (mediaStream) {
      for (const track of mediaStream.getTracks()) pc.addTrack(track, mediaStream);
    }
    pc.onicecandidate = ({ candidate }) => {
      if (candidate && socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "ice_candidate", to: viewerId, candidate: candidate.toJSON() }));
      }
    };
    pc.onconnectionstatechange = () => {
      if (["failed", "closed"].includes(pc.connectionState)) {
        pc.close();
        if (peerConnections.get(viewerId) === pc) peerConnections.delete(viewerId);
      }
    };
    return pc;
  }

  function openCasterSocket() {
    return new Promise((resolve, reject) => {
      let welcomed = false;
      const timeout = setTimeout(() => {
        if (!welcomed) {
          try { socket?.close(); } catch {}
          reject(new Error("Timed out connecting to Castable signalling."));
        }
      }, 12_000);

      socket = new WebSocket(websocketUrl(
        `/api/streams/${streamId}/ws?role=caster&ticket=${encodeURIComponent(window.__castableTicket)}`
      ));
      socket.onopen = () => setStatus("", "Connecting…");
      socket.onerror = () => {
        showError("The live signalling connection encountered an error.");
        if (!welcomed) {
          clearTimeout(timeout);
          reject(new Error("Could not connect to the Castable Worker."));
        }
      };
      socket.onclose = () => {
        if (!welcomed) {
          clearTimeout(timeout);
          reject(new Error("The Castable signalling connection closed before it was ready."));
        } else if (streamId && !ending) {
          setStatus("error", "Signalling disconnected");
        }
      };
      socket.onmessage = async ({ data }) => {
        let message;
        try { message = JSON.parse(data); } catch { return; }

        if (message.type === "welcome" && message.role === "caster") {
          if (!welcomed) {
            welcomed = true;
            clearTimeout(timeout);
            setStatus("active", "Live");
            resolve();
          }
        }
        if (message.type === "viewer_count") {
          document.querySelector("#viewer-count").textContent = message.count;
        }
        if (message.type === "stream_ended") stopLocalStream();

        if (message.type === "offer" && typeof message.sdp === "string") {
          try {
            const pc = createPeer(message.from);
            await pc.setRemoteDescription({ type: "offer", sdp: message.sdp });
            for (const candidate of pc.pendingCandidates || []) await pc.addIceCandidate(candidate);
            pc.pendingCandidates = [];
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            if (socket?.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: "answer", to: message.from, sdp: pc.localDescription.sdp }));
            }
          } catch (error) {
            showError(`Could not connect viewer: ${error.message}`);
          }
        }
        if (message.type === "ice_candidate" && message.candidate) {
          const pc = peerConnections.get(message.from);
          if (pc) {
            if (pc.remoteDescription) {
              try { await pc.addIceCandidate(message.candidate); } catch {}
            } else {
              pc.pendingCandidates = [...(pc.pendingCandidates || []), message.candidate];
            }
          }
        }
      };
    });
  }

  async function endStream() {
    if (ending) return;
    ending = true;
    if (streamId && casterToken) {
      try {
        await api(`/api/streams/${streamId}/end`, {
          method: "POST",
          headers: { Authorization: `Bearer ${casterToken}` },
        });
      } catch (error) {
        showError(error.message);
      }
    }
    stopLocalStream();
  }

  function stopLocalStream() {
    for (const pc of peerConnections.values()) pc.close();
    peerConnections.clear();
    if (mediaStream) mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
    if (socket) socket.close();
    socket = null;
    streamId = null;
    casterToken = null;
    window.__castableTicket = null;
    ending = false;
    document.querySelector("#preview").srcObject = null;
    document.querySelector("#preview-empty").classList.remove("hidden");
    document.querySelector("#share-box").hidden = true;
    endButton.hidden = true;
    startButton.hidden = false;
    document.querySelector("#control-title").textContent = "Create a stream";
    document.querySelector("#control-description").textContent = "Choose a browser tab. Castable will create a private streaming link.";
    document.querySelector("#viewer-count").textContent = "0";
    setStatus("", "Ready");
  }

  startButton.addEventListener("click", async () => {
    startButton.disabled = true;
    showError("");
    try {
      const created = await api("/api/streams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      streamId = created.id;
      casterToken = created.token;

      mediaStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 60 } },
        audio: true,
      });
      const preview = document.querySelector("#preview");
      preview.srcObject = mediaStream;
      document.querySelector("#preview-empty").classList.add("hidden");
      for (const track of mediaStream.getTracks()) {
        track.addEventListener("ended", () => endStream(), { once: true });
      }

      // Exchange the long-lived bearer token for a short-lived, one-use WS ticket.
      const ticket = await api(`/api/streams/${streamId}/caster-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${casterToken}` },
      });
      window.__castableTicket = ticket.ticket;
      await openCasterSocket(); // Do not publish the viewer URL until signalling is ready.

      startButton.hidden = true;
      endButton.hidden = false;
      document.querySelector("#control-title").textContent = "You are live";
      document.querySelector("#control-description").textContent = "Keep this page open. Share the link with anyone who should watch.";
      const shareUrl = `${window.location.origin}/viewer.html?id=${encodeURIComponent(streamId)}`;
      document.querySelector("#share-url").value = shareUrl;
      document.querySelector("#share-box").hidden = false;
    } catch (error) {
      if (streamId && casterToken) {
        try {
          await api(`/api/streams/${streamId}/end`, {
            method: "POST",
            headers: { Authorization: `Bearer ${casterToken}` },
          });
        } catch {}
      }
      stopLocalStream();
      showError(error.name === "NotAllowedError" ? "Tab sharing permission was not granted." : error.message);
    } finally {
      startButton.disabled = false;
    }
  });

  endButton.addEventListener("click", endStream);
  document.querySelector("#copy-button").addEventListener("click", async () => {
    const input = document.querySelector("#share-url");
    try {
      await navigator.clipboard.writeText(input.value);
      document.querySelector("#copy-button").textContent = "Copied";
    } catch {
      input.select();
      showError("Clipboard access was blocked. Copy the selected link manually.");
    }
  });
}

function viewer() {
  const video = document.querySelector("#viewer-video");
  if (!video) return;
  const streamId = new URL(window.location.href).searchParams.get("id");
  const errorElement = document.querySelector("#viewer-error");
  const statusText = document.querySelector("#connection-text");
  const statusDot = document.querySelector("#connection-status");
  const placeholder = document.querySelector("#viewer-placeholder");
  let socket = null;
  let pc = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let stopped = false;

  function setConnection(kind, text) {
    statusDot.className = `status-dot ${kind || ""}`;
    statusText.textContent = text;
  }

  function showError(message) {
    errorElement.textContent = message;
  }

  function createPeerConnection() {
    pc = new RTCPeerConnection(rtcConfig);
    pc.ontrack = (event) => {
      video.srcObject = event.streams[0] || new MediaStream([event.track]);
      placeholder.classList.add("hidden");
      setConnection("active", "Live");
    };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate && socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "ice_candidate", candidate: candidate.toJSON() }));
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") setConnection("error", "Connection failed");
      if (pc.connectionState === "disconnected") setConnection("", "Reconnecting…");
    };
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });
  }

  async function makeOffer() {
    if (!pc) createPeerConnection();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "offer", sdp: pc.localDescription.sdp }));
    }
  }

  function connect() {
    if (stopped) return;
    if (!streamId) {
      showError("Missing stream id.");
      setConnection("error", "Invalid link");
      return;
    }
    socket = new WebSocket(websocketUrl(`/api/streams/${encodeURIComponent(streamId)}/ws?role=viewer`));
    socket.onopen = async () => {
      setConnection("", "Waiting for cast");
      if (pc) pc.close();
      createPeerConnection();
      try { await makeOffer(); } catch (error) { showError(error.message); }
    };
    socket.onmessage = async ({ data }) => {
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (message.type === "answer" && pc) {
        try {
          await pc.setRemoteDescription({ type: "answer", sdp: message.sdp });
          for (const candidate of pc.pendingCandidates || []) await pc.addIceCandidate(candidate);
          pc.pendingCandidates = [];
        } catch (error) { showError(error.message); }
      }
      if (message.type === "ice_candidate" && pc) {
        if (pc.remoteDescription) {
          try { await pc.addIceCandidate(message.candidate); } catch {}
        } else {
          pc.pendingCandidates = [...(pc.pendingCandidates || []), message.candidate];
        }
      }
      if (message.type === "stream_ended") {
        stopped = true;
        clearTimeout(reconnectTimer);
        setConnection("error", "Stream ended");
        placeholder.classList.remove("hidden");
        placeholder.textContent = "This stream has ended.";
        socket.close();
      }
    };
    socket.onclose = () => {
      if (!stopped && reconnectAttempts < 5) {
        reconnectAttempts++;
        setConnection("", "Reconnecting…");
        reconnectTimer = setTimeout(connect, Math.min(1000 * reconnectAttempts, 5000));
      }
    };
  }

  if (!streamId) {
    showError("Missing stream id.");
    setConnection("error", "Invalid link");
    return;
  }

  api(`/api/streams/${encodeURIComponent(streamId)}`)
    .then((status) => {
      if (!status.active) throw new Error("Stream is not active.");
      connect();
    })
    .catch((error) => {
      showError(error.message);
      setConnection("error", "Unavailable");
    });
}

dashboard();
viewer();
