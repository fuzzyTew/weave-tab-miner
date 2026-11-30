// src/mining/earnings-estimate.js — what a miner's work is worth while it runs: expected
// winston, accruing second by second, and the permanent storage it would buy.

export class EarningsEstimate {
  /**
   * Mining is a lottery: a block comes or it does not. Its expected value accrues
   * smoothly, at the block reward divided by the expected seconds to a solution, and that
   * is what this counts, while mining runs (update says so). Paid credit comes from a
   * group's ledger instead (ShareLedger), where shares turn expected value into credit;
   * this is the estimate shown before and beside it, and labelled as such. `earned`
   * starts from what a previous visit had counted (restore), so the count carries on.
   * Storage is the network's price: winston per byte, from GET /price.
   */
  constructor({ now = () => Date.now(), earnedWinston = 0 } = {}) {
    Object.assign(this, { now, earnedWinston });
    this.winstonPerSecond = 0;
    this.winstonPerByte = null;
    this.lastAt = now();
    this.mining = false;
  }

  /** New rates: seconds expected per solution (Infinity: none), the block reward, and whether mining runs. */
  update({ expectedSecondsPerSolution, rewardWinston, mining }) {
    this.tick();
    this.winstonPerSecond = Number.isFinite(expectedSecondsPerSolution) && expectedSecondsPerSolution > 0 ? Number(rewardWinston) / expectedSecondsPerSolution : 0;
    this.mining = mining;
  }

  /** The network's storage price, in winston per byte. */
  setPrice(winstonPerByte) {
    this.winstonPerByte = winstonPerByte;
  }

  /** Accrues the time since the last tick, at the current rate, if mining. */
  tick() {
    const at = this.now();
    if (this.mining) this.earnedWinston += this.winstonPerSecond * (at - this.lastAt) / 1000;
    this.lastAt = at;
    return this.earnedWinston;
  }

  /** Bytes of permanent storage the expected earnings would buy, or null before a price is known. */
  get storageBytes() {
    return this.winstonPerByte ? this.earnedWinston / this.winstonPerByte : null;
  }

  /** Micro-AR (1 AR = 10^12 winston, so 1 µAR = 10^6 winston). */
  static microAr(winston) {
    return winston / 1e6;
  }
}
