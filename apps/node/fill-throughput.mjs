// apps/node/fill-throughput.mjs — how fast a rented machine would fill, and so what each chunk would
// cost on it: the launcher ranks offers by that rather than by price an hour.
import { ConsensusConstants } from '../../src/core/constants.js';

export class FillThroughputModel {
  /**
   * A machine fills at the slowest of three rates (chunks a second):
   *   - packing: RandomX threads × `packChunksPerThreadSecond`, where threads are its cores
   *     but one (NodeRandomxPool's auto) and no more than its memory holds at
   *     `bytesPerThread` each after `reservedBytes`;
   *   - its link: `linkShare` of its advertised download speed;
   *   - the sources: `sourceBytesPerSecond`, what gateways and nodes gave one machine.
   * A run also spends `startupSeconds` before its first chunk (fetching the code, taking up
   * the bucket's index, finding sources), paid however few chunks it fills.
   *
   * dollarsPerChunk(offer, chunks) is the offer's price over that time, per chunk.
   *
   * The defaults are from the fills of 2026-12-05 (13.6 chunks per thread-second packing,
   * sources peaking near 11.5 MiB/s); fromReports() replaces them with the bucket's own
   * reports. More accurate would be to measure packing per thread on machines of several
   * sizes: RandomX waits on memory, so threads past the memory channels add less (two
   * threads gave 1.24 times one on a small cloud machine), which this straight line ignores.
   */
  constructor({ packChunksPerThreadSecond = 13.6, sourceBytesPerSecond = 11.5 * 2 ** 20, linkShare = 0.5, bytesPerThread = 640 * 2 ** 20, reservedBytes = 2 * 2 ** 30, startupSeconds = 90 } = {}) {
    Object.assign(this, { packChunksPerThreadSecond, sourceBytesPerSecond, linkShare, bytesPerThread, reservedBytes, startupSeconds });
  }

  static CHUNK_BYTES = ConsensusConstants.DATA_CHUNK_SIZE;

  /**
   * A model from fill reports (the bucket's fill-jobs/*\/reports): packing per thread from
   * those that say how many threads packed (chunks ÷ packing seconds ÷ threads, the best
   * seen), and the sources' rate from the highest fetch rate reported. Anything no report
   * says keeps its default.
   */
  static fromReports(reports, defaults = {}) {
    const model = new FillThroughputModel(defaults);
    const perThread = reports.filter((report) => report.packThreads && report.packSeconds > 0 && report.chunks > 0)
      .map((report) => report.chunks / report.packSeconds / report.packThreads);
    if (perThread.length) model.packChunksPerThreadSecond = Math.max(...perThread);
    const peaks = reports.map((report) => report.peakFetchBytesPerSecond).filter((rate) => rate > 0);
    if (peaks.length) model.sourceBytesPerSecond = Math.max(...peaks);
    model.calibratedFrom = { packing: perThread.length, sources: peaks.length };
    return model;
  }

  /** RandomX threads an offer can run: cores but one, as memory allows (`cpu_ram` is in MB). */
  threadsFor(offer) {
    const byCores = Math.max(1, Math.floor(offer.cpu_cores_effective ?? 1) - 1);
    const byMemory = offer.cpu_ram ? Math.floor((offer.cpu_ram * 1e6 - this.reservedBytes) / this.bytesPerThread) : byCores;
    return Math.max(1, Math.min(byCores, byMemory));
  }

  /** The three rates for an offer, in chunks a second, and which one limits it. */
  ratesFor(offer) {
    const rates = {
      packing: this.threadsFor(offer) * this.packChunksPerThreadSecond,
      link: ((offer.inet_down ?? 0) * 1e6 / 8) * this.linkShare / FillThroughputModel.CHUNK_BYTES,
      sources: this.sourceBytesPerSecond / FillThroughputModel.CHUNK_BYTES,
    };
    const limitedBy = Object.keys(rates).reduce((slowest, name) => (rates[name] < rates[slowest] ? name : slowest));
    return { ...rates, chunksPerSecond: rates[limitedBy], limitedBy };
  }

  /** Seconds to fill `chunks` on the offer, start-up included. */
  secondsFor(offer, chunks) {
    return this.startupSeconds + chunks / this.ratesFor(offer).chunksPerSecond;
  }

  /** The offer's price (`dph_total`, dollars an hour) for filling `chunks`, per chunk. */
  dollarsPerChunk(offer, chunks) {
    return (offer.dph_total * this.secondsFor(offer, chunks)) / 3600 / chunks;
  }

  /** `offers` cheapest per chunk first. */
  ranked(offers, chunks) {
    return [...offers].sort((left, right) => this.dollarsPerChunk(left, chunks) - this.dollarsPerChunk(right, chunks));
  }

  /** One line for the person choosing: the estimate and what limits it. */
  describe(offer, chunks) {
    const rates = this.ratesFor(offer);
    const mebibytes = (rates.chunksPerSecond * FillThroughputModel.CHUNK_BYTES) / 2 ** 20;
    return `about ${mebibytes.toFixed(1)} MiB/s (${this.threadsFor(offer)} packing threads; limited by ${rates.limitedBy}), $${((this.dollarsPerChunk(offer, chunks) * 1e12) / FillThroughputModel.CHUNK_BYTES).toFixed(2)} per TB`;
  }
}
