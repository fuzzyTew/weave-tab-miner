// src/group/group-membership.js — who belongs to a mining group and on what terms, made so that
// each proven attack makes the next one harder (docs/GROUP-MINING.md, goal 2).

export class GroupMembership {
  /**
   * Members are named by `memberId` (text: say a member's own public key in hex) and the
   * current key's shares are held by `keyMembers` (member ids in key-index order). A
   * member's work history is its accepted shares. A proven attack (evidence that
   * `checkEvidence` accepts: MisconductEvidence.problem with an engine) puts the accused
   * out for good, and raises the bar for everyone after:
   *
   * - a newcomer needs `baseHistoryShares` × `historyGrowth`^w shares before holding a
   *   key share, where w, the attack weight, counts proven attacks, each halving in
   *   weight every `relaxHalfLifeMs` (30 days) without another;
   * - the next key's threshold is the share `baseThresholdShare` + `thresholdStep` × w of
   *   its holders (at most `maxThresholdShare`), always more than half, so a coalition
   *   must be bigger to sign;
   * - a proven attack calls for re-forming: a new key among those who may hold shares,
   *   without the attacker (`reformNeeded`).
   *
   * Silence cannot be proven, so it only moves a member later in `signerOrder`.
   * `now()` gives milliseconds. snapshot() and fromSnapshot() keep it between visits.
   */
  constructor({
    checkEvidence, keyMembers = [], now = () => Date.now(),
    baseHistoryShares = 100, historyGrowth = 2, relaxHalfLifeMs = 30 * 86_400_000,
    baseThresholdShare = 0.5, thresholdStep = 0.1, maxThresholdShare = 0.8,
  }) {
    Object.assign(this, { checkEvidence, keyMembers, now, baseHistoryShares, historyGrowth, relaxHalfLifeMs, baseThresholdShare, thresholdStep, maxThresholdShare });
    this.members = new Map(); // member id -> { shares, silences, joinedAt }
    this.excluded = new Map(); // member id -> { at, evidence }
    this.attacks = []; // { memberId, at }
    this.reformNeeded = false;
  }

  join(memberId) {
    if (this.excluded.has(memberId)) throw new Error(`${memberId.slice(0, 12)}… was put out for a proven attack, and cannot rejoin`);
    if (!this.members.has(memberId)) this.members.set(memberId, { shares: 0, silences: 0, joinedAt: this.now() });
  }

  recordShares(memberId, count = 1) {
    this.join(memberId);
    this.members.get(memberId).shares += count;
  }

  recordSilence(memberId) {
    if (this.members.has(memberId)) this.members.get(memberId).silences++;
  }

  /** Proven attacks, each counted at 2^(−age / half-life): recent ones weigh most. */
  attackWeight() {
    const now = this.now();
    return this.attacks.reduce((weight, attack) => weight + 0.5 ** ((now - attack.at) / this.relaxHalfLifeMs), 0);
  }

  /** Shares a member must have found before it may hold a key share. */
  historyNeeded() {
    return Math.ceil(this.baseHistoryShares * this.historyGrowth ** this.attackWeight());
  }

  mayHoldShare(memberId) {
    return !this.excluded.has(memberId) && (this.members.get(memberId)?.shares ?? 0) >= this.historyNeeded();
  }

  /** Who the next key's shares go to, in key-index order: the current holders still allowed, then newcomers who qualify. */
  nextKeyMembers() {
    const kept = this.keyMembers.filter((memberId) => this.mayHoldShare(memberId));
    const newcomers = [...this.members.keys()].filter((memberId) => !kept.includes(memberId) && this.mayHoldShare(memberId));
    return [...kept, ...newcomers];
  }

  /** The threshold for a key held by `holderCount`: more than half, and more after attacks. */
  thresholdFor(holderCount) {
    const share = Math.min(this.maxThresholdShare, this.baseThresholdShare + this.thresholdStep * this.attackWeight());
    return Math.min(holderCount, Math.max(Math.floor(holderCount / 2) + 1, Math.ceil(holderCount * share)));
  }

  /**
   * Records evidence against a key holder. Answers null if it proves an attack (the
   * accused is then out, and re-forming is called for), else why it was not accepted.
   */
  recordEvidence(evidence) {
    const problem = this.checkEvidence(evidence);
    if (problem) return problem;
    const memberId = this.keyMembers[evidence.accused];
    if (memberId === undefined) return `no member holds key share ${evidence.accused}`;
    if (this.excluded.has(memberId)) return null; // already out: one attack counts once
    const at = this.now();
    this.excluded.set(memberId, { at, evidence });
    this.attacks.push({ memberId, at });
    this.members.delete(memberId);
    this.reformNeeded = true;
    return null;
  }

  /** Key holders in the order to try them as signers: the reliable first, the excluded never. */
  signerOrder() {
    return this.keyMembers
      .map((memberId, keyIndex) => ({ memberId, keyIndex, silences: this.members.get(memberId)?.silences ?? 0 }))
      .filter(({ memberId }) => !this.excluded.has(memberId))
      .sort((left, right) => left.silences - right.silences || left.keyIndex - right.keyIndex)
      .map(({ keyIndex }) => keyIndex);
  }

  /** After a new key is made among `keyMembers` (from nextKeyMembers). */
  reformed(keyMembers) {
    this.keyMembers = keyMembers;
    this.reformNeeded = false;
  }

  snapshot() {
    return {
      keyMembers: this.keyMembers, members: [...this.members], excluded: [...this.excluded],
      attacks: this.attacks, reformNeeded: this.reformNeeded,
    };
  }

  /** A membership rebuilt from snapshot(), with the same options otherwise given to the constructor. */
  static fromSnapshot(snapshot, options) {
    const membership = new GroupMembership({ ...options, keyMembers: snapshot.keyMembers });
    membership.members = new Map(snapshot.members);
    membership.excluded = new Map(snapshot.excluded);
    membership.attacks = snapshot.attacks;
    membership.reformNeeded = snapshot.reformNeeded;
    return membership;
  }
}
