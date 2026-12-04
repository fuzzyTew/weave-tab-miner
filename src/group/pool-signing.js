// src/group/pool-signing.js — signing a block found for a cloud's pool key: the member that
// found it asks a holder of the key, the holders sign it together, and each checks the
// block first (ThresholdBlockParty).
import { Bytes } from '../core/bytes.js';
import { WithdrawalPolicy } from './withdrawal-policy.js';

export class PoolSigningService {
  /**
   * A key holder's side. `party` is its ThresholdBlockParty for the pool key at
   * `keyAddress`, `members` the key's holders by key index (member ids) and `threshold`
   * how many sign. Finders ask on channel PoolSigningService.askChannel(keyAddress, finder
   * id) of `channels` (the session's ChannelMux), as party 1 of [this holder, the finder]:
   * one channel per key, since a holder of several keys answers for each.
   * listen(finderId) opens it, so call it for each cloud member as they appear. `isOnline(memberId)` says which holders to ask to sign
   * with it: the first `threshold` online, this one included.
   *
   * Transactions: a member asks for a transfer from the key (a withdrawal to its wallet,
   * or for an older key a sweep to the current one); the party's transactionProblemWith
   * (WithdrawalPolicy over this holder's PoolLedger, or PoolSweep) decides, at each
   * signing holder. `beforeTransaction()` runs first (reading the key's balance from the
   * chain), and `onPaid({ memberId, winston, transactionId })` records a signed withdrawal
   * in the log, so no holder signs the same money twice.
   */
  constructor({ party, keyAddress, selfId, members, threshold, channels, isOnline = () => true, onStatus = () => {}, beforeTransaction = async () => {}, onPaid = async () => {} }) {
    Object.assign(this, { party, keyAddress, selfId, members, threshold, channels, isOnline, onStatus, beforeTransaction, onPaid });
    this.listening = new Map(); // finder id -> transport
  }

  /** The channel on which `finderId` asks the holders of the key at `keyAddress`. */
  static askChannel(keyAddress, finderId) {
    return `pool/ask/${keyAddress}/${finderId}`;
  }

  listen(finderId) {
    if (finderId === this.selfId || this.listening.has(finderId)) return;
    const transport = this.channels.transport(PoolSigningService.askChannel(this.keyAddress, finderId), [this.selfId, finderId]);
    transport.onMessage(({ payload }) => this.answer(transport, payload));
    this.listening.set(finderId, transport);
  }

  /** The key indices to sign with: this holder, then the others online, in key order, `threshold` in all; null with too few online. */
  signers() {
    const own = this.members.indexOf(this.selfId);
    const others = this.members.map((member, index) => index).filter((index) => index !== own && this.isOnline(this.members[index]));
    const chosen = [own, ...others].slice(0, this.threshold).sort((a, b) => a - b);
    return chosen.length === this.threshold ? chosen : null;
  }

  /** Signs a finder's block, or says why not; the answer goes back on the finder's channel. */
  async signBlock(block) {
    const signers = this.signers();
    if (!signers) throw new Error(`fewer than ${this.threshold} holders of the pool key are online`);
    this.onStatus(`pool: signing a block at height ${block.height} with holders ${signers.join(', ')}`);
    return this.party.sign(block, signers);
  }

  /**
   * Signs a transaction (JSON, unsigned, from the key) if every signing holder's policy
   * allows it; a withdrawal is recorded paid, a sweep is not (it pays no member).
   */
  async signTransaction(transaction) {
    const signers = this.signers();
    if (!signers) throw new Error(`fewer than ${this.threshold} holders of the pool key are online`);
    await this.beforeTransaction();
    const signed = await this.party.signTransaction(transaction, signers);
    const memberId = WithdrawalPolicy.memberOf(signed);
    if (memberId !== null) await this.onPaid({ memberId, winston: String(signed.quantity), transactionId: signed.id });
    this.onStatus(memberId !== null ? `pool: signed a withdrawal of ${signed.quantity} winston for ${memberId.slice(0, 8)}…` : `pool: signed a transfer of ${signed.quantity} winston to ${signed.target.slice(0, 8)}…`);
    return signed;
  }

  async answer(transport, { requestId, block, transaction }) {
    try {
      const result = transaction ? { transaction: await this.signTransaction(transaction) } : { signature: (await this.signBlock(block)).signature };
      await transport.send({ to: 1, payload: { requestId, ...result } });
    } catch (error) {
      await transport.send({ to: 1, payload: { requestId, error: error.message } });
    }
  }
}

export class RemoteBlockKey {
  /**
   * The finder's side: a block key (BlockSigner's shape: address, addressBytes, ownerBytes)
   * whose signBlock(block) asks a holder of the pool key to have the holders sign `block`,
   * trying each holder in `holderOrder()` (member ids, online first) until one answers
   * within `timeoutMs`. `publicKey` is the pool key's (33 bytes); `localService` (a
   * PoolSigningService) is used directly when this member holds a share itself.
   */
  constructor({ publicKey, addressBytes, selfId, channels, holderOrder, localService = null, timeoutMs = 120_000 }) {
    Object.assign(this, { selfId, channels, holderOrder, localService, timeoutMs });
    this.ownerBytes = publicKey;
    this.addressBytes = addressBytes;
    this.nextRequestId = 1;
  }

  get address() {
    return Bytes.toBase64Url(this.addressBytes);
  }

  /** Resolves the block's signature (base64url), signed by the pool key's holders. */
  async signBlock(block) {
    if (this.localService) return (await this.localService.signBlock(block)).signature;
    return (await this.askHolders({ block })).signature;
  }

  /** Resolves a transaction (JSON from the key: a withdrawal or a sweep) signed by the holders, each checking it by its own policy. */
  async signTransaction(transaction) {
    if (this.localService) return this.localService.signTransaction(transaction);
    return (await this.askHolders({ transaction })).transaction;
  }

  /** Asks holders in turn until one answers with a signature: the answer's payload. */
  async askHolders(request) {
    const reasons = [];
    for (const holderId of this.holderOrder()) {
      if (holderId === this.selfId) continue;
      try {
        return await this.askHolder(holderId, request);
      } catch (error) {
        reasons.push(`${holderId.slice(0, 8)}…: ${error.message}`);
      }
    }
    throw new Error(`no holder of the pool key signed: ${reasons.join('; ') || 'none to ask'}`);
  }

  askHolder(holderId, request) {
    const requestId = `${this.selfId.slice(0, 8)}/${this.nextRequestId++}`;
    const transport = this.channels.transport(PoolSigningService.askChannel(this.address, this.selfId), [holderId, this.selfId]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer within ${this.timeoutMs / 1000} s`)), this.timeoutMs);
      transport.onMessage(({ payload }) => {
        if (payload.requestId !== requestId) return;
        clearTimeout(timer);
        if (payload.error) reject(new Error(payload.error));
        else resolve(payload);
      });
      Promise.resolve(transport.send({ to: 0, payload: { requestId, ...request } })).catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }
}
