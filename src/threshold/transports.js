// src/threshold/transports.js — how the parties of a threshold protocol reach each other.
// Messages are { from, to, payload }: `to` a party index, or null for every other party;
// `payload` JSON-safe. Protocols never see how they travel.

export class MemoryTransportHub {
  /**
   * Parties in one program (tests, or a page holding several shares to show how it works):
   * each connect() gives a party's transport, and messages pass between them in memory,
   * delivered asynchronously as a network would. A party that connects late still gets
   * every message sent for it before (parties start their side of a run at different
   * moments), so the hub keeps all of them: one hub per run, not for ever.
   */
  constructor() {
    this.parties = new Map(); // party index -> MemoryTransport
    this.sent = []; // every message, for parties that connect after it was sent
  }

  connect(partyIndex) {
    const transport = new MemoryTransport(this, partyIndex);
    this.parties.set(partyIndex, transport);
    for (const message of this.sent) {
      if (MemoryTransportHub.isFor(message, partyIndex)) queueMicrotask(() => transport.receive(message));
    }
    return transport;
  }

  static isFor(message, partyIndex) {
    return partyIndex !== message.from && (message.to === null || message.to === partyIndex);
  }

  deliver(message) {
    this.sent.push(message);
    for (const [index, transport] of this.parties) {
      if (MemoryTransportHub.isFor(message, index)) queueMicrotask(() => transport.receive(message));
    }
  }
}

export class MemoryTransport {
  /** One party's end of a MemoryTransportHub. */
  constructor(hub, partyIndex) {
    Object.assign(this, { hub, partyIndex });
    this.handlers = [];
  }

  send({ to, payload }) {
    this.hub.deliver({ from: this.partyIndex, to, payload: JSON.parse(JSON.stringify(payload)) });
  }

  onMessage(handler) {
    this.handlers.push(handler);
  }

  receive(message) {
    for (const handler of this.handlers) handler(message);
  }

  close() {
    this.hub.parties.delete(this.partyIndex);
  }
}

export class BroadcastChannelTransport {
  /**
   * Parties in tabs of one browser (one origin), over a BroadcastChannel named for the
   * session: a person's phone and laptop need a network transport instead (libp2p, later),
   * but two tabs show the whole protocol running apart. Messages for other sessions or
   * other parties are ignored.
   */
  constructor({ sessionId, partyIndex, channelFactory = (name) => new BroadcastChannel(name) }) {
    Object.assign(this, { sessionId, partyIndex });
    this.channel = channelFactory(`weave-threshold-${sessionId}`);
    this.handlers = [];
    this.channel.onmessage = ({ data }) => {
      if (data?.sessionId !== this.sessionId || data.from === this.partyIndex) return;
      if (data.to !== null && data.to !== this.partyIndex) return;
      for (const handler of this.handlers) handler({ from: data.from, to: data.to, payload: data.payload });
    };
  }

  send({ to, payload }) {
    this.channel.postMessage({ sessionId: this.sessionId, from: this.partyIndex, to, payload });
  }

  onMessage(handler) {
    this.handlers.push(handler);
  }

  close() {
    this.channel.close();
  }
}
