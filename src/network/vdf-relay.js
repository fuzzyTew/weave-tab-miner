// src/network/vdf-relay.js — VDF steps passed between a cloud's tabs: a tab that reaches a VDF
// server shares each new update, so tabs whose network blocks every server still mine.
import { Bytes } from '../core/bytes.js';
import { VdfUpdate } from './vdf-client.js';

export class VdfRelay {
  /**
   * Over `channels` (the session's ChannelMux), on channel `vdf`: a tab with servers
   * calls share(update) after each poll, and every other member gets the update's body
   * (GET /vdf's own bytes, so no new format is needed). Each sender then shows up as a
   * client of a VdfServerPool (clients()), named `relay:<member id>`, which can also be
   * asked for its server's whole session to fill a gap.
   *
   * `members()` lists the cloud's member ids; `sessionBody()` resolves the body of
   * GET /vdf/session from this tab's own newest server (null without one), for members
   * that ask. An update older than `staleMs` is not offered: its sender went quiet.
   *
   * Relayed steps are as trustworthy as the member that sent them; the page's
   * VdfSpotCheck samples them as it samples servers, and a sender caught sending a step
   * that does not follow is ignored from then on.
   */
  constructor({ channels, selfId, members, sessionBody = async () => null, staleMs = 5_000, timeoutMs = 10_000, now = () => Date.now() }) {
    Object.assign(this, { channels, selfId, members, sessionBody, staleMs, timeoutMs, now });
    this.newestFrom = new Map(); // member id -> { update, at }
    this.ignored = new Set();
    this.answers = new Map(); // request id -> resolve, for sessions asked of a member
    this.nextRequestId = 1;
    this.sharedStep = -1;
    this.sharedAt = -Infinity;
    this.transport = null;
    this.transportMembers = '';
  }

  static CHANNEL = 'vdf';
  static PREFIX = 'relay:';

  /** The channel's transport, opened again whenever the cloud's members change. */
  channel() {
    const members = [...this.members()].sort();
    if (!members.includes(this.selfId)) members.push(this.selfId);
    if (this.transport && this.transportMembers === members.join()) return this.transport;
    this.transport = this.channels.transport(VdfRelay.CHANNEL, members);
    this.transportMembers = members.join();
    this.transport.onMessage(({ from, payload }) => this.receive(this.transport.members[from], payload));
    return this.transport;
  }

  /** Sends `update` (a VdfUpdate with its `body`) to every member, once per new step. */
  share(update) {
    if (!update?.body || update.stepNumber <= this.sharedStep) return;
    this.sharedStep = update.stepNumber;
    this.sharedAt = this.now();
    this.channel().send({ to: null, payload: { update: Bytes.toBase64Url(update.body) } });
  }

  async receive(memberId, payload) {
    if (!memberId || this.ignored.has(memberId)) return;
    try {
      if (payload.update) {
        const body = Bytes.fromBase64Url(payload.update);
        const update = { ...VdfUpdate.parse(body), body };
        const held = this.newestFrom.get(memberId);
        if (!held || update.stepNumber >= held.update.stepNumber) this.newestFrom.set(memberId, { update, at: this.now() });
      } else if (payload.wantSession) {
        const body = await this.sessionBody();
        this.reply(memberId, body ? { requestId: payload.wantSession, session: Bytes.toBase64Url(body) } : { requestId: payload.wantSession, error: 'no VDF server here' });
      } else if (payload.requestId) {
        this.answers.get(payload.requestId)?.(payload);
      }
    } catch {
      // A body that does not parse is dropped; a sender that keeps sending them stays quiet in effect.
    }
  }

  reply(memberId, payload) {
    const transport = this.channel();
    transport.send({ to: transport.members.indexOf(memberId), payload });
  }

  /** Asks `memberId` for its server's whole session; resolves the parsed update. */
  askSession(memberId) {
    const requestId = `${this.selfId.slice(0, 8)}/${this.nextRequestId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.answers.delete(requestId);
        reject(new Error(`no session within ${this.timeoutMs / 1000} s`));
      }, this.timeoutMs);
      this.answers.set(requestId, (answer) => {
        clearTimeout(timer);
        this.answers.delete(requestId);
        if (answer.error) reject(new Error(answer.error));
        else resolve(VdfUpdate.parse(Bytes.fromBase64Url(answer.session)));
      });
      this.reply(memberId, { wantSession: requestId });
    });
  }

  /** Members whose steps arrived within staleMs: those relaying to this tab now. */
  relayingMembers() {
    return new Set([...this.newestFrom].filter(([, { at }]) => this.now() - at <= this.staleMs).map(([memberId]) => memberId));
  }

  /** Whether this tab shared its servers' steps within staleMs. */
  get sharingNow() {
    return this.now() - this.sharedAt <= this.staleMs;
  }

  /** Stops taking steps from a member (one whose step failed a check). */
  ignore(memberId) {
    this.ignored.add(memberId);
    this.newestFrom.delete(memberId);
  }

  /**
   * A VdfServerClient-shaped client per member that sent a step within `staleMs`:
   * { serverUrl, memberId, latest(), session(), previousSession() }.
   */
  clients() {
    this.channel(); // listening, so updates arrive
    const fresh = [...this.newestFrom].filter(([, { at }]) => this.now() - at <= this.staleMs);
    return fresh.map(([memberId]) => ({
      serverUrl: `${VdfRelay.PREFIX}${memberId}`, memberId,
      latest: async () => {
        const held = this.newestFrom.get(memberId);
        if (!held || this.now() - held.at > this.staleMs) throw new Error('no step relayed lately');
        return held.update;
      },
      session: () => this.askSession(memberId),
      previousSession: async () => { throw new Error('a relay passes on only the current session'); },
    }));
  }
}
