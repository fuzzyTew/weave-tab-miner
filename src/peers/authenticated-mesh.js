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
   * A message for one member is sealed for it: encrypted with AES-GCM under a key both
   * derive from their member keys (ECDH; `identity.sharedSecret`), its sender and
   * receiver bound in as associated data, then signed in sealed form. So it may travel
   * through any peer or relay server, which can check who sent it and pass it on but
   * cannot read or change it; a member not linked to the receiver sends it through its
   * peers, and whichever is linked to the receiver passes it on. Relays still see who
   * talks to whom, when and how much. Messages for everyone are signed, not sealed: in
   * the protocols they are public to all parties anyway.
   */
  constructor({ mesh, identity, isMember, now = () => Date.now() }) {
    Object.assign(this, { mesh, identity, isMember });
    this.selfId = Bytes.toHex(identity.ownerBytes);
    if (mesh.selfId !== this.selfId) throw new Error('the mesh must be joined under this member\'s id (its public key in hex)');
    this.seq = now() * 1000;
    this.lastSeq = new Map(); // member id -> the highest seq taken from it
    this.handlers = [];
    this.rejected = []; // { from, reason }, the most recent few: what was dropped, and why
    this.pairKeys = new Map(); // member id -> AES-GCM CryptoKey shared with it
    this.delivering = new Map(); // member id -> the promise of its last message's delivery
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

  static PURPOSE = 'weave-tab-miner peers v1: sealing';

  /** The AES-GCM key shared with `memberId` (made once). */
  pairKey(memberId) {
    if (!this.pairKeys.has(memberId)) {
      const secret = this.identity.sharedSecret(Bytes.fromHex(memberId), AuthenticatedMesh.PURPOSE);
      this.pairKeys.set(memberId, crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt']));
    }
    return this.pairKeys.get(memberId);
  }

  async seal(to, body) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const additionalData = new TextEncoder().encode(`${this.selfId}>${to}`);
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, await this.pairKey(to), new TextEncoder().encode(JSON.stringify(body))));
    return { sealed: Bytes.toBase64Url(Bytes.concat(iv, ciphertext)) };
  }

  async open(from, sealed) {
    const bytes = Bytes.fromBase64Url(sealed);
    const additionalData = new TextEncoder().encode(`${from}>${this.selfId}`);
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData }, await this.pairKey(from), bytes.subarray(12));
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  async signAndSend(to, body) {
    const content = to === null ? body : await this.seal(to, body);
    const signed = JSON.stringify({ from: this.selfId, to, seq: ++this.seq, body: content });
    const envelope = { signed, signature: Bytes.toBase64Url(await this.identity.sign(new TextEncoder().encode(signed))) };
    const direct = this.mesh.peerIds();
    // A mesh's send may be asynchronous (a relay): awaited, so its failures reach the caller.
    if (to === null) {
      if (direct.length) await this.mesh.send(null, envelope);
    } else if (direct.includes(to)) {
      await this.mesh.send(to, envelope);
    } else if (direct.length) {
      await Promise.all(direct.map((peerId) => this.mesh.send(peerId, envelope))); // whoever is linked to `to` passes it on
    } else {
      throw new Error(`no link to ${to.slice(0, 12)}…, directly or through a peer`);
    }
  }

  reject(from, reason) {
    this.rejected = [...this.rejected.slice(-19), { from, reason }];
  }

  async receive(linkFrom, envelope) {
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
      // Passing a sealed message on, unchanged, to the member it is for (never further).
      if (this.mesh.peerIds().includes(claims.to) && linkFrom !== claims.to) Promise.resolve().then(() => this.mesh.send(claims.to, envelope)).catch((error) => this.reject(claims.from, `could not pass it on: ${error.message}`));
      return;
    }
    if (claims.seq <= (this.lastSeq.get(claims.from) ?? 0)) return this.reject(claims.from, 'a replay, or out of order');
    this.lastSeq.set(claims.from, claims.seq);
    // Handed on in the order sent, one sender's after another: a sealed message waits for its
    // decryption, and a broadcast after it from the same member would otherwise overtake it
    // (a round-based protocol then missed a message: the pool-signing test stalled in about
    // one run in three, each party one message short).
    const previous = this.delivering.get(claims.from) ?? Promise.resolve();
    const delivered = previous.then(() => this.deliver(claims));
    this.delivering.set(claims.from, delivered);
    await delivered;
    if (this.delivering.get(claims.from) === delivered) this.delivering.delete(claims.from);
  }

  /** Opens a sealed message (if it is one) and hands it to every handler. */
  async deliver(claims) {
    let body = claims.body;
    if (claims.to !== null) {
      if (typeof body?.sealed !== 'string') return this.reject(claims.from, 'a message for one member must be sealed');
      try {
        body = await this.open(claims.from, body.sealed);
      } catch {
        return this.reject(claims.from, 'its seal does not open');
      }
    }
    this.handlers.forEach((handler) => handler({ from: claims.from, message: body }));
  }

  close() {
    this.mesh.close();
  }
}
