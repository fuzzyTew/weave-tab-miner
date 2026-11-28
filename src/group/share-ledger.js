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
   * Amounts are winston (BigInt). The ledger only counts: paying out is a transaction the
   * group signs. snapshot() and fromSnapshot() keep it.
   */
  constructor({ expectedRewardWinston, sharesPerBlock, loanWinston = 0n, floatWinston = loanWinston, feeShare = 0.02 }) {
    Object.assign(this, { expectedRewardWinston, sharesPerBlock, loanWinston, floatWinston, feeShare });
    this.balance = loanWinston;
    this.loanOutstanding = loanWinston;
    this.paid = new Map(); // member id -> winston paid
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
    this.paid.set(memberId, (this.paid.get(memberId) ?? 0n) + winston);
  }

  /** An accepted share by `memberId`: paid now as far as the balance goes, the rest owed. */
  recordShare(memberId) {
    const value = this.sharePay;
    const now = value < this.balance ? value : this.balance;
    this.balance -= now;
    if (now > 0n) this.credit(memberId, now);
    if (value > now) {
      this.owed.push({ memberId, winston: value - now });
      this.owedTotal += value - now;
    }
  }

  /** A block the group found: its reward is locked until rewardReleased. */
  rewardFound(winston) {
    this.lockedTotal += winston;
  }

  /** A block reward released to the group: debts are paid oldest first, then the balance grows, and any surplus over the float repays the loan. */
  rewardReleased(winston) {
    this.lockedTotal = this.lockedTotal > winston ? this.lockedTotal - winston : 0n;
    let rest = winston;
    while (rest > 0n && this.owedStart < this.owed.length) {
      const debt = this.owed[this.owedStart];
      const pay = debt.winston < rest ? debt.winston : rest;
      this.credit(debt.memberId, pay);
      debt.winston -= pay;
      this.owedTotal -= pay;
      rest -= pay;
      if (debt.winston === 0n) this.owedStart++;
    }
    // Paid debts are dropped in batches: shifting one at a time costs O(n) each.
    if (this.owedStart > 1024 && this.owedStart * 2 > this.owed.length) {
      this.owed = this.owed.slice(this.owedStart);
      this.owedStart = 0;
    }
    this.balance += rest;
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
      balance: text(this.balance), loanOutstanding: text(this.loanOutstanding), lockedTotal: text(this.lockedTotal),
      paid: [...this.paid].map(([memberId, winston]) => [memberId, text(winston)]),
      owed: this.debts.map(({ memberId, winston }) => ({ memberId, winston: text(winston) })),
    };
  }

  /** A ledger rebuilt from snapshot(), with the same options otherwise given to the constructor. */
  static fromSnapshot(snapshot, options) {
    const ledger = new ShareLedger(options);
    ledger.balance = BigInt(snapshot.balance);
    ledger.loanOutstanding = BigInt(snapshot.loanOutstanding);
    ledger.lockedTotal = BigInt(snapshot.lockedTotal ?? 0);
    ledger.paid = new Map(snapshot.paid.map(([memberId, winston]) => [memberId, BigInt(winston)]));
    ledger.owed = snapshot.owed.map(({ memberId, winston }) => ({ memberId, winston: BigInt(winston) }));
    ledger.owedTotal = ledger.owed.reduce((total, debt) => total + debt.winston, 0n);
    return ledger;
  }
}
