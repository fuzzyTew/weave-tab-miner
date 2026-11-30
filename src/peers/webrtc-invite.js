// src/peers/webrtc-invite.js — the first link between two devices, by codes a person passes
// by hand (a message, a QR code): an invite one way, a reply back.
import { Bytes } from '../core/bytes.js';

export class WebRtcInvite {
  /**
   * An invite code holds the inviter's id and a WebRTC offer; the reply code holds the
   * invitee's id and its answer. Codes are base64url JSON, about a kilobyte: carried
   * however the two people already talk, they need no server. Passing codes by hand is
   * trusted as far as that channel is: anyone who swaps a code links instead, though
   * AuthenticatedMesh still takes messages only from members.
   */
  static encode(value) {
    return Bytes.toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  }

  static decode(code) {
    return JSON.parse(new TextDecoder().decode(Bytes.fromBase64Url(code.trim())));
  }

  /** An invite code from `mesh` (a WebRtcMesh). */
  static async create(mesh) {
    const invite = `invite-${crypto.randomUUID()}`;
    const offer = await mesh.connect(invite, { quiet: true });
    return WebRtcInvite.encode({ from: mesh.selfId, invite, sdp: offer.sdp });
  }

  /** Takes an invite code; resolves { inviter (its id), reply (the code to send back) }. */
  static async accept(mesh, code) {
    const { from, invite, sdp } = WebRtcInvite.decode(code);
    const answer = await mesh.receiveSignal(from, { type: 'offer', sdp }, { quiet: true });
    return { inviter: from, reply: WebRtcInvite.encode({ from: mesh.selfId, invite, sdp: answer.sdp }) };
  }

  /** Takes the reply to an invite this mesh made; resolves the invitee's id. */
  static async complete(mesh, replyCode) {
    const { from, invite, sdp } = WebRtcInvite.decode(replyCode);
    if (!mesh.links.has(invite)) throw new Error('this reply is not for an invite made here (or it was used already)');
    mesh.renamePeer(invite, from);
    await mesh.receiveSignal(from, { type: 'answer', sdp }, { quiet: true });
    return from;
  }
}
