// src/mining/read-budget.js — a cap on how fast mining reads its storage, for storage that
// charges for reads past an allowance (a cloud bucket's downloads).

export class ReadBudget {
  /**
   * A token bucket (a limit that refills at a steady rate and can be saved up to a cap):
   * `bytesPerSecond` flows in, up to `burstSeconds` worth saved, and each read takes its
   * bytes. ScheduledMiner reads a step's most valuable recall ranges first (RecallScheduler)
   * and stops when the budget is spent, so what a budget gives up is the least valuable
   * reads. Expected earnings fall in proportion to the reads given up: every range read is
   * worth the same share of a block's chance, the most valuable first.
   * `clock()` gives seconds. Infinity: no limit.
   */
  constructor({ bytesPerSecond = Number.POSITIVE_INFINITY, burstSeconds = 60, clock = () => performance.now() / 1000 } = {}) {
    Object.assign(this, { bytesPerSecond, burstSeconds, clock });
    this.saved = bytesPerSecond * Math.min(burstSeconds, 1);
    this.lastAt = clock();
    this.readBytes = 0;
  }

  /**
   * The rate that stays within a bucket's free downloads: `multiple` times what is stored
   * (`storedBytes`) each month of `monthSeconds` (Backblaze B2: 3 times, so reading a
   * stored terabyte about 3 times a month is free; Cloudflare R2's downloads are free at
   * any rate).
   */
  static freeEgressRate(storedBytes, { multiple = 3, monthSeconds = 30 * 86_400 } = {}) {
    return (storedBytes * multiple) / monthSeconds;
  }

  /**
   * The rate a setting names, for `storedBytes` held: "free" (freeEgressRate, so it grows
   * as the bucket fills), "unlimited", or a number of MiB a second. Throws on anything else,
   * naming what it takes.
   */
  static rateFor(setting, storedBytes) {
    const text = String(setting).trim().toLowerCase();
    if (text === 'unlimited') return Number.POSITIVE_INFINITY;
    if (text === 'free') return ReadBudget.freeEgressRate(storedBytes);
    const mebibytes = Number(text);
    if (!(mebibytes > 0)) throw new Error(`a read budget is "free", "unlimited" or MiB a second, not ${JSON.stringify(setting)}`);
    return mebibytes * 2 ** 20;
  }

  get unlimited() {
    return this.bytesPerSecond === Number.POSITIVE_INFINITY;
  }

  refill() {
    const now = this.clock();
    this.saved = Math.min(this.bytesPerSecond * this.burstSeconds, this.saved + (now - this.lastAt) * this.bytesPerSecond);
    this.lastAt = now;
  }

  /** Whether a read may start now: any budget left (a read may overdraw it once, and the next waits for the refill). */
  allows() {
    if (this.unlimited) return true;
    this.refill();
    return this.saved > 0;
  }

  /** Counts `bytes` read. */
  spend(bytes) {
    this.readBytes += bytes;
    if (this.unlimited) return;
    this.refill();
    this.saved -= bytes;
  }
}
