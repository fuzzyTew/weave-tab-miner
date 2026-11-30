// src/peers/webrtc-mesh.js — a mesh of direct browser-to-browser links (WebRTC data channels),
// made from signals carried some other way: an invite code, or another peer passing them on.

export class WebRtcMesh {
  /**
   * The mesh shape (see MemoryMeshHub), over one RTCPeerConnection and data channel per
   * peer. Making a link takes an offer one way and an answer back, called signals here;
   * this class only makes and takes them (onSignal, receiveSignal), so how they travel
   * is up to the caller: WebRtcInvite codes for the first link, AuthenticatedMesh
   * (through a peer both are linked to) for the rest.
   *
   * Each signal is complete (non-trickle ICE: candidates gathered first, for at most
   * `iceWaitMs`), so a link needs one offer and one answer. `iceServers` names STUN
   * servers that tell a device its public address, needed to link across the internet;
   * none are set by default, so links work on one network until a caller chooses some
   * (and devices behind strict NATs would need a TURN relay, which this does not set up).
   * When both peers offer at once, the one with the higher id gives way (WebRTC's
   * "perfect negotiation" polite peer). `PeerConnection` is RTCPeerConnection, given
   * for tests and for Node (which has none built in).
   *
   * Data channels cap each message (256 KiB in Chromium; less in some browsers), and a
   * block with its chunks is larger, so messages longer than `fragmentChars` travel as
   * numbered fragments ({ fragment: id, index, count, text }) and are joined on arrival.
   * 16 KiB is the size every implementation takes. Fragments arrive before any signature
   * is checked, so a message of more than `maxFragments` of them is dropped, and only one
   * unfinished message is kept per link: a stranger cannot fill memory.
   */
  constructor({ selfId, iceServers = [], iceWaitMs = 2000, fragmentChars = 16_384, maxFragments = 1024, PeerConnection = globalThis.RTCPeerConnection }) {
    Object.assign(this, { selfId, iceServers, iceWaitMs, fragmentChars, maxFragments, PeerConnection });
    this.nextFragmentId = 0;
    this.links = new Map(); // peer id -> { connection, channel }
    this.messageHandlers = [];
    this.peerHandlers = [];
    this.signalHandlers = [];
  }

  /** Peers whose data channel is open. */
  peerIds() {
    return [...this.links].filter(([, link]) => link.channel?.readyState === 'open').map(([peerId]) => peerId);
  }

  onMessage(handler) {
    this.messageHandlers.push(handler);
  }

  onPeers(handler) {
    this.peerHandlers.push(handler);
  }

  /** handler(toPeerId, signal): a signal to carry to that peer. */
  onSignal(handler) {
    this.signalHandlers.push(handler);
  }

  peersChanged() {
    const peerIds = this.peerIds();
    this.peerHandlers.forEach((handler) => handler(peerIds));
  }

  send(to, message) {
    const text = JSON.stringify(message);
    const pieces = [];
    if (text.length <= this.fragmentChars) {
      pieces.push(text);
    } else {
      const fragment = `${this.selfId.slice(0, 8)}-${this.nextFragmentId++}`;
      const count = Math.ceil(text.length / this.fragmentChars);
      for (let index = 0; index < count; index++) pieces.push(JSON.stringify({ fragment, index, count, text: text.slice(index * this.fragmentChars, (index + 1) * this.fragmentChars) }));
    }
    for (const peerId of to === null ? this.peerIds() : [to]) {
      const channel = this.links.get(peerId)?.channel;
      if (channel?.readyState !== 'open') throw new Error(`no open link to ${peerId.slice(0, 12)}…`);
      pieces.forEach((piece) => channel.send(piece));
    }
  }

  newLink(peerId) {
    this.links.get(peerId)?.connection.close();
    const link = { connection: new this.PeerConnection({ iceServers: this.iceServers }), channel: null, offering: false };
    link.connection.ondatachannel = (event) => this.useChannel(peerId, link, event.channel);
    link.connection.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(link.connection.connectionState) && this.links.get(peerId) === link) {
        this.links.delete(peerId);
        this.peersChanged();
      }
    };
    this.links.set(peerId, link);
    return link;
  }

  useChannel(peerId, link, channel) {
    link.channel = channel;
    channel.onopen = () => this.peersChanged();
    channel.onclose = () => this.peersChanged();
    const partial = new Map(); // fragment id -> pieces so far (a channel is ordered, so they arrive in order)
    channel.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
        if (typeof message?.fragment === 'string') {
          if (!(message.count <= this.maxFragments)) return;
          if (!partial.has(message.fragment)) partial.clear(); // one unfinished message per link
          const pieces = [...(partial.get(message.fragment) ?? []), message.text];
          if (pieces.length < message.count) {
            partial.set(message.fragment, pieces);
            return;
          }
          partial.delete(message.fragment);
          message = JSON.parse(pieces.join(''));
        }
      } catch {
        return; // not ours
      }
      this.messageHandlers.forEach((handler) => handler({ from: peerId, message }));
    };
  }

  /** Resolves once candidate gathering is done, or after iceWaitMs. */
  gathered(connection) {
    return new Promise((resolve) => {
      if (connection.iceGatheringState === 'complete') return resolve();
      const timer = setTimeout(resolve, this.iceWaitMs);
      connection.addEventListener('icegatheringstatechange', () => {
        if (connection.iceGatheringState === 'complete') {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  }

  emit(toPeerId, signal) {
    this.signalHandlers.forEach((handler) => handler(toPeerId, signal));
  }

  /**
   * Starts a link to `peerId`: makes the offer, given to onSignal handlers unless `quiet`
   * (an invite, whose offer travels as a code instead), and resolved.
   */
  async connect(peerId, { quiet = false } = {}) {
    const link = this.newLink(peerId);
    link.offering = true;
    this.useChannel(peerId, link, link.connection.createDataChannel('weave'));
    await link.connection.setLocalDescription(await link.connection.createOffer());
    await this.gathered(link.connection);
    const signal = { type: 'offer', sdp: link.connection.localDescription.sdp };
    if (!quiet) this.emit(peerId, signal);
    return signal;
  }

  /**
   * Takes a signal from `fromPeerId`: answers an offer (the answer goes to onSignal
   * handlers unless `quiet`, and is resolved), or completes a link with an answer.
   */
  async receiveSignal(fromPeerId, signal, { quiet = false } = {}) {
    if (signal?.type === 'offer') {
      const existing = this.links.get(fromPeerId);
      const glare = existing?.offering && existing.connection.signalingState === 'have-local-offer';
      if (glare && this.selfId < fromPeerId) return null; // both offered: the lower id keeps its own
      const link = this.newLink(fromPeerId);
      await link.connection.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
      await link.connection.setLocalDescription(await link.connection.createAnswer());
      await this.gathered(link.connection);
      const answer = { type: 'answer', sdp: link.connection.localDescription.sdp };
      if (!quiet) this.emit(fromPeerId, answer);
      return answer;
    }
    if (signal?.type === 'answer') {
      const link = this.links.get(fromPeerId);
      if (link?.connection.signalingState !== 'have-local-offer') return null; // late, or not asked for
      await link.connection.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
      link.offering = false;
      return null;
    }
    return null;
  }

  /** Renames a link (an invite's placeholder id) once the peer says who it is. */
  renamePeer(fromId, toId) {
    const link = this.links.get(fromId);
    if (!link) return;
    this.links.delete(fromId);
    this.links.set(toId, link);
    this.useChannel(toId, link, link.channel);
  }

  close() {
    for (const { connection } of this.links.values()) connection.close();
    this.links.clear();
    this.peersChanged();
  }
}
