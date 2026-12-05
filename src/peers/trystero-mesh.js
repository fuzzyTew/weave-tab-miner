// src/peers/trystero-mesh.js — a mesh found without any server of ours: Trystero meets peers in
// a named room through public relays (Nostr by default) and links them directly by WebRTC.

export class TrysteroMesh {
  /**
   * The mesh shape (see MemoryMeshHub) over a Trystero room: `joinRoom` is Trystero's
   * (the vendored page bundle's `Trystero.joinRoom`, or the npm package in Node, given
   * here so this library imports neither), `appId` names this app among Trystero's users,
   * `roomId` the cloud, and `password` encrypts the room's discovery messages, so relay
   * operators and outsiders cannot read handshakes or join (Trystero derives the key with
   * PBKDF2). `relayUrls` (Trystero 0.27's relayConfig.urls; its own public list when
   * unset), `rtcConfig` (STUN/TURN), `use` (plugins such as
   * `Trystero.scale()`, for rooms of hundreds) and `rtcPolyfill` (an RTCPeerConnection,
   * in Node) pass through to Trystero; `maxReceiveBytes` is raised to 8 MiB, since a
   * block request carries the block's chunks (about half a megabyte).
   *
   * `meetingPlace` ({ appId, roomId }) is where it meets peers: two meshes find each other
   * only with both the same.
   *
   * Peers are named by member id (`selfId`, this member's public key in hex): each peer,
   * on meeting another, says once which member it is, and only after that is it a peer
   * here. That claim is checked by AuthenticatedMesh above, whose signatures it cannot
   * forge, so a peer lying about its id can only fail to be heard; and the first peer to
   * claim an id keeps it until it leaves, so a later impostor cannot take that member's
   * deliveries either (they would be sealed, but the member would stop hearing). Messages ride one
   * Trystero action, which chunks large ones itself.
   */
  /** Where Trystero meets peers: `appId`, then `roomId` (each app's rooms are its own). */
  static meetingPlaceText({ appId, roomId }) {
    return `${appId} → ${roomId}`;
  }

  constructor({ joinRoom, appId, roomId, selfId, password = undefined, relayUrls = undefined, rtcConfig = undefined, use = undefined, rtcPolyfill = undefined, maxReceiveBytes = 8 * 2 ** 20 }) {
    this.selfId = selfId;
    this.meetingPlace = { appId, roomId };
    const relayConfig = relayUrls ? { urls: relayUrls } : undefined;
    const config = Object.fromEntries(Object.entries({ appId, password, relayConfig, rtcConfig, use, rtcPolyfill, maxReceiveBytes, identity: 'none' }).filter(([, value]) => value !== undefined));
    this.room = joinRoom(config, roomId);
    this.memberOf = new Map(); // Trystero peer id -> member id
    this.peerOf = new Map(); // member id -> Trystero peer id
    this.messageHandlers = [];
    this.peerHandlers = [];
    this.hello = this.room.makeAction('weave-member');
    this.messages = this.room.makeAction('weave-message');
    this.hello.onMessage((memberId, context) => this.met(TrysteroMesh.peerIdOf(context), memberId));
    this.messages.onMessage((message, context) => {
      const memberId = this.memberOf.get(TrysteroMesh.peerIdOf(context));
      if (memberId) this.messageHandlers.forEach((handler) => handler({ from: memberId, message }));
    });
    this.room.onPeerJoin((context) => this.hello.send(this.selfId, { target: TrysteroMesh.peerIdOf(context) }));
    this.room.onPeerLeave((context) => {
      const peerId = TrysteroMesh.peerIdOf(context);
      const memberId = this.memberOf.get(peerId);
      this.memberOf.delete(peerId);
      if (memberId && this.peerOf.get(memberId) === peerId) this.peerOf.delete(memberId);
      this.peersChanged();
    });
  }

  /** Trystero 0.27 passes { peerId, userId, … }; older versions passed the peer id alone. */
  static peerIdOf(context) {
    return typeof context === 'string' ? context : context?.peerId;
  }

  met(peerId, memberId) {
    if (typeof memberId !== 'string' || !/^[0-9a-f]{66}$/.test(memberId) || memberId === this.selfId) return;
    if (this.peerOf.has(memberId) && this.peerOf.get(memberId) !== peerId) return; // first claim holds
    this.memberOf.set(peerId, memberId);
    this.peerOf.set(memberId, peerId);
    this.peersChanged();
  }

  peerIds() {
    return [...this.peerOf.keys()];
  }

  send(to, message) {
    const targets = to === null ? [...this.peerOf.values()] : [this.peerOf.get(to)];
    if (targets.includes(undefined)) return Promise.reject(new Error(`not in the room: ${to.slice(0, 12)}…`));
    return Promise.all(targets.map((peerId) => this.messages.send(message, { target: peerId })));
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
    this.room.leave();
  }
}
