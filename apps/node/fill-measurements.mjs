// apps/node/fill-measurements.mjs — FillMeasurements: what fills measured of their hosts, kept where a
// folder's lifecycle rule or clearing cannot reach, so the offer ranking keeps what it learned.

export class FillMeasurements {
  /**
   * A small JSON record at the bucket's top (`key`, outside every fill folder) of each fill
   * report's measured facts: the offer rented, chunks and seconds, the steady rate, packing
   * threads and seconds, and the best fetch rate: what FillThroughputModel.fromReports reads.
   * Fill folders' own reports went with them: test-fills has a lifecycle rule, and all ten
   * hosts measured on Dec 29 were gone two days later. Newest `keep` entries are kept;
   * entries are keyed by job and slice, so adding a report again changes nothing.
   */
  constructor({ bucket, key = FillMeasurements.KEY, keep = 1000, log = () => {} }) {
    Object.assign(this, { bucket, key, keep, log });
  }

  static KEY = 'fill-measurements.json';
  static FIELDS = ['offer', 'chunks', 'seconds', 'steadyChunksPerSecond', 'packThreads', 'packSeconds', 'peakFetchBytesPerSecond', 'instance', 'at'];

  /** The entries kept so far ([] when none or unreadable). */
  async load() {
    try {
      const bytes = await this.bucket.get(this.key);
      return bytes ? JSON.parse(new TextDecoder().decode(bytes)).entries ?? [] : [];
    } catch (error) {
      this.log(`fill measurements unreadable (${error.message}); starting from none`);
      return [];
    }
  }

  /** Adds `reports` (those with an offer and a rate) under `jobId`; answers how many were new. Failures are said, not thrown. */
  async add(jobId, reports) {
    try {
      const entries = await this.load();
      const known = new Set(entries.map((entry) => entry.id));
      const fresh = reports.filter((report) => report?.offer && report.chunks > 0 && report.seconds > 0)
        .map((report) => ({ id: `${jobId}/${report.slice ?? 0}`, ...Object.fromEntries(FillMeasurements.FIELDS.filter((field) => report[field] !== undefined).map((field) => [field, report[field]])), at: report.at ?? Date.now() }))
        .filter((entry) => !known.has(entry.id));
      if (!fresh.length) return 0;
      const kept = [...entries, ...fresh].slice(-this.keep);
      await this.bucket.put(this.key, new TextEncoder().encode(JSON.stringify({ format: 'weave-tab-miner fill measurements', version: 1, entries: kept })));
      return fresh.length;
    } catch (error) {
      this.log(`fill measurements not saved: ${error.message}`);
      return 0;
    }
  }
}
