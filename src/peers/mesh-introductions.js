// src/peers/mesh-introductions.js — once a device is linked to one member, it is introduced to
// the rest: each member tells a new peer whom else it is linked to, and their signals pass
// through it until the new links are made.

export class MeshIntroductions {
  /**
   * Joins `links` (a WebRtcMesh) and `members` (the AuthenticatedMesh over it): signals
   * the WebRtcMesh makes travel as signed { kind: 'signal' } messages (through a peer both
   * are linked to, until linked directly), and when a link opens each side sends the
   * other { kind: 'peers', ids } (whom else it is linked to), and tells its other peers
   * about the newcomer with { kind: 'peers', ids: [newcomer], dial: false }, so they will
   * take its signals. The newcomer offers links to those it lacks; members already linked
   * only answer, so two members never both offer,
   * except two newcomers at once, which WebRtcMesh settles. `vouch(ids, byMemberId)` is
   * told whom a member introduces, before any link is tried: a roster that trusts
   * members' introductions adds them there.
   */
  constructor({ links, members, vouch = () => {} }) {
    Object.assign(this, { links, members, vouch });
    this.told = new Set(); // peers already sent our list
    links.onSignal((to, signal) => members.send(to, { kind: 'signal', signal }).catch(() => {}));
    members.onMessage(({ from, message }) => this.receive(from, message));
    links.onPeers((peerIds) => this.tellNewPeers(peerIds));
  }

  tellNewPeers(peerIds) {
    for (const peerId of peerIds) {
      if (this.told.has(peerId)) continue;
      this.told.add(peerId);
      const others = peerIds.filter((other) => other !== peerId);
      this.members.send(peerId, { kind: 'peers', ids: others }).catch(() => {});
      for (const other of others) this.members.send(other, { kind: 'peers', ids: [peerId], dial: false }).catch(() => {});
    }
    for (const peerId of this.told) if (!peerIds.includes(peerId)) this.told.delete(peerId); // told again if relinked
  }

  receive(from, message) {
    if (message?.kind === 'signal') {
      this.links.receiveSignal(from, message.signal).catch(() => {});
    } else if (message?.kind === 'peers' && Array.isArray(message.ids)) {
      this.vouch(message.ids.filter((peerId) => typeof peerId === 'string'), from);
      if (message.dial === false) return;
      const linked = new Set([...this.links.links.keys(), this.links.selfId]);
      for (const peerId of message.ids) {
        if (!linked.has(peerId) && this.members.isMember(peerId)) this.links.connect(peerId).catch(() => {});
      }
    }
  }
}
