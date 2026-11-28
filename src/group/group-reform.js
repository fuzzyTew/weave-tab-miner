// src/group/group-reform.js — re-forming a group after a proven attack: a new key among the
// members still allowed, and the balance moved to it by a quorum of the old key.
import { Bytes } from '../core/bytes.js';
import { Sha256 } from '../core/sha256.js';

export class GroupReform {
  /**
   * One member's side of re-forming (docs/GROUP-MINING.md, "A share kept for later").
   * `membership` (GroupMembership) says who holds the next key and its threshold;
   * `memberId` is this member. `makeKeyShare({ partyIndex, partyCount, threshold })`
   * runs key making among the new holders (Cggmp24Engine.makeKeyShare over their
   * transport) and resolves this member's new share; `publicKeyOf(share)` gives the new
   * key (33 bytes). The old key's `party` (ThresholdBlockParty) signs the move.
   *
   * The new address is a new packing address, so members repack their data for it
   * (accepted at first; resharing would keep the address).
   */
  constructor({ membership, memberId, makeKeyShare, publicKeyOf }) {
    Object.assign(this, { membership, memberId, makeKeyShare, publicKeyOf });
    this.newKeyMembers = null;
    this.newAddress = null;
  }

  /** Makes this member's share of the new key; resolves { keyShare, address, members, threshold }, or null if this member holds none. */
  async makeNewKey() {
    if (!this.membership.reformNeeded) throw new Error('nothing calls for re-forming: no proven attack since the last key');
    const members = this.membership.nextKeyMembers();
    const partyIndex = members.indexOf(this.memberId);
    if (partyIndex < 0) return null;
    const threshold = this.membership.thresholdFor(members.length);
    if (members.length < 2 || threshold > members.length) throw new Error(`${members.length} members may hold shares, too few for a group key`);
    const keyShare = await this.makeKeyShare({ partyIndex, partyCount: members.length, threshold });
    this.newKeyMembers = members;
    this.newAddress = Bytes.toBase64Url(Sha256.hash(this.publicKeyOf(keyShare)));
    return { keyShare, address: this.newAddress, members, threshold };
  }

  /**
   * A transactionProblemWith for the old key's party while re-forming: it signs only a
   * move of everything to the new key's address that this member helped make, and only
   * while membership calls for re-forming. Any other transaction goes to `otherwise`.
   */
  transferPolicy(otherwise = () => 'this party signs no transactions') {
    return async (transaction) => {
      if (!this.membership.reformNeeded || !this.newAddress) return otherwise(transaction);
      if (transaction.target !== this.newAddress) return `a transfer while re-forming may only go to the new key, ${this.newAddress.slice(0, 8)}…`;
      return null;
    };
  }

  /** The move itself, for the old key's party to sign: `balanceWinston` less `rewardWinston` (the fee), anchored at `anchor`. */
  transferFields({ balanceWinston, rewardWinston, anchor }) {
    if (!this.newAddress) throw new Error('make the new key first');
    const quantity = BigInt(balanceWinston) - BigInt(rewardWinston);
    if (quantity <= 0n) throw new Error('the balance does not cover the fee');
    return { format: 2, last_tx: anchor, target: this.newAddress, quantity: quantity.toString(), reward: String(rewardWinston), tags: [], data_size: '0', data_root: '', data: '' };
  }

  /** Once the move is posted: the new key is the group's. */
  finished() {
    this.membership.reformed(this.newKeyMembers);
  }
}
