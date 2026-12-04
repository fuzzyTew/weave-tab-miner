// src/group/pool-formation.js — how a cloud's members agree on who holds its pool key and on
// the key's address, from the signed log they all keep, with nobody in charge.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';

export class PoolFormation {
  /**
   * Three CloudLog kinds carry it:
   *   ready    { founding? } — the author has made its primes (Cggmp24Engine.makePrimes, minutes of
   *            work, done ahead) and offers to hold a share. It lasts `readyFreshMs`; a
   *            member still offering says so again before then.
   *   propose  { formationId, members, threshold } — a committee: `members` (member ids,
   *            in key-index order) make a key any `threshold` of them can sign with.
   *   keymade  { formationId, address, publicKey } — the author's share is made, and the
   *            key it found has this address.
   *   leaving  { } — the author is leaving and asks to be handed over: it is not ready from
   *            then on (until it says "ready" again), so the members staying form a key
   *            without it while its share can still sign the move of the balance (PoolSweep).
   *
   * Any member may propose; members follow the proposal by the lowest member id among
   * those fresh (made within `proposalFreshMs`), so two members proposing at once settle
   * on one. A member runs key making only for a proposal naming it. The pool key is a
   * proposal's once every member it names has said "keymade" with one address: they
   * computed it each from their own share, so the agreement is the key's check. The
   * latest such key is the pool's.
   *
   * The committee is up to `maxMembers` fresh ready members, most shares first (the log's
   * own record of work: CloudShare), ties by member id; at least `minMembers`. Its
   * threshold is a majority: more than half must sign, so no minority can spend.
   *
   * A key's **health** (health) is how many of its holders are still ready against its
   * threshold: "healthy" with at least `spareHolders` to spare, "at risk" with fewer, "lost"
   * below the threshold. A new key is proposed when the current one is at risk or lost and
   * the members ready now would make a committee with more ready signers than the key
   * keeps: so a holder leaving, or two going quiet, moves the pool to a new key while
   * enough of the old one remain to sign the move of its balance (PoolSweep), and a pool
   * with no better committee to offer does not churn. Each new key is a new address that
   * members repack for, which is the price of never depending on holders who left.
   *
   * A holder that **vanished** (went quiet without saying "leaving" while its key was the
   * pool's) is chosen for a committee only after every other ready member, for
   * `vanishedExclusionMs` after: the members route around whoever leaves a key short
   * without warning when there are others to choose. It may still mine and earn.
   *
   * So is a member **accused** of a made-up share (a CloudLog `audit` naming one of its
   * shares, posted by another member), for `accusedExclusionMs`: every member reads the
   * same accusation, so all agree, though each judges the share itself before its shares
   * stop counting (ShareAudit). Last, not never, so a false accusation cannot shut an
   * honest member out, and a caught one is still the last choice when nobody else is ready.
   *
   * These are rules over the log alone, the same at every member, written so a contract
   * could run them too. This trusts members to follow the protocol: a member who stalls a
   * key's making only delays it (the next proposal leaves out who did not finish), and
   * spending needs a majority of the committee.
   */
  constructor({ minMembers = 2, maxMembers = 5, readyFreshMs = 15 * 60_000, proposalFreshMs = 10 * 60_000, spareHolders = 1, vanishedExclusionMs = 7 * 86_400_000, accusedExclusionMs = 30 * 86_400_000, now = () => Date.now() } = {}) {
    Object.assign(this, { minMembers, maxMembers, readyFreshMs, proposalFreshMs, spareHolders, vanishedExclusionMs, accusedExclusionMs, now });
  }

  static KINDS = ['ready', 'propose', 'keymade', 'leaving'];

  /** A formation's id: the hash of its members and threshold and the moment it was proposed, so a retry is a new formation. */
  static formationId(members, threshold, at) {
    return Bytes.toHex(Sha256.hash(new TextEncoder().encode(`pool/${threshold}/${members.join(',')}/${at}`)));
  }

  /** A key's address, as Arweave names it: the SHA-256 of its public key, base64url. */
  static addressOf(publicKey) {
    return Bytes.toBase64Url(Sha256.hash(publicKey));
  }

  /** Events of the formation kinds, oldest first: { kind, author, at, data }. `logEvents` are a CloudLog's events. */
  static entries(logEvents) {
    return logEvents.filter(({ claims }) => PoolFormation.KINDS.includes(claims.kind)).map(({ claims }) => ({ kind: claims.kind, author: claims.author, at: claims.at, data: claims.data }));
  }

  /**
   * Member ids with a "ready" within readyFreshMs, those not excluded first (isExcluded),
   * then most shares first (shareCounts: id → count), then by id. A member named by a proposal that went stale without its
   * "keymade" is left out until it says "ready" again after that, so a member that went
   * away is not chosen over and over.
   */
  readyMembers(logEvents, shareCounts = new Map()) {
    // Members that vanished from a key come last, not never: if everyone's laptop slept, the
    // pool must still be able to form a key, so exclusion only routes around them when it can.
    const excluded = new Set(this.membersReadyNow(logEvents).filter((member) => this.isExcluded(member, logEvents)));
    return this.membersReadyNow(logEvents).sort((a, b) => Number(excluded.has(a)) - Number(excluded.has(b)) || (shareCounts.get(b) ?? 0) - (shareCounts.get(a) ?? 0) || (a < b ? -1 : 1));
  }

  /** The latest time each member said `kind`: Map member -> time. */
  static lastSaid(entries, kind) {
    const last = new Map();
    for (const entry of entries) if (entry.kind === kind) last.set(entry.author, Math.max(last.get(entry.author) ?? 0, entry.at));
    return last;
  }

  /**
   * Members ready now, exclusions aside: a "ready" within readyFreshMs, not followed by
   * "leaving", and not before a proposal naming them went stale unfinished.
   */
  membersReadyNow(logEvents) {
    const now = this.now();
    const entries = PoolFormation.entries(logEvents);
    const lastReady = PoolFormation.lastSaid(entries, 'ready');
    const lastLeaving = PoolFormation.lastSaid(entries, 'leaving');
    const madeBy = new Set(entries.filter((entry) => entry.kind === 'keymade').map((entry) => `${entry.data?.formationId}/${entry.author}`));
    const failedAt = new Map(); // member -> when its latest unfinished proposal went stale
    for (const entry of entries) {
      if (entry.kind !== 'propose' || !PoolFormation.wellFormed(entry.data)) continue;
      const staleAt = entry.at + this.proposalFreshMs;
      if (staleAt > now) continue;
      for (const member of entry.data.members) if (!madeBy.has(`${entry.data.formationId}/${member}`)) failedAt.set(member, Math.max(failedAt.get(member) ?? 0, staleAt));
    }
    return [...lastReady].filter(([member, at]) => now - at <= this.readyFreshMs && at > (failedAt.get(member) ?? 0) && at > (lastLeaving.get(member) ?? -Infinity)).map(([member]) => member);
  }

  /**
   * When each holder vanished: went quiet (its "ready" went stale) without saying "leaving",
   * while its key was the pool's. Map member -> time it vanished (the latest such).
   */
  vanishedHolders(logEvents) {
    const now = this.now();
    const entries = PoolFormation.entries(logEvents);
    const readyTimes = new Map(); // member -> its "ready" times, ascending
    for (const entry of entries) if (entry.kind === 'ready') readyTimes.set(entry.author, [...(readyTimes.get(entry.author) ?? []), entry.at]);
    const lastLeaving = PoolFormation.lastSaid(entries, 'leaving');
    const keys = this.keys(logEvents);
    const vanished = new Map();
    keys.forEach((key, index) => {
      const currentUntil = Math.min(keys[index + 1]?.at ?? now, now); // the key was the pool's until the next finished
      for (const member of key.members) {
        if ((lastLeaving.get(member) ?? -Infinity) >= key.at) continue; // it said it was leaving: handed over, not vanished
        // Each "ready" covers readyFreshMs; the first gap in that cover while the key was the pool's is when it vanished.
        let coveredUntil = key.at + this.readyFreshMs;
        for (const at of (readyTimes.get(member) ?? []).sort((a, b) => a - b)) {
          if (at > coveredUntil || coveredUntil >= currentUntil) break;
          coveredUntil = Math.max(coveredUntil, at + this.readyFreshMs);
        }
        if (coveredUntil < currentUntil) vanished.set(member, Math.max(vanished.get(member) ?? 0, coveredUntil));
      }
    });
    return vanished;
  }

  /** When each member was last accused by another of a made-up share (CloudLog `audit` events): Map member -> time. */
  static accusedMembers(logEvents) {
    const accused = new Map();
    for (const { claims } of logEvents) {
      if (claims.kind !== 'audit' || typeof claims.data?.share !== 'string') continue;
      const member = claims.data.share.split('/')[0];
      if (member !== claims.author) accused.set(member, Math.max(accused.get(member) ?? 0, claims.at));
    }
    return accused;
  }

  /**
   * Whether `member` is chosen for a committee only after the others: it vanished from a key
   * within vanishedExclusionMs, or was accused of a made-up share within accusedExclusionMs.
   */
  isExcluded(member, logEvents) {
    const vanishedAt = this.vanishedHolders(logEvents).get(member);
    const accusedAt = PoolFormation.accusedMembers(logEvents).get(member);
    return (vanishedAt !== undefined && this.now() - vanishedAt < this.vanishedExclusionMs)
      || (accusedAt !== undefined && this.now() - accusedAt < this.accusedExclusionMs);
  }

  /**
   * A key's health (the current key's unless `key` is given): { key, readyHolders (how many of its holders are ready now),
   * leavingHolders (how many asked to be handed over), threshold, state: "healthy" |
   * "at risk" | "lost" }, or null before the first key. A holder leaving puts it at risk.
   */
  health(logEvents, key = this.poolKey(logEvents)) {
    if (!key) return null;
    const ready = new Set(this.membersReadyNow(logEvents));
    const readyHolders = key.members.filter((member) => ready.has(member)).length;
    const entries = PoolFormation.entries(logEvents);
    const lastLeaving = PoolFormation.lastSaid(entries, 'leaving');
    const leavingHolders = key.members.filter((member) => !ready.has(member) && (lastLeaving.get(member) ?? -Infinity) > key.at).length;
    const state = readyHolders < key.threshold ? 'lost' : readyHolders < key.threshold + this.spareHolders || leavingHolders ? 'at risk' : 'healthy';
    return { key, readyHolders, leavingHolders, threshold: key.threshold, state };
  }

  /**
   * The committee a proposal now would name, or null with fewer than minMembers ready:
   * { members (by id), threshold }. A **founder** is the exception: one member alone whose
   * latest "ready" says `{ founding: true }` forms a key of its own (1 of 1), so a pool can
   * start with one person; members who join trust that person until the key grows (it is
   * at risk with no holder to spare, so a second and third member ready move it to a
   * shared key, and its balance with it).
   */
  committee(logEvents, shareCounts) {
    const members = this.readyMembers(logEvents, shareCounts).slice(0, this.maxMembers).sort();
    if (members.length === 1 && members.length < this.minMembers && this.isFounding(members[0], logEvents)) return { members, threshold: 1 };
    if (members.length < this.minMembers) return null;
    return { members, threshold: Math.floor(members.length / 2) + 1 };
  }

  /** Whether `member`'s latest "ready" offers to found the pool alone (data { founding: true }). */
  isFounding(member, logEvents) {
    const readies = PoolFormation.entries(logEvents).filter((entry) => entry.kind === 'ready' && entry.author === member);
    return readies.reduce((latest, entry) => (entry.at >= (latest?.at ?? -Infinity) ? entry : latest), null)?.data?.founding === true;
  }

  /**
   * The proposal to follow: among those fresh, not yet done, and made after the latest key
   * finished (one made before it did not know of it), the one by the lowest member id
   * (then the latest). Null without one.
   */
  activeProposal(logEvents) {
    const now = this.now();
    const keys = this.keys(logEvents);
    const done = new Set(keys.map((key) => key.formationId));
    const since = keys.at(-1)?.at ?? -Infinity;
    const fresh = PoolFormation.entries(logEvents).filter((entry) => entry.kind === 'propose' && now - entry.at <= this.proposalFreshMs && entry.at > since && PoolFormation.wellFormed(entry.data) && !done.has(entry.data.formationId));
    fresh.sort((a, b) => (a.author < b.author ? -1 : a.author > b.author ? 1 : b.at - a.at));
    return fresh[0] ? { ...fresh[0].data, proposer: fresh[0].author, at: fresh[0].at } : null;
  }

  /** A proposal names its members once each (one: a founder) and a majority threshold. */
  static wellFormed(proposal) {
    return typeof proposal?.formationId === 'string' && Array.isArray(proposal.members) && proposal.members.length >= 1
      && new Set(proposal.members).size === proposal.members.length && Number.isSafeInteger(proposal.threshold)
      && proposal.threshold > proposal.members.length / 2 && proposal.threshold <= proposal.members.length;
  }

  /**
   * Whether `memberId` should propose now: a committee is possible and names it, no lower
   * id has a fresh proposal, and either there is no pool key yet, or the current one is at
   * risk or lost and the committee would have more ready signers than it keeps, or a holder
   * asked to be handed over and the committee keeps as many (health).
   * A key is not re-made merely because more members are ready: a new key is a new
   * address, and every member repacks its data for it. Resolves the proposal's data, or null.
   */
  proposalFrom(memberId, logEvents, shareCounts) {
    const committee = this.committee(logEvents, shareCounts);
    if (!committee || !committee.members.includes(memberId)) return null;
    const active = this.activeProposal(logEvents);
    if (active && active.proposer <= memberId) return null; // follow the lower id's
    const health = this.health(logEvents);
    // Move on when the key is short and the members here offer more signers, or when a holder
    // asked to be handed over (then a committee as big as what stays will do: it frees the leaver).
    const better = committee.members.length > health?.readyHolders || (health?.leavingHolders > 0 && committee.members.length >= health.readyHolders);
    if (health && (health.state === 'healthy' || !better)) return null;
    const at = this.now();
    return { formationId: PoolFormation.formationId(committee.members, committee.threshold, at), members: committee.members, threshold: committee.threshold };
  }

  /**
   * Every finished key, oldest first: { formationId, address, publicKey, members,
   * threshold, at }, where every member said "keymade" with one address. A key whose
   * proposal was made before the key before it finished does not count: two members
   * proposing at once can both finish, and the first to finish stands (else everyone would
   * repack twice).
   */
  keys(logEvents) {
    const entries = PoolFormation.entries(logEvents);
    const proposals = new Map(entries.filter((entry) => entry.kind === 'propose' && PoolFormation.wellFormed(entry.data)).map((entry) => [entry.data.formationId, entry]));
    const made = new Map(); // formationId -> Map(author -> keymade data)
    for (const entry of entries) {
      if (entry.kind !== 'keymade' || typeof entry.data?.formationId !== 'string') continue;
      if (!made.has(entry.data.formationId)) made.set(entry.data.formationId, new Map());
      made.get(entry.data.formationId).set(entry.author, { ...entry.data, at: entry.at });
    }
    const keys = [];
    for (const [formationId, byAuthor] of made) {
      const proposal = proposals.get(formationId);
      if (!proposal) continue;
      const { members, threshold } = proposal.data;
      const reports = members.map((member) => byAuthor.get(member));
      if (reports.some((report) => !report)) continue;
      const addresses = new Set(reports.map((report) => report.address));
      if (addresses.size !== 1) continue;
      const [first] = reports;
      if (PoolFormation.addressOf(Bytes.fromHex(first.publicKey)) !== first.address) continue;
      keys.push({ formationId, address: first.address, publicKey: first.publicKey, members, threshold, at: Math.max(...reports.map((report) => report.at)), proposedAt: proposal.at });
    }
    keys.sort((a, b) => a.at - b.at);
    const standing = [];
    for (const key of keys) if (!standing.length || key.proposedAt > standing.at(-1).at) standing.push(key);
    return standing;
  }

  /** The pool's key: the latest finished, or null before the first. */
  poolKey(logEvents) {
    return this.keys(logEvents).at(-1) ?? null;
  }
}
