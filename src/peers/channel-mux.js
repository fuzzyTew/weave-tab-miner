// src/peers/channel-mux.js — many conversations over one mesh: the threshold requests, and
// each protocol run, as transports numbered the way the protocols number their parties.

export class ChannelMux {
  /**
   * Over `mesh` (any mesh; AuthenticatedMesh between devices), carries { channel, to,
   * payload } and hands each channel's messages to the transport opened for it. A
   * transport is what the threshold code takes: send({ to, payload }), onMessage(handler({
   * from, payload })), close(), with parties numbered: `members` lists member ids (mesh
   * peer ids) by number. Messages for a channel not yet opened are kept for it (parties
   * start a run at different moments), up to `backlogLimit` messages per channel and for
   * `backlogMs`, so a run nobody here joins cannot fill memory.
   */
  constructor({ mesh, backlogLimit = 256, backlogMs = 120_000, now = () => Date.now() }) {
    Object.assign(this, { mesh, backlogLimit, backlogMs, now });
    this.open = new Map(); // channel -> ChannelTransport
    this.sendErrors = []; // the most recent few failures to send: { channel, to, error }
    this.backlog = new Map(); // channel -> [{ at, from, message }]
    mesh.onMessage(({ from, message }) => this.receive(from, message));
  }

  receive(from, message) {
    if (typeof message?.channel !== 'string') return;
    const transport = this.open.get(message.channel);
    if (transport) {
      transport.deliver(from, message);
      return;
    }
    const kept = (this.backlog.get(message.channel) ?? []).filter(({ at }) => this.now() - at < this.backlogMs);
    if (kept.length < this.backlogLimit) kept.push({ at: this.now(), from, message });
    this.backlog.set(message.channel, kept);
  }

  /** The transport for `channel`, parties numbered by `members` (member ids in order). */
  transport(channel, members) {
    const transport = new ChannelTransport(this, channel, members);
    this.open.set(channel, transport);
    const kept = this.backlog.get(channel) ?? [];
    this.backlog.delete(channel);
    queueMicrotask(() => kept.forEach(({ from, message }) => transport.deliver(from, message))); // once the caller is listening
    return transport;
  }

  /**
   * A transportFor for ThresholdBlockParty and Cggmp24Engine: run `runIdHex`'s channel,
   * positions mapped to member ids through `signers` (key indices) and `keyMembers`
   * (member ids in key-index order).
   */
  transportFor(keyMembers) {
    return (runIdHex, position, signers) => this.transport(`run/${runIdHex}`, signers.map((keyIndex) => keyMembers[keyIndex]));
  }

  close(channel) {
    this.open.delete(channel);
  }
}

export class ChannelTransport {
  /**
   * One channel of a ChannelMux, as a numbered transport. Messages that arrive before a
   * handler is listening are kept and handed to the first one: a signer opens its run's
   * channel, then sets up its protocol machine (in a worker, taking a while) before it
   * listens, and a message arriving meanwhile was lost (the pool-signing test stalled in
   * about one run in three, each party one message short).
   */
  constructor(mux, channel, members) {
    Object.assign(this, { mux, channel, members });
    this.handlers = [];
    this.waiting = []; // messages that came before any handler
  }

  send({ to, payload }) {
    const memberId = to === null ? null : this.members[to];
    if (to !== null && memberId === undefined) throw new Error(`no party ${to} on channel ${this.channel}`);
    const message = { channel: this.channel, to: memberId, payload };
    for (const member of memberId === null ? this.members.filter((member) => member !== this.mux.mesh.selfId) : [memberId]) {
      // A mesh's send may be asynchronous (signing): a failure is kept, and the protocol's own timeout reports the stall.
      Promise.resolve().then(() => this.mux.mesh.send(member, message)).catch((error) => {
        this.mux.sendErrors = [...this.mux.sendErrors.slice(-19), { channel: this.channel, to: member, error: error.message }];
      });
    }
  }

  deliver(fromMemberId, message) {
    const from = this.members.indexOf(fromMemberId);
    if (from < 0) return; // not a party to this channel
    const delivered = { from, to: message.to === null ? null : this.members.indexOf(message.to), payload: message.payload };
    if (!this.handlers.length) {
      this.waiting.push(delivered);
      return;
    }
    this.handlers.forEach((handler) => handler(delivered));
  }

  onMessage(handler) {
    this.handlers.push(handler);
    const waiting = this.waiting;
    this.waiting = [];
    waiting.forEach((delivered) => handler(delivered));
  }

  close() {
    this.mux.close(this.channel);
  }
}
