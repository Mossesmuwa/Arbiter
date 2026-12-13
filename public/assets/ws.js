import { uid } from "./util.js";

/**
 * WebSocket transport for the Arbiter control panel.
 * Token is sent only in the hello frame, never in the URL.
 */
export class ArbiterSocket {
  constructor({
    token,
    port,
    clientId,
    clientVersion = "0.1.0",
    onMessage = () => {},
    onStatus = () => {},
    onLatency = () => {},
  }) {
    this.token = token;
    this.port = port;
    this.clientId = clientId;
    this.clientVersion = clientVersion;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onLatency = onLatency;

    this.ws = null;
    this.attempt = 0;
    this.helloOk = false;
    this.fatal = false;
    this.closedByUser = false;
    this.retryTimer = 0;
    this.helloTimer = 0;
    this.heartbeatTimer = 0;
    this.lastInbound = 0;
    this.pendingPing = null;
    this.wasConnected = false;
  }

  get url() {
    return `ws://127.0.0.1:${this.port}/ws`;
  }

  get connected() {
    return this.helloOk && this.ws?.readyState === WebSocket.OPEN;
  }

  connect() {
    if (this.closedByUser) return;
    this.clearRetry();
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

    this.fatal = false;
    this.helloOk = false;
    this.emitStatus(this.attempt > 0 || this.wasConnected ? "reconnecting" : "connecting", {
      attempt: this.attempt,
      url: this.url,
    });

    let socket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      this.emitStatus("offline", { message: error?.message || "Could not create WebSocket" });
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    this.helloTimer = window.setTimeout(() => {
      if (!this.helloOk && this.ws === socket) {
        this.emitStatus("offline", { message: "The service did not answer the handshake." });
        try { socket.close(); } catch { /* ignore */ }
      }
    }, 10000);

    socket.addEventListener("open", () => {
      if (this.ws !== socket) return;
      this.emitStatus("authenticating", { attempt: this.attempt });
      this.rawSend({
        type: "hello",
        v: 1,
        ts: Date.now(),
        role: "control",
        clientId: this.clientId,
        token: this.token,
        client: { name: "Arbiter Control", version: this.clientVersion },
      });
    });

    socket.addEventListener("message", (event) => this.handleMessage(event, socket));

    socket.addEventListener("close", (event) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearTimers();
      const wasHello = this.helloOk;
      this.helloOk = false;
      if (this.closedByUser) {
        this.emitStatus("closed", { code: event.code });
        return;
      }
      if (this.fatal) return;
      this.emitStatus("offline", {
        code: event.code,
        reason: event.reason || "",
        message: wasHello ? "The connection to the service closed." : "Could not reach the Arbiter service.",
      });
      this.scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      // The close handler performs retry/backoff. Browsers do not expose error detail.
    });
  }

  handleMessage(event, socket) {
    if (this.ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    this.lastInbound = Date.now();

    if (msg.type === "hello.ok") {
      clearTimeout(this.helloTimer);
      this.helloOk = true;
      this.fatal = false;
      this.attempt = 0;
      this.wasConnected = true;
      this.startHeartbeat();
      this.emitStatus("connected", { hello: msg });
      this.onMessage(msg);
      return;
    }

    if (msg.type === "hello.error") {
      clearTimeout(this.helloTimer);
      this.fatal = true;
      this.helloOk = false;
      this.emitStatus("fatal", { code: msg.code, message: msg.message });
      this.onMessage(msg);
      try { socket.close(); } catch { /* ignore */ }
      return;
    }

    if (msg.type === "pong") {
      if (this.pendingPing && msg.nonce === this.pendingPing.nonce) {
        const latency = Math.max(0, Date.now() - this.pendingPing.at);
        this.pendingPing = null;
        this.onLatency(latency);
      }
      this.onMessage(msg);
      return;
    }

    this.onMessage(msg);
  }

  rawSend(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  send(type, payload = {}) {
    if (!this.connected) return false;
    return this.rawSend({ ...payload, type, ts: Date.now() });
  }

  ping() {
    if (!this.connected) return false;
    const nonce = uid("ping");
    this.pendingPing = { nonce, at: Date.now() };
    return this.send("ping", { nonce });
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.lastInbound = Date.now();
    this.heartbeatTimer = window.setInterval(() => {
      if (!this.connected) return;
      if (Date.now() - this.lastInbound > 55000) {
        try { this.ws?.close(); } catch { /* ignore */ }
        return;
      }
      this.ping();
    }, 20000);
  }

  stopHeartbeat() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = 0;
    this.pendingPing = null;
  }

  scheduleReconnect() {
    if (this.closedByUser) return;
    this.clearRetry();
    this.attempt += 1;
    const base = Math.min(15000, 700 * (2 ** Math.min(this.attempt - 1, 5)));
    const delay = Math.round(base * (0.85 + Math.random() * 0.3));
    this.emitStatus("reconnecting", { attempt: this.attempt, delay });
    this.retryTimer = window.setTimeout(() => this.connect(), delay);
  }

  reconnectNow() {
    if (this.closedByUser) return;
    this.clearRetry();
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this.attempt = 0;
    this.connect();
  }

  emitStatus(kind, detail = {}) {
    try { this.onStatus(kind, detail); } catch { /* ignore */ }
  }

  clearRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = 0;
  }

  clearTimers() {
    clearTimeout(this.helloTimer);
    this.helloTimer = 0;
    this.stopHeartbeat();
  }

  close() {
    this.closedByUser = true;
    this.clearRetry();
    this.clearTimers();
    this.helloOk = false;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }
}
