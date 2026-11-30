// src/peers/relay-mesh.js — a mesh through a relay server (apps/node/cloud-server.mjs): plain
// HTTPS out to the server, which every network allows, so members behind any firewall meet.
import { Bytes } from '../core/bytes.js';

export class RelayMesh {
  /**
   * The mesh shape (see MemoryMeshHub) over a relay at `serverUrl`: this member listens on
   * a server-sent event stream (GET /relay/listen) and sends with POST /relay/send; the
   * server passes each message to the member it names (or to every member listening) and
   * tells each listener who else is listening.
   *
   * The server cannot read what members say to one another (AuthenticatedMesh seals it)
   * or forge it (it is signed), but it sees who talks to whom, and it could drop messages:
   * use several relays, or direct links (FallbackMesh), where that matters. To listen as
   * a member, this one signs "listen <member id> <time>" with `identity`, so nobody else
   * can take its deliveries. A dropped stream is reopened, waiting `retryMs` and doubling
   * up to `maxRetryMs`. `fetchImpl` is for tests.
   */
  constructor({ serverUrl, identity, retryMs = 1000, maxRetryMs = 30_000, fetchImpl = globalThis.fetch.bind(globalThis) }) {
    Object.assign(this, { serverUrl: serverUrl.replace(/\/+$/, ''), identity, retryMs, maxRetryMs, fetchImpl });
    this.selfId = Bytes.toHex(identity.ownerBytes);
    this.listening = [];
    this.messageHandlers = [];
    this.peerHandlers = [];
    this.closed = false;
    this.connected = this.listen();
  }

  peerIds() {
    return this.listening.filter((memberId) => memberId !== this.selfId);
  }

  onMessage(handler) {
    this.messageHandlers.push(handler);
  }

  onPeers(handler) {
    this.peerHandlers.push(handler);
  }

  send(to, message) {
    return this.fetchImpl(`${this.serverUrl}/relay/send`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.selfId, to, message }),
    }).then((response) => {
      if (!response.ok) throw new Error(`the relay refused: ${response.status}`);
    });
  }

  /** The listen request's proof: this member's signature over "listen <id> <time>". */
  async listenUrl() {
    const at = Date.now();
    const signature = await this.identity.sign(new TextEncoder().encode(`listen ${this.selfId} ${at}`));
    return `${this.serverUrl}/relay/listen?member=${this.selfId}&at=${at}&signature=${Bytes.toBase64Url(signature)}`;
  }

  /** Keeps a stream open until close(); resolves once the first one opens (or fails to). */
  listen() {
    return new Promise((firstOpen) => {
      const loop = async () => {
        let wait = this.retryMs;
        while (!this.closed) {
          try {
            this.abort = new AbortController();
            const response = await this.fetchImpl(await this.listenUrl(), { signal: this.abort.signal, headers: { accept: 'text/event-stream' } });
            if (!response.ok) throw new Error(`listening refused: ${response.status}`);
            firstOpen(true);
            wait = this.retryMs;
            await this.readEvents(response.body);
          } catch (error) {
            if (this.closed) break;
            this.lastError = error.message;
            firstOpen(false);
          }
          if (!this.closed) await new Promise((resolve) => setTimeout(resolve, wait));
          wait = Math.min(wait * 2, this.maxRetryMs);
        }
      };
      loop();
    });
  }

  /** Reads server-sent events ("data: <json>" lines, a blank line after each). */
  async readEvents(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffered += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffered.indexOf('\n\n')) >= 0) {
        const event = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const data = event.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
        if (data) this.deliver(JSON.parse(data));
      }
    }
  }

  deliver(event) {
    if (Array.isArray(event.listening)) {
      this.listening = event.listening;
      const peerIds = this.peerIds();
      this.peerHandlers.forEach((handler) => handler(peerIds));
    } else if (typeof event.from === 'string') {
      this.messageHandlers.forEach((handler) => handler({ from: event.from, message: event.message }));
    }
  }

  close() {
    this.closed = true;
    this.abort?.abort();
  }
}
