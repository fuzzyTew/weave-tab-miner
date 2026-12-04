// src/group/pool-ledger.js — what each member of a cloud may withdraw from the pool's key,
// worked out by every member from the log alone, so the key's holders each check a
// withdrawal against their own copy and agree without being told.
import { DataTransaction } from '../wallet/transaction.js';
import { CloudShare } from './cloud-share.js';
import { WithdrawalPolicy } from './withdrawal-policy.js';

export class PoolLedger {
  /**
   * Each member has **earned** the expected value of its shares (CloudShare.valueWinston)
   * mined for an address the cloud counts (the pool keys', and the shared key's before the
   * first pool key: early work is not lost), and has **withdrawn** what the key's holders
   * recorded paying it ("paid" events; only holders' count, so no one can mark another
   * member paid). Its **unpaid** value is the difference.
   *
   * A member may withdraw its unpaid value pro rata from `payableShare` of the pool's
   * balance: min(unpaid, payableShare × balance × unpaid / active members' unpaid), where
   * a member is active when the log has anything from it within `activeWindowMs` of `now`
   * (the asker always counts: asking is being here).
   *   - Paid at once: any share's value can be drawn on as soon as it is in the log.
   *   - Never dry: each payout takes a part of what is there, so the balance shrinks
   *     geometrically, never to zero; block rewards refill it, and what the balance cannot
   *     yet cover stays unpaid, not lost.
   *   - No cut: nothing is kept back for anyone, and seed money and donations (anything
   *     sent to the pool's address) simply raise what everyone can draw.
   *   - Fair under shortage: members draw in proportion to what they are owed, whoever
   *     asks first.
   *   - Dormant claims are lent, not lost: a member gone quiet (a tab closed and
   *     forgotten) stays owed in full, but its share of the pot pays active members early
   *     instead of standing idle; when it returns it counts again, paid from what the
   *     pool then holds by the same rule. Without this, every forgotten claim would shrink
   *     everyone's withdrawals forever.
   * The balance is each holder's own reading of the chain (`balanceWinston`); holders a
   * few blocks apart read slightly different ones, so a withdrawal a little under the
   * limit passes everywhere. Amounts are winston: BigInt, except earned value, which sums
   * fractions of a winston (a share at small odds is worth less than one).
   */
  constructor({ payableShare = 0.5, balanceWinston = 0n, activeWindowMs = PoolLedger.ACTIVE_WINDOW_MS, now = Date.now() } = {}) {
    Object.assign(this, { payableShare, balanceWinston, activeWindowMs, now });
    this.lastSeen = new Map(); // member id -> the latest time the log has anything from it
    this.earned = new Map(); // member id -> winston (float)
    this.withdrawn = new Map(); // member id -> winston (BigInt)
    this.paidTransactions = new Set(); // transaction ids already counted
    this.wallets = new Map(); // member id -> the payout wallet it registered last
  }

  static KINDS = ['wallet', 'paid'];

  // A week: a tab opened now and then stays active; one forgotten lends its share until it returns.
  static ACTIVE_WINDOW_MS = 7 * 86_400_000;

  /**
   * The ledger a log gives: `countedAddresses` (a Set) are the addresses whose shares
   * count; `holderIds` (a Set) are the members whose "paid" events count.
   */
  static fromLog(logEvents, { countedAddresses, holderIds, payableShare = 0.5, balanceWinston = 0n, activeWindowMs, now }) {
    const ledger = new PoolLedger({ payableShare, balanceWinston, activeWindowMs, now });
    const ordered = [...logEvents].sort((a, b) => a.claims.at - b.claims.at || (a.claims.author < b.claims.author ? -1 : a.claims.author > b.claims.author ? 1 : a.claims.seq - b.claims.seq));
    for (const { claims, refuted } of ordered) {
      const { kind, author, data } = claims;
      ledger.lastSeen.set(author, Math.max(ledger.lastSeen.get(author) ?? 0, claims.at));
      // A refuted share (its author caught making one up, CloudLog.refute) earns nothing.
      if (kind === 'share' && !refuted && countedAddresses.has(data.address)) ledger.earned.set(author, (ledger.earned.get(author) ?? 0) + CloudShare.valueWinston(data));
      else if (kind === 'wallet' && /^[A-Za-z0-9_-]{43}$/.test(data.address ?? '')) ledger.wallets.set(author, data.address);
      else if (kind === 'paid' && holderIds.has(author)) ledger.recordPaid(data);
    }
    return ledger;
  }

  /** A holder's record of a signed withdrawal: { memberId, winston, transactionId }; each transaction counts once. */
  recordPaid({ memberId, winston, transactionId }) {
    if (typeof transactionId !== 'string' || this.paidTransactions.has(transactionId)) return;
    this.paidTransactions.add(transactionId);
    this.withdrawn.set(memberId, (this.withdrawn.get(memberId) ?? 0n) + BigInt(winston));
  }

  /** A member's unpaid value, whole winston: earned, less withdrawn, never below zero. */
  unpaid(memberId) {
    const owed = BigInt(Math.floor(this.earned.get(memberId) ?? 0)) - (this.withdrawn.get(memberId) ?? 0n);
    return owed > 0n ? owed : 0n;
  }

  get unpaidTotal() {
    let total = 0n;
    for (const memberId of this.earned.keys()) total += this.unpaid(memberId);
    return total;
  }

  /** Whether the log has anything from `memberId` within activeWindowMs of now. */
  isActive(memberId) {
    return this.now - (this.lastSeen.get(memberId) ?? -Infinity) <= this.activeWindowMs;
  }

  /** What active members are owed, with `askerId` counted whether active or not. */
  activeUnpaidTotal(askerId) {
    let total = 0n;
    for (const memberId of this.earned.keys()) if (memberId === askerId || this.isActive(memberId)) total += this.unpaid(memberId);
    return total;
  }

  /** What `memberId` may withdraw now (see the class's description). */
  withdrawable(memberId) {
    const unpaid = this.unpaid(memberId);
    const total = this.activeUnpaidTotal(memberId);
    if (unpaid === 0n || total === 0n) return 0n;
    const payable = (this.balanceWinston * BigInt(Math.round(this.payableShare * 1e6))) / 1_000_000n;
    const share = (payable * unpaid) / total;
    return share < unpaid ? share : unpaid;
  }

  /**
   * A withdrawal drawn up for the holders to sign: a transfer of `winston` from the pool
   * key to `wallet`, tagged with the member's id (WithdrawalPolicy), anchored at `anchor`
   * (GET /tx_anchor) and paying `rewardWinston` in fees. Unsigned transaction JSON.
   */
  static withdrawalTransaction({ memberId, wallet, winston, anchor, rewardWinston }) {
    const transfer = new DataTransaction({ data: new Uint8Array(0), tags: [[WithdrawalPolicy.TAG, memberId]], anchor, rewardWinston, target: wallet, quantityWinston: BigInt(winston) });
    return { ...transfer.fieldsJson(), data: '' };
  }

  /** The payout wallet `memberId` registered, or null. */
  walletOf(memberId) {
    return this.wallets.get(memberId) ?? null;
  }
}
