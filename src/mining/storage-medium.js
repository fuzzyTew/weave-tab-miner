// src/mining/storage-medium.js — how long a storage medium takes to read a run of bytes,
// given where its read position was: the cost model RecallScheduler plans with.

export class StorageMedium {
  /**
   * A medium with one read position (a disk head, a robot arm): reading `bytes` at a
   * weave byte costs a seek, unless it continues where the last read ended, plus the
   * transfer. A seek costs `seekBaseSeconds`, plus `seekFullSpanSeconds` scaled by how far
   * it moves across `spanBytes`. `spanBytes` null means position does not matter (flash,
   * or a store whose layout is unknown, as a browser's). A medium in removable volumes (a
   * disc or tape library) also has `volumeBytes`: a read in another volume than the last
   * one first costs `volumeSwapSeconds` (fetching and mounting it), and positions within
   * a volume then count from its start.
   *
   * Approximation: positions are weave offsets. A drive storing partitions in order is
   * close to that; across several devices each has its own position (a medium per device
   * would model that) and their reads overlap.
   */
  constructor({ name, seekBaseSeconds, seekFullSpanSeconds = 0, bytesPerSecond, spanBytes = null, volumeBytes = null, volumeSwapSeconds = 0 }) {
    Object.assign(this, { name, seekBaseSeconds, seekFullSpanSeconds, bytesPerSecond, spanBytes, volumeBytes, volumeSwapSeconds });
  }

  /** Seconds to read `bytes` starting at `toByte` when the last read ended at `fromByte` (BigInts; fromByte null: none yet). */
  readSeconds(fromByte, toByte, bytes) {
    return this.seekSeconds(fromByte, toByte) + bytes / this.bytesPerSecond;
  }

  seekSeconds(fromByte, toByte) {
    if (fromByte !== null && fromByte === toByte) return 0;
    if (this.volumeBytes !== null) {
      const volume = BigInt(this.volumeBytes);
      const swap = fromByte === null || fromByte / volume !== toByte / volume ? this.volumeSwapSeconds : 0;
      const within = (byte) => (byte === null ? null : byte % volume);
      return swap + this.seekWithin(swap ? null : within(fromByte), within(toByte));
    }
    return this.seekWithin(fromByte, toByte);
  }

  /** A seek without changing volume. */
  seekWithin(fromByte, toByte) {
    if (this.spanBytes === null || fromByte === null) return this.seekBaseSeconds;
    const distance = Number(fromByte > toByte ? fromByte - toByte : toByte - fromByte);
    return this.seekBaseSeconds + this.seekFullSpanSeconds * Math.min(1, distance / this.spanBytes);
  }

  /** A positionless medium whose reads were measured: `secondsPerRead` each, plus transfer. */
  static measured({ secondsPerRead, bytesPerSecond = 200e6 }) {
    return new StorageMedium({ name: 'measured', seekBaseSeconds: secondsPerRead, bytesPerSecond });
  }

  /**
   * Typical media, for planning and simulation. Rough public figures, not measurements
   * here: an NVMe drive (about 0.1 ms a random read, 2 GB/s), a hard drive (4 ms settling
   * plus up to 10 ms more across its surface, about 4 ms rotation, 180 MB/s), a USB flash
   * stick (1 ms, 30 MB/s), and a disc library: a robot that fetches 100 GB optical discs
   * (15 s to swap one in, then 0.1 s to 0.3 s per seek, 20 MB/s).
   */
  static presets(spanBytes) {
    return {
      nvme: new StorageMedium({ name: 'NVMe drive', seekBaseSeconds: 0.0001, bytesPerSecond: 2e9 }),
      hardDrive: new StorageMedium({ name: 'hard drive', seekBaseSeconds: 0.008, seekFullSpanSeconds: 0.010, bytesPerSecond: 180e6, spanBytes }),
      usbFlash: new StorageMedium({ name: 'USB flash stick', seekBaseSeconds: 0.001, bytesPerSecond: 30e6 }),
      discLibrary: new StorageMedium({ name: 'disc library', seekBaseSeconds: 0.1, seekFullSpanSeconds: 0.2, bytesPerSecond: 20e6, spanBytes: 100e9, volumeBytes: 100e9, volumeSwapSeconds: 15 }),
    };
  }
}
