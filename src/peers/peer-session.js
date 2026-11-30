// src/peers/peer-session.js — one device's place among its peers, assembled: its member key,
// WebRTC links, signed messages, introductions and channels, and whom it trusts.
import { Bytes } from '../core/bytes.js';
import { AuthenticatedMesh } from './authenticated-mesh.js';
import { ChannelMux } from './channel-mux.js';
import { FallbackMesh } from './fallback-mesh.js';
import { MeshIntroductions } from './mesh-introductions.js';
import { RelayMesh } from './relay-mesh.js';
import { WebRtcInvite } from './webrtc-invite.js';
import { WebRtcMesh } from './webrtc-mesh.js';

export class PeerSession {
  /**
   * The peers layer put together for a page, every part replaceable: `identity` is this
   * member's key (Secp256k1Key), `links` the direct links (a WebRtcMesh by default, with
   * `iceServers`), and `roster` whom to take messages from. By default the roster trusts
   * whoever this device exchanged codes with, and whomever they introduce: fine among
   * friends, and to be replaced by GroupMembership's roster once a group key is made.
   * `openToAll` takes messages from anyone instead: a public cloud, where trust is for
   * the group key, not for talking.
   *
   * With `relayUrl` (a CloudServer), members meet through the relay first, and the relay
   * then carries the signals that link them directly wherever their networks allow; any
   * pair that cannot link directly keeps talking through the relay (FallbackMesh). Of each
   * pair the lower id dials, so two never both do, at most once per `redialMs`, and a
   * device keeps at most `maxDirectLinks`: a large cloud talks mostly through relays.
   * `channels` (ChannelMux) carries the threshold protocols.
   */
  constructor({ identity, iceServers = [], links = null, roster = new Set(), openToAll = false, relayUrl = null, maxDirectLinks = 16, redialMs = 60_000 }) {
    this.identity = identity;
    this.selfId = Bytes.toHex(identity.ownerBytes);
    this.roster = roster;
    this.openToAll = openToAll;
    this.direct = links ?? new WebRtcMesh({ selfId: this.selfId, iceServers });
    this.relay = relayUrl ? new RelayMesh({ serverUrl: relayUrl, identity }) : null;
    this.links = this.relay ? new FallbackMesh({ meshes: [this.direct, this.relay] }) : this.direct;
    this.members = new AuthenticatedMesh({ mesh: this.links, identity, isMember: (memberId) => this.openToAll || this.roster.has(memberId) });
    this.introductions = new MeshIntroductions({
      links: this.direct, members: this.members,
      vouch: (memberIds, byMemberId) => { if (this.roster.has(byMemberId)) memberIds.forEach((memberId) => this.roster.add(memberId)); },
    });
    this.channels = new ChannelMux({ mesh: this.members });
    this.dialedAt = new Map(); // member id -> when a direct link was last tried
    this.relay?.onPeers((memberIds) => this.dialDirect(memberIds, { maxDirectLinks, redialMs }));
  }

  /** Tries direct links to relay peers this device should dial (see the constructor). */
  dialDirect(memberIds, { maxDirectLinks, redialMs }) {
    for (const memberId of memberIds) {
      if (this.direct.peerIds().length >= maxDirectLinks) return;
      if (memberId <= this.selfId || this.direct.links.has(memberId)) continue;
      if (Date.now() - (this.dialedAt.get(memberId) ?? -Infinity) < redialMs) continue;
      this.dialedAt.set(memberId, Date.now());
      this.direct.connect(memberId).catch(() => {}); // the relay carries on if it fails
    }
  }

  /** An invite code for someone to paste. */
  invite() {
    return WebRtcInvite.create(this.direct);
  }

  /**
   * Takes a pasted code: an invite (resolves { reply }, the code to send back) or the
   * reply to an invite made here (resolves { linked }, the member's id). Either way, that
   * member is trusted.
   */
  async useCode(code) {
    const { invite, from } = WebRtcInvite.decode(code);
    this.roster.add(from);
    if (this.direct.links.has(invite)) return { linked: await WebRtcInvite.complete(this.direct, code) };
    return { reply: (await WebRtcInvite.accept(this.direct, code)).reply };
  }

  /** Members linked now (ids), directly or through the relay. */
  linkedMembers() {
    return this.links.peerIds();
  }

  /** Members linked directly (ids). */
  directMembers() {
    return this.direct.peerIds();
  }

  onLinksChanged(handler) {
    this.links.onPeers(handler);
  }

  /** Messages from trusted members: handler({ from, message }). */
  onMessage(handler) {
    this.members.onMessage(handler);
  }

  send(to, message) {
    return this.members.send(to, message);
  }

  close() {
    this.links.close();
  }
}
