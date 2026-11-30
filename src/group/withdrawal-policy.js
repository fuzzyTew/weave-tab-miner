// src/group/withdrawal-policy.js — when a committee member signs a withdrawal: only to the
// member's own registered wallet, and only what this device's copy of the ledger says it has.
import { Bytes } from '../core/bytes.js';

export class WithdrawalPolicy {
  /**
   * A transactionProblemWith for ThresholdBlockParty: a withdrawal is a transfer from the
   * group's key carrying the tag Weave-Member (the withdrawing member's id). It is signed
   * only if it goes to `walletOf(memberId)` (the address the member registered, in a
   * signed cloud log event), moves at most what `ledger` (this device's ShareLedger) says
   * the member may withdraw, at least `minimumWinston` (each transfer pays a network fee,
   * so tiny ones waste it), carries no data, and pays a fee of at most `maxFeeWinston`
   * (the fee is the group's, so it is not taken from the member). Anything that is not a
   * withdrawal goes to `otherwise`.
   */
  constructor({ ledger, walletOf, minimumWinston = 10n ** 9n, maxFeeWinston = 10n ** 8n, otherwise = () => 'this party signs no other transactions' }) {
    Object.assign(this, { ledger, walletOf, minimumWinston, maxFeeWinston, otherwise });
  }

  static TAG = 'Weave-Member';

  /** The member a transaction names, if it is a withdrawal. */
  static memberOf(transaction) {
    const encoded = Bytes.toBase64Url(new TextEncoder().encode(WithdrawalPolicy.TAG));
    const tag = (transaction.tags ?? []).find((candidate) => candidate.name === encoded);
    return tag ? new TextDecoder().decode(Bytes.fromBase64Url(tag.value)) : null;
  }

  /** The policy, as transactionProblemWith takes it: null to sign, or why not. */
  get check() {
    return async (transaction) => {
      const memberId = WithdrawalPolicy.memberOf(transaction);
      if (memberId === null) return this.otherwise(transaction);
      const wallet = await this.walletOf(memberId);
      const quantity = BigInt(transaction.quantity ?? 0);
      if (!wallet) return 'the member has registered no wallet';
      if (transaction.target !== wallet) return 'a withdrawal goes only to the member\'s own registered wallet';
      if (Number(transaction.data_size ?? 0) !== 0) return 'a withdrawal carries no data';
      if (BigInt(transaction.reward ?? 0) > this.maxFeeWinston) return 'the fee is higher than this party allows';
      if (quantity < this.minimumWinston) return `below the smallest withdrawal (${this.minimumWinston} winston), which a fee would mostly eat`;
      if (quantity > this.ledger.withdrawable(memberId)) return 'more than this party\'s ledger says the member has';
      return null;
    };
  }
}
