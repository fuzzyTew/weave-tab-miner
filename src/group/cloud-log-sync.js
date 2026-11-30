// src/group/cloud-log-sync.js — a cloud's log kept by its members themselves: each passes the
// log to peers it meets and new events to all, and keeps its own copy, so the record needs
// no server and outlasts everyone leaving.

export class CloudLogSync {
  /**
   * Keeps `log` (a CloudLog) in step over `session` (anything with send(to, message),
   * onMessage(handler({ from, message })) and onLinksChanged(handler(peerIds)): a
   * PeerSession). On meeting a peer it sends the latest `maxShared` events; new events go
   * to every peer; whatever arrives is checked by the log (each event against its
   * author's signature) before it counts, so a peer can withhold events but not invent
   * them. `storage` (getItem/setItem: localStorage) keeps this device's copy under
   * `storageKey`, so a member coming back has the record even with nobody online.
   * `onChange()` hears when the log grows.
   */
  constructor({ log, session, storage = null, storageKey, maxShared = 2000, onChange = () => {} }) {
    Object.assign(this, { log, session, storage, storageKey, maxShared, onChange });
    this.met = new Set(); // peers already sent the log
  }

  /** Reads this device's copy back, then starts passing events. */
  async start() {
    for (const event of this.saved()) await this.log.add(event);
    this.session.onMessage(({ message }) => {
      if (message?.kind === 'cloud-log' && Array.isArray(message.events)) this.take(message.events);
    });
    this.session.onLinksChanged((peerIds) => this.meet(peerIds));
    this.meet(this.session.linkedMembers?.() ?? []);
    this.onChange();
  }

  saved() {
    try {
      return JSON.parse(this.storage?.getItem(this.storageKey) ?? '[]');
    } catch {
      return [];
    }
  }

  save() {
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify(this.log.since(Math.max(0, this.log.events.length - this.maxShared))));
    } catch {
      // storage full or refused: the copy in memory still serves this visit
    }
  }

  meet(peerIds) {
    const events = this.log.since(Math.max(0, this.log.events.length - this.maxShared));
    for (const peerId of peerIds) {
      if (this.met.has(peerId)) continue;
      this.met.add(peerId);
      if (events.length) this.session.send(peerId, { kind: 'cloud-log', events }).catch(() => this.met.delete(peerId));
    }
    for (const peerId of this.met) if (!peerIds.includes(peerId)) this.met.delete(peerId); // sent again on return
  }

  async take(events) {
    let added = 0;
    for (const event of events.slice(-this.maxShared)) if ((await this.log.add(event)) === null) added++;
    if (added) {
      this.save();
      this.onChange();
    }
  }

  /** Adds this member's own new event, and sends it to every peer. */
  async publish(event) {
    const problem = await this.log.add(event);
    if (problem) throw new Error(`the event was refused: ${problem}`);
    this.save();
    this.onChange();
    if ((this.session.linkedMembers?.() ?? []).length) await this.session.send(null, { kind: 'cloud-log', events: [event] }).catch(() => {});
  }
}
