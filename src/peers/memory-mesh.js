// src/peers/memory-mesh.js — peers in one program, for tests: the mesh shape every other mesh
// (WebRtcMesh) has, with nothing in between.

export class MemoryMeshHub {
  /**
   * A mesh moves JSON-safe messages between peers named by id (text), and nothing more:
   * who they are (AuthenticatedMesh) and what they say (ChannelMux) are other layers'.
   * Every mesh has: `selfId`; send(to, message), `to` a peer id or null for every peer;
   * onMessage(handler({ from, message })); peerIds(); onPeers(handler(peerIds)); close().
   * Here join() gives each peer its end, and messages arrive asynchronously, as over a
   * network. Every peer reaches every other unless `canLink(a, b)` says no: a firewall
   * between them, for tests of relaying.
   */
  constructor({ canLink = () => true } = {}) {
    this.canLink = canLink;
    this.meshes = new Map(); // peer id -> MemoryMesh
  }

  join(selfId) {
    const mesh = new MemoryMesh(this, selfId);
    this.meshes.set(selfId, mesh);
    for (const other of this.meshes.values()) other.peersChanged();
    return mesh;
  }

  leave(selfId) {
    this.meshes.delete(selfId);
    for (const other of this.meshes.values()) other.peersChanged();
  }
}

export class MemoryMesh {
  /** One peer's end of a MemoryMeshHub. */
  constructor(hub, selfId) {
    Object.assign(this, { hub, selfId });
    this.messageHandlers = [];
    this.peerHandlers = [];
  }

  peerIds() {
    return [...this.hub.meshes.keys()].filter((peerId) => peerId !== this.selfId && this.hub.canLink(this.selfId, peerId) && this.hub.canLink(peerId, this.selfId));
  }

  send(to, message) {
    const targets = to === null ? this.peerIds() : [to];
    for (const peerId of targets) {
      const target = this.hub.meshes.get(peerId);
      if (!target) throw new Error(`no peer ${peerId} on this mesh`);
      const copy = JSON.parse(JSON.stringify(message)); // as a network would: no shared objects
      queueMicrotask(() => target.messageHandlers.forEach((handler) => handler({ from: this.selfId, message: copy })));
    }
  }

  onMessage(handler) {
    this.messageHandlers.push(handler);
  }

  onPeers(handler) {
    this.peerHandlers.push(handler);
  }

  peersChanged() {
    const peerIds = this.peerIds();
    this.peerHandlers.forEach((handler) => handler(peerIds));
  }

  close() {
    this.hub.leave(this.selfId);
  }
}
