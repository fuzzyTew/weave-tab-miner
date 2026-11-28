// src/group/group-share.js — a share: a member's solution for the group's address against an
// easier difficulty, which proves the member holds and reads the group's data.
import { Difficulty } from '../mining/difficulty.js';

export class GroupShare {
  /**
   * A share is block-shaped (BlockSolution's fields: nonce, hash, recall bytes, poa and
   * poa2, partition_number, nonce_limiter_info, reward_addr, packing_difficulty) and is
   * checked by BlockSolutionCheck exactly as a block's solution is, against the share
   * difficulty instead of the network's. Pools have measured work this way since
   * Bitcoin's early pools; a share passes `sharesPerBlock` times as often as a block, so
   * a member's shares count its expected part of the group's blocks.
   *
   * `solutionCheck` is a BlockSolutionCheck; `groupAddress` the group key's address
   * (base64url); `stepWindow` how many VDF steps old a share may be when it arrives (older
   * ones could be mined at leisure, after the fact).
   */
  constructor({ solutionCheck, groupAddress, sharesPerBlock = 1000, stepWindow = 30 }) {
    Object.assign(this, { solutionCheck, groupAddress, sharesPerBlock, stepWindow });
    this.seen = new Set(); // uniqueKey of every share accepted
  }

  /** The share difficulty for network difficulty `networkDiff` (BigInt): `sharesPerBlock` times as easy. */
  shareDiff(networkDiff) {
    return Difficulty.scaleDiff(networkDiff, 1n, BigInt(this.sharesPerBlock));
  }

  /** What makes two shares the same share: one nonce of one partition at one step. */
  static uniqueKey(share) {
    return `${share.nonce_limiter_info.global_step_number}/${share.partition_number}/${share.nonce}/${share.recall_byte}/${share.recall_byte2 ?? ''}`;
  }

  /**
   * Checks `share` mined on a parent with VDF seed `seed`, at network difficulty
   * `networkDiff`, when the latest VDF step known is `latestStep`. Answers null (accepted,
   * and remembered so it cannot count twice) or why not.
   */
  async problem(share, { seed, networkDiff, latestStep }) {
    if (share.reward_addr !== this.groupAddress) return 'it is mined for another address';
    const step = Number(share.nonce_limiter_info.global_step_number);
    if (step > latestStep) return `its step ${step} is ahead of the latest known, ${latestStep}`;
    if (latestStep - step > this.stepWindow) return `its step is ${latestStep - step} steps old, past the window of ${this.stepWindow}`;
    const key = GroupShare.uniqueKey(share);
    if (this.seen.has(key)) return 'it was already counted';
    const { problem, unchecked } = await this.solutionCheck.check(share, { seed, diff: this.shareDiff(networkDiff) });
    if (problem) return problem;
    if (unchecked.length) return `it could not be fully checked: ${unchecked.join(', ')}`;
    this.seen.add(key);
    return null;
  }
}
