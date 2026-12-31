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
  constructor({ packChunksPerThreadSecond = 13.6, sourceBytesPerSecond = 11.5 * 2 ** 20, linkShare = 0.5, bytesPerThread = 640 * 2 ** 20, reservedBytes = 2 * 2 ** 30, startupSeconds = 90, exploration = 0.5, priorWeight = 1 } = {}) {
    Object.assign(this, { packChunksPerThreadSecond, sourceBytesPerSecond, linkShare, bytesPerThread, reservedBytes, startupSeconds, exploration, priorWeight });
    this.measured = new Map(); // "host:<id>" or "region:<country>" -> fill rates seen there (chunks a second)
  }

  static CHUNK_BYTES = ConsensusConstants.DATA_CHUNK_SIZE;

  /**
   * A model from fill reports (the bucket's fill-jobs/*\/reports): packing per thread from
   * those that say how many threads packed (chunks ÷ packing seconds ÷ threads, the best
   * seen), and the sources' rate (the guess for a machine nothing measured) from the median
   * steady fill rate reported, or the highest fetch rate where no report has a steady rate.
   * The highest peak had stood for every unmeasured machine: a moment's best on one host,
   * it made a plan expect about 51 MiB/s of machines that measure 15–25 (Dec 31). Anything
   * no report says keeps its default.
   */
  static fromReports(reports, defaults = {}) {
    const model = new FillThroughputModel(defaults);
    const perThread = reports.filter((report) => report.packThreads && report.packSeconds > 0 && report.chunks > 0)
      .map((report) => report.chunks / report.packSeconds / report.packThreads);
    if (perThread.length) model.packChunksPerThreadSecond = Math.max(...perThread);
    const steady = reports.map((report) => report.steadyChunksPerSecond).filter((rate) => rate > 0).sort((left, right) => left - right);
    const peaks = reports.map((report) => report.peakFetchBytesPerSecond).filter((rate) => rate > 0);
    if (steady.length) model.sourceBytesPerSecond = steady[Math.floor((steady.length - 1) / 2)] * FillThroughputModel.CHUNK_BYTES;
    else if (peaks.length) model.sourceBytesPerSecond = Math.max(...peaks);
    model.calibratedFrom = { packing: perThread.length, sources: steady.length || peaks.length };
    for (const report of reports) model.observe(report);
    return model;
  }

  /**
   * Learns from one fill report whose machine is known (`report.offer`, attached by the
   * launcher from the job's machines record): its steady fill rate (from its first batch
   * held on: what a fill of hours runs at), or chunks over fill seconds from a report too
   * old to say, counted for its host and its region. A report without them teaches nothing here.
   */
  observe(report) {
    if (!report?.offer || !(report.chunks > 0) || !(report.seconds > 0)) return;
    const rate = report.steadyChunksPerSecond > 0 ? report.steadyChunksPerSecond : report.chunks / report.seconds;
    for (const key of FillThroughputModel.groupsOf(report.offer)) {
      if (!this.measured.has(key)) this.measured.set(key, []);
      this.measured.get(key).push(rate);
    }
  }

  /** The groups an offer's measurements count for: its host (a Vast.ai host runs several machines) and its country. */
  static groupsOf(offer) {
    const groups = [];
    if (offer.host_id !== undefined && offer.host_id !== null) groups.push(`host:${offer.host_id}`);
    const country = String(offer.geolocation ?? '').split(',').at(-1).trim();
    if (country) groups.push(`region:${country}`);
    return groups;
  }

  /**
   * What fills of `offer` would go at, chunks a second: { expected, optimistic, seen, from }.
   * Starts from ratesFor (the advertised machine, a weak guess: a host may overstate its
   * link, or use it while hosting) and moves toward what its country's fills measured, then
   * toward what its host's measured, each weighed against the guess before it as
   * `priorWeight` fills (an average with the guess counted that many times). `optimistic`
   * adds `exploration` over the square root of one more than the fills behind it (an upper
   * confidence bound): a host never measured ranks as if it might do half again better, so
   * the launcher tries it rather than renting the same few hosts forever; each fill seen
   * narrows that, and a host that delivers less than it claims sinks.
   */
  estimateFor(offer) {
    let expected = this.ratesFor(offer).chunksPerSecond;
    let seen = 0;
    let from = 'its advertised machine';
    for (const key of FillThroughputModel.groupsOf(offer).reverse()) { // the country first, then the host
      const rates = this.measured.get(key);
      if (!rates?.length) continue;
      expected = (expected * this.priorWeight + rates.reduce((sum, rate) => sum + rate, 0)) / (this.priorWeight + rates.length);
      seen = rates.length;
      from = `${rates.length} fill(s) on its ${key.split(':')[0] === 'host' ? 'host' : 'country'}`;
    }
    return { expected, optimistic: expected * (1 + this.exploration / Math.sqrt(seen + 1)), seen, from };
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

  /** Seconds to fill `chunks` on the offer, start-up included, at its expected rate (or, `optimistic`, its optimistic one). */
  secondsFor(offer, chunks, { optimistic = false } = {}) {
    const estimate = this.estimateFor(offer);
    return this.startupSeconds + chunks / (optimistic ? estimate.optimistic : estimate.expected);
  }

  /** The offer's price (`dph_total`, dollars an hour) for filling `chunks`, per chunk (at its expected rate, unless `optimistic`). */
  dollarsPerChunk(offer, chunks, { optimistic = false } = {}) {
    return (offer.dph_total * this.secondsFor(offer, chunks, { optimistic })) / 3600 / chunks;
  }

  /** `offers` cheapest per chunk first, each at its optimistic rate: what is known exploited, what is not tried (estimateFor). */
  ranked(offers, chunks) {
    return [...offers].sort((left, right) => this.dollarsPerChunk(left, chunks, { optimistic: true }) - this.dollarsPerChunk(right, chunks, { optimistic: true }));
  }

  /** One line for the person choosing: the estimate and what limits it. */
  describe(offer, chunks) {
    const rates = this.ratesFor(offer);
    const mebibytes = (rates.chunksPerSecond * FillThroughputModel.CHUNK_BYTES) / 2 ** 20;
    const estimate = this.estimateFor(offer);
    const measured = estimate.seen ? `; ${((estimate.expected * FillThroughputModel.CHUNK_BYTES) / 2 ** 20).toFixed(1)} MiB/s from ${estimate.from}` : '; not measured yet';
    return `about ${mebibytes.toFixed(1)} MiB/s advertised (${this.threadsFor(offer)} packing threads; limited by ${rates.limitedBy})${measured}, $${((this.dollarsPerChunk(offer, chunks) * 1e12) / FillThroughputModel.CHUNK_BYTES).toFixed(2)} per TB expected`;
  }
}
