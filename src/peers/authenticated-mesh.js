// src/peers/authenticated-mesh.js — a mesh whose every message is signed by its sender's member
// key and checked by each receiver: who said it, that nobody changed it, that it is not a replay.
import { Bytes } from '../core/bytes.js';
import { Secp256k1 } from '../core/secp256k1.js';

export class AuthenticatedMesh {
  /**
   * Wraps `mesh` (whose peer ids are member ids) for the member whose key is `identity`
   * (Secp256k1Key, or anything with ownerBytes and sign(message) → 65 bytes over SHA-256).
   * A member id is its public key in hex, so a signature proves who sent a message
   * without any lookup. `isMember(memberId)` says whose messages to take: the group's
   * roster (GroupMembership), or, while joining, whoever the person chose to connect to.
   *
   * Each message travels as { signed (the JSON text of { from, to, seq, body }),
   * signature }, so the receiver checks exactly what was sent. `seq` only grows (it
   * starts at the clock, in microseconds), and a receiver drops any not above the last it
   * took from that sender: a recorded message cannot be played again.
   *
   * Only connection signals (body.kind 'signal') may travel through another peer, to
   * reach someone not yet linked directly; everything else goes on direct links only,
   * since some protocol messages carry secrets meant for one party (the links themselves
   * are encrypted: WebRTC's DTLS).
   */
  constructor({ mesh, identity, isMember, now = () => Date.now() }) {
    Object.assign(this, { mesh, identity, isMember });
    this.selfId = Bytes.toHex(identity.ownerBytes);
    if (mesh.selfId !== this.selfId) throw new Error('the mesh must be joined under this member\'s id (its public key in hex)');
    this.seq = now() * 1000;
    this.lastSeq = new Map(); // member id -> the highest seq taken from it
    this.handlers = [];
    this.rejected = []; // { from, reason }, the most recent few: what was dropped, and why
    this.sending = Promise.resolve(); // sends in call order: signing is asynchronous, and a later seq overtaking an earlier one would get the earlier dropped
    mesh.onMessage(({ from, message }) => this.receive(from, message));
  }

  peerIds() {
    return this.mesh.peerIds();
  }

  onPeers(handler) {
    this.mesh.onPeers(handler);
  }

  onMessage(handler) {
    this.handlers.push(handler);
  }

  send(to, body) {
    const sent = this.sending.then(() => this.signAndSend(to, body));
    this.sending = sent.catch(() => {});
    return sent;
  }

  async signAndSend(to, body) {
    const signed = JSON.stringify({ from: this.selfId, to, seq: ++this.seq, body });
    const envelope = { signed, signature: Bytes.toBase64Url(await this.identity.sign(new TextEncoder().encode(signed))) };
    const direct = this.mesh.peerIds();
    if (to === null) {
      if (direct.length) this.mesh.send(null, envelope);
    } else if (direct.includes(to)) {
      this.mesh.send(to, envelope);
    } else if (body?.kind === 'signal') {
      for (const peerId of direct) this.mesh.send(peerId, envelope); // whoever is linked to `to` passes it on
    } else {
      throw new Error(`no direct link to ${to.slice(0, 12)}…, and only connection signals may be passed on`);
    }
  }

  reject(from, reason) {
    this.rejected = [...this.rejected.slice(-19), { from, reason }];
  }

  receive(linkFrom, envelope) {
    let claims;
    try {
      claims = JSON.parse(envelope.signed);
      const key = Secp256k1.recoverPublicKey(new TextEncoder().encode(envelope.signed), Bytes.fromBase64Url(envelope.signature));
      if (Bytes.toHex(key) !== claims.from) return this.reject(linkFrom, 'the signature is not the sender\'s');
    } catch (error) {
      return this.reject(linkFrom, `unreadable: ${error.message}`);
    }
    if (!this.isMember(claims.from)) return this.reject(claims.from, 'not a member');
    if (claims.to !== null && claims.to !== this.selfId) {
      // Passing a signal on, unchanged, to the member it is for.
      if (claims.body?.kind === 'signal' && this.mesh.peerIds().includes(claims.to) && claims.from !== claims.to) this.mesh.send(claims.to, envelope);
      return;
    }
    if (claims.to === this.selfId && linkFrom !== claims.from && claims.body?.kind !== 'signal') return this.reject(claims.from, 'passed on by another peer, which only signals may be');
    if (claims.seq <= (this.lastSeq.get(claims.from) ?? 0)) return this.reject(claims.from, 'a replay, or out of order');
    this.lastSeq.set(claims.from, claims.seq);
    this.handlers.forEach((handler) => handler({ from: claims.from, message: claims.body }));
  }

  close() {
    this.mesh.close();
  }
}
