// apps/node/network-log.mjs — every request a fill makes, and what the peers it meets say about
// themselves and what they hold: so a slow fill can be explained from its own record, and the
// peers seen can inform better seed lists and peer choice.
import { gzipSync } from 'node:zlib';

export class NetworkLog {
  /**
   * wrap(fetchImpl) returns a fetch that records each request: when it started and ended (ms
   * since the log began), the host, the kind (the path's first part: chunk, footprints, info,
   * peers, or the bucket), the status or the error's code, and bytes when the answer says.
   * Answers to /info (a node's identity: release, network, height, its peer count) and
   * /footprints (which footprints a node holds, in which packing) are small and kept in
   * full, once per host and footprint. Bodies are read from a clone, so callers see them
   * untouched. `mostEntries` bounds memory on a long fill; past it only counts go on.
   */
  constructor({ now = () => performance.now(), mostEntries = 200_000 } = {}) {
    Object.assign(this, { now, mostEntries });
    this.startedAt = now();
    this.startedAtDate = new Date().toISOString();
    this.entries = [];
    this.dropped = 0;
    this.identities = new Map(); // host -> /info answer
    this.holdings = new Map(); // "host footprint" -> /footprints answer
  }

  /** The kind of request: the path's first part, or "bucket" for an S3 request (its path starts with the bucket). */
  static kind(url, bucketHosts) {
    if (bucketHosts.some((host) => url.host === host || url.host.endsWith(`.${host}`))) return 'bucket';
    return url.pathname.split('/')[1] || 'root';
  }

  wrap(fetchImpl, { bucketHosts = ['backblazeb2.com', 'amazonaws.com'] } = {}) {
    return async (resource, init = {}) => {
      const url = new URL(typeof resource === 'string' ? resource : resource.url);
      const entry = { start: Math.round(this.now() - this.startedAt), host: url.host, kind: NetworkLog.kind(url, bucketHosts), method: init.method ?? 'GET' };
      try {
        const response = await fetchImpl(resource, init);
        Object.assign(entry, { end: Math.round(this.now() - this.startedAt), status: response.status });
        const length = response.headers?.get?.('content-length');
        if (length) entry.bytes = Number(length);
        if (response.ok && (entry.kind === 'info' || entry.kind === 'footprints')) this.keepBody(entry, url, response.clone());
        this.add(entry);
        return response;
      } catch (error) {
        Object.assign(entry, { end: Math.round(this.now() - this.startedAt), error: error.cause?.code ?? error.name });
        this.add(entry);
        throw error;
      }
    };
  }

  add(entry) {
    if (this.entries.length < this.mostEntries) this.entries.push(entry);
    else this.dropped++;
  }

  /** Keeps a node's /info or /footprints answer, read from a clone in the background. */
  keepBody(entry, url, clone) {
    clone.json().then((body) => {
      if (entry.kind === 'info' && !this.identities.has(entry.host)) {
        const { network, version, release, height, current, blocks, peers, node_state_latency: latency } = body;
        this.identities.set(entry.host, { network, version, release, height, current, blocks, peers, latency, seenAt: entry.end });
      } else if (entry.kind === 'footprints') {
        const key = `${entry.host} ${url.pathname.split('/').slice(2).join('/')}`;
        if (!this.holdings.has(key)) this.holdings.set(key, body);
      }
    }, () => {});
  }

  /** Per kind and per host: requests, failures, statuses, and the time spent waiting (summed, and the slowest). */
  summary() {
    const tally = (keyOf) => {
      const groups = new Map();
      for (const entry of this.entries) {
        const key = keyOf(entry);
        const group = groups.get(key) ?? { requests: 0, failed: 0, statuses: {}, waitMs: 0, slowestMs: 0, bytes: 0 };
        groups.set(key, group);
        const waited = entry.end - entry.start;
        group.requests++;
        if (entry.error || entry.status >= 400) group.failed++;
        const outcome = entry.error ?? entry.status;
        group.statuses[outcome] = (group.statuses[outcome] ?? 0) + 1;
        group.waitMs += waited;
        group.slowestMs = Math.max(group.slowestMs, waited);
        group.bytes += entry.bytes ?? 0;
      }
      return Object.fromEntries([...groups].sort(([, left], [, right]) => right.waitMs - left.waitMs));
    };
    return { requests: this.entries.length + this.dropped, dropped: this.dropped, byKind: tally((entry) => entry.kind), byHost: tally((entry) => `${entry.kind} ${entry.host}`) };
  }

  /** Everything, gzipped JSON: { startedAt, summary, identities, holdings, entries }. */
  toGzip() {
    return gzipSync(JSON.stringify({
      startedAt: this.startedAtDate,
      summary: this.summary(),
      identities: Object.fromEntries(this.identities),
      holdings: Object.fromEntries(this.holdings),
      entries: this.entries,
    }));
  }
}
