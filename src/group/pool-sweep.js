// src/group/pool-sweep.js — moving an older pool key's balance to the current key, so a group
// that comes back after another formed its own key (or a key re-made while holders were away)
// joins one pot instead of leaving its funds where the page no longer spends from.
import { Bytes } from '../core/bytes.js';
import { DataTransaction } from '../wallet/transaction.js';

export class PoolSweep {
  /**
   * A sweep is a transfer of an older key's whole balance, less the fee, to another pool
   * key, tagged Weave-Sweep with the older key's formation id. Every holder of the older
   * key signs one only if it goes where its own log says that key's balance should go
   * (`targetFor(formationId)`: an address, from PoolCommittees.sweepTarget), so no quorum
   * of an old key can send the money anywhere else; it carries no data, pays at most
   * `maxFeeWinston`, and moves something.
   *
   * Nothing is lost in the move: the ledger already counts shares for every pool key
   * (PoolLedger's countedAddresses), so the claims both groups earned are paid from the
   * one pot by the same rule.
   */
  constructor({ targetFor, maxFeeWinston = 10n ** 9n }) {
    Object.assign(this, { targetFor, maxFeeWinston });
  }

  static TAG = 'Weave-Sweep';

  /** The formation id a sweep names, or null when the transaction is not a sweep. */
  static formationOf(transaction) {
    const encoded = Bytes.toBase64Url(new TextEncoder().encode(PoolSweep.TAG));
    const tag = (transaction.tags ?? []).find((candidate) => candidate.name === encoded);
    return tag ? new TextDecoder().decode(Bytes.fromBase64Url(tag.value)) : null;
  }

  /** The policy, as ThresholdBlockParty's transactionProblemWith takes it for an older key: null to sign, or why not. */
  get check() {
    return async (transaction) => {
      const formationId = PoolSweep.formationOf(transaction);
      if (formationId === null) return 'an older pool key only moves its balance on to another pool key';
      const target = await this.targetFor(formationId);
      if (!target) return 'this holder\'s log says this key keeps its balance for now';
      if (transaction.target !== target) return 'a sweep goes only where this holder\'s log says the key\'s balance should go';
      if (Number(transaction.data_size ?? 0) !== 0) return 'a sweep carries no data';
      if (BigInt(transaction.reward ?? 0) > this.maxFeeWinston) return 'the fee is higher than this party allows';
      if (BigInt(transaction.quantity ?? 0) <= 0n) return 'a sweep moves something';
      return null;
    };
  }

  /**
   * The sweep of `balanceWinston` from the older key `formationId` to `toAddress`, paying
   * `feeWinston`, anchored at `anchor`: unsigned transaction JSON, or null when the fee
   * would take it all.
   */
  static transaction({ formationId, toAddress, balanceWinston, feeWinston, anchor }) {
    const quantity = BigInt(balanceWinston) - BigInt(feeWinston);
    if (quantity <= 0n) return null;
    const transfer = new DataTransaction({ data: new Uint8Array(0), tags: [[PoolSweep.TAG, formationId]], anchor, rewardWinston: BigInt(feeWinston), target: toAddress, quantityWinston: quantity });
    return { ...transfer.fieldsJson(), data: '' };
  }

  /** Which holder starts the sweep: the lowest id among `holders` that are online, so two do not start one each. */
  static initiator(holders, isOnline) {
    return [...holders].filter(isOnline).sort()[0] ?? null;
  }
}
