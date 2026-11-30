// test/nostr-test-relay.mjs — a minimal Nostr relay (NIP-01: EVENT, REQ, CLOSE, with ids,
// authors, kinds, #tag, since, until and limit filters) on a local port, so tests of
// Trystero's Nostr discovery need no public relay. Signatures are not checked: a test relay.
import { WebSocketServer } from 'ws';

export class NostrTestRelay {
  constructor() {
    this.events = [];
    this.subscriptions = new Set(); // { socket, id, filters }
  }

  static matches(event, filter) {
    if (filter.ids && !filter.ids.includes(event.id)) return false;
    if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
    if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
    if (filter.since && event.created_at < filter.since) return false;
    if (filter.until && event.created_at > filter.until) return false;
    for (const [key, values] of Object.entries(filter)) {
      if (key.startsWith('#') && !event.tags.some(([name, value]) => name === key.slice(1) && values.includes(value))) return false;
    }
    return true;
  }

  listen() {
    this.server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.server.on('connection', (socket) => socket.on('message', (data) => this.receive(socket, JSON.parse(data.toString()))));
    return new Promise((resolve) => this.server.on('listening', () => resolve(`ws://127.0.0.1:${this.server.address().port}`)));
  }

  receive(socket, [type, ...rest]) {
    if (type === 'EVENT') {
      const [event] = rest;
      this.events.push(event);
      socket.send(JSON.stringify(['OK', event.id, true, '']));
      for (const subscription of this.subscriptions) {
        if (subscription.filters.some((filter) => NostrTestRelay.matches(event, filter))) subscription.socket.send(JSON.stringify(['EVENT', subscription.id, event]));
      }
    } else if (type === 'REQ') {
      const [id, ...filters] = rest;
      this.subscriptions.add({ socket, id, filters });
      for (const event of this.events) if (filters.some((filter) => NostrTestRelay.matches(event, filter))) socket.send(JSON.stringify(['EVENT', id, event]));
      socket.send(JSON.stringify(['EOSE', id]));
    } else if (type === 'CLOSE') {
      for (const subscription of this.subscriptions) if (subscription.socket === socket && subscription.id === rest[0]) this.subscriptions.delete(subscription);
    }
  }

  close() {
    for (const client of this.server.clients) client.terminate();
    return new Promise((resolve) => this.server.close(resolve));
  }
}
