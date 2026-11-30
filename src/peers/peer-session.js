// src/peers/peer-session.js — one device's place among its peers, assembled: its member key,
// WebRTC links, signed messages, introductions and channels, and whom it trusts.
import { Bytes } from '../core/bytes.js';
import { AuthenticatedMesh } from './authenticated-mesh.js';
import { ChannelMux } from './channel-mux.js';
import { MeshIntroductions } from './mesh-introductions.js';
import { WebRtcInvite } from './webrtc-invite.js';
import { WebRtcMesh } from './webrtc-mesh.js';

export class PeerSession {
  /**
   * The peers layer put together for a page, every part replaceable: `identity` is this
   * member's key (Secp256k1Key), `links` the mesh (a WebRtcMesh by default, with
   * `iceServers`), and `roster` whom to take messages from. By default the roster trusts
   * whoever this device exchanged codes with, and whomever they introduce: fine among
   * friends, and to be replaced by GroupMembership's roster once a group key is made.
   * `channels` (ChannelMux) carries the threshold protocols.
   */
  constructor({ identity, iceServers = [], links = null, roster = new Set() }) {
    this.identity = identity;
    this.selfId = Bytes.toHex(identity.ownerBytes);
    this.roster = roster;
    this.links = links ?? new WebRtcMesh({ selfId: this.selfId, iceServers });
    this.members = new AuthenticatedMesh({ mesh: this.links, identity, isMember: (memberId) => this.roster.has(memberId) });
    this.introductions = new MeshIntroductions({
      links: this.links, members: this.members,
      vouch: (memberIds, byMemberId) => { if (this.roster.has(byMemberId)) memberIds.forEach((memberId) => this.roster.add(memberId)); },
    });
    this.channels = new ChannelMux({ mesh: this.members });
  }

  /** An invite code for someone to paste. */
  invite() {
    return WebRtcInvite.create(this.links);
  }

  /**
   * Takes a pasted code: an invite (resolves { reply }, the code to send back) or the
   * reply to an invite made here (resolves { linked }, the member's id). Either way, that
   * member is trusted.
   */
  async useCode(code) {
    const { invite, from } = WebRtcInvite.decode(code);
    this.roster.add(from);
    if (this.links.links.has(invite)) return { linked: await WebRtcInvite.complete(this.links, code) };
    return { reply: (await WebRtcInvite.accept(this.links, code)).reply };
  }

  /** Members linked now (ids). */
  linkedMembers() {
    return this.links.peerIds();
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
