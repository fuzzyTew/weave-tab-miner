// src/group/cloud-log.js — a mining cloud's public record: who has joined and what work each
// member has shown, as events each signed by its author, kept by servers and members alike.
import { Bytes } from '../core/bytes.js';
import { Secp256k1 } from '../core/secp256k1.js';
import { PoolFormation } from './pool-formation.js';
import { PoolLedger } from './pool-ledger.js';

export class CloudLog {
  /**
   * An event is { signed (the JSON text of { author, seq, at, kind, data }), signature },
   * signed by the author's member key, so anyone holding the log can check every event
   * for themselves, and a server keeping it can drop or withhold events but not change or
   * invent them. Kinds:
   *   joined   a member's first word: { name } (optional, shown as given)
   *   status   what a member reports of its own mining: { stepsPerSecond, chunksHeld,
   *            partitions }, self-reported and shown as such
   *   share    a share's claim (CloudShare: a hash in the top 1-in-odds, mined for the
   *            pool's address). `checkShare(event)` resolves { problem } to refuse it,
   *            or { verified }: true when every part was checked, false when this
   *            member could not check some part (it is counted, as unverified). With no
   *            checkShare, shares are held unverified.
   *   audit    a member found a share's hash does not match its chunks (ShareAudit):
   *            { share: "<author>/<seq>", problem }. An accusation only: each member
   *            audits that share itself before believing it (refute).
   * A member whose made-up share was caught is **refuted**: its shares, before and after,
   * count for nothing in this member's view, and it is shown as caught. `onAdded(entry)`
   * hears each event this log takes.
   * `seq` only grows per author, so a replayed event is a duplicate. Events over
   * `maxEventChars` are refused, so a log stays small enough to keep everywhere.
   */
  // The pool's kinds are its rules' own (PoolFormation, PoolLedger), so a new one is added in one place.
  static KINDS = ['joined', 'status', 'share', 'audit', ...PoolFormation.KINDS, ...PoolLedger.KINDS];

  constructor({ checkShare = null, maxEventChars = 8192, onAdded = () => {} } = {}) {
    Object.assign(this, { checkShare, maxEventChars, onAdded });
    this.events = []; // { claims, event, verified, refuted }, in the order added
    this.keys = new Set(); // "<author>/<seq>" of every event held
    this.refutedAuthors = new Set();
  }

  /** The held event `key` ("<author>/<seq>") names, or null. */
  entry(key) {
    return this.events.find(({ claims }) => `${claims.author}/${claims.seq}` === key) ?? null;
  }

  /** Counts every share of `author`, past and future, for nothing: a made-up share of theirs was caught. */
  refute(author) {
    this.refutedAuthors.add(author);
    for (const entry of this.events) if (entry.claims.author === author && entry.claims.kind === 'share') entry.refuted = true;
  }

  /** A signed event by `identity` (a Secp256k1Key). */
  static async sign(identity, { seq, kind, data = {}, at = Date.now() }) {
    const signed = JSON.stringify({ author: Bytes.toHex(identity.ownerBytes), seq, at, kind, data });
    return { signed, signature: Bytes.toBase64Url(await identity.sign(new TextEncoder().encode(signed))) };
  }

  /** Adds `event` if it is genuine and new; resolves null, or why it was refused. */
  async add(event) {
    let claims;
    try {
      if (typeof event?.signed !== 'string' || event.signed.length > this.maxEventChars) return 'too large, or not an event';
      claims = JSON.parse(event.signed);
      const key = Secp256k1.recoverPublicKey(new TextEncoder().encode(event.signed), Bytes.fromBase64Url(event.signature));
      if (Bytes.toHex(key) !== claims.author) return 'the signature is not the author\'s';
    } catch (error) {
      return `unreadable: ${error.message}`;
    }
    if (!CloudLog.KINDS.includes(claims.kind)) return `unknown kind: ${claims.kind}`;
    if (!Number.isSafeInteger(claims.seq) || !Number.isFinite(claims.at)) return 'no sequence number or time';
    const key = `${claims.author}/${claims.seq}`;
    if (this.keys.has(key)) return 'already held';
    let verified = false;
    if (claims.kind === 'share' && this.checkShare) {
      const outcome = await this.checkShare(event);
      if (outcome.problem) return `the share does not check: ${outcome.problem}`;
      verified = outcome.verified;
    }
    this.keys.add(key);
    const entry = { claims, event, verified, refuted: claims.kind === 'share' && this.refutedAuthors.has(claims.author) };
    this.events.push(entry);
    this.onAdded(entry);
    return null;
  }

  /** The events after the first `count` held (for a reader catching up), as sent. */
  since(count) {
    return this.events.slice(count).map(({ event }) => event);
  }

  /**
   * What the log says, for a dashboard: members (first and latest event, latest status,
   * verified and unverified shares, whether caught), most recently active first, and totals.
   */
  view() {
    const members = new Map();
    for (const { claims, verified, refuted } of this.events) {
      const member = members.get(claims.author) ?? { id: claims.author, name: null, firstAt: claims.at, lastAt: claims.at, status: null, statusAt: null, shares: 0, unverifiedShares: 0, caught: this.refutedAuthors.has(claims.author) };
      member.firstAt = Math.min(member.firstAt, claims.at);
      member.lastAt = Math.max(member.lastAt, claims.at);
      if (claims.kind === 'joined' && typeof claims.data?.name === 'string') member.name = claims.data.name.slice(0, 40);
      if (claims.kind === 'status' && claims.at >= (member.statusAt ?? 0)) Object.assign(member, { status: claims.data, statusAt: claims.at });
      if (claims.kind === 'share' && !refuted) verified ? member.shares++ : member.unverifiedShares++;
      members.set(claims.author, member);
    }
    const list = [...members.values()].sort((left, right) => right.lastAt - left.lastAt);
    return { members: list, events: this.events.length, shares: list.reduce((total, member) => total + member.shares, 0) };
  }
}
