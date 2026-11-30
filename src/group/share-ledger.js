// src/group/share-ledger.js — what each member is paid for its shares: at once from the group's
// balance while it lasts, the rest as block rewards come in.

export class ShareLedger {
  /**
   * Shared Maximum Pay Per Share (SMPPS; M. Rosenfeld, Analysis of Bitcoin Pooled Mining
   * Reward Systems, 2011, arXiv:1112.4980): each share is worth `expectedRewardWinston` /
   * `sharesPerBlock`, the reward it earns on average, and is paid that at once while the
   * balance covers it; what the balance cannot cover is owed, and paid, oldest first, as
   * rewards arrive. The group so never pays out more than it has.
   *
   * Paying at once needs a standing float. Arweave releases each reward about 30 days
   * after its block, so the balance pays for 30 days of shares before any reward comes
   * back: it must hold about that much (the group's expected rewards over the lock), plus
   * a reserve for bad luck (floatNeeded). A loan of `loanWinston` seeds it. Repaying the
   * loan out of the float would undo it, so the loan is repaid only from what the group
   * holds beyond `floatWinston` (the loan, by default), counting rewards found but still
   * locked (rewardFound) as held, and while it is outstanding each share pays a fee of
   * `feeShare` of its value into the balance, which builds that surplus. Without a fee, a pay-per-share balance runs out in time, however large.
   *
   * Donations (deposit) go to a bonus pool, never to the loan or the float: each share
   * then earns an extra of the pool spread over the next `bonusWindowShares` shares, at
   * most `maxBonusShare` of its own value (doubling it, at most, by default). So people
   * who give to the group raise everyone's pay at once, and the float stays whole.
   *
   * Members are credited, not paid: their earnings stay under the group's key until they
   * withdraw them to their own wallets (withdrawable, recordWithdrawal), each withdrawal a
   * transaction the committee signs after checking it against its own copy of this
   * ledger (WithdrawalPolicy). Amounts are winston (BigInt). snapshot() and
   * fromSnapshot() keep it.
   */
  constructor({ expectedRewardWinston, sharesPerBlock, loanWinston = 0n, floatWinston = loanWinston, feeShare = 0.02, bonusWindowShares = sharesPerBlock * 10, maxBonusShare = 1 }) {
    Object.assign(this, { expectedRewardWinston, sharesPerBlock, loanWinston, floatWinston, feeShare, bonusWindowShares, maxBonusShare });
    this.balance = loanWinston;
    this.loanOutstanding = loanWinston;
    this.bonusPool = 0n; // donations, paid out as bonuses on shares
    this.credited = new Map(); // member id -> winston credited (earned, and in the group's keeping until withdrawn)
    this.withdrawn = new Map(); // member id -> winston sent to the member's own wallet
    this.owed = []; // [{ memberId, winston }], oldest first (paid from owedStart on)
    this.owedStart = 0; // debts before this index are paid; dropped in batches, so paying is O(1) each
    this.owedTotal = 0n; // kept as debts come and go, so reading it is O(1)
    this.lockedTotal = 0n; // rewards found and not yet released
  }

  /**
   * The float, in block rewards, that pays shares at once with chance 1 − `ruinChance` of
   * never running dry: the group's expected rewards over the lock (`expectedLockBlocks`)
   * plus Rosenfeld's pay-per-share reserve, ln(1/δ) / (2f) rewards for fee f. A fee of 0
   * needs an endless reserve. (The reserve formula treats rewards as many small ones; a
   * group finding few blocks needs somewhat more.)
   */
  static floatNeeded({ expectedLockBlocks, feeShare, ruinChance = 0.01 }) {
    if (feeShare <= 0) return Infinity;
    return expectedLockBlocks + Math.log(1 / ruinChance) / (2 * feeShare);
  }

  get shareValue() {
    return this.expectedRewardWinston / BigInt(this.sharesPerBlock);
  }

  /** What a share pays its member: its value, less the fee while the loan is outstanding. */
  get sharePay() {
    if (this.loanOutstanding === 0n || this.feeShare === 0) return this.shareValue;
    return this.shareValue - (this.shareValue * BigInt(Math.round(this.feeShare * 1e6))) / 1_000_000n;
  }

  credit(memberId, winston) {
    this.credited.set(memberId, (this.credited.get(memberId) ?? 0n) + winston);
  }

  /** The bonus the next share earns from donations: the pool spread over the bonus window, capped. */
  get shareBonus() {
    const spread = this.bonusPool / BigInt(this.bonusWindowShares);
    const cap = (this.shareValue * BigInt(Math.round(this.maxBonusShare * 1e6))) / 1_000_000n;
    return spread < cap ? spread : cap;
  }

  /** An accepted share by `memberId`: paid now as far as the balance goes, the rest owed; plus its bonus from donations. */
  recordShare(memberId) {
    const value = this.sharePay;
    const now = value < this.balance ? value : this.balance;
    this.balance -= now;
    if (now > 0n) this.credit(memberId, now);
    if (value > now) {
      this.owed.push({ memberId, winston: value - now });
      this.owedTotal += value - now;
    }
    const bonus = this.shareBonus;
    if (bonus > 0n) {
      this.bonusPool -= bonus;
      this.credit(memberId, bonus);
    }
  }

  /** A donation: into the bonus pool, raising every share's pay until it is spent. With `toFloat`, it strengthens the float instead. */
  deposit(winston, { toFloat = false } = {}) {
    if (toFloat) {
      this.balance += winston;
      this.settleDebts();
    } else {
      this.bonusPool += winston;
    }
  }

  /** Pays debts, oldest first, from the balance, as far as it goes. */
  settleDebts() {
    while (this.balance > 0n && this.owedStart < this.owed.length) {
      const debt = this.owed[this.owedStart];
      const pay = debt.winston < this.balance ? debt.winston : this.balance;
      this.credit(debt.memberId, pay);
      debt.winston -= pay;
      this.owedTotal -= pay;
      this.balance -= pay;
      if (debt.winston === 0n) this.owedStart++;
    }
    // Paid debts are dropped in batches: shifting one at a time costs O(n) each.
    if (this.owedStart > 1024 && this.owedStart * 2 > this.owed.length) {
      this.owed = this.owed.slice(this.owedStart);
      this.owedStart = 0;
    }
  }

  /** What `memberId` may withdraw now. */
  withdrawable(memberId) {
    return (this.credited.get(memberId) ?? 0n) - (this.withdrawn.get(memberId) ?? 0n);
  }

  /** A withdrawal the committee signed and posted: `winston` sent to the member's wallet. */
  recordWithdrawal(memberId, winston) {
    if (winston > this.withdrawable(memberId)) throw new Error('more than the member has been credited');
    this.withdrawn.set(memberId, (this.withdrawn.get(memberId) ?? 0n) + winston);
  }

  /** A block the group found: its reward is locked until rewardReleased. */
  rewardFound(winston) {
    this.lockedTotal += winston;
  }

  /** A block reward released to the group: debts are paid oldest first, then the balance grows, and any surplus over the float repays the loan. */
  rewardReleased(winston) {
    this.lockedTotal = this.lockedTotal > winston ? this.lockedTotal - winston : 0n;
    this.balance += winston;
    this.settleDebts();
    const surplus = this.balance + this.lockedTotal - this.floatWinston;
    if (this.loanOutstanding > 0n && surplus > 0n) {
      const repayable = surplus < this.balance ? surplus : this.balance;
      const repay = repayable < this.loanOutstanding ? repayable : this.loanOutstanding;
      this.loanOutstanding -= repay;
      this.balance -= repay;
    }
  }

  /** The unpaid debts, oldest first. */
  get debts() {
    return this.owed.slice(this.owedStart);
  }

  snapshot() {
    const text = (value) => value.toString();
    return {
      balance: text(this.balance), loanOutstanding: text(this.loanOutstanding), lockedTotal: text(this.lockedTotal), bonusPool: text(this.bonusPool),
      credited: [...this.credited].map(([memberId, winston]) => [memberId, text(winston)]),
      withdrawn: [...this.withdrawn].map(([memberId, winston]) => [memberId, text(winston)]),
      owed: this.debts.map(({ memberId, winston }) => ({ memberId, winston: text(winston) })),
    };
  }

  /** A ledger rebuilt from snapshot(), with the same options otherwise given to the constructor. */
  static fromSnapshot(snapshot, options) {
    const ledger = new ShareLedger(options);
    ledger.balance = BigInt(snapshot.balance);
    ledger.loanOutstanding = BigInt(snapshot.loanOutstanding);
    ledger.lockedTotal = BigInt(snapshot.lockedTotal ?? 0);
    ledger.bonusPool = BigInt(snapshot.bonusPool ?? 0);
    ledger.credited = new Map((snapshot.credited ?? snapshot.paid).map(([memberId, winston]) => [memberId, BigInt(winston)]));
    ledger.withdrawn = new Map((snapshot.withdrawn ?? []).map(([memberId, winston]) => [memberId, BigInt(winston)]));
    ledger.owed = snapshot.owed.map(({ memberId, winston }) => ({ memberId, winston: BigInt(winston) }));
    ledger.owedTotal = ledger.owed.reduce((total, debt) => total + debt.winston, 0n);
    return ledger;
  }
}
