// src/storage/transfer-stats.js — how fast a remote store moves data each way, from its requests:
// the rate while busy and how long one request takes, over a recent window.

export class TransferStats {
  /**
   * Records each finished request: its direction ("up" or "down"), bytes, and when it
   * started and ended (ms). Over the last `windowMs` it reports, per direction:
   *   bytesPerSecond  bytes over the time any request was under way (overlapping requests'
   *                   time counted once), so pauses between batches do not dilute it
   *   msPerRequest    the median time one request took: for reads, what a mining step waits
   *   requests        how many, and failures, how many failed
   * Medians, not means, so one slow request does not hide the usual one.
   */
  constructor({ windowMs = 2 * 60_000, now = () => performance.now() } = {}) {
    Object.assign(this, { windowMs, now });
    this.records = [];
  }

  /** One finished request. */
  record({ direction, bytes = 0, startedAt, endedAt = this.now(), failed = false }) {
    this.records.push({ direction, bytes, startedAt, endedAt, failed });
    const oldest = endedAt - this.windowMs;
    while (this.records.length && this.records[0].endedAt < oldest) this.records.shift();
  }

  /** { bytesPerSecond, msPerRequest, requests, failures } for `direction` over the window; rates null with none. */
  summary(direction) {
    const records = this.records.filter((record) => record.direction === direction && this.now() - record.endedAt <= this.windowMs);
    const succeeded = records.filter((record) => !record.failed);
    const durations = succeeded.map((record) => record.endedAt - record.startedAt).sort((left, right) => left - right);
    const busyMs = TransferStats.busyMs(succeeded);
    const bytes = succeeded.reduce((total, record) => total + record.bytes, 0);
    return {
      bytesPerSecond: busyMs > 0 ? bytes / (busyMs / 1000) : null,
      msPerRequest: durations.length ? durations[Math.floor(durations.length / 2)] : null,
      requests: records.length,
      failures: records.length - succeeded.length,
    };
  }

  /** The time covered by any of `records`' [startedAt, endedAt], overlaps counted once. */
  static busyMs(records) {
    let total = 0;
    let coveredUntil = -Infinity;
    for (const { startedAt, endedAt } of [...records].sort((left, right) => left.startedAt - right.startedAt)) {
      const from = Math.max(startedAt, coveredUntil);
      if (endedAt > from) total += endedAt - from;
      coveredUntil = Math.max(coveredUntil, endedAt);
    }
    return total;
  }
}
