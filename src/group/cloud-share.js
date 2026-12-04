// src/group/cloud-share.js — a share as a cloud's members record it: a small signed claim that
// a member's hash fell in the top 1-in-`odds` of all hashes while mining for the pool's
// address, what that work is worth, and how another member checks it.
import { Bytes } from '../core/bytes.js';
import { ConsensusConstants } from '../core/constants.js';
import { Difficulty } from '../mining/difficulty.js';
import { Miner } from '../mining/miner.js';
import { MiningMath } from '../mining/mining-math.js';

export class CloudShare {
  /**
   * A claim is the data of a CloudLog "share" event: where the hash came from (the pool
   * address mined for, the block height and its seed and partition bound, the VDF step
   * and its output, partition, nonce, recall bytes), the hash, its kind (H1: one chunk;
   * H2: two), its odds, and the network's difficulty and block reward then. It carries no
   * chunk data, so it is a few hundred bytes; GroupShare's block-shaped shares carry the
   * chunks' proofs, too large to log. A member holding the same chunks checks a claim
   * exactly (check); others count it as unverified.
   *
   * Odds (a power of two, at least `minimumOdds`) are each member's own, chosen from how
   * many hashes it makes a step so that it sends about `sharesPerStepAimed` a step: a
   * member holding much data would otherwise flood the log ("variable difficulty", as
   * pools call it). A share's value counts its odds, so the choice changes how often a
   * member sends shares, not what its work is worth on average.
   *
   * `stepWindow`: how many VDF steps old (or ahead) a claim may be when checked; older
   * ones could have been mined at leisure, after the fact.
   */
  constructor({ minimumOdds = 64, sharesPerStepAimed = 0.05, stepWindow = 120 } = {}) {
    Object.assign(this, { minimumOdds, sharesPerStepAimed, stepWindow });
  }

  /** The odds for a member making `hashesPerStep` hashes a step: the smallest power of two, at least minimumOdds, that keeps its shares near sharesPerStepAimed a step. */
  oddsFor(hashesPerStep) {
    let odds = this.minimumOdds;
    while (hashesPerStep / odds > this.sharesPerStepAimed && odds < 2 ** 52) odds *= 2;
    return odds;
  }

  /**
   * The claim for `share` (an entry of a Miner report's `shares`, with its step and VDF
   * output) on `session` (a VdfSession), for `address` (base64url), when the block reward
   * was `rewardWinston`.
   */
  static claim({ share, session, address, rewardWinston }) {
    const { stepNumber, vdfOutput } = share;
    return {
      address, height: session.height, step: stepNumber, partition: share.partitionNumber, nonce: share.nonce, kind: share.kind,
      recallByte1: String(share.recallByte1), recallByte2: share.recallByte2 === undefined ? null : String(share.recallByte2),
      hash: Bytes.toHex(share.hash), odds: share.odds, vdfOutput: Bytes.toHex(vdfOutput), seed: Bytes.toHex(session.seed),
      partitionUpperBound: String(session.partitionUpperBound), networkDiff: String(session.networkDiff), rewardWinston: String(rewardWinston),
    };
  }

  /**
   * What a claim's work is worth, in winston, on average: the block reward, times the
   * chance its kind of hash would have won a block at that difficulty, times its odds
   * (one share stands for `odds` hashes). A float: a share at small odds is worth a
   * fraction of a winston, which rounding would erase. Approximation: the reward then,
   * not the reward when a block is found; exact would weigh by the blocks the pool wins.
   */
  static valueWinston(claim) {
    const blockChance = Difficulty.passProbability(BigInt(claim.networkDiff), claim.kind === 'H1');
    return Number(claim.rewardWinston) * blockChance * claim.odds;
  }

  /**
   * Checks `claim` for a pool mining to `poolAddress`. Every member checks what anyone
   * can: the address, the step's age, that the hash is a share at its odds. A member also
   * checks what it knows: the step's VDF output (`vdfOutputFor(step)`: bytes, or null when
   * it has not seen that step), the block's seed and bound when it is on the same block
   * (`session`), and, when it holds the claim's chunks (`storage`, a HeldStorage packed for
   * the pool's address, and `h0Hasher`), the hash itself. Resolves { problem } to refuse
   * the claim, else { verified }: true when every part was checked, false when some part
   * could not be (it is then counted, as unverified).
   */
  async check(claim, { poolAddress, latestStep, vdfOutputFor = () => null, session = null, storage = null, h0Hasher = null }) {
    if (claim.address !== poolAddress) return { problem: 'it was mined for another address' };
    if (!Number.isSafeInteger(claim.step) || Math.abs(latestStep - claim.step) > this.stepWindow) return { problem: `its step is outside the window of ${this.stepWindow} steps from ${latestStep}` };
    if (!Number.isSafeInteger(claim.odds) || claim.odds < this.minimumOdds || 2 ** Math.round(Math.log2(claim.odds)) !== claim.odds) return { problem: `its odds, ${claim.odds}, are not a power of two of at least ${this.minimumOdds}` };
    if (!['H1', 'H2'].includes(claim.kind)) return { problem: `unknown kind ${claim.kind}` };
    const hash = Bytes.fromHex(claim.hash);
    if (hash.length !== 32 || !Miner.isShare(hash, claim.odds)) return { problem: 'its hash is not a share at its odds' };

    let verified = true;
    const knownOutput = vdfOutputFor(claim.step);
    if (!knownOutput) verified = false;
    else if (Bytes.toHex(knownOutput) !== claim.vdfOutput) return { problem: `its VDF output is not step ${claim.step}'s` };
    if (!session || session.height !== claim.height) verified = false;
    else if (Bytes.toHex(session.seed) !== claim.seed || String(session.partitionUpperBound) !== claim.partitionUpperBound || String(session.networkDiff) !== claim.networkDiff) return { problem: `its seed, bound or difficulty are not block ${claim.height}'s` };

    const recomputed = storage && h0Hasher ? await CloudShare.recomputedHash(claim, { storage, h0Hasher }) : { held: false };
    if (!recomputed.held) return { verified: false };
    if (recomputed.problem) return { problem: recomputed.problem };
    return { verified };
  }

  /**
   * Recomputes a claim's hash from held chunks, as Miner does: { held: false } without the
   * chunks, else { held: true, problem } where problem is null when the hash matches.
   */
  static async recomputedHash(claim, { storage, h0Hasher }) {
    const recallByte1 = BigInt(claim.recallByte1);
    const recallByte2 = claim.recallByte2 === null ? null : BigInt(claim.recallByte2);
    const needed = claim.kind === 'H2' ? [recallByte1, recallByte2] : [recallByte1];
    if (needed.some((byte) => byte === null || storage.keyForByte(byte) === null)) return { held: false };
    await storage.ensureLoaded(needed);

    const h0Preimage = MiningMath.h0Preimage(Bytes.fromHex(claim.vdfOutput), claim.partition, Bytes.fromHex(claim.seed), Bytes.fromBase64Url(claim.address), ConsensusConstants.REPLICA_2_9_PACKING_DIFFICULTY);
    const h0 = await h0Hasher.hash(h0Preimage);
    const [range1Start, range2Start] = MiningMath.recallRangeStarts(h0, claim.partition, BigInt(claim.partitionUpperBound));
    const hashes = Miner.hashesAt({ h0, range1Start, range2Start, nonce: claim.nonce, chunk1: storage.chunkForByte(recallByte1), chunk2: recallByte2 === null ? null : storage.chunkForByte(recallByte2) });
    if (!hashes || hashes.recallByte1 !== recallByte1 || (claim.kind === 'H2' && hashes.recallByte2 !== recallByte2)) return { held: true, problem: 'its recall bytes are not where its H0 points' };
    const hash = claim.kind === 'H1' ? hashes.h1.hash : hashes.h2?.hash;
    return { held: true, problem: hash && Bytes.toHex(hash) === claim.hash ? null : 'its hash does not match the data' };
  }

  /**
   * Each member's shares in a CloudLog's events: author → { verified, unverified,
   * verifiedWinston, unverifiedWinston }. Events whose check refused them are never in
   * the log, so every share here passed what its holder could check; shares of a member
   * caught making one up (refuted, CloudLog.refute) count for nothing.
   */
  static tally(logEvents) {
    const byAuthor = new Map();
    for (const { claims, verified, refuted } of logEvents) {
      if (claims.kind !== 'share' || refuted) continue;
      const entry = byAuthor.get(claims.author) ?? { verified: 0, unverified: 0, verifiedWinston: 0, unverifiedWinston: 0 };
      const value = CloudShare.valueWinston(claims.data);
      if (verified) {
        entry.verified++;
        entry.verifiedWinston += value;
      } else {
        entry.unverified++;
        entry.unverifiedWinston += value;
      }
      byAuthor.set(claims.author, entry);
    }
    return byAuthor;
  }
}
