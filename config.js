// Set this to the deployed Worker URL (for example:
// https://castable-worker.your-subdomain.workers.dev).
// Leave empty only if the Worker is routed on the same origin as Pages.
//
// Optional: add TURN servers here for networks where STUN-only connectivity
// fails. Do not commit long-lived TURN credentials to a public repository;
// use short-lived credentials from a trusted backend for production.
window.CASTABLE_CONFIG = {
  apiBaseUrl: "",
  // iceServers: [
  //   { urls: "stun:stun.l.google.com:19302" },
  //   { urls: "turn:turn.example.com:3478", username: "TEMP_USERNAME", credential: "TEMP_CREDENTIAL" }
  // ]
};
