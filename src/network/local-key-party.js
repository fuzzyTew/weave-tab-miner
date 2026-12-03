// src/network/local-key-party.js — signing with a pool key one member holds whole (a founder's
// 1-of-1 key), through the same interface and checks as a ThresholdBlockParty.
import { BlockSigner } from '../blocks/signer.js';
import { DataTransaction } from '../wallet/transaction.js';

export class LocalKeyParty {
  /**
   * ThresholdBlockParty's sign(block, signers) and signTransaction(transaction, signers),
   * for a key held here whole (a Secp256k1Key): the same problemWith and
   * transactionProblemWith checks, and the same DoubleSigningGuard, so a founder's key
   * refuses what a committee's would. `signers` is ignored: there is only this one.
   */
  constructor({ key, guard, problemWith, transactionProblemWith = () => 'this party signs no transactions' }) {
    Object.assign(this, { key, guard, problemWith, transactionProblemWith });
  }

  async sign(block) {
    const problem = await this.problemWith(block);
    if (problem) throw new Error(problem);
    return new BlockSigner({ key: this.key, guard: this.guard }).sign(block);
  }

  async signTransaction(transaction) {
    const problem = await this.transactionProblemWith(transaction);
    if (problem) throw new Error(problem);
    return (await DataTransaction.fromJson(transaction).sign(this.key)).toJson();
  }
}
