// src/mining/capacity-advice.js — whether this device should hold more, or another device
// should join: from what was measured here.

export class CapacityAdvice {
  /**
   * More storage shortens the wait in step (twice the data held, half the wait) for as
   * long as this device can use it. It stops being able to when any of these runs out:
   *
   * - room: the storage this device (its browser) allows;
   * - time: each step's mining (an H0 per partition held, then hashing what is held)
   *   must finish within the step, a second at the network's pace;
   * - reads: storage must read the ranges each step asks for (when it cannot, ranges wait
   *   and the least valuable are dropped: RecallScheduler).
   *
   * Then another device helps, with its own storage, processor and disk. Each device
   * needs its own key: two devices signing with one key could both sign a block at one
   * height, which gets the key banned.
   *
   * `measured`: { allowanceLeftBytes (null: unknown), msPerStep (mining one step, null
   * before mining), partitionsMined, waitingRangeReads, stepBudgetMs }.
   * Returns { checks: [{ name, ok, text }], advice: 'storage' | 'device' | 'unknown',
   * partitionsThisDeviceCanMine (null before mining) }. `timeShare` is the share of a step
   * mining may take before this device counts as full (TIME_SHARE by default).
   */
  static assess({ allowanceLeftBytes = null, msPerStep = null, partitionsMined = 1, waitingRangeReads = 0, stepBudgetMs = 1000, timeShare = CapacityAdvice.TIME_SHARE }) {
    const msPerPartition = msPerStep === null ? null : msPerStep / Math.max(1, partitionsMined);
    const partitionsThisDeviceCanMine = msPerPartition ? Math.floor(stepBudgetMs / msPerPartition) : null;
    const checks = [
      {
        name: 'room', ok: allowanceLeftBytes === null ? null : allowanceLeftBytes > 0,
        text: allowanceLeftBytes === null ? 'how much more this browser allows is not known yet' : allowanceLeftBytes > 0 ? 'this browser allows more storage' : 'this browser allows no more storage',
      },
      {
        name: 'time', ok: msPerStep === null ? null : msPerStep < stepBudgetMs * timeShare,
        text: msPerStep === null ? 'step time is measured once mining runs'
          : `a step takes ${Math.round(msPerStep)} ms of its ${stepBudgetMs} ms for ${partitionsMined} partition${partitionsMined === 1 ? '' : 's'}, so this device could mine about ${partitionsThisDeviceCanMine}`,
      },
      {
        name: 'reads', ok: msPerStep === null ? null : waitingRangeReads === 0,
        text: waitingRangeReads ? `storage is behind: ${waitingRangeReads} range reads wait` : 'storage reads keep up',
      },
    ];
    const known = checks.filter((check) => check.ok !== null);
    const advice = known.some((check) => check.ok === false) ? 'device' : known.length === checks.length ? 'storage' : 'unknown';
    return { checks, advice, partitionsThisDeviceCanMine };
  }

  /** The share of the step mining may take before adding more would push it past the step. */
  static TIME_SHARE = 0.8;
}
